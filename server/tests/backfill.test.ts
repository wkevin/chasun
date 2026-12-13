import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../tasks/db.ts';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';

let dir: string;
let store: TaskStore;

const issue = (number: number, over: Partial<GiteaIssue> = {}): GiteaIssue => ({
  number,
  title: `issue ${number}`,
  state: 'open',
  htmlUrl: '',
  labels: [],
  assignees: [],
  comments: 0,
  body: '',
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-12-07T22:05:11Z',
  ...over,
});

const ctx = { byIssue: new Map(), knownDimensions: new Map() };

async function load() {
  process.env.OKR_GITEA_TOKEN = 'test-token';
  vi.resetModules();
  const backfill = await import('../tasks/backfill.ts');
  return backfill;
}

const timeline = (body: unknown, total?: number) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(total === undefined ? {} : { 'x-total-count': String(total) }),
    },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'okr-backfill-'));
  store = new TaskStore(join(dir, 'tasks.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('回填变更类型', () => {
  it('timeline 事件类型映射正确', async () => {
    const { changeKindFromTimelineType } = await load();
    expect(changeKindFromTimelineType('comment')).toBe('comments_added');
    expect(changeKindFromTimelineType('close')).toBe('state');
    expect(changeKindFromTimelineType('change_title')).toBe('title');
    expect(changeKindFromTimelineType('label')).toBe('labels');
    expect(changeKindFromTimelineType('unknown')).toBe('other');
  });

  it('时间和 updated_at 对不上就只算 other', async () => {
    const { timelineMatchesUpdate } = await load();
    expect(timelineMatchesUpdate('2026-12-07T22:05:11Z', '2026-12-07T22:05:11Z')).toBe(true);
    expect(timelineMatchesUpdate('2026-12-07T22:05:11Z', '2026-12-08T22:05:11Z')).toBe(false);
  });

  it('没有空记录时不发请求', async () => {
    const { backfillGiteaChangeKinds } = await load();
    store.applySync([issue(1)], ctx);
    store.setGiteaChangeInfo(1, { kinds: ['title'], actor: '张三' });

    let called = false;
    const result = await backfillGiteaChangeKinds(store, (async () => {
      called = true;
      return timeline([{ type: 'comment', created_at: '2026-12-07T22:05:11Z' }], 1);
    }) as unknown as typeof fetch);

    expect(result.updated).toBe(0);
    expect(called).toBe(false);
    expect(store.get(1)?.giteaChangeKinds).toEqual(['title']);
  });
});
