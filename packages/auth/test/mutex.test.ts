import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';

import { createTmpFileStore, fakeUser } from './helpers';
import { createMutex } from '../src/mutex';
import { createFileStore, type AuthStore } from '../src/store';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('互斥队列', () => {
  it('后到的任务必须等前一个结束，不会插进去', async () => {
    const mutex = createMutex();
    const order: string[] = [];

    const first = mutex.run(async () => {
      order.push('A:start');
      await sleep(60);
      order.push('A:end');
    });
    await sleep(10); // A 已在临界区内
    const second = mutex.run(async () => {
      order.push('B:start');
      await sleep(5);
      order.push('B:end');
    });
    await Promise.all([first, second]);

    expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
  });

  it('任意多个并发任务严格串行，且失败不毒化队列', async () => {
    const mutex = createMutex();
    let inside = 0;
    let peak = 0;

    const tasks = Array.from({ length: 12 }, (_, i) =>
      mutex.run(async () => {
        inside += 1;
        peak = Math.max(peak, inside);
        await sleep(1);
        inside -= 1;
        if (i === 5) throw new Error(`任务 ${i} 失败`);
        return i;
      }),
    );

    const settled = await Promise.allSettled(tasks);
    expect(peak).toBe(1);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await mutex.run(async () => 'still-alive')).toBe('still-alive');
  });
});

describe('store.withLock 在生产实现上的互斥性', () => {
  let store: AuthStore;
  let dir = '';

  beforeEach(async () => {
    const created = await createTmpFileStore();
    store = created.store;
    dir = created.dir;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('迟到的第二段事务排队，不会与第一段交错', async () => {
    const order: string[] = [];

    const first = store.withLock(async (tx) => {
      order.push('A:start');
      tx.upsertUser(fakeUser({ id: 'id-a', username: 'a-user' }));
      await sleep(80);
      order.push('A:end');
    });
    await sleep(20); // A 已在事务中
    const second = store.withLock(async (tx) => {
      order.push('B:start');
      tx.upsertUser(fakeUser({ id: 'id-b', username: 'b-user' }));
      await sleep(10);
      order.push('B:end');
    });
    await Promise.all([first, second]);

    expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
    expect(store.listUsers()).toHaveLength(2);
  });

  it('迟到的普通写操作同样排队（不会插进事务里）', async () => {
    const lockStart = Date.now();
    const lock = store.withLock(async () => {
      await sleep(120);
    });
    await sleep(20);

    const writeStart = Date.now();
    await store.upsertUser(fakeUser({ id: 'id-late', username: 'late-user' }));
    const waited = Date.now() - writeStart;

    await lock;
    const lockElapsed = Date.now() - lockStart;

    // 事务还剩约 100ms，写必须等它结束：耗时接近剩余时长，而不是几毫秒
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(lockElapsed).toBeGreaterThanOrEqual(100);
    expect(store.getUser('id-late')).toBeDefined();
  });

  it('事务期间的写不会让磁盘快照回滚', async () => {
    // 先写一条基线记录，确保文件存在
    await store.upsertUser(fakeUser({ id: 'id-base', username: 'base-user' }));

    const lock = store.withLock(async (tx) => {
      tx.upsertUser(fakeUser({ id: 'id-in', username: 'in-user' }));
      await sleep(80);
    });
    await sleep(15);
    await store.upsertUser(fakeUser({ id: 'id-out', username: 'out-user' }));
    await lock;

    // 用新的 store 从磁盘读回：三条都在，说明没有旧快照覆盖新快照
    const reopened = createFileStore(dir);
    await reopened.load();
    expect(
      reopened
        .listUsers()
        .map((u) => u.username)
        .sort(),
    ).toEqual(['base-user', 'in-user', 'out-user']);
  });
});
