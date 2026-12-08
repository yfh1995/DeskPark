/**
 * 鉴权闸门：HTTP 请求与 WS 握手各过一次。
 *
 * 用户要求「对局中不允许令牌失效」，因此这里**只**在
 *   1) 新的 HTTP 请求；
 *   2) 新的 WebSocket 握手
 * 两个位置校验会话。已经建立的 WS 不会被主动断开 —— 唯一会主动关连接的是
 * 用户自己的动作（登出 / 改密 / 管理员封禁），那走 closeSessionSockets。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { authenticate } from '@park/auth';
import type { AuthStore, RegistrationMode, Session, User } from '@park/auth';

import {
  AuthApi,
  RateLimiter,
  SESSION_COOKIE,
  clientIp,
  errorBody,
  originHostOf,
  sendJson,
  sendLoginPage,
} from './api';
import type { RateLimits } from './api';
import { parseCookies } from './cookie';

export { SESSION_COOKIE };

/** 登录后的身份视图：WS 层用 acct:<accountId> 认人，不再信任客户端 token/name。 */
export interface Identity {
  accountId: string;
  username: string;
  displayName: string;
  avatar?: string;
  role: 'owner' | 'member';
  sessionId: string;
}

/** guard 只需要 socket 的这几个能力，方便单测用替身。 */
export interface AuthSocket {
  readyState: number;
  close(code?: number, reason?: string): void;
  once(event: 'close', listener: () => void): void;
}

export interface AuthGuardOptions {
  store: AuthStore;
  mode: 'on' | 'off';
  registration?: RegistrationMode;
  log?: (...args: unknown[]) => void;
  /** 注入时钟便于测试；默认 Date.now。 */
  now?: () => number;
  /** 限流阈值，默认 10/IP/分钟、5/用户名/分钟；仅供测试收紧或放宽。 */
  rateLimits?: Partial<RateLimits>;
}

const WS_CLOSED = 3;

export class AuthGuard {
  readonly mode: 'on' | 'off';
  readonly registration: RegistrationMode;

  private readonly store: AuthStore;
  private readonly log?: (...args: unknown[]) => void;
  private readonly now: () => number;
  private readonly api: AuthApi;
  private readonly limiter: RateLimiter;
  /** sessionId -> 该会话建立的 socket；accountId -> 该账号的全部 socket。 */
  private readonly bySession = new Map<string, Set<AuthSocket>>();
  private readonly byAccount = new Map<string, Set<AuthSocket>>();

  constructor(opts: AuthGuardOptions) {
    this.mode = opts.mode;
    this.registration = opts.registration ?? 'invite';
    this.store = opts.store;
    this.log = opts.log;
    this.now = opts.now ?? (() => Date.now());
    this.limiter = new RateLimiter(this.now, opts.rateLimits ?? {});
    this.api = new AuthApi({
      store: opts.store,
      registration: this.registration,
      now: this.now,
      log: (...args) => this.log?.(...args),
      closeSessionSockets: (sessionId, code, reason) =>
        this.closeSessionSockets(sessionId, code, reason),
      limiter: this.limiter,
    });
  }

  /** 处理 HTTP：返回 true 表示已响应（调用方不得再写响应）。 */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (this.mode === 'off') return false;

    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');

    const url = new URL(req.url ?? '/', 'http://localhost');

    // 健康检查永远公开（探活不受登录影响）
    if (url.pathname === '/healthz') return false;

    if (url.pathname === '/api/auth' || url.pathname.startsWith('/api/auth/')) {
      const current = await this.resolveSession(req);
      await this.api.handle(
        req,
        res,
        url,
        current === null ? null : current.identity,
        current === null ? null : current.user,
      );
      return true;
    }

    const current = await this.resolveSession(req);
    if (current !== null) return false; // 已登录：交给 aiProxy / 静态资源

    // 未登录：接口给 JSON，页面给服务端渲染的登录页（不加载 SPA bundle）
    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 401, errorBody('unauthenticated', '请先登录'));
      return true;
    }
    sendLoginPage(res, this.registration, 200);
    return true;
  }

  /** WS 握手校验：返回 identity 或 null。 */
  async authorize(req: IncomingMessage): Promise<Identity | null> {
    if (this.mode === 'off') return null;

    // 浏览器发起的跨站 WS 会带 Origin；与 Host 不一致直接拒绝（Node 的 ws 客户端不带）。
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      const originHost = originHostOf(origin);
      if (originHost === '' || originHost !== req.headers.host) {
        this.log?.('[auth] 未授权连接', clientIp(req), 'origin 不匹配');
        return null;
      }
    }

    const current = await this.resolveSession(req);
    return current === null ? null : current.identity;
  }

  /** 授权成功后登记，close 时自动反登记。 */
  trackSocket(socket: AuthSocket, identity: Identity): void {
    if (socket.readyState === WS_CLOSED) return;

    this.add(this.bySession, identity.sessionId, socket);
    this.add(this.byAccount, identity.accountId, socket);
    socket.once('close', () => {
      this.remove(this.bySession, identity.sessionId, socket);
      this.remove(this.byAccount, identity.accountId, socket);
    });
  }

  /** 用户主动登出 / 改密踢人 / 封禁时关闭该会话的连接。 */
  closeSessionSockets(sessionId: string, code: number, reason: string): void {
    const sockets = this.bySession.get(sessionId);
    if (sockets === undefined) return;
    for (const socket of [...sockets]) socket.close(code, reason);
    this.bySession.delete(sessionId);
  }

  /** 关闭某账号的全部连接（管理员封禁用；返回关闭数量）。 */
  closeAccountSockets(accountId: string, code: number, reason: string): number {
    const sockets = this.byAccount.get(accountId);
    if (sockets === undefined) return 0;
    const list = [...sockets];
    for (const socket of list) socket.close(code, reason);
    this.byAccount.delete(accountId);
    return list.length;
  }

  dispose(): void {
    this.limiter.dispose();
    this.bySession.clear();
    this.byAccount.clear();
  }

  private async resolveSession(
    req: IncomingMessage,
  ): Promise<{ identity: Identity; user: User; session: Session } | null> {
    const sessionId = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;

    // @park/auth 内部完成「校验 + 滑动续期 + 落盘节流」，这里不再重复判定
    const auth = await authenticate(this.store, sessionId, this.now());
    if (auth === undefined) return null;

    const { user, session } = auth;
    const identity: Identity = {
      accountId: user.id,
      username: user.username,
      displayName: user.displayName,
      ...(user.avatar === undefined ? {} : { avatar: user.avatar }),
      role: user.role,
      sessionId: session.id,
    };
    return { identity, user, session };
  }

  private add(map: Map<string, Set<AuthSocket>>, key: string, socket: AuthSocket): void {
    const set = map.get(key);
    if (set === undefined) map.set(key, new Set([socket]));
    else set.add(socket);
  }

  private remove(map: Map<string, Set<AuthSocket>>, key: string, socket: AuthSocket): void {
    const set = map.get(key);
    if (set === undefined) return;
    set.delete(socket);
    if (set.size === 0) map.delete(key);
  }
}
