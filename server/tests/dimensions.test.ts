/**
 * `# dimensions` 段 + `[dim:code:code]` 引用。
 *
 * 守三件事：
 *   1. 维度段在 preamble 里逐字节 round-trip，不进入 OKR 树；
 *   2. `##` 维度 / `###` 条目 / `####` 子项的层级与元信息解析正确；
 *   3. 旧 `# Production` / `[P]` 仍能兼容，新语法与旧标记互不误伤。
 */

import { describe, it, expect } from 'vitest';
import { parseMarkdown, parseDimensionsMarkdown, setTreeDimensions } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import {
  parseDimensionRefs,
  parseLinks,
  splitLinkTail,
} from '../../shared/links.ts';

const SAMPLE = `# dimensions

## productions
> 名称: 产品
> 层级: 产品 / 版本

### P
> 名称: 星巧 P
> 颜色: #3B82F6

- 产品目标
  - 让灵巧手成为生产力工具

#### P1.1
> 名称: P 1.1

- 硬件参数
  - **22DoF**：17 主
- 性能指标
  - 负载 ≥5kg
  - **触觉传感器**
    - 分辨率≤0.1N

### L
> 名称: 星巧 L

#### L1.0
- 硬件参数
  - **17DoF**：7 主动

## teams
> 名称: 团队
> 顺序: 20

### platform
> 名称: 平台组

- 职责
  - 驱动 / SDK

### web
> 名称: Web 小组

- 职责
  - 画布前端

---

# O1 把产品做出来

1. 完成核心功能 —— @我 [productions:P:P1.1]
2. 上线并收集反馈 —— @我
`;

describe('# dimensions 解析', () => {
  const tree = parseMarkdown(SAMPLE);

  it('维度、条目、子项的层级与元信息', () => {
    expect(tree.dimensions.map((d) => d.key)).toEqual(['productions', 'teams']);

    const products = tree.dimensions[0];
    expect(products.name).toBe('产品');
    expect(products.levels).toEqual(['产品', '版本']);
    expect(products.items.map((i) => i.code)).toEqual(['P', 'L']);

    const p = products.items[0];
    expect(p.name).toBe('星巧 P');
    expect(p.color).toBe('#3B82F6');
    expect(p.pathKey).toBe('P');
    expect(p.children[0].code).toBe('P1.1');
    expect(p.children[0].path).toEqual(['P', 'P1.1']);
    expect(p.children[0].pathKey).toBe('P:P1.1');
    // 子条目继承父条目颜色
    expect(p.children[0].color).toBe('#3B82F6');

    expect(p.sections.map((s) => s.label)).toEqual(['产品目标']);
    const perf = p.children[0].sections.find((s) => s.label === '性能指标');
    expect(perf?.items.map((i) => i.text)).toEqual(['负载 ≥5kg', '**触觉传感器**']);
    expect(perf?.items[1].children[0].text).toBe('分辨率≤0.1N');
  });

  it('不同顶层条目按登记顺序取不同色系', () => {
    const [p, l] = tree.dimensions[0].items;
    expect(p.color).toBe('#3B82F6');
    expect(l.color).not.toBe(p.color);
  });

  it('旧 UI 的 productions 兼容视图由 productions 维度派生', () => {
    expect(tree.productions.map((p) => p.code)).toEqual(['P', 'L']);
    expect(tree.productions[0].versions.map((v) => v.code)).toEqual(['P1.1']);
  });

  it('KR 行尾的维度引用原样留在 linkRaw 里', () => {
    const root = tree.nodes[tree.rootIds[0]];
    expect(root.krs[0].linkRaw).toContain('[productions:P:P1.1]');
    expect(parseDimensionRefs(root.krs[0].linkRaw)).toEqual([
      { dimension: 'productions', path: ['P', 'P1.1'], key: 'P:P1.1' },
    ]);
  });

  it('parse → serialize 字节级一致', () => {
    expect(serializeTree(tree)).toBe(SAMPLE);
  });
});

describe('旧 # Production 兼容', () => {
  const legacy = `# Production

## P
> 颜色: #3B82F6

- 产品目标
  - 让灵巧手成为生产力工具

### P1.1
- 硬件参数
  - **22DoF**：17 主

---

# O1 把产品做出来

1. 完成核心功能 —— @我 [P1.1]
`;

  it('没有 # dimensions 时合成 productions 维度', () => {
    const tree = parseMarkdown(legacy);
    expect(tree.dimensions).toHaveLength(1);
    const d = tree.dimensions[0];
    expect(d.key).toBe('productions');
    expect(d.source).toBe('legacy');
    expect(d.items[0].code).toBe('P');
    expect(d.items[0].children[0].code).toBe('P1.1');
    expect(d.items[0].children[0].pathKey).toBe('P:P1.1');
  });

  it('旧文件仍然字节级 round-trip', () => {
    expect(serializeTree(parseMarkdown(legacy))).toBe(legacy);
  });

  it('同时存在时以 # dimensions 为准', () => {
    const both = SAMPLE.replace(
      '# dimensions',
      '# Production\n\n## OLD\n\n---\n\n# dimensions'
    );
    const tree = parseMarkdown(both);
    expect(tree.dimensions.map((d) => d.key)).toEqual(['productions', 'teams']);
    expect(tree.dimensions.some((d) => d.items.some((i) => i.code === 'OLD'))).toBe(false);
    expect(serializeTree(tree)).toBe(both);
  });
});

describe('维度标记语法', () => {
  it('新标记解析为 dimension + path', () => {
    expect(parseLinks('[productions:P]')).toEqual([
      { kind: 'dim', dimension: 'productions', key: 'P', path: ['P'] },
    ]);
    expect(parseLinks('[productions:P:P1.1]')).toEqual([
      { kind: 'dim', dimension: 'productions', key: 'P:P1.1', path: ['P', 'P1.1'] },
    ]);
    expect(parseLinks('[teams:platform:web]')[0]).toMatchObject({
      kind: 'dim',
      dimension: 'teams',
      path: ['platform', 'web'],
    });
  });

  it('与旧标记不冲突', () => {
    expect(parseLinks('#ABC-1292')[0]).toMatchObject({ kind: 'story' });
    expect(parseLinks('#1')[0]).toMatchObject({ kind: 'issue' });
    expect(parseLinks('[P]')[0]).toMatchObject({ kind: 'prod', key: 'P' });
    expect(parseLinks('[P1.3]')[0]).toMatchObject({ kind: 'prod', key: 'P1.3' });
    expect(parseLinks('[productions:P][teams:platform]')).toHaveLength(2);
  });

  it('不合法的形状不认', () => {
    expect(parseLinks('[productions:]')).toEqual([]);
    expect(parseLinks('[Productions:P]')).toEqual([]);
    expect(parseLinks('[P:P1.1]')).toEqual([]);
    // parseLinks 是全文扫描（搜索用）；"只认行末"由 splitLinkTail 守。
    expect(parseLinks('[productions:P:P1.1]。[productions:P]')).toHaveLength(2);
  });

  it('只认行末尾巴，正文中间的引用不摘', () => {
    expect(splitLinkTail('见 [productions:P] 的说明')).toEqual({
      content: '见 [productions:P] 的说明',
      linkRaw: '',
    });
    expect(splitLinkTail('完成 —— @我 [productions:P:P1.1]')).toEqual({
      content: '完成 —— @我',
      linkRaw: ' [productions:P:P1.1]',
    });
    expect(splitLinkTail('完成 —— @我 #ABC-1 [productions:P]')).toEqual({
      content: '完成 —— @我',
      linkRaw: ' #ABC-1 [productions:P]',
    });
    // 尾巴后面再跟标点就不认（与 `[P]。` 的既有规则一致）
    expect(splitLinkTail('完成 —— @我 [productions:P]。').linkRaw).toBe('');
  });
});

describe('独立 DIMENSIONS.md', () => {
  const FILE = `# dimensions

## region
> 名称: 区域

### A
#### A1
- 任务
  - 站点上线 #3

## team
### dev
`;

  it('整份文件就是一个维度段', () => {
    const dims = parseDimensionsMarkdown(FILE);
    expect(dims.map((d) => d.key)).toEqual(['region', 'team']);
    expect(dims[0].name).toBe('区域');
    expect(dims[0].items[0].children[0].pathKey).toBe('A:A1');
    expect(dims[0].items[0].children[0].sections[0].items[0].linkRaw).toBe(' #3');
  });

  it('没有 # dimensions 标题、直接从 ## 开始也认', () => {
    const noHeading = FILE.replace(/^# dimensions\n\n/, '');
    const dims = parseDimensionsMarkdown(noHeading);
    expect(dims.map((d) => d.key)).toEqual(['region', 'team']);
  });

  it('一级标题直接就是 key（不再需要 # dimensions 包裹）', () => {
    const dims = parseDimensionsMarkdown(`# region
> 名称: 区域

## A
> 名称: 东区

### A1
- 任务
  - 站点上线 #3

# team
## dev
`);
    expect(dims.map((d) => d.key)).toEqual(['region', 'team']);
    expect(dims[0].name).toBe('区域');
    expect(dims[0].items[0].code).toBe('A');
    expect(dims[0].items[0].name).toBe('东区');
    expect(dims[0].items[0].children[0].pathKey).toBe('A:A1');
    expect(dims[0].items[0].children[0].sections[0].items[0].linkRaw).toBe(' #3');
    expect(dims[1].items[0].code).toBe('dev');
  });

  it('setTreeDimensions 同步旧 productions 兼容视图', () => {
    const tree = parseMarkdown('# O1 目标\n\n1. 一条 KR\n');
    const dims = parseDimensionsMarkdown(`## productions\n### P\n#### P1.1\n`);
    setTreeDimensions(tree, dims);
    expect(tree.dimensions[0].key).toBe('productions');
    expect(tree.productions.map((p) => p.code)).toEqual(['P']);
    expect(tree.productions[0].versions.map((v) => v.code)).toEqual(['P1.1']);
  });

  it('独立文件里没有 productions 时，兼容视图清空', () => {
    const tree = parseMarkdown(`# Production\n\n## OLD\n\n---\n\n# O1 目标\n`);
    expect(tree.productions).toHaveLength(1);
    setTreeDimensions(tree, parseDimensionsMarkdown(`## teams\n### dev\n`));
    expect(tree.productions).toEqual([]);
    expect(tree.dimensions.map((d) => d.key)).toEqual(['teams']);
  });
});
