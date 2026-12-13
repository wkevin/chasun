/**
 * 新格式（H1 = 1 层）的解析与写回。
 *
 * 与 `OKR.original.md` 那套老格式的差别只有三处，但每一处都会牵动全局：
 *   - 正文从 `#` 起（老格式从 `##` 起）→ 层级基线 headerBase
 *   - KR 是有序列表（老格式是 `- __KR1__`）
 *   - preamble 没有 `---` 兜底，靠"第一个带 KR 的标题"划界
 *
 * 这里盯的就是这三条，以及"改了哪几行就只改哪几行"。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import type { KRChild } from '../../shared/types.ts';
import {
  createKR,
  createNode,
  deleteKR,
  deleteNode,
  patchKR,
  patchNode,
} from '../domain/mutations.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dirname, 'fixtures', 'OKR.h1.md');
/** 真正的数据源；仓库里没带就算了，不该让测试红掉 */
const REAL_OKR = join(__dirname, '..', '..', '..', 'OKR.md');

const ORIGINAL = readFileSync(FIXTURE, 'utf-8');

function parse(): ReturnType<typeof parseMarkdown> {
  return parseMarkdown(ORIGINAL);
}

function byTitle(tree: ReturnType<typeof parseMarkdown>, needle: string) {
  const node = Object.values(tree.nodes).find((n) => n.title.includes(needle));
  if (!node) throw new Error(`fixture 里找不到标题含「${needle}」的节点`);
  return node;
}

/** 改动行数：验证"改一处只写一处" */
function changedLines(before: string, after: string): number {
  const a = before.split('\n');
  const b = after.split('\n');
  const set = new Set<string>();
  const count = (lines: string[], other: string[]) => {
    for (const l of lines) if (!other.includes(l) && !set.has(l)) set.add(l);
  };
  count(a, b);
  count(b, a);
  return set.size;
}

describe('新格式：正文划界与层级基线', () => {
  it('没有 `---` 也能划出 preamble（第一个带 KR 的标题之前）', () => {
    const tree = parse();
    expect(tree.preamble).toBe(
      '3 层 OKR\n\n1层：产品级\n2层：项目级\n3层：任务级 —— 每个 KR 可对应拆解出若干 Task\n'
    );
    expect(tree.preamble).not.toContain('让灵巧手');
  });

  it('preamble 里那几行 "1层：产品级" 不会被当成 KR', () => {
    const tree = parse();
    expect(tree.rootIds.length).toBe(2);
  });

  it('# / ## / ### 依次映射为第 1/2/3 层', () => {
    const tree = parse();
    expect(tree.headerBase).toBe(1);
    const levels = [1, 2, 3].map(
      (l) => Object.values(tree.nodes).filter((n) => n.level === l).length
    );
    expect(levels).toEqual([2, 3, 1]);
    expect(byTitle(tree, '滨江工业场景').level).toBe(3);
  });

  it('顶层 O 之间的 `---` 保留，没有的地方也不补', () => {
    const out = serializeTree(parse());
    expect(out.match(/^---$/gm)).toHaveLength(1);
    // 第 1 个与第 2 个顶层 O 之间本来就没有 ---
    expect(out.indexOf('让星巧走进商业服务')).toBeLessThan(out.indexOf('---'));
  });

  it('标题的 `**` 壳被摘掉、状态标签被读出来', () => {
    const tree = parse();
    const node = byTitle(tree, '滨江工业场景');
    expect(node.headerWrap).toBe('**');
    expect(node.title).toBe('滨江工业场景成为星巧 P 的标杆产线案例');
    expect(node.status).toBe('paused');
  });

  it('全文主流的包裹标记是 `**`（新增节点照此写）', () => {
    expect(parse().headerWrap).toBe('**');
  });

  it('`（已暂停）` 改掉之后重新渲染仍是原样式', () => {
    const tree = parse();
    const node = byTitle(tree, '滨江工业场景');
    patchNode(tree, node.id, { status: null });
    expect(serializeTree(tree)).toContain('### **滨江工业场景成为星巧 P 的标杆产线案例**\n');
  });
});

describe('新格式：有序列表 KR', () => {
  it('序号即 index，列表标记原样保留', () => {
    const node = byTitle(parse(), '星巧 P 成为工业产线');
    expect(node.krs.map((k) => k.index)).toEqual([1, 2, 3]);
    expect(node.krs.map((k) => k.bullet)).toEqual(['1.', '2.', '3.']);
    expect(node.krs[0].prefix).toBe('');
  });

  it('行末的 ——张三，王五 抽成 owner', () => {
    const root = parse().rootIds.length ? byTitle(parse(), '工业场景的核心生产力') : null;
    expect(root!.krs[1].owner).toBe('张三，王五');
    expect(root!.krs[1].text).toBe('滨江项目全批次按期交付');
  });

  it('顶格的 `- ` 嵌套要点算上一条 KR 的子项（哪怕中间隔着空行）', () => {
    const node = byTitle(parse(), '星巧 P 成为工业产线');
    const kr2 = node.krs.find((k) => k.index === 2)!;
    expect(kr2.children.map((c) => c.text)).toEqual(['双侧刚性夹持', '多指弧夹']);
    // 子项之后紧跟的 3. 仍然是本 O 的第 3 条 KR，不是第 4 条
    expect(node.krs).toHaveLength(3);
  });

  it('改一条 KR 只重写它那一块，子项跟着走，其余行一字不动', () => {
    const tree = parse();
    const node = byTitle(tree, '星巧 P 成为工业产线');
    const kr2 = node.krs.find((k) => k.index === 2)!;
    patchKR(tree, node.id, kr2.id, { text: '覆盖以下抓取形态（改）' });

    const out = serializeTree(tree);
    // 块按结构重新生成：主行紧接子项，中间那个空行被抹平（换行位置，不影响内容）
    expect(out).toContain('2. 覆盖以下抓取形态（改）\n- 双侧刚性夹持\n- 多指弧夹\n');
    expect(out).toContain('1. 首工位连续 3 班无阻塞');
    expect(changedLines(ORIGINAL, out)).toBeLessThanOrEqual(2);
  });

  it('删中间一条，后续序号自动重排', () => {
    const tree = parse();
    const node = byTitle(tree, '星巧 P 成为工业产线');
    deleteKR(tree, node.id, node.krs[0].id);
    const out = serializeTree(tree);
    expect(out).toContain('1. 覆盖以下抓取形态：');
    expect(out).toContain('2. 验收合格率 ≥95%');
    expect(out).not.toContain('1. 首工位连续 3 班无阻塞');
  });
});

describe('新格式：新增内容沿用文档自己的写法', () => {
  it('新增 KR 跟已有 KR 一样用有序列表', () => {
    const tree = parse();
    const node = byTitle(tree, '星巧 P 成为工业产线');
    const kr = createKR(tree, node.id, { text: '新增验收指标', owner: '张三' });
    expect(kr.bullet).toBe('4.');
    expect(kr.prefix).toBe('');
    expect(serializeTree(tree)).toContain('4. 新增验收指标 ——张三');
  });

  it('新增第 3 层节点写 `### **标题**`', () => {
    const tree = parse();
    const created = createNode(tree, {
      parentId: byTitle(tree, '星巧 P 成为工业产线').id,
      level: 3,
      title: '新里程碑',
    });
    expect(created.rawHeader).toBe('### **新里程碑**');
    expect(serializeTree(tree)).toContain('### **新里程碑**\n');
  });

  it('新增第 2 层节点同样带 `**` 壳，层级跟着文档走', () => {
    const tree = parse();
    const created = createNode(tree, {
      parentId: tree.rootIds[0],
      level: 2,
      title: '新方向',
    });
    expect(created.rawHeader).toBe('## **新方向**');
  });

  it('删掉顶层 O 之后剩下的顶层 O 仍然正常写回', () => {
    const tree = parse();
    deleteNode(tree, tree.rootIds[0]);
    expect(serializeTree(tree)).toContain('# 构建世界级灵巧手制造与质量体系');
  });
});

describe('新格式：round-trip', () => {
  it('原始文件 parse → serialize 字节级一致', () => {
    expect(serializeTree(parse())).toBe(ORIGINAL);
  });

  it('连续两次解析结果一致（解析无副作用）', () => {
    expect(serializeTree(parseMarkdown(ORIGINAL))).toBe(serializeTree(parse()));
  });
});

describe.runIf(existsSync(REAL_OKR))('真实 OKR.md', () => {
  // 文件在才读：describe.runIf 只决定跑不跑用例，回调里的代码照样会执行
  const md = existsSync(REAL_OKR) ? readFileSync(REAL_OKR, 'utf-8') : '';

  it('parse → serialize 字节级一致', () => {
    // 文档一直在改（顶层 O 的个数、KR 条数都在动），所以这条只盯不变量：
    // 一旦出现认不出的写法，这里会先红
    expect(serializeTree(parseMarkdown(md))).toBe(md);
  });

  it('每个列表行都归到了某条 KR 或它的子项上（没有漏解析的行）', () => {
    const tree = parseMarkdown(md);
    // 前言里的列表行不算：前言不是树的一部分（文件开头那三行层级说明）
    const body = md.slice(tree.preamble.length);
    // 列表行包括**缩进过**的 —— 子项也是列表行（正则只数顶格的会少算）
    const listLines = body.split('\n').filter((l) => /^\s*(?:[-*]|\d+[.)])\s/.test(l)).length;
    // 子项可能还有下一层（`- PHand` 底下挂着它的规格），要递归数下去
    const countChildren = (children: KRChild[]): number =>
      children.reduce((s, c) => s + 1 + countChildren(c.children ?? []), 0);
    const parsed = Object.values(tree.nodes).reduce(
      (sum, n) =>
        sum + n.krs.length + n.krs.reduce((s, k) => s + countChildren(k.children), 0),
      0
    );
    expect(parsed).toBe(listLines);
  });

  it('层级由 `#` 个数决定，三层都出现了', () => {
    const tree = parseMarkdown(md);
    expect(tree.headerBase).toBe(1);
    const byLevel = [1, 2, 3].map(
      (l) => Object.values(tree.nodes).filter((n) => n.level === l).length
    );
    expect(byLevel.every((n) => n > 0)).toBe(true);
  });
});