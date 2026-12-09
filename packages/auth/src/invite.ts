import { randomBytes } from 'node:crypto';

import { DAY_MS, INVITE_ALPHABET, INVITE_CODE_LENGTH } from './constants';
import type { Invite, Validation } from './model';
import type { AuthStore } from './store';

export type { Invite };

/** 注册策略：closed=彻底关停，invite=邀请码（常态），open=自由注册。 */
export type RegistrationMode = 'closed' | 'invite' | 'open';

/** 用户要求「手动建号 + 邀请码」，因此默认 invite。 */
export const DEFAULT_REGISTRATION_MODE: RegistrationMode = 'invite';

/**
 * 邀请码归一化：去空白与连字符、转大写，允许用户照抄时带分组。
 * 字母表共 32 个字符，256 % 32 === 0，故 randomBytes 取模无偏。
 */
export function normalizeInviteCode(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

function randomCode(): string {
  const bytes = randomBytes(INVITE_CODE_LENGTH);
  let code = '';
  for (const byte of bytes) code += INVITE_ALPHABET[byte % INVITE_ALPHABET.length];
  return code;
}

export interface CreateInvitesOptions {
  /** 该批邀请码的统一到期时间，省略则永久有效。 */
  expiresAt?: number;
}

/** 批量生成不重复的 8 位邀请码。 */
export function createInvites(
  count: number,
  now: number,
  options: CreateInvitesOptions = {},
): Invite[] {
  const total = Math.max(0, Math.floor(count));
  const invites: Invite[] = [];
  const seen = new Set<string>();
  while (invites.length < total) {
    const code = randomCode();
    if (seen.has(code)) continue;
    seen.add(code);
    const invite: Invite = { code, createdAt: now };
    if (options.expiresAt !== undefined) invite.expiresAt = options.expiresAt;
    invites.push(invite);
  }
  return invites;
}

export type InviteFailure = 'not_found' | 'used' | 'expired';

/** 邀请码在给定时刻的状态：已使用优先于已过期。 */
export type InviteState = 'unused' | 'used' | 'expired';

export function inviteState(invite: Invite, now: number): InviteState {
  if (invite.usedBy !== undefined) return 'used';
  if (invite.expiresAt !== undefined && now >= invite.expiresAt) return 'expired';
  return 'unused';
}

/** 有效天数换算成到期时间；省略表示永久有效。 */
export function inviteExpiryFromDays(now: number, days: number | undefined): number | undefined {
  return days === undefined ? undefined : now + days * DAY_MS;
}

export interface CreateStoredInvitesOptions {
  /** 有效天数，省略表示永久有效。 */
  days?: number;
}

/**
 * 生成并落库：生成与写入放在同一个 store 事务里，避免 CLI 与 HTTP 并发时交错。
 * 管理 CLI（invite:new）与 HTTP（POST /api/auth/invites）共用这一处，不各写一份。
 */
export async function createStoredInvites(
  store: AuthStore,
  count: number,
  now: number,
  options: CreateStoredInvitesOptions = {},
): Promise<Invite[]> {
  const expiresAt = inviteExpiryFromDays(now, options.days);
  const invites = createInvites(count, now, expiresAt === undefined ? {} : { expiresAt });
  if (invites.length === 0) return invites;
  await store.withLock((tx) => {
    for (const invite of invites) tx.upsertInvite(invite);
  });
  return invites;
}

export type ConsumeInviteResult =
  { ok: true; invites: Invite[] } | { ok: false; reason: InviteFailure };

/**
 * 一次性核销：返回新数组，不修改入参。
 * 判定顺序：找不到 → 已用过 → 已过期。
 */
export function consumeInvite(
  invites: Invite[],
  code: string,
  userId: string,
  now: number,
): ConsumeInviteResult {
  const target = normalizeInviteCode(code);
  const index = invites.findIndex((invite) => invite.code === target);
  if (index < 0) return { ok: false, reason: 'not_found' };

  const found = invites[index];
  if (found.usedBy !== undefined) return { ok: false, reason: 'used' };
  if (found.expiresAt !== undefined && now >= found.expiresAt) {
    return { ok: false, reason: 'expired' };
  }

  const consumed: Invite = { ...found, usedBy: userId, usedAt: now };
  const next = [...invites];
  next[index] = consumed;
  return { ok: true, invites: next };
}

/** 新建邀请码的格式自检（供服务端 CLI / 测试复用）。 */
export function validateInviteCode(raw: unknown): Validation<string> {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_string' };
  const code = normalizeInviteCode(raw);
  if (code.length !== INVITE_CODE_LENGTH) return { ok: false, reason: 'bad_length' };
  for (const char of code) {
    if (!INVITE_ALPHABET.includes(char)) return { ok: false, reason: 'bad_charset' };
  }
  return { ok: true, value: code };
}
