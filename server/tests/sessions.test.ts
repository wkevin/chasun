/**
 * 会话库：升级兼容 + refresh token 的存取。
 *
 * 老部署升级上来时会话表里没有 `refresh_token` / `token_expires_at` 两列。
 * `CREATE TABLE IF NOT EXISTS` 不会补列，必须在打开时迁移 —— 否则 SELECT / INSERT
 * 直接报「no such column」，所有人登录 500。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createMemorySessionStore, openSessionStore } from '../auth/sessions.ts';

const require = createRequire(import.meta.url);

/** 升级前的表结构（没有 refresh_token / token_expires_at），塞一条会话进去。 */
function makeOldDatabase(path: string, id: string, now: number): void {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
  };
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE sessions (
      id         TEXT PRIMARY KEY,
      login      TEXT NOT NULL,
      name       TEXT NOT NULL,
      token      TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    'dev1',
    '张三',
    'at-old',
    now,
    now + 60_000
  );
  db.close();
}

describe('会话库', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('老库能直接打开：老会话照常可用，新列取默认值，之后能换令牌 / 新建', () => {
    dir = mkdtempSync(join(tmpdir(), 'okr-sessions-'));
    const dbPath = join(dir, 'sessions.db');
    const now = Date.now();
    makeOldDatabase(dbPath, 'old-session', now);

    const store = openSessionStore(dbPath);
    try {
      expect(store.get('old-session', now)).toMatchObject({
        login: 'dev1',
        token: 'at-old',
        // 升级前建的会话没有 refresh token：续不了，但读出来不能炸
        refreshToken: '',
        tokenExpiresAt: 0,
      });

      expect(
        store.updateTokens(
          'old-session',
          { accessToken: 'at-new', refreshToken: 'rt-new', tokenExpiresAt: now + 3600_000 },
          now
        )
      ).toMatchObject({
        token: 'at-new',
        refreshToken: 'rt-new',
        tokenExpiresAt: now + 3600_000,
      });

      const created = store.create(
        { login: 'dev2', name: '李四' },
        { accessToken: 'at-2', refreshToken: 'rt-2', tokenExpiresAt: now + 1000 },
        3600,
        now
      );
      expect(store.get(created.id, now)).toMatchObject({
        token: 'at-2',
        refreshToken: 'rt-2',
        tokenExpiresAt: now + 1000,
      });
    } finally {
      store.close();
    }
  });

  it('内存版：updateTokens 换令牌；过期会话不给续', () => {
    const store = createMemorySessionStore();
    const now = 1_000;
    const rec = store.create(
      { login: 'dev1', name: '张三' },
      { accessToken: 'at', refreshToken: 'rt', tokenExpiresAt: now + 1000 },
      60,
      now
    );

    expect(
      store.updateTokens(
        rec.id,
        { accessToken: 'at2', refreshToken: 'rt2', tokenExpiresAt: now + 2000 },
        now
      )
    ).toMatchObject({ token: 'at2', refreshToken: 'rt2', tokenExpiresAt: now + 2000 });

    expect(store.updateTokens(rec.id, { accessToken: 'at3' }, now + 61_000)).toBeNull();
  });
});
