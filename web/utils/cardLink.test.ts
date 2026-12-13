import { describe, it, expect } from 'vitest';
import { readCardRef, buildCardUrl, findNodeByRef, shortRef } from './cardLink.ts';
import type { Tree, TreeNode } from '../../shared/types.ts';

/** 造一棵只有 displayId 的小树，够 findNodeByRef 用 */
function treeOf(entries: Array<[id: string, displayId: string]>): Tree {
  const nodes: Record<string, TreeNode> = {};
  for (const [id, displayId] of entries) {
    nodes[id] = { id, displayId } as TreeNode;
  }
  return { nodes } as unknown as Tree;
}

describe('shortRef', () => {
  it('去掉开头的 O', () => {
    expect(shortRef('O1')).toBe('1');
    expect(shortRef('O1-2')).toBe('1-2');
    expect(shortRef('O1-2-3')).toBe('1-2-3');
  });
});

describe('readCardRef', () => {
  it('取出 o 参数', () => {
    expect(readCardRef('?o=3-1')).toBe('3-1');
    expect(readCardRef('?foo=1&o=3-1&bar=2')).toBe('3-1');
  });

  it('还认旧写法 ?c=（已经发出去的链接别作废）', () => {
    expect(readCardRef('?c=O3-1')).toBe('O3-1');
  });

  it('没有 / 为空，都当没有', () => {
    expect(readCardRef('')).toBeNull();
    expect(readCardRef('?foo=1')).toBeNull();
    expect(readCardRef('?o=')).toBeNull();
    expect(readCardRef('?o=%20%20')).toBeNull();
  });
});

describe('buildCardUrl', () => {
  it('写成 o=短编号，其余参数留着', () => {
    expect(buildCardUrl('/okr/', '?o=1-1', 'O3-1')).toBe('/okr/?o=3-1');
    expect(buildCardUrl('/okr/', '?tab=2', 'O3-1')).toBe('/okr/?tab=2&o=3-1');
  });

  it('旧参数名 c 不再写，但会被清掉', () => {
    expect(buildCardUrl('/okr/', '?c=O1-1', 'O3-1')).toBe('/okr/?o=3-1');
    expect(buildCardUrl('/okr/', '?c=O1-1', null)).toBe('/okr/');
  });

  it('ref 为 null → 删掉这个参数', () => {
    expect(buildCardUrl('/okr/', '?o=3-1', null)).toBe('/okr/');
    expect(buildCardUrl('/okr/', '?o=3-1&tab=2', null)).toBe('/okr/?tab=2');
  });

  it('pathname 原样保留 —— 页面挂在子路径下也不能被踢到站点根', () => {
    expect(buildCardUrl('/okr/', '', 'O1')).toBe('/okr/?o=1');
    expect(buildCardUrl('/okr/sub/', '', 'O1')).toBe('/okr/sub/?o=1');
  });
});

describe('findNodeByRef', () => {
  const tree = treeOf([
    ['o_0', 'O1'],
    ['o_0_1', 'O1-2'],
    ['o_2_0', 'O3-1'],
  ]);

  it('按编号找得到（短写法）', () => {
    expect(findNodeByRef(tree, '1-2')?.id).toBe('o_0_1');
    expect(findNodeByRef(tree, '3-1')?.id).toBe('o_2_0');
  });

  it('带 O 的全写法也认', () => {
    expect(findNodeByRef(tree, 'O1-2')?.id).toBe('o_0_1');
    expect(findNodeByRef(tree, 'O3-1')?.id).toBe('o_2_0');
  });

  it('大小写不敏感 —— 手打的链接大小写常常对不上', () => {
    expect(findNodeByRef(tree, 'o3-1')?.id).toBe('o_2_0');
    expect(findNodeByRef(tree, 'O3-1')?.id).toBe('o_2_0');
  });

  it('内部 id 也认（?o=o_2_0 照样定位得到）', () => {
    expect(findNodeByRef(tree, 'o_2_0')?.id).toBe('o_2_0');
  });

  it('找不到就是 null —— 别硬凑一张卡出来', () => {
    expect(findNodeByRef(tree, '9-9')).toBeNull();
    expect(findNodeByRef(tree, '')).toBeNull();
    expect(findNodeByRef(null, '1')).toBeNull();
  });
});
