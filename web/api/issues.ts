/**
 * Gitea issue 目录（运行时去取）。
 *
 * KR 行尾的 `#1` 只是**编号**；编号背后是什么、还开着还是关了，都在 Gitea 上。
 * 这一层把那个仓库的 issue 拉下来做成一张查表用的目录，跟 UserStory.csv 一个位置。
 *
 * **为什么在运行时拉**：issue 的状态一天里会变（开了、关了、又开了），
 * 而 OKR.md 很少变。把它们绑在构建里，等于让慢的那份带着快的那份一起过期。
 *
 * **为什么走后端代取**：浏览器直读 Gitea 的 API 发不出 token（token 若烤进产物
 * 就等于公开了），而且 Gitea 不发 `Access-Control-Allow-Origin`，跨源直读会被 CORS
 * 挡。所以前端只调 `/api/gitea-issues`，后端带着服务端的 token 去取，
 * 响应原样透传（见 server/app.ts）。token 永远不落浏览器。
 */

import {
  parseGiteaIssues,
  type GiteaIssue,
} from '../../shared/giteaIssue.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

export type { GiteaIssue };

export interface IssuesResult {
  /** 键为 issue 编号（字符串） */
  issues: Record<string, GiteaIssue>;
  /** 拉取过程中的问题（某一页失败之类），要让人看见，不能静默丢 */
  errors: string[];
}

/**
 * 向后端要多少条一页（后端照原样传给 Gitea，server/app.ts 的 ISSUE_PAGE_SIZE）。
 *
 * **要多少不代表给多少**：Gitea 把 `limit` 封顶在它的 `MAX_RESPONSE_ITEMS`
 * （默认 50），所以这个仓库 56 条 issue 时第 1 页只回 50 条 —— 页数得按
 * **第 1 页实际回来的条数**算（见 `fetchIssues`），不能按这个数字算。
 */
const PAGE_SIZE = 100;

/**
 * 后端代取接口（token 留在服务端）。
 *
 * 在 `${BASE_URL}api` 前缀下面，跟其它 `/api/*` 一样自包含在挂载前缀里。
 */
const GITEA_ISSUES_PROXY = `${RUNTIME_BASE}api/gitea-issues`;

/**
 * 本地缓存。
 *
 * Gitea 是**别人的**服务器，不该被我们刷。开着关着的状态一分钟里不会变，
 * 所以缓存几分钟是安全的；缓存放在浏览器里（localStorage），刷新页面、
 * 换台机器都各自一份 —— 谁打开谁取一次，TTL 到了才再取。
 *
 * 键带版本号：Gitea 改了字段结构时，旧缓存直接作废（读的时候对不上就当没有）。
 */
const CACHE_KEY = 'okr.gitea.issues.v1';

/** 缓存多久算新鲜 */
const CACHE_TTL_MS = 5 * 60 * 1000;

export interface CachedIssues {
  issues: Record<string, GiteaIssue>;
  /** 取到的那一刻（epoch ms） */
  fetchedAt: number;
}

/** 读缓存；没有、坏了、或者字段对不上，都当没有 */
export function readIssuesCache(): CachedIssues | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as CachedIssues;
    if (!c || typeof c.fetchedAt !== 'number' || !c.issues) return null;
    return c;
  } catch {
    return null;
  }
}

/** 写缓存（写不进去就算了 —— 缓存只是省事，不是功能） */
export function writeIssuesCache(issues: Record<string, GiteaIssue>): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ issues, fetchedAt: Date.now() }));
  } catch {
    /* 隐私模式之类的：没缓存也能用 */
  }
}

/** 缓存还新鲜吗 */
export function isIssuesCacheFresh(c: CachedIssues | null): boolean {
  return !!c && Date.now() - c.fetchedAt < CACHE_TTL_MS;
}

/**
 * 把 Gitea 的 issue JSON 投影成查表用的形状。
 *
 * 投影规则本身在 `shared/giteaIssue.ts` —— 后端同步任务表时用的是同一份，
 * 两边不会对「哪几个字段算数」各说各的。这里只是把数组折成以编号为键的表。
 */
export function parseIssues(json: unknown): {
  issues: Record<string, GiteaIssue>;
  errors: string[];
} {
  const { issues: list, errors } = parseGiteaIssues(json);
  const issues: Record<string, GiteaIssue> = {};
  for (const issue of list) issues[String(issue.number)] = issue;
  return { issues, errors };
}

/** 一次请求一页，顺带把总条数带回来（X-Total-Count） */
async function fetchPage(page: number): Promise<{ items: unknown[]; total: number }> {
  const res = await fetch(`${GITEA_ISSUES_PROXY}?page=${page}`, { cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`取 Gitea issue 失败：后端代理 HTTP ${res.status}`);
  }
  const items = (await res.json()) as unknown[];
  const total = Number(res.headers.get('x-total-count') ?? items.length);
  return { items, total };
}

/**
 * 拉全这个仓库的 issue（含已关闭的 —— 关了的也得看得见，
 * 否则 KR 上挂过又关掉的 issue 会凭空消失）。
 */
export async function fetchIssues(): Promise<IssuesResult> {
  const issues: Record<string, GiteaIssue> = {};
  const errors: string[] = [];
  const first = await fetchPage(1);
  const parsed = parseIssues(first.items);
  Object.assign(issues, parsed.issues);
  errors.push(...parsed.errors);

  // 翻页：X-Total-Count 说了总共多少条，就取到多少条为止。
  // 一页的大小取**第 1 页实际回来的条数** —— Gitea 会把 limit 封顶在 50，
  // 按 PAGE_SIZE 算的话 56 条的仓库只会翻第 1 页，后面 6 条静默丢掉。
  const pageSize = first.items.length || PAGE_SIZE;
  const pages = Math.ceil(first.total / pageSize);
  for (let page = 2; page <= pages; page++) {
    try {
      const next = await fetchPage(page);
      Object.assign(issues, parseIssues(next.items).issues);
    } catch (err) {
      errors.push(`第 ${page} 页没取到：${(err as Error).message}`);
      break;
    }
  }
  return { issues, errors };
}
