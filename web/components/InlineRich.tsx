/**
 * KR 正文的排版：**粗体** 与 $公式$。
 *
 * 正文先由 `utils/inline.ts` 拆成**块**（一段普通字 / 一段粗体 / 一个公式），
 * 这里把块画出来；离屏量尺（`utils/krFit.ts`）也从同一份块出发。
 *
 * 两边必须是同一份 —— 量尺量的是"画出来多宽"，量错了卡面的行数预算就错了
 * （见 utils/krFit.ts 的文件头）。
 *
 * ## 搜索高亮
 *
 * 命中的位置是在**画出来的那串字**上找的（公式是 `≥80%`，不是 `\ge 80\%`）——
 * 跟搜索本身用的是同一份文本（utils/highlight.ts 的 krHaystack），
 * 所以"搜到了"和"看得见高亮"永远是一回事。
 *
 * ## 为什么只有公式那一小段是 HTML
 *
 * 正文和公式里的**字**都走 React 的 `{text}`，React 自己转义，不进 HTML。
 * 只有公式是 HTML —— 那是 KaTeX 自己的输出，它把用户输入转义成实体了
 * （`<` → `&lt;`，`&` → `&amp;`），实测没有可注入的标签或事件属性
 * （见 utils/inline.test.ts）。
 */

import { Fragment, type ReactNode } from 'react';
import {
  blockPlainText,
  hitRanges,
  inlineBlocks,
  mathHtml,
  parseInline,
  type InlineAtom,
  type InlineBlock,
} from '../utils/inline.ts';

/**
 * 一段字按搜索词切开的每一块。
 */
interface Part {
  text: string;
  hit: boolean;
}

/**
 * 把一段字按**全局**的命中区间切开。
 *
 * 区间是按整篇正文算的（见 `hits` 参数），所以跨块的命中也能对上 ——
 * 公式后面紧跟的字，跟公式前面的字连起来搜，也能搜到。
 */
function partsOf(text: string, hits: Array<[number, number]>): Part[] {
  const local: Array<[number, number]> = [];
  for (const [start, end] of hits) {
    // 跟这块字相交的部分（区间可能整个落在块外 → 掐掉）
    const a = Math.max(start, 0);
    const b = Math.min(end, text.length);
    if (b > a) local.push([a, b]);
  }
  if (!local.length) return [{ text, hit: false }];

  const out: Part[] = [];
  let cursor = 0;
  for (const [start, end] of local) {
    if (start > cursor) out.push({ text: text.slice(cursor, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), hit: false });
  return out;
}

/**
 * 一段普通字（或粗体）画出来。
 */
function renderText(
  block: InlineBlock & { kind: 'text' },
  hits: Array<[number, number]>,
  offset: number
): ReactNode {
  const parts = partsOf(block.text, hits.map(([a, b]) => [a - offset, b - offset] as [number, number]));
  const inner = parts.map((p, i) =>
    p.hit ? <mark key={i}>{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>
  );
  return block.strong ? <strong>{inner}</strong> : <>{inner}</>;
}

/**
 * 一个公式画出来。
 *
 * 公式是**一整块**：命中的位置没法插进 MathML 里，所以要么整块套 `<mark>`，
 * 要么不套。
 */
function renderMath(
  block: InlineBlock & { kind: 'math' },
  hits: Array<[number, number]>,
  offset: number
): ReactNode {
  const plain = blockPlainText(block);
  const hit = hits.some(([a, b]) => a < offset + plain.length && b > offset);
  const html = <span className="kr-math" dangerouslySetInnerHTML={{ __html: mathHtml(block.tex) }} />;
  return hit ? <mark>{html}</mark> : html;
}

/**
 * 画一段正文。
 *
 * @param atoms 正文拆成的最小单位（见 utils/inline.ts）
 * @param term  搜索词；命中处套 `<mark>`。量尺传空串（量的是没高亮的宽度）。
 */
export function InlineRich({ atoms, term = '' }: { atoms: InlineAtom[]; term?: string }) {
  const blocks = inlineBlocks(atoms);
  // 命中的位置按整篇正文算（跨块的命中也算）
  const plain = blocks.map(blockPlainText).join('');
  const hits = hitRanges(plain, term);

  let offset = 0;
  const out: ReactNode[] = [];
  for (const [i, block] of blocks.entries()) {
    out.push(
      <Fragment key={i}>
        {block.kind === 'text'
          ? renderText(block, hits, offset)
          : renderMath(block, hits, offset)}
      </Fragment>
    );
    offset += blockPlainText(block).length;
  }
  return <>{out}</>;
}

/**
 * 画一段正文（源码进）。
 *
 * 详情面板用这个 —— 那边不量宽度，直接从原文画。
 */
export function InlineRichText({ text, term = '' }: { text: string; term?: string }) {
  return <InlineRich atoms={parseInline(text)} term={term} />;
}
