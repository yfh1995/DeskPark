import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { AUTH_FILE_NAME, AUTH_STORE_VERSION } from './constants';
import type { Invite, Session, User } from './model';
import { normalizeUsername } from './password';

/** auth.json 的完整结构（version 用于日后迁移，第一版只认 1）。 */
export interface AuthStoreSnapshot {
  version: number;
  users: User[];
  sessions: Session[];
  invites: Invite[];
}

export interface AuthStore {
  /** 快照文件绝对路径，便于运维与测试断言。 */
  readonly file: string;
  load(): Promise<void>;
  getUser(id: string): User | undefined;
  getUserByName(username: string): User | undefined;
  listUsers(): User[];
  upsertUser(user: User): Promise<void>;
  getSession(id: string): Session | undefined;
  listSessionsOf(userId: string): Session[];
  upsertSession(session: Session): Promise<void>;
  deleteSession(id: string): Promise<void>;
  deleteSessionsOf(userId: string, exceptId?: string): Promise<void>;
  /** 清理过期会话，返回清理条数。 */
  sweep(now: number): Promise<number>;
  listInvites(): Invite[];
  upsertInvite(invite: Invite): Promise<void>;
  /**
   * 在串行写队列的临界区内执行回调：同一时刻只有一段临界区在跑，用于「先查后写」的复合操作
   * （注册时检查重名、核销邀请码），否则并发下会两条都写成功。
   * 回调内可以安全调用本 store 的写方法（内联执行，不会自我等待）。
   * 注意内联是全局开关：临界区内其它来源的写也会并入本次临界区。这只会让临界区变长，
   * 不会丢写——每次落盘写的都是当时完整的内存快照。
   */
  withLock<T>(task: () => Promise<T> | T): Promise<T>;
}

/** 只读账号 + 写入账号的窄接口，卡 B 可按需注入。 */
export type UserStore = Pick<AuthStore, 'getUser' | 'getUserByName' | 'listUsers' | 'upsertUser'>;

export type SessionStore = Pick<
  AuthStore,
  'getSession' | 'listSessionsOf' | 'upsertSession' | 'deleteSession' | 'deleteSessionsOf' | 'sweep'
>;

export type InviteStore = Pick<AuthStore, 'listInvites' | 'upsertInvite'>;

/* ------------------------------- 运行时校验 ------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isPasswordHash(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value.algo === 'scrypt' &&
    isCount(value.N) &&
    isCount(value.r) &&
    isCount(value.p) &&
    isCount(value.keylen) &&
    typeof value.salt === 'string' &&
    typeof value.hash === 'string'
  );
}

function isUser(value: unknown): value is User {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.username === 'string' &&
    typeof value.displayName === 'string' &&
    isOptionalString(value.avatar) &&
    isPasswordHash(value.pw) &&
    (value.role === 'owner' || value.role === 'member') &&
    typeof value.disabled === 'boolean' &&
    typeof value.createdAt === 'number' &&
    typeof value.lastLoginAt === 'number'
  );
}

function isSession(value: unknown): value is Session {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.userId === 'string' &&
    typeof value.createdAt === 'number' &&
    typeof value.lastSeenAt === 'number' &&
    typeof value.expiresAt === 'number' &&
    typeof value.remember === 'boolean' &&
    isOptionalString(value.ip) &&
    isOptionalString(value.ua)
  );
}

function isInvite(value: unknown): value is Invite {
  if (!isRecord(value)) return false;
  return (
    typeof value.code === 'string' &&
    typeof value.createdAt === 'number' &&
    isOptionalString(value.usedBy) &&
    (value.usedAt === undefined || typeof value.usedAt === 'number') &&
    (value.expiresAt === undefined || typeof value.expiresAt === 'number')
  );
}

function parseSnapshot(text: string): AuthStoreSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${AUTH_FILE_NAME} 不是合法 JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${AUTH_FILE_NAME} 结构非法：期望对象`);
  if (parsed.version !== AUTH_STORE_VERSION) {
    throw new Error(
      `${AUTH_FILE_NAME} 版本不支持：期望 ${AUTH_STORE_VERSION}，实际 ${String(parsed.version)}`,
    );
  }
  const { users, sessions, invites } = parsed;
  if (!Array.isArray(users) || !users.every(isUser)) {
    throw new Error(`${AUTH_FILE_NAME} 结构非法：users`);
  }
  if (!Array.isArray(sessions) || !sessions.every(isSession)) {
    throw new Error(`${AUTH_FILE_NAME} 结构非法：sessions`);
  }
  if (!Array.isArray(invites) || !invites.every(isInvite)) {
    throw new Error(`${AUTH_FILE_NAME} 结构非法：invites`);
  }
  return { version: AUTH_STORE_VERSION, users, sessions, invites };
}

/* -------------------------------- 文件实现 -------------------------------- */

/**
 * 单文件 JSON 存储：users / sessions / invites 全量快照。
 * 写入走「临时文件 + rename」原子替换，且所有写操作共用一条串行队列，
 * 避免并发写互相覆盖（后写者基于旧快照把别人刚写的记录抹掉）。
 */
export function createFileStore(dir: string): AuthStore {
  const file = join(dir, AUTH_FILE_NAME);

  const users = new Map<string, User>();
  const usersByName = new Map<string, string>();
  const sessions = new Map<string, Session>();
  const invites = new Map<string, Invite>();

  let loaded = false;
  let tail: Promise<unknown> = Promise.resolve();

  function ensureLoaded(): void {
    if (!loaded) throw new Error('AuthStore 尚未 load()，禁止直接读写');
  }

  function snapshot(): AuthStoreSnapshot {
    return {
      version: AUTH_STORE_VERSION,
      users: [...users.values()],
      sessions: [...sessions.values()],
      invites: [...invites.values()],
    };
  }

  /** 临界区标记：进入 withLock 回调后，写操作改为内联执行，避免自己等自己。 */
  let lockHeld = false;

  /** 串行队列：前一个任务失败也必须继续跑后面的任务。 */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (lockHeld) return Promise.resolve().then(task);
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function flush(): Promise<void> {
    // mkdir 返回「本次真正创建的第一层目录」；目录已存在时不再动它的权限，
    // 免得把一个共用的数据目录（如 /data）改成 0700 影响同机其它进程。
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created !== undefined) await chmod(dir, 0o700).catch(() => undefined);
    const tmp = join(
      dir,
      `.${AUTH_FILE_NAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const payload = `${JSON.stringify(snapshot(), null, 2)}\n`;
    try {
      const handle = await open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // umask 会影响 open 的 mode，显式 chmod 兜底
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, file);
      await chmod(file, 0o600).catch(() => undefined);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  function applySnapshot(data: AuthStoreSnapshot): void {
    users.clear();
    usersByName.clear();
    sessions.clear();
    invites.clear();
    for (const user of data.users) {
      const key = normalizeUsername(user.username);
      if (usersByName.has(key)) {
        throw new Error(`${AUTH_FILE_NAME} 结构非法：用户名重复 ${key}`);
      }
      users.set(user.id, { ...user });
      usersByName.set(key, user.id);
    }
    for (const session of data.sessions) sessions.set(session.id, { ...session });
    for (const invite of data.invites) invites.set(invite.code, { ...invite });
    loaded = true;
  }

  async function readFromDisk(): Promise<AuthStoreSnapshot> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT')
        return { version: AUTH_STORE_VERSION, users: [], sessions: [], invites: [] };
      throw error;
    }
    return parseSnapshot(text);
  }

  const store: AuthStore = {
    file,

    async load(): Promise<void> {
      await enqueue(async () => {
        if (loaded) return;
        applySnapshot(await readFromDisk());
      });
    },

    getUser(id: string): User | undefined {
      ensureLoaded();
      return users.get(id);
    },

    getUserByName(username: string): User | undefined {
      ensureLoaded();
      const id = usersByName.get(normalizeUsername(username));
      return id === undefined ? undefined : users.get(id);
    },

    listUsers(): User[] {
      ensureLoaded();
      return [...users.values()];
    },

    async upsertUser(user: User): Promise<void> {
      await enqueue(async () => {
        ensureLoaded();
        const key = normalizeUsername(user.username);
        // 落库的用户名必须是归一化后的形态，否则索引与数据会分叉
        if (key !== user.username) {
          throw new Error(`用户名必须是小写归一化后的形式：${user.username}`);
        }
        const owner = usersByName.get(key);
        if (owner !== undefined && owner !== user.id) {
          throw new Error(`用户名已被占用：${key}`);
        }
        const previous = users.get(user.id);
        if (previous !== undefined && normalizeUsername(previous.username) !== key) {
          usersByName.delete(normalizeUsername(previous.username));
        }
        // 存副本：调用方之后就地修改自己的对象，不应该悄悄改掉内存里的库
        users.set(user.id, { ...user });
        usersByName.set(key, user.id);
        await flush();
      });
    },

    getSession(id: string): Session | undefined {
      ensureLoaded();
      return sessions.get(id);
    },

    listSessionsOf(userId: string): Session[] {
      ensureLoaded();
      return [...sessions.values()].filter((session) => session.userId === userId);
    },

    async upsertSession(session: Session): Promise<void> {
      await enqueue(async () => {
        ensureLoaded();
        sessions.set(session.id, { ...session });
        await flush();
      });
    },

    async deleteSession(id: string): Promise<void> {
      await enqueue(async () => {
        ensureLoaded();
        if (!sessions.delete(id)) return;
        await flush();
      });
    },

    async deleteSessionsOf(userId: string, exceptId?: string): Promise<void> {
      await enqueue(async () => {
        ensureLoaded();
        let changed = false;
        for (const [id, session] of [...sessions]) {
          if (session.userId !== userId || id === exceptId) continue;
          sessions.delete(id);
          changed = true;
        }
        if (changed) await flush();
      });
    },

    async sweep(now: number): Promise<number> {
      return enqueue(async () => {
        ensureLoaded();
        let removed = 0;
        for (const [id, session] of [...sessions]) {
          if (now >= session.expiresAt) {
            sessions.delete(id);
            removed += 1;
          }
        }
        if (removed > 0) await flush();
        return removed;
      });
    },

    listInvites(): Invite[] {
      ensureLoaded();
      return [...invites.values()];
    },

    async upsertInvite(invite: Invite): Promise<void> {
      await enqueue(async () => {
        ensureLoaded();
        invites.set(invite.code, { ...invite });
        await flush();
      });
    },

    async withLock<T>(task: () => Promise<T> | T): Promise<T> {
      return enqueue(async () => {
        const wasHeld = lockHeld;
        lockHeld = true;
        try {
          return await task();
        } finally {
          lockHeld = wasHeld;
        }
      });
    },
  };

  return store;
}

/** 目录是否已存在且是一个常规文件（运维/测试辅助）。 */
export async function isRegularFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}
