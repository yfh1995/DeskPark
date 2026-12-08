/**
 * 服务端账号鉴权的运行参数。
 *
 * 这些值只属于「接入层」（卡 B）：领域层 @park/auth 不认识环境变量，
 * 但主进程与管理 CLI 必须按同一套规则解析 AUTH_DATA_DIR，否则命令行建的号
 * 会落进另一个 auth.json。
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RegistrationMode } from '@park/auth';

export type AuthMode = 'on' | 'off';

const DATA_DIR_NAME = 'deskpark-data';

/** 向上找仓库根：同时存在 apps/server/package.json 与 packages/auth/package.json。 */
function findRepoRoot(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 8; i += 1) {
    if (
      existsSync(resolve(dir, 'apps/server/package.json')) &&
      existsSync(resolve(dir, 'packages/auth/package.json'))
    ) {
      return dir;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 认证数据目录（auth.json 的父目录）。
 *
 * 优先 AUTH_DATA_DIR；否则用「仓库根的上一级 / deskpark-data」（部署时数据与代码分离，
 * 重新拉代码不会把账号一起删掉）；再退化为「当前工作目录的上一级 / deskpark-data」。
 * 解析结果由主进程启动日志打印，便于运维核对。
 */
export function resolveAuthDataDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.AUTH_DATA_DIR;
  if (typeof explicit === 'string' && explicit.trim().length > 0) return resolve(explicit.trim());

  const here = fileURLToPath(new URL('.', import.meta.url));
  const repoRoot = findRepoRoot(here) ?? findRepoRoot(process.cwd());
  const base = repoRoot ?? process.cwd();
  return resolve(base, '..', DATA_DIR_NAME);
}

/** 未知取值的告警（启动日志一行，不静默降级）。 */
function warnUnknown(name: string, raw: string | undefined, fallback: string): void {
  const value = (raw ?? '').trim();
  if (value.length === 0) return;
  console.warn(`[auth] 未知 ${name}=${value}，按 ${fallback} 处理`);
}

/** AUTH_MODE：默认 on；只有显式 off 才关，不认识的值按 on 处理并告警。 */
export function resolveAuthMode(env: Record<string, string | undefined> = process.env): AuthMode {
  const raw = (env.AUTH_MODE ?? '').trim().toLowerCase();
  if (raw === 'off') return 'off';
  if (raw !== 'on') warnUnknown('AUTH_MODE', env.AUTH_MODE, 'on');
  return 'on';
}

/** AUTH_REGISTRATION_MODE：closed / invite / open，默认 invite（手动建号 + 邀请码）。 */
export function resolveRegistrationMode(
  env: Record<string, string | undefined> = process.env,
): RegistrationMode {
  const raw = (env.AUTH_REGISTRATION_MODE ?? '').trim().toLowerCase();
  if (raw === 'closed' || raw === 'invite' || raw === 'open') return raw;
  warnUnknown('AUTH_REGISTRATION_MODE', env.AUTH_REGISTRATION_MODE, 'invite');
  return 'invite';
}
