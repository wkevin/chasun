/**
 * KR 正文里的行内标记：**粗体** 与 $公式$。
 *
 * OKR.md 里两种都有：`**软件方案设计合理**`、`代码复用率 $\ge 80\%$`。
 * 以前卡面只是把标记删掉（stripEmphasis）：粗体看不出来，
 * 公式更是原样躺着 `$...$`。这里把它们还原成真正的排版。
 *
 * ## 什么算公式
 *
 * `$…$` 里的东西 **KaTeX 能解析**才算公式。解析不了的（`成本 $500 和$600 万`
 * 这种）原样当普通文字 —— 宁可不渲染，也不能把用户的正文改掉。
 *
 * ## 为什么公式用 MathML，而不是 KaTeX 的 HTML 输出
 *
 * KaTeX 默认输出 HTML + 一份 katex.css + 60 个字体文件（1.2MB），
 * 而且那份 css 把行高顶到 1.21em（实测 18px）—— 卡面的行数预算按
 * 19.5px/行算的，一改就得连着改整套量尺。用 `output: 'mathml'`：
 *
 *   - 浏览器自己排版（Chrome 109+ / Firefox / Safari 17+），**零 CSS、零字体**
 *   - 行高跟普通文字一模一样（实测卡面 20px = 普通文字 20px），量尺不用动
 *   - 没有 webfont 要等 → 量尺量到的就是卡面画出来的，不会有"字体还没到、
 *     宽度先算错"的漂移
 *
 * ## 卡面和量尺必须是同一份
 *
 * 正文拆成**块**（一段普通字 / 一段粗体 / 一个公式），卡面（components/InlineRich.tsx）
 * 和离屏量尺（utils/krFit.ts）都从这份块出发：量尺量的是"画出来多宽"，
 * 两边必须是同一份代码，否则卡面的行数预算就算错了。
 *
 * ## 安全
 *
 * 正文和公式里的**字**都由 React 自己转义（`{text}`），不进 HTML。
 * 只有公式那一小段是 HTML —— 那是 KaTeX 自己的输出，它把用户输入转义成实体
 * （`<` → `&lt;`，`&` → `&amp;`），实测没有可注入的标签或事件属性
 * （见 tests/inline.test.ts）。
 */

import { renderToString } from 'katex';

/**
 * 正文的最小单位。
 *
 * 文字按**字符**切：卡面要按宽度裁正文，切点得能落在任意字符上。
 * 公式是**整体**：公式不能从中间切开（切开就是坏公式），所以它是一个原子。
 */
export type InlineAtom =
  | { kind: 'char'; ch: string; strong: boolean }
  | { kind: 'math'; tex: string };

/**
 * 排好版的一段。
 *
 * 卡面和量尺都从这儿出发 —— 这是"两边画的是同一份"的保证。
 */
export type InlineBlock =
  | { kind: 'text'; strong: boolean; text: string }
  | { kind: 'math'; tex: string };

/**
 * 找粗体的收尾标记。
 *
 * 与旧的 `\*\*(.+?)\*\*` 一致：内容至少一个字符、不跨行。
 * 找不到就返回 -1（这段不是粗体，按普通文字处理）。
 */
function findStrongEnd(src: string, from: number, marker: string): number {
  let at = src.indexOf(marker, from);
  while (at >= 0) {
    const content = src.slice(from, at);
    if (content.length > 0 && !content.includes('\n')) return at;
    at = src.indexOf(marker, at + 1);
  }
  return -1;
}

/**
 * 找公式的收尾 `$`。
 *
 * 行内公式的规矩：开头的 `$` 后面不能是空格，收尾的 `$` 前面不能是空格，
 * 中间不能有换行。另外 `$$…$$` 是行间公式，这里不认（KR 正文里用不上）。
 *
 * 找不到就返回 -1（这个 `$` 是普通字符）。
 */
function findMathEnd(src: string, start: number): number {
  for (let j = start + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\n') return -1;
    if (ch !== '$') continue;
    const inner = src.slice(start + 1, j);
    if (inner.length === 0) continue;
    if (/^\s/.test(inner) || /\s$/.test(inner)) continue;
    // 收尾的 `$` 后面还有一个 `$` → 这是 `$$…$$`，行间公式，不认
    if (src[j + 1] === '$') return -1;
    return j;
  }
  return -1;
}

/**
 * 从 KaTeX 的输出里取出**呈现式** MathML。
 *
 * KaTeX 给的是 `<span class="katex"><math><semantics><mrow>…</mrow>
 * <annotation>LaTeX 源码</annotation></semantics></math></span>`。
 *
 * 三处要动：
 *   - 外层 `<span class="katex">` —— 那份 css 是给 HTML 输出用的（`display:block`、
 *     `font:1.21em`），引进来会把行高顶到 18px，卡面的行数预算就废了 → 去掉。
 *   - `<semantics>` —— 只剩呈现式 MathML，语义一样，浏览器照样排。
 *   - `<annotation>` —— 装的是 LaTeX 源码。它在 DOM 的 textContent 里，
 *     复制粘贴会连源码一起带走 → 去掉。
 */
function toPresentationMathMl(raw: string): string {
  const start = raw.indexOf('<math');
  const end = raw.lastIndexOf('</math>');
  if (start < 0 || end < 0) return '';
  return raw
    .slice(start, end + 7)
    .replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, '')
    .replace(/<semantics>/g, '')
    .replace(/<\/semantics>/g, '');
}

/** HTML 实体解码（取公式的可见文字时用） */
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

function safeCodePoint(n: number): string {
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
}

/** 公式渲染出来给人看的那串字（"≥80%" / "1∼20N"） */
function mathPlainText(mathMl: string): string {
  return decodeEntities(mathMl.replace(/<[^>]*>/g, ''));
}

/** 一个公式的两种形态：画出来的 HTML + 看得见的文字 */
interface MathForm {
  /** 画出来的 HTML */
  html: string;
  /** 看得见的文字 */
  plain: string;
  /** KaTeX 解析成功了吗 */
  ok: boolean;
}

/** 公式渲染结果按 tex 缓存（同一个公式在树上可能反复出现） */
const mathCache = new Map<string, MathForm>();

/**
 * 公式 → HTML + 可见文字。
 *
 * 解析不了的时候（`\badcmd` 这种）**不吞掉它**：当成普通文字原样留着。
 * 用户看得见自己写错了什么，比一片空白强。
 *
 * `strict: 'error'` 是关键：默认 KaTeX 允许中文出现在数学模式里（只警告），
 * 那 `成本 $500 和$600 万` 会被当成一个公式，"和" 被吃掉。
 * 严格模式下它直接报错 → 这段当普通文字 → 用户的正文一个字都不改。
 */
function renderMath(tex: string): MathForm {
  const hit = mathCache.get(tex);
  if (hit) return hit;

  let form: MathForm;
  try {
    const raw = renderToString(tex, {
      output: 'mathml',
      throwOnError: true,
      strict: 'error',
    });
    const mathMl = toPresentationMathMl(raw);
    form = { html: mathMl, plain: mathPlainText(mathMl), ok: true };
  } catch {
    form = { html: '', plain: tex, ok: false };
  }
  mathCache.set(tex, form);
  return form;
}

/**
 * 把 KR 正文切成最小单位。
 *
 * `$…$` 里 KaTeX 解析得了才算公式；解析不了的当普通文字（`$` 也是普通字符）。
 */
export function parseInline(src: string): InlineAtom[] {
  const atoms: InlineAtom[] = [];
  let buf = '';
  let i = 0;

  const flush = () => {
    for (const ch of buf) atoms.push({ kind: 'char', ch, strong: false });
    buf = '';
  };

  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === '**' || two === '__') {
      const end = findStrongEnd(src, i + 2, two);
      if (end > 0) {
        flush();
        for (const ch of src.slice(i + 2, end)) atoms.push({ kind: 'char', ch, strong: true });
        i = end + 2;
        continue;
      }
    }
    if (src[i] === '$') {
      const end = findMathEnd(src, i);
      if (end > 0) {
        const tex = src.slice(i + 1, end);
        if (renderMath(tex).ok) {
          flush();
          atoms.push({ kind: 'math', tex });
          i = end + 1;
          continue;
        }
      }
    }
    buf += src[i];
    i += 1;
  }
  flush();
  return atoms;
}

/**
 * 把最小单位合成**块**：一段普通字、一段粗体、一个公式。
 *
 * 卡面和量尺都从块出发（见 utils/krFit.ts）—— 量尺量的是"画出来多宽"，
 * 两边必须是同一份，否则卡面的行数预算就算错了。
 */
export function inlineBlocks(atoms: InlineAtom[]): InlineBlock[] {
  const blocks: InlineBlock[] = [];
  for (const atom of atoms) {
    if (atom.kind === 'math') {
      blocks.push({ kind: 'math', tex: atom.tex });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last && last.kind === 'text' && last.strong === atom.strong) {
      last.text += atom.ch;
    } else {
      blocks.push({ kind: 'text', strong: atom.strong, text: atom.ch });
    }
  }
  return blocks;
}

/**
 * 一个块**画出来**的那串字（公式是渲染后的样子，不是源码）。
 */
export function blockPlainText(block: InlineBlock): string {
  if (block.kind === 'text') return block.text;
  return renderMath(block.tex).plain;
}

/**
 * 正文摊平成纯文本（**画出来**的样子，搜索用）。
 */
export function atomsPlain(atoms: InlineAtom[]): string {
  let out = '';
  for (const block of inlineBlocks(atoms)) out += blockPlainText(block);
  return out;
}

/** 正文（源码）→ 纯文本（画出来的样子） */
export function inlinePlain(src: string): string {
  return atomsPlain(parseInline(src));
}

/**
 * 公式 → HTML（只有公式这一小段是 HTML）。
 *
 * KaTeX 自己把用户输入转义成实体了，所以这段可以安全地插进 DOM。
 */
export function mathHtml(tex: string): string {
  return renderMath(tex).html;
}

/**
 * 搜索词在文本里的位置（不重叠，从左到右，大小写不敏感）。
 *
 * 搜索和画高亮用的是同一套判定 —— 见 utils/highlight.ts 的 splitHighlight。
 */
export function hitRanges(text: string, term: string): Array<[number, number]> {
  const needle = term.trim();
  if (!needle) return [];
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  for (;;) {
    const at = lower.indexOf(n, cursor);
    if (at === -1) break;
    ranges.push([at, at + needle.length]);
    cursor = at + needle.length;
  }
  return ranges;
}

/**
 * 正文的缓存键。
 *
 * 同样的纯文本可能有不同的排版（`**a**` 与 `a` 宽度不同），
 * 所以键里要带上粗体/公式的区分。
 */
export function atomsKey(atoms: InlineAtom[]): string {
  let key = '';
  for (const atom of atoms) {
    if (atom.kind === 'math') key += `\u0001$${atom.tex}`;
    else key += `\u0001${atom.strong ? '*' : ''}${atom.ch}`;
  }
  return key;
}

/**
 * 正文的长度护栏（按**源文**算，跟旧的 `truncate(body, KR_TEXT_LIMIT)` 一致）。
 *
 * 超了就截断并补一个「…」。
 */
export function truncateAtoms(atoms: InlineAtom[], max: number): InlineAtom[] {
  const out: InlineAtom[] = [];
  let len = 0;
  for (const atom of atoms) {
    const size = atom.kind === 'char' ? 1 : atom.tex.length + 2;
    if (len + size > max) break;
    out.push(atom);
    len += size;
  }
  if (out.length === atoms.length) return atoms;
  out.push({ kind: 'char', ch: '…', strong: false });
  return out;
}
