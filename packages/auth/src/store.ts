import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { ABSOLUTE_TTL_MS, AUTH_FILE_NAME, AUTH_STORE_VERSION } from './constants';
import type { Invite, Session, User } from './model';
import { createMutex } from './mutex';
import { normalizeUsername } from './password';

/**
 * 墓碑：id -> 删除时间（ms）。删除是权威操作，墓碑随快照一起落盘，
 * 否则另一个持有旧内存的进程（服务端续期、记录登录）会把它复活。
 * 旧版本文件没有这个字段，读取时按空处理。
 */
export interface StoreTombstones {
  users: Record<string, number>;
  sessions: Record<string, number>;
  invites: Record<string, number>;
}

/** auth.json 的完整结构（version 用于日后迁移，第一版只认 1）。 */
export interface AuthStoreSnapshot {
  version: number;
  users: User[];
  sessions: Session[];
  invites: Invite[];
  tombstones?: StoreTombstones;
}

export interface AuthStore {
  /** 快照文件绝对路径，便于运维与测试断言。 */
  readonly file: string;
  load(): Promise<void>;
  getUser(id: string): User | undefined;
  getUserByName(username: string): User | undefined;
  listUsers(): User[];
  upsertUser(user: User): Promise<void>;
  /** 删除账号（连带其会话），并留下不可被其他进程复活的墓碑。 */
  deleteUser(id: string): Promise<void>;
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
  deleteUser(id: string): void;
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

/** 墓碑字段解析：旧文件没有该字段（或内容被手改坏）时按空处理，不报错。 */
function parseTombstones(raw: unknown): StoreTombstones {
  const pick = (value: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    if (!isRecord(value)) return out;
    for (const [key, ts] of Object.entries(value)) {
      if (typeof ts === 'number' && Number.isFinite(ts)) out[key] = ts;
    }
    return out;
  };
  if (!isRecord(raw)) return { users: {}, sessions: {}, invites: {} };
  return { users: pick(raw.users), sessions: pick(raw.sessions), invites: pick(raw.invites) };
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
  return {
    version: AUTH_STORE_VERSION,
    users,
    sessions,
    invites,
    tombstones: parseTombstones(parsed.tombstones),
  };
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
   * 本进程改过的记录（按 id、code）。落盘时若发现磁盘被别的进程改过，
   * 就以磁盘为基线、只叠加这些记录，而不是拿内存快照整份覆盖——
   * 否则 CLI 刚建的账号会被服务进程的下一次 flush 抹掉（真实数据丢失）。
   */
  const dirtyUsers = new Set<string>();
  const dirtySessions = new Set<string>();
  const dirtyInvites = new Set<string>();
  /**
   * 墓碑：删除是权威操作，落盘后任何进程都不得复活。
   * 这是「CLI 吊销的会话被服务端续期写回」的反向防线。
   */
  const deadUsers = new Map<string, number>();
  const deadSessions = new Map<string, number>();
  const deadInvites = new Map<string, number>();
  /** 本进程新建的记录：只有它们允许在磁盘缺失时（重新）出现。 */
  const createdUsers = new Set<string>();
  const createdSessions = new Set<string>();
  const createdInvites = new Set<string>();
  /**
   * 本进程动过管理字段（密码/禁用/角色/用户名）的用户：这些字段本地可以压过磁盘。
   * 由 writeUser 读写前后对比自动识别，CLI 与 api 改密都走同一处，不需要调用方声明。
   */
  const adminTouchedUsers = new Set<string>();
  /** 本进程是否有待落盘改动（含删除）。 */
  let touched = false;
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
      tombstones: {
        users: Object.fromEntries(deadUsers),
        sessions: Object.fromEntries(deadSessions),
        invites: Object.fromEntries(deadInvites),
      },
    };
  }

  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    return mutex.run(task);
  }

  /* ------------------------------ 变更记账原语 ----------------------------- */

  function markUserDirty(id: string): void {
    dirtyUsers.add(id);
    touched = true;
  }

  function markSessionDirty(id: string): void {
    dirtySessions.add(id);
    touched = true;
  }

  function markInviteDirty(code: string): void {
    dirtyInvites.add(code);
    touched = true;
  }

  /** 会话若在墓碑里，墓碑时间不晚于它的创建时间则视为已删除。 */
  function isSessionBuried(session: Session): boolean {
    const ts = deadSessions.get(session.id);
    return ts !== undefined && ts >= session.createdAt;
  }

  /** 用户若在墓碑里，墓碑不早于创建时间则视为已删除。 */
  function isUserBuried(user: User): boolean {
    const ts = deadUsers.get(user.id);
    return ts !== undefined && ts >= user.createdAt;
  }

  function burySession(id: string, ts: number): void {
    deadSessions.set(id, ts);
    createdSessions.delete(id);
    dirtySessions.delete(id);
    sessions.delete(id);
    touched = true;
  }

  function buryUser(id: string, ts: number): void {
    const victim = users.get(id);
    deadUsers.set(id, ts);
    createdUsers.delete(id);
    adminTouchedUsers.delete(id);
    dirtyUsers.delete(id);
    if (victim !== undefined) {
      usersByName.delete(normalizeUsername(victim.username));
      users.delete(id);
    }
    for (const session of [...sessions.values()]) {
      if (session.userId === id) burySession(session.id, ts);
    }
    touched = true;
  }

  function hasChanges(): boolean {
    return touched || dirtyUsers.size > 0 || dirtySessions.size > 0 || dirtyInvites.size > 0;
  }

  function clearChanges(): void {
    dirtyUsers.clear();
    dirtySessions.clear();
    dirtyInvites.clear();
    // 管理字段已经落盘，之后一律以磁盘为准（避免长期霸占管理字段的写权）
    adminTouchedUsers.clear();
    touched = false;
  }

  interface ChangeLog {
    dirtyUsers: string[];
    dirtySessions: string[];
    dirtyInvites: string[];
    deadUsers: [string, number][];
    deadSessions: [string, number][];
    deadInvites: [string, number][];
    createdUsers: string[];
    createdSessions: string[];
    createdInvites: string[];
    adminTouchedUsers: string[];
    touched: boolean;
  }

  function snapshotChanges(): ChangeLog {
    return {
      dirtyUsers: [...dirtyUsers],
      dirtySessions: [...dirtySessions],
      dirtyInvites: [...dirtyInvites],
      deadUsers: [...deadUsers.entries()],
      deadSessions: [...deadSessions.entries()],
      deadInvites: [...deadInvites.entries()],
      createdUsers: [...createdUsers],
      createdSessions: [...createdSessions],
      createdInvites: [...createdInvites],
      adminTouchedUsers: [...adminTouchedUsers],
      touched,
    };
  }

  function restoreChanges(log: ChangeLog): void {
    clearChanges();
    for (const id of log.dirtyUsers) dirtyUsers.add(id);
    for (const id of log.dirtySessions) dirtySessions.add(id);
    for (const code of log.dirtyInvites) dirtyInvites.add(code);
    for (const map of [deadUsers, deadSessions, deadInvites]) map.clear();
    for (const [id, ts] of log.deadUsers) deadUsers.set(id, ts);
    for (const [id, ts] of log.deadSessions) deadSessions.set(id, ts);
    for (const [code, ts] of log.deadInvites) deadInvites.set(code, ts);
    for (const set of [createdUsers, createdSessions, createdInvites, adminTouchedUsers])
      set.clear();
    for (const id of log.createdUsers) createdUsers.add(id);
    for (const id of log.createdSessions) createdSessions.add(id);
    for (const code of log.createdInvites) createdInvites.add(code);
    for (const id of log.adminTouchedUsers) adminTouchedUsers.add(id);
    touched = log.touched;
  }

  /** 把磁盘上的墓碑并入本地（取较新时间戳），之后本地 flush 会继续把它们写回去。 */
  function adoptTombstones(from: StoreTombstones | undefined): void {
    const adopt = (map: Map<string, number>, disk: Record<string, number> | undefined): void => {
      if (disk === undefined) return;
      for (const [key, ts] of Object.entries(disk)) {
        const current = map.get(key);
        if (current === undefined || ts > current) map.set(key, ts);
      }
    };
    adopt(deadUsers, from?.users);
    adopt(deadSessions, from?.sessions);
    adopt(deadInvites, from?.invites);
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
   * 用户合并：管理字段（密码/禁用/角色/用户名）以磁盘为准，运行期字段以本地为准。
   * 只有本进程动过管理字段（或被本进程新建）时才允许本地压过磁盘。
   */
  function mergeUser(onDisk: User, mine: User): User {
    // 只有「本进程改过管理字段且还没落盘」时才算数；落盘一次之后 adminTouched 会被清掉，
    // 否则这个进程会一直用内存里的旧 disabled/pw 压过管理 CLI 刚写的值。
    const adminWins = adminTouchedUsers.has(mine.id);
    const base = adminWins ? mine : onDisk;

    const merged: User = {
      id: base.id,
      username: adminWins ? mine.username : onDisk.username,
      displayName: mine.displayName.length > 0 ? mine.displayName : onDisk.displayName,
      pw: adminWins ? mine.pw : onDisk.pw,
      role: adminWins ? mine.role : onDisk.role,
      disabled: adminWins ? mine.disabled : onDisk.disabled,
      createdAt: Math.min(onDisk.createdAt, mine.createdAt),
      // 运行期字段：登录时间取较大值，避免本地更晚的登录被磁盘旧值盖掉
      lastLoginAt: Math.max(onDisk.lastLoginAt, mine.lastLoginAt),
    };
    const avatar = mine.avatar ?? onDisk.avatar;
    if (avatar !== undefined) merged.avatar = avatar;
    return merged;
  }

  /** 会话合并：谁更晚活跃听谁的，有效期取较晚者（外部可能续期过）。 */
  function mergeSession(onDisk: Session, mine: Session): Session {
    const newer = mine.lastSeenAt > onDisk.lastSeenAt ? mine : onDisk;
    return {
      ...newer,
      createdAt: Math.min(onDisk.createdAt, mine.createdAt),
      lastSeenAt: Math.max(onDisk.lastSeenAt, mine.lastSeenAt),
      expiresAt: Math.max(onDisk.expiresAt, mine.expiresAt),
    };
  }

  /** 邀请码合并：先核销者永久有效，已核销的一方不能被改回未核销。 */
  function mergeInvite(onDisk: Invite, mine: Invite): Invite {
    if (onDisk.usedBy !== undefined) return onDisk;
    if (mine.usedBy !== undefined) return mine;
    const expiresAt = mine.expiresAt ?? onDisk.expiresAt;
    return expiresAt === undefined
      ? { ...onDisk, createdAt: Math.min(onDisk.createdAt, mine.createdAt) }
      : { ...onDisk, createdAt: Math.min(onDisk.createdAt, mine.createdAt), expiresAt };
  }

  /**
   * 合并：磁盘快照为基线，叠加本进程改过的记录；删除靠墓碑绝对权威。
   * 规则要点：
   * - 有墓碑且墓碑不早于记录创建时间 → 不出现在结果里（除非本进程在墓碑后重建）；
   * - 本地脏记录若磁盘上已不存在且不是本进程新建 → 丢弃（外部删除优先，不复活）；
   * - 用户按字段合并，管理员写的密码/禁用状态不会被运行期写入回滚。
   */
  function mergeOntoDisk(disk: AuthStoreSnapshot): AuthStoreSnapshot {
    // 先并入磁盘墓碑：之后本地写回的快照也带着它们，别的进程同样复活不了
    adoptTombstones(disk.tombstones);

    const mergedUsers = new Map<string, User>();
    for (const user of disk.users) mergedUsers.set(user.id, user);
    for (const [id, ts] of deadUsers) {
      const current = mergedUsers.get(id);
      if (current !== undefined && ts >= current.createdAt) mergedUsers.delete(id);
    }
    for (const id of dirtyUsers) {
      const mine = users.get(id);
      if (mine === undefined) continue;
      const onDisk = mergedUsers.get(id);
      // 磁盘上已经没有且不是本进程新建：外部删除了它，不许复活
      if (onDisk === undefined && !createdUsers.has(id)) continue;
      const buried = deadUsers.get(id);
      if (buried !== undefined && buried >= mine.createdAt) continue;
      mergedUsers.set(id, onDisk === undefined ? mine : mergeUser(onDisk, mine));
    }

    // 非脏记录也按字段合并一次：本地更晚的 lastLoginAt / 显示名不会被磁盘旧值盖掉，
    // 但管理字段仍以磁盘为准（CLI 刚禁用的账号不会在这里被改回启用）。
    for (const [id, mine] of users) {
      if (dirtyUsers.has(id)) continue;
      const onDisk = mergedUsers.get(id);
      if (onDisk === undefined) continue; // 外部删除优先，不复活
      const buried = deadUsers.get(id);
      if (buried !== undefined && buried >= mine.createdAt) continue;
      mergedUsers.set(id, mergeUser(onDisk, mine));
    }

    // 用户名唯一：本进程刚写的那份优先，另一条让位
    const nameIndex = new Map<string, string>();
    for (const user of [...mergedUsers.values()]) {
      const key = normalizeUsername(user.username);
      const owner = nameIndex.get(key);
      if (owner === undefined) {
        nameIndex.set(key, user.id);
        continue;
      }
      const keepMine = dirtyUsers.has(user.id);
      if (keepMine) {
        mergedUsers.delete(owner);
        nameIndex.set(key, user.id);
      } else {
        mergedUsers.delete(user.id);
      }
    }

    const mergedSessions = new Map<string, Session>();
    for (const session of disk.sessions) mergedSessions.set(session.id, session);
    for (const [id, ts] of deadSessions) {
      const current = mergedSessions.get(id);
      if (current !== undefined && ts >= current.createdAt && !createdSessions.has(id)) {
        mergedSessions.delete(id);
      }
    }
    for (const id of dirtySessions) {
      const mine = sessions.get(id);
      if (mine === undefined) continue;
      if (isSessionBuried(mine)) continue;
      const onDisk = mergedSessions.get(id);
      if (onDisk === undefined && !createdSessions.has(id)) continue;
      mergedSessions.set(id, onDisk === undefined ? mine : mergeSession(onDisk, mine));
    }
    // 非脏会话也取「更晚活跃」的一方：本进程刚续期、还没到 60s 落盘节流的记录
    // 不会因为一次重载被退回旧值（否则 7 天滑动续期会莫名缩短）。
    for (const [id, mine] of sessions) {
      if (dirtySessions.has(id)) continue;
      const onDisk = mergedSessions.get(id);
      if (onDisk === undefined) continue; // 被外部吊销：不复活
      if (isSessionBuried(mine)) continue;
      mergedSessions.set(id, mergeSession(onDisk, mine));
    }
    // 用户没了的会话一并清掉，别留悬空记录
    for (const [id, session] of [...mergedSessions]) {
      if (!mergedUsers.has(session.userId)) mergedSessions.delete(id);
    }

    const mergedInvites = new Map<string, Invite>();
    for (const invite of disk.invites) mergedInvites.set(invite.code, invite);
    for (const [code, ts] of deadInvites) {
      const current = mergedInvites.get(code);
      if (current !== undefined && ts >= current.createdAt && !createdInvites.has(code)) {
        mergedInvites.delete(code);
      }
    }
    for (const code of dirtyInvites) {
      const mine = invites.get(code);
      if (mine === undefined) continue;
      const onDisk = mergedInvites.get(code);
      if (onDisk === undefined && !createdInvites.has(code)) continue;
      mergedInvites.set(code, onDisk === undefined ? mine : mergeInvite(onDisk, mine));
    }
    // 非脏邀请码同样让「已核销」一方胜出，避免一次重载把核销状态读丢
    for (const [code, mine] of invites) {
      if (dirtyInvites.has(code)) continue;
      const onDisk = mergedInvites.get(code);
      if (onDisk === undefined) continue;
      mergedInvites.set(code, mergeInvite(onDisk, mine));
    }

    return {
      version: AUTH_STORE_VERSION,
      users: [...mergedUsers.values()],
      sessions: [...mergedSessions.values()],
      invites: [...mergedInvites.values()],
      tombstones: {
        users: Object.fromEntries(deadUsers),
        sessions: Object.fromEntries(deadSessions),
        invites: Object.fromEntries(deadInvites),
      },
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
   * 重载：走与落盘相同的合并规则（磁盘为基线 + 本进程脏记录 + 墓碑权威），
   * 这样「CLI 吊销的会话」「CLI 禁用的账号」在重载后立刻生效，而本进程刚续期
   * 但还没落盘的会话不会被磁盘旧值退回。
   */
  function applyReloaded(data: AuthStoreSnapshot): void {
    // 不清理脏标记：本地改动还在内存里没落盘，交给下一次 flush 一起写
    applySnapshot(mergeOntoDisk(data));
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
        return {
          version: AUTH_STORE_VERSION,
          users: [],
          sessions: [],
          invites: [],
          tombstones: { users: {}, sessions: {}, invites: {} },
        };
      throw error;
    }
    return parseSnapshot(text);
  }

  /* ----------------------------- 内存改动原语 ----------------------------- */
  // 所有改动都走这里，只改内存并置脏；落盘时机由调用方（单写操作 / 事务结束）决定。

  /** 管理字段是否变过（密码/禁用/角色/用户名）——变了说明是管理员动作，本地可以压下磁盘。 */
  function isAdminChange(previous: User, next: User): boolean {
    return (
      previous.pw !== next.pw ||
      previous.disabled !== next.disabled ||
      previous.role !== next.role ||
      previous.username !== next.username
    );
  }

  function writeUser(user: User): void {
    // 墓碑权威：已被删除的账号不允许任何路径写回（含只改 lastLoginAt 的登录记录）
    if (isUserBuried(user)) return;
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
    if (previous === undefined) {
      // 本进程新建：全字段权威，且允许在磁盘缺失时重新出现
      createdUsers.add(user.id);
      adminTouchedUsers.add(user.id);
    } else if (isAdminChange(previous, user)) {
      adminTouchedUsers.add(user.id);
    }
    if (previous !== undefined && normalizeUsername(previous.username) !== key) {
      usersByName.delete(normalizeUsername(previous.username));
    }
    // 存副本：调用方之后就地修改自己的对象，不应该悄悄改掉内存里的库
    users.set(user.id, { ...user });
    usersByName.set(key, user.id);
    markUserDirty(user.id);
  }

  /** 写会话并记账：首次出现在本进程内存里的算「本进程新建」。 */
  function putSession(session: Session): void {
    // 墓碑权威：并行窗口里（如 3s 重载刚删掉、调用方还拿着旧对象）不许把它写回来
    if (isSessionBuried(session)) return;
    if (!sessions.has(session.id)) createdSessions.add(session.id);
    sessions.set(session.id, { ...session });
    markSessionDirty(session.id);
  }

  function putInvite(invite: Invite): void {
    const ts = deadInvites.get(invite.code);
    if (ts !== undefined && ts >= invite.createdAt) return;
    if (!invites.has(invite.code)) createdInvites.add(invite.code);
    invites.set(invite.code, { ...invite });
    markInviteDirty(invite.code);
  }

  function removeSessionsOf(userId: string, exceptId?: string): number {
    let removed = 0;
    for (const [id, session] of [...sessions]) {
      if (session.userId !== userId || id === exceptId) continue;
      burySession(id, Date.now());
      removed += 1;
    }
    return removed;
  }

  function removeExpired(now: number): number {
    let removed = 0;
    for (const [id, session] of [...sessions]) {
      if (now >= session.expiresAt) {
        burySession(id, now);
        removed += 1;
      }
    }
    gcTombstones(now);
    return removed;
  }

  /**
   * 墓碑回收：超过绝对上限（30 天）的墓碑没有存在意义。
   * 会话墓碑还要确认本进程内存里也不存在该会话，免得把「正在被引用」的删除记录清掉。
   */
  function gcTombstones(now: number): void {
    for (const [id, ts] of [...deadUsers]) {
      if (now - ts > ABSOLUTE_TTL_MS) deadUsers.delete(id);
    }
    for (const [code, ts] of [...deadInvites]) {
      if (now - ts > ABSOLUTE_TTL_MS) deadInvites.delete(code);
    }
    for (const [id, ts] of [...deadSessions]) {
      if (now - ts > ABSOLUTE_TTL_MS && !sessions.has(id)) deadSessions.delete(id);
    }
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
      deleteUser: (id) => buryUser(id, Date.now()),
      upsertSession: (session) => putSession(session),
      deleteSession: (id) => {
        if (sessions.has(id)) burySession(id, Date.now());
      },
      deleteSessionsOf: (userId, exceptId) => {
        removeSessionsOf(userId, exceptId);
      },
      upsertInvite: (invite) => putInvite(invite),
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
        adoptTombstones(data.tombstones);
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

    async deleteUser(id: string): Promise<void> {
      await exclusive(async () => {
        ensureLoaded();
        if (!users.has(id)) return;
        buryUser(id, Date.now());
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
        putSession(session);
        await flush();
      });
    },

    async deleteSession(id: string): Promise<void> {
      await exclusive(async () => {
        ensureLoaded();
        if (!sessions.has(id)) return;
        burySession(id, Date.now());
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
        putInvite(invite);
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
