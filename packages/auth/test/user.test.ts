import { describe, expect, it } from 'vitest';

import { DAY_MS, T0, createMemoryStore, withWriteLatency } from './helpers';
import { createInvites } from '../src/invite';
import { verifyPassword } from '../src/password';
import {
  changePassword,
  createUser,
  registerUser,
  sanitizeDisplayName,
  setDisabled,
} from '../src/user';
import { createSession, isSessionValid, openSession } from '../src/session';

describe('建号', () => {
  it('用户名归一化为小写，密码可校验', async () => {
    const created = await createUser({ username: '  Alice ', password: 'good-password' }, T0);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.username).toBe('alice');
    expect(created.value.role).toBe('member');
    expect(created.value.disabled).toBe(false);
    expect(created.value.createdAt).toBe(T0);
    await expect(verifyPassword('good-password', created.value.pw)).resolves.toBe(true);
    await expect(verifyPassword('wrong-password', created.value.pw)).resolves.toBe(false);
  });

  it('显示名去控制字符、去首尾空白、按码点截断到 20', async () => {
    expect(sanitizeDisplayName('  阿亭  ', 'alice')).toBe('阿亭');
    expect(sanitizeDisplayName('a\u0000b\u001fc', 'alice')).toBe('abc');
    expect(sanitizeDisplayName('   ', 'alice')).toBe('alice');
    expect(sanitizeDisplayName('x'.repeat(30), 'alice')).toHaveLength(20);
    // 按码点截断：20 个 emoji = 40 个 UTF-16 单元，不会被劈成半个代理对
    const emoji = sanitizeDisplayName('😀'.repeat(25), 'alice');
    expect(Array.from(emoji)).toHaveLength(20);
    expect(emoji).toHaveLength(40);
  });

  it('形象 id 超过 64 字符被拒', async () => {
    const bad = await createUser(
      { username: 'bob', password: 'good-password', avatar: 'a'.repeat(65) },
      T0,
    );
    expect(bad).toEqual({ ok: false, reason: 'too_long' });
    const good = await createUser(
      { username: 'bob', password: 'good-password', avatar: 'avatar-7' },
      T0,
    );
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value.avatar).toBe('avatar-7');
  });
});

describe('注册', () => {
  it('重名被拒，且大小写不同也算重名', async () => {
    const store = createMemoryStore();
    await store.load();
    const first = await registerUser(
      store,
      { username: 'alice', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    expect(first.ok).toBe(true);

    const again = await registerUser(
      store,
      { username: 'ALICE', password: 'another-password' },
      { mode: 'open', now: T0 },
    );
    expect(again).toEqual({ ok: false, reason: 'username_taken' });
    expect(store.listUsers()).toHaveLength(1);
  });

  it('注册后密码错误登不上、密码正确可校验', async () => {
    const store = createMemoryStore();
    await store.load();
    await registerUser(
      store,
      { username: 'carol', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    const user = store.getUserByName('Carol');
    expect(user).toBeDefined();
    if (!user) return;
    await expect(verifyPassword('good-password', user.pw)).resolves.toBe(true);
    await expect(verifyPassword('Good-Password', user.pw)).resolves.toBe(false);
  });

  it('用户名/密码非法时分别报错', async () => {
    const store = createMemoryStore();
    await store.load();
    const badName = await registerUser(
      store,
      { username: '张三丰', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    expect(badName).toEqual({
      ok: false,
      reason: 'invalid_username',
      detail: 'invalid_chars',
    });

    const shortPw = await registerUser(
      store,
      { username: 'dave', password: '1234567' },
      { mode: 'open', now: T0 },
    );
    expect(shortPw).toEqual({ ok: false, reason: 'invalid_password', detail: 'too_short' });

    const sameName = await registerUser(
      store,
      { username: 'dave1234', password: 'DAVE1234' },
      { mode: 'open', now: T0 },
    );
    expect(sameName).toEqual({
      ok: false,
      reason: 'invalid_password',
      detail: 'equals_username',
    });
    expect(store.listUsers()).toHaveLength(0);
  });

  it('closed 模式一律拒绝', async () => {
    const store = createMemoryStore();
    await store.load();
    const result = await registerUser(
      store,
      { username: 'erin', password: 'good-password' },
      { mode: 'closed', now: T0 },
    );
    expect(result).toEqual({ ok: false, reason: 'registration_closed' });
  });

  it('invite 模式必须有可用邀请码，且邀请码一次性', async () => {
    const store = createMemoryStore();
    await store.load();
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);

    const noCode = await registerUser(
      store,
      { username: 'frank', password: 'good-password' },
      { mode: 'invite', now: T0 },
    );
    expect(noCode).toEqual({ ok: false, reason: 'invite_required' });

    const wrongCode = await registerUser(
      store,
      { username: 'frank', password: 'good-password' },
      { mode: 'invite', inviteCode: 'ZZZZZZZZ', now: T0 },
    );
    expect(wrongCode).toEqual({
      ok: false,
      reason: 'invite_invalid',
      detail: 'not_found',
    });

    const okResult = await registerUser(
      store,
      { username: 'frank', password: 'good-password' },
      { mode: 'invite', inviteCode: invite.code.toLowerCase(), now: T0 },
    );
    expect(okResult.ok).toBe(true);
    if (okResult.ok) expect(okResult.user.username).toBe('frank');
    expect(store.listInvites()[0].usedBy).toBeDefined();

    const reused = await registerUser(
      store,
      { username: 'grace', password: 'good-password' },
      { mode: 'invite', inviteCode: invite.code, now: T0 },
    );
    expect(reused).toEqual({ ok: false, reason: 'invite_invalid', detail: 'used' });
  });
});

describe('改密与禁用', () => {
  it('改密后其余会话全部失效，保留指定会话', async () => {
    const store = createMemoryStore();
    await store.load();
    const created = await registerUser(
      store,
      { username: 'henry', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const user = created.user;

    const keep = await openSession(store, user, { now: T0, remember: true });
    const other1 = await openSession(store, user, { now: T0, remember: true });
    const other2 = await openSession(store, user, { now: T0, remember: true });
    expect(store.listSessionsOf(user.id)).toHaveLength(3);

    const changed = await changePassword(store, user, 'brand-new-password', {
      keepSessionId: keep.id,
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;

    const remaining = store.listSessionsOf(user.id);
    expect(remaining.map((session) => session.id)).toEqual([keep.id]);
    expect(store.getSession(other1.id)).toBeUndefined();
    expect(store.getSession(other2.id)).toBeUndefined();
    expect(isSessionValid(keep, changed.value, T0 + DAY_MS)).toBe(true);
    await expect(verifyPassword('brand-new-password', changed.value.pw)).resolves.toBe(true);
  });

  it('改密仍然走密码强度校验', async () => {
    const store = createMemoryStore();
    await store.load();
    const created = await registerUser(
      store,
      { username: 'ivy', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    if (!created.ok) throw new Error('建号失败');
    await expect(changePassword(store, created.user, 'short')).resolves.toEqual({
      ok: false,
      reason: 'too_short',
    });
  });

  it('禁用后会话立刻失效', async () => {
    const store = createMemoryStore();
    await store.load();
    const created = await registerUser(
      store,
      { username: 'jack', password: 'good-password' },
      { mode: 'open', now: T0 },
    );
    if (!created.ok) throw new Error('建号失败');
    const session = createSession(created.user, { now: T0, remember: true });
    expect(isSessionValid(session, created.user, T0 + 1000)).toBe(true);

    const disabled = await setDisabled(store, created.user, true);
    expect(isSessionValid(session, disabled, T0 + 1000)).toBe(false);
  });
});
describe('注册的并发与原子性', () => {
  it('同一用户名并发注册只能成功一次，不会落成两条同名记录', async () => {
    const store = createMemoryStore();
    await store.load();

    const names = ['race', 'RACE', 'Race', 'rAcE'];
    const results = await Promise.all(
      names.map((username) =>
        registerUser(store, { username, password: 'good-password' }, { mode: 'open', now: T0 }),
      ),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({
      ok: false,
      reason: 'username_taken',
    });
    expect(store.listUsers()).toHaveLength(1);
  });

  it('同一个邀请码并发注册只能被核销一次', async () => {
    // 给写操作加 40ms 延迟：真实文件存储本来就有 IO 窗口，竞态不能靠"够快"侥幸躲过
    const store = withWriteLatency(createMemoryStore(), 40);
    await store.load();
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);

    const racers = ['racer1', 'racer2', 'racer3', 'racer4'];
    const results = await Promise.all(
      racers.map((username) =>
        registerUser(
          store,
          { username, password: 'good-password' },
          { mode: 'invite', inviteCode: invite.code, now: T0 },
        ),
      ),
    );

    const winners = results.filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    for (const lost of results.filter((result) => !result.ok)) {
      expect(lost).toEqual({ ok: false, reason: 'invite_invalid', detail: 'used' });
    }
    expect(store.listUsers()).toHaveLength(1);
    expect(store.listInvites()[0].usedBy).toBeDefined();
    const winner = winners[0];
    if (winner.ok) expect(store.listInvites()[0].usedBy).toBe(winner.user.id);
  });

  it('邀请码无效时不建号、不核销，库保持原样', async () => {
    const store = createMemoryStore();
    await store.load();
    const [invite] = createInvites(1, T0);
    await store.upsertInvite(invite);

    const result = await registerUser(
      store,
      { username: 'cheap', password: 'good-password' },
      { mode: 'invite', inviteCode: 'ZZZZZZZZ', now: T0 },
    );
    expect(result).toEqual({ ok: false, reason: 'invite_invalid', detail: 'not_found' });
    expect(store.listUsers()).toEqual([]);
    expect(store.listInvites()[0].usedBy).toBeUndefined();
  });
});
