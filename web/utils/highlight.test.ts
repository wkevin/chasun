/**
 * 搜索：能不能拿**编号**找着卡。
 *
 * 关联编号（用户故事 `ABC-1292`、Gitea 工单 `#22`）平时不画在卡面上，
 * 但搜编号是刚需 —— 手上有一张用户故事 / 一个 Gitea 工单，
 * 要知道"这条挂在哪个 KR 上"。
 *
 * 命中的编号会**端到卡面上**（见 flow/nodes/OKRCard.tsx 的 `kr-ref-hit`），
 * 所以这里守的是两件事：
 *   - 搜得到（命中集合里有它）
 *   - 命中的是**哪一条** KR（`matches` 里的 krIndex）—— 不然只知道"这张卡有事"，
 *     不知道是哪条 KR 挂着那个编号
 */

import { describe, it, expect } from 'vitest';
import { searchTree } from './highlight.ts';
import { parseMarkdown } from '../../server/domain/parser.ts';

/**
 * 造一棵树：一层，一个 O，两条 KR。
 *
 * 用真的解析器（server/domain/parser.ts）造 —— 关联标记是解析器摘出来的
 * （`KR.linkRaw`），手搓的树会漏掉这一层，测的就不是真的那条路。
 */
function treeOf() {
  return parseMarkdown(
    [
      '# O1',
      '',
      '1. 力控区间 5N~50N —— @张三 #ABC-1292 #22',
      '2. 触觉传感器驱动 #ABC-19 #41 [P1.3]',
      '',
    ].join('\n'),
  );
}

/** 命中的 KR 下标（-1 是标题命中） */
function hitKrIndexes(tree: ReturnType<typeof treeOf>, term: string): number[] {
  return searchTree(tree, term).matches.map((m) => m.krIndex);
}

describe('按编号搜卡', () => {
  it('搜用户故事 id 找得着挂着它的那张卡', () => {
    const tree = treeOf();
    const r = searchTree(tree, 'ABC-1292');
    expect(r.matchedNodeIds).toEqual(['o_0']);
    expect(hitKrIndexes(tree, 'ABC-1292')).toEqual([0]);
  });

  it('带井号、只抄数字，都认', () => {
    const tree = treeOf();
    expect(searchTree(tree, '#ABC-1292').matchedNodeIds).toEqual(['o_0']);
    expect(searchTree(tree, '1292').matchedNodeIds).toEqual(['o_0']);
  });

  it('搜工单编号找得着', () => {
    const tree = treeOf();
    expect(searchTree(tree, '22').matchedNodeIds).toEqual(['o_0']);
    expect(searchTree(tree, '#41').matchedNodeIds).toEqual(['o_0']);
    expect(hitKrIndexes(tree, '41')).toEqual([1]);
  });

  it('撞号的两个都算命中（ABC-19 挂在第 2 条，#22 挂在第 1 条）', () => {
    const tree = treeOf();
    // 第一条 KR 挂着 #22，第二条挂着 ABC-19 / #41
    expect(hitKrIndexes(tree, '19')).toEqual([1]);
    expect(hitKrIndexes(tree, '22')).toEqual([0]);
  });

  it('编号对不上就是搜不到（子串不算命中）', () => {
    const tree = treeOf();
    expect(searchTree(tree, '129').matchedNodeIds).toEqual([]);
    expect(searchTree(tree, 'ABC-129').matchedNodeIds).toEqual([]);
    expect(searchTree(tree, '222').matchedNodeIds).toEqual([]);
  });

  it('产品标记不参与搜索（卡面上是颗色点，没有字可搜）', () => {
    const tree = treeOf();
    expect(searchTree(tree, 'P1.3').matchedNodeIds).toEqual([]);
  });

  it('正文照旧能搜（这次改动没把原来的搜索弄坏）', () => {
    const tree = treeOf();
    expect(searchTree(tree, '力控').matchedNodeIds).toEqual(['o_0']);
    expect(searchTree(tree, '触觉传感器').matchedNodeIds).toEqual(['o_0']);
  });

  it('搜编号命中的是**挂着它的那条 KR**，不是碰巧提到它的那条', () => {
    const tree = treeOf();
    // ABC-1292 挂在第 1 条 KR 上；第 2 条没有它
    const r = searchTree(tree, 'ABC-1292');
    expect(r.matches.every((m) => m.krIndex === 0)).toBe(true);
  });
});
