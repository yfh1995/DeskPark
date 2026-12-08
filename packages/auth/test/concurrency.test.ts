import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { T0, createTmpFileStore, fakeUser } from './helpers';
import { AUTH_FILE_NAME, MAX_SESSIONS_PER_USER } from '../src/constants';
import { createInvites } from '../src/invite';
import { openSession } from '../src/session';
import { createFileStore, type AuthStore } from '../src/store';
import { registerUser } from '../src/user';

/**
 * 这一组用例跑在真实的 createFileStore 上（临时目录 + 真实 rename），
 * 而不是内存替身：审查指出「并发用例只测到了替身」，这里补上生产实现。
 */
let store: AuthStore;
let dir = '';

beforeEach(async () => {
  const created = await createTmpFileStore();
  store = created.store;
  dir = created.dir;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readDisk(): Promise<{ users: unknown[]; sessions: unknown[]; invites: unknown[] }> {
  return JSON.parse(await readFile(join(dir, AUTH_FILE_NAME), 'utf8'));
}

describe('真实文件存储上的注册竞态', () => {
  it('同名（大小写不同）并发注册只成功一次', async () => {
    const names = ['race', 'RACE', 'Race', 'rAcE', 'race'];
    const results = await Promise.all(
      names.map((username) =>
        registerUser(store, { username, password: 'good-password' }, { mode: 'open', now: T0 }),
      ),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    for (const loser of results.filter((result) => !result.ok)) {
      expect(loser).toEqual({ ok: false, reason: 'username_taken' });
    }

    const disk = await readDisk();
    expect(disk.users).toHaveLength(1);
  });

  it('同一邀请码并发注册只核销一次，且人/码同一次落盘', async () => {
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);

    const racers = ['racer1', 'racer2', 'racer3', 'racer4'];
    const results = await Promise.all(
      racers.map((username) =>
        registerUser(
          store,
          { username, password: 'good-password' },
          { mode: 'invite', inviteCode: invite.code, now: T0 },
        ),
      ),
    );

    const winners = results.filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    const winner = winners[0];
    if (!winner.ok) throw new Error('没有赢家');
    for (const loser of results.filter((result) => !result.ok)) {
      expect(loser).toEqual({ ok: false, reason: 'invite_invalid', detail: 'used' });
    }

    // 磁盘上必须同时有「用过码」和「建出的用户」，不存在码已用而人没建
    const disk = await readDisk();
    expect(disk.users).toHaveLength(1);
    expect(disk.invites).toHaveLength(1);
    const storedInvite = disk.invites[0] as { usedBy?: string };
    expect(storedInvite.usedBy).toBe(winner.user.id);

    const reopened = createFileStore(dir);
    await reopened.load();
    expect(reopened.getUser(winner.user.id)?.username).toBe(winner.user.username);
    expect(reopened.listInvites()[0].usedBy).toBe(winner.user.id);
  });

  it('建号写失败时邀请码不会留在「已核销」状态', async () => {
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);
    const before = await readFile(join(dir, AUTH_FILE_NAME), 'utf8');

    // 让事务内的用户写入失败：核销与建号在同一事务里，应当整体回滚
    const failing: AuthStore = {
      ...store,
      withLock: (task) =>
        store.withLock((tx) =>
          task({
            ...tx,
            upsertUser: () => {
              throw new Error('磁盘故障');
            },
          }),
        ),
    };

    await expect(
      registerUser(
        failing,
        { username: 'crashy', password: 'good-password' },
        { mode: 'invite', inviteCode: invite.code, now: T0 },
      ),
    ).rejects.toThrow('磁盘故障');

    const after = await readFile(join(dir, AUTH_FILE_NAME), 'utf8');
    expect(after).toBe(before);
    expect(store.listInvites()[0].usedBy).toBeUndefined();
    expect(store.listUsers()).toEqual([]);
  });

  it('邀请码出错时磁盘一个字节都不变', async () => {
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);
    const before = await readFile(join(dir, AUTH_FILE_NAME), 'utf8');

    const result = await registerUser(
      store,
      { username: 'unlucky', password: 'good-password' },
      { mode: 'invite', inviteCode: 'ZZZZZZZZ', now: T0 },
    );
    expect(result).toEqual({ ok: false, reason: 'invite_invalid', detail: 'not_found' });

    const after = await readFile(join(dir, AUTH_FILE_NAME), 'utf8');
    expect(after).toBe(before);
  });
});

describe('真实文件存储上的会话上限', () => {
  it('并发登录不会突破单用户 20 条会话', async () => {
    const user = fakeUser();
    await store.upsertUser(user);

    await Promise.all(
      Array.from({ length: MAX_SESSIONS_PER_USER + 10 }, (_, i) =>
        openSession(store, user, { now: T0 + i, remember: true }),
      ),
    );

    expect(store.listSessionsOf(user.id).length).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);
    const disk = await readDisk();
    expect(disk.sessions.length).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);

    // 磁盘上留下的必须是最新的那批（最旧的被淘汰）
    const reopened = createFileStore(dir);
    await reopened.load();
    const alive = reopened.listSessionsOf(user.id);
    expect(alive.length).toBe(MAX_SESSIONS_PER_USER);
    expect(Math.min(...alive.map((s) => s.createdAt))).toBeGreaterThanOrEqual(
      T0 + (MAX_SESSIONS_PER_USER + 10 - MAX_SESSIONS_PER_USER),
    );
  });

  it('并发登录 40 次后会话数仍不超过上限', async () => {
    const user = fakeUser();
    await store.upsertUser(user);

    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        openSession(store, user, { now: T0 + i, remember: true }),
      ),
    );

    expect(store.listSessionsOf(user.id)).toHaveLength(MAX_SESSIONS_PER_USER);
  });
});
