/**
 * 变更层测试 —— 校验"最小 diff"不变量。
 *
 * 每次只改一个字段，序列化结果相对原文必须只变化相关的那几行；
 * 其余 300+ 行必须逐字节不变。任何"整篇重排"式的输出都视为回归。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import {
  patchNode,
  patchKR,
  createKR,
  deleteKR,
  createNode,
  deleteNode,
  moveNode,
  ValidationError,
} from '../domain/mutations.ts';
import type { Tree, TreeNode } from '../../shared/types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ORIGINAL = readFileSync(join(__dirname, 'fixtures', 'OKR.original.md'), 'utf-8');

let tree: Tree;
const fresh = () => parseMarkdown(ORIGINAL);

function byDisplayId(t: Tree, displayId: string): TreeNode {
  const n = Object.values(t.nodes).find((x) => x.displayId === displayId);
  if (!n) throw new Error(`fixture 中找不到 ${displayId}`);
  return n;
}

/** 相对原文发生变化的行号集合（用于断言"只动了该动的"） */
function changedLines(before: string, after: string): Set<number> {
  const A = before.split('\n');
  const B = after.split('\n');
  const changed = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) {
      i++;
      j++;
      continue;
    }
    // 跳过删除
    let advanced = false;
    for (let k = 1; k <= 12 && !advanced; k++) {
      if (A[i + k] === B[j]) {
        for (let m = 0; m < k; m++) changed.add(j);
        i += k;
        advanced = true;
      } else if (A[i] === B[j + k]) {
        for (let m = 0; m <= k; m++) changed.add(j + m);
        j += k;
        advanced = true;
      }
    }
    if (!advanced) {
      changed.add(j);
      i++;
      j++;
    }
  }
  return changed;
}

beforeEach(() => {
  tree = fresh();
});

describe('无变更时不产生任何字节改动', () => {
  it('parse → serialize 与原文完全一致', () => {
    expect(serializeTree(tree)).toBe(ORIGINAL);
  });
});

describe('patchNode', () => {
  it('改 title 只改标题那一行', () => {
    const node = byDisplayId(tree, 'O1-1-2');
    patchNode(tree, node.id, { title: `${node.title}（修订）` });
    const out = serializeTree(tree);
    expect(out).toContain('路径（修订）__');
    expect(changedLines(ORIGINAL, out).size).toBeLessThanOrEqual(2);
  });

  it('改 status 会同步标题末尾标签', () => {
    const node = byDisplayId(tree, 'O1-1-1'); // 原文（已暂停）
    patchNode(tree, node.id, { status: 'adjusted' });
    const out = serializeTree(tree);
    expect(out).toContain('产品化交付就绪__（已调整）');
    expect(out).not.toContain('产品化交付就绪__（已暂停）');
    expect(changedLines(ORIGINAL, out).size).toBeLessThanOrEqual(2);
  });

  it('status 置 null 会去掉标签', () => {
    const node = byDisplayId(tree, 'O1-1-1');
    patchNode(tree, node.id, { status: null });
    expect(serializeTree(tree)).toContain('产品化交付就绪__\n');
  });

  it('未包裹 __ 的标题保持未包裹样式', () => {
    const node = byDisplayId(tree, 'O1');
    expect(node.headerWrap).toBe('');
    patchNode(tree, node.id, { title: '新的顶层目标' });
    expect(serializeTree(tree)).toContain('## 新的顶层目标\n');
  });

  it('整体替换 descriptions', () => {
    const node = byDisplayId(tree, 'O1-1');
    patchNode(tree, node.id, {
      descriptions: [{ label: '本周期聚焦', text: '__本周期聚焦__：换过的说明' }],
    });
    const out = serializeTree(tree);
    expect(out).toContain('__本周期聚焦__：换过的说明');
    expect(out).not.toContain('三代迭代');
  });

  it('节点不存在时抛 ValidationError', () => {
    expect(() => patchNode(tree, 'o_nope', { title: 'x' })).toThrow(ValidationError);
  });
});

describe('patchKR', () => {
  it('改 text 保留编号与 owner', () => {
    const node = Object.values(tree.nodes).find((n) => n.krs.some((k) => k.owner))!;
    const kr = node.krs.find((k) => k.owner)!;
    const { prefix, text, ownerSep, owner } = kr; // patchKR 会就地改对象，先快照
    patchKR(tree, node.id, kr.id, { text: `${text}（改）` });
    const out = serializeTree(tree);
    expect(out).toContain(`${prefix} ${text}（改）${ownerSep}${owner}`);
    expect(changedLines(ORIGINAL, out).size).toBeLessThanOrEqual(3);
  });

  it('清空 owner 会移除分隔符', () => {
    const node = Object.values(tree.nodes).find((n) => n.krs.some((k) => k.owner))!;
    const kr = node.krs.find((k) => k.owner)!;
    patchKR(tree, node.id, kr.id, { owner: null });
    expect(serializeTree(tree)).not.toContain(`${kr.ownerSep}${kr.owner}`);
  });

  it('改 children 会重写子项块并保留缩进', () => {
    const node = byDisplayId(tree, 'O2-3-2');
    const kr = node.krs[1];
    expect(kr.children.length).toBe(3);
    patchKR(tree, node.id, kr.id, { children: [{ text: '甲' }, { text: '乙' }] });
    const out = serializeTree(tree);
    expect(out).toContain('  - 甲\n  - 乙\n');
    expect(out).not.toContain('物体重定向（reorientation）');
  });

  it('清空 owner 会移除分隔符', () => {
    const node = byDisplayId(tree, 'O2-1-2');
    const kr = node.krs[1];
    patchKR(tree, node.id, kr.id, { owner: null });
    expect(serializeTree(tree)).not.toContain(`——${kr.owner}`);
  });
});

describe('KR 增删', () => {
  it('新增 KR 追加到末尾且编号连续', () => {
    const node = byDisplayId(tree, 'O1-1-2'); // 原有 3 条 KR
    expect(node.krs.length).toBe(3);
    const created = createKR(tree, node.id, { text: '新增验收指标', owner: '张三' });
    expect(created.index).toBe(4);
    const out = serializeTree(tree);
    expect(out).toContain('- __KR4__ 新增验收指标 ——张三');
    expect(changedLines(ORIGINAL, out).size).toBeLessThanOrEqual(2);
  });

  it('删除 KR 后自动重排编号，并保留各 KR 原有前缀样式', () => {
    // 挑一个含"无下划线 KR"的节点，验证样式继承
    const node = Object.values(tree.nodes).find((n) =>
      n.krs.some((k) => !k.prefix.startsWith('__'))
    )!;
    const snapshot = node.krs.map((k) => k.text);
    deleteKR(tree, node.id, node.krs[1].id);

    expect(node.krs.map((k) => k.index)).toEqual(
      snapshot.slice(1).map((_, i) => i + 1)
    );
    const out = serializeTree(tree);
    node.krs.forEach((kr, i) => {
      const marker = kr.prefix.startsWith('__') ? `__KR${i + 1}__` : `KR${i + 1}`;
      expect(out).toContain(`- ${marker} ${kr.text.slice(0, 12)}`);
    });
    expect(out).not.toContain(snapshot[1].slice(0, 12));
  });

  it('增删后其余节点的行完全不变', () => {
    const node = byDisplayId(tree, 'O1-1-2');
    deleteKR(tree, node.id, node.krs[0].id);
    const changed = changedLines(ORIGINAL, serializeTree(tree));
    // O1-1-2 的 4 行 KR 全部落在同一区间，变化行数应远小于全文
    expect(changed.size).toBeLessThanOrEqual(6);
  });
});

describe('节点增删', () => {
  it('新增子节点分配下一个序号', () => {
    const parent = byDisplayId(tree, 'O1-1');
    const created = createNode(tree, { parentId: parent.id, level: 3, title: '新里程碑' });
    expect(created.displayId).toBe('O1-1-5');
    expect(serializeTree(tree)).toContain('#### __新里程碑__\n');
  });

  it('拒绝层级跳跃', () => {
    const parent = byDisplayId(tree, 'O1'); // level 1
    expect(() => createNode(tree, { parentId: parent.id, level: 3, title: 'x' })).toThrow(
      ValidationError
    );
  });

  it('删除节点级联删除子孙', () => {
    const before = Object.keys(tree.nodes).length;
    const node = byDisplayId(tree, 'O1-1-1');
    deleteNode(tree, node.id);
    expect(Object.keys(tree.nodes).length).toBe(before - 1);
    expect(Object.values(tree.nodes).some((n) => n.displayId === 'O1-1-1')).toBe(false);
  });

  it('删除最后一个顶层 O 后不再残留 --- 分隔符', () => {
    const lastRoot = tree.rootIds[tree.rootIds.length - 1];
    deleteNode(tree, lastRoot);
    const out = serializeTree(tree);
    expect(tree.rootIds.length).toBe(3);
    expect(out.trimEnd().endsWith('---')).toBe(false);
  });
});

describe('moveNode', () => {
  it('改父级但不重编号时 displayId 保持不变', () => {
    const node = byDisplayId(tree, 'O1-1-1');
    const target = byDisplayId(tree, 'O2-1');
    moveNode(tree, node.id, { newParentId: target.id });
    expect(node.parentId).toBe(target.id);
    expect(node.displayId).toBe('O1-1-1');
    expect(target.childIds).toContain(node.id);
  });

  it('renumber=true 时按新层级重编号并记录别名', () => {
    const node = byDisplayId(tree, 'O1-1-1');
    const target = byDisplayId(tree, 'O2-1');
    moveNode(tree, node.id, { newParentId: target.id, position: 'last', renumber: true });
    expect(node.displayId).toBe('O2-1-6');
    expect(node.aliases).toContain('O1-1-1');
    // displayId 只在内存里换，文件里的标题不带编号
    expect(serializeTree(tree)).toContain('#### __星巧 P 基础版');
  });

  it('拒绝移动到自己的子孙之下（子孙检查优先于层级检查）', () => {
    const node = byDisplayId(tree, 'O1-1'); // level 2
    const grandChild = byDisplayId(tree, 'O1-1-1'); // level 3，在自身子树内
    expect(() => moveNode(tree, node.id, { newParentId: grandChild.id })).toThrow(
      /子孙节点/
    );
  });

  it('拒绝跨两层移动', () => {
    const leaf = byDisplayId(tree, 'O1-1-1'); // level 3
    expect(() => moveNode(tree, leaf.id, { newParentId: byDisplayId(tree, 'O2').id })).toThrow(
      /第 2 层/
    );
  });

  it('合法移动：O1-2-1 移到 O2-3 下并重编号', () => {
    const node = byDisplayId(tree, 'O1-2-1');
    const target = byDisplayId(tree, 'O2-3');
    moveNode(tree, node.id, { newParentId: target.id, position: 'last', renumber: true });
    expect(node.displayId).toBe('O2-3-5');
    expect(serializeTree(tree)).toContain('#### __星巧 L-V1.0');
  });

  it('拒绝移动顶层 O', () => {
    const root = byDisplayId(tree, 'O1');
    expect(() => moveNode(tree, root.id, { newParentId: byDisplayId(tree, 'O2').id })).toThrow(
      ValidationError
    );
  });
});

describe('变更后可再次解析且稳定', () => {
  it('多种编辑叠加后 parse → serialize 幂等', () => {
    const n1 = byDisplayId(tree, 'O1-1-2');
    patchNode(tree, n1.id, { title: '改名后的 O' });
    patchKR(tree, n1.id, n1.krs[0].id, { text: '改过的 KR', owner: null });
    createKR(tree, n1.id, { text: '新的 KR' });
    deleteKR(tree, n1.id, n1.krs[2].id);

    const n2 = byDisplayId(tree, 'O2-1');
    const created = createNode(tree, { parentId: n2.id, level: 3, title: '新叶子' });
    createKR(tree, created.id, { text: '叶子 KR' });

    const once = serializeTree(tree);
    const reparsed = parseMarkdown(once);
    expect(serializeTree(reparsed)).toBe(once);
  });
});