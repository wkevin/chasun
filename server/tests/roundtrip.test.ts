/**
 * Roundtrip 测试 —— 项目最关键的不变量护栏。
 *
 * parse(original) → serialize(tree) 必须与 original 字节级相等
 * （去除末尾换行规范化）。
 *
 * 一旦此测试失败，意味着用户编辑后的保存会出现非预期的格式变更。
 * 禁止绕过此测试的 patch 合入。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import { patchNode } from '../domain/mutations.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dirname, 'fixtures', 'OKR.original.md');

function normalize(s: string): string {
  // 规范化末尾换行：去除所有尾部 \n 后保留 0 或 1 个
  return s.replace(/\n+$/, '') + (s.endsWith('\n') ? '\n' : '');
}

describe('OKR round-trip', () => {
  const original = readFileSync(FIXTURE, 'utf-8');

  it('原始文件 parse → serialize 字节级一致', () => {
    const tree = parseMarkdown(original);
    const serialized = serializeTree(tree);

    // 规范化：去除末尾换行差异
    expect(normalize(serialized)).toBe(normalize(original));
  });

  it('文件末尾有空行时，写回原样留着 —— 不能悄悄吃掉', () => {
    // 用户（或者工具）存文件时多带了一个空行，那也是文件的一部分。
    // 以前写回时那个空行会消失：文件被改了一行，顺带末尾也少了一行，
    // "只改了我改的那一行"这条承诺就破了。
    const withBlankLine = `${original.trimEnd()}\n\n`;
    expect(serializeTree(parseMarkdown(withBlankLine))).toBe(withBlankLine);
  });

  it('parse 后 4 个顶层 O', () => {
    const tree = parseMarkdown(original);
    expect(tree.rootIds.length).toBe(4);
  });

  it('parse 后 O1-1-1 状态为 paused', () => {
    const tree = parseMarkdown(original);
    const o111 = Object.values(tree.nodes).find(
      (n) => n.displayId === 'O1-1-1'
    );
    expect(o111).toBeDefined();
    expect(o111!.title).toContain('基础版');
    expect(o111!.status).toBe('paused');
  });

  it('parse 后 O1-1-3 状态为 adjusted', () => {
    const tree = parseMarkdown(original);
    const o113 = Object.values(tree.nodes).find(
      (n) => n.displayId === 'O1-1-3'
    );
    expect(o113).toBeDefined();
    expect(o113!.status).toBe('adjusted');
  });

  it('parse 后 O2-3-2 KR2 含 3 个 children', () => {
    const tree = parseMarkdown(original);
    const o232 = Object.values(tree.nodes).find(
      (n) => n.displayId === 'O2-3-2'
    );
    expect(o232).toBeDefined();
    const kr2 = o232!.krs.find((k) => k.index === 2);
    expect(kr2).toBeDefined();
    expect(kr2!.children.length).toBe(3);
    // 子项缩进基线取自首个子项
    expect(kr2!.childIndent).toBe('  ');
  });

  it('parse 后若干 KR 含 owner', () => {
    const tree = parseMarkdown(original);
    const allKrs = Object.values(tree.nodes).flatMap((n) => n.krs);
    const owners = allKrs.filter((k) => k.owner).map((k) => k.owner);
    expect(owners.length).toBeGreaterThanOrEqual(3);
    expect(owners).toContain('张三');
  });

  it('displayId 编号符合预期', () => {
    const tree = parseMarkdown(original);
    const displayIds = Object.values(tree.nodes).map((n) => n.displayId);
    // 4 个顶层
    expect(displayIds.filter((d) => /^O\d+$/.test(d))).toEqual([
      'O1',
      'O2',
      'O3',
      'O4',
    ]);
  });

  it('树结构父子关系正确', () => {
    const tree = parseMarkdown(original);
    const o1 = Object.values(tree.nodes).find((n) => n.displayId === 'O1')!;
    const o12 = Object.values(tree.nodes).find((n) => n.displayId === 'O1-2')!;
    const o123 = Object.values(tree.nodes).find((n) => n.displayId === 'O1-2-3')!;

    expect(o12.parentId).toBe(o1.id);
    expect(o123.parentId).toBe(o12.id);
    expect(o1.childIds).toContain(o12.id);
    expect(o12.childIds).toContain(o123.id);
  });

  it('serialized 输出末尾有换行', () => {
    const tree = parseMarkdown(original);
    const serialized = serializeTree(tree);
    expect(serialized.endsWith('\n')).toBe(true);
  });
});

/**
 * 标题行不再写回编号。
 *
 * 这组用例盯的是「displayId 只活在内存里」这条约定：编号照算（测试里还用它定位
 * 节点），但既不进标题、也不进文件。fixture 里还留着编号，正好当旧格式的样本。
 */
describe('标题行不写回编号', () => {
  const original = readFileSync(FIXTURE, 'utf-8');

  it('旧文件带编号的标题，解析后编号已剥离', () => {
    const tree = parseMarkdown(original);
    const n = Object.values(tree.nodes).find((x) => x.displayId === 'O1-1-1')!;
    expect(original).toContain('__O1-1-1 ');
    expect(n.title.startsWith('O1-1-1')).toBe(false);
    expect(n.title).toContain('星巧 P 基础版');
  });

  it('改标题后写回的文件里没有编号', () => {
    const tree = parseMarkdown(original);
    const target = Object.values(tree.nodes).find((x) => x.displayId === 'O1-1-1')!;
    // 走真实的 patch 路径：dirty 标记就是 mutations 里那句 rawHeader = renderHeader(node)
    patchNode(tree, target.id, { title: '改过的标题' });

    const out = serializeTree(tree);
    const line = out.split('\n').find((l) => l.includes('改过的标题'))!;
    // 加粗壳和状态标签都还在，只有编号没了
    expect(line).toBe('#### __改过的标题__（已暂停）');
    expect(line).not.toMatch(/O\d+(-\d+)*/);
  });

  it('标题本来就无编号时，写回也不凭空加', () => {
    // 顶部要有一段 `---` 分隔，否则整份文件会被当 preamble 吃掉
    const src = '# 前言\n\n---\n\n## 无编号的顶层目标\n\n- __KR1__ 做到 X\n';
    const tree = parseMarkdown(src);
    const n = tree.nodes[tree.rootIds[0]];
    expect(n).toBeDefined();

    patchNode(tree, n.id, { title: '还是无编号' });
    const out = serializeTree(tree);
    expect(out).toContain('## 还是无编号');
    expect(out).not.toMatch(/^#+ O\d+/m);
  });
});
