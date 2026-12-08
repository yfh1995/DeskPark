import { createUser } from './user';
import type { User } from './model';
import type { AuthStore } from './store';

export type InitialAdminResult =
  | { created: true; user: User }
  | { created: false; reason: 'owner_exists' | 'missing_env' | 'invalid'; detail?: string };

/**
 * 首个 owner 由服务器环境变量一次性创建（ADMIN_USERNAME / ADMIN_PASSWORD）。
 * 只做领域层判断：库中已有 owner 就什么都不做，可重复调用。
 * 调用方是卡 B 的服务端启动逻辑，本函数不读 process 之外的任何环境。
 */
export async function ensureInitialAdmin(
  store: AuthStore,
  env: Record<string, string | undefined> = process.env,
  now: number = Date.now(),
): Promise<InitialAdminResult> {
  const hasOwner = store.listUsers().some((user) => user.role === 'owner');
  if (hasOwner) return { created: false, reason: 'owner_exists' };

  const username = env.ADMIN_USERNAME;
  const password = env.ADMIN_PASSWORD;
  if (!username || username.trim().length === 0 || !password || password.length === 0) {
    return { created: false, reason: 'missing_env' };
  }

  const created = await createUser(
    {
      username,
      displayName: username.trim(),
      password,
      role: 'owner',
    },
    now,
  );
  if (!created.ok) return { created: false, reason: 'invalid', detail: created.reason };

  await store.upsertUser(created.value);
  return { created: true, user: created.value };
}
