/**
 * 服务端拉 Gitea issue（任务表同步的数据源）。
 *
 * 浏览器直读 Gitea 带不了 token、还会被 CORS 挡，所以一律由后端代取；
 * 任务表同步用的是同一套凭据（`OKR_GITEA_SERVER` / `OKR_GITEA_REPO` /
 * `OKR_GITEA_TOKEN`）。没配 token 就抛 `GiteaNotConfiguredError` ——
 * 任务表会保留库里已有的数据，只是这次没更新。
 */

import { config } from '../config.ts';
import {
  parseGiteaIssues,
  type GiteaIssue,
} from '../../shared/giteaIssue.ts';

export class GiteaNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GiteaNotConfiguredError';
  }
}

/**
 * 一页拉多少条。
 *
 * **要多少不代表给多少**：Gitea 把 `limit` 封顶在它的 `MAX_RESPONSE_ITEMS`
 * （默认 50），所以传 100 回来的可能只有 50 条 —— 页数得按**实际回来的条数**算，
 * 不能按这里写的数字算（那样 56 条的仓库只会翻到第 1 页）。
 */
const PAGE_SIZE = 100;

type FetchLike = typeof fetch;

async function fetchPage(page: number, fetchImpl: FetchLike): Promise<{ items: unknown[]; total: number | null }> {
  const qs = new URLSearchParams({
    state: 'all',
    type: 'issues',
    limit: String(PAGE_SIZE),
    page: String(page),
  }).toString();
  const url = `${config.giteaServer}/repos/${config.giteaRepo}/issues?${qs}`;
  const up = await fetchImpl(url, {
    headers: {
      Authorization: `token ${config.giteaToken}`,
      Accept: 'application/json',
    },
  });
  if (!up.ok) {
    throw new Error(`Gitea 返回 HTTP ${up.status}`);
  }
  const items = (await up.json()) as unknown;
  const header = up.headers.get('x-total-count');
  const total = header === null ? null : Number(header);
  return {
    items: Array.isArray(items) ? items : [],
    total: total !== null && Number.isFinite(total) ? total : null,
  };
}

/**
 * 拉全这个仓库的 issue（含已关闭的 —— 关了的也得看得见）。
 *
 * 翻页策略：
 *   - **一页实际有多大**取自第 1 页回来的条数（`effective`）：Gitea 把 `limit`
 *     封顶在 50（见 PAGE_SIZE），按请求的数字算页数会少翻；
 *   - 给了 `X-Total-Count` 就按 `总数 / effective` 算页数；
 *   - 没给（某些反代会吃掉这个头）就翻到某一页不满 `effective` 为止。
 * 中间某一页失败时**不丢已经拿到的**：返回已有的那一部分 + 一条 error，
 * 页面要能看见「这次少了几页」，而不是静默少几条任务。
 */
export async function fetchAllGiteaIssues(
  fetchImpl: FetchLike = fetch
): Promise<{ issues: GiteaIssue[]; errors: string[] }> {
  if (!config.giteaServer || !config.giteaRepo) {
    throw new GiteaNotConfiguredError(
      '服务器没配 OKR_GITEA_SERVER / OKR_GITEA_REPO，无法从 Gitea 同步任务（库里已有的数据照常显示）'
    );
  }
  if (!config.giteaToken) {
    throw new GiteaNotConfiguredError(
      '服务器没配 OKR_GITEA_TOKEN，无法从 Gitea 同步任务（库里已有的数据照常显示）'
    );
  }

  const byNumber = new Map<number, GiteaIssue>();
  const errors: string[] = [];

  const first = await fetchPage(1, fetchImpl);
  const firstParsed = parseGiteaIssues(first.items);
  for (const issue of firstParsed.issues) byNumber.set(issue.number, issue);
  errors.push(...firstParsed.errors);

  // 第 1 页回满（或只少了一点）时，它就是"一页的大小"；空仓库直接收工
  const effective = first.items.length || PAGE_SIZE;
  const pages =
    first.total !== null
      ? Math.ceil(first.total / effective)
      : first.items.length >= effective
        ? Number.POSITIVE_INFINITY
        : 1;

  for (let page = 2; page <= pages; page++) {
    try {
      const next = await fetchPage(page, fetchImpl);
      const parsed = parseGiteaIssues(next.items);
      for (const issue of parsed.issues) byNumber.set(issue.number, issue);
      errors.push(...parsed.errors);
      // 没给总数时：这一页不满，说明翻到底了
      if (first.total === null && next.items.length < effective) break;
    } catch (err) {
      errors.push(`第 ${page} 页没取到：${(err as Error).message}`);
      break;
    }
  }

  return { issues: [...byNumber.values()], errors };
}

/* ------------------------- issue 评论（只写） -------------------------
 * 这里**没有读评论的函数**：详情里不拉评论列表 —— 展开一行就把 Gitea 上那条
 * issue 的全部评论翻一遍，对别人的服务器是白白的压力。要看评论去 Gitea 看。 */

/** issue 上的一条评论（Gitea 上的事实）。 */
export interface GiteaComment {
  id: number;
  /** 显示名（`full_name || login`） */
  author: string;
  avatarUrl: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
}

/** Gitea 明确回了一个非 2xx。`status` 原样带着，路由据此决定回给前端什么。 */
export class GiteaApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GiteaApiError';
  }
}

/** 把 Gitea 的错误响应变成 `GiteaApiError`，带上它自己说的那句话（只取 message）。 */
async function giteaError(up: Response): Promise<GiteaApiError> {
  let detail = '';
  try {
    const text = await up.text();
    const json = JSON.parse(text) as { message?: unknown };
    if (typeof json.message === 'string') detail = json.message.slice(0, 200);
  } catch {
    /* 不是 JSON / 读不出来：只报状态码 */
  }
  return new GiteaApiError(up.status, `Gitea 返回 HTTP ${up.status}${detail ? `：${detail}` : ''}`);
}

function parseComment(raw: unknown): GiteaComment | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== 'number') return null;
  const u = (c.user && typeof c.user === 'object' ? c.user : {}) as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    id: c.id,
    author: str(u.full_name) || str(u.login) || '（已注销的用户）',
    avatarUrl: str(u.avatar_url),
    body: str(c.body),
    createdAt: str(c.created_at),
    updatedAt: str(c.updated_at),
    htmlUrl: str(c.html_url),
  };
}

/**
 * 以 `accessToken` 的主人身份往 issue 上写一条评论。
 *
 * **必须用登录者自己的 token**：用服务端那个管理员 token 写，评论的作者会变成
 * 管理员本人 —— 看起来像是他在说话，不是。
 */
export async function postIssueComment(
  number: number,
  body: string,
  accessToken: string,
  fetchImpl: FetchLike = fetch
): Promise<GiteaComment> {
  if (!config.giteaServer || !config.giteaRepo) {
    throw new GiteaApiError(400, '服务器没配 OKR_GITEA_SERVER / OKR_GITEA_REPO，不能写评论');
  }
  const url = `${config.giteaServer}/repos/${config.giteaRepo}/issues/${number}/comments`;
  const up = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `token ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ body }),
  });
  if (!up.ok) throw await giteaError(up);
  const comment = parseComment(await up.json());
  if (!comment) throw new GiteaApiError(502, 'Gitea 的响应里没有评论');
  return comment;
}
