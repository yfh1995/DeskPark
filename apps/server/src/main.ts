import { mkdir } from 'node:fs/promises';

import { createFileStore, ensureInitialAdmin, type AuthStore } from '@park/auth';

import { resolveAuthDataDir, resolveAuthMode, resolveRegistrationMode } from './auth/config';
import { startServer } from './server';
import type { AuthOption } from './server';

const port = Number(process.env.PORT) || 8787;
const turnTimeoutMs = Number(process.env.TURN_TIMEOUT_MS) || 30_000;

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
  if (auth.mode === 'on') {
    console.log(`   认证数据目录: ${authDataDir}`);
    console.log(`   注册模式: ${registration}`);
  }

  server.ready.then((p) => {
    console.log(`🏯 闲亭服务器已启动  http://localhost:${p}   (WebSocket: /ws)`);
    console.log(`   静态资源目录: ${server.staticDir}`);
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      server.close().finally(() => process.exit(0));
    });
  }
}

void main();
