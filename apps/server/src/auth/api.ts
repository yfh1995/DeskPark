/**
 * `/api/auth/*` 的实现。由 AuthGuard 调用（鉴权与静态资源闸门在 guard.ts）。
 *
 * 设计要点：
 * - 只做 HTTP 适配：所有「先查后写」都交给 @park/auth 里的事务化入口
 *   （registerUser / changePassword / openSession），这里不自己拼跨步骤写；
 * - 会话失效判断只用 authenticate(store, sid, now)（校验 + 滑动续期 + 落盘节流）；
 * - 错误体统一 `{ error: { code, message } }`；浏览器表单失败时回登录页（渐进增强）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  ABSOLUTE_TTL_MS,
  INVITE_BATCH_MAX,
  NON_REMEMBER_TTL_MS,
  PASSWORD_MIN_LENGTH,
  changePassword,
  createStoredInvites,
  hashPassword,
  inviteState,
  normalizeUsername,
  openSession,
  recordLogin,
  registerUser,
  verifyPassword,
  validateUsername,
  type AuthStore,
  type Invite,
  type InviteState,
  type PasswordHash,
  type RegistrationMode,
  type Session,
  type User,
} from '@park/auth';

import { parseCookies, serializeCookie } from './cookie';
import type { Identity } from './guard';
import { renderLoginPage } from './loginPage';

export const SESSION_COOKIE = 'park_sid';

const MAX_BODY = 8 * 1024;
/** 账号不存在时也跑一次 scrypt，抹平「用户存在/不存在」的响应时延。 */
const DUMMY_PASSWORD = 'park-timing-equalizer-password';

const IP_LIMIT_PER_MINUTE = 10;
const ACCOUNT_LIMIT_PER_MINUTE = 5;
const FAILURE_THRESHOLD = 5;
const FAILURE_DELAY_MS = 1000;
const WINDOW_MS = 60_000;

export function errorBody(
  code: string,
  message: string,
): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

/** 登录页响应（guard 与 api 共用，保证安全头一致）。 */
export function sendLoginPage(
  res: ServerResponse,
  mode: RegistrationMode,
  status: number,
  error?: string,
): void {
  const html = renderLoginPage({ mode, error });
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html).toString(),
  });
  res.end(html);
}

/** 客户端地址，用于限流与日志；不做 x-forwarded-for 信任，避免伪造绕过限流。 */
export function clientIp(req: IncomingMessage): string {
  const raw = req.socket.remoteAddress ?? 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  const socket = req.socket as { encrypted?: unknown };
  if (socket.encrypted === true) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https';
}

function headerValue(req: IncomingMessage, name: string): string {
  const raw = req.headers[name];
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

function isFormContentType(contentType: string | undefined): boolean {
  if (typeof contentType !== 'string') return false;
  return contentType.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

function wantsHtml(req: IncomingMessage): boolean {
  return headerValue(req, 'accept').includes('text/html');
}

/** Origin 头的 host 部分；非法 Origin 返回空串（调用方按不匹配处理）。 */
export function originHostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return '';
  }
}

function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes';
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** 只允许站内相对路径，避免开放重定向。 */
function safeNext(value: string | undefined): string {
  if (typeof value !== 'string') return '/';
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) return '/';
  return trimmed;
}

function usernameMessage(reason: string | undefined): string {
  switch (reason) {
    case 'empty':
      return '请填写用户名';
    case 'too_short':
      return '用户名至少 3 个字符';
    case 'too_long':
      return '用户名最多 20 个字符';
    case 'invalid_chars':
      return '用户名只能用字母、数字、下划线和连字符';
    default:
      return '用户名不合法';
  }
}

function passwordMessage(reason: string | undefined): string {
  switch (reason) {
    case 'empty':
      return '请填写密码';
    case 'too_short':
      return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
    case 'too_long':
      return '密码最多 128 位';
    case 'equals_username':
      return '密码不能与用户名相同';
    default:
      return '密码不合法';
  }
}

/* --------------------------------- 限流 ---------------------------------- */

interface Bucket {
  start: number;
  n: number;
}

export interface RateLimits {
  ipPerMinute: number;
  accountPerMinute: number;
}

const DEFAULT_LIMITS: RateLimits = {
  ipPerMinute: IP_LIMIT_PER_MINUTE,
  accountPerMinute: ACCOUNT_LIMIT_PER_MINUTE,
};

/**
 * 内存限流：默认同 IP 10 次/分钟、同用户名 5 次/分钟，连续失败 5 次后强制 1s 延迟。
 * 单机内存实现足够——本项目一次只跑一个服务端进程。
 */
export class RateLimiter {
  private readonly ip = new Map<string, Bucket>();
  private readonly account = new Map<string, Bucket>();
  private readonly failures = new Map<string, number>();
  private readonly limits: RateLimits;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly now: () => number = Date.now,
    limits: Partial<RateLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.timer = setInterval(() => this.sweep(), WINDOW_MS);
    this.timer.unref();
  }

  hitIp(ip: string): boolean {
    return this.hit(this.ip, ip, this.limits.ipPerMinute);
  }

  hitAccount(username: string): boolean {
    return this.hit(this.account, username, this.limits.accountPerMinute);
  }

  fail(ip: string): void {
    this.failures.set(ip, (this.failures.get(ip) ?? 0) + 1);
  }

  succeed(ip: string): void {
    this.failures.delete(ip);
  }

  /** 连续失败达到阈值后返回需要强制等待的毫秒数。 */
  penalty(ip: string): number {
    return (this.failures.get(ip) ?? 0) >= FAILURE_THRESHOLD ? FAILURE_DELAY_MS : 0;
  }

  sweep(): void {
    const now = this.now();
    for (const map of [this.ip, this.account]) {
      for (const [key, bucket] of map) if (now - bucket.start > WINDOW_MS) map.delete(key);
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.ip.clear();
    this.account.clear();
    this.failures.clear();
  }

  private hit(map: Map<string, Bucket>, key: string, limit: number): boolean {
    const now = this.now();
    const bucket = map.get(key);
    if (!bucket || now - bucket.start > WINDOW_MS) {
      map.set(key, { start: now, n: 1 });
      return true;
    }
    bucket.n += 1;
    return bucket.n <= limit;
  }
}

/* ------------------------------- 请求体解析 ------------------------------- */

type BodyResult =
  { ok: true; text: string } | { ok: false; status: number; code: string; message: string };

async function readBody(req: IncomingMessage): Promise<BodyResult> {
  const declared = Number(headerValue(req, 'content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY) {
    return { ok: false, status: 413, code: 'body_too_large', message: '请求体过大' };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    size += buf.length;
    if (size > MAX_BODY)
      return { ok: false, status: 413, code: 'body_too_large', message: '请求体过大' };
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/** 同时支持 JSON 与 form-urlencoded（后者用于无 JS 表单）。 */
function parseBody(contentType: string | undefined, text: string): Record<string, string> | null {
  const type =
    typeof contentType === 'string' ? (contentType.split(';')[0]?.trim().toLowerCase() ?? '') : '';
  if (type === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
      else if (typeof value === 'boolean' || typeof value === 'number') out[key] = String(value);
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(text)) out[key] = value;
  return out;
}

/* ---------------------------------- 适配层 -------------------------------- */

export interface AuthApiContext {
  store: AuthStore;
  registration: RegistrationMode;
  now: () => number;
  log: (...args: unknown[]) => void;
  /** 主动关闭某会话已建立的 WS（用户登出 / 改密踢人）；对局中的被动失效不走这里。 */
  closeSessionSockets: (sessionId: string, code: number, reason: string) => void;
  limiter: RateLimiter;
}

/** 邀请码有效天数上限（10 年），避免 `days` 溢出成非法时间。 */
const MAX_INVITE_DAYS = 3650;

/** 邀请码的管理视图：只暴露 owner 需要的字段，不含任何账号敏感信息。 */
interface PublicInvite {
  code: string;
  createdAt: number;
  expiresAt?: number;
  usedBy?: string;
  usedAt?: number;
  state: InviteState;
}

function publicUser(user: User): {
  id: string;
  username: string;
  displayName: string;
  avatar?: string;
  role: 'owner' | 'member';
} {
  const out: {
    id: string;
    username: string;
    displayName: string;
    avatar?: string;
    role: 'owner' | 'member';
  } = {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
  };
  if (user.avatar !== undefined) out.avatar = user.avatar;
  return out;
}

/** 记住我：Cookie 存活到绝对上限（服务端用 7 天滑动判定真实有效性）；否则 12 小时。 */
function cookieMaxAge(session: Session): number {
  return Math.floor((session.remember ? ABSOLUTE_TTL_MS : NON_REMEMBER_TTL_MS) / 1000);
}

export class AuthApi {
  private dummyHash: Promise<PasswordHash> | null = null;

  constructor(private readonly ctx: AuthApiContext) {}

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    identity: Identity | null,
    user: User | null,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'POST' && !this.checkCsrf(req, res)) return;

    switch (`${method} ${url.pathname}`) {
      case 'GET /api/auth/config':
        sendJson(res, 200, {
          registration: this.ctx.registration,
          minPassword: PASSWORD_MIN_LENGTH,
          authenticated: identity !== null,
        });
        return;
      case 'POST /api/auth/register':
        await this.register(req, res);
        return;
      case 'POST /api/auth/login':
        await this.login(req, res);
        return;
      case 'POST /api/auth/logout':
        await this.logout(req, res, identity);
        return;
      case 'GET /api/auth/me':
        if (identity === null) {
          sendJson(res, 200, { authenticated: false });
          return;
        }
        sendJson(res, 200, {
          authenticated: true,
          user: {
            id: identity.accountId,
            username: identity.username,
            displayName: identity.displayName,
            ...(identity.avatar === undefined ? {} : { avatar: identity.avatar }),
            role: identity.role,
          },
        });
        return;
      case 'POST /api/auth/password':
        await this.password(req, res, identity, user);
        return;
      case 'GET /api/auth/invites':
        this.listInviteRoute(res, identity);
        return;
      case 'POST /api/auth/invites':
        await this.createInviteRoute(req, res, identity);
        return;
      default:
        sendJson(res, 404, errorBody('not_found', '接口不存在'));
    }
  }

  /* -------------------------------- 端点实现 ------------------------------- */

  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const formPost = isFormContentType(headerValue(req, 'content-type'));
    const body = await readBody(req);
    if (!body.ok) return this.respond(res, formPost, body.status, body.code, body.message);

    const fields = parseBody(headerValue(req, 'content-type'), body.text);
    if (fields === null) return this.respond(res, formPost, 400, 'bad_request', '请求格式不正确');

    const ip = clientIp(req);
    if (!this.ctx.limiter.hitIp(ip)) {
      return this.respond(res, formPost, 429, 'too_many_requests', '尝试过于频繁，请稍后再试');
    }

    const username = (fields.username ?? '').trim();
    const checkName = validateUsername(username);
    if (checkName.ok && !this.ctx.limiter.hitAccount(checkName.value)) {
      return this.respond(res, formPost, 429, 'too_many_requests', '尝试过于频繁，请稍后再试');
    }

    const now = this.ctx.now();
    const result = await registerUser(
      this.ctx.store,
      {
        username,
        password: fields.password ?? '',
        displayName: fields.displayName ?? '',
      },
      { mode: this.ctx.registration, inviteCode: fields.inviteCode ?? '', now },
    );

    if (!result.ok) {
      this.ctx.limiter.fail(ip);
      const { status, code, message } = registerFailure(result.reason, result.detail);
      const delay = this.ctx.limiter.penalty(ip);
      if (delay > 0) await sleep(delay);
      return this.respond(res, formPost, status, code, message);
    }

    this.ctx.limiter.succeed(ip);
    await this.startSession(
      req,
      res,
      result.user,
      isTruthy(fields.remember),
      formPost,
      fields.next,
    );
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const formPost = isFormContentType(headerValue(req, 'content-type'));
    const body = await readBody(req);
    if (!body.ok) return this.respond(res, formPost, body.status, body.code, body.message);

    const fields = parseBody(headerValue(req, 'content-type'), body.text);
    if (fields === null) return this.respond(res, formPost, 400, 'bad_request', '请求格式不正确');

    const ip = clientIp(req);
    const username = (fields.username ?? '').trim();
    const password = fields.password ?? '';

    if (username.length === 0 || password.length === 0) {
      return this.respond(res, formPost, 400, 'missing_fields', '请填写用户名和密码');
    }
    if (!this.ctx.limiter.hitIp(ip) || !this.ctx.limiter.hitAccount(normalizeUsername(username))) {
      return this.respond(res, formPost, 429, 'too_many_requests', '尝试过于频繁，请稍后再试');
    }

    const user = this.ctx.store.getUserByName(normalizeUsername(username));
    // 账号不存在时也走一次 scrypt，避免「响应快 = 用户名不存在」的信息泄露
    const ok = await verifyPassword(password, user?.pw ?? (await this.dummy()));
    if (user === undefined || !ok || user.disabled) {
      this.ctx.limiter.fail(ip);
      const delay = this.ctx.limiter.penalty(ip);
      if (delay > 0) await sleep(delay);
      // 不区分「用户不存在」与「密码错」
      return this.respond(res, formPost, 401, 'bad_credentials', '用户名或密码不对');
    }

    this.ctx.limiter.succeed(ip);
    await this.startSession(req, res, user, isTruthy(fields.remember), formPost, fields.next);
  }

  private async logout(
    req: IncomingMessage,
    res: ServerResponse,
    identity: Identity | null,
  ): Promise<void> {
    const formPost = isFormContentType(headerValue(req, 'content-type'));
    const cookie = this.clearCookie(req);
    if (identity !== null) {
      await this.ctx.store.deleteSession(identity.sessionId);
      // 用户主动登出：连同该会话的 WS 一起关掉（对局中被动过期不会走到这里）
      this.ctx.closeSessionSockets(identity.sessionId, 4002, 'session-ended');
    }
    if (formPost) {
      res.writeHead(302, { location: '/', 'set-cookie': cookie, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true }, { 'set-cookie': cookie });
  }

  private async password(
    req: IncomingMessage,
    res: ServerResponse,
    identity: Identity | null,
    user: User | null,
  ): Promise<void> {
    if (identity === null || user === null) {
      sendJson(res, 401, errorBody('unauthenticated', '请先登录'));
      return;
    }

    const body = await readBody(req);
    if (!body.ok) return sendJson(res, body.status, errorBody(body.code, body.message));
    const fields = parseBody(headerValue(req, 'content-type'), body.text);
    if (fields === null) return sendJson(res, 400, errorBody('bad_request', '请求格式不正确'));

    const ip = clientIp(req);
    if (!this.ctx.limiter.hitIp(ip)) {
      return sendJson(res, 429, errorBody('too_many_requests', '尝试过于频繁，请稍后再试'));
    }

    const current = fields.currentPassword ?? fields.oldPassword ?? '';
    const next = fields.newPassword ?? fields.password ?? '';
    const ok = await verifyPassword(current, user.pw);
    if (!ok) {
      this.ctx.limiter.fail(ip);
      const delay = this.ctx.limiter.penalty(ip);
      if (delay > 0) await sleep(delay);
      return sendJson(res, 400, errorBody('bad_password', '旧密码不对'));
    }

    const before = new Set(this.ctx.store.listSessionsOf(user.id).map((s) => s.id));
    const result = await changePassword(this.ctx.store, user, next, {
      keepSessionId: identity.sessionId,
    });
    if (!result.ok) {
      return sendJson(res, 400, errorBody('invalid_password', passwordMessage(result.reason)));
    }

    // changePassword 已在同一个事务里删掉其余会话；这里只负责关掉它们的 WS。
    const after = new Set(this.ctx.store.listSessionsOf(user.id).map((s) => s.id));
    for (const id of before) {
      if (!after.has(id)) this.ctx.closeSessionSockets(id, 4002, 'session-ended');
    }
    this.ctx.limiter.succeed(ip);
    sendJson(res, 200, { ok: true });
  }

  /* ------------------------------ 邀请码管理 ------------------------------- */

  /** 仅 owner 可用的邀请码接口；返回 false 表示已经写好拒绝响应。 */
  private requireOwner(res: ServerResponse, identity: Identity | null): identity is Identity {
    if (identity === null) {
      sendJson(res, 401, errorBody('unauthenticated', '请先登录'));
      return false;
    }
    if (identity.role !== 'owner') {
      sendJson(res, 403, errorBody('forbidden', '只有 owner 可以管理邀请码'));
      return false;
    }
    return true;
  }

  private listInviteRoute(res: ServerResponse, identity: Identity | null): void {
    if (!this.requireOwner(res, identity)) return;
    const now = this.ctx.now();
    const invites = [...this.ctx.store.listInvites()]
      .sort((a, b) => b.createdAt - a.createdAt || a.code.localeCompare(b.code))
      .map((invite) => this.publicInvite(invite, now));
    sendJson(res, 200, { invites });
  }

  private async createInviteRoute(
    req: IncomingMessage,
    res: ServerResponse,
    identity: Identity | null,
  ): Promise<void> {
    if (!this.requireOwner(res, identity)) return;

    const body = await readBody(req);
    if (!body.ok) {
      sendJson(res, body.status, errorBody(body.code, body.message));
      return;
    }
    const fields: Record<string, string> | null =
      body.text.trim().length === 0 ? {} : parseBody(headerValue(req, 'content-type'), body.text);
    if (fields === null) {
      sendJson(res, 400, errorBody('bad_request', '请求格式不正确'));
      return;
    }

    let count = 1;
    if (fields.count !== undefined && fields.count.trim() !== '') {
      const parsed = Number(fields.count);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > INVITE_BATCH_MAX) {
        sendJson(
          res,
          400,
          errorBody('invalid_count', `单次生成数量需在 1–${INVITE_BATCH_MAX} 之间`),
        );
        return;
      }
      count = parsed;
    }

    let days: number | undefined;
    if (fields.days !== undefined && fields.days.trim() !== '') {
      const parsed = Number(fields.days);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_INVITE_DAYS) {
        sendJson(res, 400, errorBody('invalid_days', `有效天数需在 1–${MAX_INVITE_DAYS} 之间`));
        return;
      }
      days = parsed;
    }

    const now = this.ctx.now();
    const invites = await createStoredInvites(
      this.ctx.store,
      count,
      now,
      days === undefined ? {} : { days },
    );
    // 邀请码本身就是可复制的凭据，不写进日志
    this.ctx.log('[auth] owner 生成邀请码', count, '个');
    sendJson(res, 200, { invites: invites.map((invite) => this.publicInvite(invite, now)) });
  }

  private publicInvite(invite: Invite, now: number): PublicInvite {
    const out: PublicInvite = {
      code: invite.code,
      createdAt: invite.createdAt,
      state: inviteState(invite, now),
    };
    if (invite.expiresAt !== undefined) out.expiresAt = invite.expiresAt;
    if (invite.usedBy !== undefined) {
      // 优先给 owner 看用户名；账号已被删除时退回原始 id（比空着更有用）
      out.usedBy = this.ctx.store.getUser(invite.usedBy)?.username ?? invite.usedBy;
      if (invite.usedAt !== undefined) out.usedAt = invite.usedAt;
    }
    return out;
  }

  /* --------------------------------- 内部 --------------------------------- */

  private dummy(): Promise<PasswordHash> {
    this.dummyHash ??= hashPassword(DUMMY_PASSWORD);
    return this.dummyHash;
  }

  /** 登录/注册成功后：换新会话（防固定）、落 Cookie、按需跳转。 */
  private async startSession(
    req: IncomingMessage,
    res: ServerResponse,
    user: User,
    remember: boolean,
    formPost: boolean,
    next: string | undefined,
  ): Promise<void> {
    const now = this.ctx.now();
    // 防会话固定：登录前那个 Cookie 指向的会话直接作废
    const previous = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (previous !== undefined) await this.ctx.store.deleteSession(previous);

    const session = await openSession(this.ctx.store, user, {
      now,
      remember,
      ip: clientIp(req),
      ua: headerValue(req, 'user-agent'),
    });
    await recordLogin(this.ctx.store, user, now);
    await this.ctx.store.sweep(now);

    const cookie = serializeCookie(SESSION_COOKIE, session.id, {
      path: '/',
      httpOnly: true,
      secure: isSecureRequest(req),
      sameSite: 'Lax',
      maxAge: cookieMaxAge(session),
    });
    const location = safeNext(next);

    if (formPost) {
      res.writeHead(302, { location, 'set-cookie': cookie, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true, user: publicUser(user) }, { 'set-cookie': cookie });
  }

  private clearCookie(req: IncomingMessage): string {
    return serializeCookie(SESSION_COOKIE, '', {
      path: '/',
      httpOnly: true,
      secure: isSecureRequest(req),
      sameSite: 'Lax',
      maxAge: 0,
    });
  }

  /** 失败响应：浏览器表单回登录页（含错误文案），其余一律 JSON。 */
  private respond(
    res: ServerResponse,
    formPost: boolean,
    status: number,
    code: string,
    message: string,
  ): void {
    if (formPost && wantsHtml(res.req)) {
      sendLoginPage(res, this.ctx.registration, status, message);
      return;
    }
    sendJson(res, status, errorBody(code, message));
  }

  /** CSRF：Origin 必须与 Host 同源（浏览器），且必须带自定义头或走普通表单提交。 */
  private checkCsrf(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = headerValue(req, 'origin');
    if (origin.length > 0) {
      const host = originHostOf(origin);
      if (host === '' || host !== headerValue(req, 'host')) {
        sendJson(res, 403, errorBody('bad_origin', '请求来源不被接受'));
        return false;
      }
    }
    const requestedWith = headerValue(req, 'x-requested-with');
    if (requestedWith !== 'park' && !isFormContentType(req.headers['content-type'])) {
      sendJson(res, 403, errorBody('csrf', '缺少必要的请求头'));
      return false;
    }
    return true;
  }
}

function registerFailure(
  reason: string,
  detail: string | undefined,
): { status: number; code: string; message: string } {
  switch (reason) {
    case 'registration_closed':
      return { status: 403, code: 'registration_closed', message: '暂不开放注册' };
    case 'invite_required':
      return { status: 400, code: 'invite_required', message: '需要邀请码' };
    case 'invite_invalid':
      return { status: 400, code: 'invite_invalid', message: '邀请码无效或已被使用' };
    case 'username_taken':
      return { status: 409, code: 'username_taken', message: '用户名已被占用' };
    case 'invalid_username':
      return { status: 400, code: 'invalid_username', message: usernameMessage(detail) };
    case 'invalid_password':
      return { status: 400, code: 'invalid_password', message: passwordMessage(detail) };
    default:
      return { status: 400, code: 'invalid_input', message: '注册信息不合法' };
  }
}
