/**
 * 任务正文的 markdown 解析。
 *
 * 这里守的是「画出来对不对」：语法标记该消失的消失（`#` / `-` / `>`），
 * 结构该出来的出来（标题级别、嵌套列表、勾选框、代码块）。
 * 行内的加粗 / 公式走 utils/inline.ts，这里只确认它们没在分行时被吃掉。
 */

import { describe, it, expect } from 'vitest';
import { atomsPlain } from './inline.ts';
import { parseMarkdownBlocks, type MdBlock } from './taskMarkdown.ts';

const plain = (atoms: Parameters<typeof atomsPlain>[0]) => atomsPlain(atoms);

/** 取出某一类块（测试里省掉逐层 type narrowing） */
function blocksOf<K extends MdBlock['kind']>(blocks: MdBlock[], kind: K) {
  return blocks.filter((b): b is Extract<MdBlock, { kind: K }> => b.kind === kind);
}

describe('正文 markdown', () => {
  it('空正文没有块', () => {
    expect(parseMarkdownBlocks('')).toEqual([]);
    expect(parseMarkdownBlocks('\n\n  \n')).toEqual([]);
  });

  it('标题按级别拆出来，语法标记不进正文', () => {
    const blocks = parseMarkdownBlocks('# 一级\n\n## 二级\n\n### 三级');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'heading', 'heading']);
    expect(blocksOf(blocks, 'heading').map((b) => b.level)).toEqual([1, 2, 3]);
    expect(plain(blocksOf(blocks, 'heading')[0].atoms)).toBe('一级');
  });

  it('段落里的软换行折成一个空格，空行才断段', () => {
    const blocks = parseMarkdownBlocks('第一行\n第二行\n\n另一段');
    expect(blocks).toHaveLength(2);
    expect(plain(blocksOf(blocks, 'para')[0].atoms)).toBe('第一行 第二行');
    expect(plain(blocksOf(blocks, 'para')[1].atoms)).toBe('另一段');
  });

  it('列表按缩进挂成树，勾选框摘出来当状态', () => {
    const blocks = parseMarkdownBlocks(
      '- 驱动\n  - [x] 版本查询\n  - [ ] 告警分级\n    - 堵转\n- 可靠性'
    );
    const list = blocksOf(blocks, 'list')[0];
    expect(list.items.map((it) => plain(it.atoms))).toEqual(['驱动', '可靠性']);

    const [done, todo] = list.items[0].children;
    expect(done.check).toBe(true);
    expect(todo.check).toBe(false);
    expect(plain(done.atoms)).toBe('版本查询');
    // 再深一层：挂在「告警分级」底下
    expect(todo.children.map((it) => plain(it.atoms))).toEqual(['堵转']);
  });

  it('普通条目没有勾选框（check 为 null）', () => {
    const list = blocksOf(parseMarkdownBlocks('- 一条\n- 两条'), 'list')[0];
    expect(list.items.map((it) => it.check)).toEqual([null, null]);
  });

  it('列表项之间的空行不打断同一张列表', () => {
    const list = blocksOf(parseMarkdownBlocks('- a\n\n- b'), 'list')[0];
    expect(list.items.map((it) => plain(it.atoms))).toEqual(['a', 'b']);
  });

  it('缩进的续行接到上一项的文字后面', () => {
    const list = blocksOf(parseMarkdownBlocks('- 第一行\n  接着写'), 'list')[0];
    expect(plain(list.items[0].atoms)).toBe('第一行 接着写');
  });

  it('引用块、代码块、分隔线', () => {
    const blocks = parseMarkdownBlocks(
      '> 引用一行\n> 引用两行\n\n```ts\nconst a = 1;\n  return a;\n```\n\n---'
    );
    expect(blocks.map((b) => b.kind)).toEqual(['quote', 'code', 'hr']);

    const quote = blocksOf(blocks, 'quote')[0];
    expect(quote.lines.map(plain)).toEqual(['引用一行', '引用两行']);

    const code = blocksOf(blocks, 'code')[0];
    expect(code.lang).toBe('ts');
    // 围栏里的缩进和换行都是内容，不能被折行规则改掉
    expect(code.text).toBe('const a = 1;\n  return a;');
  });

  it('行内的加粗和公式在分行之后仍然在', () => {
    const para = blocksOf(parseMarkdownBlocks('**重点** 和 $x^2$'), 'para')[0];
    expect(para.atoms.some((a) => a.kind === 'math')).toBe(true);
    // 加粗拆成了 strong 的字符；摊平之后标记消失
    expect(plain(para.atoms)).toBe('重点 和 x2');
  });
});
