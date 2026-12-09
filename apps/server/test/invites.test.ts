import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFileStore, createUser, type AuthStore } from '@park/auth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../src/server';

type Srv = ReturnType<typeof startServer>;

interface InviteBody {
  invites: {
    code: string;
    createdAt: number;
    expiresAt?: number;
    usedBy?: string;
    usedAt?: number;
    state: 'unused' | 'used' | 'expired';
  }[];
}

interface ErrorBody {
  error: { code: string; message: string };
}

interface AuthFileSnapshot {
  invites: { code: string; expiresAt?: number; usedBy?: string }[];
}

const PASSWORD = 'correct-horse-9';
const OWNER = 'boss';
const MEMBER = 'member-test';
const DAY_MS = 24 * 60 * 60 * 1000;

let server: Srv;
let base = '';
let dataDir = '';
let store: AuthStore;

function sidFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = /park_sid=([^;]+)/.exec(raw);
  if (match === null) throw new Error(`响应里没有 park_sid：${raw}`);
  return decodeURIComponent(match[1]);
}

function cookieHeader(sid: string): Record<string, string> {
  return { cookie: `park_sid=${sid}` };
}

async function login(username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'park' },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return sidFrom(res);
}

async function getInvites(sid?: string): Promise<Response> {
  return fetch(`${base}/api/auth/invites`, {
    headers: sid === undefined ? {} : cookieHeader(sid),
  });
}

async function postInvites(sid: string, body: unknown): Promise<Response> {
  return fetch(`${base}/api/auth/invites`, {
    method: 'POST',
    headers: {
      ...cookieHeader(sid),
      'content-type': 'application/json',
      'x-requested-with': 'park',
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'park-invites-'));
  store = createFileStore(dataDir);
  await store.load();

  const owner = await createUser(
    { username: OWNER, displayName: '店主', password: PASSWORD, role: 'owner' },
    Date.now(),
  );
  if (!owner.ok) throw new Error(`建 owner 失败：${owner.reason}`);
  await store.upsertUser(owner.value);

  const member = await createUser(
    { username: MEMBER, displayName: '会员', password: PASSWORD, role: 'member' },
    Date.now(),
  );
  if (!member.ok) throw new Error(`建 member 失败：${member.reason}`);
  await store.upsertUser(member.value);

  server = startServer({
    port: 0,
    host: '127.0.0.1',
    staticDir: null,
    auth: {
      mode: 'on',
      store,
      registration: 'invite',
      rateLimits: { ipPerMinute: 1000, accountPerMinute: 1000 },
    },
  });
  base = `http://127.0.0.1:${await server.ready}`;
});

afterAll(async () => {
  await server?.close();
});

describe('邀请码接口权限', () => {
  it('未登录 401', async () => {
    const res = await getInvites();
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorBody).error.code).toBe('unauthenticated');
  });

  it('普通用户 403 forbidden', async () => {
    const sid = await login(MEMBER);
    const res = await getInvites(sid);
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('forbidden');
  });

  it('POST 缺少 x-requested-with 时被 CSRF 闸门拦下', async () => {
    const sid = await login(OWNER);
    const res = await fetch(`${base}/api/auth/invites`, {
      method: 'POST',
      headers: { ...cookieHeader(sid), 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('csrf');
  });
});

describe('邀请码生成与列表', () => {
  it('数量越界返回 400 invalid_count', async () => {
    const sid = await login(OWNER);
    for (const count of [0, 51, 1.5]) {
      const res = await postInvites(sid, { count });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe('invalid_count');
    }
  });

  it('owner 生成 2 个 7 天有效的码：返回、列表与 auth.json 三处一致', async () => {
    const sid = await login(OWNER);
    const before = Date.now();
    const res = await postInvites(sid, { count: 2, days: 7 });
    expect(res.status).toBe(200);
    const created = (await res.json()) as InviteBody;
    expect(created.invites).toHaveLength(2);
    for (const invite of created.invites) {
      expect(invite.code).toMatch(/^[2-9A-HJKMNP-TV-Z]{8}$/);
      expect(invite.state).toBe('unused');
      expect(invite.usedBy).toBeUndefined();
      expect(invite.expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY_MS);
      expect(invite.expiresAt).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS);
    }

    const list = await getInvites(sid);
    expect(list.status).toBe(200);
    const body = (await list.json()) as InviteBody;
    for (const invite of created.invites) {
      const found = body.invites.find((item) => item.code === invite.code);
      expect(found?.state).toBe('unused');
      expect(found?.expiresAt).toBe(invite.expiresAt);
    }

    // 持久化：auth.json 的 invites 里确实有这两个码
    const snapshot = JSON.parse(
      await readFile(join(dataDir, 'auth.json'), 'utf8'),
    ) as AuthFileSnapshot;
    for (const invite of created.invites) {
      expect(snapshot.invites.some((item) => item.code === invite.code)).toBe(true);
    }
  });

  it('用邀请码注册后状态变 used，usedBy 显示用户名', async () => {
    const sid = await login(OWNER);
    const created = (await (await postInvites(sid, { count: 1 })).json()) as InviteBody;
    const code = created.invites[0].code;

    const registered = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'park' },
      body: JSON.stringify({
        username: 'newbie',
        password: PASSWORD,
        displayName: '新人',
        inviteCode: code,
      }),
    });
    expect(registered.status).toBe(200);
    const newbieSid = sidFrom(registered);

    const body = (await (await getInvites(sid)).json()) as InviteBody;
    const used = body.invites.find((invite) => invite.code === code);
    expect(used?.state).toBe('used');
    expect(used?.usedBy).toBe('newbie');
    expect(used?.usedAt).toBeTypeOf('number');

    // 新注册的普通用户不能访问邀请管理
    const denied = await getInvites(newbieSid);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as ErrorBody).error.code).toBe('forbidden');
  });

  it('过期邀请码状态为 expired', async () => {
    const sid = await login(OWNER);
    await store.upsertInvite({
      code: 'ZZZZ2345',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() - 1,
    });
    const body = (await (await getInvites(sid)).json()) as InviteBody;
    expect(body.invites.find((invite) => invite.code === 'ZZZZ2345')?.state).toBe('expired');
  });
});
