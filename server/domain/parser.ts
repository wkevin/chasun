/**
 * Markdown → Tree 解析器。
 *
 * 算法：行状态机 + 栈式建树。
 * - 第一遍：切出 preamble（正文起点之前的内容，见下）。
 * - 第二遍：tokenize 每行，识别 header / KR / KR child / 段落 / 空行 / 分隔符。
 * - 维护栈 `stack: { id, level }[]`，遇更高 level 入栈；遇同级/低级则弹栈到合适位置。
 * - 兄弟计数生成 displayId（O1 / O1-2 / O1-2-3）—— **只在内存里**，
 *   不写回文件。标题里的旧编号由 `stripDisplayId` 顺手摘掉。
 * - 每个节点记录 rawHeader + rawLines，保证 round-trip 字节级一致。
 * - bare `---` 视为顶层 O 分隔符：弹出栈到根级，归入上一个 root 的 rawTrailer。
 *
 * 两套格式都要认（老文件仍在用）：
 *   老格式：preamble + `---` + `##` L1 / `###` L2 / `####` L3，KR 是 `- __KR1__ 文本`
 *   新格式：无 preamble 分隔，L1 从 `#` 起，KR 是有序列表 `1. 文本`，标题用 `**` 包裹
 * 差异全部收敛到三个可实测的量：正文起点（preamble 边界）、`#` 层级基线、列表标记样式。
 *
 * Round-trip 假设：
 * - 正文从**第一个 `---`** 或**第一个带 KR 的标题**（取更早者）开始；
 * - 标题层级 = `#` 个数减去基线（基线取正文第一个标题的深度），结果夹在 1~3；
 * - 顶层 O 之间可以有 `---`，也可以没有（有就原样保留，不给别的 O 补）。
 * 偏离这些约定的输入需要后续 schema 校验。
 */

import type {
  Tree,
  TreeNode,
  KR,
  KRChild,
  Level,
  Status,
  HeaderWrap,
  Production,
  ProductionVersion,
  ProductionSection,
  ProductionItem,
  Dimension,
  DimensionItem,
  DimensionSection,
} from '../../shared/types.ts';
import { splitLinkTail } from '../../shared/links.ts';
import {
  familyColor,
  isDeletedTitle,
  normalizeLabel,
  parseProductionColor,
  stripDeleted,
} from '../../shared/production.ts';

const HEADER_RE = /^(#{1,6})\s+(.+)$/;
/** 列表项：缩进 + 标记（`-` / `*` / `1.` / `2)`）+ 内容 */
const LIST_RE = /^([ \t]*)([-*]|\d+[.)])[ \t]+(.+)$/;
const SEPARATOR_RE = /^---\s*$/;

const STATUS_RE = /[（(](已(?:暂停|调整|取消|完成))[）)]\s*$/;
/** 旧格式的 KR 编号标记：`- __KR1__ 文本` / `- KR4 文本` */
const KR_MARKER_RE = /^(?:__KR\d+(?:__)?|KR\d+)(?:\s|$)/;
/** 标题/描述的加粗包裹标记，长的（`__`）优先匹配 */
const WRAP_TOKENS: readonly HeaderWrap[] = ['__', '**'];
/** 描述段首行的加粗小标题：`__聚焦__：` / `**聚焦**：` */
const DESC_LABEL_RE = /^(?:__([^_：:\n]{1,30})__|\*\*([^*：:\n]{1,30})\*\*)\s*[：:]/;

/** 缩进 ≥2 空格的列表项按子项处理 */
const CHILD_INDENT = 2;

/**
 * 把标题前缀的 `#` 数映射为 OKR 层级：
 * `#` → 1、`##` → 2、`###` → 3（基线为 1 时，即新格式）
 * `##` → 1、`###` → 2、`####` → 3（基线为 2 时，即老格式）
 * 越界的（跳级、太深）一律夹回 1~3。
 */
function headerLevel(hashes: string, base: number): Level {
  return Math.min(3, Math.max(1, hashes.length - base + 1)) as Level;
}

/**
 * 这一行像不像一条 KR？
 *
 * 有序列表（`1.`）与带编号标记的 `- __KR1__` 都算；顶格的 `- 要点` 不算 ——
 * 老文件 preamble 里成段的说明就是这种写法，把它当 KR 会把文档标题误判成正文。
 */
function isKRLine(line: string): boolean {
  const m = line.match(LIST_RE);
  if (!m) return false;
  if (/\d/.test(m[2])) return true;
  return KR_MARKER_RE.test(m[3]);
}

/**
 * 正文起点：第一个 `---`（老格式的引导分隔符）与第一个带 KR 的标题（老标题下只有
 * 说明文字，新格式则干脆没有 `---`）取更早者。
 * 一个都没有时退到第一个标题；再没有就整篇都是 preamble。
 *
 * `ranges` 是登记表段（`# dimensions` / 旧 `# Production`）的行区间：它们的标题
 * 不算正文起点 —— 登记表不是 OKR 的一条层级，它在正文之前，是「维度登记表」。
 */
function findBodyStart(lines: readonly string[], ranges: readonly SectionRange[]): number {
  const inRange = (i: number): boolean => ranges.some((r) => i >= r.start && i < r.end);

  let sep = -1;
  for (let i = 0; i < lines.length && sep === -1; i++) {
    if (inRange(i)) continue;
    if (SEPARATOR_RE.test(lines[i])) sep = i;
  }

  let firstHeader = -1;
  let headerWithKRs = -1;
  for (let i = 0; i < lines.length && headerWithKRs === -1; i++) {
    const h = lines[i].match(HEADER_RE);
    if (!h) continue;
    if (inRange(i)) continue; // 登记表段里的标题不是正文起点
    if (firstHeader === -1) firstHeader = i;

    // 该标题下（直到下一个同级或更浅的标题、或者 `---`）有没有 KR 行
    const depth = h[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].match(HEADER_RE);
      if (next) {
        if (next[1].length <= depth) break;
        continue;
      }
      if (SEPARATOR_RE.test(lines[j])) break;
      if (isKRLine(lines[j])) {
        headerWithKRs = i;
        break;
      }
    }
  }

  if (sep !== -1 && (headerWithKRs === -1 || sep < headerWithKRs)) return sep + 1;
  if (headerWithKRs !== -1) return headerWithKRs;
  return firstHeader !== -1 ? firstHeader : lines.length;
}

/** 登记表段（`# dimensions` / 旧 `# Production`）在文件里的行区间 */
interface SectionRange {
  /** 标题行 */
  start: number;
  /** 段落结束行（不含）——下一个同级或更浅的标题就是段尾 */
  end: number;
  /** 标题的 `#` 个数（段内的层级基线） */
  depth: number;
}

/** 旧 `# Production` 段的行区间（与新维度段同形） */
type ProductionRange = SectionRange;

/**
 * 找出 `# Production` 段。
 *
 * 认的是**标题文字**是 `Production` 的那一行（大小写不敏感，`**Production**` 也认；
 * 旧写法 `Hardware` 也认 —— 换个名不该让人丢内容）。
 * 段的范围：从它的标题到下一个同级或更浅的标题为止。
 *
 * 只找**第一个** —— 文件里有两段是笔误，第二段当普通标题处理。
 */
function findProductionHeading(lines: readonly string[]): ProductionRange | null {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEADER_RE);
    if (!m) continue;
    const title = m[2].trim().replace(/^(?:\*\*|__)|(?:\*\*|__)$/g, '').trim();
    const lower = title.toLowerCase();
    if (lower !== 'production' && lower !== 'hardware') continue;
    const depth = m[1].length;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const h = lines[j].match(HEADER_RE);
      if (h && h[1].length <= depth) {
        end = j;
        break;
      }
    }
    return { start: i, end, depth };
  }
  return null;
}

/**
 * 找出 `# dimensions` 段（大小写不敏感；`# Dimensions` / `# 维度` 也认）。
 *
 * 段的范围：从它的标题到下一个同级或更浅的标题为止。只找第一个 ——
 * 文件里有两段是笔误，第二段当普通标题处理。
 */
function findDimensionsHeading(lines: readonly string[]): SectionRange | null {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEADER_RE);
    if (!m) continue;
    const title = m[2].trim().replace(/^(?:\*\*|__)|(?:\*\*|__)$/g, '').trim();
    const lower = title.toLowerCase();
    if (lower !== 'dimensions' && lower !== 'dimension' && lower !== '维度') continue;
    const depth = m[1].length;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const h = lines[j].match(HEADER_RE);
      if (h && h[1].length <= depth) {
        end = j;
        break;
      }
    }
    return { start: i, end, depth };
  }
  return null;
}

/**
 * 解析整个 MD 文件为 Tree。
 * 不修改输入；可重复调用。
 */
export function parseMarkdown(md: string): Tree {
  const lines = md.split('\n');

  // 移除 split 引入的尾部空元素（来自文件末尾的 \n）
  const trailingNewline =
    lines.length > 0 && lines[lines.length - 1] === '';
  if (trailingNewline) lines.pop();

  // 登记表段（新 `# dimensions` / 旧 `# Production`）：不进 OKR 树，单独解析。
  // 先找出来，是为了让 findBodyStart 别把它们当成正文起点。
  const dimsRange = findDimensionsHeading(lines);
  const prodRaw = findProductionHeading(lines);
  // 旧 `# Production` 若落在 `# dimensions` 段内部（例如某个维度叫 Production），
  // 它是维度段里的一个 `##`，不是独立的旧段。
  const prod =
    prodRaw && dimsRange && prodRaw.start >= dimsRange.start && prodRaw.start < dimsRange.end
      ? null
      : prodRaw;
  const sections = [dimsRange, prod].filter((r): r is SectionRange => r !== null);

  // Phase 1: 切分 preamble（包含引导 `---` 及之后的空行）
  let cursor = findBodyStart(lines, sections);
  // 把正文起点处的空行归入 preamble，保证 round-trip 字节级一致
  while (cursor < lines.length && lines[cursor] === '') {
    cursor++;
  }
  const preamble = lines.slice(0, cursor).join('\n');

  // 层级基线 = 正文第一个标题的 `#` 深度
  let headerBase = 2;
  for (let i = cursor; i < lines.length; i++) {
    const m = lines[i].match(HEADER_RE);
    if (m) {
      headerBase = m[1].length;
      break;
    }
  }

  // Phase 2: tokenize + 建树
  const { nodes, rootIds } = parseTree(lines, cursor, headerBase);

  // Phase 3: 登记表 → 维度 / 产品清单。
  //
  // 只有当它落在 preamble 里（也就是在正文之前）才提起来：那样整段原文由
  // preamble 原样带出，序列化时逐字节写回，序列化器一行都不用改。
  // 放在别处（比如文件末尾）就当普通标题处理 —— 不提，也不丢。
  let dimensions: Dimension[] = [];
  let productions: Production[] = [];
  if (dimsRange && dimsRange.start < cursor) {
    // OKR.md 里必须包一层 `# dimensions`，key 在它下面一级
    dimensions = parseDimensionsSection(lines, dimsRange, dimsRange.depth + 1);
    // 旧 UI / 旧 API 仍读 `productions`：从 `productions` 维度派生一份兼容视图。
    const productDim = dimensions.find(
      (d) => d.key === 'productions' || d.key === 'production'
    );
    if (productDim) productions = dimensionToProductions(productDim);
  } else if (prod && prod.start < cursor) {
    productions = parseProductionSection(lines, prod);
    dimensions = [legacyProductionsToDimension(productions)];
  }

  return {
    preamble,
    headerBase,
    headerWrap: dominantWrap(nodes),
    rootIds,
    nodes,
    productions,
    dimensions,
  };
}

/**
 * 独立的维度文件（`DIMENSIONS.md`）→ 维度清单。
 *
 * 两种写法都认：
 *
 *     # region          ← 首选：一级标题就是 key，文件里不再需要 `# dimensions`
 *     ## A
 *
 *     # dimensions      ← 老写法：包一层 `# dimensions`，key 在它下面一级
 *     ## region
 *     ### A
 *
 * 没有 `# dimensions` 包裹时，key 就是文件里**最浅的那级标题**
 * （所以以前直接从 `## region` 开始的写法也照旧能读）。
 *
 * 这份文件**只登记维度**，不参与 OKR 树的解析 —— 因此没有 preamble /
 * round-trip 的负担：它不被写回（当前没有任何维度编辑接口）。
 */
export function parseDimensionsMarkdown(md: string): Dimension[] {
  const lines = md.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const heading = findDimensionsHeading(lines);
  if (heading) {
    return parseDimensionsSection(lines, heading, heading.depth + 1);
  }
  const range: SectionRange = { start: 0, end: lines.length, depth: 0 };
  return parseDimensionsSection(lines, range, shallowestHeadingDepth(lines));
}

/** 文件里最浅的一级标题深度（没有标题时退回 2，兼容老的 `## key` 写法） */
function shallowestHeadingDepth(lines: readonly string[]): number {
  let min = Infinity;
  for (const line of lines) {
    const m = line.match(HEADER_RE);
    if (m) min = Math.min(min, m[1].length);
  }
  return Number.isFinite(min) ? min : 2;
}

/**
 * 把一份维度清单装进树，并同步旧 UI / 旧 API 读的 `productions` 兼容视图。
 *
 * 原地改 `tree` 并返回它 —— 调用方通常刚 parse 出一棵树，没有别处引用。
 */
export function setTreeDimensions(tree: Tree, dimensions: Dimension[]): Tree {
  tree.dimensions = dimensions;
  const productDim = dimensions.find(
    (d) => d.key === 'productions' || d.key === 'production'
  );
  tree.productions = productDim ? dimensionToProductions(productDim) : [];
  return tree;
}

/**
 * 产品段（`# Production`）→ 产品清单。
 *
 * ## 为什么不用 OKR 树那套解析器
 *
 * 产品段的写法是**顶格 bullet = 段名、缩进 bullet = 条目**：
 *
 *     - 性能指标
 *       - 负载 ≥5kg
 *       - 触觉传感器
 *         - 分辨率≤0.1N
 *
 * 而 OKR 树里，顶格 `- ` 是**上一条 KR 的子项** —— 同一份文件里，
 * 「顶格 bullet」在两处的意思正好相反（段名 vs 子项）。
 * 走同一套解析器，`- 产品目标` 会变成一条 KR，后面所有东西都挂成它的子项，
 * 五个段就糊成一坨了。
 *
 * 所以这里**另写一套**：段名、条目、嵌套子项，三层，各司其职。
 * 这套解析器只管产品段，OKR 树那边一行都不用改。
 */
function parseProductionSection(
  lines: readonly string[],
  range: ProductionRange
): Production[] {
  const productions: Production[] = [];
  let prod: Production | null = null;
  let version: ProductionVersion | null = null;
  /** 段挂在哪个容器下（产品自己，或某个版本） */
  let container: Production | ProductionVersion | null = null;
  let section: ProductionSection | null = null;
  /** 当前段里条目的缩进栈（判断「这条是上一条的子项」） */
  let itemStack: { indent: number; item: ProductionItem }[] = [];

  for (let i = range.start; i < range.end; i++) {
    const line = lines[i];

    const h = line.match(HEADER_RE);
    if (h) {
      const depth = h[1].length;
      const rawTitle = h[2].trim();
      const deleted = isDeletedTitle(rawTitle);
      const title = stripDeleted(rawTitle);
      if (depth <= 1) continue; // `# Production` 本身
      if (depth === 2) {
        const familyIdx = productions.length;
        prod = {
          id: `pr_${familyIdx}`,
          code: title,
          name: title,
          // 大产品 = 色系的第 0 档；各个机型沿用同一档（只差大小）
          color: familyColor(familyIdx, 0),
          colorExplicit: false,
          deleted,
          sections: [],
          versions: [],
        };
        productions.push(prod);
        version = null;
        container = prod;
        section = null;
        itemStack = [];
        continue;
      }
      if (depth === 3 && prod) {
        version = {
          id: `${prod.id}_${prod.versions.length}`,
          code: title,
          title,
          // 所有机型都用产品自己的那一档颜色（大球/小球只差大小，不差色相）
          color: familyColor(productions.indexOf(prod), 0),
          deleted,
          sections: [],
        };
        prod.versions.push(version);
        container = version;
        section = null;
        itemStack = [];
        continue;
      }
      continue;
    }

    // `> 颜色：#xxxx`：产品颜色的显式覆盖（默认按登记顺序取色板）
    if (prod && line.trimStart().startsWith('>')) {
      const color = parseProductionColor([line]);
      if (color) {
        prod.color = color;
        prod.colorExplicit = true;
      }
      continue;
    }

    const bullet = line.match(LIST_RE);
    if (!bullet) continue;
    const indent = bullet[1].length;
    const text = bullet[3];

    if (indent === 0) {
      // 顶格 bullet = 段名（产品目标 / 硬件参数 / 性能指标 / 算法要求 / 交付任务）
      if (!container) continue;
      section = { label: normalizeLabel(text), items: [] };
      container.sections.push(section);
      itemStack = [];
      continue;
    }

    if (!section) continue;
    const item = buildProductionItem(text);
    // 更深的缩进 = 上一条的子项；同级或更浅 = 新的条目
    while (
      itemStack.length > 0 &&
      itemStack[itemStack.length - 1].indent >= indent
    ) {
      itemStack.pop();
    }
    const holder = itemStack.length > 0 ? itemStack[itemStack.length - 1].item : null;
    if (holder) holder.children.push(item);
    else section.items.push(item);
    itemStack.push({ indent, item });
  }

  // 显式覆盖产品颜色时，让各机型也跟着变 —— 机型与产品永远同色
  for (const p of productions) {
    for (const v of p.versions) {
      v.color = p.color;
    }
  }

  return productions;
}

/**
 * 产品段里的一条：正文 + 负责人 + 行末的关联尾巴。
 *
 * 与 KR 的拆法一模一样（`—— @张三` 是负责人、` #ABC-33` 是用户故事），
 * 所以直接用同一套 —— 两处的意思本来就一样。
 */
function buildProductionItem(text: string): ProductionItem {
  const t = splitKRTail(text);
  return {
    text: t.content,
    owner: t.owner,
    linkRaw: t.linkRaw,
    children: [],
  };
}

/* ------------------------- 通用维度段 ------------------------- */

/** `>` 元信息行：`> 名称: 产品` / `> **颜色**：#3B82F6` */
function parseDimensionMeta(line: string): { key: string; value: string } | null {
  const m = line.match(
    /^\s*>\s*(?:\*\*|__)?([^:：*\n]+?)(?:\*\*|__)?\s*[:：]\s*(.+?)\s*$/
  );
  if (!m) return null;
  return { key: m[1].trim(), value: m[2].trim() };
}

/**
 * 维度段 → 维度清单。
 *
 * 层级（以 `keyDepth` = 维度 key 所在的那一级为基准）：
 *   `# productions`   维度（`keyDepth`）
 *   `## P`            顶层条目（keyDepth + 1）
 *   `### P1.1`        版本/子项（keyDepth + 2，可继续更深）
 *
 * OKR.md 里 key 在 `# dimensions` 下面一级；独立文件里 key 通常就是 `#`。
 * 比 `keyDepth` 更浅的标题（包裹用的 `# dimensions` 本身）跳过。
 *
 * 条目下的 bullet 语义与旧产品段一致：顶格 = 段名，缩进 = 条目。
 */
function parseDimensionsSection(
  lines: readonly string[],
  range: SectionRange,
  keyDepth: number
): Dimension[] {
  const dims: Dimension[] = [];
  let dim: Dimension | null = null;
  /** 当前条目容器（最近一个条目标题） */
  let current: DimensionItem | null = null;
  /** 条目层级栈（按 `#` 深度） */
  let itemStack: { depth: number; item: DimensionItem }[] = [];
  let section: DimensionSection | null = null;
  /** 当前段里条目的缩进栈（判断「这条是上一条的子项」） */
  let entryStack: { indent: number; item: ProductionItem }[] = [];
  /** 标题之后、第一条 bullet 之前，才把 `>` 行当元信息 */
  let metaOpen = false;
  let itemSeq = 0;

  const newItem = (
    code: string,
    path: string[],
    color: string,
    deleted: boolean
  ): DimensionItem => ({
    id: `d_${dim?.key ?? 'dim'}_${itemSeq++}`,
    code,
    name: code,
    path,
    pathKey: path.join(':'),
    color,
    colorExplicit: false,
    deleted,
    sections: [],
    children: [],
  });

  for (let i = range.start; i < range.end; i++) {
    const line = lines[i];
    const h = line.match(HEADER_RE);

    if (h) {
      const depth = h[1].length;
      const rawTitle = h[2].trim();
      const deleted = isDeletedTitle(rawTitle);
      const title = stripDeleted(rawTitle);
      metaOpen = true;

      if (depth < keyDepth) continue; // 包裹用的 `# dimensions` 本身
      if (depth === keyDepth) {
        dim = {
          key: title,
          name: title,
          order: dims.length,
          levels: [],
          items: [],
          source: 'okr',
        };
        dims.push(dim);
        current = null;
        itemStack = [];
        section = null;
        entryStack = [];
        continue;
      }
      if (!dim) continue;

      // 比 key 更深：条目。弹出同级/更深层的条目，剩下的栈顶就是父条目。
      while (
        itemStack.length > 0 &&
        itemStack[itemStack.length - 1].depth >= depth
      ) {
        itemStack.pop();
      }
      const parent =
        itemStack.length > 0 ? itemStack[itemStack.length - 1].item : null;
      const path = parent ? [...parent.path, title] : [title];
      // 顶层条目按登记顺序取色系（P=第 0 款、L=第 1 款…）；子条目继承父条目。
      const color = parent ? parent.color : familyColor(dim.items.length, 0);
      const item = newItem(title, path, color, deleted);
      if (parent) parent.children.push(item);
      else dim.items.push(item);
      itemStack.push({ depth, item });
      current = item;
      section = null;
      entryStack = [];
      continue;
    }

    // `>` 元信息：只在标题之后、第一条 bullet 之前生效
    if (metaOpen && line.trimStart().startsWith('>')) {
      const meta = parseDimensionMeta(line);
      if (!meta) continue;
      if (current) {
        if (meta.key === '名称' || meta.key === 'name') current.name = meta.value;
        else if (meta.key === '颜色' || meta.key === 'color') {
          current.color = meta.value;
          current.colorExplicit = true;
        } else if (meta.key === '下线' || meta.key === 'deleted') {
          if (/^(true|是|1|yes)$/i.test(meta.value)) current.deleted = true;
        }
      } else if (dim) {
        if (meta.key === '名称' || meta.key === 'name') dim.name = meta.value;
        else if (meta.key === '顺序' || meta.key === 'order') {
          const n = Number(meta.value);
          if (Number.isFinite(n)) dim.order = n;
        } else if (meta.key === '层级' || meta.key === 'levels') {
          dim.levels = meta.value
            .split(/[/、,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
      continue;
    }

    const bullet = line.match(LIST_RE);
    if (!bullet) continue;
    metaOpen = false;
    const indent = bullet[1].length;
    const text = bullet[3];

    if (!current) continue;
    if (indent === 0) {
      // 顶格 bullet = 段名（产品目标 / 硬件参数 / 职责 …）
      section = { label: normalizeLabel(text), items: [] };
      current.sections.push(section);
      entryStack = [];
      continue;
    }

    if (!section) continue;
    const entry = buildProductionItem(text);
    while (
      entryStack.length > 0 &&
      entryStack[entryStack.length - 1].indent >= indent
    ) {
      entryStack.pop();
    }
    const holder =
      entryStack.length > 0 ? entryStack[entryStack.length - 1].item : null;
    if (holder) holder.children.push(entry);
    else section.items.push(entry);
    entryStack.push({ indent, item: entry });
  }

  // 父条目显式设色时，未显式设色的后代跟着变
  const inheritColor = (item: DimensionItem): void => {
    for (const child of item.children) {
      if (!child.colorExplicit) child.color = item.color;
      inheritColor(child);
    }
  };
  for (const d of dims) for (const item of d.items) inheritColor(item);

  // 维度按 `> 顺序` 稳定排序（order 相同保持文件顺序）
  dims.sort((a, b) => a.order - b.order);
  return dims;
}

/** 新维度模型 → 旧产品清单（兼容旧 UI / 旧 API）。 */
function dimensionToProductions(dim: Dimension): Production[] {
  return dim.items.map((item, idx) => ({
    id: `pr_${idx}`,
    code: item.code,
    name: item.name,
    color: item.color,
    colorExplicit: item.colorExplicit,
    deleted: item.deleted,
    sections: item.sections,
    versions: item.children.map((v, vi) => ({
      id: `pr_${idx}_${vi}`,
      code: v.code,
      title: v.name,
      color: v.color,
      deleted: v.deleted,
      sections: v.sections,
    })),
  }));
}

/** 旧产品清单 → `productions` 维度（没有 `# dimensions` 时的兼容合成）。 */
function legacyProductionsToDimension(productions: readonly Production[]): Dimension {
  return {
    key: 'productions',
    name: '产品',
    order: 0,
    levels: ['产品', '版本'],
    items: productions.map((p, idx) => ({
      id: `d_productions_${idx}`,
      code: p.code,
      name: p.name,
      path: [p.code],
      pathKey: p.code,
      color: p.color,
      colorExplicit: p.colorExplicit,
      deleted: p.deleted,
      sections: p.sections,
      children: p.versions.map((v, vi) => ({
        id: `d_productions_${idx}_${vi}`,
        code: v.code,
        name: v.title,
        path: [p.code, v.code],
        pathKey: `${p.code}:${v.code}`,
        color: v.color,
        colorExplicit: false,
        deleted: v.deleted,
        sections: v.sections,
        children: [],
      })),
    })),
    source: 'legacy',
  };
}

/**
 * 把一段行解析成树（不含 preamble 切分）。
 */
function parseTree(
  lines: readonly string[],
  cursor: number,
  headerBase: number
): { nodes: Record<string, TreeNode>; rootIds: string[] } {
  const nodes: Record<string, TreeNode> = {};
  const rootIds: string[] = [];
  const stack: string[] = [];
  const counters: [number, number, number] = [0, 0, 0];

  let pendingDescLines: string[] | null = null;
  let pendingDescStart = 0;
  let pendingKR: KR | null = null;
  let inSeparatorBlock = false;
  /** 子项嵌套栈：记录当前缩进层级，用于把更深缩进的子项挂到上一层子项之下 */
  let childStack: { indentLen: number; holder: KR | KRChild }[] = [];

  function currentNode(): TreeNode | null {
    return stack.length === 0 ? null : nodes[stack[stack.length - 1]];
  }

  function flushDescription(): void {
    if (!pendingDescLines || pendingDescLines.length === 0) {
      pendingDescLines = null;
      return;
    }
    const node = currentNode();
    if (node) {
      const raw = pendingDescLines.join('\n');
      const label = extractDescriptionLabel(pendingDescLines[0]);
      node.descriptions.push({
        label,
        raw,
        rawLines: [...pendingDescLines],
        span: [pendingDescStart, pendingDescStart + pendingDescLines.length],
      });
    }
    pendingDescLines = null;
  }

  function flushKR(): void {
    if (!pendingKR) return;
    const node = currentNode();
    if (node) {
      node.krs.push(pendingKR);
    }
    pendingKR = null;
    childStack = [];
  }

  function startNode(level: Level, rawHeader: string): void {
    // 弹出同级与更深级的节点
    while (stack.length > 0 && nodes[stack[stack.length - 1]].level >= level) {
      stack.pop();
    }
    // 递增本级计数，并把更深层级清零
    counters[level - 1]++;
    for (let l: number = level; l < 3; l++) counters[l] = 0;

    const displayId = buildDisplayId(level, counters);
    const shell = parseHeaderShell(rawHeader);
    const parentId = stack.length > 0 ? stack[stack.length - 1] : null;
    // id 由结构路径决定（o_0 / o_0_1 / o_0_1_2），保证跨多次 parse 稳定可寻址
    const id = `${parentId ?? 'o'}_${counters[level - 1] - 1}`;

    nodes[id] = {
      id,
      displayId,
      aliases: [],
      parentId,
      level,
      title: stripDisplayId(shell.title, displayId),
      status: shell.status,
      descriptions: [],
      krs: [],
      childIds: [],
      rawHeader,
      headerHashes: shell.hashes,
      headerWrap: shell.wrap,
      rawLines: [],
      rawTrailer: [],
    };

    if (parentId) {
      nodes[parentId].childIds.push(id);
    } else {
      rootIds.push(id);
    }
    stack.push(id);
  }

  for (; cursor < lines.length; cursor++) {
    const line = lines[cursor];
    const node = currentNode();
    const headerMatch = line.match(HEADER_RE);
    const item = line.match(LIST_RE);
    const isSep = SEPARATOR_RE.test(line);

    /** KR 的块必须是一段连续行；中间插进了别的行（描述段等），块就到此为止 */
    const krBlockOpen = (): boolean =>
      pendingKR !== null && node !== null && pendingKR.span[1] === node.rawLines.length;

    if (headerMatch) {
      flushDescription();
      flushKR();
      const level = headerLevel(headerMatch[1], headerBase);
      startNode(level, line);
      inSeparatorBlock = false; // 任何 header 都终结分隔符 block
    } else if (isSep) {
      // 顶层 O 之间的分隔符：弹栈到根级，把 `---` 与后续引导空行归入上一个 root 的 rawTrailer
      flushDescription();
      flushKR();
      while (stack.length > 1) stack.pop();
      const root = currentNode();
      if (root) root.rawTrailer.push('---');
      inSeparatorBlock = true;
    } else if (item && pendingKR && krBlockOpen() && isChildItem(item, pendingKR)) {
      // KR 子项：缩进列表项，或顶格 `- ` 且没有 KR 编号标记（有序列表里的嵌套要点）
      const indent = item[1];
      const indentLen = indent.length;
      const child: KRChild = {
        text: item[3],
        bullet: item[2],
        raw: line,
        indent,
      };
      // 弹栈到比当前缩进更浅的层级，从而把更深缩进的行挂到上一层子项之下
      while (childStack.length > 0 && childStack[childStack.length - 1].indentLen >= indentLen) {
        childStack.pop();
      }
      const holder = childStack.length > 0 ? childStack[childStack.length - 1].holder : pendingKR;
      if (!holder.children) holder.children = [];
      if (holder === pendingKR && pendingKR.children.length === 0) {
        pendingKR.childIndent = indent;
      }
      holder.children.push(child);
      childStack.push({ indentLen, holder: child });
      pendingKR.rawLines.push(line);
      if (node) {
        node.rawLines.push(line);
        pendingKR.span[1] = node.rawLines.length;
      }
    } else if (item) {
      flushDescription();
      flushKR();
      const kr = makeKR(
        item[2],
        item[3],
        line,
        item[1],
        node ? node.krs.length : 0,
        node ? node.rawLines.length : 0
      );
      pendingKR = kr;
      if (node) node.rawLines.push(line);
    } else if (line === '') {
      // 空行：要么归入当前节点的 rawLines，要么归入"分隔符 trailing 结构"
      if (inSeparatorBlock) {
        const root = currentNode();
        if (root) root.rawTrailer.push('');
      } else {
        flushDescription();
        if (node) {
          // 先问再推：判断"块是否还开着"看的是**推之前**的末尾位置
          const open = krBlockOpen();
          node.rawLines.push(line);
          // 紧跟着 KR 的空行算它的块：子项与主行之间常隔着空行，
          // 空行若落在 span 外面，这个块就不是连续区间了
          if (open && pendingKR) {
            pendingKR.rawLines.push(line);
            pendingKR.span[1] = node.rawLines.length;
          }
        }
      }
    } else {
      if (!pendingDescLines) {
        pendingDescLines = [];
        pendingDescStart = node ? node.rawLines.length : 0;
      }
      pendingDescLines.push(line);
      if (node) node.rawLines.push(line);
    }
  }

  flushDescription();
  flushKR();

  return { nodes, rootIds };
}

/* ----------------- 辅助函数 ----------------- */

/** 全文档用得最多的标题包裹标记；新增节点时沿用，别写出另一种风格 */
function dominantWrap(nodes: Record<string, TreeNode>): HeaderWrap {
  let strong = 0; // `**`
  let underline = 0; // `__`
  for (const node of Object.values(nodes)) {
    if (node.headerWrap === '**') strong++;
    else if (node.headerWrap === '__') underline++;
  }
  if (strong === 0 && underline === 0) return '**';
  return strong >= underline ? '**' : '__';
}

function buildDisplayId(
  level: Level,
  counters: readonly [number, number, number]
): string {
  if (level === 1) return `O${counters[0]}`;
  if (level === 2) return `O${counters[0]}-${counters[1]}`;
  return `O${counters[0]}-${counters[1]}-${counters[2]}`;
}

/**
 * 这个列表项是不是上一条 KR 的子项？
 *
 * - 有序列表（`1.` / `2)`）永远是 KR 主行 —— 子项从不带序号。
 * - `-` / `*`：缩进过（老格式 `  - `）或是没有 KR 编号标记、且上面还挂着一条 KR，
 *   就算子项。老格式的 `- __KR1__ …` 有编号标记，仍是主行。
 */
function isChildItem(item: RegExpMatchArray, pending: KR | null): boolean {
  if (/\d/.test(item[2])) return false;
  if (item[1].length >= CHILD_INDENT) return true;
  return pending !== null && !KR_MARKER_RE.test(item[3]);
}

/**
 * 拆解标题行的"壳"：`#` 前缀、包裹标记、末尾状态标签。
 * 标题正文原样返回（旧文件里可能还带着 `O1-1-1 ` 前缀，由调用方剥离）。
 */
export function parseHeaderShell(rawHeader: string): {
  hashes: string;
  wrap: HeaderWrap;
  title: string;
  status: Status | null;
} {
  const m = rawHeader.match(HEADER_RE);
  const hashes = m ? m[1] : '##';
  let titleRaw = m ? m[2] : rawHeader;

  let status: Status | null = null;
  const outer = titleRaw.match(STATUS_RE);
  if (outer) {
    status = toStatus(outer[1]);
    titleRaw = titleRaw.slice(0, outer.index!).trim();
  }

  const unwrapped = unwrap(titleRaw);
  // 状态标签也可能写在包裹标记里面（`**标题（已暂停）**`），补认一次
  const inner = unwrapped.text.match(STATUS_RE);
  if (inner) {
    return {
      hashes,
      wrap: unwrapped.wrap,
      title: unwrapped.text.slice(0, inner.index!).trim(),
      status: toStatus(inner[1]),
    };
  }

  return { hashes, wrap: unwrapped.wrap, title: unwrapped.text, status };
}

function toStatus(token: string): Status | null {
  if (token === '已暂停' || token === '已取消') return 'paused';
  if (token === '已调整') return 'adjusted';
  if (token === '已完成') return 'active';
  return null;
}

/** 剥掉 `__…__` / `**…**` 外壳，并记住用的是哪一种 */
function unwrap(titleRaw: string): { text: string; wrap: HeaderWrap } {
  const t = titleRaw.trim();
  for (const tok of WRAP_TOKENS) {
    if (
      t.startsWith(tok) &&
      t.endsWith(tok) &&
      t.length >= tok.length * 2 &&
      !t.slice(tok.length, -tok.length).includes(tok)
    ) {
      return { text: t.slice(tok.length, -tok.length), wrap: tok };
    }
  }
  return { text: t, wrap: '' };
}

/**
 * 剥离标题开头的 displayId 前缀（如 `O1-1-1 星巧 P 基础版` → `星巧 P 基础版`）。
 *
 * 这是**给旧文件准备的迁移通道**：编号不再写回文件，所以标题里带着编号的旧文件
 * 一进来就被摘干净，之后任何一次编辑都会把那一行落成无编号形式。
 * 已经去掉编号的文件走进来时这里什么都不做。
 */
function stripDisplayId(title: string, displayId: string): string {
  if (title.startsWith(displayId)) {
    const rest = title.slice(displayId.length);
    return rest.replace(/^\s+/, '');
  }
  return title;
}

/**
 * 从描述段首行提取加粗 label。
 * 形如 `__本周期聚焦__：…` / `**聚焦**：…` → label="本周期聚焦" / "聚焦"。
 */
function extractDescriptionLabel(firstLine: string): string {
  const m = firstLine.match(DESC_LABEL_RE);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

/**
 * 解析一条 KR 主行。
 *
 * 三种起始都能认：
 * - 有序列表 `1. 文本` —— 新格式，index 取行里的序号
 * - `- __KR1__ 文本` —— 老格式，index 取 `KR1` 里的数字
 * - `- __KR1 文本__：…` —— 老格式的"编号+小标题"一体写法
 * 行末 `——owner` 抽出为 owner。
 * `ordinal` 是该 KR 在所属 O 内的 0-based 位置，同时用作稳定 id（kr_0 / kr_1 …）。
 * `start` 是主行在所属 node.rawLines 中的下标。
 */
function makeKR(
  bullet: string,
  text: string,
  line: string,
  indent: string,
  ordinal: number,
  start: number
): KR {
  const base = {
    id: `kr_${ordinal}`,
    owner: undefined as string | undefined,
    children: [] as KRChild[],
    raw: line,
    childIndent: '',
    ownerSep: ' ——',
    linkRaw: '',
    span: [start, start + 1] as [number, number],
  };

  // 有序列表：序号就是 index，prefix 为空（编号由 bullet 承载）
  const numbered = bullet.match(/^(\d+)([.)])$/);
  if (numbered) {
    const split = splitKRTail(text);
    return {
      ...base,
      index: parseInt(numbered[1], 10),
      bullet,
      prefix: '',
      text: split.content,
      owner: split.owner,
      ownerSep: split.ownerSep,
      linkRaw: split.linkRaw,
      rawLines: [line],
      indent,
    };
  }

  // 注意 `(?:__)?` 才是"可选的双下划线"；写成 `__?` 会变成"必须一个 + 可选一个"
  const krMatch =
    text.match(/^(__KR\d+(?:__)?|KR\d+)\s+(.*)$/) ||
    text.match(/^(__KR\d+(?:__)?|KR\d+)\s*$/);
  if (!krMatch) {
    return {
      ...base,
      index: -1,
      bullet,
      text,
      rawLines: [line],
      indent,
      prefix: '',
    };
  }

  const prefix = krMatch[1];
  const index = parseInt(prefix.replace(/^__?KR/, '').replace(/__$/, ''), 10);
  const split = splitKRTail((krMatch[2] ?? '').trim());

  return {
    ...base,
    index,
    bullet,
    text: split.content,
    owner: split.owner,
    ownerSep: split.ownerSep,
    linkRaw: split.linkRaw,
    rawLines: [line],
    indent,
    prefix,
  };
}

/** 抽出行末的 `——owner`，返回正文、分隔串（原样保留空白）与 owner */
function splitOwner(content: string): {
  content: string;
  owner: string | undefined;
  ownerSep: string;
} {
  const m = content.match(/^(.*?)(\s*)——(\s*)([^—]+?)$/);
  if (!m) return { content: content.trim(), owner: undefined, ownerSep: ' ——' };
  return {
    content: m[1].trim(),
    owner: m[4].trim(),
    ownerSep: `${m[2]}——${m[3]}`,
  };
}

/**
 * KR 主行的尾巴拆解：先切 `——owner`，再把末尾的关联标记切出来。
 *
 * 顺序是有讲究的：`——` 之后全是元信息，标记跟在负责人后面才是这份文档的
 * 惯例（`…精度≤5N —— @张三 #ABC-1292`）。先切 owner，剩下的尾巴就一定落在
 * owner 上；没有 owner 时才轮到正文。
 *
 * 切出来的 `linkRaw` 连同空白原样带回 —— 渲染时按「正文 → owner → linkRaw」的次序
 * 拼回去，两种写法（有没有负责人）都能字节级还原。尾巴里混着用户故事与 issue
 * 两种标记时也是整段一起带走，它们的先后顺序不会被动过。
 */
function splitKRTail(content: string): {
  content: string;
  owner: string | undefined;
  ownerSep: string;
  linkRaw: string;
} {
  const o = splitOwner(content);
  if (o.owner !== undefined) {
    const t = splitLinkTail(o.owner);
    return { content: o.content, owner: t.content, ownerSep: o.ownerSep, linkRaw: t.linkRaw };
  }
  const t = splitLinkTail(o.content);
  return { content: t.content, owner: undefined, ownerSep: o.ownerSep, linkRaw: t.linkRaw };
}
