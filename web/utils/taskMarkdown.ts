/**
 * 任务正文（Gitea issue 的 body）的 markdown 渲染。
 *
 * 详情面板里那格正文以前是 `white-space: pre-wrap` 的纯文本 ——
 * issue 里写的 `**粗体**`、`- 列表`、`# 小标题` 原样带着星号和井号出来，
 * 看着像没排版。这里把它按**内容**画出来：语法标记不出现，结构出现。
 *
 * ## 只认 Gitea 那套常用的几样
 *
 * 标题 / 段落 / 列表（可嵌套、可带勾选框）/ 引用块 / 代码块 / 分隔线 /
 * 行内加粗与公式。表格、图片、脚注这些先不接 —— 任务正文里少见，
 * 接一套 HTML 渲染器（`dangerouslySetInnerHTML` 铺整段）的代价是 XSS 面，
 * 不值得为一个"看得顺眼"开这个口子。
 *
 * **链接不自动变链接**：issue 正文里的网址很多是内网地址，点了也没用；
 * 真要跳转，原始 markdown 里的 `<a>` 也不在解析范围内 —— 保持纯文字。
 *
 * ## 行内：复用画布那一套
 *
 * 加粗 / 公式走 `parseInline`（`utils/inline.ts`）—— 跟 KR 卡面是同一套，
 * 同一个 `**xx**` 在卡面和正文里长得一样；公式也还是 KaTeX。
 *
 * ## 回写
 *
 * 这里只画不改。正文是 Gitea 上的事实，改要走 Gitea（见 TaskListView 的文件头）。
 */

import type { InlineAtom } from './inline.ts';
import { parseInline } from './inline.ts';

/** 列表项：缩进深的挂在前一项底下 */
export interface MdItem {
  /** 行内拆好的最小单位（加粗 / 公式都在里面） */
  atoms: InlineAtom[];
  /** `- [x]` 勾上的 / `- [ ]` 没勾的 / 普通条目 `null` */
  check: boolean | null;
  children: MdItem[];
}

/** 正文块 */
export type MdBlock =
  | { kind: 'heading'; level: number; atoms: InlineAtom[] }
  | { kind: 'para'; atoms: InlineAtom[] }
  | { kind: 'list'; items: MdItem[] }
  | { kind: 'quote'; lines: InlineAtom[][] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'hr' };

/** `# 标题` */
const HEADING = /^(#{1,6})[ \t]+(.*)$/;
/** 分隔线：`---` / `***` / `___`（三个以上，行里没别的） */
const HR = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** 代码围栏：``` 或 ~~~，后面可以跟语言 */
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([\w+-]*)[ \t]*$/;
/** 引用块 */
const QUOTE = /^[ \t]{0,3}>[ \t]?(.*)$/;
/** 列表项：缩进 + `-` / `*` / `+` / `1.` + 内容 */
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
/** 列表项的勾选框 */
const CHECKBOX = /^\[([ xX])\][ \t]+(.*)$/;

/** 缩进 → 层级。两个空格、一个 tab 都算一层（Gitea 两种都认） */
function indentLevel(indent: string): number {
  let width = 0;
  for (const ch of indent) width += ch === '\t' ? 2 : 1;
  return Math.floor(width / 2);
}

/** 行内源码 → 最小单位；`- [x] 做完的` 的勾选框已经摘掉了 */
function lineAtoms(text: string): { atoms: InlineAtom[]; check: boolean | null } {
  const box = CHECKBOX.exec(text);
  if (box) {
    return { atoms: parseInline(box[2]), check: box[1] !== ' ' };
  }
  return { atoms: parseInline(text), check: null };
}

/**
 * 把一串列表行按缩进挂成树。
 *
 * `stack[k]` = 第 k 层要往里放的那串子项。第 k 项自己的 children 要在它
 * 被放进 `stack[k]` **之后**才推上栈 —— 顺序反了会把父项挂到自己身上。
 * 跳层（0 → 4）只算一层，不补空壳：多出来的缩进是手滑，不是意图。
 */
function parseList(lines: Array<{ depth: number; text: string }>): MdItem[] {
  const roots: MdItem[] = [];
  const stack: MdItem[][] = [roots];
  let lastDepth = 0;

  for (const { depth, text } of lines) {
    const { atoms, check } = lineAtoms(text);
    const item: MdItem = { atoms, check, children: [] };

    // 比上一项深：挂到上一项底下；比它浅：退回对应的层
    const target = Math.min(depth, lastDepth + 1);
    while (stack.length > target + 1) stack.pop();
    stack[stack.length - 1].push(item);
    stack.push(item.children);
    lastDepth = target;
  }
  return roots;
}

/**
 * 正文 → 块。
 *
 * 段落按**空行**断；段落里的软换行折成一个空格（markdown 的口径，
 * 不然中文长段落里每一行都会硬断在中间）。
 */
export function parseMarkdownBlocks(src: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i++;
      continue;
    }

    // 代码块：围栏之间的字一个不改（空格、星号都是内容）
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = FENCE.exec(lines[i]);
        if (close && close[1][0] === mark[0] && close[1].length >= mark.length) {
          i++;
          break;
        }
        body.push(lines[i]);
        i++;
      }
      blocks.push({ kind: 'code', lang: fence[2], text: body.join('\n') });
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1].length,
        atoms: parseInline(heading[2].trim()),
      });
      i++;
      continue;
    }

    // 引用块：连续几行 `>` 合成一块，每行单独画（保留原文的换行）
    if (QUOTE.test(line)) {
      const quoted: InlineAtom[][] = [];
      while (i < lines.length) {
        const q = QUOTE.exec(lines[i]);
        if (!q) break;
        quoted.push(parseInline(q[1]));
        i++;
      }
      blocks.push({ kind: 'quote', lines: quoted });
      continue;
    }

    // 列表：连续几行（空行不断列表 —— issue 里条目之间常空一行）
    if (LIST_ITEM.test(line)) {
      const rows: Array<{ depth: number; text: string }> = [];
      while (i < lines.length) {
        const cur = lines[i];
        const item = LIST_ITEM.exec(cur);
        if (item) {
          rows.push({ depth: indentLevel(item[1]), text: item[3] });
          i++;
          continue;
        }
        // 空行后面还跟着列表项：算同一张列表
        if (cur.trim() === '' && i + 1 < lines.length && LIST_ITEM.test(lines[i + 1])) {
          i++;
          continue;
        }
        // 缩进的续行（不是新条目）：接到上一项的文字后面
        if (cur.trim() !== '' && rows.length && /^[ \t]/.test(cur)) {
          rows[rows.length - 1].text += ` ${cur.trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: 'list', items: parseList(rows) });
      continue;
    }

    // 段落：一直吃到空行 / 下一块的开始
    const para: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.trim() === '') break;
      if (
        HEADING.test(cur) ||
        HR.test(cur) ||
        FENCE.test(cur) ||
        QUOTE.test(cur) ||
        LIST_ITEM.test(cur)
      ) {
        break;
      }
      para.push(cur.trim());
      i++;
    }
    blocks.push({ kind: 'para', atoms: parseInline(para.join(' ')) });
  }

  return blocks;
}
