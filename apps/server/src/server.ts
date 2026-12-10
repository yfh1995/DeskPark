import type { ServerMessage } from '@park/protocol';
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { AuthStore, RegistrationMode } from '@park/auth';
import { handleAiProxy, isAiProxyPath } from './aiProxy';
import { clientIp } from './auth/api';
import type { RateLimits } from './auth/api';
import { AuthGuard } from './auth/guard';
import type { Identity } from './auth/guard';
import type { ServerConfig } from './rooms';
import { DEFAULT_CONFIG, Hub } from './rooms';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  // 音频资源（语音播报包）：iOS Safari / 微信 WebView 对媒体 MIME 敏感，
  // 配合 nosniff 时回落 octet-stream 会拒播，必须按扩展名给出真实类型
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
};

export type AuthOption =
  | { mode: 'off' }
  | {
      mode: 'on';
      store: AuthStore;
      registration?: RegistrationMode;
      /** 限流阈值，仅供测试调整；线上用默认值（10/IP、5/账号）。 */
      rateLimits?: Partial<RateLimits>;
    };

export interface StartOptions {
  port: number;
  host?: string;
  staticDir?: string | null;
  config?: Partial<ServerConfig>;
  /** 不传＝完全不启用鉴权（现有测试与独立使用场景）；主进程按 AUTH_MODE 传入。 */
  auth?: AuthOption;
}

function defaultStaticDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  return resolve(here, '../../web/dist');
}

function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(root, rel));
  const inside = file.startsWith(root + sep);
  const target =
    inside && existsSync(file) && statSync(file).isFile() ? file : join(root, 'index.html');
  if (!existsSync(target)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Web 客户端尚未构建。请先运行 npm run build，或使用 npm run dev 进行开发。');
    return;
  }
  const ext = extname(target);
  const immutable = target.startsWith(join(root, 'assets') + sep);
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(target).pipe(res);
}

export function startServer(opts: StartOptions) {
  const config: ServerConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const hub = new Hub(config);
  const staticDir = opts.staticDir === null ? null : resolve(opts.staticDir ?? defaultStaticDir());
  // 鉴权闸门：mode=off 或未提供 auth 时完全不建闸门，行为与无认证版本逐字一致
  const guard =
    opts.auth === undefined || opts.auth.mode === 'off'
      ? null
      : new AuthGuard({
          store: opts.auth.store,
          mode: 'on',
          registration: opts.auth.registration,
          rateLimits: opts.auth.rateLimits,
          log: config.log,
        });
  const authEnabled = guard !== null;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (guard !== null && (await guard.handle(req, res))) return;
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...hub.stats() }));
      return;
    }
    if (isAiProxyPath(req.url)) {
      void handleAiProxy(req, res);
      return;
    }
    if (!staticDir) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveStatic(staticDir, req, res);
  };

  const http = createHttpServer((req, res) => {
    // 鉴权要 await 存储 IO，回调本身保持同步形态，错误在这里兜底，避免未处理的 rejection
    void handleRequest(req, res).catch((error: unknown) => {
      config.log?.('[server] 请求处理失败', error);
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('服务器内部错误');
    });
  });

  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 16 * 1024 });
  wss.on('connection', (socket, req) => {
    const send = (msg: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };

    let dispatch: ((raw: string) => void) | null = null;
    const buffered: string[] = [];

    const attach = (identity: Identity | null) => {
      const { onMessage, onClose } = hub.connect(send, identity ?? undefined);
      dispatch = onMessage;
      socket.on('close', onClose);
      // 握手是异步的：客户端连上就发的 hello 先排队，拿到身份后再按序处理
      for (const raw of buffered.splice(0)) onMessage(raw);
    };

    // 简单限流：每秒最多 30 条消息
    let windowStart = Date.now();
    let count = 0;
    socket.on('message', (data) => {
      const now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > 30) return;
      const raw = data.toString();
      if (dispatch !== null) dispatch(raw);
      else if (buffered.length < 32) buffered.push(raw);
    });
    socket.on('error', () => socket.close());

    if (guard === null) {
      attach(null);
      return;
    }
    void guard
      .authorize(req)
      .then((identity) => {
        if (identity === null) {
          // 只记 IP：不打印 Cookie 值，也不打印任何凭据
          config.log?.('[auth] 未授权连接', clientIp(req));
          socket.close(4001, 'unauthorized');
          return;
        }
        guard.trackSocket(socket, identity);
        attach(identity);
      })
      .catch((error: unknown) => {
        config.log?.('[auth] 握手校验失败', error);
        socket.close(1011, 'auth error');
      });
  });

  // 心跳：清理僵尸连接
  const alive = new WeakSet<object>();
  wss.on('connection', (socket) => {
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
  });
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!alive.has(socket)) {
        socket.terminate();
        continue;
      }
      alive.delete(socket);
      socket.ping();
    }
  }, 30_000);
  const sweeper = setInterval(() => hub.sweep(), 30_000);

  const ready = new Promise<number>((resolveReady) => {
    http.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      const addr = http.address();
      resolveReady(typeof addr === 'object' && addr ? addr.port : opts.port);
    });
  });

  const close = async () => {
    clearInterval(heartbeat);
    clearInterval(sweeper);
    guard?.dispose();
    hub.dispose();
    for (const s of wss.clients) s.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => http.close(() => r()));
  };

  return { hub, ready, close, staticDir, authEnabled };
}
