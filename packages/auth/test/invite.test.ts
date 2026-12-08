import { describe, expect, it } from 'vitest';

import { DAY_MS, T0, createMemoryStore, fakeSession } from './helpers';
import { INVITE_ALPHABET, INVITE_CODE_LENGTH } from '../src/constants';
import {
  DEFAULT_REGISTRATION_MODE,
  consumeInvite,
  createInvites,
  normalizeInviteCode,
  validateInviteCode,
} from '../src/invite';
import { ensureInitialAdmin } from '../src/admin';
import { isSessionValid } from '../src/session';

describe('邀请码生成', () => {
  it('批量生成的码唯一、长度 8、字符集受限', () => {
    const invites = createInvites(200, T0);
    expect(invites).toHaveLength(200);
    const codes = new Set(invites.map((invite) => invite.code));
    expect(codes.size).toBe(200);
    for (const invite of invites) {
      expect(invite.code).toHaveLength(INVITE_CODE_LENGTH);
      expect(invite.createdAt).toBe(T0);
      expect(invite.usedBy).toBeUndefined();
      for (const char of invite.code) expect(INVITE_ALPHABET).toContain(char);
    }
  });

  it('可带统一到期时间', () => {
    const [invite] = createInvites(1, T0, { expiresAt: T0 + DAY_MS });
    expect(invite.expiresAt).toBe(T0 + DAY_MS);
    expect(createInvites(0, T0)).toEqual([]);
  });

  it('归一化去连字符与空白并转大写', () => {
    expect(normalizeInviteCode(' abcd-2345 ')).toBe('ABCD2345');
    expect(validateInviteCode('ABCD2345')).toEqual({ ok: true, value: 'ABCD2345' });
    expect(validateInviteCode('ABCD234')).toEqual({ ok: false, reason: 'bad_length' });
    expect(validateInviteCode('ABCD2340')).toEqual({ ok: false, reason: 'bad_charset' });
    expect(validateInviteCode(undefined)).toEqual({ ok: false, reason: 'not_string' });
  });
});

describe('邀请码核销', () => {
  it('找不到 / 已用 / 过期 三种原因', () => {
    const invites = createInvites(3, T0);
    expect(consumeInvite(invites, 'ZZZZZZZZ', 'u1', T0)).toEqual({
      ok: false,
      reason: 'not_found',
    });

    const first = consumeInvite(invites, invites[0].code, 'u1', T0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.invites[0].usedBy).toBe('u1');
    expect(first.invites[0].usedAt).toBe(T0);
    // 原数组不被修改
    expect(invites[0].usedBy).toBeUndefined();

    const again = consumeInvite(first.invites, invites[0].code, 'u2', T0 + 1);
    expect(again).toEqual({ ok: false, reason: 'used' });

    const expiring = [{ ...invites[1], expiresAt: T0 + DAY_MS }];
    expect(consumeInvite(expiring, expiring[0].code, 'u1', T0 + DAY_MS)).toEqual({
      ok: false,
      reason: 'expired',
    });
    // 到期前一刻仍可用
    expect(consumeInvite(expiring, expiring[0].code, 'u1', T0 + DAY_MS - 1).ok).toBe(true);
  });

  it('大小写与分组不影响核销', () => {
    const invites = createInvites(1, T0);
    const grouped = `${invites[0].code.slice(0, 4)}-${invites[0].code.slice(4)}`.toLowerCase();
    expect(consumeInvite(invites, grouped, 'u1', T0).ok).toBe(true);
  });
});

describe('初始管理员', () => {
  it('库中无 owner 时按环境变量创建，且只创建一次', async () => {
    const store = createMemoryStore();
    await store.load();

    const first = await ensureInitialAdmin(
      store,
      { ADMIN_USERNAME: 'Boss', ADMIN_PASSWORD: 'boss-password' },
      T0,
    );
    expect(first.created).toBe(true);
    if (!first.created) return;
    expect(first.user.role).toBe('owner');
    expect(first.user.username).toBe('boss');

    const second = await ensureInitialAdmin(
      store,
      { ADMIN_USERNAME: 'other', ADMIN_PASSWORD: 'other-password' },
      T0,
    );
    expect(second).toEqual({ created: false, reason: 'owner_exists' });
    expect(store.listUsers()).toHaveLength(1);
  });

  it('缺少环境变量时不建号', async () => {
    const store = createMemoryStore();
    await store.load();
    expect(await ensureInitialAdmin(store, {}, T0)).toEqual({
      created: false,
      reason: 'missing_env',
    });
    expect(await ensureInitialAdmin(store, { ADMIN_USERNAME: 'boss' }, T0)).toEqual({
      created: false,
      reason: 'missing_env',
    });
    expect(
      await ensureInitialAdmin(store, { ADMIN_USERNAME: ' ', ADMIN_PASSWORD: 'x' }, T0),
    ).toEqual({ created: false, reason: 'missing_env' });
  });

  it('环境变量不满足用户名/密码规则时报 invalid', async () => {
    const store = createMemoryStore();
    await store.load();
    expect(
      await ensureInitialAdmin(
        store,
        { ADMIN_USERNAME: '张三丰', ADMIN_PASSWORD: 'boss-password' },
        T0,
      ),
    ).toEqual({ created: false, reason: 'invalid', detail: 'invalid_chars' });
    expect(store.listUsers()).toHaveLength(0);
  });

  it('默认注册策略为 invite', () => {
    expect(DEFAULT_REGISTRATION_MODE).toBe('invite');
  });

  it('建出的 owner 可以用来开会话', async () => {
    const store = createMemoryStore();
    await store.load();
    const result = await ensureInitialAdmin(
      store,
      { ADMIN_USERNAME: 'boss', ADMIN_PASSWORD: 'boss-password' },
      T0,
    );
    if (!result.created) throw new Error('未建号');
    const session = fakeSession({ userId: result.user.id, expiresAt: T0 + DAY_MS });
    expect(isSessionValid(session, result.user, T0 + 1000)).toBe(true);
    expect(isSessionValid(session, result.user, T0 + DAY_MS)).toBe(false);
  });
});
