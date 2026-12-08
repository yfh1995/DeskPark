import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { T0, fakeInvite, fakeSession, fakeUser } from './helpers';
import { AUTH_FILE_NAME, AUTH_STORE_VERSION, HOUR_MS } from '../src/constants';
import type { Invite, Session, User } from '../src/model';
import { authenticate, touchSession } from '../src/session';
import { createFileStore } from '../src/store';
import type { AuthStore, AuthStoreSnapshot } from '../src/store';
import { changePassword, recordLogin, setDisabled } from '../src/user';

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

/**
 * 「删除 / 禁用 / 核销」在跨进程合并里必须压过「更新」。
 * 这些用例模拟审查员实测到的两个反向缺陷：服务端续期把 CLI 吊销的会话写回、记录登录把禁用状态回滚。
 */
describe('删除与禁用不会被服务端写回（墓碑与字段级合并）', () => {
  it('CLI 改密吊销会话后，服务端续期不会把它复活', async () => {
    const service = createFileStore(dir); // A：常驻服务
    const cli = createFileStore(dir); // B：管理 CLI
    await service.load();
    await cli.load();

    await service.upsertUser(user('bob'));
    const session = fakeSession({
      id: 'sess-1',
      userId: 'id-bob',
      createdAt: T0,
      lastSeenAt: T0,
      expiresAt: T0 + HOUR_MS,
    });
    await service.upsertSession(session);

    await expect(cli.reloadIfChanged()).resolves.toBe(true);
    expect(cli.getSession('sess-1')).toBeDefined();

    // CLI 改密：事务内换哈希 + 吊销该用户全部会话
    const bob = cli.getUser('id-bob');
    if (bob === undefined) throw new Error('CLI 没看到 bob');
    const changed = await changePassword(cli, bob, 'brand-new-password');
    expect(changed.ok).toBe(true);
    expect(cli.getSession('sess-1')).toBeUndefined();
    expect((await readDisk()).sessions.map((s) => s.id)).not.toContain('sess-1');

    // 服务端在 60s 节流到期后对同一个会话做一次续期落盘
    const stored = service.getSession('sess-1');
    if (stored === undefined) throw new Error('服务端没看到会话');
    await service.upsertSession(touchSession(stored, Date.now() + HOUR_MS));

    expect((await readDisk()).sessions.map((s) => s.id)).not.toContain('sess-1');
    await service.reloadIfChanged();
    await expect(authenticate(service, 'sess-1', Date.now())).resolves.toBeUndefined();
  });

  it('CLI 禁用账号后，服务端记录登录不会把 disabled 改回 false', async () => {
    const service = createFileStore(dir);
    const cli = createFileStore(dir);
    await service.load();
    await cli.load();
    await service.upsertUser(user('bob'));

    await expect(cli.reloadIfChanged()).resolves.toBe(true);
    const bob = cli.getUser('id-bob');
    if (bob === undefined) throw new Error('CLI 没看到 bob');
    await setDisabled(cli, bob, true);
    expect((await readDisk()).users.find((u) => u.id === 'id-bob')?.disabled).toBe(true);

    // 服务端手上是禁用前的陈旧对象；recordLogin 不得整条写回
    const stale = service.getUser('id-bob');
    if (stale === undefined) throw new Error('服务端没看到 bob');
    const updated = await recordLogin(service, stale, Date.now());
    expect(updated).toBe(true);

    expect((await readDisk()).users.find((u) => u.id === 'id-bob')?.disabled).toBe(true);
    expect(service.getUser('id-bob')?.disabled).toBe(true);
  });

  it('已核销的邀请码不会被另一个进程改回未核销', async () => {
    const service = createFileStore(dir);
    const cli = createFileStore(dir);
    await service.load();
    await cli.load();

    const invite: Invite = fakeInvite({ code: 'ABCD2345', createdAt: T0 });
    await service.upsertInvite(invite);
    await expect(cli.reloadIfChanged()).resolves.toBe(true);

    const consumed: Invite = { ...invite, usedBy: 'id-bob', usedAt: T0 + HOUR_MS };
    await cli.upsertInvite(consumed);

    // 服务端用内存里那份「未核销」记录写回
    const local = service.listInvites().find((item) => item.code === 'ABCD2345');
    if (local === undefined) throw new Error('服务端没看到邀请码');
    await service.upsertInvite(local);

    const onDisk = (await readDisk()).invites.find((item) => item.code === 'ABCD2345');
    expect(onDisk?.usedBy).toBe('id-bob');
    expect(service.listInvites().find((item) => item.code === 'ABCD2345')?.usedBy).toBe('id-bob');
  });

  it('墓碑跨进程：删除的用户在第三个进程里读不回来，陈旧进程重载后也不会复活', async () => {
    const cli = createFileStore(dir);
    await cli.load();
    await cli.upsertUser(user('bob'));

    // 另一个进程先加载（内存里有 bob），随后 CLI 删除
    const stale = createFileStore(dir);
    await stale.load();
    expect(stale.getUser('id-bob')).toBeDefined();

    await cli.deleteUser('id-bob');
    const disk = await readDisk();
    expect(disk.users).toEqual([]);
    expect(disk.tombstones?.users?.['id-bob']).toBeGreaterThan(0);

    // 全新的第三个进程：读盘后该用户不存在
    const fresh = createFileStore(dir);
    await fresh.load();
    expect(fresh.listUsers()).toEqual([]);

    // 陈旧进程重载：墓碑把它压掉，不允许复活
    await expect(stale.reloadIfChanged()).resolves.toBe(true);
    expect(stale.getUser('id-bob')).toBeUndefined();
  });
});
