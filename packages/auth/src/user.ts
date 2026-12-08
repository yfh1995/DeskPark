import { randomBytes } from 'node:crypto';

import { AVATAR_MAX_LENGTH, DISPLAY_NAME_MAX_LENGTH, USER_ID_BYTES } from './constants';
import { consumeInvite, type RegistrationMode } from './invite';
import type { Invite, User, UserRole, Validation } from './model';
import { hashPassword, validatePassword, validateUsername } from './password';
import { revokeUserSessions } from './session';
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

  const created = await createUser(input, now);
  if (!created.ok) {
    const reason: RegisterFailure =
      created.reason === 'empty' || created.reason === 'too_long'
        ? 'invalid_avatar'
        : 'invalid_username';
    return { ok: false, reason, detail: created.reason };
  }
  const user = created.value;

  // 先核销（纯函数），确认邀请码可用后再落库，避免坏码白建号
  let consumedInvite: Invite | undefined;
  if (code.length > 0) {
    const result = consumeInvite(store.listInvites(), code, user.id, now);
    if (!result.ok) return { ok: false, reason: 'invite_invalid', detail: result.reason };
    consumedInvite = result.invites.find((item) => item.usedBy === user.id);
  }

  await store.upsertUser(user);
  if (consumedInvite) await store.upsertInvite(consumedInvite);
  return { ok: true, user };
}

/** 登录成功时更新 lastLoginAt。 */
export async function recordLogin(
  store: AuthStore,
  user: User,
  now: number = Date.now(),
): Promise<User> {
  const next: User = { ...user, lastLoginAt: now };
  await store.upsertUser(next);
  return next;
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
  await store.upsertUser(next);
  await revokeUserSessions(store, user.id, options.keepSessionId);
  return { ok: true, value: next };
}
