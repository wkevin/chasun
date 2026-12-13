/**
 * 从同步前后两份 issue 快照推断「这次改了什么」。
 *
 * Gitea 的 issue `updated_at` 只给一个时间，不说是标题、正文还是评论变了。
 * 同步时库里已经有上一版字段，直接 diff 就能认出用户关心的那几类：
 * 标题 / 正文 / 标签 / 开-关 / 指派人 / 里程碑 / 评论数。
 *
 * 认不出来但 `updated_at` 确实变了（例如截止时间、项目、锁定状态），
 * 记成 `other` —— 至少提示「有变化」，而不是假装没发生。
 *
 * 注意：编辑已有评论不会推进 issue 的 `updated_at`（Gitea 的行为），
 * 所以这里也不会把它算成一次变更。
 */

import type { TaskGiteaChangeKind } from '../../shared/tasks.ts';

/** 比较用的最小快照：只放能识别出变更类型的字段 */
export interface GiteaChangeSnapshot {
  title: string;
  body: string;
  labels: readonly string[];
  state: string;
  assignees: readonly string[];
  milestone: string | null;
  comments: number;
}

/** 标签 / 指派人这类集合字段：顺序不算变化 */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, i) => value === right[i]);
}

/**
 * 推断变更类型。
 *
 * @param prev 库里上一版；没有（首次同步）传 null
 * @param next 这次从 Gitea 拉到的
 */
export function diffGiteaChange(
  prev: GiteaChangeSnapshot | null,
  next: GiteaChangeSnapshot
): TaskGiteaChangeKind[] {
  if (!prev) return ['created'];

  const kinds: TaskGiteaChangeKind[] = [];
  if (prev.title !== next.title) kinds.push('title');
  if (prev.body !== next.body) kinds.push('body');
  if (!sameSet(prev.labels, next.labels)) kinds.push('labels');
  if (prev.state !== next.state) kinds.push('state');
  if (!sameSet(prev.assignees, next.assignees)) kinds.push('assignees');
  if ((prev.milestone ?? '') !== (next.milestone ?? '')) kinds.push('milestone');
  if (next.comments > prev.comments) kinds.push('comments_added');
  else if (next.comments < prev.comments) kinds.push('comments_removed');

  // updated_at 变了，但落库的字段都没变：可能是截止时间 / 项目之类的改动
  return kinds.length > 0 ? kinds : ['other'];
}
