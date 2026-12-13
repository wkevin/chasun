/**
 * 卡面上「KR 区怎么分行」。
 *
 * 规则（用户定的）：
 *   1. **m = 全树里 KR 最多的那张卡有几条 KR** —— 这就是每张卡 KR 区的行数上限；
 *   2. KR 少于 m 的卡，每条 KR 可以占好几行（正文长的那条多占）；
 *   3. KR 正好 m 条的卡，每条 KR 各占一行，多出来的字收成「…」。
 *
 * 于是所有卡片的 KR 区**一样高**（预算紧的时候），差别只在每条 KR 拿到几行 ——
 * 树扫下来是一排等高的卡，而不是有的高有的矮。
 *
 * 分配用 **max-min 公平**：先给每条 KR 一行（谁都不少于一行 —— 少了就等于
 * 这条 KR 没显示），剩下的行数按「谁还想要」分：想要得多的先拿，但大家能拿到的
 * **上限一样多**才轮到下一条。所以「谁拿多少」只取决于正文有多长，跟 KR 的
 * 先后顺序无关 —— 排在前面不会多吃到一行。
 */

import type { Tree } from './types.ts';
import { KR_BUDGET_AUTO, KR_BUDGET_UNLIMITED } from './config.ts';

/** 全树里 KR 最多的那张卡有几条 KR —— 也就是 m */
export function maxKrCount(tree: Tree | null | undefined): number {
  if (!tree) return 0;
  let max = 0;
  for (const id of Object.keys(tree.nodes)) {
    const n = tree.nodes[id];
    const c = n?.krs.length ?? 0;
    if (c > max) max = c;
  }
  return max;
}

/**
 * 把行数预算分给各条 KR。
 *
 * @param naturals 每条 KR 完整显示时占几行（≥ 1）
 * @param budget   整张卡的 KR 区一共几行；≤ 0 = 不限行
 * @returns 每条 KR 分到几行（≥ 1，且不超过它自己需要的行数）
 */
export function allocateKrLines(naturals: number[], budget: number): number[] {
  const n = naturals.length;
  if (n === 0) return [];
  // 不限行：每条都完整显示
  if (budget <= 0) return naturals.map((v) => Math.max(1, v));

  // 每条 KR 先占一行 —— 剩下的行数才是可分的
  const caps = naturals.map((v) => Math.max(0, v - 1));
  const extra = Math.max(0, budget - n);
  const total = caps.reduce((s, c) => s + c, 0);
  // 预算够宽：谁都不必被裁，全部完整显示（卡比预算矮，这很正常）
  if (extra >= total) return naturals.map((v) => Math.max(1, v));

  // max-min 公平：找最大的 c，使 sum(min(cap_i, c)) ≤ extra
  let lo = 0;
  let hi = Math.max(...caps);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sum = caps.reduce((s, c) => s + Math.min(c, mid), 0);
    if (sum <= extra) lo = mid;
    else hi = mid - 1;
  }
  const c = lo;
  const used = caps.reduce((s, x) => s + Math.min(x, c), 0);
  const out = caps.map((x) => 1 + Math.min(x, c));

  // 余数（extra - used）分给还没吃饱的：每人再加一行，谁也不多谁也不少。
  // 余数一定比「还没吃饱的人」少（c 已是最大可行值），所以每人最多加一行。
  let leftover = extra - used;
  for (let i = 0; i < out.length && leftover > 0; i++) {
    if (caps[i] > c) {
      out[i] += 1;
      leftover -= 1;
    }
  }
  return out;
}

/**
 * 预算档位 → 实际几行。
 *
 * `auto` 从数据里取 m；固定档位原样返回；不限行返回 0。
 * 树是空的时候 auto 退成 1 行（总不能是 0 —— 0 在这里表示「不限行」）。
 */
export function resolveKrBudget(mode: number, tree: Tree | null | undefined): number {
  if (mode === KR_BUDGET_UNLIMITED) return KR_BUDGET_UNLIMITED;
  if (mode === KR_BUDGET_AUTO) return Math.max(1, maxKrCount(tree));
  return Math.max(1, mode);
}
