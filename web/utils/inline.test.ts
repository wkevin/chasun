/**
 * KR 正文里的行内标记：**粗体** 与 $公式$。
 *
 * 三件要紧的事：
 *   1. 认得对（`**粗体**`、`$\ge 80\%$`），认不错（`$500 和$600` 不是公式）
 *   2. 公式画出来的那串字对得上眼睛看到的（`≥80%`，不是 `\ge 80\%`）
 *   3. **注不进东西** —— 正文和公式里的字都不能变成标签或事件属性
 */

import { describe, it, expect } from 'vitest';
import {
  atomsPlain,
  blockPlainText,
  hitRanges,
  inlineBlocks,
  inlinePlain,
  mathHtml,
  parseInline,
  truncateAtoms,
} from './inline.ts';
import { splitHighlight } from './highlight.ts';

describe('parseInline —— 粗体', () => {
  it('`**x**` 变成粗体', () => {
    const atoms = parseInline('**软件方案设计合理**，Toolchain 合规');
    expect(atoms.filter((a) => a.kind === 'char' && a.strong)).toHaveLength(8);
    expect(inlinePlain('**软件方案设计合理**，Toolchain 合规')).toBe(
      '软件方案设计合理，Toolchain 合规'
    );
  });

  it('旧格式的 `__x__` 也是粗体', () => {
    expect(inlinePlain('__重点__说明')).toBe('重点说明');
  });

  it('没闭合的不算粗体（标记原样留着）', () => {
    expect(inlinePlain('**没闭合')).toBe('**没闭合');
    expect(inlinePlain('空** 里也有')).toBe('空** 里也有');
  });

  it('空的 `****` 不算粗体', () => {
    expect(inlinePlain('****')).toBe('****');
  });

  it('跨行的不算粗体', () => {
    expect(inlinePlain('**第一行\n第二行**')).toBe('**第一行\n第二行**');
  });
});

describe('parseInline —— 公式', () => {
  it('`$\\ge 80\\%$` 是公式', () => {
    const atoms = parseInline('代码复用率 $\\ge 80\\%$。');
    const math = atoms.filter((a) => a.kind === 'math');
    expect(math).toHaveLength(1);
    expect(math[0]).toMatchObject({ kind: 'math', tex: '\\ge 80\\%' });
  });

  it('一个正文里多个公式', () => {
    const atoms = parseInline('$1\\sim 20\\text{N}$，分辨率 $\\le 0.1\\text{N}$');
    expect(atoms.filter((a) => a.kind === 'math')).toHaveLength(2);
  });

  it('KaTeX 解析不了的当普通文字（不吞掉用户的正文）', () => {
    // "500 和" 不是合法公式 → 整段当普通字
    expect(inlinePlain('成本 $500 和$600 万')).toBe('成本 $500 和$600 万');
    expect(inlinePlain('$\\badcmd$')).toBe('$\\badcmd$');
  });

  it('数学模式里出现中文 → 当普通文字（"和" 不能被公式吃掉）', () => {
    // KaTeX 默认允许中文进数学模式（只警告）—— 那 "成本 $500 和$600 万"
    // 会被当成一个公式，"和" 被吃掉。严格模式下它报错 → 整段是普通文字。
    expect(inlinePlain('成本 $500 和$600 万')).toBe('成本 $500 和$600 万');
    expect(inlinePlain('单价 $200 元$')).toBe('单价 $200 元$');
  });

  it('只有一个 `$` 的不当公式', () => {
    expect(inlinePlain('价格 $100 元')).toBe('价格 $100 元');
  });

  it('`$` 后面跟空格的不算公式开头', () => {
    expect(inlinePlain('a $ b$ c')).toBe('a $ b$ c');
  });

  it('`$$…$$` 是行间公式，不认', () => {
    expect(inlinePlain('$$x$$')).toBe('$$x$$');
  });

  it('公式不能从中间切开', () => {
    const atoms = parseInline('前 $x^2$ 后');
    const mathAt = atoms.findIndex((a) => a.kind === 'math');
    expect(mathAt).toBeGreaterThan(0);
    // 公式占一个原子
    expect(atoms.filter((a) => a.kind === 'math')).toHaveLength(1);
  });
});

describe('inlinePlain —— 画出来的那串字', () => {
  it('公式摊平后是渲染后的样子', () => {
    expect(inlinePlain('代码复用率 $\\ge 80\\%$。')).toBe('代码复用率 ≥80%。');
    expect(inlinePlain('$1\\sim 20\\text{N}$')).toBe('1∼20N');
    expect(inlinePlain('$\\le 0.1\\text{N}$')).toBe('≤0.1N');
  });

  it('粗体标记不留在摊平结果里', () => {
    expect(inlinePlain('**粗**')).toBe('粗');
  });
});

describe('inlinePlain —— 搜的就是画出来的那串字', () => {
  it('公式按渲染后的样子算（源码不参与）', () => {
    // 卡面上画的是 "≥80%"，所以搜 "80%" 能搜到，搜 "80\%" 搜不到 ——
    // 源码在卡面上看不见，搜到了也找不到是哪个字命中的。
    expect(inlinePlain('$\\ge 80\\%$')).toBe('≥80%');
    expect(inlinePlain('$\\ge 80\\%$')).not.toContain('\\ge');
  });

  it('普通字没有多出东西', () => {
    expect(inlinePlain('普通字')).toBe('普通字');
  });
});

describe('inlineBlocks —— 卡面和量尺共用的那份', () => {
  it('连续的字合成一块，粗体和普通字分开', () => {
    const blocks = inlineBlocks(parseInline('普通**粗体**普通'));
    expect(blocks).toEqual([
      { kind: 'text', strong: false, text: '普通' },
      { kind: 'text', strong: true, text: '粗体' },
      { kind: 'text', strong: false, text: '普通' },
    ]);
  });

  it('公式自成一��', () => {
    const blocks = inlineBlocks(parseInline('前 $x$ 后'));
    expect(blocks.map((b) => b.kind)).toEqual(['text', 'math', 'text']);
  });
});

describe('hitRanges —— 搜索命中', () => {
  it('大小写不敏感', () => {
    expect(hitRanges('Hello World', 'hello')).toEqual([[0, 5]]);
  });

  it('不重叠，从左到右', () => {
    expect(hitRanges('aaaa', 'aa')).toEqual([[0, 2], [2, 4]]);
  });

  it('搜不到就是空', () => {
    expect(hitRanges('abc', 'z')).toEqual([]);
  });

  it('空搜索词不命中任何东西', () => {
    expect(hitRanges('abc', '  ')).toEqual([]);
  });

  it('和 splitHighlight 是同一套判定（两边各写一份迟早走偏）', () => {
    for (const [text, term] of [
      ['Hello World', 'hello'],
      ['aaaa', 'aa'],
      ['复用率 ≥80%。', '80%'],
      ['abc', 'z'],
      ['abc', ''],
    ] as const) {
      const ranges = hitRanges(text, term);
      // splitHighlight 切出来的"命中"部分，拼起来就是 hitRanges 的区间
      const parts = splitHighlight(text, term);
      let at = 0;
      for (const p of parts) {
        if (p.hit) expect(ranges).toContainEqual([at, at + p.text.length]);
        at += p.text.length;
      }
    }
  });
});

describe('安全 —— 注不进东西', () => {
  it('正文里的尖括号被转义', () => {
    const blocks = inlineBlocks(parseInline('<img src=x onerror=alert(1)>'));
    expect(blockPlainText(blocks[0])).toBe('<img src=x onerror=alert(1)>');
    // 摊平成 HTML 时（React 那边自己转义，这里只验文本没丢）
  });

  it('KaTeX 的输出里没有可注入的标签或事件属性', () => {
    const hostile = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '"><script>alert(1)</script>',
      '\\text{<img src=x onerror=alert(1)>}',
      '\\text{" onmouseover=alert(1)}',
    ];
    for (const tex of hostile) {
      const html = mathHtml(tex);
      // 只允许 MathML 的标签
      const tags = [...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)/g)].map((m) => m[1]);
      for (const tag of tags) {
        expect(
          ['math', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'mstyle', 'mfrac'].includes(tag),
          `${tex} → 出现了不该有的标签 <${tag}>`
        ).toBe(true);
      }
      // 不能有事件属性 —— 只看**标签里面**的属性，
      // 文本里的 "onmouseover=..." 是转义过的正文，不是属性
      for (const attrs of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
        expect(attrs[0], `${tex} → 标签里有事件属性`).not.toMatch(/\son[a-z]+\s*=/i);
      }
      // 不能有 script / img
      expect(html.toLowerCase()).not.toContain('<script');
      expect(html.toLowerCase()).not.toContain('<img');
    }
  });

  it('KaTeX 解析不了的公式没有 HTML 输出（不当成标签插进去）', () => {
    expect(mathHtml('\\badcmd')).toBe('');
  });
});

describe('truncateAtoms —— 长度护栏', () => {
  it('没超就原样返回', () => {
    const atoms = parseInline('短');
    expect(truncateAtoms(atoms, 600)).toBe(atoms);
  });

  it('超了截断并补「…」', () => {
    const atoms = parseInline('一二三四五');
    const out = truncateAtoms(atoms, 3);
    expect(atomsPlain(out)).toBe('一二三…');
  });

  it('公式按源文长度算（`$…$` 一起算）', () => {
    const atoms = parseInline('$abc$def');
    // `$abc$` 源文 5 字 → 放得下，再加 def 的 3 字 = 8 > 6 → 只留 def 的头一个字
    expect(atomsPlain(truncateAtoms(atoms, 6))).toBe('abcd…');
    // 5 字：公式放得下，但后面的字放不下
    expect(atomsPlain(truncateAtoms(atoms, 5))).toBe('abc…');
    // 4 字：公式本身就放不下 → 公式也不能切开，整个不要
    expect(atomsPlain(truncateAtoms(atoms, 4))).toBe('…');
  });
});

describe('blockPlainText', () => {
  it('文字块就是它自己', () => {
    const block = { kind: 'text', strong: false, text: 'abc' } as const;
    expect(blockPlainText(block)).toBe('abc');
  });

  it('公式块：plain 是渲染后的样子', () => {
    const block = { kind: 'math', tex: '\\ge 80\\%' } as const;
    expect(blockPlainText(block)).toBe('≥80%');
  });
});
