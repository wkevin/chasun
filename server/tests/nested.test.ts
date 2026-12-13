/**
 * 嵌套子项：KR 下面还有一层（`- PHand` 底下挂着它的规格清单）。
 *
 * 层级是**数据里的**：parser 按缩进算出来，写回时按各自的缩进还原。
 * 这组用例盯三件事：
 *   - 解析出来的层级对不对（更深的缩进挂到上一层子项底下）
 *   - round-trip 字节级一致（没动过的块原样写回）
 *   - 动了别的地方，嵌套层**不丢**
 *
 * 最后一条是有来历的：渲染曾经只写一层（`kr.children.map(...)`），
 * 改一条 KR 的正文就把底下那层规格全删了 —— 文件里最不该丢的东西没了。
 */

import { describe, it, expect } from 'vitest';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import { patchKR } from '../domain/mutations.ts';

/**
 * 一份带嵌套的最小文档。
 *
 * 缩进步长是三格（`   - PHand` → `      - 规格`）—— 不是常见的两格，
 * 故意用不一样的步长：补出来的缩进要是按两格算，测试就看出来了。
 *
 * 开头那句是前言：没有它，序列化会多出一个开头的空行
 * （preamble 是「第一个带 KR 的标题」之前的全部内容）。
 */
const SRC = `灵巧手 OKR

# 让灵巧手成为工业场景的核心生产力

1. 交付任务：9.15 首版样机交付 6 套 —— @张三
2. SDK 性能指标 —— @张三
   - PHand
      - 位置重复度0.5mm(挑战0.2mm)
      - 柔顺控制力控精度0.1N
   - LHand
      - 整手负载>=10kg
`;

function kr2(tree: ReturnType<typeof parseMarkdown>) {
  const node = tree.nodes[tree.rootIds[0]];
  return node.krs[1];
}

describe('嵌套子项：解析', () => {
  it('更深的缩进挂到上一层子项底下', () => {
    const tree = parseMarkdown(SRC);
    const kr = kr2(tree);
    expect(kr.children.map((c) => c.text)).toEqual(['PHand', 'LHand']);
    expect(kr.children[0].children?.map((c) => c.text)).toEqual([
      '位置重复度0.5mm(挑战0.2mm)',
      '柔顺控制力控精度0.1N',
    ]);
    expect(kr.children[1].children?.map((c) => c.text)).toEqual(['整手负载>=10kg']);
  });

  it('每个子项记住自己的缩进', () => {
    const tree = parseMarkdown(SRC);
    const kr = kr2(tree);
    expect(kr.children[0].indent).toBe('   ');
    expect(kr.children[0].children?.[0].indent).toBe('      ');
  });

  it('parse → serialize 字节级一致', () => {
    expect(serializeTree(parseMarkdown(SRC))).toBe(SRC);
  });
});

describe('嵌套子项：写回', () => {
  it('改 KR 正文，底下那层规格不丢', () => {
    const tree = parseMarkdown(SRC);
    const kr = kr2(tree);
    patchKR(tree, tree.nodes[tree.rootIds[0]].id, kr.id, { text: 'SDK 性能指标（新）' });

    const out = serializeTree(tree);
    expect(out).toContain('2. SDK 性能指标（新） —— @张三\n');
    expect(out).toContain('   - PHand\n');
    expect(out).toContain('      - 位置重复度0.5mm(挑战0.2mm)\n');
    expect(out).toContain('      - 整手负载>=10kg\n');
  });

  it('改嵌套子项的文本，写回原来的位置与缩进', () => {
    const tree = parseMarkdown(SRC);
    const node = tree.nodes[tree.rootIds[0]];
    const kr = kr2(tree);
    patchKR(tree, node.id, kr.id, {
      children: [
        {
          text: 'PHand',
          children: [{ text: '位置重复度0.2mm' }, { text: '柔顺控制力控精度0.1N' }],
        },
        { text: 'LHand', children: [{ text: '整手负载>=10kg' }] },
      ],
    });

    const out = serializeTree(tree);
    expect(out).toContain('   - PHand\n');
    expect(out).toContain('      - 位置重复度0.2mm\n');
    expect(out).toContain('      - 柔顺控制力控精度0.1N\n');
    expect(out).toContain('      - 整手负载>=10kg\n');
    expect(out).not.toContain('位置重复度0.5mm');
  });

  it('新加的子项按原文的缩进步长补齐（这里三格）', () => {
    const tree = parseMarkdown(SRC);
    const node = tree.nodes[tree.rootIds[0]];
    const kr = kr2(tree);
    patchKR(tree, node.id, kr.id, {
      children: [
        {
          text: 'PHand',
          children: [
            { text: '位置重复度0.5mm(挑战0.2mm)' },
            { text: '柔顺控制力控精度0.1N' },
            { text: '新增的一条' },
          ],
        },
        { text: 'LHand', children: [{ text: '整手负载>=10kg' }] },
      ],
    });

    const out = serializeTree(tree);
    expect(out).toContain('      - 新增的一条\n');
  });

  it('删掉一层，底下那层跟着一起没', () => {
    const tree = parseMarkdown(SRC);
    const node = tree.nodes[tree.rootIds[0]];
    const kr = kr2(tree);
    patchKR(tree, node.id, kr.id, {
      children: [{ text: 'PHand' }, { text: 'LHand', children: [{ text: '整手负载>=10kg' }] }],
    });

    const out = serializeTree(tree);
    expect(out).toContain('   - PHand\n');
    expect(out).not.toContain('位置重复度0.5mm');
    expect(out).not.toContain('柔顺控制力控精度0.1N');
  });

  it('子项树整体替换：请求体给什么就是什么', () => {
    const tree = parseMarkdown(SRC);
    const node = tree.nodes[tree.rootIds[0]];
    const kr = kr2(tree);
    patchKR(tree, node.id, kr.id, { children: [{ text: '只有一条' }] });

    const out = serializeTree(tree);
    expect(out).toContain('   - 只有一条\n');
    expect(out).not.toContain('PHand');
    expect(out).not.toContain('LHand');
  });
});

describe('嵌套子项：顶格的子项', () => {
  /**
   * 老格式里子项常写成顶格的 `- `（没有缩进）。
   *
   * 这种子项底下再挂一层，缩进就有了：`- PHand` 顶格、它的规格缩进三格。
   */
  const FLAT = `说明

# 标题

1. 覆盖以下抓取形态：

- PHand
   - 位置重复度0.5mm
`;

  it('顶格子项下面挂一层：按缩进算层级', () => {
    const tree = parseMarkdown(FLAT);
    const kr = tree.nodes[tree.rootIds[0]].krs[0];
    expect(kr.children.map((c) => c.text)).toEqual(['PHand']);
    expect(kr.children[0].children?.map((c) => c.text)).toEqual(['位置重复度0.5mm']);
    expect(kr.children[0].children?.[0].indent).toBe('   ');
  });

  it('同级新子项跟兄弟一样缩进（不会比兄弟深一格）', () => {
    const tree = parseMarkdown(FLAT);
    const node = tree.nodes[tree.rootIds[0]];
    const kr = node.krs[0];
    patchKR(tree, node.id, kr.id, {
      children: [{ text: 'PHand', children: [{ text: '位置重复度0.5mm' }] }, { text: '新增的一条' }],
    });

    const out = serializeTree(tree);
    // 兄弟是顶格的，它也得是顶格：缩进比兄弟深一格，下次解析就变成别人的子项了
    expect(out).toContain('\n- 新增的一条\n');
    expect(out).not.toContain('  - 新增的一条');
  });
});
