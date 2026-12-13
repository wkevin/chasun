/**
 * 前端配置。
 *
 * 这里只剩**构建期**参数（卡面行数预算）。站点地址（Gitea / 用户故事系统）改由
 * `/api/capabilities` 在**运行期**下发 —— 换一台 Gitea 不用重新 build。
 */

import { normalizeKrBudget } from '../shared/config.ts';
import type { Capabilities } from '../shared/types.ts';

/**
 * 卡面上**整张卡的 KR 区**几行。
 *
 * 档位（解析规则见 shared/config.ts）：
 *   - `-1`（auto，默认）→ 从数据里取：全树里 KR 最多的那张卡有几条，就几行
 *   - `0` → 不限行，每条 KR 完整显示
 *   - 正整数 N → 固定 N 行
 *
 * 预算怎么分给各条 KR，见 shared/krBudget.ts。
 */
export const KR_BUDGET = normalizeKrBudget(import.meta.env.OKR_KR_LINES);

/**
 * DOM 长度护栏：正文再长也只往 DOM 里放这么多字。
 *
 * 一行放得下约 20 个中文字，一条 KR 分到的行数最多也就十几行 ——
 * 所以 600 字对真实数据是绰绰有余的余量，护栏几乎不会真的切到正文。
 * 真切到了（超长正文）也只是少几个字，不影响别的。
 */
export const KR_TEXT_LIMIT = 600;

/* ---------- 站点地址（运行期，来自 /api/capabilities） ---------- */

export type GiteaLinks = NonNullable<Capabilities['gitea']>;
export type StoryLinks = NonNullable<Capabilities['story']>;

export type IssueTemplateLinks = Capabilities['issueTemplates'];

let gitea: GiteaLinks | null = null;
let story: StoryLinks | null = null;
/** 提单模板路径（运行期下发）；没拿到 = 用默认值 */
let issueTemplates: IssueTemplateLinks | null = null;

/**
 * capabilities 回来后把站点地址装进来。
 *
 * 树/顶栏/详情都从这里取 —— 同一个地址只存一份，不在几处各写一遍。
 * 没配（null）时相关链接一律降级成纯文本。
 */
export function setRuntimeLinks(
  caps: Pick<Capabilities, 'gitea' | 'story'> &
    Partial<Pick<Capabilities, 'issueTemplates'>>
): void {
  gitea = caps.gitea ?? null;
  story = caps.story ?? null;
  issueTemplates = caps.issueTemplates ?? null;
}

/** 运行期下发的 issue 模板；没拿到（capabilities 还没回来）= null */
export function getIssueTemplates(): IssueTemplateLinks | null {
  return issueTemplates;
}

export function getGitea(): GiteaLinks | null {
  return gitea;
}

export function getStory(): StoryLinks | null {
  return story;
}

/** 一个 issue 的网页地址；没配 Gitea = null。 */
export function giteaIssueUrl(number: number): string | null {
  return gitea ? `${gitea.web}/${gitea.repo}/issues/${number}` : null;
}

/** 本仓库的网页地址；没配 Gitea = null。 */
export function giteaRepoUrl(): string | null {
  return gitea ? `${gitea.web}/${gitea.repo}` : null;
}

/**
 * 一条用户故事的网页地址；没配用户故事系统 = null。
 *
 * 形状是用户故事系统定的：`{网页根}/workspaces/{工作区}/apps/wim/allWorkItems/{标识}`。
 * 标识原样拼在最后（`ABC-1262`）—— 用户故事系统认的就是这个。
 *
 * 网页根末尾多带一个斜杠也认（拼之前先削掉）：配置的人手一抖多打一个 `/`，
 * 链接就成了 `//workspaces`，用户故事系统那边直接 404。
 */
export function userStoryUrl(id: string): string | null {
  if (!story) return null;
  const base = story.web.replace(/\/+$/, '');
  return `${base}/workspaces/${story.workspace}/apps/wim/allWorkItems/${id}`;
}
