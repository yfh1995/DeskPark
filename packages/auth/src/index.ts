/**
 * @park/auth —— 账号领域层。
 *
 * 边界：
 * - 只有数据模型、密码哈希、会话规则与 JSON 文件存储；
 * - 不 import node:http / node:net / ws / @park/protocol / React，不解析 Cookie；
 * - HTTP 路由、登录页、WebSocket 握手校验由服务端（卡 B）调用这里的接口完成。
 */

export * from './constants';
export type { Invite, PasswordHash, Session, User, UserRole, Validation } from './model';
export {
  hashPassword,
  normalizeUsername,
  validatePassword,
  validateUsername,
  verifyPassword,
} from './password';
export {
  authenticate,
  createSession,
  isSessionExpired,
  isSessionValid,
  openSession,
  resolveExpiresAt,
  revokeUserSessions,
  touchSession,
} from './session';
export type { AuthenticatedSession, CreateSessionOptions } from './session';
export {
  consumeInvite,
  createInvites,
  createStoredInvites,
  DEFAULT_REGISTRATION_MODE,
  inviteExpiryFromDays,
  inviteState,
  normalizeInviteCode,
  validateInviteCode,
} from './invite';
export type {
  ConsumeInviteResult,
  CreateInvitesOptions,
  CreateStoredInvitesOptions,
  InviteFailure,
  InviteState,
  RegistrationMode,
} from './invite';
export {
  changePassword,
  createUser,
  recordLogin,
  registerUser,
  sanitizeDisplayName,
  setDisabled,
  setDisplayName,
  validateAvatar,
} from './user';
export type {
  ChangePasswordOptions,
  NewUserInput,
  RegisterFailure,
  RegisterOptions,
  RegisterResult,
} from './user';
export { ensureInitialAdmin } from './admin';
export type { InitialAdminResult } from './admin';
export { createFileStore, isRegularFile } from './store';
export type {
  AuthStore,
  AuthStoreSnapshot,
  AuthTx,
  InviteStore,
  SessionStore,
  UserStore,
} from './store';
export { createMutex } from './mutex';
export type { Mutex } from './mutex';
