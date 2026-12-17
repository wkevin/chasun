/**
 * 任务表（SQLite）的行为。
 *
 * 用 `mkdtempSync` 的临时目录，不碰真实数据目录里的 `tasks.db`。
 *
 * 最要紧的一条：**人工改过的字段不被同步覆盖** —— 本地填的优先级 /
 * 难度 / 状态 / 产品是这张表存在的理由，一次同步把它们冲掉等于把功能删了。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { TaskStore, TaskNotFoundError, TaskValidationError } from '../tasks/db.ts';
import type { DerivationContext } from '../tasks/derive.ts';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';

let dir: string;
let store: TaskStore;

const issue = (number: number, over: Partial<GiteaIssue> = {}): GiteaIssue => ({
  number,
  title: `issue ${number}`,
  state: 'open',
  htmlUrl: `http://gitea/issues/${number}`,
  labels: [],
  assignees: [],
  comments: 0,
  body: '',
  createdAt: '2026-10-26T14:48:29+08:00',
  updatedAt: '2026-10-26T14:48:29+08:00',
  ...over,
});

/** 一棵小树推出来的索引（#5 被 O1 的 KR1 引用） */
const ctx: DerivationContext = {
  byIssue: new Map([
    [5, { refs: [{ kind: 'kr', label: 'O1 · KR1', displayId: 'O1', krIndex: 1 }] }],
  ]),
  knownDimensions: new Map([
    ['productions', new Set(['P', 'P1.3', 'L', 'L1.0', 'P:P1.3'])],
    ['teams', new Set(['platform', 'platform:web', 'web'])],
  ]),
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'okr-task-store-'));
  store = new TaskStore(join(dir, 'tasks.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('同步', () => {
  it('Gitea 的字段落库，自动推导的字段跟着来', () => {
    store.applySync(
      [issue(1, { labels: ['优先级/P1', '难度/M', '挂起'] }), issue(2, { state: 'closed' })],
      ctx
    );
    const [a, b] = store.list();
    expect(a).toMatchObject({
      number: 1,
      giteaState: 'open',
      status: 'paused',
      statusSource: 'auto',
      priority: 'P1',
      prioritySource: 'auto',
      difficulty: 'M',
    });
    // 关闭以 Gitea 为准：status 是 closed，本地工作流状态还留着
    expect(b).toMatchObject({ number: 2, giteaState: 'closed', status: 'closed', workflowStatus: 'running' });
  });

  it('人工改过的字段，同步盖不掉', () => {
    store.applySync([issue(1, { labels: ['P1'] })], ctx);
    store.patch(1, { priority: 'P3', difficulty: 'L', status: 'blocked', production: ['L'] }, ctx);

    // 再同步一次：标题、标签这类事实更新；人工字段原样
    store.applySync([issue(1, { title: '改过标题了', labels: ['P1'] })], ctx);
    const t = store.list()[0];
    expect(t.title).toBe('改过标题了');
    expect(t).toMatchObject({
      priority: 'P3',
      prioritySource: 'manual',
      difficulty: 'L',
      difficultySource: 'manual',
      workflowStatus: 'blocked',
      statusSource: 'manual',
      production: ['L'],
      productionSource: 'manual',
    });
  });

  it('产品不自动推导：同步后仍是空的，哪怕 OKR.md 引用了它', () => {
    store.applySync([issue(5, { labels: ['P1'] })], ctx);
    expect(store.get(5)).toMatchObject({ production: [], productionSource: 'none' });
  });

  it('`auto` 撤掉优先级 / 状态的人工值；产品是人工的，不跟着动', () => {
    store.applySync([issue(5, { labels: ['P2', '阻塞'] })], ctx);
    store.patch(5, { priority: 'P1', status: 'paused', production: ['P'] }, ctx);
    expect(store.get(5)).toMatchObject({ priority: 'P1', production: ['P'], productionSource: 'manual' });

    const back = store.patch(5, { priority: 'auto', status: 'auto' }, ctx);
    expect(back).toMatchObject({
      priority: 'P2',
      prioritySource: 'auto',
      workflowStatus: 'blocked',
      statusSource: 'auto',
      production: ['P'],
      productionSource: 'manual',
    });
  });

  it('本次没返回的 issue 标记为 missing，不删行（本地字段留着）', () => {
    store.applySync([issue(1), issue(2)], ctx);
    store.patch(2, { note: '别丢' }, ctx);

    store.applySync([issue(1)], ctx);
    expect(store.list().map((t) => t.number)).toEqual([1]);
    expect(store.get(2)).toBeNull();
    const all = store.list(true);
    expect(all.find((t) => t.number === 2)).toMatchObject({ giteaState: 'missing', note: '别丢' });
  });

  it('Gitea 同步来的字段都会被更新', () => {
    store.applySync([issue(1, { title: '旧标题', labels: ['a'] })], ctx);
    store.applySync([issue(1, { title: '新标题', labels: ['b'], assignees: ['张三', '赵六'] })], ctx);
    expect(store.get(1)).toMatchObject({
      title: '新标题',
      labels: ['b'],
      assignees: ['张三', '赵六'],
    });
  });

  it('登录名（账号 id）也落库：悬停提示和搜索要用', () => {
    store.applySync(
      [
        issue(1, {
          author: '赵六',
          authorLogin: 'zhaoliu',
          assignees: ['张三'],
          assigneeLogins: ['zhangsan'],
        }),
      ],
      ctx
    );
    expect(store.get(1)).toMatchObject({
      author: '赵六',
      authorLogin: 'zhaoliu',
      assignees: ['张三'],
      assigneeLogins: ['zhangsan'],
    });
    // 列表摘要（不带正文）也带着，否则悬停 / 搜索在列表页拿不到
    expect(store.list()[0]).toMatchObject({
      authorLogin: 'zhaoliu',
      assigneeLogins: ['zhangsan'],
    });
  });

  it('记下来这次同步在 Gitea 上改了什么（updated_at 的 tip 用）', () => {
    const at = '2026-10-26T14:48:29+08:00';
    store.applySync([issue(1, { title: '旧标题', updatedAt: at })], ctx);
    expect(store.get(1)).toMatchObject({ giteaChangeKinds: ['created'] });

    // Gitea 时间没变：沿用上一次记下的类型
    store.applySync([issue(1, { title: '旧标题', updatedAt: at })], ctx);
    expect(store.get(1)).toMatchObject({ giteaChangeKinds: ['created'] });

    store.applySync(
      [
        issue(1, {
          title: '新标题',
          labels: ['bug'],
          assignees: ['张三'],
          comments: 2,
          updatedAt: '2026-10-27T09:00:00+08:00',
        }),
      ],
      ctx
    );
    expect(store.get(1)).toMatchObject({
      giteaChangeKinds: ['title', 'labels', 'assignees', 'comments_added'],
    });

    // 正文单独变一次：其余字段跟上一步一致，只动 body
    const base = {
      title: '新标题',
      labels: ['bug'],
      assignees: ['张三'],
      comments: 2,
    };
    store.applySync(
      [issue(1, { ...base, body: '旧正文', updatedAt: '2026-10-27T12:00:00+08:00' })],
      ctx
    );
    store.applySync(
      [issue(1, { ...base, body: '新正文', updatedAt: '2026-10-28T09:00:00+08:00' })],
      ctx
    );
    expect(store.get(1)).toMatchObject({ giteaChangeKinds: ['body'] });
  });

  it('meta 记着最后一次成功同步', () => {
    expect(store.getMeta().lastSyncedAt).toBeNull();
    store.applySync([issue(1), issue(2)], ctx);
    const meta = store.getMeta();
    expect(meta.lastSyncedAt).toBeTruthy();
    expect(meta.lastSyncCount).toBe(2);
  });
});

describe('本地修改', () => {
  beforeEach(() => {
    store.applySync([issue(5, { labels: ['P1'] })], ctx);
  });

  it('priority / difficulty 可以明确清空（null）', () => {
    const t = store.patch(5, { priority: null, difficulty: null }, ctx);
    expect(t.priority).toBeNull();
    expect(t.prioritySource).toBe('none');
  });

  it('备注、扩展字段落库；扩展字段传 null 是删掉', () => {
    store.patch(5, { note: '先做接口', extra: { sprint: 'S1', owner: '甲' } }, ctx);
    const t = store.patch(5, { extra: { owner: null, blockedBy: 12 } }, ctx);
    expect(t.note).toBe('先做接口');
    expect(t.extra).toEqual({ sprint: 'S1', blockedBy: 12 });
  });

  it('产品可以手工勾选；传空数组是清空，回到「未关联」', () => {
    const set = store.patch(5, { production: ['P1.3', 'L', 'P1.3'] }, ctx);
    expect(set).toMatchObject({ production: ['P1.3', 'L'], productionSource: 'manual' });
    const cleared = store.patch(5, { production: [] }, ctx);
    expect(cleared).toMatchObject({ production: [], productionSource: 'none' });
  });

  it('没登记的产品代码被拒绝（免得手滑写错）', () => {
    expect(() => store.patch(5, { production: ['Q'] }, ctx)).toThrow(TaskValidationError);
  });

  it('不存在的任务 → TaskNotFoundError', () => {
    expect(() => store.patch(999, { note: 'x' }, ctx)).toThrow(TaskNotFoundError);
  });
});

describe('迁移', () => {
  it('v1 自动推导出来的产品，升到 v2 时清掉（改由用户自己定）', () => {
    store.applySync([issue(5)], ctx);
    store.close();

    // 模拟 v1 的库：schema_version=1，且有一条当年推导出来的产品
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...p: unknown[]): unknown };
        close(): void;
      };
    };
    const db = new DatabaseSync(join(dir, 'tasks.db'));
    db.exec(
      `UPDATE tasks SET production = '["P"]', production_source = 'derived' WHERE number = 5;
       UPDATE meta SET value = '1' WHERE key = 'schema_version';`
    );
    db.close();

    store = new TaskStore(join(dir, 'tasks.db'));
    expect(store.get(5)).toMatchObject({ production: [], productionSource: 'none' });
    expect(store.getMetaValue('schema_version')).toBe('9');
  });

  it('v2 的 P0 / XL / 待开始，升到 v3 时并到最接近的一档', () => {
    store.applySync([issue(5)], ctx);
    store.close();

    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...p: unknown[]): unknown };
        close(): void;
      };
    };
    const db = new DatabaseSync(join(dir, 'tasks.db'));
    db.exec(
      `UPDATE tasks SET priority = 'P0', difficulty = 'XL', workflow_status = 'pending'
         WHERE number = 5;
       UPDATE meta SET value = '2' WHERE key = 'schema_version';`
    );
    db.close();

    store = new TaskStore(join(dir, 'tasks.db'));
    expect(store.get(5)).toMatchObject({
      priority: 'P1',
      difficulty: 'L',
      workflowStatus: 'running',
    });
    expect(store.getMetaValue('schema_version')).toBe('9');
  });

  it('v3 的单个负责人，升到 v4 时搬进数组；之后再同步拿到的是全部负责人', () => {
    store.applySync([issue(5, { assignees: [] })], ctx);
    store.close();

    // 模拟 v3 的库：多一列单数的 `assignee`，里面只有第一个负责人
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...p: unknown[]): unknown };
        close(): void;
      };
    };
    const db = new DatabaseSync(join(dir, 'tasks.db'));
    db.exec(
      `ALTER TABLE tasks ADD COLUMN assignee TEXT;
       UPDATE tasks SET assignee = '王五' WHERE number = 5;
       UPDATE meta SET value = '3' WHERE key = 'schema_version';`
    );
    db.close();

    store = new TaskStore(join(dir, 'tasks.db'));
    expect(store.get(5)?.assignees).toEqual(['王五']);
    expect(store.getMetaValue('schema_version')).toBe('9');

    store.applySync([issue(5, { assignees: ['王五', '赵六'] })], ctx);
    expect(store.get(5)?.assignees).toEqual(['王五', '赵六']);
  });
});

describe('维度（通用，不只产品）', () => {
  it('手工勾维度落库；Gitea 同步不覆盖人工值', () => {
    store.applySync([issue(5)], ctx);
    const patched = store.patch(5, { dimensions: { teams: ['platform:web'] } }, ctx);
    expect(patched.dimensions).toEqual({ teams: ['platform:web'] });
    expect(patched.dimensionsSource).toBe('manual');

    store.applySync([issue(5)], ctx);
    expect(store.get(5)?.dimensions).toEqual({ teams: ['platform:web'] });
  });

  it('未登记的维度 / 条目拒绝写入', () => {
    store.applySync([issue(5)], ctx);
    expect(() => store.patch(5, { dimensions: { nope: ['x'] } }, ctx)).toThrow(/没在维度登记表/);
    expect(() => store.patch(5, { dimensions: { productions: ['P9.9'] } }, ctx)).toThrow(/P9\.9/);
  });

  it('旧 production 入口等价于 dimensions.productions（叶子代码镜像）', () => {
    store.applySync([issue(5)], ctx);
    const patched = store.patch(5, { production: ['P1.3'] }, ctx);
    expect(patched.dimensions).toEqual({ productions: ['P1.3'] });
    expect(patched.production).toEqual(['P1.3']);
    expect(patched.productionSource).toBe('manual');
  });

  it('新 dimensions 入口会同步镜像旧 production', () => {
    store.applySync([issue(5)], ctx);
    const patched = store.patch(5, { dimensions: { productions: ['P:P1.3'] } }, ctx);
    expect(patched.dimensions).toEqual({ productions: ['P:P1.3'] });
    expect(patched.production).toEqual(['P1.3']);
  });

  it('空数组清空该维度；显式传每个维度空数组 = 全部清空', () => {
    store.applySync([issue(5)], ctx);
    store.patch(5, { dimensions: { productions: ['P'], teams: ['platform'] } }, ctx);
    store.patch(5, { dimensions: { productions: [] } }, ctx);
    expect(store.get(5)?.dimensions).toEqual({ teams: ['platform'] });
    store.patch(5, { dimensions: { teams: [] } }, ctx);
    expect(store.get(5)?.dimensions).toEqual({});
    expect(store.get(5)?.dimensionsSource).toBe('none');
  });

  it('任务上已有的旧值（条目已下线 / 改名）允许原样保留', () => {
    store.applySync([issue(5)], ctx);
    store.patch(5, { dimensions: { productions: ['P:P1.3'] } }, ctx);
    // 新上下文里 P1.3 已不在 # dimensions 段里
    const shrunk: DerivationContext = {
      byIssue: ctx.byIssue,
      knownDimensions: new Map([
        ['productions', new Set(['P', 'L'])],
        ['teams', new Set(['platform'])],
      ]),
    };
    const kept = store.patch(5, { dimensions: { productions: ['P:P1.3'], teams: ['platform'] } }, shrunk);
    expect(kept.dimensions).toEqual({ productions: ['P:P1.3'], teams: ['platform'] });
    // 但新加一个没登记的值仍然拒绝
    expect(() =>
      store.patch(5, { dimensions: { productions: ['P:P9.9'] } }, shrunk)
    ).toThrow(/P:P9\.9/);
  });

  it('v7 库里的 production 自动搬进 dimensions.productions（幂等）', () => {
    store.applySync([issue(5)], ctx);
    store.patch(5, { production: ['P1.3'] }, ctx);
    store.close();

    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        close(): void;
      };
    };
    // 模拟 v7：没有 dimension_refs 列
    const db = new DatabaseSync(join(dir, 'tasks.db'));
    db.exec(
      `ALTER TABLE tasks ADD COLUMN legacy_marker TEXT;
       UPDATE meta SET value = '7' WHERE key = 'schema_version';`
    );
    db.close();
    // 新列在 v8 迁移里补；先把默认列删掉模拟"旧库没有这一列"
    const db2 = new DatabaseSync(join(dir, 'tasks.db'));
    db2.exec(`CREATE TABLE IF NOT EXISTS _noop (x INTEGER)`);
    db2.close();

    // 重新打开即触发 v7 → v8 迁移
    store = new TaskStore(join(dir, 'tasks.db'));
    expect(store.get(5)?.dimensions).toEqual({ productions: ['P1.3'] });
    expect(store.getMetaValue('schema_version')).toBe('9');
    // 幂等：再开一次不重复搬
    store.close();
    store = new TaskStore(join(dir, 'tasks.db'));
    expect(store.get(5)?.dimensions).toEqual({ productions: ['P1.3'] });
  });
});

describe('列表不带正文', () => {
  it('list() 的每一条都没有 body；get() 才有', () => {
    store.applySync([issue(1, { body: '正文在这儿' }), issue(2, { body: '另一条' })], ctx);

    const list = store.list();
    expect(list).toHaveLength(2);
    for (const t of list) {
      expect(t).not.toHaveProperty('body');
    }
    // 单条还是完整的：正文要拿得到
    expect(store.get(1)?.body).toBe('正文在这儿');
  });
});
