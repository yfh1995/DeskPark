/**
 * 极简 Cookie 读写。只支持本项目实际用到的属性：
 * name=value; Path; HttpOnly; Secure; SameSite; Max-Age。
 * 不引入 cookie-parser —— 解析规则足够短，且需要可单测。
 */

export type SameSiteValue = 'Lax' | 'Strict' | 'None';

export interface CookieOptions {
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: SameSiteValue;
  /** 秒；0 表示立即过期（清 Cookie）。 */
  maxAge?: number;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * 解析 Cookie 请求头。
 * - 只按第一个 '=' 切分（值里允许出现 '='）；
 * - 解码失败时保留原值，避免一个坏 Cookie 让整条请求报错；
 * - 同名 Cookie 取第一个。
 */
export function parseCookies(header?: string | string[]): Record<string, string> {
  const raw = Array.isArray(header) ? header.join('; ') : header;
  const out: Record<string, string> = {};
  if (typeof raw !== 'string' || raw.length === 0) return out;

  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name.length === 0) continue;
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    const value = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/** 序列化单个 Set-Cookie 值；名字非法时抛错（调用方都是常量，属于编码错误）。 */
export function serializeCookie(name: string, value: string, opts: CookieOptions = {}): string {
  if (!TOKEN.test(name)) throw new Error(`非法的 Cookie 名：${name}`);

  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path ?? '/'}`);
  if (opts.maxAge !== undefined) {
    const seconds = Math.max(0, Math.floor(opts.maxAge));
    parts.push(`Max-Age=${seconds}`);
  }
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  parts.push(`SameSite=${opts.sameSite ?? 'Lax'}`);
  return parts.join('; ');
}
