import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DAY_MS, T0, fakeInvite, fakeSession, fakeUser } from './helpers';
import { AUTH_FILE_NAME } from '../src/constants';
import type { User } from '../src/model';
import { createFileStore, isRegularFile } from '../src/store';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'park-auth-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeUser(index: number): User {
  const username = `user${index}`;
  return fakeUser({ id: `id-${username}`, username, displayName: username });
}

describe('文件存储', () => {
  it('文件不存在时视为空库', async () => {
    const store = createFileStore(dir);
    await store.load();
    expect(store.listUsers()).toEqual([]);
    expect(store.listSessionsOf('id-x')).toEqual([]);
    expect(store.listInvites()).toEqual([]);
  });

  it('并发 20 次 upsertUser 不丢记录，重开可读回', async () => {
    const store = createFileStore(dir);
    await store.load();
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.upsertUser(makeUser(i))));

    expect(store.listUsers()).toHaveLength(20);
    expect(store.getUserByName('USER7')?.id).toBe('id-user7');

    const reopened = createFileStore(dir);
    await reopened.load();
    expect(reopened.listUsers()).toHaveLength(20);
    expect(reopened.getUser('id-user19')?.username).toBe('user19');
  });

  it('auth.json 权限为 0600，且不留临时文件', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertUser(makeUser(0));

    const file = join(dir, AUTH_FILE_NAME);
    const info = await stat(file);
    expect(info.mode & 0o777).toBe(0o600);
    expect(await isRegularFile(file)).toBe(true);

    const entries = await readdir(dir);
    expect(entries).toEqual([AUTH_FILE_NAME]);
  });

  it('写入内容带 version 与三张表', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertUser(makeUser(0));
    await store.upsertSession(fakeSession({ id: 's1', userId: 'id-user0' }));
    await store.upsertInvite(fakeInvite({ code: 'ABCD2345' }));

    const raw = JSON.parse(await readFile(join(dir, AUTH_FILE_NAME), 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.users).toHaveLength(1);
    expect(raw.sessions).toHaveLength(1);
    expect(raw.invites).toHaveLength(1);
  });

  it('会话与邀请码持久化后可读回', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertSession(fakeSession({ id: 's1', userId: 'id-alice' }));
    await store.upsertInvite(fakeInvite({ code: 'ABCD2345', usedBy: 'id-alice', usedAt: T0 }));

    const reopened = createFileStore(dir);
    await reopened.load();
    expect(reopened.getSession('s1')?.userId).toBe('id-alice');
    expect(reopened.listInvites()[0].usedBy).toBe('id-alice');
  });

  it('sweep 清理过期会话并返回条数', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertSession(fakeSession({ id: 'old', expiresAt: T0 + DAY_MS }));
    await store.upsertSession(fakeSession({ id: 'live', expiresAt: T0 + 10 * DAY_MS }));

    await expect(store.sweep(T0 + 2 * DAY_MS)).resolves.toBe(1);
    expect(store.getSession('old')).toBeUndefined();
    expect(store.getSession('live')).toBeDefined();
    await expect(store.sweep(T0 + 2 * DAY_MS)).resolves.toBe(0);
  });

  it('deleteSessionsOf 保留 exceptId', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertSession(fakeSession({ id: 'keep', userId: 'id-alice' }));
    await store.upsertSession(fakeSession({ id: 'drop', userId: 'id-alice' }));
    await store.upsertSession(fakeSession({ id: 'other', userId: 'id-bob' }));

    await store.deleteSessionsOf('id-alice', 'keep');
    expect(store.listSessionsOf('id-alice').map((s) => s.id)).toEqual(['keep']);
    expect(store.getSession('other')).toBeDefined();

    await store.deleteSessionsOf('id-alice');
    expect(store.listSessionsOf('id-alice')).toEqual([]);
  });

  it('用户名改名后索引同步', async () => {
    const store = createFileStore(dir);
    await store.load();
    const user = makeUser(0);
    await store.upsertUser(user);
    await store.upsertUser({ ...user, username: 'renamed' });
    expect(store.getUserByName('user0')).toBeUndefined();
    expect(store.getUserByName('renamed')?.id).toBe(user.id);
  });

  it('未 load 直接读会抛错，失败的写不会卡死队列', async () => {
    const store = createFileStore(dir);
    expect(() => store.listUsers()).toThrow(/load/);
    await expect(store.upsertUser(makeUser(0))).rejects.toThrow(/load/);

    await store.load();
    await store.upsertUser(makeUser(1));
    expect(store.listUsers()).toHaveLength(1);
  });
});

describe('文件格式错误', () => {
  it('未知 version 报错', async () => {
    await writeFile(
      join(dir, AUTH_FILE_NAME),
      JSON.stringify({ version: 2, users: [], sessions: [], invites: [] }),
      'utf8',
    );
    const store = createFileStore(dir);
    await expect(store.load()).rejects.toThrow(/版本不支持/);
  });

  it('坏 JSON 报错', async () => {
    await writeFile(join(dir, AUTH_FILE_NAME), '{ not json', 'utf8');
    const store = createFileStore(dir);
    await expect(store.load()).rejects.toThrow(/合法 JSON/);
  });

  it('用户名重复的库视为损坏，拒绝加载', async () => {
    const user = fakeUser({ id: 'id-a', username: 'dup' });
    await writeFile(
      join(dir, AUTH_FILE_NAME),
      JSON.stringify({
        version: 1,
        users: [user, { ...user, id: 'id-b' }],
        sessions: [],
        invites: [],
      }),
      'utf8',
    );
    const store = createFileStore(dir);
    await expect(store.load()).rejects.toThrow(/用户名重复/);
  });

  it('结构不合法的记录报错', async () => {
    await writeFile(
      join(dir, AUTH_FILE_NAME),
      JSON.stringify({ version: 1, users: [{ id: 'x' }], sessions: [], invites: [] }),
      'utf8',
    );
    const store = createFileStore(dir);
    await expect(store.load()).rejects.toThrow(/users/);
  });
});
describe('存储的一致性边界', () => {
  it('upsert 之后修改调用方对象不会污染已落库的记录', async () => {
    const store = createFileStore(dir);
    await store.load();
    const user = makeUser(0);
    await store.upsertUser(user);
    user.displayName = '被就地改名';
    user.username = 'mutated';

    expect(store.getUser('id-user0')?.displayName).toBe('user0');
    expect(store.getUserByName('mutated')).toBeUndefined();
    expect(store.getUserByName('user0')?.id).toBe('id-user0');
  });

  it('用户名在同一库里重复时拒绝写入（大小写不敏感）', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertUser(makeUser(0));
    await expect(store.upsertUser(fakeUser({ id: 'other-id', username: 'USER0' }))).rejects.toThrow(
      /用户名|username/i,
    );
    expect(store.listUsers()).toHaveLength(1);
  });

  it('已存在的目录不会被强制改成 0700', async () => {
    const shared = join(dir, 'shared');
    await mkdir(shared, { recursive: true, mode: 0o755 });
    await chmod(shared, 0o755);

    const store = createFileStore(shared);
    await store.load();
    await store.upsertUser(makeUser(0));

    expect((await stat(shared)).mode & 0o777).toBe(0o755);
    expect((await stat(join(shared, AUTH_FILE_NAME))).mode & 0o777).toBe(0o600);
  });

  it('withLock 回调抛错后队列不被毒化', async () => {
    const store = createFileStore(dir);
    await store.load();
    await expect(
      store.withLock(() => {
        throw new Error('故意失败');
      }),
    ).rejects.toThrow('故意失败');

    await store.upsertUser(makeUser(0));
    expect(store.listUsers()).toHaveLength(1);
    expect(await store.withLock(() => 'ok')).toBe('ok');
  });

  it('事务内的写一次性落盘，事务外的写排在它后面', async () => {
    const store = createFileStore(dir);
    await store.load();
    const order: string[] = [];

    await Promise.all([
      store.withLock(async (tx) => {
        order.push('lock:start');
        tx.upsertUser(makeUser(0));
        tx.upsertUser(makeUser(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('lock:end');
      }),
      store.upsertUser(makeUser(2)),
    ]);

    expect(order).toEqual(['lock:start', 'lock:end']);
    expect(store.listUsers()).toHaveLength(3);

    const raw = JSON.parse(await readFile(join(dir, AUTH_FILE_NAME), 'utf8'));
    expect(raw.users).toHaveLength(3);
  });

  it('事务抛错时内存回滚、磁盘不动', async () => {
    const store = createFileStore(dir);
    await store.load();
    await store.upsertUser(makeUser(0));

    await expect(
      store.withLock((tx) => {
        tx.upsertUser(makeUser(1));
        tx.upsertSession(fakeSession({ id: 'ghost', userId: 'id-user1' }));
        throw new Error('事务中止');
      }),
    ).rejects.toThrow('事务中止');

    expect(store.listUsers().map((u) => u.username)).toEqual(['user0']);
    expect(store.getUser('id-user1')).toBeUndefined();
    expect(store.getSession('ghost')).toBeUndefined();
    const raw = JSON.parse(await readFile(join(dir, AUTH_FILE_NAME), 'utf8'));
    expect(raw.users).toHaveLength(1);
    expect(raw.sessions).toHaveLength(0);
  });
});
