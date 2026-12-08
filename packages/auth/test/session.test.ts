import { describe, expect, it } from 'vitest';

import { DAY_MS, T0, createMemoryStore, fakeUser, withWriteLatency } from './helpers';
import {
  ABSOLUTE_TTL_MS,
  HOUR_MS,
  MAX_SESSIONS_PER_USER,
  NON_REMEMBER_TTL_MS,
  SLIDING_TTL_MS,
} from '../src/constants';
import type { Session } from '../src/model';
import {
  authenticate,
  createSession,
  isSessionExpired,
  isSessionValid,
  openSession,
  revokeUserSessions,
  touchSession,
} from '../src/session';

const user = fakeUser();

describe('非记住我：固定 12 小时且不滑动', () => {
  it('有效期等于创建 + 12 小时', () => {
    const session = createSession(user, { now: T0, remember: false });
    expect(session.expiresAt).toBe(T0 + NON_REMEMBER_TTL_MS);
    expect(session.remember).toBe(false);
  });

  it('第 6 小时再访问也不延长', () => {
    const session = createSession(user, { now: T0, remember: false });
    const touched = touchSession(session, T0 + 6 * HOUR_MS);
    expect(touched.expiresAt).toBe(session.expiresAt);
    expect(touched.lastSeenAt).toBe(T0 + 6 * HOUR_MS);
    expect(touched).not.toBe(session);
    expect(session.lastSeenAt).toBe(T0);
  });

  it('12 小时整点起失效', () => {
    const session = createSession(user, { now: T0, remember: false });
    expect(isSessionValid(session, user, T0 + NON_REMEMBER_TTL_MS - 1)).toBe(true);
    expect(isSessionValid(session, user, T0 + NON_REMEMBER_TTL_MS)).toBe(false);
    expect(isSessionExpired(session, T0 + NON_REMEMBER_TTL_MS)).toBe(true);
  });
});

describe('记住我：7 天滑动 + 30 天硬上限', () => {
  it('初始有效期为 7 天', () => {
    const session = createSession(user, { now: T0, remember: true });
    expect(session.expiresAt).toBe(T0 + SLIDING_TTL_MS);
    expect(session.remember).toBe(true);
  });

  it('第 6 天续期到第 13 天', () => {
    const session = createSession(user, { now: T0, remember: true });
    const day6 = T0 + 6 * DAY_MS;
    const touched = touchSession(session, day6);
    expect(touched.expiresAt).toBe(day6 + SLIDING_TTL_MS);
    // 第 13 天仍在有效期内，第 7 天原本会过期的会话被救回来了
    expect(isSessionValid(touched, user, T0 + 12 * DAY_MS)).toBe(true);
  });

  it('第 29 天续期仍被钉在创建 + 30 天', () => {
    const session = createSession(user, { now: T0, remember: true });
    const day29 = T0 + 29 * DAY_MS;
    const touched = touchSession(session, day29);
    expect(touched.expiresAt).toBe(T0 + ABSOLUTE_TTL_MS);
    expect(touched.expiresAt).toBeLessThan(day29 + SLIDING_TTL_MS);
    expect(isSessionValid(touched, user, T0 + ABSOLUTE_TTL_MS - 1)).toBe(true);
    expect(isSessionValid(touched, user, T0 + ABSOLUTE_TTL_MS)).toBe(false);
  });

  it('任何续期都不会超过创建 + 30 天', () => {
    let session = createSession(user, { now: T0, remember: true });
    for (let day = 1; day <= 45; day += 1) {
      session = touchSession(session, T0 + day * DAY_MS);
      expect(session.expiresAt).toBeLessThanOrEqual(T0 + ABSOLUTE_TTL_MS);
    }
  });
});

describe('会话有效性', () => {
  it('用户不存在、userId 对不上、已禁用都失效', () => {
    const session = createSession(user, { now: T0, remember: true });
    expect(isSessionValid(session, undefined, T0 + 1000)).toBe(false);
    expect(isSessionValid(session, fakeUser({ id: 'someone-else' }), T0 + 1000)).toBe(false);
    expect(isSessionValid(session, fakeUser({ disabled: true }), T0 + 1000)).toBe(false);
    expect(isSessionValid(session, user, T0 + 1000)).toBe(true);
  });
});

describe('会话数量上限与吊销', () => {
  it(`第 ${MAX_SESSIONS_PER_USER + 1} 个会话创建后淘汰最旧的一条`, async () => {
    const store = createMemoryStore();
    await store.load();
    const created: Session[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 1; i += 1) {
      // 依次后移 1 秒，lastSeenAt 严格递增，淘汰顺序确定
      created.push(await openSession(store, user, { now: T0 + i * 1000, remember: true }));
    }
    const alive = store.listSessionsOf(user.id);
    expect(alive).toHaveLength(MAX_SESSIONS_PER_USER);
    expect(alive.some((session) => session.id === created[0].id)).toBe(false);
    expect(alive.some((session) => session.id === created[1].id)).toBe(true);
    expect(store.getSession(created[0].id)).toBeUndefined();
  });

  it('并发登录后会话数仍不超过上限', async () => {
    const store = withWriteLatency(createMemoryStore(), 2);
    await store.load();
    await Promise.all(
      Array.from({ length: MAX_SESSIONS_PER_USER + 10 }, (_, i) =>
        openSession(store, user, { now: T0 + i, remember: true }),
      ),
    );
    expect(store.listSessionsOf(user.id).length).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);
  });

  it('吊销保留 exceptId，其余全部失效', async () => {
    const store = createMemoryStore();
    await store.load();
    const keep = await openSession(store, user, { now: T0, remember: true });
    const drop1 = await openSession(store, user, { now: T0 + 1, remember: true });
    const drop2 = await openSession(store, user, { now: T0 + 2, remember: true });
    const otherUser = await openSession(store, fakeUser({ id: 'id-bob', username: 'bob' }), {
      now: T0,
      remember: true,
    });

    await revokeUserSessions(store, user.id, keep.id);

    expect(store.getSession(keep.id)).toBeDefined();
    expect(store.getSession(drop1.id)).toBeUndefined();
    expect(store.getSession(drop2.id)).toBeUndefined();
    expect(store.getSession(otherUser.id)).toBeDefined();
  });
});

describe('再次连接时的校验与续期', () => {
  it('未知会话返回 undefined', async () => {
    const store = createMemoryStore();
    await store.load();
    await expect(authenticate(store, 'nope', T0)).resolves.toBeUndefined();
  });

  it('记住我的会话在再次连接时被续期并落库', async () => {
    const store = createMemoryStore();
    await store.load();
    await store.upsertUser(user);
    const session = await openSession(store, user, { now: T0, remember: true });

    const day6 = T0 + 6 * DAY_MS;
    const result = await authenticate(store, session.id, day6);
    expect(result).toBeDefined();
    expect(result?.user.id).toBe(user.id);
    expect(result?.session.expiresAt).toBe(day6 + SLIDING_TTL_MS);
    expect(store.getSession(session.id)?.expiresAt).toBe(day6 + SLIDING_TTL_MS);
  });

  it('过期会话即使库里有记录也返回 undefined', async () => {
    const store = createMemoryStore();
    await store.load();
    await store.upsertUser(user);
    const session = await openSession(store, user, { now: T0, remember: true });
    await expect(authenticate(store, session.id, T0 + ABSOLUTE_TTL_MS)).resolves.toBeUndefined();
    expect(store.getSession(session.id)?.expiresAt).toBe(session.expiresAt);
  });

  it('审计字段被截断到 100 字符，空串不落盘', () => {
    const session = createSession(user, {
      now: T0,
      remember: true,
      ip: '10.0.0.1',
      ua: 'x'.repeat(500),
    });
    expect(session.ip).toBe('10.0.0.1');
    expect(session.ua).toHaveLength(100);

    const bare = createSession(user, { now: T0, remember: true, ip: '   ', ua: '' });
    expect(bare.ip).toBeUndefined();
    expect(bare.ua).toBeUndefined();
  });
});
describe('落盘节流与审计字段截断', () => {
  it('60 秒内的重复连接不重复写盘，超过间隔才落盘', async () => {
    const store = createMemoryStore();
    await store.load();
    await store.upsertUser(user);
    const session = await openSession(store, user, { now: T0, remember: false });

    // 30 秒后再连接：内存里的会话被更新，但库里的记录保持不动（节流）
    const early = await authenticate(store, session.id, T0 + 30_000);
    expect(early?.session.lastSeenAt).toBe(T0 + 30_000);
    expect(store.getSession(session.id)?.lastSeenAt).toBe(T0);

    // 超过节流间隔：落库
    const late = await authenticate(store, session.id, T0 + 90_000);
    expect(late?.session.lastSeenAt).toBe(T0 + 90_000);
    expect(store.getSession(session.id)?.lastSeenAt).toBe(T0 + 90_000);
  });

  it('记住我的会话在节流窗口内也不会把过期时间写花', async () => {
    const store = createMemoryStore();
    await store.load();
    await store.upsertUser(user);
    const session = await openSession(store, user, { now: T0, remember: true });

    const early = await authenticate(store, session.id, T0 + 30_000);
    expect(early?.session.expiresAt).toBe(T0 + 30_000 + SLIDING_TTL_MS);
    // 库里仍是首次登录时的 7 天，60 秒内不写盘
    expect(store.getSession(session.id)?.expiresAt).toBe(session.expiresAt);
  });

  it('审计字段按码点截断，不劈开代理对', () => {
    const session = createSession(user, {
      now: T0,
      remember: true,
      ua: `a${'😀'.repeat(60)}`,
    });
    expect(session.ua).toBeDefined();
    const ua = session.ua ?? '';
    expect(Array.from(ua).length).toBeLessThanOrEqual(100);
    // 没有落单的代理项（ES2023 lib 没有 String#isWellFormed，这里自己判）
    const lone = Array.from(ua).some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return char.length === 1 && code >= 0xd800 && code <= 0xdfff;
    });
    expect(lone).toBe(false);
  });
});
