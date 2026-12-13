/**
 * 产品登记表（`# Production` 段）。
 *
 * 产品**不是 OKR 的一条层级**，是一条**正交的坐标轴**：
 * 树是软件视角，侧栏是产品视角，两边靠 KR 行末的 `[P]` / `[P1.3]` 标记缝起来。
 *
 * 这里盯三件事：
 *   1. 产品段能被认出来，段/条目/嵌套解析得对；
 *   2. 产品段**不进 OKR 树** —— 顶层 O 的编号一个字都不许挪
 *      （挪了，存量的分享链接 `?o=3-1` 就全指到别的卡上）；
 *   3. `[P]` / `[P1.3]` 标记进「关联尾巴」，字节级 round-trip 不受影响。
 */

import { describe, it, expect } from 'vitest';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import { patchKR } from '../domain/mutations.ts';
import { parseProductionCodes, parseUsIds, parseIssueNumbers } from '../../shared/links.ts';
import { familyColor, isDeletedTitle, stripDeleted } from '../../shared/production.ts';

const MD = `# Production

## P

- 产品目标
  - https://example.com/p
- 硬件参数
  - 20DoF/13 主动

### ~~P1.2~~

- 交付任务
  - 7.30 交付 5 套 —— @张三 #ABC-6

### P1.3

- 产品目标
- 硬件参数
  - **22DoF**：17 主
- 性能指标
  - 负载 ≥5kg
  - **触觉传感器**（在 V1.2 基础上新增）
    - 分辨率≤0.1N
    - 反馈频率 100hz
- 算法要求
  - 高可用度的**位控**算法 —— @张三 @王五 #3
- 交付任务
  - 7.13 交付 3 套 (WAIC 展会 2 套) #ABC-33

## L

- 产品目标
  - 简化腱绳手、人手大小 @钱七

### L1.0

- 硬件参数
  - **17DoF**：7 主动

# 驱动

## 机电

1. 含位控接口 + 最大力矩保护 —— @张三 #ABC-6 #6

## 触觉

1. 全手触觉阵列落地 —— @王五 #ABC-19 [P1.3]
2. 触觉（0.5N~25N、精度 ≤0.5N） —— @王五 @赵六 #4 #ABC-1308 [L]
`;

function parse(): ReturnType<typeof parseMarkdown> {
  return parseMarkdown(MD);
}

/** 树里第一条 KR（「驱动 → 机电」下的那条） */
function firstKr(tree: ReturnType<typeof parseMarkdown>) {
  const root = tree.nodes[tree.rootIds[0]];
  const child = tree.nodes[root.childIds[0]];
  return child.krs[0];
}

describe('产品段：认得出来', () => {
  it('解析出两款产品', () => {
    const tree = parse();
    expect(tree.productions.map((p) => p.code)).toEqual(['P', 'L']);
  });

  it('颜色按色系取：产品拿第 0 档，所有机型共用同一档', () => {
    const tree = parse();
    expect(tree.productions[0].color).toBe(familyColor(0, 0));
    expect(tree.productions[1].color).toBe(familyColor(1, 0));
    expect(tree.productions[0].colorExplicit).toBe(false);
    // 机型：与产品同色（只差大小）
    expect(tree.productions[0].versions[0].color).toBe(familyColor(0, 0));
    expect(tree.productions[0].versions[1].color).toBe(familyColor(0, 0));
  });


  it('版本解析得对，下线的那个标出来', () => {
    const tree = parse();
    const p = tree.productions[0];
    expect(p.versions.map((v) => v.title)).toEqual(['P1.2', 'P1.3']);
    expect(p.versions[0].deleted).toBe(true);
    expect(p.versions[1].deleted).toBe(false);
    expect(p.versions[1].code).toBe('P1.3');
  });

  it('段名与条目分开：五个段各归各位', () => {
    const tree = parse();
    const v = tree.productions[0].versions[1];
    expect(v.sections.map((s) => s.label)).toEqual([
      '产品目标',
      '硬件参数',
      '性能指标',
      '算法要求',
      '交付任务',
    ]);
    // 空段就是空段（文件里只写了段名）
    expect(v.sections[0].items).toHaveLength(0);
  });

  it('条目与嵌套子条目', () => {
    const tree = parse();
    const v = tree.productions[0].versions[1];
    const perf = v.sections.find((s) => s.label === '性能指标')!;
    expect(perf.items).toHaveLength(2);
    expect(perf.items[1].text).toBe('**触觉传感器**（在 V1.2 基础上新增）');
    expect(perf.items[1].children.map((c) => c.text)).toEqual([
      '分辨率≤0.1N',
      '反馈频率 100hz',
    ]);
  });

  it('条目上的负责人与关联尾巴照旧拆出来', () => {
    const tree = parse();
    const v = tree.productions[0].versions[1];
    const algo = v.sections.find((s) => s.label === '算法要求')!;
    expect(algo.items[0].owner).toBe('@张三 @王五');
    expect(parseIssueNumbers(algo.items[0].linkRaw)).toEqual([3]);
    const deliver = v.sections.find((s) => s.label === '交付任务')!;
    expect(parseUsIds(deliver.items[0].linkRaw)).toEqual(['ABC-33']);
  });

  it('产品自己也可以有段（L 的产品目标）', () => {
    const tree = parse();
    const l = tree.productions[1];
    expect(l.sections.map((s) => s.label)).toEqual(['产品目标']);
    expect(l.sections[0].items[0].text).toContain('简化腱绳手');
  });

  it('下线的判定：标题被 ~~ 划掉', () => {
    expect(isDeletedTitle('~~P1.2~~')).toBe(true);
    expect(isDeletedTitle('P1.3')).toBe(false);
    expect(stripDeleted('~~P1.2~~')).toBe('P1.2');
  });
});

describe('产品段：不进 OKR 树', () => {
  it('顶层 O 只有树里那些，编号没挪', () => {
    const tree = parse();
    expect(tree.rootIds).toHaveLength(1);
    expect(tree.nodes[tree.rootIds[0]].displayId).toBe('O1');
    expect(tree.nodes[tree.rootIds[0]].title).toBe('驱动');
  });

  it('产品节点不进 tree.nodes（id 不撞号）', () => {
    const tree = parse();
    const treeIds = new Set(Object.keys(tree.nodes));
    const prodIds = tree.productions.flatMap((p) => [
      p.id,
      ...p.versions.map((v) => v.id),
    ]);
    for (const id of prodIds) expect(treeIds.has(id)).toBe(false);
  });

  it('产品段放在正文之后就不提起（当普通标题，不丢内容）', () => {
    const md = `说明

# O1 目标

1. 一条 KR

# Production

## P

- 硬件参数
  - 20DoF
`;
    const tree = parseMarkdown(md);
    expect(tree.productions).toHaveLength(0);
    expect(serializeTree(tree)).toBe(md);
  });
});

describe('产品标记 `[P]` / `[P1.3]`：进「关联尾巴」', () => {
  it('整款产品与版本级标记都认得', () => {
    const tree = parse();
    const kr = tree.nodes[tree.rootIds[0]].childIds
      .map((id) => tree.nodes[id])
      .find((n) => n.title === '触觉')!.krs[0];
    expect(kr.linkRaw).toBe(' #ABC-19 [P1.3]');
    expect(parseProductionCodes(kr.linkRaw)).toEqual(['P1.3']);
    expect(parseUsIds(kr.linkRaw)).toEqual(['ABC-19']);
  });

  it('`—— owner` 之后的标记不会被吞进 owner', () => {
    const tree = parse();
    const kr = firstKr(tree);
    expect(kr.owner).toBe('@张三');
    expect(kr.text).not.toContain('[P');
  });

  it('issue 标记不受影响', () => {
    const tree = parseMarkdown(`# O1 目标

1. 一条 KR #12 [P]
`);
    const kr = tree.nodes[tree.rootIds[0]].krs[0];
    expect(parseIssueNumbers(kr.linkRaw)).toEqual([12]);
    expect(parseProductionCodes(kr.linkRaw)).toEqual(['P']);
  });
});

describe('round-trip：字节级一致', () => {
  it('parse → serialize 与原文逐字节相同', () => {
    expect(serializeTree(parse())).toBe(MD);
  });

  it('改一条 KR 的文字，产品段与标记都不受影响', () => {
    const tree = parse();
    const root = tree.nodes[tree.rootIds[0]];
    const node = tree.nodes[root.childIds[0]];
    const kr = node.krs[0];
    patchKR(tree, node.id, kr.id, { text: '含位控接口 + 最大力矩保护（改）' });
    const out = serializeTree(tree);
    expect(out).toContain('含位控接口 + 最大力矩保护（改）');
    expect(out).toContain(' #ABC-6 #6');
    expect(out).toContain('# Production');
    expect(out).toContain('### ~~P1.2~~');
    expect(out).toContain('- **22DoF**：17 主');
  });
});
