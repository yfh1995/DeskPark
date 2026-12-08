/**
 * 账号领域的持久化模型。只放数据结构与判定用的纯函数，不含 IO。
 */

/** 口味的校验结果：成功带归一化后的值，失败带机器可读原因。 */
export type Validation<T> = { ok: true; value: T } | { ok: false; reason: string };

/** 密码哈希参数随哈希一起落盘，便于日后调参而不用作废旧库。 */
export interface PasswordHash {
  algo: 'scrypt';
  N: number;
  r: number;
  p: number;
  keylen: number;
  /** base64 */
  salt: string;
  /** base64 */
  hash: string;
}

export type UserRole = 'owner' | 'member';

export interface User {
  /** randomBytes(12).toString('base64url') */
  id: string;
  /** 唯一，小写，3–20 字符，仅 [a-z0-9_-] */
  username: string;
  /** 牌桌显示名，1–20 字符，已去控制字符与首尾空白 */
  displayName: string;
  /** 形象 id，仅保证非空且长度 <= 64 */
  avatar?: string;
  pw: PasswordHash;
  role: UserRole;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number;
}

export interface Session {
  /** randomBytes(32).toString('base64url')，同时就是 Cookie 值 */
  id: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  /** min(lastSeenAt + SLIDING_TTL, createdAt + ABSOLUTE_TTL)；非记住我时为 createdAt + 12h */
  expiresAt: number;
  /** 记住我：7 天滑动 + 30 天硬上限；否则固定 12 小时不续期 */
  remember: boolean;
  /** 仅用于审计，已截断到 100 字符 */
  ip?: string;
  ua?: string;
}

/** 邀请码：一次性、可带过期时间。 */
export interface Invite {
  code: string;
  createdAt: number;
  usedBy?: string;
  usedAt?: number;
  expiresAt?: number;
}
