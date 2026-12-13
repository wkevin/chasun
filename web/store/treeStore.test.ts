/**
 * 搜索在 store 里的三件事。
 *
 * 这三条曾经各是一个真 bug：
 *   1. **词和扫描结果分家** —— 框里显示的是一份，正在扫的是另一份，
 *      "搜出来的"和"看到的"对不上。
 *   2. **去抖把 Enter 也吞了** —— 刚打完字立刻按 Enter，命中集合还是
 *      上一个词的，跳过去的是张不相干的卡（"enter 开始搜索"按了没反应）。
 *   3. **Esc 把刚搜到的扔了** —— 想跳出去看一眼命中，Esc 顺手把搜索清了。
 *
 * 第 3 条现在归 Shortcuts / SearchBar 管（焦点与按键的语义），
 * 这里守的是前两条：词的时机、去抖的边界。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTreeStore } from './treeStore.ts';
import type { Tree, TreeNode } from '../../shared/types.ts';

/** 造一棵小树：两个顶层 O，各带一条 KR。够搜索用。 */
function treeOf(): Tree {
  const node = (
    id: string,
    title: string,
    krText: string,
    childIds: string[] = [],
  ): TreeNode =>
    ({
      id,
      displayId: id,
      aliases: [],
      parentId: null,
      level: 1,
      title,
      status: null,
      descriptions: [],
      krs: [{ id: `${id}_kr0`, index: 1, text: krText, children: [], raw: '', rawLines: [], span: [0, 0], indent: '', bullet: '', prefix: '', ownerSep: '' }],
      childIds,
      rawHeader: '',
      rawHeaderHashes: '#',
      headerWrap: '',
      rawLines: [],
      rawTrailer: [],
    }) as unknown as TreeNode;

  const a = node('o_a', '力控方案', '力控接口与最大力矩保护');
  const b = node('o_b', '触觉技术', '触觉传感与标定');
  return {
    preamble: '',
    headerBase: 1,
    headerWrap: '',
    rootIds: ['o_a', 'o_b'],
    nodes: { o_a: a, o_b: b },
    productions: [],
    dimensions: [],
  };
}

const store = () => useTreeStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  store().applyTree(treeOf());
  store().clearSearch();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('搜索词与扫描结果', () => {
  it('词立刻进 store（框里显示什么就是什么）', () => {
    store().setSearchTerm('力控');
    expect(store().searchTerm).toBe('力控');
  });

  it('扫描去抖 200ms —— 打字时不必每敲一下都扫整棵树', () => {
    store().setSearchTerm('力控');
    expect(store().search.matchedNodeIds).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(store().search.matchedNodeIds).toEqual(['o_a']);
  });

  it('连续打字只扫最后一次（前一次的去抖被取消）', () => {
    store().setSearchTerm('力');
    vi.advanceTimersByTime(100);
    store().setSearchTerm('力控');
    vi.advanceTimersByTime(100);
    // 已经过了 200ms，但最后一次改动才过了 100ms —— 还没到扫描的时候
    expect(store().search.matchedNodeIds).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(store().search.matchedNodeIds).toEqual(['o_a']);
  });

  it('空词扫出空结果', () => {
    store().setSearchTerm('力控');
    vi.advanceTimersByTime(200);
    store().setSearchTerm('');
    vi.advanceTimersByTime(200);
    expect(store().search.matchedNodeIds).toHaveLength(0);
    expect(store().search.term).toBe('');
  });
});

describe('flushSearch —— "刚打完字就按 Enter"', () => {
  it('立刻扫出刚打的那个词（不等去抖）', () => {
    store().setSearchTerm('触觉');
    expect(store().search.matchedNodeIds).toHaveLength(0); // 去抖还没到
    store().flushSearch();
    expect(store().search.matchedNodeIds).toEqual(['o_b']);
  });

  it('词没变就不重扫 —— 扫描结果换了对象，画布会重排一次', () => {
    store().setSearchTerm('力控');
    vi.advanceTimersByTime(200);
    const before = store().search;
    store().flushSearch();
    expect(store().search).toBe(before);
  });

  it('focusNextMatch 会自己补上欠着的扫描 —— 按 Enter 跳到的是刚打的那个词', () => {
    // 先搜"力控"，让命中集合落在 o_a 上
    store().setSearchTerm('力控');
    vi.advanceTimersByTime(200);
    expect(store().search.matchedNodeIds).toEqual(['o_a']);

    // 马上改成"触觉"并按 Enter（去抖还没到，命中集合还指着 o_a）
    store().setSearchTerm('触觉');
    const jumped = store().focusNextMatch(1);

    // 跳到的是"触觉"命中的 o_b，不是上一轮残留的 o_a
    expect(jumped).toBe('o_b');
    expect(store().selectedId).toBe('o_b');
  });
});

describe('clearSearch —— 彻底退出搜索', () => {
  it('词和高亮一起清掉', () => {
    store().setSearchTerm('力控');
    vi.advanceTimersByTime(200);
    expect(store().search.matchedNodeIds).toHaveLength(1);

    store().clearSearch();
    expect(store().searchTerm).toBe('');
    expect(store().search.matchedNodeIds).toHaveLength(0);
  });

  it('清掉之后待着的去抖也一并取消（不会又扫回来）', () => {
    store().setSearchTerm('力控');
    store().clearSearch();
    vi.advanceTimersByTime(500);
    expect(store().search.matchedNodeIds).toHaveLength(0);
  });
});
