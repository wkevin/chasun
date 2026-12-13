/**
 * 一次性回填：老数据的 `gitea_change_kinds` 是空的，用 Gitea timeline
 * 的最新事件补一个近似值。之后正常同步仍走字段 diff。
 */

import { config } from '../config.ts';
import type { TaskGiteaChangeKind } from '../../shared/tasks.ts';
import type { TaskStore } from './db.ts';

type FetchLike = typeof fetch;

interface TimelineEvent {
  type: string;
  at: string;
  /** 谁做的（Gitea 的全名优先，没有就用登录名） */
  actor: string;
}

interface TimelinePage {
  items: unknown[];
  total: number | null;
}

const PAGE_SIZE = 50;
/** timeline 最新事件和 issue.updated_at 差多少以内算“对得上” */
const MATCH_WINDOW_MS = 5 * 60 * 1000;

async function fetchPage(
  number: number,
  page: number,
  fetchImpl: FetchLike
): Promise<TimelinePage> {
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE), page: String(page) }).toString();
  const url = `${config.giteaServer}/repos/${config.giteaRepo}/issues/${number}/timeline?${qs}`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `token ${config.giteaToken}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`Gitea 返回 HTTP ${res.status}`);
  const items = (await res.json()) as unknown;
  const header = res.headers.get('x-total-count');
  const total = header === null ? null : Number(header);
  return {
    items: Array.isArray(items) ? items : [],
    total: total !== null && Number.isFinite(total) ? total : null,
  };
}

function parseEvent(raw: unknown): TimelineEvent | null {
  const it = raw as Record<string, unknown>;
  const type = String(it?.type ?? '');
  const at = String(it?.created_at ?? it?.updated_at ?? '');
  const user = it?.user as { full_name?: unknown; login?: unknown } | undefined;
  const actor = String(user?.full_name || user?.login || '');
  return type && at ? { type, at, actor } : null;
}

function eventTime(event: TimelineEvent): number {
  const ms = new Date(event.at).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** timeline 的事件类型 → 我们自己的变更类型 */
export function changeKindFromTimelineType(type: string): TaskGiteaChangeKind {
  switch (type) {
    case 'comment':
    case 'code':
    case 'review':
      return 'comments_added';
    case 'close':
    case 'reopen':
      return 'state';
    case 'label':
      return 'labels';
    case 'milestone':
      return 'milestone';
    case 'assignees':
      return 'assignees';
    case 'change_title':
      return 'title';
    case 'change_body':
      return 'body';
    default:
      return 'other';
  }
}

/** 最新事件的时间和 issue.updated_at 对不上，就不硬猜具体类型 */
export function timelineMatchesUpdate(eventAt: string, updatedAt: string | undefined): boolean {
  if (!updatedAt) return true;
  const a = new Date(eventAt).getTime();
  const b = new Date(updatedAt).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return Math.abs(a - b) <= MATCH_WINDOW_MS;
}

async function fetchLatestEvent(
  number: number,
  fetchImpl: FetchLike
): Promise<TimelineEvent | null> {
  const first = await fetchPage(number, 1, fetchImpl);
  let last = first;

  if (first.total !== null) {
    const size = first.items.length || PAGE_SIZE;
    const pages = Math.ceil(first.total / size);
    if (pages > 1) last = await fetchPage(number, pages, fetchImpl);
  } else {
    let page = 1;
    while (last.items.length >= PAGE_SIZE) {
      page += 1;
      last = await fetchPage(number, page, fetchImpl);
    }
  }

  const events = last.items
    .map(parseEvent)
    .filter((event): event is TimelineEvent => event !== null);
  return events.reduce<TimelineEvent | null>(
    (latest, event) => (!latest || eventTime(event) >= eventTime(latest) ? event : latest),
    null
  );
}

/** 拉最新一条 timeline 事件（同步时也用它记操作人） */
export async function fetchLatestGiteaEvent(
  number: number,
  fetchImpl: FetchLike = fetch
): Promise<TimelineEvent | null> {
  return fetchLatestEvent(number, fetchImpl);
}

export interface BackfillResult {
  updated: number;
  skipped: number;
  failed: Array<{ number: number; message: string }>;
}

/**
 * 只补 `gitea_change_kinds` 为空、且还在 Gitea 上的任务。
 * 请求失败不中断：继续下一条，最后把失败编号报出来。
 */
export async function backfillGiteaChangeKinds(
  store: TaskStore,
  fetchImpl: FetchLike = fetch
): Promise<BackfillResult> {
  if (!config.giteaToken) {
    throw new Error('服务器没配 OKR_GITEA_TOKEN，无法回填');
  }

  const tasks = store
    .list(true)
    .filter(
      (task) =>
        task.giteaState !== 'missing' &&
        (task.giteaChangeKinds.length === 0 ||
          !task.giteaChangeActor ||
          task.giteaChangeKinds.includes('other'))
    );
  const result: BackfillResult = { updated: 0, skipped: 0, failed: [] };

  for (const task of tasks) {
    try {
      const event = await fetchLatestEvent(task.number, fetchImpl);
      const matched = event ? timelineMatchesUpdate(event.at, task.giteaUpdatedAt) : false;
      // timeline 不记录正文编辑：时间对不上时按正文处理，操作人也拿不到
      const kinds: TaskGiteaChangeKind[] = !event
        ? ['created']
        : matched
          ? [changeKindFromTimelineType(event.type)]
          : ['body'];
      const actor = event ? (matched ? event.actor : '') : (task.author ?? '');
      store.setGiteaChangeInfo(task.number, { kinds, actor });
      result.updated += 1;
    } catch (err) {
      result.failed.push({ number: task.number, message: (err as Error).message });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  return result;
}
