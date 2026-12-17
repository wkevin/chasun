/**
 * 任务表（SQLite）。
 *
 * 为什么是 SQLite：这是一份**单机、单进程写、读多写少**的数据 ——
 * 一个文件、零服务、备份就是拷文件，正好。以后要换 Postgres / MySQL，
 * 只需要换掉这一层的 SQL；路由和前端拿到的形状（`shared/tasks.ts`）不变。
 *
 * 表结构分两半：
 *   - Gitea 同步来的事实（number / title / gitea_state / labels …）
 *   - 本地补的字段（priority / difficulty / production / workflow_status / note）
 * 同步时**只覆盖自动推导的那一份**：`*_source = 'manual'` 的字段一律不动。
 *
 * **产品（production）不推导**：同步写进来永远是空，只有人在表格里勾选才会填。
 * 所以 `production_source` 只有 `manual` / `none` 两种值。
 *
 * 迁移：`meta.schema_version` 记版本号，以后加字段就在这里按版本补。
 *   - v1：建表
 *   - v2：清掉 v1 时代自动推导出来的产品（改成用户自己定）
 *   - v3：优先级 / 难度 / 状态收敛成现在的几档
 *   - v4：负责人从单个改成数组（一条 issue 可以指派给多个人）
 *   - v5：记录上次同步检测到的 Gitea 变更类型（「更新时间」的 tip 用）
 *   - v6：记录变更操作人
 *   - v7：给 `removed` 加索引（列表查询用）
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';
import type {
  Task,
  TaskDifficulty,
  GiteaChangeInfo,
  TaskGiteaChangeKind,
  TaskGiteaState,
  TaskMeta,
  TaskOkrRef,
  TaskPriority,
  TaskStatus,
  TaskSummary,
  TaskValueSource,
  TaskWorkflowStatus,
} from '../../shared/tasks.ts';
import {
  TASK_DIFFICULTIES,
  TASK_GITEA_CHANGE_KINDS,
  TASK_PRIORITIES,
  TASK_WORKFLOW_STATUSES,
} from '../../shared/tasks.ts';
import type { DerivationContext } from './derive.ts';
import { diffGiteaChange, type GiteaChangeSnapshot } from './changes.ts';
import {
  deriveTaskFields,
  priorityFromLabels,
  difficultyFromLabels,
  workflowStatusFromLabels,
} from './derive.ts';

/* ------------------------- node:sqlite 的最小类型 ------------------------- */

/**
 * `node:sqlite` 是 Node 内置模块（Node ≥ 22.5），但当前 @types/node 还没带
 * 它的声明。这里用 createRequire 取，并给它一份**只用到的那几个方法**的类型 ——
 * 不写 `declare module`，以后升级 @types/node 不会撞「重复声明」。
 */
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

/**
 * 打开 SQLite（Node 内置的 `node:sqlite`）。
 *
 * **惰性打开**：只在第一次真的访问任务表时才 require。Node < 22.5 没有这个
 * 内置模块 —— 要是在模块顶层 require，那种机器上连画布都起不来；放在这里，
 * 老 Node 上只是任务表用不了，并且把原因说清楚。
 */
function openDatabase(dbPath: string): SqliteDatabase {
  let mod: { DatabaseSync?: new (path: string) => SqliteDatabase };
  try {
    mod = require('node:sqlite') as typeof mod;
  } catch {
    throw new Error(
      `这个 Node（${process.version}）没有内置 SQLite（node:sqlite 需要 Node ≥ 22.5）。` +
        `任务表用不了；画布的其余功能照常。升级 Node 即可。`
    );
  }
  if (!mod.DatabaseSync) {
    throw new Error('node:sqlite 里没有 DatabaseSync —— Node 版本太新或被裁剪过');
  }
  return new mod.DatabaseSync(dbPath);
}

/* ------------------------- 错误 ------------------------- */

export class TaskNotFoundError extends Error {
  constructor(number: number) {
    super(`任务 #${number} 不在本地任务表里`);
    this.name = 'TaskNotFoundError';
  }
}

export class TaskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskValidationError';
  }
}

/* ------------------------- 行 → Task ------------------------- */

interface TaskRow {
  number: number;
  title: string;
  gitea_state: string;
  workflow_status: string;
  status_source: string;
  priority: string | null;
  priority_source: string | null;
  difficulty: string | null;
  difficulty_source: string | null;
  production: string;
  production_source: string;
  /** 通用维度关联（JSON 对象：维度 key → 路径数组） */
  dimension_refs: string;
  dimensions_source: string;
  /** JSON 数组（Gitea 允许一条 issue 指派给多个人）；v3 时代的老列 `assignee` 只有一个 */
  assignees: string;
  /** JSON 数组，与 `assignees` 同序：每个人的 Gitea 登录名（账号 id） */
  assignee_logins: string;
  author: string | null;
  /** 创建者的 Gitea 登录名（账号 id） */
  author_login: string | null;
  labels: string;
  milestone: string | null;
  comments: number;
  html_url: string;
  body: string;
  note: string | null;
  extra: string;
  okr_refs: string;
  gitea_created_at: string | null;
  gitea_updated_at: string | null;
  gitea_closed_at: string | null;
  gitea_change_kinds: string;
  gitea_change_actor: string;
  synced_at: string;
  removed: number;
  created_at: string;
  updated_at: string;
}

/** 列表查询用的行：没有 `body` 那一列（`SUMMARY_COLUMNS` 里也不查它） */
type TaskSummaryRow = Omit<TaskRow, 'body'>;

function jsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** JSON 对象：维度 key → 字符串数组；坏数据当空对象 */
function jsonStringArrayMap(value: string | null | undefined): Record<string, string[]> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [key, arr] of Object.entries(parsed)) {
      if (Array.isArray(arr)) out[key] = arr.map(String);
    }
    return out;
  } catch {
    return {};
  }
}

function jsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function jsonRefs(value: string | null | undefined): TaskOkrRef[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as TaskOkrRef[]) : [];
  } catch {
    return [];
  }
}

/** 变更类型是有限集合：库里读到不认识的（旧版本 / 手改）直接丢掉 */
function jsonChangeKinds(value: string | null | undefined): TaskGiteaChangeKind[] {
  return jsonArray(value).filter((kind): kind is TaskGiteaChangeKind =>
    (TASK_GITEA_CHANGE_KINDS as readonly string[]).includes(kind)
  );
}

function issueSnapshot(issue: GiteaIssue): GiteaChangeSnapshot {
  return {
    title: issue.title,
    body: issue.body ?? '',
    labels: issue.labels,
    state: issue.state,
    assignees: issue.assignees,
    milestone: issue.milestone ?? null,
    comments: issue.comments ?? 0,
  };
}

function rowSnapshot(row: TaskRow): GiteaChangeSnapshot {
  return {
    title: row.title,
    body: row.body,
    labels: jsonArray(row.labels),
    state: row.gitea_state,
    assignees: jsonArray(row.assignees),
    milestone: row.milestone,
    comments: row.comments,
  };
}

/**
 * 只有 Gitea 的 `updated_at` 真的变了才重新 diff；没变就沿用上次记录。
 * 操作人优先用 timeline 给的 `override`，拿不到就留空。
 */
function changeInfoFor(
  prev: TaskRow | undefined,
  issue: GiteaIssue,
  override?: GiteaChangeInfo
): GiteaChangeInfo {
  if (override) return override;
  if (!prev) return { kinds: ['created'], actor: issue.author ?? '' };
  const prevUpdated = prev.gitea_updated_at ?? null;
  const nextUpdated = issue.updatedAt || null;
  if (prevUpdated === nextUpdated) {
    return {
      kinds: jsonChangeKinds(prev.gitea_change_kinds),
      actor: prev.gitea_change_actor ?? '',
    };
  }
  return { kinds: diffGiteaChange(rowSnapshot(prev), issueSnapshot(issue)), actor: '' };
}

/**
 * 库里的「这个值怎么来的」→ 前端的 `auto` / `manual` / `none`。
 *
 *   - `manual` → manual
 *   - `gitea` / `label` / `derived` → auto（自动推出来的）
 *   - 其余（空、`none`）→ none
 */
function source(value: string | null | undefined): TaskValueSource {
  if (value === 'manual') return 'manual';
  if (value === 'gitea' || value === 'label' || value === 'derived' || value === 'auto') {
    return 'auto';
  }
  return 'none';
}

/**
 * 优先级 / 难度：选项收敛成 高/中/低 之后，库里可能还留着旧值。
 *
 * 迁移（见 `migrate()`）会把它们改掉；这里读的时候再收一道 ——
 * 万一迁移没跑到（库是别的版本建的、或者被手工改过），界面上也不会冒出
 * 一个选项里没有的值。
 */
function normalizePriority(raw: string | null): TaskPriority | null {
  if (!raw) return null;
  const value = raw === 'P0' ? 'P1' : raw;
  return (TASK_PRIORITIES as readonly string[]).includes(value)
    ? (value as TaskPriority)
    : null;
}

function normalizeDifficulty(raw: string | null): TaskDifficulty | null {
  if (!raw) return null;
  const value = raw === 'XL' ? 'L' : raw;
  return (TASK_DIFFICULTIES as readonly string[]).includes(value)
    ? (value as TaskDifficulty)
    : null;
}

/**
 * 数据库里的行 → 前端拿到的任务摘要（**不含正文**）。
 *
 * `status` 在这里合成：Gitea 关了就一定是 `closed`，否则用本地工作流状态。
 * 这样「关闭」永远以 Gitea 为准，不会在本地造出一个假关闭。
 */
function rowToSummary(row: TaskSummaryRow): TaskSummary {
  const giteaState: TaskGiteaState =
    row.removed === 1
      ? 'missing'
      : row.gitea_state === 'closed'
        ? 'closed'
        : 'open';
  const workflowStatus = (
    (TASK_WORKFLOW_STATUSES as readonly string[]).includes(row.workflow_status)
      ? row.workflow_status
      : 'running'
  ) as TaskWorkflowStatus;
  const status: TaskStatus = giteaState === 'closed' ? 'closed' : workflowStatus;
  // 通用维度；旧 `production` 列作为兼容镜像继续可读
  const dimensions = jsonStringArrayMap(row.dimension_refs);
  const productionFromDimensions = (dimensions.productions ?? []).map(
    (path) => path.split(':').pop() ?? path
  );
  const production = productionFromDimensions.length
    ? productionFromDimensions
    : jsonArray(row.production);
  return {
    number: row.number,
    title: row.title,
    giteaState,
    status,
    workflowStatus,
    statusSource: source(row.status_source),
    priority: normalizePriority(row.priority),
    prioritySource: source(row.priority_source),
    difficulty: normalizeDifficulty(row.difficulty),
    difficultySource: source(row.difficulty_source),
    dimensions,
    dimensionsSource: row.dimensions_source === 'manual' ? 'manual' : 'none',
    production,
    productionSource: production.length > 0 ? 'manual' : 'none',
    assignees: jsonArray(row.assignees),
    assigneeLogins: jsonArray(row.assignee_logins),
    author: row.author ?? undefined,
    authorLogin: row.author_login ?? undefined,
    labels: jsonArray(row.labels),
    milestone: row.milestone ?? undefined,
    comments: row.comments,
    htmlUrl: row.html_url,
    note: row.note ?? '',
    extra: jsonObject(row.extra),
    okrRefs: jsonRefs(row.okr_refs),
    giteaChangeKinds: jsonChangeKinds(row.gitea_change_kinds),
    giteaChangeActor: row.gitea_change_actor ?? '',
    giteaCreatedAt: row.gitea_created_at ?? undefined,
    giteaUpdatedAt: row.gitea_updated_at ?? undefined,
    giteaClosedAt: row.gitea_closed_at ?? undefined,
    syncedAt: row.synced_at,
    updatedAt: row.updated_at,
  };
}

/** 完整的一条（**含正文**）—— 只有单条接口和 patch 用它 */
function rowToTask(row: TaskRow): Task {
  return { ...rowToSummary(row), body: row.body };
}

/* ------------------------- TaskStore ------------------------- */

/**
 * 列表查询要的列 —— **故意不含 `body`**。
 *
 * 正文平均几百字符、上千条就是几百 KB：列表带着它，每次打开页面都要传一遍、
 * 解析一遍。展开详情时再单独取（`GET /api/tasks/:number`）。
 *
 * 明确列出来而不是 `SELECT *`：多一列就多读一列，`body` 是这里最肥的一列。
 */
const SUMMARY_COLUMNS = `
  number, title, gitea_state, workflow_status, status_source,
  priority, priority_source, difficulty, difficulty_source,
  production, production_source, dimension_refs, dimensions_source,
  assignees, assignee_logins, author, author_login, labels, milestone,
  comments, html_url, note, extra, okr_refs,
  gitea_created_at, gitea_updated_at, gitea_closed_at,
  gitea_change_kinds, gitea_change_actor, synced_at, removed,
  created_at, updated_at
`;

const SCHEMA_VERSION = '9';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  number              INTEGER PRIMARY KEY,
  title               TEXT    NOT NULL DEFAULT '',
  gitea_state         TEXT    NOT NULL DEFAULT 'open',
  workflow_status     TEXT    NOT NULL DEFAULT 'running',
  status_source       TEXT    NOT NULL DEFAULT 'gitea',
  priority            TEXT,
  priority_source     TEXT,
  difficulty          TEXT,
  difficulty_source   TEXT,
  production          TEXT    NOT NULL DEFAULT '[]',
  production_source   TEXT    NOT NULL DEFAULT 'none',
  dimension_refs      TEXT    NOT NULL DEFAULT '{}',
  dimensions_source   TEXT    NOT NULL DEFAULT 'none',
  assignees           TEXT    NOT NULL DEFAULT '[]',
  assignee_logins     TEXT    NOT NULL DEFAULT '[]',
  author              TEXT,
  author_login        TEXT,
  labels              TEXT    NOT NULL DEFAULT '[]',
  milestone           TEXT,
  comments            INTEGER NOT NULL DEFAULT 0,
  html_url            TEXT    NOT NULL DEFAULT '',
  body                TEXT    NOT NULL DEFAULT '',
  note                TEXT,
  extra               TEXT    NOT NULL DEFAULT '{}',
  okr_refs            TEXT    NOT NULL DEFAULT '[]',
  gitea_created_at    TEXT,
  gitea_updated_at    TEXT,
  gitea_closed_at     TEXT,
  gitea_change_kinds  TEXT    NOT NULL DEFAULT '[]',
  gitea_change_actor  TEXT    NOT NULL DEFAULT '',
  synced_at           TEXT    NOT NULL,
  removed             INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(gitea_state);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(gitea_updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_removed ON tasks(removed);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export class TaskStore {
  private db: SqliteDatabase;

  constructor(readonly dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    // WAL：读不挡写、写不挡读；busy_timeout 给并发的第二个进程一点耐心
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const current = this.getMetaValue('schema_version');
    if (current === SCHEMA_VERSION) return;
    if (!current) {
      // 新库：SCHEMA 已经建好，直接记版本
      this.setMetaValue('schema_version', SCHEMA_VERSION);
      return;
    }
    const from = Number(current);
    if (from < 2) {
      // v1 会从 OKR.md / label 自动推产品；现在改成用户自己在表里定。
      // 把当年推出来的值清掉，免得「看起来像人设的」数据留在库里。
      this.db
        .prepare(
          `UPDATE tasks SET production = '[]', production_source = 'none'
           WHERE production_source IN ('derived', 'label', 'gitea', 'auto')`
        )
        .run();
    }
    if (from < 3) {
      // 选项收敛成 高/中/低 + 三个开放状态：旧值并到最接近的一档
      // P0 → P1（高）、XL → L（高）、待开始 → 开发中。
      this.db.prepare(`UPDATE tasks SET priority = 'P1' WHERE priority = 'P0'`).run();
      this.db.prepare(`UPDATE tasks SET difficulty = 'L' WHERE difficulty = 'XL'`).run();
      this.db
        .prepare(`UPDATE tasks SET workflow_status = 'running' WHERE workflow_status = 'pending'`)
        .run();
    }
    if (from < 4) {
      // v3 只存了第一个负责人（`assignee`）。Gitea 允许一条 issue 指派给多个人，
      // v4 改存 JSON 数组 `assignees`：加列、把老值搬过去，老列留着不再读写。
      const columns = this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((col) => String(col.name));
      if (!columns.includes('assignees')) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN assignees TEXT NOT NULL DEFAULT '[]'`);
      }
      // 新库没有老列（建表时直接就是数组），没得搬
      if (columns.includes('assignee')) {
        const legacy = this.db
          .prepare(
            `SELECT number, assignee FROM tasks
             WHERE assignee IS NOT NULL AND assignee <> '' AND assignees = '[]'`
          )
          .all();
        const backfill = this.db.prepare('UPDATE tasks SET assignees = ? WHERE number = ?');
        for (const row of legacy) {
          backfill.run(JSON.stringify([String(row.assignee)]), Number(row.number));
        }
      }
    }
    if (from < 5) {
      // v5 记录同步 diff 出来的变更类型；老库没有历史可比，先留空，
      // 下一次 Gitea 的 updated_at 变化时再开始记。
      const columns = this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((col) => String(col.name));
      if (!columns.includes('gitea_change_kinds')) {
        this.db.exec(
          `ALTER TABLE tasks ADD COLUMN gitea_change_kinds TEXT NOT NULL DEFAULT '[]'`
        );
      }
    }
    if (from < 6) {
      const columns = this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((col) => String(col.name));
      if (!columns.includes('gitea_change_actor')) {
        this.db.exec(
          `ALTER TABLE tasks ADD COLUMN gitea_change_actor TEXT NOT NULL DEFAULT ''`
        );
      }
    }
    if (from < 7) {
      // v7 给 `removed` 加索引：列表查询是「WHERE removed = 0」。
      // （SCHEMA 里那句 CREATE INDEX 每次打开库都会跑，这里是把它记进版本号 ——
      //   万一以后 SCHEMA 里那句被删了，迁移还在。）
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_removed ON tasks(removed);');
    }
    if (from < 8) {
      // v8 把「产品」泛化成通用维度：加 `dimension_refs`（维度 key → 路径数组）。
      // 旧 `production` 列（只存 `P` / `P1.3` 短代码）搬进 `{"productions": [...]}`；
      // 保留旧列做兼容镜像，便于回滚。
      const columns = this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((col) => String(col.name));
      if (!columns.includes('dimension_refs')) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN dimension_refs TEXT NOT NULL DEFAULT '{}'`);
      }
      if (!columns.includes('dimensions_source')) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN dimensions_source TEXT NOT NULL DEFAULT 'none'`);
      }
      const rows = this.db
        .prepare(`SELECT number, production, production_source, dimension_refs FROM tasks`)
        .all();
      const backfill = this.db.prepare(
        'UPDATE tasks SET dimension_refs = ?, dimensions_source = ? WHERE number = ?'
      );
      for (const row of rows) {
        const existing = jsonStringArrayMap(String(row.dimension_refs ?? '{}'));
        if (Object.keys(existing).length > 0) continue; // 幂等：已经有维度的行不覆盖
        const codes = jsonArray(String(row.production ?? '[]'));
        if (codes.length === 0) continue;
        const source = String(row.production_source ?? 'none') === 'manual' ? 'manual' : 'none';
        backfill.run(JSON.stringify({ productions: codes }), source, Number(row.number));
      }
    }
    if (from < 9) {
      // v9 记下创建人 / 负责人的 Gitea 登录名（账号 id）：卡面显示的是全名，
      // 悬停提示和搜索要能按账号找到人。老库没有这份数据，等下次同步补上。
      const columns = this.db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((col) => String(col.name));
      if (!columns.includes('assignee_logins')) {
        this.db.exec(
          `ALTER TABLE tasks ADD COLUMN assignee_logins TEXT NOT NULL DEFAULT '[]'`
        );
      }
      if (!columns.includes('author_login')) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN author_login TEXT`);
      }
    }
    this.setMetaValue('schema_version', SCHEMA_VERSION);
  }

  close(): void {
    this.db.close();
  }

  /* ---- meta ---- */

  getMetaValue(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? String(row.value) : null;
  }

  setMetaValue(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  getMeta(): TaskMeta {
    const lastSyncedAt = this.getMetaValue('last_synced_at');
    const lastSyncError = this.getMetaValue('last_sync_error') ?? '';
    const count = Number(this.getMetaValue('last_sync_count') ?? '0');
    return {
      lastSyncedAt: lastSyncedAt || null,
      lastSyncError,
      lastSyncCount: Number.isFinite(count) ? count : 0,
      ttlSeconds: 0, // 路由层填（这里只关心库里的元信息）
      forceCooldownSeconds: 0, // 同上：冷却秒数由同步服务填
      syncing: false, // 同上：同步服务知道有没有正在跑
      dbPath: this.dbPath,
    };
  }

  /* ---- 读 ---- */

  /**
   * 全部任务（默认不含 Gitea 上已经消失的）—— **不含正文**。
   *
   * 列表带着正文就等于把每条 issue 的正文都传一遍、解析一遍：
   * 正文平均几百字符，上千条就是几百 KB。展开详情时再单独取一条
   * （`GET /api/tasks/:number`）。
   */
  list(includeMissing = false): TaskSummary[] {
    const sql = includeMissing
      ? `SELECT ${SUMMARY_COLUMNS} FROM tasks ORDER BY number ASC`
      : `SELECT ${SUMMARY_COLUMNS} FROM tasks WHERE removed = 0 ORDER BY number ASC`;
    return this.db
      .prepare(sql)
      .all()
      .map((row) => rowToSummary(row as unknown as TaskSummaryRow));
  }

  get(number: number): Task | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE number = ? AND removed = 0')
      .get(number);
    return row ? rowToTask(row as unknown as TaskRow) : null;
  }

  /** 回填用：只写变更类型和操作人，不碰其它字段 */
  setGiteaChangeInfo(number: number, info: GiteaChangeInfo): void {
    this.db
      .prepare('UPDATE tasks SET gitea_change_kinds = ?, gitea_change_actor = ? WHERE number = ?')
      .run(JSON.stringify(info.kinds), info.actor, number);
  }

  /* ---- 同步：Gitea → DB ---- */

  /**
   * 把一次 Gitea 拉取结果写进库。
   *
   * 关键规则：**人工改过的字段不被覆盖**。
   *   - status_source = 'manual' → 保留 workflow_status
   *   - priority_source = 'manual' → 保留 priority
   *   - difficulty_source = 'manual' → 保留 difficulty
   *   - production_source = 'manual' → 保留 production
   *     （产品没有自动推导，没勾过就一直是空）
   * 其余字段（标题 / 开关 / 标签 / 正文 / okr_refs…）每次都更新。
   *
   * 本次没返回的 issue 标 `removed = 1`：不删行 —— 本地填的优先级 / 备注
   * 不能因为一次拉取失败或 issue 被转走就丢掉。
   */
  applySync(issues: readonly GiteaIssue[], ctx: DerivationContext): void {
    const now = new Date().toISOString();
    // 上一版的长相先一次性读进来：原来每条 issue 一次 SELECT（上千条就是上千次查询）。
    // 每条 upsert 只动自己那一行，所以一次读全量跟逐条读拿到的是同一份数据。
    const prev = this.previousRows();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const issue of issues) {
        const derived = deriveTaskFields(issue, ctx);
        this.upsertIssue(issue, derived, now, prev.get(issue.number));
      }
      this.markMissing(issues.map((i) => i.number));
      this.setMetaValue('last_synced_at', now);
      this.setMetaValue('last_sync_count', String(issues.length));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 同步前把现有的行读进内存（键 = 任务编号） */
  private previousRows(): Map<number, TaskRow> {
    const rows = this.db.prepare('SELECT * FROM tasks').all() as unknown as TaskRow[];
    const map = new Map<number, TaskRow>();
    for (const row of rows) map.set(row.number, row);
    return map;
  }

  private upsertIssue(
    issue: GiteaIssue,
    derived: ReturnType<typeof deriveTaskFields>,
    now: string,
    prev: TaskRow | undefined
  ): void {
    // 维度不推导：同步只保证「新行是空的」，人工勾过的那份由 ON CONFLICT 保留。
    // `production` 是 `dimensions.productions` 的旧镜像，新行同样置空。
    const production = '[]';
    const productionSource = 'none';
    const dimensionRefs = '{}';
    const dimensionsSource = 'none';
    const labels = JSON.stringify(issue.labels);
    const okrRefs = JSON.stringify(derived.okrRefs);
    const change = changeInfoFor(prev, issue);

    this.db
      .prepare(
        `INSERT INTO tasks (
           number, title, gitea_state, workflow_status, status_source,
           priority, priority_source, difficulty, difficulty_source,
           production, production_source, dimension_refs, dimensions_source,
           assignees, assignee_logins, author, author_login, labels, milestone,
           comments, html_url, body, okr_refs,
           gitea_created_at, gitea_updated_at, gitea_closed_at,
           gitea_change_kinds, gitea_change_actor, synced_at, removed, created_at, updated_at
         ) VALUES (?,?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?,?,?, ?,?,?,?, ?,?,?, ?,?,?,0,?,?)
         ON CONFLICT(number) DO UPDATE SET
           title = excluded.title,
           gitea_state = excluded.gitea_state,
           workflow_status = CASE WHEN tasks.status_source = 'manual'
                                  THEN tasks.workflow_status ELSE excluded.workflow_status END,
           status_source = CASE WHEN tasks.status_source = 'manual'
                                THEN 'manual' ELSE excluded.status_source END,
           priority = CASE WHEN tasks.priority_source = 'manual'
                           THEN tasks.priority ELSE excluded.priority END,
           priority_source = CASE WHEN tasks.priority_source = 'manual'
                                  THEN 'manual' ELSE excluded.priority_source END,
           difficulty = CASE WHEN tasks.difficulty_source = 'manual'
                             THEN tasks.difficulty ELSE excluded.difficulty END,
           difficulty_source = CASE WHEN tasks.difficulty_source = 'manual'
                                    THEN 'manual' ELSE excluded.difficulty_source END,
           production = CASE WHEN tasks.production_source = 'manual'
                             THEN tasks.production ELSE excluded.production END,
           production_source = CASE WHEN tasks.production_source = 'manual'
                                    THEN 'manual' ELSE excluded.production_source END,
           dimension_refs = CASE WHEN tasks.dimensions_source = 'manual'
                                 THEN tasks.dimension_refs ELSE excluded.dimension_refs END,
           dimensions_source = CASE WHEN tasks.dimensions_source = 'manual'
                                    THEN 'manual' ELSE excluded.dimensions_source END,
           assignees = excluded.assignees,
           assignee_logins = excluded.assignee_logins,
           author = excluded.author,
           author_login = excluded.author_login,
           labels = excluded.labels,
           milestone = excluded.milestone,
           comments = excluded.comments,
           html_url = excluded.html_url,
           body = excluded.body,
           okr_refs = excluded.okr_refs,
           gitea_created_at = excluded.gitea_created_at,
           gitea_updated_at = excluded.gitea_updated_at,
           gitea_closed_at = excluded.gitea_closed_at,
           gitea_change_kinds = excluded.gitea_change_kinds,
           gitea_change_actor = excluded.gitea_change_actor,
           synced_at = excluded.synced_at,
           removed = 0`
      )
      .run(
        issue.number,
        issue.title,
        issue.state,
        derived.workflowStatus,
        'gitea',
        derived.priority,
        derived.priority ? 'label' : null,
        derived.difficulty,
        derived.difficulty ? 'label' : null,
        production,
        productionSource,
        dimensionRefs,
        dimensionsSource,
        JSON.stringify(issue.assignees),
        JSON.stringify(issue.assigneeLogins ?? []),
        issue.author ?? null,
        issue.authorLogin ?? null,
        labels,
        issue.milestone ?? null,
        issue.comments ?? 0,
        issue.htmlUrl,
        issue.body ?? '',
        okrRefs,
        issue.createdAt || null,
        issue.updatedAt || null,
        issue.closedAt ?? null,
        JSON.stringify(change.kinds),
        change.actor,
        now,
        now,
        now
      );
  }

  private markMissing(present: readonly number[]): void {
    if (present.length === 0) {
      this.db.prepare('UPDATE tasks SET removed = 1').run();
      return;
    }
    const placeholders = present.map(() => '?').join(',');
    this.db
      .prepare(`UPDATE tasks SET removed = 1 WHERE number NOT IN (${placeholders})`)
      .run(...present);
  }

  /* ---- 本地修改 ---- */

  /**
   * 改一条任务的本地字段。
   *
   * `ctx` 用于校验手工填的产品代码是否在 OKR.md 的 `# Production` 段里登记过。
   * 校验放在这里而不是路由层：同一个值从 API、脚本、测试进来都走同一套规则。
   */
  patch(
    number: number,
    patch: import('../../shared/tasks.ts').PatchTaskBody,
    ctx: DerivationContext
  ): Task {
    const row = this.db.prepare('SELECT * FROM tasks WHERE number = ?').get(number);
    if (!row) throw new TaskNotFoundError(number);
    const current = row as unknown as TaskRow;
    const labels = jsonArray(current.labels);
    const now = new Date().toISOString();

    let workflowStatus = current.workflow_status as TaskWorkflowStatus;
    let statusSource = current.status_source;
    let priority = current.priority as TaskPriority | null;
    let prioritySource = current.priority_source;
    let difficulty = current.difficulty as TaskDifficulty | null;
    let difficultySource = current.difficulty_source;
    let production = jsonArray(current.production);
    let productionSource = current.production_source;
    let dimensions = jsonStringArrayMap(current.dimension_refs);
    let dimensionsSource = current.dimensions_source;
    let note = current.note ?? '';
    let extra = jsonObject(current.extra);

    if (patch.status !== undefined) {
      if (patch.status === 'auto') {
        workflowStatus = workflowStatusFromLabels(labels);
        statusSource = 'gitea';
      } else {
        workflowStatus = patch.status;
        statusSource = 'manual';
      }
    }

    if (patch.priority !== undefined) {
      if (patch.priority === 'auto') {
        priority = priorityFromLabels(labels);
        prioritySource = priority ? 'label' : null;
      } else if (patch.priority === null) {
        priority = null;
        prioritySource = null;
      } else {
        priority = patch.priority;
        prioritySource = 'manual';
      }
    }

    if (patch.difficulty !== undefined) {
      if (patch.difficulty === 'auto') {
        difficulty = difficultyFromLabels(labels);
        difficultySource = difficulty ? 'label' : null;
      } else if (patch.difficulty === null) {
        difficulty = null;
        difficultySource = null;
      } else {
        difficulty = patch.difficulty;
        difficultySource = 'manual';
      }
    }

    // 通用维度：整表替换语义 —— 传了的维度按新值覆盖（`[]` = 清空该维度），
    // 没传的维度保持不变。旧的 `production` 入口等价于 `dimensions.productions`。
    const dimPatch: Record<string, string[]> | null =
      patch.dimensions !== undefined
        ? patch.dimensions
        : patch.production !== undefined
          ? { productions: patch.production }
          : null;

    if (dimPatch) {
      const next: Record<string, string[]> = { ...dimensions };
      const unknown: string[] = [];
      for (const [dimKey, paths] of Object.entries(dimPatch)) {
        const known = ctx.knownDimensions.get(dimKey);
        if (!known) {
          if (paths.length > 0) unknown.push(`${dimKey}:（维度未登记）`);
          continue;
        }
        const cleaned = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
        // 已经在任务上的旧值允许保留：条目从 OKR.md 下线 / 改名后，
        // 人只是改别的维度时不该因为一条历史值整单被拒。
        const existing = new Set(dimensions[dimKey] ?? []);
        const bad = cleaned.filter((p) => !known.has(p) && !existing.has(p));
        if (bad.length > 0) {
          unknown.push(...bad.map((p) => `${dimKey}:${p}`));
          continue;
        }
        if (cleaned.length > 0) next[dimKey] = cleaned;
        else delete next[dimKey]; // 传空数组 = 清空该维度
      }
      if (unknown.length > 0) {
        throw new TaskValidationError(
          `维度条目没在维度登记表（DIMENSIONS.md / OKR.md 的 # dimensions 段）里登记：${unknown.join('、')}`
        );
      }
      dimensions = next;
      dimensionsSource = Object.keys(next).length > 0 ? 'manual' : 'none';
      // 兼容镜像：`production` 存叶子代码，旧前端照旧能读
      production = (next.productions ?? []).map((path) => path.split(':').pop() ?? path);
      productionSource = production.length > 0 ? 'manual' : 'none';
    }

    if (patch.note !== undefined) {
      if (patch.note.length > 4000) {
        throw new TaskValidationError('备注最多 4000 字');
      }
      note = patch.note;
    }

    if (patch.extra !== undefined) {
      for (const [key, value] of Object.entries(patch.extra)) {
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) {
          throw new TaskValidationError(`扩展字段名不合法：${key}`);
        }
        if (value === null) delete extra[key];
        else extra[key] = value;
      }
    }

    this.db
      .prepare(
        `UPDATE tasks SET
           workflow_status = ?, status_source = ?,
           priority = ?, priority_source = ?,
           difficulty = ?, difficulty_source = ?,
           production = ?, production_source = ?,
           dimension_refs = ?, dimensions_source = ?,
           note = ?, extra = ?, updated_at = ?
         WHERE number = ?`
      )
      .run(
        workflowStatus,
        statusSource,
        priority,
        prioritySource,
        difficulty,
        difficultySource,
        JSON.stringify(production),
        productionSource,
        JSON.stringify(dimensions),
        dimensionsSource,
        note,
        JSON.stringify(extra),
        now,
        number
      );

    const next = this.get(number);
    if (!next) throw new TaskNotFoundError(number);
    return next;
  }
}
