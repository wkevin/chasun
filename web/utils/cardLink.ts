/**
 * URL 里带卡片编号 —— 分享链接的底层。
 *
 * 形式：`?o=3-1`。参数名 `o`，值是卡片的编号去掉开头的 `O`（displayId `O3-1` → `3-1`）。
 *
 * **为什么用编号而不是内部 id**（内部 id 长这样 `o_2_0`）：编号在详情面板里就写着
 * （EditPanel.tsx），人能看见、能照着打、能互相念叨；内部 id 只有程序看得懂。
 *
 * ⚠️ **编号是按结构算出来的，不是持久标识**（server/domain/parser.ts 的
 * buildDisplayId）：在上面插一张卡，后面所有卡的编号都挪位 —— 老链接会指到别的卡，
 * 或者指空。内部 id 同样按结构算，一样会挪。node.aliases 救不了：它只在
 * moveNode(renumber: true) 时填，而且从不落盘（每次请求都重新 parse）。
 * 要一个不会烂的标识，得往 OKR.md 里写持久锚点 —— 那是另一件事。
 *
 * 纯函数为主：只有 syncUrlToSelection 碰 location/history（vitest 跑在 node 环境，
 * 没有 window，所以那部分拆出去）。
 */

import type { Tree, TreeNode } from '../../shared/types.ts';

/** URL 里带卡片编号的参数名 */
export const CARD_PARAM = 'o';

/**
 * 刚改掉的旧参数名。
 *
 * 读的时候还认它（已经发出去的链接别作废），写的时候不再写。
 */
const LEGACY_CARD_PARAM = 'c';

/**
 * 编号去掉开头的 `O`（`O3-1` → `3-1`）—— URL 里写的是这个短写法。
 *
 * 只去掉**开头那个** O：`O1-2-3` → `1-2-3`，中间的 `-` 一个不动。
 * 大小写都认（手打的链接 `o3-1` 也得能落地）。
 */
export function shortRef(displayId: string): string {
  return displayId.replace(/^O/i, '');
}

/**
 * 从查询串里取出卡片编号。
 *
 * 认 `?o=3-1`；也还认旧写法 `?c=O3-1`（已经发出去的链接别作废）。
 * 参数值为空当作没有。
 */
export function readCardRef(search: string): string | null {
  const params = new URLSearchParams(search);
  const raw = params.get(CARD_PARAM) ?? params.get(LEGACY_CARD_PARAM);
  const ref = raw?.trim();
  return ref ? ref : null;
}

/**
 * 拼出新的页面 URL：换掉 `o` 这一个键，其余参数原样留着。
 *
 * **pathname 原样保留** —— 页面可能挂在 `/okr/` 下面，写死路径会把它踢到站点根去。
 * ref 为 null → 删掉这个参数（没有别的参数时干脆连问号都不留）。
 */
export function buildCardUrl(pathname: string, search: string, ref: string | null): string {
  const params = new URLSearchParams(search);
  // 旧参数名不再写，但清掉 —— 别让两个参数同时挂在地址栏上
  params.delete(LEGACY_CARD_PARAM);
  if (ref) params.set(CARD_PARAM, shortRef(ref));
  else params.delete(CARD_PARAM);
  const q = params.toString();
  return q ? `${pathname}?${q}` : pathname;
}

/**
 * 按编号找节点。
 *
 * 先按内部 id 查（`o_2_0`），再按编号扫一遍 —— **两边都去掉开头的 O 再比**
 * （`3-1` / `O3-1` / `o3-1` 都认：URL 里写的是短写法，详情面板上写的是全的，
 * 手打的链接大小写还常常对不上）。
 */
export function findNodeByRef(tree: Tree | null | undefined, ref: string): TreeNode | null {
  if (!tree || !ref) return null;
  // 内部 id 原样认（o_2_0 这种不能去 O：去了就成 _2_0 了）
  const byId = tree.nodes[ref];
  if (byId) return byId;
  const want = shortRef(ref.trim()).toLowerCase();
  for (const id of Object.keys(tree.nodes)) {
    const n = tree.nodes[id];
    if (n && shortRef(n.displayId).toLowerCase() === want) return n;
  }
  return null;
}

/**
 * 把当前选中的卡片写进地址栏。
 *
 * 用 **replaceState** 而不是 pushState：点一次卡不该塞一条历史记录 ——
 * 后退键是"回到上一个页面"，不是"回到上一张卡"。
 *
 * ref 为 null → 把参数删掉（地址栏回到"没指向任何卡"）。
 */
export function syncUrlToSelection(ref: string | null): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const next = buildCardUrl(window.location.pathname, window.location.search, ref);
  const current = `${window.location.pathname}${window.location.search}`;
  if (next === current) return;
  window.history.replaceState(window.history.state, '', next);
}
