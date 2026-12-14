/**
 * 后端 API 客户端。
 *
 * 后端统一响应信封 `{ ok, data }` / `{ ok, error }`；
 * 这里把 error 归一成 ApiError，让调用方只需 try/catch 一种异常。
 *
 * 写接口的响应都带一份最新的完整 tree（`data.tree`），服务端在文件锁内
 * 重新读盘算出来的，前端直接 applyTree 即可，不用再 GET 一次。
 */

import type {
  Tree,
  TreeNode,
  KR,
  Capabilities,
  SourceInfo,
  PatchNodeBody,
  PatchKRBody,
  CreateKRBody,
} from '../../shared/types.ts';
import type { AuthInfo } from '../../shared/auth.ts';
import type { GiteaUser } from '../../shared/giteaUser.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

export type { Capabilities, SourceInfo };

/**
 * 接口挂在 base 下面。
 *
 * 部署在根目录时是 `/api/…`，跟以前一模一样；`OKR_BASE=/okr/` 挂到子路径下时
 * 就变成 `/okr/api/…`，整个应用（含接口）自包含在一个前缀里，nginx 那边
 * 也只需要配一段 location，不用担心跟站上别的 `/api` 打架。
 */
const API = `${RUNTIME_BASE}api`;

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** 文件被其它进程占用，前端应提示用户稍后重试 */
  get isLockBusy() {
    return this.code === 'LOCK_BUSY';
  }

  /** 手动同步的冷却期未到：不是故障，按钮该在冷却期里置灰 */
  get isSyncCooldown() {
    return this.code === 'TASK_SYNC_COOLDOWN';
  }

  /** 需要登录（401）。这一阶段还没有接口会返回它，留给下一阶段的授权用。 */
  get isAuthRequired() {
    return this.status === 401 || this.code === 'AUTH_REQUIRED';
  }
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
}

/**
 * 拿不到接口时的说法。
 *
 * 这个页面**没有**本地兜底数据：树是运行时从 OKR.md 解析出来的，写回也要靠
 * server/ 去 writeFile。所以只发静态文件的服务器（`python -m http.server`、
 * 直接双击 index.html）打开时，接口一律 404 —— 报「非 JSON 响应」
 * 只是在说服务器回了个 404 HTML 页面，真正的原因没人说。
 */
function noBackend(url: string): string {
  return (
    `找不到后端接口 ${url}（404）。这个页面需要 server/ 提供读写 OKR.md 的接口，` +
    `不能只用静态服务器打开；请在 canvas/ 下改用 \`npm start\`（单端口 3001，页面和接口同一个源）`
  );
}

/**
 * 统一的请求封装：吃 `{ ok, data }` / `{ ok, error }` 信封，吐 `data`。
 *
 * 任务表（`web/api/tasks.ts`）也走这一份 —— 「非 JSON 响应」「404 = 没有后端」
 * 这些说法只需要有一处。
 */
export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    // GET 不许走任何缓存。
    //
    // **为什么**：刷新页面必须拿到**服务器上此刻的那份** OKR.md。
    // 默认的 GET 缓存策略下，浏览器会拿上次存下来的响应（哪怕服务器已经变了），
    // 于是"刷新了但看到的是旧的"。这个页面的"刷新"就是刷新页面本身，
    // 没有第二个入口 —— 这里就是那个入口的实现，别让它被缓存架空了。
    cache: body === undefined ? 'no-store' : undefined,
  });

  let payload: Envelope<T>;
  try {
    payload = (await res.json()) as Envelope<T>;
  } catch {
    // 404 + 路径在自己的 api 前缀下 + **回的是一页 HTML** = 只有静态文件、没有后端，
    // 直说比报「非 JSON」有用。
    //
    // 为什么要看 content-type：后端的 API 404 一律是 JSON（`fail(...)`），
    // 不是 JSON 的 404 只可能是静态服务器把 index.html 塞了回来。
    // 光看「404 + 路径」会把**旧版后端**的 404 也认成「没有后端」—— 线上前后端
    // 不同步时（新版前端 + 老后端，比如没有单条接口的那版），页面上就会冒出
    // 「找不到后端接口…改用 npm start」，把人引向完全错误的方向。
    const contentType = res.headers.get('content-type') ?? '';
    if (
      res.status === 404 &&
      url.startsWith(`${API}/`) &&
      /text\/html/i.test(contentType)
    ) {
      throw new ApiError('NO_BACKEND', noBackend(url), res.status);
    }
    throw new ApiError('BAD_RESPONSE', `服务器返回了非 JSON 响应 (${res.status})`, res.status);
  }

  if (!payload.ok || payload.data === undefined) {
    throw new ApiError(
      payload.error?.code ?? 'UNKNOWN',
      payload.error?.message ?? `请求失败 (${res.status})`,
      res.status
    );
  }
  return payload.data;
}

/* ----------------- 写接口的响应 ----------------- */

/**
 * `tree` 是服务端在文件锁内重新读盘算出来的完整树，前端直接落盘，
 * 不用再 GET 一次；`source` 是文件刚写完之后的出处（路径 + 修改时间）——
 * 页面靠它说清"你看到的这一版是什么时候的"，写完就能更新，
 * 不用为了刷新这个时间再多发一次请求。
 */
interface MutationResult {
  tree: Tree;
  source?: SourceInfo | null;
}

export const api = {
  /**
   * 服务器能力，以及"这份数据是哪一版"。
   *
   * `readOnly` 是服务器那一层的闸门（`OKR_READONLY=1`）；
   * `canEdit` 是前端据此决定显不显示编辑入口（运行期下发，见 web/config.ts）。
   */
  getCapabilities: (): Promise<Capabilities> =>
    request<Capabilities>('GET', `${API}/capabilities`),

  getTree: () => request<Tree>('GET', `${API}/tree`),

  getNode: (id: string) => request<TreeNode>('GET', `${API}/node/${id}`),

  /* ---- 写操作（服务器只读模式下会 403） ---- */
  patchNode: (id: string, body: PatchNodeBody) =>
    request<MutationResult>('PATCH', `${API}/node/${id}`, body),
  createKR: (nodeId: string, body: CreateKRBody) =>
    request<MutationResult>('POST', `${API}/kr/${nodeId}`, body),
  patchKR: (nodeId: string, krId: string, body: PatchKRBody) =>
    request<MutationResult>('PATCH', `${API}/kr/${nodeId}/${krId}`, body),
  deleteKR: (nodeId: string, krId: string) =>
    request<MutationResult>('DELETE', `${API}/kr/${nodeId}/${krId}`),

  // 备份仍在服务器端每次写盘前自动生成（BACKUP_DIR，保留最近 50 份），
  // `GET /api/backups` + `POST /api/restore` 也都还在 —— 只是界面上没有入口了，
  // 真要还原时走接口即可，所以前端不再包这两个方法。
};

/**
 * 登录相关的接口。
 *
 * 「登录」本身不是 fetch —— 是个跳转（`${BASE_URL}api/auth/login`），由顶栏的
 * AuthControl 直接渲染成链接。cookie 是同源的，请求自动带上，不用 `credentials`。
 */
/**
 * Gitea 相关的查询（不是任务表自己的数据）。
 */
export const giteaApi = {
  /** 搜 Gitea 上真实存在的账号（评论 @ 提及用）。要登录；空查询回空列表。 */
  searchUsers: (q: string): Promise<{ users: GiteaUser[] }> =>
    request<{ users: GiteaUser[] }>('GET', `${API}/gitea/users?q=${encodeURIComponent(q)}`),
};

export const authApi = {
  /** 现在是谁登录的 + 他在 Gitea 里是什么身份 */
  me: (): Promise<AuthInfo> => request<AuthInfo>('GET', `${API}/auth/me`),

  /** 退出（幂等，没登录也 200） */
  logout: (): Promise<{ loggedOut: boolean }> =>
    request<{ loggedOut: boolean }>('POST', `${API}/auth/logout`),
};
