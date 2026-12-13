/**
 * 数据目录布局：数据库文件归在 `data/` 下，旧的根目录位置自动搬一次。
 *
 * 这条很实在：升级后服务起来，任务表要是「找不到」了，用户第一反应是数据丢了。
 * 所以旧文件自动挪进 `data/`，挪完打印一行说明。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let dirs: string[] = [];
const makeDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'okr-datadir-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete process.env.OKR_DATA_DIR;
  delete process.env.OKR_TASK_DB;
  vi.resetModules();
});

/**
 * 造一个「旧布局」的数据根：数据库直接躺在根目录。
 *
 * 库必须是**真的 SQLite 库** —— 搬家前要拿写锁确认没人在用，
 * 假文件会被当成「打不开 = 有人在用」而跳过搬家。
 */
function legacyRoot(): string {
  const dir = makeDir();
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => { exec: (sql: string) => void; close: () => void };
  };
  const db = new DatabaseSync(join(dir, 'tasks.db'));
  db.exec('CREATE TABLE t (x INTEGER);');
  db.close();
  const sessions = new DatabaseSync(join(dir, 'sessions.db'));
  sessions.exec('CREATE TABLE s (x INTEGER);');
  sessions.close();
  writeFileSync(join(dir, '.session-secret'), 'x');
  return dir;
}

describe('数据目录布局', () => {
  it('数据库默认在 data/ 下', async () => {
    const dir = makeDir();
    process.env.OKR_DATA_DIR = dir;
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.taskDbPath).toBe(join(dir, 'data', 'tasks.db'));
    expect(config.sessionDbPath).toBe(join(dir, 'data', 'sessions.db'));
  });

  it('旧布局的文件自动挪进 data/（连 WAL 旁车一起）', async () => {
    const dir = legacyRoot();
    process.env.OKR_DATA_DIR = dir;
    vi.resetModules();
    await import('../config.ts');

    expect(existsSync(join(dir, 'tasks.db'))).toBe(false);
    expect(existsSync(join(dir, 'data', 'tasks.db'))).toBe(true);
    expect(existsSync(join(dir, 'data', 'sessions.db'))).toBe(true);
    expect(existsSync(join(dir, 'data', '.session-secret'))).toBe(true);
  });

  it('新位置已经有文件了就不动旧的（不覆盖）', async () => {
    const dir = legacyRoot();
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'tasks.db'), 'new');
    process.env.OKR_DATA_DIR = dir;
    vi.resetModules();
    await import('../config.ts');

    // 旧文件留在原地，新的那个没被动过
    expect(existsSync(join(dir, 'tasks.db'))).toBe(true);
    expect(existsSync(join(dir, 'data', 'tasks.db'))).toBe(true);
  });

  it('库正被别的进程占着就不搬（改了名它会把数据写到两个地方去）', async () => {
    const dir = legacyRoot();
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (path: string) => { exec: (sql: string) => void; close: () => void };
    };
    // 模拟「旧服务还开着」：另一个连接持着写锁
    const holder = new DatabaseSync(join(dir, 'tasks.db'));
    holder.exec('PRAGMA busy_timeout = 200;');
    holder.exec('BEGIN EXCLUSIVE;');

    process.env.OKR_DATA_DIR = dir;
    vi.resetModules();
    await import('../config.ts');

    expect(existsSync(join(dir, 'tasks.db'))).toBe(true); // 没被挪走
    holder.exec('ROLLBACK;');
    holder.close();
  });

  it('显式指定了库路径就不搬（用户自己说了算）', async () => {
    const dir = legacyRoot();
    const custom = join(dir, 'custom', 'tasks.db');
    process.env.OKR_DATA_DIR = dir;
    process.env.OKR_TASK_DB = custom;
    vi.resetModules();
    const { config } = await import('../config.ts');

    expect(config.taskDbPath).toBe(custom);
    expect(existsSync(join(dir, 'tasks.db'))).toBe(true); // 没被挪走
  });
});
