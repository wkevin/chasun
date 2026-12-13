/**
 * KR 行尾的「关联标记」：用户故事（`#ABC-1292`）、Gitea issue（`#1`）、
 * 产品（`[P]` / `[P1.3]`）。
 *
 * 一条 KR 的关联**只有**一个载体：它长在 KR 正文那一行**行末**（负责人之后）。
 * 插删目标、调整 KR 顺序、改 KR 正文都不会让它跑偏 —— 它跟着那行走。
 *
 * 三种形状互不重叠，分类没有歧义：
 *
 * | 写法 | 形状 | 指向 |
 * |---|---|---|
 * | `#ABC-1292` | `#` + **两个以上大写字母** + 可选数字/大写 + `-` + 数字 | UserStory.csv 里的一条用户故事 |
 * | `#1` | `#` + 纯数字 | Gitea 上本仓库的一个 issue |
 * | `[P]` / `[P1.3]` | `[` + 大写字母开头的代码（可带版本号）+ `]` | 产品（`# Production` 段里登记的那一款，或它的某个版本） |
 *
 * 用户故事的前缀要求两个以上大写字母是有意的：`#V2-4`、`#P-1` 这种版本号/参数
 * 写法不会误判成标记。issue 用纯数字，天然躲开那个形状（`#\d+` 与
 * `#[A-Z]{2,}[A-Z0-9]*-\d+` 不相交）—— 顺带也躲开了 `#ISSUE-1` 那类写法
 * （`ISSUE` 是五个大写字母，正好命中用户故事那个形状，会被当成不存在的故事 id）。
 *
 * 产品标记用方括号：全文里 `[` 一次都没出现过（`@` 已被人员占用、`#` 已被工单
 * 占用），零冲突；代码要求大写字母开头，是为了躲开正文里可能出现的方括号内容。
 * 版本号是数字加点（`[P1.3]` / `[L1.1]`）—— 与产品的颜色一致（版本继承产品）。
 *
 * **三种引用存在同一段尾巴里**（`KR.linkRaw`），不是三个字段：尾巴整段原样存、
 * 原样写回，三种引用的先后顺序因此天然保住 —— 字节级 round-trip 的保证就在这。
 */

/** 行尾的一段关联标记（含它们之间的空白与前导空白） */
export type SplitLinkTail = { content: string; linkRaw: string };

/** 用户故事标记：# + 两个以上大写字母 + 可选数字/大写 + - + 数字 */
const STORY_TOKEN = '#[A-Z]{2,}[A-Z0-9]*-\\d+';

/** issue 标记：# + 纯数字（Gitea 自己的写法） */
const ISSUE_TOKEN = '#\\d+';

/**
 * 产品标记：[ + 大写字母开头的代码（最多 4 位）+ 可选的版本号（数字加点） + ]
 *
 * `[P]`（整款产品）/ `[P1.3]`（P 的 1.3 版）。
 */
const PROD_TOKEN = '\\[[A-Z][A-Z0-9]{0,3}(?:\\.[0-9]+)*\\]';

/**
 * 维度标记：`[` + 小写维度 key + 一个或多个 `:code` 段 + `]`。
 *
 * `[productions:P]`（顶层条目）/ `[productions:P:P1.1]`（版本/子项）。
 * 用小写 key 开头，与旧产品标记（`[P]`，`[` 后必须是大写）天然不相交。
 */
const DIM_TOKEN = '\\[[a-z][a-z0-9-]{0,31}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})+\\]';

/** 四种标记合起来 —— 行尾扫描认的就是这个 */
const LINK_TOKEN = `(?:${STORY_TOKEN}|${ISSUE_TOKEN}|${PROD_TOKEN}|${DIM_TOKEN})`;

export type LinkKind = 'story' | 'issue' | 'prod' | 'dim';

export interface LinkRef {
  kind: LinkKind;
  /** 标识本体（不带 `#` / 方括号）：'ABC-1292' / '1' / 'P' / 'P1.3' / 'P:P1.1' */
  key: string;
  /** kind === 'dim' 时的维度 key（如 `productions`） */
  dimension?: string;
  /** kind === 'dim' 时的路径段（如 `['P', 'P1.1']`） */
  path?: string[];
}

/** 抽出整条文本里的全部关联标记，并按形状分种类 */
export function parseLinks(text: string): LinkRef[] {
  const out: LinkRef[] = [];
  for (const m of text.matchAll(new RegExp(LINK_TOKEN, 'g'))) {
    const token = m[0];
    if (token.startsWith('[')) {
      const inner = token.slice(1, -1);
      if (inner.includes(':')) {
        // 维度标记：`[productions:P:P1.1]` → dimension + path
        const [dimension, ...path] = inner.split(':');
        out.push({ kind: 'dim', dimension, key: path.join(':'), path });
      } else {
        // 旧产品标记：`[P]` → `P`，`[P1.3]` → `P1.3`
        out.push({ kind: 'prod', key: inner });
      }
      continue;
    }
    const key = token.slice(1);
    // 纯数字的是 issue（`#\d+`），其余是用户故事（`#ABC-1292`）
    out.push({ kind: /^\d+$/.test(key) ? 'issue' : 'story', key });
  }
  return out;
}

/**
 * 抽出整条文本里的全部**产品代码**（`[P]` → `P`，`[P1.3]` → `P1.3`）。
 *
 * 按出现顺序、去重 —— 一条 KR 可以关联多款产品（`[P][L]`），
 * 但同一款写两遍没有意义。
 */
export function parseProductionCodes(text: string): string[] {
  const out: string[] = [];
  for (const l of parseLinks(text)) {
    if (l.kind !== 'prod') continue;
    if (!out.includes(l.key)) out.push(l.key);
  }
  return out;
}

/** 一个维度引用：维度 key + 路径段（`productions` + `['P', 'P1.1']`）。 */
export interface DimensionRef {
  dimension: string;
  path: string[];
  /** 路径的规范字符串（`P` / `P:P1.1`） */
  key: string;
}

/**
 * 抽出整条文本里的全部**维度引用**（`[productions:P:P1.1]`）。
 *
 * 按出现顺序、按 `(dimension, path)` 去重 —— 同一条引用写两遍没有意义。
 */
export function parseDimensionRefs(text: string): DimensionRef[] {
  const out: DimensionRef[] = [];
  const seen = new Set<string>();
  for (const l of parseLinks(text)) {
    if (l.kind !== 'dim' || !l.dimension || !l.path) continue;
    const key = l.path.join(':');
    const id = `${l.dimension}:${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ dimension: l.dimension, path: l.path, key });
  }
  return out;
}

/**
 * 抽出整条文本里的全部**用户故事**标识（不带 `#`）。
 *
 * 只认故事那一种：issue 标记（`#1`）不是故事 id，混进来会被查表查不到，
 * 变成"CSV 里没有的标识"的假警告。
 */
export function parseUsIds(text: string): string[] {
  return parseLinks(text)
    .filter((l) => l.kind === 'story')
    .map((l) => l.key);
}

/** 抽出整条文本里的全部 **issue 编号** */
export function parseIssueNumbers(text: string): number[] {
  return parseLinks(text)
    .filter((l) => l.kind === 'issue')
    .map((l) => Number(l.key));
}

/**
 * 把**行尾**那一段关联标记从正文里摘出来，原样保留整段（含前导空白）。
 *
 * 只认行末：标记写在一行中间时多半是行文里的井号（`见 #1 的说明`），不是关联。
 * 返回的 `linkRaw` 会被原样写回源文件 —— 这是 round-trip 字节一致的关键，
 * 和 `KR.ownerSep` 保留 ` ——` 的做法是同一个思路。
 *
 * 一段尾巴里可以混着几种标记（` #ABC-6 #1 [P]`），整段一起摘、整段一起写回，
 * 它们的先后顺序因此不会被动过。
 *
 * ⚠️ 机型标记必须在**整行的最后**：尾巴后面再跟一个字（`[P]。`），
 * 这段尾巴就认不出来 —— 那时 `[P]` 会留在正文里，不被当成关联。
 * 和 `#ABC-1292` / `#1` 是同一个规矩。
 */
export function splitLinkTail(content: string): SplitLinkTail {
  const m = content.match(new RegExp(`(\\s+(?:${LINK_TOKEN}\\s*)+)$`));
  if (!m || m.index === undefined) return { content: content.trim(), linkRaw: '' };
  return { content: content.slice(0, m.index).trim(), linkRaw: m[1] };
}

/* ---------------- 搜索：拿编号找关联 ---------------- */

/**
 * 搜索词归一：去空白、转小写、去掉前导的 `#`。
 *
 * `ABC-1292` / `#ABC-1292` / `abc-1292` 是同一个词；`#22` / `22` 也是。
 * 前导的 `#` 去掉是对的 —— 它是"这是个引用"的记号，不是编号的一部分
 * （用户故事系统上的 id 本身不带 `#`）。
 */
function normalizeRefTerm(term: string): string {
  return term.toLowerCase().replace(/\s+/g, '').replace(/^#+/, '');
}

/**
 * 这个搜索词找的是不是这个关联标记。
 *
 * 判定的是**整个编号**，不是子串 —— 子串会把一堆不相干的编号捞出来：
 * 搜 `19` 不该命中 `#1291`、`#191`。
 *
 * 两条规则：
 *
 *   - 用户故事：`ABC-1292` 对得上 `ABC-1292`；只抄了数字也对得上 `1292`
 *     （用户故事系统里复制来的常常只有数字，用户故事系统自己的 URL 也是 `story-1292`）。
 *   - Gitea issue：编号就是那个数，`22` 对得上 `#22`。
 *
 * `19` 这种两边都有的数（故事 ABC-19 和工单 #19 都存在）**两个都算命中** ——
 * 卡片会把命中的那个编号原样端出来（见 flow/nodes/OKRCard.tsx），
 * 蓝的是故事、绿的是工单，一眼分得清哪个是哪个。
 *
 * 产品标记（`[P]`）不参与：它在卡面上是**一颗色点**，没有字可搜。
 */
export function matchLinkRef(term: string, ref: LinkRef): boolean {
  const t = normalizeRefTerm(term);
  if (!t) return false;
  if (ref.kind === 'issue') {
    // 工单编号就是那个数：搜 `22` 只认 `#22`，不会命中 `#122`
    return t === ref.key;
  }
  if (ref.kind === 'story') {
    const key = ref.key.toLowerCase();
    if (t === key) return true;
    // 只抄了数字也认：用户故事系统里复制来的常常只有数字
    const num = key.slice(key.lastIndexOf('-') + 1);
    return /^\d+$/.test(t) && t === num;
  }
  if (ref.kind === 'dim') {
    if (!ref.dimension || !ref.path) return false;
    const full = `${ref.dimension}:${ref.path.join(':')}`.toLowerCase();
    if (t === full) return true;
    // 只写叶子代码也认（搜索框里常只打 P1.1）
    return t === ref.path[ref.path.length - 1].toLowerCase();
  }
  return false;
}

/**
 * 这一段尾巴里，被这个搜索词命中的关联标记。
 *
 * 尾巴就是 `KR.linkRaw`（原样存着的那一段）—— 传整段正文也行，
 * `parseLinks` 会把三种标记都挑出来。
 */
export function matchLinkRefs(term: string, linkRaw: string): LinkRef[] {
  if (!linkRaw) return [];
  return parseLinks(linkRaw).filter((ref) => matchLinkRef(term, ref));
}

/**
 * 这个关联标记**画在卡面上**是什么样子。
 *
 * 故事写全 id（`ABC-1292`），工单带井号（`#22`）——
 * 跟 OKR.md 里的写法一致，也跟详情面板里的写法一致。
 */
export function linkRefText(ref: LinkRef): string {
  if (ref.kind === 'issue') return `#${ref.key}`;
  if (ref.kind === 'dim') {
    const path = ref.path ? ref.path.join(':') : ref.key;
    return `[${ref.dimension}:${path}]`;
  }
  return ref.key;
}
