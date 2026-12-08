import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFileStore, createUser, openSession, type AuthStore, type User } from '@park/auth';
import type { ClientMessage, ServerMessage } from '@park/protocol';
import { PROTOCOL_VERSION } from '@park/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { RateLimiter } from '../src/auth/api';
import { parseCookies, serializeCookie } from '../src/auth/cookie';
import { renderLoginPage } from '../src/auth/loginPage';
import { startServer } from '../src/server';

type Srv = ReturnType<typeof startServer>;

const PASSWORD = 'correct-horse-9';
const USERNAME = 'tester';

let server: Srv;
let base = '';
let store: AuthStore;
let staticDir = '';
let authed: Srv;
let authedBase = '';

beforeAll(async () => {
  // 真实文件存储（临时目录），验证的是生产实现而不是替身
  const dataDir = await mkdtemp(join(tmpdir(), 'park-auth-server-'));
  store = createFileStore(dataDir);
  await store.load();

  const created = await createUser(
    { username: USERNAME, displayName: '测试员', password: PASSWORD },
    Date.now(),
  );
  if (!created.ok) throw new Error(`建测试账号失败：${created.reason}`);
  await store.upsertUser(created.value);

  // 假的前端产物：只用来区分「登录页」与「SPA」
  staticDir = await mkdtemp(join(tmpdir(), 'park-static-'));
  await mkdir(join(staticDir, 'assets'), { recursive: true });
  await writeFile(
    join(staticDir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div></body></html>',
    'utf8',
  );
  await writeFile(join(staticDir, 'assets/app.js'), 'console.log("spa")', 'utf8');

  server = startServer({
    port: 0,
    host: '127.0.0.1',
    staticDir,
    auth: {
      mode: 'on',
      store,
      registration: 'invite',
      // 这套用例要反复登录，放开限流；限流本身另有专门用例
      rateLimits: { ipPerMinute: 1000, accountPerMinute: 1000 },
    },
  });
  base = `http://127.0.0.1:${await server.ready}`;
});

afterAll(async () => {
  await server?.close();
  await authed?.close();
});

/* --------------------------------- 工具 ---------------------------------- */

function sidFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = /park_sid=([^;]+)/.exec(raw);
  if (match === null) throw new Error(`响应里没有 park_sid：${raw}`);
  return decodeURIComponent(match[1]);
}

async function login(password = PASSWORD, remember = true): Promise<Response> {
  return fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'park' },
    body: JSON.stringify({ username: USERNAME, password, remember }),
  });
}

async function loginSid(): Promise<string> {
  const res = await login();
  expect(res.status).toBe(200);
  return sidFrom(res);
}

async function currentUser(): Promise<User> {
  const user = store.getUserByName(USERNAME);
  if (user === undefined) throw new Error('测试账号丢了');
  return user;
}

class TestClient {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  inbox: ServerMessage[] = [];

  constructor(cookie?: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/ws`, {
      ...(cookie === undefined ? {} : { headers: { cookie: `park_sid=${cookie}` } }),
    });
    this.opened = new Promise((done) => this.ws.once('open', () => done()));
    this.closed = new Promise((done) =>
      this.ws.once('close', (code, reason) => done({ code, reason: reason.toString() })),
    );
    this.ws.on('message', (data) => {
      this.inbox.push(JSON.parse(data.toString()) as ServerMessage);
    });
    this.ws.on('error', () => undefined);
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  hello(name = '客户端自报的名字'): void {
    this.send({ t: 'hello', token: 'client-token-1234567890', name, v: PROTOCOL_VERSION });
  }

  async wait<T extends ServerMessage['t']>(
    t: T,
    ms = 3000,
  ): Promise<Extract<ServerMessage, { t: T }>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.inbox.find((m) => m.t === t);
      if (found !== undefined) return found as Extract<ServerMessage, { t: T }>;
      if (Date.now() > deadline) throw new Error(`等待 ${t} 超时`);
      await new Promise((done) => setTimeout(done, 10));
    }
  }

  close(): void {
    this.ws.close();
  }
}

/* --------------------------------- 单测 ---------------------------------- */

describe('Cookie 读写', () => {
  it('解析多个 Cookie、同名取首个、解码失败保留原值', () => {
    expect(parseCookies('a=1; b=2')).toEqual({ a: '1', b: '2' });
    expect(parseCookies('park_sid=x%3D1; park_sid=second')).toEqual({ park_sid: 'x=1' });
    expect(parseCookies('bad=%E0%A4%A')).toEqual({ bad: '%E0%A4%A' });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('novalue; empty=; =noname')).toEqual({ empty: '' });
  });

  it('序列化带上 Path/HttpOnly/SameSite/Max-Age，maxAge 0 表示立即失效', () => {
    const value = serializeCookie('park_sid', 'abc', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 60,
    });
    expect(value).toBe('park_sid=abc; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax');
    expect(serializeCookie('park_sid', '', { maxAge: 0 })).toContain('Max-Age=0');
    expect(() => serializeCookie('bad name', 'x')).toThrow();
  });
});

describe('登录页渲染', () => {
  it('包含表单三要素、注册入口、内联样式与中文标题，且不引用任何外部资源', () => {
    const html = renderLoginPage({ mode: 'invite' });
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('prefers-color-scheme');
    expect(html).toContain('闲亭 · 登录');
    expect(html).toContain('action="/api/auth/login"');
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).toContain('name="remember"');
    expect(html).toContain('<details>');
    expect(html).toContain('name="inviteCode"');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
    expect(html).not.toContain('<script');
  });

  it('closed 模式不渲染注册入口，open 模式不需要邀请码', () => {
    expect(renderLoginPage({ mode: 'closed' })).not.toContain('<details>');
    const open = renderLoginPage({ mode: 'open' });
    expect(open).toContain('action="/api/auth/register"');
    expect(open).not.toContain('name="inviteCode"');
  });

  it('错误文案按服务端参数渲染并转义', () => {
    const html = renderLoginPage({ mode: 'invite', error: '<script>alert(1)</script>' });
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });
});

describe('限流器', () => {
  it('同 IP 每分钟 10 次、同用户名 5 次，连续失败 5 次后罚 1s', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter(() => now);
    for (let i = 0; i < 10; i += 1) expect(limiter.hitIp('1.1.1.1')).toBe(true);
    expect(limiter.hitIp('1.1.1.1')).toBe(false);
    expect(limiter.hitIp('2.2.2.2')).toBe(true);

    for (let i = 0; i < 5; i += 1) expect(limiter.hitAccount('alice')).toBe(true);
    expect(limiter.hitAccount('alice')).toBe(false);

    for (let i = 0; i < 4; i += 1) limiter.fail('3.3.3.3');
    expect(limiter.penalty('3.3.3.3')).toBe(0);
    limiter.fail('3.3.3.3');
    expect(limiter.penalty('3.3.3.3')).toBe(1000);
    limiter.succeed('3.3.3.3');
    expect(limiter.penalty('3.3.3.3')).toBe(0);

    now += 61_000;
    expect(limiter.hitIp('1.1.1.1')).toBe(true);
    limiter.dispose();
  });
});

/* -------------------------------- HTTP 行为 ------------------------------- */

describe('HTTP 闸门', () => {
  it('未登录访问任意页面都给服务端渲染的登录页，不含 SPA 挂载点', async () => {
    for (const path of ['/', '/room/ABCD', '/index.html', '/assets/app.js']) {
      const res = await fetch(`${base}${path}`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain('闲亭 · 登录');
      expect(html).toContain('name="password"');
      expect(html).toContain('name="remember"');
      expect(html).toContain('name="inviteCode"');
      expect(html).not.toContain('id="root"');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('未登录请求 /api 得到 401 JSON；/healthz 仍然公开', async () => {
    const api = await fetch(`${base}/api/ai-proxy/ping`);
    expect(api.status).toBe(401);
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
  });

  it('密码错误统一回 401「用户名或密码不对」，不区分账号是否存在', async () => {
    const wrong = await login('wrong-password-xx');
    expect(wrong.status).toBe(401);
    const body = (await wrong.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('bad_credentials');
    expect(body.error.message).toBe('用户名或密码不对');

    const missing = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'park' },
      body: JSON.stringify({ username: 'nobody-here', password: 'whatever-123' }),
    });
    expect(missing.status).toBe(401);
    expect((await missing.json()) as unknown).toEqual(body);
  });

  it('登录成功下发 park_sid（HttpOnly / SameSite=Lax / Path=/），带 Cookie 才拿到 SPA', async () => {
    const res = await login();
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('park_sid=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    // 记住我 → Cookie 存活到 30 天硬上限（真实有效期由服务端 7 天滑动判定）
    expect(cookie).toContain('Max-Age=2592000');
    expect(cookie).not.toContain('Secure'); // 明文 http 下不加 Secure

    const sid = sidFrom(res);
    const page = await fetch(`${base}/`, { headers: { cookie: `park_sid=${sid}` } });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('id="root"');
    expect(html).not.toContain('闲亭 · 登录');

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: `park_sid=${sid}` } });
    const meBody = (await me.json()) as { authenticated: boolean; user: { username: string } };
    expect(meBody.authenticated).toBe(true);
    expect(meBody.user.username).toBe(USERNAME);
  });

  it('未带 x-requested-with 且不是表单的 POST 被 CSRF 拦下', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('csrf');
  });

  it('无 JS 表单提交登录成功回 302 + Set-Cookie', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: USERNAME, password: PASSWORD, remember: '1' }),
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toContain('park_sid=');
  });

  it('登出后会话失效，页面重新要登录', async () => {
    const sid = await loginSid();
    const out = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `park_sid=${sid}`, 'x-requested-with': 'park' },
    });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');

    const page = await fetch(`${base}/`, { headers: { cookie: `park_sid=${sid}` } });
    expect(await page.text()).toContain('闲亭 · 登录');
    expect(store.getSession(sid)).toBeUndefined();
  });
});

/* --------------------------------- WS 闸门 -------------------------------- */

describe('WS 握手闸门', () => {
  it('没有 Cookie 的连接被 4001 关闭', async () => {
    const client = new TestClient();
    const close = await client.closed;
    expect(close.code).toBe(4001);
    expect(close.reason).toBe('unauthorized');
  });

  it('会话无效（伪造 sid）的连接同样 4001', async () => {
    const client = new TestClient('not-a-real-session');
    const close = await client.closed;
    expect(close.code).toBe(4001);
  });

  it('带 Cookie 能 hello 拿到 welcome，身份取自账号而非客户端自报', async () => {
    const sid = await loginSid();
    const client = new TestClient(sid);
    await client.opened;
    client.hello('我在客户端改的名字');
    const welcome = await client.wait('welcome');
    expect(welcome.name).toBe('测试员');
    expect(welcome.playerId.length).toBeGreaterThan(0);
    client.close();
  });

  it('同一会话的第二个连接会拿到 replaced（保持既有语义）', async () => {
    const sid = await loginSid();
    const first = new TestClient(sid);
    await first.opened;
    first.hello();
    await first.wait('welcome');

    const second = new TestClient(sid);
    await second.opened;
    second.hello();
    await second.wait('welcome');

    const replaced = await first.wait('error');
    expect(replaced.code).toBe('replaced');
    first.close();
    second.close();
  });

  it('会话过期不会断开已建立的对局连接，但新握手会被拒', async () => {
    const user = await currentUser();
    const session = await openSession(store, user, {
      now: Date.now(),
      remember: true,
      ip: '127.0.0.1',
    });

    const client = new TestClient(session.id);
    await client.opened;
    client.hello();
    await client.wait('welcome');

    // 把会话改成已过期：等价于「对局期间令牌到期」
    const stored = store.getSession(session.id);
    if (stored === undefined) throw new Error('会话不见了');
    await store.upsertSession({
      ...stored,
      expiresAt: Date.now() - 1000,
      lastSeenAt: Date.now() - 1000,
    });

    // 已建立的连接继续可用
    client.send({ t: 'ping' });
    const pong = await client.wait('pong');
    expect(typeof pong.serverTime).toBe('number');
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    // 但同一条 Cookie 再握手会被挡下
    const retry = new TestClient(session.id);
    const closed = await retry.closed;
    expect(closed.code).toBe(4001);
    client.close();
  });

  it('登出会关闭该会话的 WS（4002）', async () => {
    const sid = await loginSid();
    const client = new TestClient(sid);
    await client.opened;
    client.hello();
    await client.wait('welcome');

    const out = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `park_sid=${sid}`, 'x-requested-with': 'park' },
    });
    expect(out.status).toBe(200);
    const closed = await client.closed;
    expect(closed.code).toBe(4002);
  });
});

/* ------------------------------- HTTP 限流 -------------------------------- */

describe('HTTP 限流', () => {
  let limited: Srv;
  let limitedBase = '';

  beforeAll(async () => {
    limited = startServer({
      port: 0,
      host: '127.0.0.1',
      staticDir: null,
      auth: {
        mode: 'on',
        store,
        registration: 'invite',
        // 收紧到 2 次/分钟，验证 429 是真实生效的
        rateLimits: { ipPerMinute: 2, accountPerMinute: 2 },
      },
    });
    limitedBase = `http://127.0.0.1:${await limited.ready}`;
  });

  afterAll(async () => {
    await limited?.close();
  });

  it('超过阈值的登录请求返回 429', async () => {
    const attempt = () =>
      fetch(`${limitedBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'park' },
        body: JSON.stringify({ username: USERNAME, password: 'wrong-password-xx' }),
      });

    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    const third = await attempt();
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: { code: string } }).error.code).toBe(
      'too_many_requests',
    );
  });
});

/* -------------------------------- AUTH_MODE=off --------------------------- */

describe('AUTH_MODE=off 与无认证版本一致', () => {
  beforeAll(async () => {
    authed = startServer({
      port: 0,
      host: '127.0.0.1',
      staticDir,
      auth: { mode: 'off' },
    });
    authedBase = `http://127.0.0.1:${await authed.ready}`;
  });

  it('页面直接是 SPA，无需登录', async () => {
    const res = await fetch(`${authedBase}/`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="root"');
    expect(html).not.toContain('闲亭 · 登录');
  });

  it('/api/auth/* 不存在（回落到 SPA 静态资源兜底），WS 无 Cookie 也能连', async () => {
    // 关掉鉴权时 server.ts 完全回到原行为：/api/auth/config 落进 serveStatic → index.html
    const config = await fetch(`${authedBase}/api/auth/config`);
    expect(config.headers.get('content-type')).toContain('text/html');
    expect(await config.text()).toContain('id="root"');

    const ws = new WebSocket(`ws://127.0.0.1:${new URL(authedBase).port}/ws`);
    await new Promise<void>((done) => ws.once('open', () => done()));
    const welcome = await new Promise<ServerMessage>((done) => {
      ws.once('message', (data) => done(JSON.parse(data.toString()) as ServerMessage));
      ws.send(
        JSON.stringify({
          t: 'hello',
          token: 'plain-token-1234567890',
          name: '免登录玩家',
          v: PROTOCOL_VERSION,
        } satisfies ClientMessage),
      );
    });
    expect(welcome.t).toBe('welcome');
    ws.close();
  });
});
