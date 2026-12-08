import { describe, expect, it } from 'vitest';

import { hashPassword, validatePassword, validateUsername, verifyPassword } from '../src/password';

describe('密码哈希', () => {
  it('同一明文可以校验通过', async () => {
    const hashed = await hashPassword('correct horse battery');
    expect(hashed.algo).toBe('scrypt');
    await expect(verifyPassword('correct horse battery', hashed)).resolves.toBe(true);
  });

  it('参数为 scrypt(N=32768, r=8, p=1, keylen=32) + 16 字节盐', async () => {
    const hashed = await hashPassword('another-password');
    expect([hashed.N, hashed.r, hashed.p, hashed.keylen]).toEqual([32768, 8, 1, 32]);
    expect(Buffer.from(hashed.salt, 'base64')).toHaveLength(16);
    expect(Buffer.from(hashed.hash, 'base64')).toHaveLength(32);
  });

  it('同一密码两次哈希的盐与结果都不同', async () => {
    const a = await hashPassword('same-password');
    const b = await hashPassword('same-password');
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });

  it('密码错误被拒', async () => {
    const hashed = await hashPassword('right-password');
    await expect(verifyPassword('wrong-password', hashed)).resolves.toBe(false);
  });

  it('哈希被篡改或参数非法时返回 false 而不是抛错', async () => {
    const hashed = await hashPassword('right-password');
    await expect(verifyPassword('right-password', { ...hashed, hash: 'AAAA' })).resolves.toBe(
      false,
    );
    await expect(
      verifyPassword('right-password', { ...hashed, algo: 'bcrypt' as never }),
    ).resolves.toBe(false);
    await expect(verifyPassword('right-password', { ...hashed, N: 1 << 24 })).resolves.toBe(false);
  });
});

describe('用户名校验', () => {
  it('长度 3 与 20 是边界', () => {
    expect(validateUsername('ab')).toEqual({ ok: false, reason: 'too_short' });
    expect(validateUsername('abc')).toEqual({ ok: true, value: 'abc' });
    expect(validateUsername('a'.repeat(20))).toEqual({ ok: true, value: 'a'.repeat(20) });
    expect(validateUsername('a'.repeat(21))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('中文、空格、非法符号被拒', () => {
    expect(validateUsername('张三丰')).toEqual({ ok: false, reason: 'invalid_chars' });
    expect(validateUsername('')).toEqual({ ok: false, reason: 'empty' });
    expect(validateUsername('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateUsername('a b')).toEqual({ ok: false, reason: 'invalid_chars' });
    expect(validateUsername('a.b')).toEqual({ ok: false, reason: 'invalid_chars' });
  });

  it('归一化为小写并去首尾空白', () => {
    expect(validateUsername('  Alice  ')).toEqual({ ok: true, value: 'alice' });
    expect(validateUsername('user_1-x')).toEqual({ ok: true, value: 'user_1-x' });
  });

  it('非字符串输入不会抛错', () => {
    expect(validateUsername(undefined)).toEqual({ ok: false, reason: 'not_string' });
    expect(validateUsername(42)).toEqual({ ok: false, reason: 'not_string' });
  });
});

describe('密码校验', () => {
  it('长度 8 与 128 是边界，7 与 129 被拒', () => {
    expect(validatePassword('1234567')).toEqual({
      ok: false,
      reason: 'too_short',
    });
    expect(validatePassword('12345678')).toEqual({ ok: true, value: '12345678' });
    expect(validatePassword('x'.repeat(128))).toEqual({ ok: true, value: 'x'.repeat(128) });
    expect(validatePassword('x'.repeat(129))).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(validatePassword('')).toEqual({ ok: false, reason: 'empty' });
  });

  it('密码等于用户名被拒（大小写不敏感）', () => {
    expect(validatePassword('Alice123', 'alice123')).toEqual({
      ok: false,
      reason: 'equals_username',
    });
    expect(validatePassword('  alice123  ', 'Alice123')).toEqual({
      ok: false,
      reason: 'equals_username',
    });
  });

  it('不强制字符类型组合', () => {
    expect(validatePassword('aaaaaaaa', 'bob')).toEqual({ ok: true, value: 'aaaaaaaa' });
  });
});
