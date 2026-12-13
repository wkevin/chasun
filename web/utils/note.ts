/**
 * 备注（描述段）的解析与回写。
 *
 * OKR.md 里每个 O 下面的 `>` 引用块是**备注** —— 补充说明，不是这个 O 的结论。
 * 在 markdown 里它是引用块，画到界面上就不该再露出 `>` 标记：那是 markdown 的
 * 语法，不是内容。所以这里把引用块的语法剥掉、把结构（标题 / 列表 / 段落）
 * 拆出来，界面照着画。
 *
 * 两个方向：
 *   - **读**：`parseNote(raw)` → label + 正文块，界面照着画
 *   - **写**：`noteToRaw(...)` → 补回 `> ` 标记，还原成源文件里的样子
 *
 * 回写必须**逐字节**还原：备注不是重点，但改一个字的备注不该把整份
 * OKR.md 的格式搅乱（roundtrip 测试守着这条）。
 *
 * 两种段落的差别只在「小标题怎么写」：
 *   - 引用块：`> 关键原则：` —— 裸标签，没有加粗壳
 *   - 普通段：`__本周期聚焦__：` —— 加粗壳（老格式 `__` / 新格式 `**`）
 * 其余（列表、嵌套、段落行）两边一样。
 */

import type { HeaderWrap } from '../../shared/types.ts';

/** 引用块的行首标记：`>` 加一个可选空格 */
const QUOTE_MARK = /^>[ \t]?/;

/** 引用块里的小标题行：整行就是「短标签 + 冒号」 */
const LABEL_LINE = /^(.{1,30}?)([：:])$/;

/** 普通段的小标题行：`__标签__：` / `**标签**：`（老格式 `__`，新格式 `**`） */
const BOLD_LABEL = /^(__|\*\*)([^_*：:\n]{1,30})\1[ \t]*([：:])[ \t]*/;

/** 列表项：缩进 + `-` / `*` / `+` + 内容 */
const LIST_ITEM = /^([ \t]*)[-*+][ \t]+(.*)$/;

/** 列表项的嵌套层级 */
export interface NoteItem {
  text: string;
  children: NoteItem[];
}

/** 正文块：一行字，或者一串列表项 */
export type NoteBlock =
  | { kind: 'line'; text: string }
  | { kind: 'list'; items: NoteItem[] };

export interface Note {
  /** 整段是不是 markdown 引用块 */
  quote: boolean;
  /** 小标题（展示用）：引用块取首行的裸标签，普通段取加粗标签 */
  label: string;
  /** 小标题与正文之间的分隔符（引用块保留原文的 `：` / `:`，普通段恒为 `：`） */
  sep: string;
  /** 加粗壳（普通段用；引用块没有壳，恒为 `''`） */
  wrap: HeaderWrap;
  /** 编辑用的正文：小标题已经摘出去，引用块的 `>` 也去掉了 */
  body: string;
  /** 展示用的正文块 */
  blocks: NoteBlock[];
}

/**
 * 整段是不是引用块。
 *
 * 判据：**每个非空行都以 `>` 开头**。半引用半正文（有些行有 `>`、有些没有）
 * 不算引用块 —— 那多半是手滑少写了一个 `>`，当正文原样显示更保险。
 */
function isQuote(lines: readonly string[]): boolean {
  let saw = false;
  for (const line of lines) {
    if (line.trim() === '') continue;
    if (!line.startsWith('>')) return false;
    saw = true;
  }
  return saw;
}

/** 摘掉行首的 `>` 标记（连同一个空格），留下引用块里的内容 */
function stripQuote(line: string): string {
  return line.replace(QUOTE_MARK, '');
}

/**
 * 把一段 raw 拆成「小标题 + 正文块」。
 *
 * 小标题有两种认法，按段落类型选：
 *   - 引用块：首行整行就是 `标签：`（短标签，无加粗壳）
 *   - 普通段：首行是 `__标签__：` / `**标签**：`（有加粗壳）
 *
 * 认不出来就没有小标题 —— 内容一行都不改，只是少了层包装。
 */
export function parseNote(raw: string): Note {
  const lines = raw.split('\n');
  const quote = isQuote(lines);
  const inner = quote ? lines.map(stripQuote) : lines;

  let label = '';
  let sep = '：';
  let wrap: HeaderWrap = '';
  let rest = inner;

  if (quote) {
    const m = (inner[0] ?? '').trim().match(LABEL_LINE);
    if (m) {
      label = m[1].trim();
      sep = m[2];
      rest = inner.slice(1);
    }
  } else {
    const m = (inner[0] ?? '').match(BOLD_LABEL);
    if (m) {
      label = m[2].trim();
      sep = m[3];
      wrap = m[1] as HeaderWrap;
      rest = [inner[0].slice(m[0].length), ...inner.slice(1)];
    }
  }

  return {
    quote,
    label,
    sep,
    wrap,
    body: rest.join('\n'),
    blocks: parseBlocks(rest),
  };
}

/**
 * 正文行 → 展示块。
 *
 * 规则很简单，跟 markdown 一致：
 *   - 连续的列表项合成一块列表，缩进深的挂到前一项底下
 *   - 空行把两块隔开
 *   - 其余每行自成一「行」
 *
 * 每行自成一「行」而不是合成一段：这些备注的行都是并列的条目
 * （一行一个版本号、一行一条规格），挤成一段反而看不出有几条。
 */
function parseBlocks(lines: readonly string[]): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const { items, next } = parseList(lines, i);
      blocks.push({ kind: 'list', items });
      i = next;
      continue;
    }
    blocks.push({ kind: 'line', text: line.trim() });
    i++;
  }
  return blocks;
}

/**
 * 从 start 开始收一串列表项，按缩进挂出层级。
 *
 * 层级用栈维护：缩进变浅就往上退一层，变深就挂进上一层。
 * 跟 parser 处理 KR 子项是同一个思路 —— 缩进是**数据里的**层级，
 * 这里只是照着显示。
 */
function parseList(lines: readonly string[], start: number): { items: NoteItem[]; next: number } {
  const items: NoteItem[] = [];
  // 栈顶是「当前该往哪一层塞」的容器
  const stack: { indent: number; list: NoteItem[] }[] = [{ indent: -1, list: items }];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(LIST_ITEM);
    if (!m) break;
    const indent = m[1].length;
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const item: NoteItem = { text: m[2].trim(), children: [] };
    stack[stack.length - 1].list.push(item);
    stack.push({ indent, list: item.children });
    i++;
  }
  return { items, next: i };
}

/** 编辑草稿 → 源文件里那段 raw */
export interface NoteDraft {
  label: string;
  body: string;
  wrap: HeaderWrap;
  quote: boolean;
  sep: string;
}

/**
 * 把编辑后的内容还原成 raw。
 *
 * 引用块：每一行补回 `>` 标记（小标题那行也在内）。
 * 空行补成裸 `>` —— 源文件里就是这么写的（`>` 后面一个空格都没有）。
 * 普通段：小标题按原来的加粗壳拼回去。
 */
export function noteToRaw(d: NoteDraft): string {
  if (d.quote) {
    const lines: string[] = [];
    if (d.label) lines.push(`${d.label}${d.sep || '：'}`);
    if (d.body) lines.push(...d.body.split('\n'));
    return lines.map(quoteLine).join('\n');
  }
  if (!d.label) return d.body;
  const wrap = d.wrap || '**';
  return `${wrap}${d.label}${wrap}：${d.body}`;
}

/** 给一行补回引用块的 `>` 标记 */
function quoteLine(line: string): string {
  if (line === '') return '>';
  // 用户自己写了 `>`：别再套一层
  if (line.startsWith('>')) return line;
  return `> ${line}`;
}
