/**
 * Tree → 行（Markdown 片段）渲染。
 *
 * 两种用法，边界很清楚：
 * - `renderHeader` / `renderKRLines` —— **内容被改动**时重建那一块（mutations 调用）
 * - `renderNodeLines` —— 组装整节点；结构化单元一律 verbatim 输出自己的 rawLines
 *
 * 渲染覆盖三种"结构化单元"：
 * - header   —— 由 title / status / headerHashes / headerWrap 组合
 * - KR       —— 由 bullet / prefix / text / owner / children 组合
 * - 描述段    —— 整段原样
 */

import type { KR, KRChild, Status, TreeNode, Span } from '../../shared/types.ts';

type Unit = { span: Span; lines: string[] };

/** status → 标题末尾标签；active 为默认态，不加标签 */
export function statusSuffix(status: Status | null): string {
  if (status === 'paused') return '（已暂停）';
  if (status === 'adjusted') return '（已调整）';
  if (status === 'active') return '（已完成）';
  return '';
}

/**
 * 重建标题行：`### 星巧 P 基础版（已暂停）`
 *
 * **不写 displayId。** 编号只在内存里按结构算（`node.id` / `displayId`），不落盘：
 * 层级已经由 `#` 的个数表达了，再写一遍 `O1-1-1` 就是同一信息存两份 ——
 * 而且会骗人，`### O1-1` 和 `### O1-2` 靠编号才能看出是兄弟，
 * 去掉编号后顺序完全由文件里的排列决定。
 * 旧文件（标题里还带编号）进来时，`stripDisplayId` 会把编号摘掉，
 * 于是任何一次编辑都会顺手完成迁移。
 */
export function renderHeader(node: TreeNode): string {
  const inner = node.title;
  const wrapped = node.headerWrap ? `${node.headerWrap}${inner}${node.headerWrap}` : inner;
  return `${node.headerHashes} ${wrapped}${statusSuffix(node.status)}`;
}

/**
 * 重建 KR 主行：`1. 文本`（新格式）/ `- __KR2__ 文本 ——张三`（老格式）
 *
 * 列表标记按原样保留：新文件的 `1.` 不回退成 `- __KR1__`，老文件的也不被升级。
 * 行末的关联标记（`#ABC-1292` / `#1`）挂在最外面（`linkRaw` 原样带出）——
 * 与 parser 的拆解次序 `splitKRTail` 相反着配对，两边任何一边改了都会在
 * roundtrip 测试里暴露。
 */
export function renderKRMainLine(kr: KR): string {
  const head = `${kr.indent}${kr.bullet || '-'}${kr.prefix ? ` ${kr.prefix}` : ''}`;
  let line = kr.text ? `${head} ${kr.text}` : head;
  if (kr.owner) line += `${kr.ownerSep}${kr.owner}`;
  if (kr.linkRaw) line += kr.linkRaw;
  return line;
}

/**
 * 重建子项行（含更深一层的子项）。
 *
 * 缩进取**每个子项自己的** `indent`，不是 KR 的 `childIndent` ——
 * 同一层里不同子项的缩进可能不一样（原文就是这么写的，
 * 比如顶格的 `- PHand` 和缩进三格的 `- 规格`），按各自的写回去才不会改样。
 *
 * 层级是数据里的（parser 按缩进算出来的），这里只是照着写回去。
 */
function renderChildLines(children: KRChild[]): string[] {
  const out: string[] = [];
  for (const c of children) {
    out.push(`${c.indent}${c.bullet || '-'} ${c.text}`);
    if (c.children?.length) out.push(...renderChildLines(c.children));
  }
  return out;
}

/**
 * 重建 KR 整块（主行 + 子项行）。
 *
 * 未改动时不用它——`renderNodeLines` verbatim 输出 `kr.rawLines`，子项与主行之间的
 * 空行会原样保留。改动后按结构重排，块会变成连续的若干行。
 */
export function renderKRLines(kr: KR): string[] {
  return [renderKRMainLine(kr), ...renderChildLines(kr.children)];
}

/** 描述段渲染：整段原样输出 */
export function renderDescriptionLines(text: string): string[] {
  return text.split('\n');
}

/**
 * 依据 span 把节点的"骨架行"与"结构化单元"拼回完整行序列。
 *
 * **结构化单元一律 verbatim 输出自己的 rawLines** —— 未改动的 KR/描述段就是这样
 * 保持字节级一致的。改动过的单元，mutations 已经把新内容写进 rawLines
 * （见 `replaceUnitLines`），这里不需要再重新生成。
 */
export function renderNodeLines(node: TreeNode): string[] {
  const units: Unit[] = [
    ...node.descriptions.map((d) => ({ span: d.span, lines: d.rawLines })),
    ...node.krs.map((k) => ({ span: k.span, lines: k.rawLines })),
  ].sort((a, b) => a.span[0] - b.span[0]);

  const out: string[] = [];
  let cursor = 0;
  for (const u of units) {
    if (u.span[0] < cursor) continue; // span 异常时跳过，不破坏输出
    out.push(...node.rawLines.slice(cursor, u.span[0]));
    out.push(...u.lines);
    cursor = Math.max(cursor, u.span[1]);
  }
  out.push(...node.rawLines.slice(cursor));
  return out;
}

/**
 * 重排编号：按各 KR 原来的写法产出新的编号串。
 * 有序列表 `3.` → `2.`；老格式 `__KR1__` / `KR4` / `__KR1` 保持各自的壳。
 */
export function nextPrefix(oldPrefix: string, index: number): string {
  if (oldPrefix.startsWith('__') && oldPrefix.endsWith('__')) return `__KR${index}__`;
  if (oldPrefix.startsWith('__')) return `__KR${index}`;
  if (oldPrefix.startsWith('KR')) return `KR${index}`;
  return oldPrefix;
}

/** 有序列表标记重排：`3.` → `2.`、`2)` → `1)`；无序标记原样返回 */
export function nextBullet(oldBullet: string, index: number): string {
  const m = oldBullet.match(/^(\d+)([.)])$/);
  return m ? `${index}${m[2]}` : oldBullet;
}