/**
 * 任务字段的自动推导（纯函数，不碰数据库 / 网络）。
 *
 * **产品（production）不推导**：一条 issue 覆盖哪款产品是人的判断，
 * OKR.md 里没写 `[P]` 就不替它猜 —— 由用户在任务表里勾选。
 * 这一层仍然会扫 OKR.md，但只为了给表格的「OKR」列收集引用位置
 * —— 只记到**目标本身**（`O1-1` / `P1.3`），不记它在目标里的位置
 * （哪条 KR / 哪个段）：那串位置对着一列小标签太长了。
 *
 * 自动推导的只有三样：
 *   1. **优先级（priority）**：Gitea label 里的 `P0`…`P3` / 高优先级 / 紧急…
 *   2. **难度（difficulty）**：Gitea label 里的 `S`/`M`/`L`/`XL` / 简单 / 困难…
 *   3. **工作流状态（workflowStatus）**：Gitea 开/关 + label
 *      （挂起 / 阻塞 / 待开始 / 进行中）。`closed` 不在这里 —— 它由开/关直接决定。
 *
 * 推导结果只是**默认值**：本地改过的字段（`*Source === 'manual'`）同步时不覆盖。
 */

import type { Tree, DimensionItem, ProductionItem } from '../../shared/types.ts';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';
import { parseIssueNumbers } from '../../shared/links.ts';
import type {
  TaskDifficulty,
  TaskOkrRef,
  TaskPriority,
  TaskWorkflowStatus,
} from '../../shared/tasks.ts';

/** 一条 issue 在 OKR.md 里的引用位置 */
export interface IssueContext {
  /** 引用它的目标（给表格的「OKR」列）：只到 `O1-1` / `P1.3` 这一级 */
  refs: TaskOkrRef[];
}

/** 从整棵树建一张 issue 编号 → 上下文 的索引 */
export interface DerivationContext {
  byIssue: Map<number, IssueContext>;
  /**
   * 登记过的维度条目：维度 key → 可用标识集合。
   *
   * 集合里同时放**规范路径**（`P:P1.1`）和**叶子代码**（`P1.1`），
   * 后者是为了兼容迁移前的旧数据（旧 `production` 列只存代码）。
   */
  knownDimensions: Map<string, Set<string>>;
}

/** 空上下文：OKR.md 读不到 / 解析失败时用它，任务照样同步，只是没有「OKR」关联 */
export const EMPTY_CONTEXT: DerivationContext = {
  byIssue: new Map(),
  knownDimensions: new Map(),
};

function contextFor(ctx: DerivationContext, number: number): IssueContext {
  let hit = ctx.byIssue.get(number);
  if (!hit) {
    hit = { refs: [] };
    ctx.byIssue.set(number, hit);
  }
  return hit;
}

function addRef(ctx: DerivationContext, number: number, ref: TaskOkrRef): void {
  const hit = contextFor(ctx, number);
  // 同一个目标只记一次：一条 issue 被同一个 O 的三条 KR 引用，列上也只该出现一个 `O1-1`。
  // 维度引用按「维度 + 路径」去重 —— 不同维度里出现同名条目是正常的。
  const key =
    ref.kind === 'dimension'
      ? `dimension:${ref.dimension}:${ref.code}`
      : `${ref.kind}:${ref.label}`;
  if (!hit.refs.some((r) => {
    const k =
      r.kind === 'dimension'
        ? `dimension:${r.dimension}:${r.code}`
        : `${r.kind}:${r.label}`;
    return k === key;
  })) {
    hit.refs.push(ref);
  }
}

/**
 * 建索引：扫一遍树里的 KR 和产品段。
 *
 * 只认**行末关联尾巴**（`linkRaw`）—— 正文中间出现的 `#12` 是散文，不是关联。
 * 这跟 `shared/links.ts` 的 splitLinkTail 是同一个口径。
 */
export function buildDerivationContext(tree: Tree): DerivationContext {
  const ctx: DerivationContext = { byIssue: new Map(), knownDimensions: new Map() };

  // 维度段里的条目也可以挂 issue（`- 交付任务 —— @张三 #3`）：
  // 这些引用算到该条目头上，kind = 'dimension'。产品只是其中一个维度。
  for (const dim of tree.dimensions) {
    const known = new Set<string>();

    const collectEntry = (entry: ProductionItem, owner: DimensionItem): void => {
      for (const number of parseIssueNumbers(entry.linkRaw)) {
        addRef(ctx, number, {
          kind: 'dimension',
          dimension: dim.key,
          code: owner.pathKey,
          label: owner.code,
          ...(dim.key === 'productions' ? { production: owner.code } : {}),
        });
      }
      for (const child of entry.children) collectEntry(child, owner);
    };

    const collectItem = (item: DimensionItem): void => {
      if (item.pathKey) known.add(item.pathKey);
      // 叶子代码也认：迁移前的旧数据只存 `P1.3` 这样的短代码
      if (item.code) known.add(item.code);
      for (const section of item.sections) {
        for (const entry of section.items) collectEntry(entry, item);
      }
      for (const child of item.children) collectItem(child);
    };

    for (const item of dim.items) collectItem(item);
    ctx.knownDimensions.set(dim.key, known);
  }

  for (const node of Object.values(tree.nodes)) {
    node.krs.forEach((kr, index) => {
      const numbers = parseIssueNumbers(kr.linkRaw);
      if (numbers.length === 0) return;
      for (const number of numbers) {
        addRef(ctx, number, {
          kind: 'kr',
          // 只到 O 这一级（`O1-1`）：列上是给标签摆的，`· KR2` 太长了
          label: node.displayId,
          nodeId: node.id,
          displayId: node.displayId,
          krIndex: index + 1,
        });
      }
    });
  }

  return ctx;
}

/* ------------------------- label 推导 ------------------------- */

/** 把 label 拆成词：`优先级/P1` → `优先级`、`p1`；`高优先级` 保持一个词 */
function labelTokens(label: string): string[] {
  return label
    .trim()
    .toLowerCase()
    .split(/[\/:：,，;；\s-]+/)
    .filter(Boolean);
}

/**
 * 一个 label 推导出的优先级（认不出就是 null）。
 *
 * 只有三档：高 / 中 / 低。旧的「紧急」和 `P0` 都归到**高**（P1）——
 * 免得同步后这一列冒出选项里没有的值。
 */
export function priorityFromLabel(label: string): TaskPriority | null {
  const l = label.trim().toLowerCase();
  // 中文整词优先：`高优先级` 拆开会变成 `高优先级`，靠这个兜住
  if (/紧急|最高|urgent|critical|blocker|高优先级|high\s*priority/.test(l)) return 'P1';
  if (/中优先级|medium\s*priority|normal\s*priority/.test(l)) return 'P2';
  if (/低优先级|low\s*priority/.test(l)) return 'P3';
  for (const token of labelTokens(label)) {
    const m = token.match(/^p([0-3])$/);
    if (m) return (m[1] === '0' ? 'P1' : `P${m[1]}`) as TaskPriority;
  }
  return null;
}

/**
 * 一个 label 推导出的难度（认不出就是 null）。
 *
 * 只有三档：高 / 中 / 低。旧的「特大」（XL）归到**高**（L）。
 */
export function difficultyFromLabel(label: string): TaskDifficulty | null {
  const l = label.trim().toLowerCase();
  if (/特大|超难|very\s*hard|extra\s*large|困难|很难|复杂|hard|large/.test(l)) return 'L';
  if (/中等|medium|normal/.test(l)) return 'M';
  if (/简单|容易|easy|small/.test(l)) return 'S';
  for (const token of labelTokens(label)) {
    if (token === 'xl') return 'L';
    if (token === 'l') return 'L';
    if (token === 'm') return 'M';
    if (token === 's') return 'S';
  }
  return null;
}

/** 从一组 label 里取第一个能认出的优先级 */
export function priorityFromLabels(labels: readonly string[]): TaskPriority | null {
  for (const label of labels) {
    const p = priorityFromLabel(label);
    if (p) return p;
  }
  return null;
}

/** 从一组 label 里取第一个能认出的难度 */
export function difficultyFromLabels(labels: readonly string[]): TaskDifficulty | null {
  for (const label of labels) {
    const d = difficultyFromLabel(label);
    if (d) return d;
  }
  return null;
}

/**
 * 工作流状态：Gitea 开着时，看 label 里有没有挂起 / 阻塞。
 *
 * 优先级：阻塞 > 挂起 > 开发中。多个 label 同时命中时，越「不能动」
 * 的状态越优先 —— 一条既标了阻塞又标了挂起的任务，看板上应该先看到阻塞。
 * 「待开始」这一档已经去掉了，标着它的 issue 归到开发中。
 */
export function workflowStatusFromLabels(labels: readonly string[]): TaskWorkflowStatus {
  const text = labels.join(' ').toLowerCase();
  if (/阻塞|blocked|blocker/.test(text)) return 'blocked';
  if (/挂起|暂停|paused|on\s*hold|hold/.test(text)) return 'paused';
  return 'running';
}

/* ------------------------- 汇总 ------------------------- */

/** 一条 issue 的自动推导结果（同步时写进 DB 的「默认值」） */
export interface DerivedTaskFields {
  priority: TaskPriority | null;
  difficulty: TaskDifficulty | null;
  workflowStatus: TaskWorkflowStatus;
  okrRefs: TaskOkrRef[];
}

export function deriveTaskFields(
  issue: Pick<GiteaIssue, 'number' | 'labels' | 'state'>,
  ctx: DerivationContext
): DerivedTaskFields {
  const hit = ctx.byIssue.get(issue.number);
  return {
    priority: priorityFromLabels(issue.labels),
    difficulty: difficultyFromLabels(issue.labels),
    workflowStatus: workflowStatusFromLabels(issue.labels),
    okrRefs: hit?.refs ?? [],
  };
}

