/**
 * 只读画布布局 —— 整棵树交给 dagre，没有手写的位置推算。
 *
 * 经典竖排树：L1 在最上，L2 在其下，L3 在最下，全部按 level 落到各自的 rank。
 * 所有节点（L1/L2/L3）都进 dagre 的图，所以 dagre 对**整棵树**给出
 * 「给定宽高、输出必然两两不重叠」的保证 —— 这正是用户报的 L3 重叠问题
 * 需要的性质，不需要额外的防重叠补丁。
 *
 * 唯一的输入是「每张卡有多高」，高度从两处来：
 *   1. 首帧还没渲染出来时，用 estimateHeight 的最坏估算（偏大 → 安全）
 *   2. 首帧渲染后，FlowCanvas 量每张卡的真实 offsetHeight 传回来重跑一次
 *      dagre（实测值，确定性收敛：量到同样的值就停）
 *
 * 卡片宽度固定 300px 且只做 translate 定位，所以实测高度与画布缩放无关，
 * 反馈环路不会因为 zoom 而抖动。
 *
 * dagre 之后还有一步 **兄弟卡顶部对齐**（见 alignSiblingTops）：dagre 只管
 * 「不重叠」，管不了「齐不齐」——高度不一的兄弟卡顶边是错开的，矮的那张浮在
 * 半空。把它拉齐才是那个"一排卡整整齐齐"的观感（TreeEdge 的汇流线本来也是
 * 按"子卡顶边同高"画的，两者正好对上）。
 */

import dagre from '@dagrejs/dagre';
import type { Node, Edge } from 'reactflow';
import type { Tree, TreeNode, KR } from '../../shared/types.ts';
import { krLineCount } from '../../shared/config.ts';
import { allocateKrLines } from '../../shared/krBudget.ts';
import { parseMentions } from '../utils/mention.ts';
import { parseUsIds } from '../../shared/links.ts';
import { isUnfinished, type KrUsCount } from '../utils/usLinks.ts';
import { krIssueRefs, krIssueCounts, type KrIssueCount } from '../utils/issueLinks.ts';
import type { GiteaIssue } from '../api/issues.ts';
import type { UserStory } from '../../shared/types.ts';

export const CARD_WIDTH = 300;
/**
 * 还没量到真实高度时的兜底值（首帧、或量之前）。
 *
 * 卡面没有页脚了，卡比原来矮一截 —— 这个数跟着降。
 */
export const CARD_MIN_HEIGHT = 120;
export const CARD_LINE_HEIGHT = 20;

/** 层与层之间的纵向距离（dagre ranksep） */
export const RANKSEP = 76;
/** 同层里兄弟之间的横向间距（dagre nodesep） */
export const NODESEP = 32;

export const LAYOUT = {
  rankdir: 'TB' as const,
  ranksep: RANKSEP,
  nodesep: NODESEP,
  edgesep: 16,
};

/** 标题最长可能换行多少行（用于 estimateHeight 的最坏假设） */
const TITLE_MAX_LINES = 2;

/**
 * 卡片里**除标题与 KR 区之外**的那点固定开销：
 * 上下 padding（10 + 8）+ 上下边框（1 + 1）+ 头部空壳的 margin（4）。
 *
 * 卡面没有页脚了 —— 以前这里还含着页脚（margin 6 + padding 5 + 边框 1 + 一行字 ≈ 25px）。
 */
const CARD_BASE_HEIGHT = 24;
/** 标题下方的 margin（标题与 KR 区之间的那口气） */
const TITLE_MARGIN = 4;
/** 每条 KR 上下各 1px 的内边距 —— 条数越多，这笔开销越大 */
const KR_ROW_PADDING = 2;

/** 卡片内容区宽度（300 - 左右 padding 12*2 = 276） */
const CARD_INNER_WIDTH = CARD_WIDTH - 24;
/** 15px 字体的中文字符大约占 17px 宽 */
const TITLE_CHAR_WIDTH = 17;
/** 标题行高（line-height: 1.45 × font-size: 15px ≈ 22px） */
const TITLE_LINE_HEIGHT = 22;

/**
 * 估算一条 KR 完整显示时折成几行。
 *
 * 算的是**自然行数**（不设上限）：行数预算要按"正文有多长"来分，
 * 所以这里不能先按某个上限截断 —— 截断了就分不出谁该多占几行了。
 * 负责人摘走后剩下的正文，和卡面所见一致。
 */
function krLines(kr: KR): number {
  return krLineCount(parseMentions(kr).text);
}

/** 读卡片高度（buildFlow 时写进 data，作为实测值缺席时的兜底估算） */
function cardHeight(n: Node): number {
  const h = (n.data as { cardHeight?: number } | undefined)?.cardHeight;
  return h ?? CARD_MIN_HEIGHT;
}

/** 估算标题会换多少行：按字符数 ÷ 每行容量向上取整。 */
function titleLines(title: string): number {
  const chars = Array.from(title).length;
  const perLine = Math.max(1, Math.floor(CARD_INNER_WIDTH / TITLE_CHAR_WIDTH));
  return Math.max(1, Math.ceil(chars / perLine));
}

/**
 * 估算卡片高度：标题 + KR 列表。
 *
 * 卡面内容与折叠状态无关（折叠只动子目标，KR 和标题都照旧画），所以这里
 * 不看 `isCollapsed` —— 折起来的卡和展开的卡一样高。
 *
 * KR 区的高度 = **行数预算**（`krBudget`）—— 卡面上每条 KR 分到几行，
 * 加起来就是 KR 区占几行。分配规则与卡面完全一致（同一个 allocateKrLines），
 * 所以这里估出来的行数就是画出来的行数。
 *
 * 标题和 KR 区是上下叠着的，所以是**相加**不是取大。
 * 每行按 20px 估（实际 19.5px）—— 宁可高一点：首帧宁可空一点，
 * 也不能让卡片挤在一起（dagre 只保证不重叠，按估的高度排）。
 *
 * 这只是首帧的兜底；真实高度由 FlowCanvas 量出来后会覆盖它。
 */
export function estimateHeight(node: TreeNode, krBudget: number): number {
  // 每条 KR 完整显示时折几行 → 按预算分配 → 每条实际占几行
  const allowances = allocateKrLines(
    node.krs.map((kr) => krLines(kr)),
    krBudget
  );
  const krBlock =
    allowances.reduce((sum, a) => sum + a, 0) * CARD_LINE_HEIGHT +
    node.krs.length * KR_ROW_PADDING;
  const title = Math.min(titleLines(node.title), TITLE_MAX_LINES) * TITLE_LINE_HEIGHT;
  return CARD_BASE_HEIGHT + title + TITLE_MARGIN + krBlock;
}

/**
 * 把树 + 折叠状态转成 React Flow 的 nodes/edges。
 *
 * - handle 统一 Bottom/Top，配合 dagre 的 TB 竖排树。
 * - 连线用自绘的 tree 边（见 edges/TreeEdge.tsx）：同一个父节点的所有子边
 *   共用一条横向汇流线，所以扇形展开时拐弯点是对齐的。
 * - 折叠节点的子树不进入图中（卡片自己画「已折叠 N 个」提示）。
 * - `roots` 决定画哪几棵子树：tab 切换时只画当前 tab 的那一棵，
 *   宽度跟着少一个数量级，fit 之后的缩放才读得清字。
 */
export function buildFlow(
  tree: Tree,
  collapsed: Set<string>,
  opts: {
    selectedId: string | null;
    matchedIds: Set<string>;
    hitKRs: Map<string, Set<number>>;
    /** 这张卡的 KR 区一共几行（0 = 不限行）；见 shared/krBudget.ts */
    krBudget: number;
    /** 用户故事目录（CSV 查表来的）；算「未完成/总数」要用 */
    stories?: Record<string, UserStory> | null;
    /** Gitea issue 目录；算 issue 徽标要用 */
    issues?: Record<string, GiteaIssue> | null;
    /** 只画这些顶层节点；省略则整棵树都画 */
    roots?: string[];
    /** 「全部」tab：卡片点一下是切 tab 而不是选中 */
    overview?: boolean;
  }
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [];
  const edges: Edge[] = [];

  const walk = (nodeId: string, parentId: string | null, depth: number) => {
    const node = tree.nodes[nodeId];
    if (!node) return;

    const isCollapsed = collapsed.has(nodeId);
    const height = estimateHeight(node, opts.krBudget);

    // 每条 KR 关联的用户故事：未完成几个 / 一共几个。
    // 没有关联就不进 map —— 卡面上不画徽标：关联本来就是部分的，画个「0」会误导成
    // 「确认这条 KR 没有用户故事」，其实只是没关联。
    const usCounts = new Map<string, KrUsCount>();
    // 每条 KR 关联的 Gitea issue：还开着几个 / 一共几个。
    // 同一套规矩：一条都没关联就不画徽标。
    const issueCounts = new Map<string, KrIssueCount>();
    for (const kr of node.krs) {
      const ids = parseUsIds(kr.linkRaw);
      if (ids.length > 0) {
        const list = ids.map((id) => opts.stories?.[id]).filter((s): s is UserStory => !!s);
        if (list.length > 0) {
          usCounts.set(kr.id, {
            unfinished: list.filter((s) => isUnfinished(s.status)).length,
            total: list.length,
          });
        }
      }
      // issue 用同一个取引用的函数（web/utils/issueLinks.ts）—— 卡面和详情面板
      // 算的是同一份，不各算一遍
      const refs = krIssueRefs(kr, opts.issues ?? null);
      if (refs.length > 0) issueCounts.set(kr.id, krIssueCounts(refs, !!opts.issues));
    }

    nodes.push({
      id: nodeId,
      type: 'okr',
      position: { x: 0, y: 0 },
      data: {
        node,
        isCollapsed,
        depth,
        isSelected: opts.selectedId === nodeId,
        isHighlighted: opts.matchedIds.has(nodeId),
        hitKRs: opts.hitKRs.get(nodeId) ?? new Set<number>(),
        cardHeight: height,
        krBudget: opts.krBudget,
        usCounts,
        issueCounts,
        isOverview: opts.overview === true && depth === 0,
      },
      style: { width: CARD_WIDTH },
    });

    if (parentId) {
      // 选中那张卡的**入边**加粗换成强调色：走动虚线只是"有动画"，颜色淡，
      // 在一片灰线里认不出是哪一条，加粗 + 变色才算指得明确。
      //
      // 颜色不写在这里 —— 写死成浅色主题的强调蓝，深色模式下那条线就压在
      // 深色画布上认不出来了。改成挂一个 class，由 CSS 按主题给色。
      const selectedEdge = opts.selectedId === nodeId;
      edges.push({
        id: `${parentId}->${nodeId}`,
        source: parentId,
        sourceHandle: null,
        target: nodeId,
        targetHandle: null,
        type: 'tree',
        animated: selectedEdge,
        className: selectedEdge ? 'is-picked' : undefined,
      });
    }

    if (isCollapsed) return;
    // 「全部」tab 只摆顶层卡。注意不能用折叠来达成：折叠的节点**仍然会作为卡片
    // 画出来**，只是不带子节点，那样会多出一排 L2。要的是子级根本不进图。
    if (opts.overview) return;
    node.childIds.forEach((cid) => walk(cid, nodeId, depth + 1));
  };

  (opts.roots ?? tree.rootIds).forEach((rid) => walk(rid, null, 0));
  return { nodes, edges };
}

/** 每张卡在 dagre 图里占的高度：实测优先，否则用 buildFlow 存下的估算。 */
function resolveHeight(n: Node, measured: ReadonlyMap<string, number> | undefined): number {
  return measured?.get(n.id) ?? cardHeight(n);
}

/**
 * 兄弟卡顶部对齐：把同一父节点（或同为顶层）的子卡片顶边拉成一条线。
 *
 * 为什么需要：dagre 的 ranksep/nodesep 只保证矩形两两不重叠，它对同一层的
 * 多个兄弟是按重心摊开的 —— 高度不同时顶边就错开（矮卡浮在半空），一排卡
 * 看过去是台阶状的。
 *
 * 为什么这样改**不会**破坏"不重叠"：
 *   1. 组内对齐到**最高的那个顶边**，所以没有任何一张卡往下挪，只可能往上收；
 *   2. 一组里最高的卡本来就决定整组的顶边，对齐后整组的**底边不变**
 *      （新底 = 组顶 + 最高卡高 ≤ 旧底，因为每张卡的新底 = 组顶 + 自高 ≤ 旧顶 + 自高）；
 *   3. 跨 rank 的纵向区间本来就是 dagre 保证不重叠的，收紧只会留更多间隙，
 *      不会吃掉下一层的位置。横向 x 完全没动，同层内 x 区间互不相交这件事
 *      由 dagre 保证，于是"同 rank 内不可能撞上"照旧成立。
 *
 * 也就是说：dagre 负责"不重叠"，这一步只负责"齐不齐"，两者不冲突。
 */
function alignSiblingTops(
  ids: readonly string[],
  centers: Map<string, { x: number; y: number }>,
  heights: Map<string, number>
): void {
  // 组顶 = 组内所有卡顶边里最高（y 最小）的那条
  let top = Infinity;
  for (const id of ids) {
    top = Math.min(top, centers.get(id)!.y - heights.get(id)! / 2);
  }
  // 每张卡的中心挪到「组顶 + 自己半高」，顶边就都落在 top 上了
  for (const id of ids) {
    const c = centers.get(id)!;
    centers.set(id, { x: c.x, y: top + heights.get(id)! / 2 });
  }
}

/** 按父节点给节点分组；没有入边的（顶层）自成一组。 */
function siblingGroups(nodes: readonly Node[], edges: readonly Edge[]): string[][] {
  const parentOf = new Map<string, string>();
  for (const e of edges) parentOf.set(e.target, e.source);

  const groups = new Map<string, string[]>();
  for (const n of nodes) {
    const key = parentOf.get(n.id) ?? '\u0000roots';
    const g = groups.get(key);
    if (g) g.push(n.id);
    else groups.set(key, [n.id]);
  }
  return [...groups.values()];
}

/**
 * 整棵树丢给 dagre 排，返回带坐标的节点。
 *
 * `measured` 是可选的实测高度表（nodeId → 真实 offsetHeight）。传了就用实测值，
 * 没传就用估算值。dagre 保证用给定宽高算出来的坐标两两不重叠，
 * 所以「不重叠」这件事到这里就结束了，后面不需要任何防重叠补丁。
 * 后面只做 alignSiblingTops —— 只动同层兄弟的 y，把顶边拉齐，不碰重叠判定。
 */
export function layoutFlow(
  nodes: Node[],
  edges: Edge[],
  measured?: ReadonlyMap<string, number>
): Node[] {
  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ ...LAYOUT });

  const heights = new Map<string, number>();
  for (const n of nodes) {
    const h = resolveHeight(n, measured);
    heights.set(n.id, h);
    graph.setNode(n.id, { width: CARD_WIDTH, height: h });
  }
  for (const e of edges) graph.setEdge(e.source, e.target);

  dagre.layout(graph);

  // dagre 给的是节点中心；React Flow 的 position 是左上角
  const centers = new Map<string, { x: number; y: number }>();
  for (const n of nodes) {
    const p = graph.node(n.id);
    centers.set(n.id, { x: p.x, y: p.y });
  }

  // 同层兄弟顶边拉齐（「全部」tab 里那排顶层卡也在这里一起拉齐）
  for (const ids of siblingGroups(nodes, edges)) {
    if (ids.length > 1) alignSiblingTops(ids, centers, heights);
  }

  return nodes.map((n) => {
    const c = centers.get(n.id)!;
    return {
      ...n,
      position: { x: c.x - CARD_WIDTH / 2, y: c.y - heights.get(n.id)! / 2 },
    };
  });
}