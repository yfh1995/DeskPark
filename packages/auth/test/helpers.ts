import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DAY_MS } from '../src/constants';
import type { Invite, PasswordHash, Session, User } from '../src/model';
import { createMutex } from '../src/mutex';
import { normalizeUsername } from '../src/password';
import { createFileStore, type AuthStore, type AuthTx } from '../src/store';

/** 固定时间基准，避免测试依赖真实时钟。 */
export const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
export { DAY_MS };

/** 结构合法的假哈希：存储/会话测试不需要真跑 scrypt。 */
export const FAKE_HASH: PasswordHash = {
  algo: 'scrypt',
  N: 32768,
  r: 8,
  p: 1,
  keylen: 32,
  salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
};

export function fakeUser(patch: Partial<User> = {}): User {
  const username = patch.username ?? 'alice';
  return {
    id: `id-${username}`,
    username,
    displayName: username,
    pw: FAKE_HASH,
    role: 'member',
    disabled: false,
    createdAt: T0,
    lastLoginAt: T0,
    ...patch,
  };
}

export function fakeSession(patch: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    userId: 'id-alice',
    createdAt: T0,
    lastSeenAt: T0,
    expiresAt: T0 + DAY_MS,
    remember: true,
    ...patch,
  };
}

export function fakeInvite(patch: Partial<Invite> = {}): Invite {
  return { code: 'ABCD2345', createdAt: T0, ...patch };
}

/** 真实文件存储（临时目录），用于验证生产实现本身，而不是替身。 */
export async function createTmpFileStore(): Promise<{ store: AuthStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'park-auth-'));
  const store = createFileStore(dir);
  await store.load();
  return { store, dir };
}

/**
 * 给公开写操作加固定延迟，模拟真实文件存储的 IO 窗口（用于验证「迟到的写必须排队」）。
 * 事务体的耗时由调用方自己控制（在 withLock 里 await），不需要替身再延迟。
 */
export function withWriteLatency(store: AuthStore, ms: number): AuthStore {
  const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  return {
    ...store,
    async upsertUser(user) {
      await delay();
      return store.upsertUser(user);
    },
    async upsertSession(session) {
      await delay();
      return store.upsertSession(session);
    },
    async upsertInvite(invite) {
      await delay();
      return store.upsertInvite(invite);
    },
    withLock: <T>(task: (tx: AuthTx) => Promise<T> | T): Promise<T> => store.withLock(task),
  };
}

/**
 * 与 createFileStore 同接口的内存实现（无 IO、无持久化），供领域层单测使用。
 * 互斥与事务语义必须与生产实现一致：迟到的调用者排队，事务结束时一次性「落盘」（这里为空操作）。
 */
export function createMemoryStore(): AuthStore {
  const users = new Map<string, User>();
  const byName = new Map<string, string>();
  const sessions = new Map<string, Session>();
  const invites = new Map<string, Invite>();
  const mutex = createMutex();

  function writeUser(user: User): void {
    const key = normalizeUsername(user.username);
    if (key !== user.username) throw new Error(`用户名必须是小写归一化后的形式：${user.username}`);
    const owner = byName.get(key);
    if (owner !== undefined && owner !== user.id) throw new Error(`用户名已被占用：${key}`);
    const previous = users.get(user.id);
    if (previous !== undefined && normalizeUsername(previous.username) !== key) {
      byName.delete(normalizeUsername(previous.username));
    }
    users.set(user.id, { ...user });
    byName.set(key, user.id);
  }

  const tx: AuthTx = {
    getUser: (id) => users.get(id),
    getUserByName: (username) => {
      const id = byName.get(normalizeUsername(username));
      return id === undefined ? undefined : users.get(id);
    },
    listUsers: () => [...users.values()],
    getSession: (id) => sessions.get(id),
    listSessionsOf: (userId) => [...sessions.values()].filter((s) => s.userId === userId),
    listInvites: () => [...invites.values()],
    upsertUser: (user) => writeUser(user),
    deleteUser: (id) => {
      const victim = users.get(id);
      if (victim !== undefined) byName.delete(normalizeUsername(victim.username));
      users.delete(id);
      for (const [sid, session] of [...sessions]) {
        if (session.userId === id) sessions.delete(sid);
      }
    },
    upsertSession: (session) => {
      sessions.set(session.id, { ...session });
    },
    deleteSession: (id) => {
      sessions.delete(id);
    },
    deleteSessionsOf: (userId, exceptId) => {
      for (const [id, session] of [...sessions]) {
        if (session.userId === userId && id !== exceptId) sessions.delete(id);
      }
    },
    upsertInvite: (invite) => {
      invites.set(invite.code, { ...invite });
    },
    sweepExpired: (now) => {
      let removed = 0;
      for (const [id, session] of [...sessions]) {
        if (now >= session.expiresAt) {
          sessions.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
  };

  return {
    file: '<memory>',

    async load(): Promise<void> {},

    async reloadIfChanged(): Promise<boolean> {
      // 内存实现没有「别的进程」，永远不会重载
      return false;
    },

    getUser(id: string): User | undefined {
      return users.get(id);
    },

    getUserByName(username: string): User | undefined {
      return tx.getUserByName(username);
    },

    listUsers(): User[] {
      return [...users.values()];
    },

    async upsertUser(user: User): Promise<void> {
      return mutex.run(async () => writeUser(user));
    },

    async deleteUser(id: string): Promise<void> {
      return mutex.run(async () => tx.deleteUser(id));
    },

    getSession(id: string): Session | undefined {
      return sessions.get(id);
    },

    listSessionsOf(userId: string): Session[] {
      return tx.listSessionsOf(userId);
    },

    async upsertSession(session: Session): Promise<void> {
      return mutex.run(async () => {
        sessions.set(session.id, { ...session });
      });
    },

    async deleteSession(id: string): Promise<void> {
      return mutex.run(async () => {
        sessions.delete(id);
      });
    },

    async deleteSessionsOf(userId: string, exceptId?: string): Promise<void> {
      return mutex.run(async () => {
        tx.deleteSessionsOf(userId, exceptId);
      });
    },

    async sweep(now: number): Promise<number> {
      return mutex.run(async () => tx.sweepExpired(now));
    },

    listInvites(): Invite[] {
      return [...invites.values()];
    },

    async upsertInvite(invite: Invite): Promise<void> {
      return mutex.run(async () => {
        invites.set(invite.code, { ...invite });
      });
    },

    async withLock<T>(task: (handle: AuthTx) => Promise<T> | T): Promise<T> {
      return mutex.run(async () => {
        const backup = {
          users: [...users.entries()],
          byName: [...byName.entries()],
          sessions: [...sessions.entries()],
          invites: [...invites.entries()],
        };
        try {
          return await task(tx);
        } catch (error) {
          users.clear();
          byName.clear();
          sessions.clear();
          invites.clear();
          for (const [id, user] of backup.users) users.set(id, user);
          for (const [name, id] of backup.byName) byName.set(name, id);
          for (const [id, session] of backup.sessions) sessions.set(id, session);
          for (const [code, invite] of backup.invites) invites.set(code, invite);
          throw error;
        }
      });
    },
  };
}
