import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { T0, fakeSession, fakeUser } from './helpers';
import { AUTH_FILE_NAME, AUTH_STORE_VERSION, HOUR_MS } from '../src/constants';
import type { Session, User } from '../src/model';
import { createFileStore } from '../src/store';
import type { AuthStore, AuthStoreSnapshot } from '../src/store';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'park-auth-mp-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function user(name: string): User {
  return fakeUser({ id: `id-${name}`, username: name, displayName: name });
}

async function readDisk(): Promise<AuthStoreSnapshot> {
  return JSON.parse(await readFile(join(dir, AUTH_FILE_NAME), 'utf8')) as AuthStoreSnapshot;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 模拟「另一个仍按整份快照覆盖的旧进程」直接改盘。 */
async function overwriteDisk(data: AuthStoreSnapshot): Promise<void> {
  await writeFile(join(dir, AUTH_FILE_NAME), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

describe('多进程共用同一个账号库', () => {
  it('一个进程落盘不会抹掉另一个进程新建的账号（本次缺陷的回归用例）', async () => {
    // A 与 B 都在文件还不存在时加载：两边内存都是空库
    const a = createFileStore(dir);
    const b = createFileStore(dir);
    await a.load();
    await b.load();

    await a.upsertUser(user('bob'));
    expect(b.listUsers()).toEqual([]); // B 内存里确实还没有 bob

    // B 落一次会话（真实场景：服务给某个用户建会话，触发 flush）
    const session = fakeSession({ id: 'sess-b', userId: 'id-bob' });
    await b.upsertSession(session);

    const disk = await readDisk();
    expect(disk.users.map((u) => u.username)).toEqual(['bob']);
    expect(disk.sessions.map((s) => s.id)).toEqual(['sess-b']);
    // 合并结果也同步进了 B 的内存，B 不用重启就能看到 CLI 刚建的账号
    expect(b.getUserByName('bob')?.id).toBe('id-bob');
  });

  it('reloadIfChanged 指纹变化才重载，未变化时返回 false 且不重复读盘', async () => {
    const a = createFileStore(dir);
    const b = createFileStore(dir);
    await a.load();
    await b.load();
    await a.upsertUser(user('bob'));

    expect(b.getUserByName('bob')).toBeUndefined();
    await expect(b.reloadIfChanged()).resolves.toBe(true);
    expect(b.getUserByName('bob')?.id).toBe('id-bob');
    // 指纹没变：第二次不该再读盘
    await expect(b.reloadIfChanged()).resolves.toBe(false);
  });

  it('重载不把内存里更晚的会话 lastSeenAt 退回旧值', async () => {
    const a = createFileStore(dir);
    const b = createFileStore(dir);
    await a.load();
    await b.load();
    await a.upsertUser(user('bob'));

    const fresh: Session = fakeSession({
      id: 'sess-1',
      userId: 'id-bob',
      createdAt: T0,
      lastSeenAt: T0 + 2 * HOUR_MS,
      expiresAt: T0 + 2 * HOUR_MS + HOUR_MS,
    });
    await b.upsertSession(fresh);
    // reload 前从磁盘读到该会话，才能验证「保留较新的 lastSeenAt」
    await b.reloadIfChanged();

    // 旧进程（或陈旧写入）把会话回退到更早的 lastSeenAt 并整份覆盖磁盘
    const stale: Session = {
      ...fresh,
      lastSeenAt: T0 + HOUR_MS,
      expiresAt: T0 + HOUR_MS + HOUR_MS,
    };
    await overwriteDisk({
      version: AUTH_STORE_VERSION,
      users: [user('bob')],
      sessions: [stale],
      invites: [],
    });

    await expect(b.reloadIfChanged()).resolves.toBe(true);
    expect(b.getSession('sess-1')?.lastSeenAt).toBe(T0 + 2 * HOUR_MS);
  });

  it('两个实例并发各写 25 次：记录不丢，锁文件最后被删掉', async () => {
    const a = createFileStore(dir);
    const b = createFileStore(dir);
    await a.load();
    await b.load();

    const writes: Promise<void>[] = [];
    for (let i = 0; i < 25; i += 1) {
      writes.push(a.upsertUser(user(`a${i}`)));
      writes.push(b.upsertUser(user(`b${i}`)));
    }
    await Promise.all(writes);

    const disk = await readDisk();
    const usernames = disk.users.map((u) => u.username).sort();
    expect(usernames).toHaveLength(50);
    expect(new Set(usernames).size).toBe(50);
    for (let i = 0; i < 25; i += 1) {
      expect(usernames).toContain(`a${i}`);
      expect(usernames).toContain(`b${i}`);
    }
    await expect(exists(join(dir, `${AUTH_FILE_NAME}.lock`))).resolves.toBe(false);
  });

  it('陈旧锁（时间戳很旧）可以被夺取，写入正常', async () => {
    const lockPath = join(dir, `${AUTH_FILE_NAME}.lock`);
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, at: Date.now() - 10 * 60_000 }),
      'utf8',
    );

    const store: AuthStore = createFileStore(dir);
    await store.load();
    await store.upsertUser(user('bob'));

    const disk = await readDisk();
    expect(disk.users.map((u) => u.username)).toEqual(['bob']);
    await expect(exists(lockPath)).resolves.toBe(false);
  });

  it('持有者进程已消失的锁也算陈旧', async () => {
    const lockPath = join(dir, `${AUTH_FILE_NAME}.lock`);
    // 一个几乎不可能存在的 pid：进程不存在 → 判定陈旧
    await writeFile(lockPath, JSON.stringify({ pid: 4_000_000, at: Date.now() }), 'utf8');

    const store = createFileStore(dir);
    await store.load();
    await store.upsertUser(user('carol'));
    expect((await readDisk()).users.map((u) => u.username)).toEqual(['carol']);
  });
});
