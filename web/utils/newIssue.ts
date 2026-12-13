/**
 * Gitea 上「新建 issue」的模板地址。
 *
 * 提需求 / 提 Bug 都是同一件事：打开仓库的 issue 模板页，让 Gitea 自己把
 * 模板铺进正文。地址只在这儿拼一次 —— 顶栏那两个链接、快捷键 `g r` / `g b`
 * 用的是同一份。
 *
 * **模板文件名可配**：各仓库 `.gitea/ISSUE_TEMPLATE/` 里的文件名未必一样
 * （有人叫 `feature.yml`、有人叫 `需求.yaml`），所以路径由服务器在**运行期**
 * 下发（`OKR_ISSUE_TEMPLATE_REQ` / `OKR_ISSUE_TEMPLATE_BUG`），
 * 下面的默认值只是兜底。某一类配成空 = 没这个模板 → 那个入口不出现。
 */
import { getGitea, getIssueTemplates } from '../config.ts';

/** 提哪一类单 */
export type IssueTemplateKind = 'req' | 'bug';

/** 各仓库的默认模板路径（没下发时用这个） */
export const DEFAULT_ISSUE_TEMPLATES: Record<IssueTemplateKind, string> = {
  req: '.gitea/ISSUE_TEMPLATE/feature-request.yaml',
  bug: '.gitea/ISSUE_TEMPLATE/bug-report.yaml',
};

/**
 * 这一类单的模板路径。
 *
 * - 服务器下发了 = 用它；
 * - 服务器说是 null = **没有这个模板** → 返回 null（调用方把入口藏掉）；
 * - 还没拿到 capabilities = 用默认值。
 */
export function issueTemplate(kind: IssueTemplateKind): string | null {
  const runtime = getIssueTemplates()?.[kind];
  if (runtime === null) return null;
  return runtime || DEFAULT_ISSUE_TEMPLATES[kind];
}

/** 没配 Gitea = null：调用方据此把「提需求 / 提 Bug」藏掉。 */
export function newIssueUrl(kind: IssueTemplateKind): string | null {
  const g = getGitea();
  if (!g) return null;
  const template = issueTemplate(kind);
  if (!template) return null;
  return `${g.web}/${g.repo}/issues/new?template=${encodeURIComponent(template)}`;
}
