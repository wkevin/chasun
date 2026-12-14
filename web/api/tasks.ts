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

  /** 往这条 issue 上写一条评论 —— 要登录；写完立刻落到 Gitea，作者是登录的人。
   *  没有对应的「读」：详情里不拉评论列表，要看评论去 Gitea 看。 */
  addComment: (number: number, body: string) =>
    request<{ comment: IssueComment }>('POST', `${TASKS}/${number}/comments`, { body }),
};
