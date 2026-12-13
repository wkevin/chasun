/**
 * 任务表接口（`/api/tasks`）—— supertest 驱动真实 app + 真实 SQLite（临时目录）。
 *
 * Gitea 那头用注入的 `fetchIssues` 顶替：这里是**接口**的行为，不该依赖
 * 别人的服务器；`server/tasks/gitea.ts` 的翻页逻辑由浏览器冒烟和真实运行兜着。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';
import type { TaskStore } from '../tasks/db.ts';
import type { TaskSyncService } from '../tasks/sync.ts';

const OKR_MD = `# dimensions

## productions
> 名称: 产品

### P

#### P1.3

- 交付任务
  - 7.13 交付 3 套 #5

### L

- 产品目标
  - 链接

## teams
> 名称: 团队

### platform

- 职责
  - 驱动 / SDK

# O1 第一件事

1. 传感器采集 —— @甲 [P] #1 #2
`;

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

let tmpDir: string;
// 在 appPromise 里赋值（顶层的 await 之后才有）；TS 看不出这个顺序，标成确定赋值
let store!: TaskStore;
let sync!: TaskSyncService;
let app: Awaited<ReturnType<typeof import('../app.ts')['createApp']>>;
let fetchCount = 0;
let fetchIssues: () => Promise<{ issues: GiteaIssue[]; errors: string[] }>;

const list = () => request(app).get('/api/tasks');

const appPromise = (async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-task-api-'));
  // config 在模块求值时就固化了路径 —— 必须在 import 之前设好
  process.env.OKR_PATH = join(tmpDir, 'OKR.md');
  process.env.BACKUP_DIR = join(tmpDir, 'backups');
  writeFileSync(process.env.OKR_PATH, OKR_MD);

  const { TaskStore } = await import('../tasks/db.ts');
  const { TaskSyncService } = await import('../tasks/sync.ts');
  const { createApp } = await import('../app.ts');
  store = new TaskStore(join(tmpDir, 'tasks.db'));
  // TTL 60 秒：默认的"刚同步过就不再问 Gitea"。手动冷却设 0 —— 大多数用例
  // 不关心冷却，它们要的是「refresh 就同步」；冷却自己另有三条用例盯着。
  sync = new TaskSyncService(store, 60, () => fetchIssues(), undefined, 0);
  return createApp({ taskStore: store, taskSync: sync });
})();

/**
 * 只读模式的 app 实例。
 *
 * `config.readOnly` 在模块求值时就固化了，所以要 resetModules 后重新 import；
 * 任务表的 store / sync 注入进去（只读闸门在路由之前拦，跟用哪个 store 无关）。
 */
const roApp = await (async () => {
  await appPromise;
  process.env.OKR_READONLY = '1';
  vi.resetModules();
  const { TaskSyncService } = await import('../tasks/sync.ts');
  const { createApp } = await import('../app.ts');
  const instance = createApp({
    taskStore: store,
    taskSync: new TaskSyncService(store, 60, () => fetchIssues(), undefined, 0),
  });
  process.env.OKR_READONLY = '';
  return instance;
})();

beforeAll(async () => {
  app = await appPromise;
});

afterAll(() => {
  store?.close();
  if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  fetchCount = 0;
  fetchIssues = async () => {
    fetchCount++;
    return { issues: [issue(1, { labels: ['优先级/P1'] }), issue(2, { state: 'closed' }), issue(5)], errors: [] };
  };
});

describe('GET /api/tasks', () => {
  it('首次访问会同步一次 Gitea，标签推导的字段跟着来', async () => {
    const res = await list().expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.tasks).toHaveLength(3);
    expect(res.body.data.meta.lastSyncedAt).toBeTruthy();
    expect(res.body.data.meta.ttlSeconds).toBe(60);
    expect(res.body.data.meta.dbPath).toContain('tasks.db');

    const t1 = res.body.data.tasks.find((t: { number: number }) => t.number === 1);
    expect(t1).toMatchObject({ priority: 'P1', production: [], status: 'running' });
    const t2 = res.body.data.tasks.find((t: { number: number }) => t.number === 2);
    expect(t2.status).toBe('closed');
    // #5 被产品段条目引用：只记「关联 OKR」，产品本身不替它推
    const t5 = res.body.data.tasks.find((t: { number: number }) => t.number === 5);
    expect(t5.production).toEqual([]);
    expect(t5.okrRefs[0]).toMatchObject({
      kind: 'dimension',
      dimension: 'productions',
      code: 'P:P1.3',
      production: 'P1.3',
    });
  });

  it('TTL 内再取不重复问 Gitea；?refresh=1 才强制同步', async () => {
    await list().expect(200);
    const before = fetchCount;
    await list().expect(200);
    expect(fetchCount).toBe(before);

    await request(app).get('/api/tasks?refresh=1').expect(200);
    expect(fetchCount).toBe(before + 1);
  });

  it('Gitea 挂了：库里已有的照常返回，meta 里说清为什么没更新', async () => {
    await list().expect(200);
    fetchIssues = async () => {
      throw new Error('Gitea 返回 HTTP 502');
    };
    const res = await request(app).get('/api/tasks?refresh=1').expect(200);
    expect(res.body.data.tasks).toHaveLength(3);
    expect(res.body.data.meta.lastSyncError).toContain('502');
  });

  it('同步带回来的告警（某一页没取到）不丢', async () => {
    fetchIssues = async () => ({ issues: [issue(1)], errors: ['第 2 页没取到：超时'] });
    const res = await request(app).get('/api/tasks?refresh=1').expect(200);
    expect(res.body.data.meta.lastSyncError).toContain('第 2 页');
  });
});

describe('手动同步冷却（OKR_TASK_FORCE_COOLDOWN）', () => {
  // 自己的库 + 自己的 app：冷却 3 秒，不能污染别的用例（它们的冷却是 0）
  let coldDir: string;
  let coldStore: TaskStore;
  let coldApp: Awaited<ReturnType<typeof import('../app.ts')['createApp']>>;

  beforeAll(async () => {
    coldDir = mkdtempSync(join(tmpdir(), 'okr-task-cool-'));
    process.env.OKR_PATH = join(coldDir, 'OKR.md');
    process.env.BACKUP_DIR = join(coldDir, 'backups');
    writeFileSync(process.env.OKR_PATH, OKR_MD);
    const { TaskStore: TS } = await import('../tasks/db.ts');
    const { TaskSyncService: TSvc } = await import('../tasks/sync.ts');
    const { createApp } = await import('../app.ts');
    coldStore = new TS(join(coldDir, 'tasks.db'));
    const svc = new TSvc(coldStore, 60, () => fetchIssues(), undefined, 3);
    coldApp = createApp({ taskStore: coldStore, taskSync: svc });
  });

  afterAll(() => {
    coldStore?.close();
    if (coldDir && existsSync(coldDir)) rmSync(coldDir, { recursive: true, force: true });
  });

  /** 每个用例从「上次成功同步在 N 秒前」开始 */
  const setSyncedAtSecondsAgo = (seconds: number) => {
    coldStore.setMetaValue(
      'last_synced_at',
      new Date(Date.now() - seconds * 1000).toISOString()
    );
  };

  beforeEach(() => {
    fetchCount = 0;
    fetchIssues = async () => {
      fetchCount++;
      return { issues: [issue(1)], errors: [] };
    };
    setSyncedAtSecondsAgo(60);
  });

  it('连点同步 / 脚本刷 refresh：冷却期内 429，不再问 Gitea', async () => {
    await request(coldApp).get('/api/tasks?refresh=1').expect(200);
    const before = fetchCount;

    const again = await request(coldApp).get('/api/tasks?refresh=1').expect(429);
    expect(again.body.error.code).toBe('TASK_SYNC_COOLDOWN');
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(fetchCount).toBe(before);

    // POST /api/tasks/sync 在只读闸门里属于写方法，会被 403 拦下；
    // 冷却对它同样生效 —— 用 GET ?refresh=1 验（前端按钮走的也是它）。
    await request(coldApp).get('/api/tasks?refresh=1').expect(429);
    expect(fetchCount).toBe(before);

    // 非强制的读取照常：库里有什么就返回什么
    await request(coldApp).get('/api/tasks').expect(200);
    expect(fetchCount).toBe(before);
  });

  it('冷却只看「成功」同步：上次失败了，下一次点立刻重试', async () => {
    fetchIssues = async () => {
      throw new Error('Gitea 返回 HTTP 502');
    };
    await request(coldApp).get('/api/tasks?refresh=1').expect(200);
    const before = fetchCount;

    fetchIssues = async () => {
      fetchCount++;
      return { issues: [issue(1)], errors: [] };
    };
    const res = await request(coldApp).get('/api/tasks?refresh=1').expect(200);
    expect(fetchCount).toBe(before + 1);
    expect(res.body.data.meta.lastSyncError).toBe('');
  });

  it('冷却期过了就放行', async () => {
    await request(coldApp).get('/api/tasks?refresh=1').expect(200);
    const before = fetchCount;
    setSyncedAtSecondsAgo(10); // 相当于"上次成功同步在 10 秒前"
    await request(coldApp).get('/api/tasks?refresh=1').expect(200);
    expect(fetchCount).toBe(before + 1);
  });

  it('meta 里带出冷却秒数：前端据此在冷却期里置灰按钮', async () => {
    const res = await request(coldApp).get('/api/tasks').expect(200);
    expect(res.body.data.meta.forceCooldownSeconds).toBe(3);
  });
});

describe('PATCH /api/tasks/:number', () => {
  beforeEach(async () => {
    await request(app).get('/api/tasks?refresh=1').expect(200);
  });

  it('改本地字段并返回改完的那一条', async () => {
    const res = await request(app)
      .patch('/api/tasks/1')
      .send({ priority: 'P3', difficulty: 'L', status: 'paused', production: ['L'], note: '先做接口' })
      .expect(200);
    expect(res.body.data.task).toMatchObject({
      number: 1,
      priority: 'P3',
      prioritySource: 'manual',
      difficulty: 'L',
      workflowStatus: 'paused',
      status: 'paused',
      production: ['L'],
      note: '先做接口',
    });
    // 真的落库了：再取一次还是它
    const again = await list().expect(200);
    expect(again.body.data.tasks.find((t: { number: number }) => t.number === 1).priority).toBe('P3');
  });

  it('production 不接受 auto（产品只能手工勾选）；传空数组 = 清空', async () => {
    await request(app).patch('/api/tasks/1').send({ production: ['L'] }).expect(200);
    const bad = await request(app).patch('/api/tasks/1').send({ production: 'auto' }).expect(400);
    expect(bad.body.error.code).toBe('INVALID_BODY');

    const cleared = await request(app).patch('/api/tasks/1').send({ production: [] }).expect(200);
    expect(cleared.body.data.task).toMatchObject({ production: [], productionSource: 'none' });
  });

  it('状态不能手工设成 closed（关闭以 Gitea 为准）', async () => {
    const res = await request(app).patch('/api/tasks/1').send({ status: 'closed' }).expect(400);
    expect(res.body.error.code).toBe('INVALID_BODY');
  });

  it('没登记的产品代码被拒绝', async () => {
    const res = await request(app).patch('/api/tasks/1').send({ production: ['Q'] }).expect(400);
    expect(res.body.error.code).toBe('INVALID_TASK');
    expect(res.body.error.message).toContain('Q');
  });

  it('通用维度可以手工勾选（teams），和产品互不影响', async () => {
    const res = await request(app)
      .patch('/api/tasks/1')
      .send({ dimensions: { productions: ['P:P1.3'], teams: ['platform'] } })
      .expect(200);
    expect(res.body.data.task.dimensions).toEqual({
      productions: ['P:P1.3'],
      teams: ['platform'],
    });
    // 兼容镜像：production 存叶子代码
    expect(res.body.data.task.production).toEqual(['P1.3']);

    // 只清 teams，productions 保留
    const cleared = await request(app)
      .patch('/api/tasks/1')
      .send({ dimensions: { teams: [] } })
      .expect(200);
    expect(cleared.body.data.task.dimensions).toEqual({ productions: ['P:P1.3'] });
  });

  it('未登记的维度 / 条目被拒绝', async () => {
    const badDim = await request(app)
      .patch('/api/tasks/1')
      .send({ dimensions: { nope: ['x'] } })
      .expect(400);
    expect(badDim.body.error.code).toBe('INVALID_TASK');

    const badPath = await request(app)
      .patch('/api/tasks/1')
      .send({ dimensions: { teams: ['nope'] } })
      .expect(400);
    expect(badPath.body.error.code).toBe('INVALID_TASK');
    expect(badPath.body.error.message).toContain('nope');
  });

  it('空请求体 / 不存在的任务', async () => {
    await request(app).patch('/api/tasks/1').send({}).expect(400);
    const res = await request(app).patch('/api/tasks/999').send({ note: 'x' }).expect(404);
    expect(res.body.error.code).toBe('TASK_NOT_FOUND');
  });

  it('编号不是正整数 → 400', async () => {
    await request(app).patch('/api/tasks/abc').send({ note: 'x' }).expect(400);
  });
});

describe('只读模式（OKR_READONLY=1）', () => {
  it('改任务字段 → 403（跟画布的写接口同一个闸门）', async () => {
    const res = await request(roApp).patch('/api/tasks/1').send({ note: 'x' }).expect(403);
    expect(res.body.error.code).toBe('READ_ONLY');
  });

  it('同步仍然可以：它是服务端刷新缓存，不是用户写操作', async () => {
    const before = fetchCount;
    const res = await request(roApp).get('/api/tasks?refresh=1').expect(200);
    expect(fetchCount).toBe(before + 1);
    expect(res.body.data.tasks.length).toBeGreaterThan(0);
  });
});

describe('正文按需取（列表不带正文，单条才有）', () => {
  it('列表里每一条都没有 body 属性', async () => {
    const res = await list().expect(200);
    expect(res.body.data.tasks.length).toBeGreaterThan(0);
    for (const t of res.body.data.tasks) {
      expect(t).not.toHaveProperty('body');
    }
  });

  it('单条接口返回完整的一条（含正文）', async () => {
    const res = await request(app).get('/api/tasks/1').expect(200);
    expect(res.body.data.task.number).toBe(1);
    expect(typeof res.body.data.task.body).toBe('string');
  });

  it('正文内容是对的（不是空串）', async () => {
    fetchIssues = async () => ({
      issues: [issue(1, { body: '这条 issue 的正文' })],
      errors: [],
    });
    await request(app).get('/api/tasks?refresh=1').expect(200);
    const res = await request(app).get('/api/tasks/1').expect(200);
    expect(res.body.data.task.body).toBe('这条 issue 的正文');
  });

  it('库里没有的编号 → 404', async () => {
    const res = await request(app).get('/api/tasks/999').expect(404);
    expect(res.body.error.code).toBe('TASK_NOT_FOUND');
  });

  it('编号不是正整数 → 400', async () => {
    await request(app).get('/api/tasks/abc').expect(400);
  });
});

describe('同步失败之后会歇一会儿（别反复去问出问题的 Gitea）', () => {
  // 自己的库 + 自己的 app：TTL = 0 = 每次都过期
  let failDir: string;
  let failStore: TaskStore;
  let failApp: Awaited<ReturnType<typeof import('../app.ts')['createApp']>>;
  let failFetchCount = 0;

  beforeAll(async () => {
    failDir = mkdtempSync(join(tmpdir(), 'okr-task-fail-'));
    process.env.OKR_PATH = join(failDir, 'OKR.md');
    process.env.BACKUP_DIR = join(failDir, 'backups');
    writeFileSync(process.env.OKR_PATH, OKR_MD);
    const { TaskStore: TS } = await import('../tasks/db.ts');
    const { TaskSyncService: TSvc } = await import('../tasks/sync.ts');
    const { createApp } = await import('../app.ts');
    failStore = new TS(join(failDir, 'tasks.db'));
    failApp = createApp({
      taskStore: failStore,
      taskSync: new TSvc(
        failStore,
        0,
        async () => {
          failFetchCount++;
          throw new Error('Gitea 返回 HTTP 502');
        },
        undefined,
        0
      ),
    });
  });

  afterAll(() => {
    failStore?.close();
    if (failDir && existsSync(failDir)) rmSync(failDir, { recursive: true, force: true });
  });

  it('失败之后的请求不再去问 Gitea（页面还是照常拿到库里的数据）', async () => {
    // 第一次：过期 → 去同步 → 失败
    const first = await request(failApp).get('/api/tasks').expect(200);
    expect(first.body.data.meta.lastSyncError).toContain('502');
    expect(failFetchCount).toBe(1);

    // 第二次：还在退避里 → 不再问 Gitea，库里有什么给什么
    const second = await request(failApp).get('/api/tasks').expect(200);
    expect(failFetchCount).toBe(1);
    expect(second.body.data.meta.lastSyncError).toContain('502');

    // 手动同步不受退避影响（那是人点的按钮）
    await request(failApp).get('/api/tasks?refresh=1').expect(200);
    expect(failFetchCount).toBe(2);
  });
});

describe('缓存过期时不等同步（先返回旧数据，同步在后台跑）', () => {
  // 自己的库 + 自己的 app：TTL 设 0 = 每次都过期
  let staleDir: string;
  let staleStore: TaskStore;
  let staleSync: TaskSyncService;
  let staleApp: Awaited<ReturnType<typeof import('../app.ts')['createApp']>>;
  let staleFetch: () => Promise<{ issues: GiteaIssue[]; errors: string[] }>;

  beforeAll(async () => {
    staleDir = mkdtempSync(join(tmpdir(), 'okr-task-stale-'));
    process.env.OKR_PATH = join(staleDir, 'OKR.md');
    process.env.BACKUP_DIR = join(staleDir, 'backups');
    writeFileSync(process.env.OKR_PATH, OKR_MD);
    const { TaskStore: TS } = await import('../tasks/db.ts');
    const { TaskSyncService: TSvc } = await import('../tasks/sync.ts');
    const { createApp } = await import('../app.ts');
    staleStore = new TS(join(staleDir, 'tasks.db'));
    staleSync = new TSvc(staleStore, 0, () => staleFetch(), undefined, 0);
    staleApp = createApp({ taskStore: staleStore, taskSync: staleSync });
  });

  afterAll(() => {
    staleStore?.close();
    if (staleDir && existsSync(staleDir)) rmSync(staleDir, { recursive: true, force: true });
  });

  /** 等到条件成立（最多 2 秒） */
  const waitFor = async (ok: () => boolean): Promise<void> => {
    const started = Date.now();
    while (!ok()) {
      if (Date.now() - started > 2000) throw new Error('等超时了');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  /**
   * 上一个用例留下的后台同步可能还在跑 —— 它跑着的时候，新的 GET 会**复用**
   * 那一次同步（而不是按新的假 Gitea 重新同步），用例之间就串了。
   * 所以每个用例开头先等它跑完。
   */
  const waitIdle = () => waitFor(() => !staleSync.isSyncing());

  it('后台同步时 meta 说得出「还在同步」', async () => {
    await waitIdle();
    // 故意慢一点：假 Gitea 要是秒回，同步在响应组装完之前就跑完了，
    // `syncing` 就变成 false，这条断言就成了验时序。
    staleFetch = async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { issues: [issue(1)], errors: [] };
    };
    await request(staleApp).get('/api/tasks').expect(200);
    // 缓存已过期 → 这一次的响应是旧数据 + syncing
    const res = await request(staleApp).get('/api/tasks').expect(200);
    expect(res.body.data.meta.syncing).toBe(true);
  });

  it('第二次取：立刻返回旧数据，后台同步完再取就是新的', async () => {
    await waitIdle();
    staleFetch = async () => ({ issues: [issue(1)], errors: [] });
    // 第一次：库里是空的 → 得等同步完（不然返回空表）
    const first = await request(staleApp).get('/api/tasks').expect(200);
    expect(first.body.data.tasks).toHaveLength(1);
    // 等这一次的后台同步跑完 —— 它跑着的时候，下一个 GET 会复用它而不是重开一次
    await waitIdle();

    // 同步期间 Gitea 那头多了一条。
    // 故意慢一点：太快的假 Gitea 会在响应组装完之前就把同步跑完，
    // 那这一次的响应里就已经是新数据了，「先返回旧数据」就没法验了。
    staleFetch = async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { issues: [issue(1), issue(2)], errors: [] };
    };
    // 第二次：缓存已过期 → 不等，先返回库里的旧数据
    const second = await request(staleApp).get('/api/tasks').expect(200);
    expect(second.body.data.tasks).toHaveLength(1);

    // 后台同步跑完之后，库里是新的
    await waitFor(() => staleStore.list().length === 2);
    const third = await request(staleApp).get('/api/tasks').expect(200);
    expect(third.body.data.tasks).toHaveLength(2);
  });
});
