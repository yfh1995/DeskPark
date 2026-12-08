import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { AUTH_FILE_NAME, AUTH_STORE_VERSION } from './constants';
import type { Invite, Session, User } from './model';
import { createMutex } from './mutex';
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
   * 别的进程（管理 CLI）改过 auth.json 时重新加载；文件指纹没变则什么都不做并返回 false。
   * 常驻服务每几秒调一次，这样 CLI 建的号 / 改的密码无需重启即可生效。
   */
  reloadIfChanged(): Promise<boolean>;
  /**
   * 独占执行一段「先查后写」的事务：同一时刻只有一段事务在跑，迟到的调用者会排队，
   * **不**会插进正在跑的事务里。回调拿到的 `tx` 是本事务内的读写句柄，
   * 事务结束时把所有改动一次性落盘（单个快照 + 单次 rename），因此
   * 「核销邀请码 + 建用户」这种组合要么全落盘、要么全不落盘。
   * 回调抛错时内存改动回滚，磁盘不动。
   *
   * 注意：事务内请只通过 `tx` 读写。直接调用 store 的写方法会重新排到队尾，
   * 与当前事务互相等待（死锁）。
   */
  withLock<T>(task: (tx: AuthTx) => Promise<T> | T): Promise<T>;
}

/**
 * 事务内的读写句柄。所有方法都是同步的：只改内存并标记脏，落盘由 withLock 统一做。
 * 读方法看到的是本事务已做的改动（read-your-writes）。
 */
export interface AuthTx {
  getUser(id: string): User | undefined;
  getUserByName(username: string): User | undefined;
  listUsers(): User[];
  getSession(id: string): Session | undefined;
  listSessionsOf(userId: string): Session[];
  listInvites(): Invite[];
  upsertUser(user: User): void;
  upsertSession(session: Session): void;
  deleteSession(id: string): void;
  deleteSessionsOf(userId: string, exceptId?: string): void;
  upsertInvite(invite: Invite): void;
  /** 清理过期会话，返回清理条数。 */
  sweepExpired(now: number): number;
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

/* ------------------------------ 跨进程同步 -------------------------------- */
// 管理 CLI 与常驻服务是两个进程，都写同一份 auth.json。这里提供：
// - 文件指纹：判断「磁盘是不是被别的进程改过」；
// - 建议性锁文件：把「读磁盘 → 合并 → 写回」整段串起来，避免两边同时读到旧版本后互相覆盖。

const LOCK_FILE_NAME = `${AUTH_FILE_NAME}.lock`;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MIN_MS = 10;
const LOCK_RETRY_MAX_MS = 40;

/** 文件版本指纹：rename 会换 inode，所以 mtime + size + ino 三者组合足够区分。 */
export interface StoreFingerprint {
  mtimeMs: number;
  size: number;
  ino: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function readFingerprint(file: string): Promise<StoreFingerprint | null> {
  try {
    const info = await stat(file);
    return { mtimeMs: info.mtimeMs, size: info.size, ino: Number(info.ino) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function sameFingerprint(a: StoreFingerprint | null, b: StoreFingerprint | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

/** 进程是否还活着；EPERM 表示存在但无权限访问，仍算活着。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 锁文件是否已陈旧：持有者进程已消失，或写锁后超过 LOCK_STALE_MS 没动静。
 * 内容被截断/手写坏掉时退回用文件 mtime 判年龄。
 */
async function isLockStale(lockPath: string): Promise<boolean> {
  let text: string;
  let mtimeMs: number;
  try {
    const info = await stat(lockPath);
    mtimeMs = info.mtimeMs;
    text = await readFile(lockPath, 'utf8');
  } catch (error) {
    // 检查的瞬间锁被释放了：让调用方直接重试抢锁
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }

  let holder: { pid?: unknown; at?: unknown } | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      holder = parsed as { pid?: unknown; at?: unknown };
    }
  } catch {
    holder = null;
  }

  const at = typeof holder?.at === 'number' ? holder.at : mtimeMs;
  if (Date.now() - at > LOCK_STALE_MS) return true;
  const pid = typeof holder?.pid === 'number' ? holder.pid : Number.NaN;
  return Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
}

/** 抢占锁文件；返回释放函数（调用方必须放在 finally 里）。 */
async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delay = LOCK_RETRY_MIN_MS;

  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      return async () => {
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    if (await isLockStale(lockPath)) {
      // 陈旧锁：持有者已经不存在了。抢占式删除（建议性锁，极端并发下最坏是多方各写一次）
      await unlink(lockPath).catch(() => undefined);
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`等待账号库写锁超时：${lockPath}（可能有其他进程正在写入）`);
    }
    await sleep(delay);
    delay = Math.min(LOCK_RETRY_MAX_MS, delay * 2);
  }
}

async function withFileLock<T>(lockPath: string, task: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(lockPath);
  try {
    return await task();
  } finally {
    await release();
  }
}

/* -------------------------------- 文件实现 -------------------------------- */

/**
 * 单文件 JSON 存储：users / sessions / invites 全量快照。
 * 写入走「临时文件 + rename」原子替换；所有写操作与 withLock 事务共用同一条互斥队列，
 * 同一时刻只有一段临界区在跑，后到者排队（不会与正在跑的事务交错）。
 */
export function createFileStore(dir: string): AuthStore {
  const file = join(dir, AUTH_FILE_NAME);

  const users = new Map<string, User>();
  const usersByName = new Map<string, string>();
  const sessions = new Map<string, Session>();
  const invites = new Map<string, Invite>();

  let loaded = false;
  /** 上次 load / flush 之后磁盘的指纹；对不上就说明别的进程改过文件。 */
  let known: StoreFingerprint | null = null;
  /**
   * 本进程改过 / 删掉的记录（按 id、code）。落盘时若发现磁盘被别的进程改过，
   * 就以磁盘为基线、只叠加这些记录，而不是拿内存快照整份覆盖——
   * 否则 CLI 刚建的账号会被服务进程的下一次 flush 抹掉（真实数据丢失）。
   */
  const dirtyUsers = new Set<string>();
  const deletedUsers = new Set<string>();
  const dirtySessions = new Set<string>();
  const deletedSessions = new Set<string>();
  const dirtyInvites = new Set<string>();
  const deletedInvites = new Set<string>();
  /** 唯一的一条互斥队列：写操作与 withLock 事务都排在这条队上。 */
  const mutex = createMutex();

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

  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    return mutex.run(task);
  }

  /* ------------------------------ 变更记账原语 ----------------------------- */

  function markUserDirty(id: string): void {
    dirtyUsers.add(id);
    deletedUsers.delete(id);
  }

  function markSessionDirty(id: string): void {
    dirtySessions.add(id);
    deletedSessions.delete(id);
  }

  function markSessionDeleted(id: string): void {
    dirtySessions.delete(id);
    deletedSessions.add(id);
  }

  function markInviteDirty(code: string): void {
    dirtyInvites.add(code);
    deletedInvites.delete(code);
  }

  function hasChanges(): boolean {
    return (
      dirtyUsers.size > 0 ||
      deletedUsers.size > 0 ||
      dirtySessions.size > 0 ||
      deletedSessions.size > 0 ||
      dirtyInvites.size > 0 ||
      deletedInvites.size > 0
    );
  }

  function clearChanges(): void {
    dirtyUsers.clear();
    deletedUsers.clear();
    dirtySessions.clear();
    deletedSessions.clear();
    dirtyInvites.clear();
    deletedInvites.clear();
  }

  interface ChangeLog {
    dirtyUsers: string[];
    deletedUsers: string[];
    dirtySessions: string[];
    deletedSessions: string[];
    dirtyInvites: string[];
    deletedInvites: string[];
  }

  function snapshotChanges(): ChangeLog {
    return {
      dirtyUsers: [...dirtyUsers],
      deletedUsers: [...deletedUsers],
      dirtySessions: [...dirtySessions],
      deletedSessions: [...deletedSessions],
      dirtyInvites: [...dirtyInvites],
      deletedInvites: [...deletedInvites],
    };
  }

  function restoreChanges(log: ChangeLog): void {
    clearChanges();
    for (const id of log.dirtyUsers) dirtyUsers.add(id);
    for (const id of log.deletedUsers) deletedUsers.add(id);
    for (const id of log.dirtySessions) dirtySessions.add(id);
    for (const id of log.deletedSessions) deletedSessions.add(id);
    for (const code of log.dirtyInvites) dirtyInvites.add(code);
    for (const code of log.deletedInvites) deletedInvites.add(code);
  }

  /* --------------------------------- 落盘 --------------------------------- */

  async function writeSnapshot(data: AuthStoreSnapshot): Promise<void> {
    const tmp = join(
      dir,
      `.${AUTH_FILE_NAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    const payload = `${JSON.stringify(data, null, 2)}\n`;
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

  /**
   * 合并：磁盘快照为基线，叠加本进程改过 / 删掉的记录，其余一律保留磁盘版本。
   * 这是「CLI 建号不被服务覆盖」的核心——只写自己碰过的那几条。
   */
  function mergeOntoDisk(disk: AuthStoreSnapshot): AuthStoreSnapshot {
    const mergedUsers = new Map<string, User>();
    const nameIndex = new Map<string, string>();
    for (const user of disk.users) {
      mergedUsers.set(user.id, user);
      nameIndex.set(normalizeUsername(user.username), user.id);
    }
    for (const id of deletedUsers) {
      const victim = mergedUsers.get(id);
      if (victim === undefined) continue;
      mergedUsers.delete(id);
      const key = normalizeUsername(victim.username);
      if (nameIndex.get(key) === id) nameIndex.delete(key);
    }
    for (const id of dirtyUsers) {
      const mine = users.get(id);
      if (mine === undefined) continue;
      const key = normalizeUsername(mine.username);
      const owner = nameIndex.get(key);
      // 同名不同 id：本进程刚写的那份优先，磁盘上的同名记录让位（否则索引会重复）
      if (owner !== undefined && owner !== id) mergedUsers.delete(owner);
      mergedUsers.set(id, mine);
      nameIndex.set(key, id);
    }

    const mergedSessions = new Map<string, Session>();
    for (const session of disk.sessions) mergedSessions.set(session.id, session);
    for (const id of deletedSessions) mergedSessions.delete(id);
    for (const id of dirtySessions) {
      const mine = sessions.get(id);
      if (mine !== undefined) mergedSessions.set(id, mine);
    }

    const mergedInvites = new Map<string, Invite>();
    for (const invite of disk.invites) mergedInvites.set(invite.code, invite);
    for (const code of deletedInvites) mergedInvites.delete(code);
    for (const code of dirtyInvites) {
      const mine = invites.get(code);
      if (mine !== undefined) mergedInvites.set(code, mine);
    }

    return {
      version: AUTH_STORE_VERSION,
      users: [...mergedUsers.values()],
      sessions: [...mergedSessions.values()],
      invites: [...mergedInvites.values()],
    };
  }

  /**
   * 落盘。整段「读完 → 合并 → 写回」都在建议性锁里，避免与 CLI 交错。
   * 检测到磁盘被别的进程改过时，以磁盘为基线合并，并把合并结果同步回内存
   * （这样不用重启就能看到 CLI 新建的账号）。
   */
  async function flush(): Promise<void> {
    // mkdir 返回「本次真正创建的第一层目录」；目录已存在时不再动它的权限，
    // 免得把一个共用的数据目录（如 /data）改成 0700 影响同机其它进程。
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created !== undefined) await chmod(dir, 0o700).catch(() => undefined);

    await withFileLock(join(dir, LOCK_FILE_NAME), async () => {
      const current = await readFingerprint(file);
      const externallyChanged = loaded && !sameFingerprint(current, known);

      if (externallyChanged) {
        const merged = mergeOntoDisk(await readFromDisk());
        // 内存跟上磁盘：别的进程新建/禁用的账号立刻可见
        applySnapshot(merged);
        await writeSnapshot(merged);
      } else {
        await writeSnapshot(snapshot());
      }
      known = await readFingerprint(file);
      clearChanges();
    });
  }

  /**
   * 读一份「内部一致」的快照：读前读后指纹一致才算稳定版本，
   * 否则可能读到了别的进程写到一半的文件（rename 是原子的，但这里仍保守重试）。
   */
  async function readStable(): Promise<{
    data: AuthStoreSnapshot;
    fingerprint: StoreFingerprint | null;
  }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await readFingerprint(file);
      const data = await readFromDisk();
      const after = await readFingerprint(file);
      if (sameFingerprint(before, after)) return { data, fingerprint: after };
    }
    return { data: await readFromDisk(), fingerprint: await readFingerprint(file) };
  }

  /**
   * 重载语义：用户 / 邀请码以磁盘为准（CLI 刚写的新状态）；
   * 会话按 id 合并，lastSeenAt 取较新者——内存里刚续期、还没到 60 秒落盘节流的会话
   * 不会因为一次重载被退回旧值（否则 7 天滑动续期会莫名缩短）。
   */
  function applyReloaded(data: AuthStoreSnapshot): void {
    const mergedSessions = data.sessions.map((session) => {
      const mine = sessions.get(session.id);
      if (mine !== undefined && mine.lastSeenAt > session.lastSeenAt) {
        return { ...session, lastSeenAt: mine.lastSeenAt, expiresAt: mine.expiresAt };
      }
      return session;
    });
    applySnapshot({ ...data, sessions: mergedSessions });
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

  /* ----------------------------- 内存改动原语 ----------------------------- */
  // 所有改动都走这里，只改内存并置脏；落盘时机由调用方（单写操作 / 事务结束）决定。

  function writeUser(user: User): void {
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
    markUserDirty(user.id);
  }

  function removeSessionsOf(userId: string, exceptId?: string): number {
    let removed = 0;
    for (const [id, session] of [...sessions]) {
      if (session.userId !== userId || id === exceptId) continue;
      sessions.delete(id);
      markSessionDeleted(id);
      removed += 1;
    }
    return removed;
  }

  function removeExpired(now: number): number {
    let removed = 0;
    for (const [id, session] of [...sessions]) {
      if (now >= session.expiresAt) {
        sessions.delete(id);
        markSessionDeleted(id);
        removed += 1;
      }
    }
    return removed;
  }

  function readTx(): AuthTx {
    return {
      getUser: (id) => users.get(id),
      getUserByName: (username) => {
        const id = usersByName.get(normalizeUsername(username));
        return id === undefined ? undefined : users.get(id);
      },
      listUsers: () => [...users.values()],
      getSession: (id) => sessions.get(id),
      listSessionsOf: (userId) => [...sessions.values()].filter((s) => s.userId === userId),
      listInvites: () => [...invites.values()],
      upsertUser: (user) => writeUser(user),
      upsertSession: (session) => {
        sessions.set(session.id, { ...session });
        markSessionDirty(session.id);
      },
      deleteSession: (id) => {
        if (sessions.delete(id)) markSessionDeleted(id);
      },
      deleteSessionsOf: (userId, exceptId) => {
        removeSessionsOf(userId, exceptId);
      },
      upsertInvite: (invite) => {
        invites.set(invite.code, { ...invite });
        markInviteDirty(invite.code);
      },
      sweepExpired: (now) => removeExpired(now),
    };
  }

  const tx = readTx();

  const store: AuthStore = {
    file,

    async load(): Promise<void> {
      await exclusive(async () => {
        if (loaded) return;
        const { data, fingerprint } = await readStable();
        applySnapshot(data);
        known = fingerprint;
        clearChanges();
      });
    },

    async reloadIfChanged(): Promise<boolean> {
      return exclusive(async () => {
        ensureLoaded();
        const before = await readFingerprint(file);
        if (sameFingerprint(before, known)) return false;
        const { data, fingerprint } = await readStable();
        applyReloaded(data);
        known = fingerprint;
        return true;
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
      await exclusive(async () => {
        ensureLoaded();
        writeUser(user);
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
      await exclusive(async () => {
        ensureLoaded();
        sessions.set(session.id, { ...session });
        markSessionDirty(session.id);
        await flush();
      });
    },

    async deleteSession(id: string): Promise<void> {
      await exclusive(async () => {
        ensureLoaded();
        if (!sessions.delete(id)) return;
        markSessionDeleted(id);
        await flush();
      });
    },

    async deleteSessionsOf(userId: string, exceptId?: string): Promise<void> {
      await exclusive(async () => {
        ensureLoaded();
        if (removeSessionsOf(userId, exceptId) > 0) await flush();
      });
    },

    async sweep(now: number): Promise<number> {
      return exclusive(async () => {
        ensureLoaded();
        const removed = removeExpired(now);
        if (removed > 0) await flush();
        return removed;
      });
    },

    listInvites(): Invite[] {
      ensureLoaded();
      return [...invites.values()];
    },

    async upsertInvite(invite: Invite): Promise<void> {
      await exclusive(async () => {
        ensureLoaded();
        invites.set(invite.code, { ...invite });
        markInviteDirty(invite.code);
        await flush();
      });
    },

    async withLock<T>(task: (handle: AuthTx) => Promise<T> | T): Promise<T> {
      return exclusive(async () => {
        ensureLoaded();
        // 回滚点：值对象都是整体替换、不就地修改，所以按条目备份即可
        const backup = {
          users: [...users.entries()],
          usersByName: [...usersByName.entries()],
          sessions: [...sessions.entries()],
          invites: [...invites.entries()],
          changes: snapshotChanges(),
        };
        clearChanges();
        try {
          const result = await task(tx);
          if (hasChanges()) await flush();
          return result;
        } catch (error) {
          users.clear();
          usersByName.clear();
          sessions.clear();
          invites.clear();
          for (const [id, user] of backup.users) users.set(id, user);
          for (const [name, id] of backup.usersByName) usersByName.set(name, id);
          for (const [id, session] of backup.sessions) sessions.set(id, session);
          for (const [code, invite] of backup.invites) invites.set(code, invite);
          restoreChanges(backup.changes);
          throw error;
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
