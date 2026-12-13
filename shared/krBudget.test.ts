import { describe, it, expect } from 'vitest';
import { allocateKrLines, maxKrCount, resolveKrBudget } from './krBudget.ts';
import { KR_BUDGET_AUTO, KR_BUDGET_UNLIMITED } from './config.ts';
import type { Tree } from './types.ts';

/** 造一棵只有「几条 KR」的树，够 maxKrCount 用了 */
function treeOf(counts: number[]): Tree {
  const nodes: Record<string, { krs: unknown[] }> = {};
  counts.forEach((c, i) => {
    nodes[`n${i}`] = { krs: Array.from({ length: c }, (_, j) => ({ index: j + 1 })) };
  });
  return { nodes } as unknown as Tree;
}

describe('maxKrCount', () => {
  it('取全树里 KR 最多的那张卡', () => {
    expect(maxKrCount(treeOf([3, 7, 5]))).toBe(7);
    expect(maxKrCount(treeOf([]))).toBe(0);
    expect(maxKrCount(null)).toBe(0);
  });
});

describe('allocateKrLines', () => {
  it('条数等于预算时，每条 KR 各占一行', () => {
    // 7 条 KR、7 行预算 —— 一人一行，谁也不多谁也不少
    expect(allocateKrLines([3, 3, 3, 3, 3, 3, 3], 7)).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });

  it('条数少于预算时，正文长的那条多占几行', () => {
    // 2 条 KR、7 行预算：一条 2 行、一条 3 行
    const out = allocateKrLines([2, 3], 7);
    expect(out).toEqual([2, 3]);
    expect(out.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(7);
  });

  it('长正文优先拿到多出来的行数', () => {
    // 3 条 KR、7 行预算：一条短、一条短、一条很长 —— 长的那条吃下多出来的行
    const out = allocateKrLines([1, 1, 6], 7);
    expect(out).toEqual([1, 1, 5]);
  });

  it('谁都不少于一行 —— 少了就等于这条 KR 没显示', () => {
    const out = allocateKrLines([4, 4, 4], 2);
    expect(out).toEqual([1, 1, 1]);
  });

  it('预算紧的时候正好用满，不浪费也不超出', () => {
    const out = allocateKrLines([3, 3, 3], 7);
    expect(out.reduce((a, b) => a + b, 0)).toBe(7);
    expect(out.every((v) => v >= 1)).toBe(true);
  });

  it('不限行时每条都完整显示', () => {
    expect(allocateKrLines([3, 5], 0)).toEqual([3, 5]);
    expect(allocateKrLines([3, 5], -1)).toEqual([3, 5]);
  });

  it('分给谁都跟 KR 的先后顺序无关（只看正文有多长）', () => {
    const a = allocateKrLines([2, 3, 6], 7);
    const b = allocateKrLines([6, 3, 2], 7);
    expect([...a].sort()).toEqual([...b].sort());
  });

  it('空树不炸', () => {
    expect(allocateKrLines([], 7)).toEqual([]);
  });
});

describe('resolveKrBudget', () => {
  it('auto 从数据里取 —— 全树最多的一条数就是预算', () => {
    expect(resolveKrBudget(KR_BUDGET_AUTO, treeOf([3, 7, 5]))).toBe(7);
  });

  it('空树也至少给一行', () => {
    expect(resolveKrBudget(KR_BUDGET_AUTO, treeOf([]))).toBe(1);
  });

  it('固定档位原样返回，不限行返回 0', () => {
    expect(resolveKrBudget(4, treeOf([3, 7, 5]))).toBe(4);
    expect(resolveKrBudget(KR_BUDGET_UNLIMITED, treeOf([3, 7, 5]))).toBe(0);
  });
});
