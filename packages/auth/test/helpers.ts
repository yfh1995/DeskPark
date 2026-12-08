import { DAY_MS } from '../src/constants';
import type { Invite, PasswordHash, Session, User } from '../src/model';
import type { AuthStore } from '../src/store';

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

/** 给写操作加固定延迟，模拟真实文件存储的 IO 窗口（用于暴露「先查后写」的竞态）。 */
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
    withLock: <T>(task: () => Promise<T> | T): Promise<T> => store.withLock(task),
  };
}

/** 与 createFileStore 同接口的内存实现，供领域层单测使用（无 IO、无持久化）。 */
export function createMemoryStore(): AuthStore {
  const users = new Map<string, User>();
  const byName = new Map<string, string>();
  const sessions = new Map<string, Session>();
  const invites = new Map<string, Invite>();

  let tail: Promise<unknown> = Promise.resolve();

  return {
    file: '<memory>',

    async load(): Promise<void> {},

    getUser(id: string): User | undefined {
      return users.get(id);
    },

    getUserByName(username: string): User | undefined {
      const id = byName.get(username.trim().toLowerCase());
      return id === undefined ? undefined : users.get(id);
    },

    listUsers(): User[] {
      return [...users.values()];
    },

    async upsertUser(user: User): Promise<void> {
      const key = user.username;
      const owner = byName.get(key);
      if (owner !== undefined && owner !== user.id) throw new Error(`用户名已被占用：${key}`);
      const previous = users.get(user.id);
      if (previous && previous.username !== key) byName.delete(previous.username);
      users.set(user.id, { ...user });
      byName.set(key, user.id);
    },

    async withLock<T>(task: () => Promise<T> | T): Promise<T> {
      const run = tail.then(
        () => task(),
        () => task(),
      );
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    getSession(id: string): Session | undefined {
      return sessions.get(id);
    },

    listSessionsOf(userId: string): Session[] {
      return [...sessions.values()].filter((session) => session.userId === userId);
    },

    async upsertSession(session: Session): Promise<void> {
      sessions.set(session.id, { ...session });
    },

    async deleteSession(id: string): Promise<void> {
      sessions.delete(id);
    },

    async deleteSessionsOf(userId: string, exceptId?: string): Promise<void> {
      for (const [id, session] of [...sessions]) {
        if (session.userId === userId && id !== exceptId) sessions.delete(id);
      }
    },

    async sweep(now: number): Promise<number> {
      let removed = 0;
      for (const [id, session] of [...sessions]) {
        if (now >= session.expiresAt) {
          sessions.delete(id);
          removed += 1;
        }
      }
      return removed;
    },

    listInvites(): Invite[] {
      return [...invites.values()];
    },

    async upsertInvite(invite: Invite): Promise<void> {
      invites.set(invite.code, { ...invite });
    },
  };
}
