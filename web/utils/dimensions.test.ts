/**
 * 通用维度索引：不写死产品，任何 `## key` 都按同一套规则处理。
 */

import { describe, it, expect } from 'vitest';
import { buildDimensionIndex, countByDimension, krDimensionRefs } from './dimensions.ts';
import type { Dimension, KR } from '../../shared/types.ts';

function item(
  code: string,
  path: string[],
  extra: Partial<Dimension['items'][number]> = {}
): Dimension['items'][number] {
  return {
    id: `d_${path.join('_')}`,
    code,
    name: code,
    path,
    pathKey: path.join(':'),
    color: '#3b82f6',
    colorExplicit: false,
    deleted: false,
    sections: [],
    children: [],
    ...extra,
  };
}

const dims: Dimension[] = [
  {
    key: 'productions',
    name: '产品',
    order: 0,
    levels: ['产品', '版本'],
    source: 'okr',
    items: [
      item('P', ['P'], {
        color: '#3b82f6',
        children: [item('P1.1', ['P', 'P1.1'], { color: '#3b82f6' })],
      }),
      item('L', ['L'], { color: '#16a34a', children: [item('L1.0', ['L', 'L1.0'], { color: '#16a34a' })] }),
      item('X', ['X'], { deleted: true, children: [item('X1', ['X', 'X1'])] }),
    ],
  },
  {
    key: 'teams',
    name: '团队',
    order: 20,
    levels: [],
    source: 'okr',
    items: [
      item('platform', ['platform'], {
        color: '#e11d48',
        children: [item('web', ['platform', 'web'], { color: '#e11d48' })],
      }),
    ],
  },
];

const kr = (linkRaw: string): KR => ({ linkRaw }) as KR;

describe('buildDimensionIndex', () => {
  const index = buildDimensionIndex(dims);

  it('任意维度 key 都能建索引（不只产品）', () => {
    expect([...index.dims.keys()]).toEqual(['productions', 'teams']);
    expect(index.live.get('teams')?.get('platform:web')?.code).toBe('web');
  });

  it('父条目下线 → 后代继承下线，且不进 live', () => {
    expect(index.live.get('productions')?.has('X')).toBe(false);
    expect(index.live.get('productions')?.has('X:X1')).toBe(false);
    expect(index.deleted.get('productions')?.has('X:X1')).toBe(true);
  });

  it('叶子代码也能查到（迁移前的旧数据只存 P1.1）', () => {
    const hit = index.byCode.get('productions')?.get('P1.1');
    expect(hit?.pathKey).toBe('P:P1.1');
    expect(hit?.color).toBe('#3b82f6');
    // 父条目自己的代码同样能查到
    expect(index.byCode.get('teams')?.get('platform')?.pathKey).toBe('platform');
  });
});

describe('krDimensionRefs', () => {
  const index = buildDimensionIndex(dims);

  it('跨维度的引用都能解析，颜色来自各自条目', () => {
    const refs = krDimensionRefs(kr(' [productions:P:P1.1][teams:platform:web]'), index);
    expect(refs.map((r) => [r.dimension, r.code, r.color, r.depth])).toEqual([
      ['productions', 'P1.1', '#3b82f6', 2],
      ['teams', 'web', '#e11d48', 2],
    ]);
  });

  it('未登记的维度/条目给灰点', () => {
    const refs = krDimensionRefs(kr(' [markets:cn-east][productions:P9]'), index);
    expect(refs).toHaveLength(2);
    expect(refs.every((r) => !r.registered)).toBe(true);
    expect(refs[0].dimensionName).toBe('markets');
    expect(refs[1].dimensionName).toBe('产品');
  });

  it('已下线的目标不画点', () => {
    expect(krDimensionRefs(kr(' [productions:X][productions:X:X1]'), index)).toEqual([]);
  });
});

describe('countByDimension', () => {
  it('子条目引用算在顶层条目头上，按维度分开计', () => {
    const nodes = {
      o1: { krs: [kr(' [productions:P:P1.1][teams:platform:web]')] },
      o2: { krs: [kr(' [productions:P]')] },
    };
    const counts = countByDimension(nodes, dims);
    expect(counts.get('productions')?.get('P')).toBe(2);
    expect(counts.get('productions')?.get('L')).toBe(0);
    expect(counts.get('teams')?.get('platform')).toBe(1);
  });
});
