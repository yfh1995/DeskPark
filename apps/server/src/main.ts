import { mkdir } from 'node:fs/promises';

import { createFileStore, ensureInitialAdmin, type AuthStore } from '@park/auth';

import { resolveAuthDataDir, resolveAuthMode, resolveRegistrationMode } from './auth/config';
import { startServer } from './server';
import type { AuthOption } from './server';

const port = Number(process.env.PORT) || 8787;
const turnTimeoutMs = Number(process.env.TURN_TIMEOUT_MS) || 30_000;

/**
 * 多久检查一次 auth.json 是否被管理 CLI 改过（毫秒）。
 * CLI 与常驻服务是两个进程，靠 store.reloadIfChanged() 按文件指纹增量重载，
 * 这样「服务器上手动建号」无需重启服务即可生效。
 */
const AUTH_RELOAD_INTERVAL_MS = 3_000;

const authMode = resolveAuthMode();
const registration = resolveRegistrationMode();
const authDataDir = resolveAuthDataDir();

async function prepareAuth(): Promise<AuthOption> {
  if (authMode === 'off') return { mode: 'off' };

  // 目录权限 0700：auth.json 里有密码哈希与会话，同机其他用户不该读到
  await mkdir(authDataDir, { recursive: true, mode: 0o700 });
  const store: AuthStore = createFileStore(authDataDir);
  await store.load();

  const admin = await ensureInitialAdmin(store, process.env);
  if (admin.created) {
    console.log(`   已按 ADMIN_USERNAME 创建初始管理员：${admin.user.username}`);
  } else if (admin.reason === 'owner_exists') {
    // 已有 owner，正常情况，不刷日志
  } else if (admin.reason === 'missing_env') {
    console.log(
      '   尚未创建任何管理员账号：请用管理 CLI 建号，或设置 ADMIN_USERNAME/ADMIN_PASSWORD',
    );
  } else {
    console.log(
      `   初始管理员创建失败（ADMIN_USERNAME/ADMIN_PASSWORD 不合法）：${admin.detail ?? ''}`,
    );
  }

  return { mode: 'on', store, registration };
}

async function main(): Promise<void> {
  const auth = await prepareAuth();

  const server = startServer({
    port,
    host: process.env.HOST,
    staticDir: process.env.STATIC_DIR,
    auth,
    config: {
      turnTimeoutMs,
      log: (...args) => console.log(new Date().toISOString(), ...args),
    },
  });

  console.log(`   访问需登录: ${server.authEnabled ? '是' : '否'}`);
  let reloadTimer: NodeJS.Timeout | null = null;
  if (auth.mode === 'on') {
    console.log(`   认证数据目录: ${authDataDir}`);
    console.log(`   注册模式: ${registration}`);
    console.log(`   账号库自动重载间隔: ${AUTH_RELOAD_INTERVAL_MS / 1000}s（CLI 建号无需重启）`);
    const store: AuthStore = auth.store;
    reloadTimer = setInterval(() => {
      // unref：别拦着进程退出；reload 失败只记日志，不影响对局
      void store.reloadIfChanged().catch((error: unknown) => {
        console.log(new Date().toISOString(), '[auth] 重新加载账号库失败', error);
      });
    }, AUTH_RELOAD_INTERVAL_MS);
    reloadTimer.unref();
  }

  server.ready.then((p) => {
    console.log(`🏯 闲亭服务器已启动  http://localhost:${p}   (WebSocket: /ws)`);
    console.log(`   静态资源目录: ${server.staticDir}`);
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (reloadTimer !== null) clearInterval(reloadTimer);
      server.close().finally(() => process.exit(0));
    });
  }
}

void main();
