/**
 * 置顶（`taskPinned`）：本浏览器的个人偏好。
 *
 * 它是**个人视图状态**，跟面板宽度、上次看的那一屏一类：只存 `localStorage`，
 * 不写服务器 —— 否则一个人置顶，所有人的任务表都跟着变。这里守的是
 * 存 / 读 / 坏值兜底三件事。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TASK_WORKFLOW_STATUSES } from '../../shared/tasks.ts';
import { TASK_SORT_DEFAULT } from './uiStore.ts';

/** 内存里的 localStorage：测试环境没有 window，这里给一个最小的替身 */
class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

/** 每次「重新打开页面」都要重新导入模块：初始值是在模块加载时从存储里读的 */
async function freshStore() {
  const { useUiStore } = await import('./uiStore.ts');
  return useUiStore;
}

beforeEach(() => {
  (globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage();
  vi.resetModules();
});

describe('置顶偏好', () => {
  it('默认什么都没置顶', async () => {
    const store = await freshStore();
    expect(store.getState().taskPinned).toEqual([]);
  });

  it('切换落进 localStorage；重新打开页面（重新加载模块）还在', async () => {
    const store = await freshStore();
    store.getState().toggleTaskPinned(7);
    store.getState().toggleTaskPinned(3);
    expect(store.getState().taskPinned).toEqual([7, 3]);
    expect(JSON.parse(localStorage.getItem('chasun.pinnedTasks') as string)).toEqual([7, 3]);

    vi.resetModules();
    const reopened = await freshStore();
    expect(reopened.getState().taskPinned).toEqual([7, 3]);
  });

  it('再切一次是取消置顶', async () => {
    const store = await freshStore();
    store.getState().toggleTaskPinned(7);
    store.getState().toggleTaskPinned(7);
    expect(store.getState().taskPinned).toEqual([]);
    expect(JSON.parse(localStorage.getItem('chasun.pinnedTasks') as string)).toEqual([]);
  });

  it('坏值当没置顶：界面不能因为读不懂存储就开不起来', async () => {
    localStorage.setItem('chasun.pinnedTasks', '{not json');
    let store = await freshStore();
    expect(store.getState().taskPinned).toEqual([]);

    localStorage.setItem('chasun.pinnedTasks', '["7", 8, -1, 8, 2.5]');
    vi.resetModules();
    store = await freshStore();
    // 只留正整数，并去重
    expect(store.getState().taskPinned).toEqual([8]);
  });
});

describe('搜索词 / 筛选 / 排序的持久化', () => {
  it('没有存过：搜索词为空，筛选是默认的开放三档，排序按更新倒序', async () => {
    const store = await freshStore();
    const s = store.getState();
    expect(s.taskQuery).toBe('');
    expect(s.taskFilters).toEqual({ status: [...TASK_WORKFLOW_STATUSES] });
    expect(s.taskSort).toEqual(TASK_SORT_DEFAULT);
  });

  it('改了就落进 localStorage；重新打开页面还在', async () => {
    const store = await freshStore();
    store.getState().setTaskQuery('灵巧手');
    store.getState().setTaskFilter('priority', ['P1']);
    store.getState().setTaskFilter('dim:productions', ['P1.1']);
    store.getState().setTaskSort({ key: 'number', dir: 'asc' });

    vi.resetModules();
    const reopened = await freshStore();
    const s = reopened.getState();
    expect(s.taskQuery).toBe('灵巧手');
    expect(s.taskFilters.priority).toEqual(['P1']);
    expect(s.taskFilters['dim:productions']).toEqual(['P1.1']);
    expect(s.taskSort).toEqual({ key: 'number', dir: 'asc' });
  });

  it('清空筛选（每列置 null）之后重开，就是「全不筛」，不会退回默认三档', async () => {
    const store = await freshStore();
    store.getState().setTaskFilter('status', null);
    vi.resetModules();
    const reopened = await freshStore();
    expect(reopened.getState().taskFilters).toEqual({ status: null });
  });

  it('筛选坏值兜底：坏 JSON / 不是对象 → 默认三档；不认识的列直接丢掉，维度列保留', async () => {
    localStorage.setItem('chasun.taskFilters', '{not json');
    let store = await freshStore();
    expect(store.getState().taskFilters).toEqual({ status: [...TASK_WORKFLOW_STATUSES] });

    localStorage.setItem(
      'chasun.taskFilters',
      JSON.stringify({
        status: ['running'],
        bogus: ['x'],
        'dim:productions': ['P1.1'],
        priority: 'P1', // 必须是数组或 null，字符串丢掉
      })
    );
    vi.resetModules();
    store = await freshStore();
    expect(store.getState().taskFilters).toEqual({
      status: ['running'],
      'dim:productions': ['P1.1'],
    });
  });

  it('排序坏值兜底：读不懂 / 不认识的列 / 方向错 → 默认排序', async () => {
    localStorage.setItem('chasun.taskSort', '{not json');
    let store = await freshStore();
    expect(store.getState().taskSort).toEqual(TASK_SORT_DEFAULT);

    localStorage.setItem('chasun.taskSort', JSON.stringify({ key: 'bogus', dir: 'asc' }));
    vi.resetModules();
    store = await freshStore();
    expect(store.getState().taskSort).toEqual(TASK_SORT_DEFAULT);

    localStorage.setItem('chasun.taskSort', JSON.stringify({ key: 'priority', dir: 'sideways' }));
    vi.resetModules();
    store = await freshStore();
    expect(store.getState().taskSort).toEqual(TASK_SORT_DEFAULT);

    // 维度列排序是合法的
    localStorage.setItem(
      'chasun.taskSort',
      JSON.stringify({ key: 'dim:productions', dir: 'asc' })
    );
    vi.resetModules();
    store = await freshStore();
    expect(store.getState().taskSort).toEqual({ key: 'dim:productions', dir: 'asc' });
  });
});
