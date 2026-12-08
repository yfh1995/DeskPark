import { randomBytes } from 'node:crypto';

import { AVATAR_MAX_LENGTH, DISPLAY_NAME_MAX_LENGTH, USER_ID_BYTES } from './constants';
import { consumeInvite, type RegistrationMode } from './invite';
import type { Invite, User, UserRole, Validation } from './model';
import { hashPassword, validatePassword, validateUsername } from './password';
import type { AuthStore } from './store';

export interface NewUserInput {
  username: string;
  /** 省略时回退到归一化后的用户名。 */
  displayName?: string;
  password: string;
  role?: UserRole;
  avatar?: string;
}

/** 去控制字符、去首尾空白、按码点截断到 20 字符；空则回退。 */
export function sanitizeDisplayName(raw: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  const source = cleaned.length > 0 ? cleaned : fallback;
  const clipped = Array.from(source).slice(0, DISPLAY_NAME_MAX_LENGTH).join('');
  return clipped.length > 0 ? clipped : fallback;
}

/** 形象 id 只校验「非空字符串且 <= 64」，不引入 @park/protocol 依赖。 */
export function validateAvatar(raw: unknown): Validation<string> {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_string' };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (Array.from(value).length > AVATAR_MAX_LENGTH) return { ok: false, reason: 'too_long' };
  return { ok: true, value };
}

/**
 * 纯构造：校验 + 哈希 + 拼出 User，不落库。
 * 落库请用 registerUser（带查重与邀请码）或 ensureInitialAdmin。
 */
export async function createUser(
  input: NewUserInput,
  now: number = Date.now(),
): Promise<Validation<User>> {
  const username = validateUsername(input.username);
  if (!username.ok) return username;

  const password = validatePassword(input.password, username.value);
  if (!password.ok) return password;

  const user: User = {
    id: randomBytes(USER_ID_BYTES).toString('base64url'),
    username: username.value,
    displayName: sanitizeDisplayName(input.displayName ?? '', username.value),
    pw: await hashPassword(password.value),
    role: input.role ?? 'member',
    disabled: false,
    createdAt: now,
    lastLoginAt: now,
  };

  if (input.avatar !== undefined) {
    const avatar = validateAvatar(input.avatar);
    if (!avatar.ok) return avatar;
    user.avatar = avatar.value;
  }

  return { ok: true, value: user };
}

export type RegisterFailure =
  | 'registration_closed'
  | 'invite_required'
  | 'invite_invalid'
  | 'invalid_username'
  | 'username_taken'
  | 'invalid_password'
  | 'invalid_avatar';

export type RegisterResult =
  { ok: true; user: User } | { ok: false; reason: RegisterFailure; detail?: string };

export interface RegisterOptions {
  mode: RegistrationMode;
  inviteCode?: string;
  now?: number;
}

/**
 * 注册唯一入口：用户名归一化查重 → 密码校验 → 注册策略 → 邀请码核销 → 落库。
 * 重名判定基于归一化后的 username，因此 Alice 与 alice 视为同一人。
 */
export async function registerUser(
  store: AuthStore,
  input: NewUserInput,
  options: RegisterOptions,
): Promise<RegisterResult> {
  const now = options.now ?? Date.now();
  const mode = options.mode;

  const username = validateUsername(input.username);
  if (!username.ok) return { ok: false, reason: 'invalid_username', detail: username.reason };
  if (store.getUserByName(username.value) !== undefined) {
    return { ok: false, reason: 'username_taken' };
  }

  const password = validatePassword(input.password, username.value);
  if (!password.ok) return { ok: false, reason: 'invalid_password', detail: password.reason };

  if (mode === 'closed') return { ok: false, reason: 'registration_closed' };

  const code = (options.inviteCode ?? '').trim();
  if (mode === 'invite' && code.length === 0) return { ok: false, reason: 'invite_required' };

  // 先用纯函数预检邀请码：坏码/已用/过期不必白烧一次 scrypt（约 200ms/次）
  if (code.length > 0) {
    const precheck = consumeInvite(store.listInvites(), code, 'precheck', now);
    if (!precheck.ok) return { ok: false, reason: 'invite_invalid', detail: precheck.reason };
  }

  const created = await createUser(input, now);
  if (!created.ok) {
    const reason: RegisterFailure =
      created.reason === 'empty' || created.reason === 'too_long'
        ? 'invalid_avatar'
        : 'invalid_username';
    return { ok: false, reason, detail: created.reason };
  }
  const user = created.value;

  // 哈希在事务外（慢），查重与核销在事务内（快）：
  // 并发注册同名用户时只有一个能落库，并发使用同一邀请码时只有一次能核销。
  // 核销与建号在同一个事务里一次性落盘：不会出现「码已用、人未建」的中间态。
  return store.withLock<RegisterResult>((tx) => {
    if (tx.getUserByName(user.username) !== undefined) {
      return { ok: false, reason: 'username_taken' };
    }
    if (code.length > 0) {
      const claimed = consumeInvite(tx.listInvites(), code, user.id, now);
      if (!claimed.ok) return { ok: false, reason: 'invite_invalid', detail: claimed.reason };
      const invite: Invite | undefined = claimed.invites.find((item) => item.usedBy === user.id);
      if (invite !== undefined) tx.upsertInvite(invite);
    }
    tx.upsertUser(user);
    return { ok: true, user };
  });
}

/**
 * 登录成功时更新 lastLoginAt。
 *
 * 必须事务内重读当前用户、只改 lastLoginAt：调用方手里的 `user` 可能是几十秒前的快照，
 * 整条写回会把管理 CLI 刚写的 disabled / 密码冲掉（跨进程「禁用被回滚」的实际成因）。
 * 用户已被删除时返回 false，且不复活它。
 */
export async function recordLogin(
  store: AuthStore,
  user: User,
  now: number = Date.now(),
): Promise<boolean> {
  return store.withLock((tx) => {
    const current = tx.getUser(user.id);
    if (current === undefined) return false;
    tx.upsertUser({ ...current, lastLoginAt: now });
    return true;
  });
}

export async function setDisplayName(
  store: AuthStore,
  user: User,
  displayName: string,
): Promise<User> {
  const next: User = { ...user, displayName: sanitizeDisplayName(displayName, user.username) };
  await store.upsertUser(next);
  return next;
}

export async function setDisabled(store: AuthStore, user: User, disabled: boolean): Promise<User> {
  const next: User = { ...user, disabled };
  await store.upsertUser(next);
  return next;
}

export interface ChangePasswordOptions {
  /** 保留当前这条会话（用户自己改密时不必被踢下线）。 */
  keepSessionId?: string;
}

/** 改密：重新哈希 → 落库 → 吊销该用户其余全部会话。 */
export async function changePassword(
  store: AuthStore,
  user: User,
  plain: string,
  options: ChangePasswordOptions = {},
): Promise<Validation<User>> {
  const check = validatePassword(plain, user.username);
  if (!check.ok) return check;

  const next: User = { ...user, pw: await hashPassword(check.value) };
  // 改密与吊销必须在同一个事务里落盘：中间不能插进一次用旧密码完成的登录
  return store.withLock<Validation<User>>((tx) => {
    tx.upsertUser(next);
    tx.deleteSessionsOf(user.id, options.keepSessionId);
    return { ok: true, value: next };
  });
}
