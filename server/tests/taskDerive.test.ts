/**
 * 任务字段的自动推导（纯函数）。
 *
 * 盯三条：
 *   - **产品不推导**：这里只收集「关联 OKR」的引用位置（行末尾巴才算）；
 *   - 人工改过的值不被同步覆盖 —— 这条在 taskStore.test.ts 里钉；
 *   - 认不出的 label 一律返回 null / 默认值，不乱猜。
 */

import { describe, it, expect } from 'vitest';
import { parseMarkdown } from '../domain/parser.ts';
import {
  buildDerivationContext,
  deriveTaskFields,
  difficultyFromLabels,
  priorityFromLabels,
  workflowStatusFromLabels,
} from '../tasks/derive.ts';

const MD = `# Production

## P

### P1.3

- 交付任务
  - 7.13 交付 3 套 #12

## L

- 产品目标
  - 链接 #9

# O1 第一件事

1. 传感器采集 —— @甲 [P] #5 #6
2. 没有产品标记的一条 #7
3. 正文里提到 #5 但不在行末
`;

const ctx = buildDerivationContext(parseMarkdown(MD));

describe('关联 OKR（产品不推导）', () => {
  it('KR 行尾引用了这条 issue：记下是哪张卡（只到 O 这一级）', () => {
    const derived = deriveTaskFields({ number: 5, labels: [], state: 'open' }, ctx);
    expect(derived.okrRefs).toEqual([
      { kind: 'kr', label: 'O1', nodeId: expect.any(String), displayId: 'O1', krIndex: 1 },
    ]);
  });

  it('同一张卡的几条 KR 引用同一条 issue：列上只出现一次（记的是第一条）', () => {
    const md = `# O1 第一件事

1. 甲 #5
2. 乙 #5
`;
    const c = buildDerivationContext(parseMarkdown(md));
    const refs = deriveTaskFields({ number: 5, labels: [], state: 'open' }, c).okrRefs;
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ kind: 'kr', label: 'O1', krIndex: 1 });
  });

  it('# Production 段里的条目：记下产品/版本代码', () => {
    const derived = deriveTaskFields({ number: 12, labels: [], state: 'open' }, ctx);
    expect(derived.okrRefs[0]).toMatchObject({
      kind: 'dimension',
      dimension: 'productions',
      code: 'P:P1.3',
      production: 'P1.3',
    });
  });

  it('产品自己的段（不是版本）用产品代码', () => {
    expect(deriveTaskFields({ number: 9, labels: [], state: 'open' }, ctx).okrRefs[0]).toMatchObject({
      kind: 'dimension',
      dimension: 'productions',
      code: 'L',
      production: 'L',
    });
  });

  it('没被引用的 issue 没有关联', () => {
    expect(deriveTaskFields({ number: 99, labels: [], state: 'open' }, ctx).okrRefs).toEqual([]);
  });

  it('正文中间出现的 #5 不算引用（只认行末尾巴）', () => {
    const refs = deriveTaskFields({ number: 5, labels: [], state: 'open' }, ctx).okrRefs;
    expect(refs).toHaveLength(1);
  });

  it('OKR.md 读不到时是空索引：照样能推导标签那几项', () => {
    const empty = { byIssue: new Map(), knownDimensions: new Map() };
    const derived = deriveTaskFields({ number: 1, labels: ['P2'], state: 'open' }, empty);
    expect(derived.okrRefs).toEqual([]);
    expect(derived.priority).toBe('P2');
  });
});

describe('优先级 / 难度 / 状态从 label 推', () => {
  it('优先级：只有高 / 中 / 低 —— 紧急和 P0 都归到高', () => {
    expect(priorityFromLabels(['优先级/P1'])).toBe('P1');
    expect(priorityFromLabels(['P2'])).toBe('P2');
    expect(priorityFromLabels(['高优先级'])).toBe('P1');
    expect(priorityFromLabels(['紧急'])).toBe('P1');
    expect(priorityFromLabels(['P0'])).toBe('P1');
    expect(priorityFromLabels(['低优先级'])).toBe('P3');
  });

  it('认不出就是 null（不乱猜）', () => {
    expect(priorityFromLabels(['对齐', 'SDK', 'P1.3'])).toBeNull();
    expect(difficultyFromLabels(['对齐', '对齐'])).toBeNull();
  });

  it('难度：只有高 / 中 / 低 —— 特大和 XL 都归到高', () => {
    expect(difficultyFromLabels(['难度/S'])).toBe('S');
    expect(difficultyFromLabels(['L'])).toBe('L');
    expect(difficultyFromLabels(['xl'])).toBe('L');
    expect(difficultyFromLabels(['特大'])).toBe('L');
    expect(difficultyFromLabels(['简单'])).toBe('S');
    expect(difficultyFromLabels(['困难'])).toBe('L');
  });

  it('SDK 这种词不会被当成难度 S', () => {
    expect(difficultyFromLabels(['SDK'])).toBeNull();
  });

  it('状态：阻塞 > 挂起 > 开发中（待开始也归开发中）', () => {
    expect(workflowStatusFromLabels([])).toBe('running');
    expect(workflowStatusFromLabels(['挂起'])).toBe('paused');
    expect(workflowStatusFromLabels(['阻塞'])).toBe('blocked');
    expect(workflowStatusFromLabels(['待开始'])).toBe('running');
    // 两个都命中时，越「不能动」的越优先
    expect(workflowStatusFromLabels(['挂起', '阻塞'])).toBe('blocked');
  });
});
