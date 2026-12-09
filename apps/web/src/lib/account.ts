/**
 * 账号相关的前端接口适配：`/api/auth/me` 与邀请码管理。
 *
 * - 所有 POST 必须带 `x-requested-with: park`（服务端 CSRF 闸门）；
 * - AUTH_MODE=off 时 `/api/auth/*` 会回落到 SPA 的 index.html，这里按「未登录」处理；
 * - 不缓存任何账号数据：每次进页面重新拉取。
 */

export type UserRole = 'owner' | 'member';

export interface AccountUser {
  id: string;
  username: string;
  displayName: string;
  avatar?: string;
  role: UserRole;
}

export type AccountMe = { authenticated: false } | { authenticated: true; user: AccountUser };

export type InviteState = 'unused' | 'used' | 'expired';

export interface AdminInvite {
  code: string;
  createdAt: number;
  expiresAt?: number;
  usedBy?: string;
  usedAt?: number;
  state: InviteState;
}

export class AccountApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AccountApiError';
    this.status = status;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

async function readJson(res: Response): Promise<unknown> {
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

async function failure(res: Response): Promise<AccountApiError> {
  const body = await readJson(res);
  if (isRecord(body) && isRecord(body.error)) {
    const code = optionalString(body.error.code) ?? 'error';
    const message = optionalString(body.error.message) ?? `请求失败（${res.status}）`;
    return new AccountApiError(res.status, code, message);
  }
  return new AccountApiError(res.status, 'error', `请求失败（${res.status}）`);
}

function toAccountUser(value: unknown): AccountUser | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id);
  const username = optionalString(value.username);
  const displayName = optionalString(value.displayName);
  const role = value.role;
  if (id === undefined || username === undefined || displayName === undefined) return null;
  if (role !== 'owner' && role !== 'member') return null;
  const user: AccountUser = { id, username, displayName, role };
  const avatar = optionalString(value.avatar);
  if (avatar !== undefined) user.avatar = avatar;
  return user;
}

/** 当前登录身份；拿不到有效 JSON（未登录 / AUTH_MODE=off）时返回未登录。 */
export async function fetchMe(): Promise<AccountMe> {
  try {
    const res = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { authenticated: false };
    const body = await readJson(res);
    if (!isRecord(body) || body.authenticated !== true) return { authenticated: false };
    const user = toAccountUser(body.user);
    return user === null ? { authenticated: false } : { authenticated: true, user };
  } catch {
    return { authenticated: false };
  }
}

function toInvite(value: unknown): AdminInvite | null {
  if (!isRecord(value)) return null;
  const code = optionalString(value.code);
  const createdAt = optionalNumber(value.createdAt);
  const state = value.state;
  if (code === undefined || createdAt === undefined) return null;
  if (state !== 'unused' && state !== 'used' && state !== 'expired') return null;

  const invite: AdminInvite = { code, createdAt, state };
  const expiresAt = optionalNumber(value.expiresAt);
  if (expiresAt !== undefined) invite.expiresAt = expiresAt;
  const usedBy = optionalString(value.usedBy);
  if (usedBy !== undefined) invite.usedBy = usedBy;
  const usedAt = optionalNumber(value.usedAt);
  if (usedAt !== undefined) invite.usedAt = usedAt;
  return invite;
}

function invitesFrom(body: unknown): AdminInvite[] {
  if (!isRecord(body) || !Array.isArray(body.invites)) {
    throw new AccountApiError(200, 'bad_response', '返回格式不正确');
  }
  const invites: AdminInvite[] = [];
  for (const item of body.invites) {
    const invite = toInvite(item);
    if (invite !== null) invites.push(invite);
  }
  return invites;
}

/** 邀请码列表（仅 owner；非 owner 会抛 403 AccountApiError）。 */
export async function listInvites(): Promise<AdminInvite[]> {
  const res = await fetch('/api/auth/invites', {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw await failure(res);
  return invitesFrom(await readJson(res));
}

/** 生成一批邀请码；days 省略表示永久有效。 */
export async function generateInvites(count: number, days?: number): Promise<AdminInvite[]> {
  const body: Record<string, number> = { count };
  if (days !== undefined) body.days = days;
  const res = await fetch('/api/auth/invites', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-requested-with': 'park',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res);
  return invitesFrom(await readJson(res));
}
