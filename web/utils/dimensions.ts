/**
 * 通用维度在前端怎么用。
 *
 * 维度是正交坐标轴；产品（`productions`）只是其中一个维度，不是特例。
 * 这一层**不写死任何维度 key**：所有函数都吃 `Dimension[]` / `DimensionIndex`，
 * 新增一个 `## teams` 段就能直接用，不需要改这里。
 */

import type { Dimension, DimensionItem, KR } from '../../shared/types.ts';
import { parseDimensionRefs } from '../../shared/links.ts';

/** 没登记（维度或条目不存在）时用的中性灰：一眼看出「这里有个标记，但没登记」 */
export const UNKNOWN_DIMENSION_COLOR = '#9aa3b2';

/** 一个引用解析出来的目标 */
export interface DimensionTarget {
  /** 维度 key（`productions` / `teams` / …） */
  dimension: string;
  /** 维度显示名（`产品` / `团队` / …） */
  dimensionName: string;
  /** 从维度根到本条的路径（`['P']` / `['P', 'P1.1']`） */
  path: string[];
  /** 路径的规范字符串（`P` / `P:P1.1`） */
  pathKey: string;
  /** 叶子代码（`P` / `P1.1`） */
  code: string;
  /** 显示名 */
  name: string;
  /** 色点颜色 */
  color: string;
  /** 登记了吗（没登记的是灰点） */
  registered: boolean;
  /** 已下线（画布上不画） */
  deleted: boolean;
  /** 层级深度（1 = 顶层条目） */
  depth: number;
}

/** 所有维度的索引：在架的 + 已下线的 */
export interface DimensionIndex {
  /** 维度 key → 维度 */
  dims: Map<string, Dimension>;
  /** 维度 key → pathKey → 在架目标 */
  live: Map<string, Map<string, DimensionTarget>>;
  /** 维度 key → 叶子代码 → 在架目标（迁移前的旧数据只存 `P1.3` 这种短代码） */
  byCode: Map<string, Map<string, DimensionTarget>>;
  /** 维度 key → 已下线的 pathKey（含后代） */
  deleted: Map<string, Set<string>>;
}

/**
 * 建索引。一个维度里的所有条目（含嵌套子项）都按 `pathKey` 放进去。
 *
 * 父条目下线时，后代继承下线 —— 与解析器的语义一致。
 */
export function buildDimensionIndex(dimensions: readonly Dimension[]): DimensionIndex {
  const dims = new Map<string, Dimension>();
  const live = new Map<string, Map<string, DimensionTarget>>();
  const byCode = new Map<string, Map<string, DimensionTarget>>();
  const deleted = new Map<string, Set<string>>();

  for (const dim of dimensions) {
    if (dims.has(dim.key)) continue; // 同 key 以第一个为准
    dims.set(dim.key, dim);

    const liveMap = new Map<string, DimensionTarget>();
    const codeMap = new Map<string, DimensionTarget>();
    const deletedSet = new Set<string>();

    const walk = (item: DimensionItem, parentDeleted: boolean): void => {
      const isDeleted = parentDeleted || item.deleted;
      if (isDeleted) {
        deletedSet.add(item.pathKey);
      } else {
        const target: DimensionTarget = {
          dimension: dim.key,
          dimensionName: dim.name,
          path: item.path,
          pathKey: item.pathKey,
          code: item.code,
          name: item.name,
          color: item.color,
          registered: true,
          deleted: false,
          depth: item.path.length,
        };
        if (!liveMap.has(item.pathKey)) liveMap.set(item.pathKey, target);
        if (!codeMap.has(item.code)) codeMap.set(item.code, target);
      }
      for (const child of item.children) walk(child, isDeleted);
    };

    for (const item of dim.items) walk(item, false);
    live.set(dim.key, liveMap);
    byCode.set(dim.key, codeMap);
    deleted.set(dim.key, deletedSet);
  }

  return { dims, live, byCode, deleted };
}

/**
 * 一条 KR 关联了哪些维度条目（按标记出现顺序）。
 *
 * 没登记的维度/条目画灰点；**已下线的目标什么都不画** —— 它在画布上已经不存在了。
 */
export function krDimensionRefs(kr: KR, index: DimensionIndex): DimensionTarget[] {
  const out: DimensionTarget[] = [];
  for (const ref of parseDimensionRefs(kr.linkRaw)) {
    const dim = index.dims.get(ref.dimension);
    if (!dim) {
      out.push(unknownTarget(ref.dimension, ref.dimension, ref.path));
      continue;
    }
    const hit = index.live.get(ref.dimension)?.get(ref.key);
    if (hit) {
      out.push(hit);
      continue;
    }
    if (index.deleted.get(ref.dimension)?.has(ref.key)) continue;
    out.push(unknownTarget(ref.dimension, dim.name, ref.path));
  }
  return out;
}

function unknownTarget(
  dimension: string,
  dimensionName: string,
  path: string[]
): DimensionTarget {
  return {
    dimension,
    dimensionName,
    path,
    pathKey: path.join(':'),
    code: path[path.length - 1] ?? '',
    name: path.join(':'),
    color: UNKNOWN_DIMENSION_COLOR,
    registered: false,
    deleted: false,
    depth: path.length,
  };
}

/**
 * 每个维度里，每个**顶层条目**关联到几条 KR（侧栏上的「关联 N 处」）。
 *
 * 子条目的引用算在它所属的顶层条目头上；已下线的目标不算。
 * 派生值，不落盘。
 */
export function countByDimension(
  nodes: Record<string, { krs: KR[] }>,
  dimensions: readonly Dimension[]
): Map<string, Map<string, number>> {
  const index = buildDimensionIndex(dimensions);
  const counts = new Map<string, Map<string, number>>();

  for (const dim of dimensions) {
    const perTop = new Map<string, number>();
    for (const item of dim.items) perTop.set(item.code, 0);
    counts.set(dim.key, perTop);
  }

  for (const node of Object.values(nodes)) {
    for (const kr of node.krs) {
      for (const target of krDimensionRefs(kr, index)) {
        if (!target.registered) continue;
        const top = target.path[0];
        const perTop = counts.get(target.dimension);
        if (perTop && perTop.has(top)) {
          perTop.set(top, (perTop.get(top) ?? 0) + 1);
        }
      }
    }
  }

  return counts;
}
