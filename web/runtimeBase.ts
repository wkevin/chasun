/**
 * 运行时挂载前缀（`CHASUN_BASE`）。
 *
 * 构建产物用的是**相对 base**（`base: './'`），所以同一份 `dist/web` 可以挂在
 * 任意子路径下：服务端发 `index.html` 时把 `<base href>` 和
 * `window.__OKR_BASE__` 一起注入，这里优先读注入值。换路径不用重新构建。
 *
 * 没有注入的场景：nginx 直接把 `dist/web` 当静态目录发（见
 * doc/deployment.md 的第 2 节）。这时从当前地址推前缀 —— 视图写在路径上
 * （`/chasun/task`），去掉第一段视图名就是挂载前缀。
 *
 * 开发模式（Vite）走 `import.meta.env.BASE_URL`，它由启动时的 `CHASUN_BASE` 决定，
 * 和 vite.config.ts 的代理前缀保持一致。
 */

declare global {
  interface Window {
    __OKR_BASE__?: string;
  }
}

/** 结尾斜杠一律补上：后面是直接拼 `api`、文件名，少了就成了 `/okrapi` */
export function normalizeBase(raw: string | undefined): string {
  const base = (raw ?? '/').trim();
  if (!base || base === '/') return '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** 地址栏里的视图段（和 utils/viewUrl.ts 的 VIEW_SEGMENTS 一致） */
const VIEW_SEGMENTS = new Set(['okr', 'task', 'tasks']);

/**
 * 没注入时从地址推前缀。
 *
 *   `/chasun/task?x` → `/chasun/`
 *   `/task`          → `/`
 *   `/chasun/`       → `/chasun/`
 */
export function deriveBaseFromLocation(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  // 视图段一定在**最后**（`{base}okr` / `{base}task`）—— 前缀本身可能就叫
  // `/okr/`，所以只能看最后一段，不能找第一次出现
  const last = segments[segments.length - 1]?.toLowerCase();
  if (last && VIEW_SEGMENTS.has(last)) {
    const prefix = segments.slice(0, -1).join('/');
    return normalizeBase(prefix ? `/${prefix}/` : '/');
  }
  // 不在视图路由上（例如刚打开 `/chasun/`）：去掉最后一段就是目录
  return normalizeBase(pathname.replace(/[^/]*$/, ''));
}

function resolveBase(): string {
  if (typeof window !== 'undefined' && window.__OKR_BASE__) {
    return normalizeBase(window.__OKR_BASE__);
  }
  const viteBase = import.meta.env.BASE_URL as string | undefined;
  // 构建产物是相对 base（`./`），信息量为零 —— 改从地址推
  if (!viteBase || viteBase === './') {
    if (typeof window !== 'undefined') return deriveBaseFromLocation(window.location.pathname);
    return '/';
  }
  return normalizeBase(viteBase);
}

/** 当前挂载前缀，一定带结尾斜杠（`/` 或 `/chasun/`） */
export const RUNTIME_BASE = resolveBase();
