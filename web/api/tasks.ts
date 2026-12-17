/**
 * 任务表接口（`/api/tasks`）。
 *
 * 数据在服务器的 SQLite 里（`server/tasks/`），前端不存副本：
 * 本地填的优先级 / 难度 / 状态是**要落库**的，缓存一份在浏览器里只会对不上。
 *
 * 「同步」走 GET + `?refresh=1`：服务器只读时 POST 会被闸门挡掉，
 * 但把 Gitea 的最新状态拉到本地库是刷新缓存，不该因此做不了。
 */

import type {
  IssueComment,
  PatchTaskBody,
  Task,
  TaskDetailResult,
  TaskListResult,
  TaskMeta,
} from '../../shared/tasks.ts';
import { request } from './client.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

const TASKS = `${RUNTIME_BASE}api/tasks`;

/**
 * 每条任务「最后一条评论」的缓存。
 *
 * 预览只是提示：同一任务 30 分钟内反复展开不该反复去问 Gitea。
 * 只放内存（不放 localStorage）—— 评论内容不跨会话留在浏览器里。
 * 缓存里 `null` 也是有效值：表示取过、确实没有评论。
 */
const LAST_COMMENT_TTL_MS = 30 * 60 * 1000;
const lastComments = new Map<number, { comment: IssueComment | null; at: number }>();

/** 读缓存（`undefined` = 没取过 / 已过期；`null` = 取过，确实没有评论） */
export function peekLastComment(number: number): IssueComment | null | undefined {
  const hit = lastComments.get(number);
  if (!hit) return undefined;
  if (Date.now() - hit.at >= LAST_COMMENT_TTL_MS) return undefined;
  return hit.comment;
}

function rememberLastComment(number: number, comment: IssueComment | null): void {
  lastComments.set(number, { comment, at: Date.now() });
}

export const tasksApi = {
  /** 列表 + 元信息（缓存过期时服务端会把同步丢到后台跑）—— **不含正文** */
  list: (refresh = false) =>
    request<TaskListResult>('GET', refresh ? `${TASKS}?refresh=1` : TASKS),

  /** 单条（**含正文**）—— 展开详情时取 */
  get: (number: number) => request<TaskDetailResult>('GET', `${TASKS}/${number}`),

  /** 强制同步一次（脚本 / curl 用；浏览器里用 list(true)） */
  sync: () => request<TaskListResult & { synced: boolean }>('POST', `${TASKS}/sync`),

  /** 改本地字段，返回改完的那一条 */
  patch: (number: number, body: PatchTaskBody) =>
    request<{ task: Task; meta: TaskMeta }>('PATCH', `${TASKS}/${number}`, body),

  /** 这条 issue 的最后一条评论 —— 只给评论框的「最新」预览用，缓存 30 分钟。
   *  不是评论列表：要看完整评论去 Gitea 看。 */
  lastComment: async (number: number): Promise<IssueComment | null> => {
    const cached = peekLastComment(number);
    if (cached !== undefined) return cached;
    const { comment } = await request<{ comment: IssueComment | null }>(
      'GET',
      `${TASKS}/${number}/last-comment`
    );
    rememberLastComment(number, comment);
    return comment;
  },

  /** 往这条 issue 上写一条评论 —— 要登录；写完立刻落到 Gitea，作者是登录的人。
   *  写完的这条就是最后一条，顺手更新预览缓存，不再问 Gitea。 */
  addComment: async (number: number, body: string) => {
    const { comment } = await request<{ comment: IssueComment }>(
      'POST',
      `${TASKS}/${number}/comments`,
      { body }
    );
    rememberLastComment(number, comment);
    return { comment };
  },
};
