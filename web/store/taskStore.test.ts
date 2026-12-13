/**
 * 任务表 store 里的**正文缓存**。
 *
 * 正文不在列表里（列表只带摘要），展开那一行时才单独取 —— 取回来放在 store 里。
 * 这里守的是这条链路上最容易出岔子的几处：
 *   1. 三态要分得清：**没取过** / **取到了但确实没有正文** / **取失败**；
 *   2. 在途的请求撞上同步时，不能把「正文加载中…」卡死；
 *   3. 同步过之后，正文缓存要整体作废（否则展开别的任务看到的是旧正文）。
 *
 * 接口用假的 fetch 顶替（这里是 store 的行为，不该依赖服务器）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTaskStore } from './taskStore.ts';
import type { TaskMeta, TaskSummary } from '../../shared/tasks.ts';

const state = () => useTaskStore.getState();

/** 一条摘要（列表里的东西） */
const summary = (number: number): TaskSummary => ({
  number,
  title: `issue ${number}`,
  giteaState: 'open',
  status: 'running',
  workflowStatus: 'running',
  statusSource: 'auto',
  priority: null,
  prioritySource: 'none',
  difficulty: null,
  difficultySource: 'none',
  dimensions: {},
  dimensionsSource: 'none',
  production: [],
  productionSource: 'none',
  assignees: [],
  labels: [],
  comments: 0,
  htmlUrl: `http://gitea/issues/${number}`,
  note: '',
  extra: {},
  okrRefs: [],
  giteaChangeKinds: [],
  giteaChangeActor: '',
  syncedAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
});

const meta = (lastSyncedAt: string | null): TaskMeta => ({
  lastSyncedAt,
  lastSyncError: '',
  lastSyncCount: 2,
  ttlSeconds: 300,
  forceCooldownSeconds: 10,
  syncing: false,
  dbPath: '/tmp/tasks.db',
});

/** 取正文的结果：要么有正文，要么说明取不到 */
type BodyResult = { body: string } | { error: string };

/** 把 fetch 换成可控的假货：按 URL 决定回什么 */
function stubFetch(
  handlers: {
    list?: () => { tasks: TaskSummary[]; meta: TaskMeta };
    body?: (number: number) => BodyResult | Promise<BodyResult>;
  }
): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (/\/api\/tasks\/\d+$/.test(url)) {
      const number = Number(url.match(/(\d+)$/)![1]);
      const r = await handlers.body?.(number);
      if (!r || 'error' in r) {
        return json({ ok: false, error: { code: 'TASK_READ_ERROR', message: r?.error ?? '取不到' } });
      }
      return json({ ok: true, data: { task: { ...summary(number), body: r.body } } });
    }
    const list = handlers.list?.();
    if (!list) return json({ ok: false, error: { code: 'X', message: '没配' } });
    return json({ ok: true, data: list });
  });
}

beforeEach(() => {
  useTaskStore.setState({
    tasks: [],
    meta: null,
    loading: false,
    pending: null,
    error: null,
    loaded: false,
    bodies: {},
    bodyLoading: {},
    bodyErrors: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('正文缓存', () => {
  it('取过一次就缓存着；取不到的说清为什么', async () => {
    stubFetch({
      body: (n) => (n === 1 ? { body: '正文在这儿' } : { error: '库里没有这条' }),
    });
    await state().loadBody(1);
    expect(state().bodies[1]).toBe('正文在这儿');
    expect(state().bodyErrors[1]).toBeUndefined();

    await state().loadBody(2);
    expect(state().bodies[2]).toBeUndefined();
    expect(state().bodyErrors[2]).toBe('库里没有这条');
  });

  it('确实没有正文（空串）跟「没取过」是两回事', async () => {
    stubFetch({ body: () => ({ body: '' }) });
    await state().loadBody(1);
    expect(state().bodies[1]).toBe('');
    expect(state().bodyErrors[1]).toBeUndefined();
  });

  it('在途的请求撞上同步：正文缓存作废后还能重新取（不会卡在「加载中…」）', async () => {
    // 第一次取：慢一点，让它停在半路上
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    stubFetch({
      body: async () => {
        await gate;
        return { body: '同步前的正文' };
      },
    });

    const inflight = state().loadBody(1);
    expect(state().bodyLoading[1]).toBe(true);

    // 这期间同步跑完了（列表的「上次同步时间」变了）
    stubFetch({
      list: () => ({ tasks: [summary(1)], meta: meta('2026-12-02T00:00:00Z') }),
      body: () => ({ body: '同步后的正文' }),
    });
    await state().load();
    // 缓存作废了：那条在途的请求拿到的是同步前的正文，不该写回来
    expect(state().bodies[1]).toBeUndefined();

    release!();
    await inflight;
    // 在途的那份是旧的 —— 不能进缓存
    expect(state().bodies[1]).toBeUndefined();

    // 重新取一次，拿到的是新的
    await state().loadBody(1);
    expect(state().bodies[1]).toBe('同步后的正文');
  });

  it('同步过之后：别的任务的旧正文要清掉（不然展开看到的是旧的）', async () => {
    stubFetch({
      list: () => ({ tasks: [summary(1), summary(2)], meta: meta('2026-12-01T00:00:00Z') }),
      body: (n) => ({ body: `第 ${n} 条的正文` }),
    });
    await state().load();
    await state().loadBody(1);
    await state().loadBody(2);
    expect(state().bodies[1]).toBe('第 1 条的正文');
    expect(state().bodies[2]).toBe('第 2 条的正文');

    // 同步又跑了一次 → 上次同步时间变了 → 缓存整体作废
    stubFetch({
      list: () => ({ tasks: [summary(1), summary(2)], meta: meta('2026-12-03T00:00:00Z') }),
      body: (n) => ({ body: `新的第 ${n} 条` }),
    });
    await state().load();
    expect(state().bodies[1]).toBeUndefined();
    expect(state().bodies[2]).toBeUndefined();
  });

  it('改字段时带回的正文进缓存，之前的错误说法作废', async () => {
    stubFetch({
      list: () => ({ tasks: [summary(1)], meta: meta('2026-12-01T00:00:00Z') }),
      body: () => ({ error: '刚才取不到' }),
    });
    await state().load();
    await state().loadBody(1);
    expect(state().bodyErrors[1]).toBeTruthy();

    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            task: { ...summary(1), note: 'x', body: '改完之后的正文' },
            meta: meta('2026-12-01T00:00:00Z'),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    await state().patch(1, { note: 'x' });
    expect(state().bodies[1]).toBe('改完之后的正文');
    expect(state().bodyErrors[1]).toBeUndefined();
    expect(state().tasks[0].note).toBe('x');
  });
});
