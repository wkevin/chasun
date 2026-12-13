/**
 * KR ↔ 用户故事的关联 —— 纯算术，两份数据一拼就有：
 *   - 树里每条 KR 行尾的 `#ABC-xxxx`（关联的**标识**）
 *   - CSV 查表来的故事详情（标题 / 状态 / 负责人）
 *
 * 关联本身只存在于文档里，所以插删目标、调 KR 顺序、改 KR 正文都不会让它跑偏；
 * CSV 只是查表，缺一条就少显示一条，不会连累别的关联。
 */

import type { Tree, UserStory } from '../../shared/types.ts';
import { parseUsIds } from '../../shared/links.ts';

export interface UsLinks {
  /** `${nodeId}/${krId}` → 这条 KR 关联的用户故事 */
  byKr: Map<string, UserStory[]>;
  /** `${nodeId}/${krId}` → 这条 KR 的「未完成/总数」 */
  counts: Map<string, KrUsCount>;
  /** CSV 里没被任何 KR 引用的 —— 游离在 OKR 之外的故事 */
  unlinked: UserStory[];
  /** 文档里写了、但 CSV 里没有的标识（CSV 换了或删过这条） */
  unknownIds: string[];
  /** 一共关联上的故事数（按故事去重） */
  linkedCount: number;
}

/** 一条 KR 在树里的唯一键（kr_<n> 只在所属节点内唯一，所以要带 nodeId） */
export const krKey = (nodeId: string, krId: string) => `${nodeId}/${krId}`;

/**
 * 这个状态算不算「未完成」。
 *
 * 已完成、已废弃都不算 —— 两者都不会再动了。已废弃尤其要排除：它只是被放弃了，
 * 并不是"还在做"，算进未完成会让一条早就收尾的 KR 永远显示着有活要干。
 */
export function isUnfinished(status: string): boolean {
  return status !== '已完成' && status !== '已废弃';
}

/** 一条 KR 关联的用户故事数：未完成几个 / 一共几个 */
export interface KrUsCount {
  /** 还在推进的 */
  unfinished: number;
  /** 关联上的总数 */
  total: number;
}

export function computeUsLinks(
  tree: Tree | null,
  stories: Record<string, UserStory> | null
): UsLinks {
  const byKr = new Map<string, UserStory[]>();
  const counts = new Map<string, KrUsCount>();
  const linked = new Set<string>();
  const unknownIds: string[] = [];

  if (tree && stories) {
    for (const node of Object.values(tree.nodes)) {
      for (const kr of node.krs) {
        const ids = parseUsIds(kr.linkRaw);
        if (ids.length === 0) continue;
        const list: UserStory[] = [];
        for (const id of ids) {
          const s = stories[id];
          if (!s) {
            if (!unknownIds.includes(id)) unknownIds.push(id);
            continue;
          }
          list.push(s);
          linked.add(id);
        }
        if (list.length === 0) continue;
        const key = krKey(node.id, kr.id);
        byKr.set(key, list);
        counts.set(key, {
          unfinished: list.filter((s) => isUnfinished(s.status)).length,
          total: list.length,
        });
      }
    }
  }

  const unlinked = stories
    ? Object.values(stories).filter((s) => !linked.has(s.id))
    : [];

  return { byKr, counts, unlinked, unknownIds, linkedCount: linked.size };
}
