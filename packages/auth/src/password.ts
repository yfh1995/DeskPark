import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  SCRYPT_MAXMEM,
  SCRYPT_PARAMS,
  SCRYPT_SALT_BYTES,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_PATTERN,
} from './constants';
import type { PasswordHash, Validation } from './model';

/** 落盘参数的可信范围：读到被篡改的 auth.json 时不至于把进程打爆。 */
const LIMITS = { N: 1 << 20, r: 32, p: 16, keylen: 256 };

interface ScryptOptions {
  N: number;
  r: number;
  p: number;
  maxmem: number;
}

function scryptAsync(
  plain: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(plain, salt, keylen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

/** 用户名归一化：去首尾空白 + 转小写。查重与建号都必须走这里。 */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * 用户名规则：归一化后 3–20 字符、仅 [a-z0-9_-]。
 * 返回的 value 是归一化后的值，调用方应当直接使用它，避免大小写差异导致重名。
 */
export function validateUsername(raw: unknown): Validation<string> {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_string' };
  const value = normalizeUsername(raw);
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (value.length < USERNAME_MIN_LENGTH) return { ok: false, reason: 'too_short' };
  if (value.length > USERNAME_MAX_LENGTH) return { ok: false, reason: 'too_long' };
  if (!USERNAME_PATTERN.test(value)) return { ok: false, reason: 'invalid_chars' };
  return { ok: true, value };
}

/**
 * 密码规则：长度 8–128，且不得等于用户名（大小写不敏感）。
 * 不强制大小写/符号组合——那只会逼出 "Password1!" 这类弱口令。
 */
export function validatePassword(plain: unknown, username?: string): Validation<string> {
  if (typeof plain !== 'string') return { ok: false, reason: 'not_string' };
  if (plain.length === 0) return { ok: false, reason: 'empty' };
  if (plain.length < PASSWORD_MIN_LENGTH) return { ok: false, reason: 'too_short' };
  if (plain.length > PASSWORD_MAX_LENGTH) return { ok: false, reason: 'too_long' };
  if (typeof username === 'string') {
    const normalized = normalizeUsername(username);
    if (normalized.length > 0 && plain.trim().toLowerCase() === normalized) {
      return { ok: false, reason: 'equals_username' };
    }
  }
  return { ok: true, value: plain };
}

/** scrypt(N=32768, r=8, p=1, keylen=32) + 16 字节随机盐。 */
export async function hashPassword(plain: string): Promise<PasswordHash> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(plain, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_MAXMEM,
  });
  return {
    algo: 'scrypt',
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keylen: SCRYPT_PARAMS.keylen,
    salt: salt.toString('base64'),
    hash: derived.toString('base64'),
  };
}

/**
 * 常量时间比对。先按落盘参数的 keylen 重算，长度天然一致；
 * 仍保留长度兜底，避免 timingSafeEqual 因长度不等抛错。
 */
export async function verifyPassword(plain: string, stored: PasswordHash): Promise<boolean> {
  if (!stored || stored.algo !== 'scrypt') return false;
  const { N, r, p } = stored;
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 2 ||
    r < 1 ||
    p < 1
  ) {
    return false;
  }
  if (N > LIMITS.N || r > LIMITS.r || p > LIMITS.p) return false;

  const salt = Buffer.from(stored.salt, 'base64');
  const expected = Buffer.from(stored.hash, 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  if (!Number.isInteger(stored.keylen) || stored.keylen < 16 || stored.keylen > LIMITS.keylen) {
    return false;
  }
  if (expected.length !== stored.keylen) return false;

  let derived: Buffer;
  try {
    derived = await scryptAsync(plain, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch {
    return false;
  }
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}
