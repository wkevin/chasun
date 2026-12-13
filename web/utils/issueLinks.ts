/**
 * 一条 KR 关联的 Gitea issue。
 *
 * 卡面徽标和详情面板都要"这条 KR 挂了哪些 issue"，所以**同一个函数**出这两边要的东西
 * —— 别的地方算一遍、这里再算一遍，两份算法迟早走样（用户故事那边已经吃过这个亏：
 * `web/utils/usLinks.ts` 和 `web/flow/layout.ts` 各算一遍）。
 */

import type { KR } from '../../shared/types.ts';
import { parseIssueNumbers } from '../../shared/links.ts';
import type { GiteaIssue } from '../api/issues.ts';

/** 一条引用：编号一定有，issue 本体查得到才有 */
export interface IssueRef {
  number: number;
  /** Gitea 上查不到就是 undefined（写错了、或者被删了） */
  issue?: GiteaIssue;
}

/**
 * 一条 KR 的 issue 引用。
 *
 * 目录没取到（`issues` 为 null）时只给编号 —— 界面上仍然列得出「#1」，
 * 只是没有标题和状态（点得开 Gitea 看）。这跟用户故事那套"取不到就降级"一样。
 */
export function krIssueRefs(kr: KR, issues: Record<string, GiteaIssue> | null): IssueRef[] {
  return parseIssueNumbers(kr.linkRaw).map((number) => ({
    number,
    issue: issues?.[String(number)],
  }));
}

/** 一条 KR 的 issue 统计：还开着几个、一共几个 */
export interface KrIssueCount {
  open: number;
  total: number;
  /**
   * 状态知不知道。
   *
   * 目录没取到（连不上 Gitea）就是不知道 —— 这时候"还开着几个"是 0，
   * 但那不是"都关了"，是"没问着"。界面上不画状态点，别把"不知道"说成"都关了"。
   */
  known: boolean;
}

export function krIssueCounts(refs: IssueRef[], known: boolean): KrIssueCount {
  return {
    open: refs.filter((r) => r.issue?.state === 'open').length,
    total: refs.length,
    known,
  };
}

/** 状态 → 语气档位（跟用户故事那套色调一致） */
export function issueTone(issue: GiteaIssue): 'open' | 'closed' {
  return issue.state === 'open' ? 'open' : 'closed';
}

/** 状态的字（界面上写给人看的） */
export function issueStateLabel(issue: GiteaIssue): string {
  return issue.state === 'open' ? '进行中' : '已关闭';
}
