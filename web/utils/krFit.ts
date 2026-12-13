/**
 * 卡面上「正文 + 负责人」的排版预算。
 *
 * 问题：chip 跟在正文末尾、正文跟着 clamp 走时，正文占满 N 行，chip 就掉到
 * 第 N+1 行被 `overflow: hidden` 收掉（实测 7 条带负责人的 KR 里有 5 条整个消失）。
 * 另一个极端是把 chip 提成 flex 兄弟节点：它是**每一行**都扣宽度，正文被压窄。
 *
 * 这里要的是第三种：chip 留在正文末尾，但**只把最后一行缩短**到刚好装得下 chip，
 * 正文按这个预算裁。CSS 表达不了"只有最后一行变短"，所以得自己量。
 *
 * 做法：一个离屏的 `.kr-text` 量尺（样式和宽度都与真卡面一致，只有 clamp 被撤掉），
 * 二分查找能放下的最长前缀。命中数单调（字越多行数只会不变或变多），所以二分是对的。
 *
 * 量尺**必须撤掉 clamp** —— 带 clamp 的盒子 offsetHeight 恒等于 N 行，
 * 量出来的永远是"放得下"，这个预算就形同虚设。撤掉之后 offsetHeight 才是自然行数。
 *
 * 量尺宽度取 236px 而不是实测的 242px：编号列 `KR1` 和 `KR10` 差 2px，
 * 再留 6px 给搜索高亮的 `<mark>`（`padding: 0 1px`，一个命中 2px）。
 * 宁可按窄的那档算 —— 多留 8px 是看不出来的，反过来少算就可能让 chip 掉到下一行。
 *
 * ## 正文是**排过版**的（粗体、公式），量尺量的是同一份
 *
 * 量尺量的是"画出来多宽"，所以它摆进去的必须是卡面画出来的那份 ——
 * 两边都从 `utils/inline.ts` 的块出发（inlineBlocks）。要是量尺量纯文字、
 * 卡面画排过版的，公式的宽度差一大截（`$\ge 80\%$` 九个字，出来是 `≥80%` 四个字），
 * 算出来的行数预算就是错的。
 *
 * 搜索高亮不在量尺里：`<mark>` 有 `padding: 0 1px`，一个命中宽 2px，
 * 那 6px 余量就是留给它的。
 */

import { atomsKey, inlineBlocks, mathHtml, type InlineAtom } from './inline.ts';

/** KR 正文行高（13px × line-height 1.5） */
const LINE_HEIGHT = 19.5;
/** 量尺宽度 = 卡内宽 276 − 最宽的编号列（`KR10`）− 列间距 5 − 高亮余量 6 ≈ 236 */
const TEXT_BUDGET = 236;
/** 缓存上限（数据里只有 7 条 KR 带负责人，纯属防御） */
const CACHE_LIMIT = 2000;

/**
 * 跟在 KR 正文末尾的东西 —— 负责人、「+N」、用户故事徽标、issue 徽标、产品圆点。
 *
 * 它们全都排在正文末尾的**同一个 inline 流**里，所以量正文折几行时必须一起算 ——
 * 少算一个，正文就会被裁得太长，那个东西掉到 clamp 收掉的那些行上（看不见了）。
 *
 * `cls` 是卡面上那个东西的 class —— 量尺里用**同一个** class，宽度才准。
 */
export interface KrInline {
  /** 显示的文字 */
  text: string;
  /** 卡面上用的 class */
  cls: string;
  /** 悬停说明 */
  title?: string;
  /** 文字要不要参与搜索高亮（负责人 要，徽标不要） */
  highlight?: boolean;
  /**
   * 背景色（机型的色点用它上色：class 定形状，这里定颜色）。
   *
   * 颜色走内联样式而不是 class —— 颜色是**数据**（`# Hardware` 段里写的，
   * 或者按登记顺序从色板取的），不是样式表里写死的一套。
   */
  background?: string;
}

/**
 * 跟在 KR 正文末尾的徽标（跟负责人 一个位置）。
 *
 * @deprecated 用 {@link KrInline} —— 徽标只是正文末尾那一串东西里的一种。
 */
export type KrBadge = KrInline;

/** 截断时补的省略号 */
const ELLIPSIS: InlineAtom[] = [{ kind: 'char', ch: '…', strong: false }];

const cache = new Map<string, InlineAtom[]>();

/** 自然行数的缓存（正文 + chip + 徽标 摆在一起时自然折几行） */
const naturalCache = new Map<string, number>();

let measurer: HTMLElement | null = null;

/**
 * 量尺：一棵离屏的 `.okr-card > .okr-krs > li > .kr-text`，宽度与卡面上那一个同款。
 *
 * **必须穿着同一套 class**，不能是个裸 div：字号是挂在 `.okr-krs li` 上的（13px），
 * 裸 div 挂在 body 上量到的是 body 的字号（14px），一行少放三分之一字，
 * 算出来的裁剪点比该裁的多一大截 —— 这正是第一版量出来的 45 字正文被判成 4 行、
 * 于是被砍到只剩 24 字的原因。走 class 就永远跟卡面同步，不用手抄字号。
 *
 * 撤掉 clamp / overflow 也是关键 —— 保留它们的话盒子高度恒等于上限，
 * 量不出"到底几行"，也就算不出该裁到哪。显示模型（`-webkit-box` + 纵向）保持不变，
 * 所以量出来的折行点和真卡面一致。
 */
function getMeasurer(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (measurer?.isConnected) return measurer;

  const host = document.createElement('div');
  host.className = 'okr-card';
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;pointer-events:none';
  const ul = document.createElement('ul');
  ul.className = 'okr-krs';
  const li = document.createElement('li');
  const el = document.createElement('span');
  el.className = 'kr-text';
  // flex:none 是必须的：`.kr-text` 是 `flex: 1 1 auto`，只写 width 的话它会被
  // li 的剩余空间撑到 256px（卡内宽），量出来的行数比真卡面乐观，
  // 于是裁少了、真卡面上 chip 就掉到 clamp 外面。
  el.style.cssText = `flex:none;width:${TEXT_BUDGET}px;-webkit-line-clamp:unset;overflow:visible`;
  li.appendChild(el);
  ul.appendChild(li);
  host.appendChild(ul);
  document.body.appendChild(host);

  measurer = el;
  return el;
}

/** 一次布局测量：`正文 + 正文末尾那一串东西` 摆进量尺，自然占几行 */
function layoutLines(el: HTMLElement, units: InlineAtom[], inline: KrInline[]): number {
  // 正文：跟卡面画的是同一份块（见 utils/inline.ts）——
  // 量尺量不准，卡面的行数预算就错了。
  // 公式那一小段是 KaTeX 的 HTML（它自己把用户输入转义了）。
  el.innerHTML = '';
  for (const block of inlineBlocks(units)) {
    if (block.kind === 'text') {
      if (block.strong) {
        const strong = document.createElement('strong');
        strong.appendChild(document.createTextNode(block.text));
        el.appendChild(strong);
      } else {
        el.appendChild(document.createTextNode(block.text));
      }
    } else {
      const span = document.createElement('span');
      span.className = 'kr-math';
      span.innerHTML = mathHtml(block.tex);
      el.appendChild(span);
    }
  }
  for (const item of inline) {
    // 用 textContent 拼，不用 innerHTML：徽标上的文字可能有 < > &，拼 HTML 会被当成标签
    const span = document.createElement('span');
    span.className = item.cls;
    // 颜色也要跟卡面一致 —— 量出来的宽度才是画出来的宽度
    if (item.background) span.style.background = item.background;
    span.appendChild(document.createTextNode(item.text));
    el.appendChild(span);
  }
  return Math.round(el.offsetHeight / LINE_HEIGHT);
}

/** 缓存用的 key：正文末尾那一串东西会影响折行，所以它们（和顺序）都进 key */
function inlineKey(inline: KrInline[]): string {
  return inline.map((i) => `${i.cls}:${i.background ?? ''}:${i.text}`).join(' ');
}

/**
 * 一条 KR **完整显示**时占几行。
 *
 * 用同一把量尺（同一套 class、同一个宽度），只是这次不裁 —— 量的是
 * 「不设上限时自然折几行」。
 *
 * 为什么单独量：卡面的行数预算要按**正文有多长**来分 —— 长正文的那条
 * 才有资格多占几行（见 shared/krBudget.ts 的分配规则）。这把尺量的正是那个长度。
 *
 * 量不了（DOM 还没挂上）时按 1 行算：宁可少分几行，也不把长正文裁错。
 */
export function krNaturalLines(units: InlineAtom[], inline: KrInline[] = []): number {
  if (!units.length) return 1;
  const key = `${inlineKey(inline)}\u0000${atomsKey(units)}`;
  const hit = naturalCache.get(key);
  if (hit !== undefined) return hit;

  const el = getMeasurer();
  if (!el) return 1;

  const lines = Math.max(1, layoutLines(el, units, inline));
  if (naturalCache.size > CACHE_LIMIT) naturalCache.clear();
  naturalCache.set(key, lines);
  return lines;
}

/**
 * 把正文裁到「后面跟得下 chip 与徽标」为止，返回**要显示的那一段**。
 *
 * 没裁的地方原样返回；裁了就在末尾补一个「…」，让人看得出后面还有。
 * `maxLines <= 0`（不限行）或后面没东西跟时原样返回。
 *
 * 裁剪点落在**原子**边界上 —— 公式是整个公式一起裁的（切开就是坏公式）。
 */
export function fitKrText(
  units: InlineAtom[],
  inline: KrInline[],
  maxLines: number
): InlineAtom[] {
  if (maxLines <= 0 || inline.length === 0 || !units.length) return units;

  const key = `${maxLines}\u0000${inlineKey(inline)}\u0000${atomsKey(units)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  const el = getMeasurer();
  // 量不了（DOM 还没挂上）就原样返回：交给 CSS clamp，最差也就是 chip 被收掉
  if (!el) return units;

  const maxRows = maxLines;
  /** 前 keep 个原子（没放完就补「…」）+ 一串 chip，放得下吗 */
  const fits = (keep: number): boolean => {
    const head = keep >= units.length ? units : [...units.slice(0, keep), ...ELLIPSIS];
    return layoutLines(el, head, inline) <= maxRows;
  };

  let lo = 0;
  let hi = units.length;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // 一行都放不下（chip 比整行还宽）就放弃裁剪，原样交给 CSS：宁可截断也别显示成空行
  const out =
    best < 0 || best >= units.length ? units : [...units.slice(0, best), ...ELLIPSIS];
  if (cache.size > CACHE_LIMIT) cache.clear();
  cache.set(key, out);
  return out;
}

/** 供 smoke / 调试用：清掉量尺和缓存（改版式时用） */
export function resetKrFitCache(): void {
  cache.clear();
  naturalCache.clear();
  measurer?.closest('.okr-card')?.remove();
  measurer = null;
}
