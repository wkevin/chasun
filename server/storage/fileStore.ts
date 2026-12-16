/**
 * 文件 I/O 适配层：读 OKR.md、写 OKR.md、自动备份 FIFO。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { withLock } from '../domain/lock.ts';

export interface BackupMeta {
  file: string;
  size: number;
  mtime: string;
}

/** 读 OKR.md 内容（无锁，可能读到并发写中途的状态） */
export async function readMD(): Promise<string> {
  return fs.readFile(config.mdPath, 'utf-8');
}

/**
 * 读独立的维度登记表（`DIMENSIONS.md`）。
 *
 * **不存在返回 `null`**（不是错误）：老部署把 `# dimensions` 写在 OKR.md 里，
 * 调用方据此退回内嵌段。别的读盘错误照常抛出 —— 那说明配置指错了地方，
 * 不该静悄悄地当成"没有维度"。
 */
export async function readDimensionsMD(): Promise<string | null> {
  try {
    return await fs.readFile(config.dimensionsPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * OKR.md 的出处：路径 + 修改时间。
 *
 * 页面要能说清"你看到的这一版是什么时候的" —— 光有树没有时间，看的人
 * 不知道自己看的是刚改过的还是几天前的。写操作返回时也带着它（文件刚写完，
 * 时间就是那一刻），前端不用为了刷新这个时间再多发一次请求。
 *
 * 读不到就 null：文件没了之类的情况不该让接口整个失败。
 */
export async function sourceInfo(): Promise<{ sourcePath: string; sourceMtime: string } | null> {
  try {
    const st = await fs.stat(config.mdPath);
    return { sourcePath: config.mdPath, sourceMtime: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

/**
 * 在锁内读 + 写 OKR.md。写前自动备份。
 *
 * `updater` 接收当前 MD 内容，返回新内容。
 */
export async function updateMD(updater: (current: string) => Promise<string> | string): Promise<string> {
  return withLock(config.mdPath, async () => {
    const current = await fs.readFile(config.mdPath, 'utf-8');
    const next = await updater(current);
    if (next === current) return current;
    await backupCurrent();
    await fs.writeFile(config.mdPath, next, 'utf-8');
    return next;
  });
}

/** 列出所有备份文件（按 mtime 倒序） */
export async function listBackups(): Promise<BackupMeta[]> {
  try {
    const files = await fs.readdir(config.backupDir);
    const metas = await Promise.all(
      files
        .filter((f) => f.endsWith('.bak.md'))
        .map(async (f) => {
          const full = path.join(config.backupDir, f);
          const stat = await fs.stat(full);
          return { file: f, size: stat.size, mtime: stat.mtime.toISOString() };
        })
    );
    return metas.sort((a, b) => b.mtime.localeCompare(a.mtime));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** 把当前 OKR.md 复制到备份目录 */
async function backupCurrent(): Promise<void> {
  await fs.mkdir(config.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(config.backupDir, `${stamp}.bak.md`);
  await fs.copyFile(config.mdPath, dest);
  await enforceRetention();
}

/** 备份数量超出限制时，FIFO 删除最旧的 */
async function enforceRetention(): Promise<void> {
  const all = await listBackups();
  if (all.length <= config.backupRetention) return;
  const toDelete = all.slice(config.backupRetention);
  await Promise.all(
    toDelete.map((b) => fs.unlink(path.join(config.backupDir, b.file)))
  );
}

/** 从指定备份还原（先备份当前文件） */
export async function restoreFromBackup(backupFile: string): Promise<void> {
  const src = path.join(config.backupDir, backupFile);
  await withLock(config.mdPath, async () => {
    await backupCurrent();
    await fs.copyFile(src, config.mdPath);
  });
}
