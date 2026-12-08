import { randomBytes } from 'node:crypto';

import { INVITE_ALPHABET, INVITE_CODE_LENGTH } from './constants';
import type { Invite, Validation } from './model';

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
