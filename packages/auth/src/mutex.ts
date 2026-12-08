/**
 * 一条 Promise 串行队列（互斥锁）。
 *
 * 语义：`run(task)` 保证 task 在前一个 task **结束之后**才开始，同一时刻只有一段在跑；
 * 后到者排队，不会插进正在跑的那段里。task 抛错不会毒化队列，下一个照常执行。
 *
 * 实现要点：新任务挂在 `tail` 后面，`tail` 本身被吞掉成败（`.then(ok, ok)`），
 * 因此队列永远不会因为某次失败而卡死。
 */
export interface Mutex {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const current = tail.then(task, task);
      tail = current.then(
        () => undefined,
        () => undefined,
      );
      return current;
    },
  };
}
