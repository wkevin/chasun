/**
 * 文件锁包装（基于 proper-lockfile，跨进程 advisory lock）。
 *
 * 用法：
 *   await withLock(filePath, async () => { ... });
 *
 * 锁失败（409）通过 LockBusyError 抛出。
 */
import { lock } from 'proper-lockfile';
import { config } from '../config.ts';

export class LockBusyError extends Error {
  constructor() {
    super('File is locked by another writer');
    this.name = 'LockBusyError';
  }
}

/** 把任意路径映射到对应的锁文件路径（proper-lockfile 用 mkdir 实现） */
function lockTarget(filePath: string): string {
  return `${filePath}.lock`;
}

/**
 * 在锁内执行回调。锁失败抛 LockBusyError。
 * 回调抛出的异常会自动释放锁后重新抛出。
 */
export async function withLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const target = lockTarget(filePath);
  let release: (() => Promise<void>) | null = null;
  try {
    release = await lock(filePath, {
      lockfilePath: target,
      stale: config.lockStaleMs,
      retries: 0,
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === 'ELOCKED') {
      throw new LockBusyError();
    }
    throw err;
  }
  try {
    return await fn();
  } finally {
    if (release) {
      try {
        await release();
      } catch {
        // 忽略解锁失败
      }
    }
  }
}

