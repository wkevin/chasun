/**
 * 地址栏里的「在看哪一屏」：`/okr` 还是 `/task`。
 *
 * 视图写在**路径**上，查询串留给各屏自己的参数：
 *
 *   /okr?o=3-1          画布，指向编号 3-1 的卡
 *   /task?foo=bar       任务表，foo=bar 是任务表自己的参数（以后加）
 *
 * **为什么不写成 `?view=task`**：视图是"哪一页"，参数是"这一页上怎么筛"。
 * 两者混在查询串里，以后任务表加 `?foo=bar` 就得和 `view` 抢位置；
 * 放路径上，查询串整块空出来给各屏用。
 *
 * 页面可能挂在子路径下（`CHASUN_BASE=/okr/`），所以路径一律以运行时前缀打底 ——
 * 写死 `/task` 会把人踢到站点根去。前缀的来源见 `web/runtimeBase.ts`。
 *
 * 纯函数（`readViewFromUrl` / `buildViewUrl`）不碰 window，方便单测；
 * 只有 `currentBase` / `syncViewUrl` 读运行时环境。
 */

import { RUNTIME_BASE } from '../runtimeBase.ts';

/** 两屏的内部名（跟 uiStore 的 AppView 一致） */
export type ViewName = 'canvas' | 'tasks';

/** 内部名 → 地址栏里的那一段 */
export const VIEW_SEGMENTS: Record<ViewName, string> = {
  canvas: 'okr',
  tasks: 'task',
};

/** 挂载前缀一定带结尾斜杠；这里再兜一次，手写调用也不怕 */
function normalizeBase(base: string): string {
  if (!base) return '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** 当前挂在哪（`/` 或 `/okr/`）—— 运行期决定，见 runtimeBase.ts */
export function currentBase(): string {
  return RUNTIME_BASE;
}

/** 去掉挂载前缀，剩下相对路径（不带开头的斜杠） */
function relativePath(pathname: string, base: string): string {
  const b = normalizeBase(base);
  if (b !== '/' && pathname.startsWith(b)) return pathname.slice(b.length);
  return pathname.replace(/^\/+/, '');
}

/**
 * 从 pathname 读出是哪一屏。
 *
 * 读不出（根路径、不认识的第一段）返回 `null` —— 交给调用方回退到上次看的那屏，
 * 而不是硬判成画布。旧链接（只有 `?o=…`、没有视图段）就靠这个回退。
 *
 * `task` / `tasks` 都认：手打的链接不必纠结单复数。
 */
export function readViewFromUrl(pathname: string, base: string): ViewName | null {
  const first = relativePath(pathname, base).split('/')[0]?.toLowerCase();
  if (first === 'task' || first === 'tasks') return 'tasks';
  if (first === 'okr') return 'canvas';
  return null;
}

/**
 * 拼出某一屏的规范地址：`{base}okr` / `{base}task` + 原样的查询串。
 *
 * **查询串不碰**：各屏自己的参数（比如任务表以后的 `foo=bar`）在切屏时原样带着走。
 */
export function buildViewUrl(base: string, search: string, view: ViewName): string {
  return `${normalizeBase(base)}${VIEW_SEGMENTS[view]}${search}`;
}

/**
 * 把当前视图写进地址栏。
 *
 * 跟选中卡片一样用 **replaceState**：切屏不该塞历史记录 —— 后退键是"回上一页"，
 * 不是"在 OKR 和 Task 之间来回翻"。
 */
export function syncViewUrl(view: ViewName): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const next = buildViewUrl(currentBase(), window.location.search, view);
  const current = `${window.location.pathname}${window.location.search}`;
  if (next === current) return;
  window.history.replaceState(window.history.state, '', next);
}
