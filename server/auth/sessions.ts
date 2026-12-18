/**
 * 会话存储：登录者的 Gitea access token 放在**服务端**，cookie 里只有会话 id。
 *
 * 为什么要存 token：评论要**以登录者本人的身份**写到 Gitea issue 上，而 chasun
 * 手里只有两样东西 —— 服务端那个管理员 token（用它写，评论的作者会变成
 * 管理员）和登录者自己的 access token（用它写才是他本人）。后者只在 OAuth
 * 回调那一刻出现过，要留到评论时用就得存起来；refresh token 也一起存，
 * access token 过期后才能自动续（见 auth/index.ts）。
 *
 * 为什么存在服务端而不是塞进 cookie：access token 是能直接操作 Gitea 的凭据，
 * 放进 cookie 就得跟着每个请求在网络上跑（线上还是明文 HTTP），谁截到谁就能
 * 拿去用。存在服务端，cookie 里就只有一个 id —— 截到了也只能在 chasun 里冒充
 * 这个会话，退出登录（删掉这条记录）之后立刻作废。
 *
 * 落地在 SQLite（`node:sqlite`，跟任务表同一个内置模块），默认 `sessions.db`
 * 放在数据根。这个模块起不来（Node < 22.5）就退回内存：功能都在，只是进程一
 * 重启所有人要重新登录。
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export interface SessionRecord {
  id: string;
  login: string;
  name: string;
  /** Gitea access token —— 只存在服务端，不进 cookie、不进日志 */
  token: string;
  /**
   * 续期用的 refresh token（同样是凭据，只在服务端）。
   * 空串 = 没有（升级前建的老会话，或 Gitea 没给）。
   */
  refreshToken: string;
  /** access token 的过期时刻（毫秒）；0 = 不知道 / 不会过期 */
  tokenExpiresAt: number;
  /** 毫秒时间戳 */
  createdAt: number;
  expiresAt: number;
}

/** 建会话 / 换令牌时用的那一组 Gitea 凭据 */
export interface SessionTokens {
  accessToken: string;
  refreshToken?: string;
  /** 毫秒；不传 = 不知道 / 不会过期 */
  tokenExpiresAt?: number;
}

export interface SessionStore {
  /** 新建一条会话，返回记录（含随机生成的 id） */
  create(
    user: { login: string; name: string },
    token: string | SessionTokens,
    ttlSeconds: number,
    now: number
  ): SessionRecord;
  /** 取一条还在有效期内的会话；没有 / 过期 = null */
  get(id: string, now: number): SessionRecord | null;
  /**
   * 滑动续期：把过期时间改到 `expiresAt`（毫秒）。
   * 会话不存在 / 已过期 = null（不给已死的会话借尸还魂）。
   */
  touch(id: string, expiresAt: number, now: number): SessionRecord | null;
  /**
   * 续期成功后换掉 Gitea 令牌（会话本身不变）。
   * 会话不存在 / 已过期 = null。
   */
  updateTokens(id: string, tokens: SessionTokens, now: number): SessionRecord | null;
  /** 删一条（退出登录）。没有也不报错 */
  delete(id: string): void;
  close(): void;
}

/** `create` / `updateTokens` 收的可能是裸 token 字符串，也可能是完整一组 */
function normalizeTokens(token: string | SessionTokens): SessionTokens {
  return typeof token === 'string' ? { accessToken: token } : token;
}

/* ------------------------- node:sqlite 的最小类型 -------------------------
 * 跟 server/tasks/db.ts 同一套写法：不 `declare module`，只声明用到的那几个方法。 */
interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);

function openDatabase(dbPath: string): SqliteDatabase {
  let mod: { DatabaseSync?: new (path: string) => SqliteDatabase };
  try {
    mod = require('node:sqlite') as typeof mod;
  } catch {
    throw new Error(`这个 Node（${process.version}）没有内置 SQLite（node:sqlite 需要 Node ≥ 22.5）`);
  }
  if (!mod.DatabaseSync) throw new Error('node:sqlite 里没有 DatabaseSync');
  return new mod.DatabaseSync(dbPath);
}

/* ------------------------- 内存版 ------------------------- */

export function createMemorySessionStore(): SessionStore {
  const rows = new Map<string, SessionRecord>();
  return {
    create(user, token, ttlSeconds, now) {
      const tokens = normalizeTokens(token);
      const rec: SessionRecord = {
        id: randomBytes(32).toString('base64url'),
        login: user.login,
        name: user.name,
        token: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? '',
        tokenExpiresAt: tokens.tokenExpiresAt ?? 0,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
      };
      rows.set(rec.id, rec);
      return rec;
    },
    get(id, now) {
      const rec = rows.get(id);
      if (!rec) return null;
      if (rec.expiresAt <= now) {
        rows.delete(id);
        return null;
      }
      return rec;
    },
    touch(id, expiresAt, now) {
      const rec = rows.get(id);
      if (!rec || rec.expiresAt <= now) {
        if (rec) rows.delete(id);
        return null;
      }
      rec.expiresAt = expiresAt;
      rows.set(id, rec);
      return rec;
    },
    updateTokens(id, token, now) {
      const rec = rows.get(id);
      if (!rec || rec.expiresAt <= now) {
        if (rec) rows.delete(id);
        return null;
      }
      const tokens = normalizeTokens(token);
      rec.token = tokens.accessToken;
      rec.refreshToken = tokens.refreshToken ?? rec.refreshToken;
      rec.tokenExpiresAt = tokens.tokenExpiresAt ?? rec.tokenExpiresAt;
      rows.set(id, rec);
      return rec;
    },
    delete(id) {
      rows.delete(id);
    },
    close() {
      rows.clear();
    },
  };
}

/* ------------------------- SQLite 版 ------------------------- */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id               TEXT PRIMARY KEY,
    login            TEXT NOT NULL,
    name             TEXT NOT NULL,
    token            TEXT NOT NULL,
    refresh_token    TEXT NOT NULL DEFAULT '',
    token_expires_at INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
`;

/**
 * 给升级前建的库补列。
 *
 * `CREATE TABLE IF NOT EXISTS` 对已经存在的表什么都不做 —— 老部署升级上来时
 * 表里没有 refresh_token / token_expires_at，不补就会在 SELECT / INSERT 上报
 * 「no such column」，所有人登录直接 500。
 */
function migrate(db: SqliteDatabase): void {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((row) => String(row.name))
  );
  if (!columns.has('refresh_token')) {
    db.exec("ALTER TABLE sessions ADD COLUMN refresh_token TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.has('token_expires_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN token_expires_at INTEGER NOT NULL DEFAULT 0');
  }
}

function createSqliteSessionStore(dbPath: string): SessionStore {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openDatabase(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  migrate(db);

  const insert = db.prepare(
    'INSERT INTO sessions (id, login, name, token, refresh_token, token_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const select = db.prepare('SELECT * FROM sessions WHERE id = ? AND expires_at > ?');
  const touch = db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at > ?');
  const updateTokenRow = db.prepare(
    'UPDATE sessions SET token = ?, refresh_token = COALESCE(?, refresh_token), token_expires_at = COALESCE(?, token_expires_at) WHERE id = ? AND expires_at > ?'
  );
  const remove = db.prepare('DELETE FROM sessions WHERE id = ?');
  const prune = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  const toRecord = (row: Record<string, unknown>): SessionRecord => ({
    id: String(row.id),
    login: String(row.login),
    name: String(row.name),
    token: String(row.token),
    refreshToken: String(row.refresh_token ?? ''),
    tokenExpiresAt: Number(row.token_expires_at ?? 0),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  });

  return {
    create(user, token, ttlSeconds, now) {
      const tokens = normalizeTokens(token);
      const rec: SessionRecord = {
        id: randomBytes(32).toString('base64url'),
        login: user.login,
        name: user.name,
        token: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? '',
        tokenExpiresAt: tokens.tokenExpiresAt ?? 0,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
      };
      prune.run(now);
      insert.run(
        rec.id,
        rec.login,
        rec.name,
        rec.token,
        rec.refreshToken,
        rec.tokenExpiresAt,
        rec.createdAt,
        rec.expiresAt
      );
      return rec;
    },
    get(id, now) {
      const row = select.get(id, now);
      return row ? toRecord(row) : null;
    },
    touch(id, expiresAt, now) {
      touch.run(expiresAt, id, now);
      const row = select.get(id, now);
      return row ? toRecord(row) : null;
    },
    updateTokens(id, token, now) {
      const tokens = normalizeTokens(token);
      updateTokenRow.run(
        tokens.accessToken,
        tokens.refreshToken ?? null,
        tokens.tokenExpiresAt ?? null,
        id,
        now
      );
      const row = select.get(id, now);
      return row ? toRecord(row) : null;
    },
    delete(id) {
      remove.run(id);
    },
    close() {
      db.close();
    },
  };
}

/**
 * 打开会话库；起不来就退回内存版并说清楚代价。
 * `memory: true` 直接给内存版（测试用）。
 *
 * **惰性**：第一次真的建 / 查会话时才开库 —— 没人登录过就不该在数据目录里
 * 凭空多出一个 `sessions.db`（任务表也是这么做的）。
 */
export function openSessionStore(dbPath: string, opts: { memory?: boolean } = {}): SessionStore {
  let inner: SessionStore | null = null;
  const open = (): SessionStore => {
    if (opts.memory) return createMemorySessionStore();
    try {
      return createSqliteSessionStore(dbPath);
    } catch (err) {
      console.warn(
        `[auth] 会话库（${dbPath}）用不了，改成存在内存里 —— 重启后所有人要重新登录：${(err as Error).message}`
      );
      return createMemorySessionStore();
    }
  };
  const use = (): SessionStore => (inner ??= open());
  return {
    create: (user, token, ttlSeconds, now) => use().create(user, token, ttlSeconds, now),
    get: (id, now) => use().get(id, now),
    touch: (id, expiresAt, now) => use().touch(id, expiresAt, now),
    updateTokens: (id, tokens, now) => use().updateTokens(id, tokens, now),
    delete: (id) => use().delete(id),
    close: () => inner?.close(),
  };
}
