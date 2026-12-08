import { randomBytes } from 'node:crypto';

import {
  ABSOLUTE_TTL_MS,
  MAX_SESSIONS_PER_USER,
  META_MAX_LENGTH,
  NON_REMEMBER_TTL_MS,
  SESSION_ID_BYTES,
  SESSION_TOUCH_MIN_INTERVAL_MS,
  SLIDING_TTL_MS,
} from './constants';
import type { Session, User } from './model';
import type { AuthStore } from './store';

export interface CreateSessionOptions {
  now: number;
  remember: boolean;
  ip?: string;
  ua?: string;
}

function truncateMeta(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  // 按码点截断：slice(0, 100) 会把 emoji 劈成半个代理对，落盘后再读回来是乱码
  return Array.from(trimmed).slice(0, META_MAX_LENGTH).join('');
}

/**
 * 严格到期时间：
 * - 记住我：min(最近活跃 + 7 天, 创建 + 30 天)；
 * - 非记住我：创建 + 12 小时（不滑动），且仍受 30 天上限约束。
 */
export function resolveExpiresAt(createdAt: number, lastSeenAt: number, remember: boolean): number {
  const absolute = createdAt + ABSOLUTE_TTL_MS;
  if (!remember) return Math.min(createdAt + NON_REMEMBER_TTL_MS, absolute);
  return Math.min(lastSeenAt + SLIDING_TTL_MS, absolute);
}

/** 纯构造：不落库、不看库，卡 B 落库请用 openSession。 */
export function createSession(user: User, opts: CreateSessionOptions): Session {
  const session: Session = {
    id: randomBytes(SESSION_ID_BYTES).toString('base64url'),
    userId: user.id,
    createdAt: opts.now,
    lastSeenAt: opts.now,
    expiresAt: resolveExpiresAt(opts.now, opts.now, opts.remember),
    remember: opts.remember,
  };
  const ip = truncateMeta(opts.ip);
  const ua = truncateMeta(opts.ua);
  if (ip !== undefined) session.ip = ip;
  if (ua !== undefined) session.ua = ua;
  return session;
}

/**
 * 续期：返回新对象，绝不修改入参。
 * 非记住我只更新 lastSeenAt（审计/淘汰用），expiresAt 保持不变——即不续期。
 */
export function touchSession(session: Session, now: number): Session {
  if (!session.remember) return { ...session, lastSeenAt: now };
  return {
    ...session,
    lastSeenAt: now,
    expiresAt: resolveExpiresAt(session.createdAt, now, true),
  };
}

/**
 * 校验顺序固定：用户不存在 → userId 对不上 → 已禁用 → 已过期。
 * 对局中不调用这里（对局内令牌不失效），只在「再次连接服务器」时校验。
 */
export function isSessionValid(session: Session, user: User | undefined, now: number): boolean {
  if (!session) return false;
  if (!user) return false;
  if (user.id !== session.userId) return false;
  if (user.disabled) return false;
  return now < session.expiresAt;
}

/** 是否已过期（用于后台清理）。 */
export function isSessionExpired(session: Session, now: number): boolean {
  return now >= session.expiresAt;
}

/** 淘汰最久未使用的会话，保证单用户不超过 20 条。 */
async function enforceSessionLimit(store: AuthStore, userId: string): Promise<void> {
  const sessions = store.listSessionsOf(userId);
  if (sessions.length <= MAX_SESSIONS_PER_USER) return;
  const sorted = [...sessions].sort(
    (a, b) =>
      a.lastSeenAt - b.lastSeenAt ||
      a.createdAt - b.createdAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const overflow = sorted.slice(0, sorted.length - MAX_SESSIONS_PER_USER);
  for (const victim of overflow) await store.deleteSession(victim.id);
}

/**
 * 登录成功后的入口：建会话 → 落库 → 淘汰超限的旧会话。
 * 整段进临界区，否则并发登录时每笔都看到「还没超 20」，最后会超过上限。
 */
export async function openSession(
  store: AuthStore,
  user: User,
  opts: CreateSessionOptions,
): Promise<Session> {
  return store.withLock(async () => {
    const session = createSession(user, opts);
    await store.upsertSession(session);
    await enforceSessionLimit(store, user.id);
    return session;
  });
}

/** 吊销某用户的会话；exceptId 用于「改密时保留当前这条」。 */
export async function revokeUserSessions(
  store: AuthStore,
  userId: string,
  exceptId?: string,
): Promise<void> {
  await store.deleteSessionsOf(userId, exceptId);
}

export interface AuthenticatedSession {
  user: User;
  session: Session;
}

/**
 * 再次连接时的会话校验 + 滑动续期。无效返回 undefined，调用方据此清 Cookie。
 */
export async function authenticate(
  store: AuthStore,
  sessionId: string,
  now: number,
): Promise<AuthenticatedSession | undefined> {
  const session = store.getSession(sessionId);
  if (!session) return undefined;
  const user = store.getUser(session.userId);
  // 显式收窄，isSessionValid 只是布尔判定
  if (user === undefined) return undefined;
  if (!isSessionValid(session, user, now)) return undefined;

  const refreshed = touchSession(session, now);
  // 节流：每个连接都整份重写 auth.json 没有意义，磁盘最多每 60 秒跟一次。
  // 内存里的返回值始终是续期后的，调用方拿到的有效期不受节流影响。
  if (now - session.lastSeenAt >= SESSION_TOUCH_MIN_INTERVAL_MS) {
    await store.upsertSession(refreshed);
  }
  return { user, session: refreshed };
}
