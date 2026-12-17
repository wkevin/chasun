/**
 * 服务端拉 Gitea issue（任务表同步的数据源）。
 *
 * 浏览器直读 Gitea 带不了 token、还会被 CORS 挡，所以一律由后端代取；
 * 任务表同步用的是同一套凭据（`GITEA_SERVER` / `GITEA_REPO` /
 * `GITEA_TOKEN`）。没配 token 就抛 `GiteaNotConfiguredError` ——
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
      '服务器没配 GITEA_SERVER / GITEA_REPO，无法从 Gitea 同步任务（库里已有的数据照常显示）'
    );
  }
  if (!config.giteaToken) {
    throw new GiteaNotConfiguredError(
      '服务器没配 GITEA_TOKEN，无法从 Gitea 同步任务（库里已有的数据照常显示）'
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

/* ------------------------- issue 评论 -------------------------
 * 写：追加一条，用登录者自己的 token。
 * 读：只为评论框的「最新」预览取**最后一条**，不拉列表 —— 展开一行就把 Gitea 上那条
 * issue 的全部评论翻一遍，对别人的服务器是白白的压力。要看完整评论去 Gitea 看。 */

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
    throw new GiteaApiError(400, '服务器没配 GITEA_SERVER / GITEA_REPO，不能写评论');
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

/**
 * 预览取数时，尾部一次取几条。
 *
 * 只要最后一条，但 Gitea 的评论接口按时间**升序**返回、没有倒序参数，所以只能
 * 定位到最后一页。留 3 条是为了跳过可能出现的空正文系统事件（关闭 / 重开之类），
 * 同时把响应压到很小。
 */
const COMMENT_TAIL = 3;

/** 一条原始评论有没有正文（系统事件常常是空正文） */
function hasBody(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const body = (raw as { body?: unknown }).body;
  return typeof body === 'string' && body.trim() !== '';
}

/** 从一页原始评论里取最后一条有正文的；没有就返回 null */
function lastCommentWithBody(items: unknown[]): GiteaComment | null {
  for (let i = items.length - 1; i >= 0; i--) {
    if (!hasBody(items[i])) continue;
    const comment = parseComment(items[i]);
    if (comment) return comment;
  }
  return null;
}

/**
 * 读 issue 的最后一条评论（**只给评论框的「最新」预览用**）。
 *
 * **不是评论列表接口**：只取尾部一页（≤3 条），挑最后一条有正文的。
 * 登录了就传登录者自己的 token（跟写评论同一套权限）；没登录时路由传服务端
 * token —— 评论本来就是可读的，预览不该因为没登录就看不到。
 *
 * 页号优先用本地同步来的 `knownComments` 直接算：通常**一个请求**就够。
 * 本地计数落后于 Gitea 时，`X-Total-Count` 会把它校正过来，再补一个请求。
 * 没有总数头（反代吃掉）就按本地计数取，best-effort —— 不为了一个预览
 * 去逐页翻评论。
 */
export async function fetchLastIssueComment(
  number: number,
  accessToken: string,
  knownComments: number,
  fetchImpl: FetchLike = fetch
): Promise<GiteaComment | null> {
  if (!config.giteaServer || !config.giteaRepo) {
    throw new GiteaApiError(400, '服务器没配 GITEA_SERVER / GITEA_REPO，不能读评论');
  }
  const base = `${config.giteaServer}/repos/${config.giteaRepo}/issues/${number}/comments`;
  const headers = {
    Authorization: `token ${accessToken}`,
    Accept: 'application/json',
  };

  const fetchPage = async (
    page: number
  ): Promise<{ items: unknown[]; total: number | null }> => {
    const qs = new URLSearchParams({
      limit: String(COMMENT_TAIL),
      page: String(page),
    }).toString();
    const up = await fetchImpl(`${base}?${qs}`, { headers });
    if (!up.ok) throw await giteaError(up);
    const json = (await up.json()) as unknown;
    const header = up.headers.get('x-total-count');
    const total = header === null ? NaN : Number(header);
    return {
      items: Array.isArray(json) ? json : [],
      total: Number.isFinite(total) ? total : null,
    };
  };

  const guessPage = Math.max(1, Math.ceil(Math.max(0, knownComments) / COMMENT_TAIL));
  const first = await fetchPage(guessPage);
  if (first.total === 0) return null;
  // 没有总数头、本地又记着 0 条：无法定位尾部，不能把第 1 页最早的几条
  // 当成「最后一条」—— 宁可不显示。
  if (first.total === null && knownComments <= 0) return null;

  // 有总数就以它为准（本地计数可能落后）；没有就信本地计数
  const lastPage =
    first.total === null ? guessPage : Math.max(1, Math.ceil(first.total / COMMENT_TAIL));
  const tail = lastPage === guessPage ? first : await fetchPage(lastPage);

  const picked = lastCommentWithBody(tail.items);
  if (picked) return picked;
  // 这一页全是空的（评论被删 / 全是系统事件）：退一页再找一次
  if (lastPage > 1) return lastCommentWithBody((await fetchPage(lastPage - 1)).items);
  return null;
}
