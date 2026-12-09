/**
 * 账号领域的全部策略常量集中在此：有效期、密码参数、长度上限、邀请码字母表。
 * 这些值既被实现使用，也被单测使用，改动这里等于改策略，便于审查。
 */

export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** 「记住我」的滑动有效期：每次带会话访问都往后推 7 天。 */
export const SLIDING_TTL_MS = 7 * DAY_MS;
/** 绝对硬上限：任何会话都不得活过「首次创建 + 30 天」。 */
export const ABSOLUTE_TTL_MS = 30 * DAY_MS;
/** 非「记住我」：固定 12 小时，不滑动续期。 */
export const NON_REMEMBER_TTL_MS = 12 * HOUR_MS;

/** 单用户活跃会话上限，超出时淘汰最久未使用的一条。 */
export const MAX_SESSIONS_PER_USER = 20;

/**
 * 落盘节流：再次连接时内存里的会话总是被续期，但磁盘记录最多每 60 秒写一次。
 * 否则每个 WS 连接/页面请求都会整份重写 auth.json。
 */
export const SESSION_TOUCH_MIN_INTERVAL_MS = 60 * SECOND_MS;

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
/** 用户名统一小写后必须满足：仅 [a-z0-9_-]。 */
export const USERNAME_PATTERN = /^[a-z0-9_-]{3,20}$/;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const DISPLAY_NAME_MAX_LENGTH = 20;
/** 形象 id 只校验长度，不引入 @park/protocol 依赖。 */
export const AVATAR_MAX_LENGTH = 64;

/** 审计字段（IP / UA）落盘前的截断长度。 */
export const META_MAX_LENGTH = 100;

/**
 * scrypt 参数。注意：N=32768 在 Node 默认 maxmem（32MB）下会直接报
 * "memory limit exceeded"，必须显式给 maxmem，否则哈希全部失败。
 */
export const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keylen: 32 } as const;
export const SCRYPT_SALT_BYTES = 16;
export const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export const USER_ID_BYTES = 12;
export const SESSION_ID_BYTES = 32;

export const INVITE_CODE_LENGTH = 8;
/** 单次批量生成上限（HTTP 接口用；CLI 不受此限制，保持原有行为）。 */
export const INVITE_BATCH_MAX = 50;
/** Crockford Base32：剔除 0/1/I/L/O/U 等易混字符，共 32 个（整除 256，取模无偏）。 */
export const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

export const AUTH_FILE_NAME = 'auth.json';
export const AUTH_STORE_VERSION = 1;
