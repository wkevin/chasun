/**
 * 备注（描述段）的解析与回写。
 *
 * 最要紧的一条是**回写能逐字节还原原文** —— 备注不是重点，但改一个字的备注
 * 不该把整份 OKR.md 的格式搅乱。这一条对 OKR.md 里现存的每一段备注都验一遍。
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseMarkdown } from '../../server/domain/parser.ts';
import { parseNote, noteToRaw } from './note.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OKR_MD = join(__dirname, '..', '..', '..', 'OKR.md');

/** raw → 草稿 → raw，模拟编辑面板里「打开 → 不改 → 存回去」这一圈 */
function roundTrip(raw: string): string {
  const n = parseNote(raw);
  return noteToRaw({ label: n.label, body: n.body, wrap: n.wrap, quote: n.quote, sep: n.sep });
}

describe('parseNote —— 引用块', () => {
  it('认出小标题，摘掉 `>` 标记', () => {
    const n = parseNote('> 关键原则：\n>\n> - 一条\n> - 两条');
    expect(n.quote).toBe(true);
    expect(n.label).toBe('关键原则');
    expect(n.sep).toBe('：');
    expect(n.body).toBe('\n- 一条\n- 两条');
  });

  it('`>` 后面没有空格也算引用块', () => {
    const n = parseNote('>一');
    expect(n.quote).toBe(true);
    expect(n.body).toBe('一');
  });

  it('不是引用块（有些行没有 `>`）就当普通段', () => {
    const n = parseNote('> 有\n没有');
    expect(n.quote).toBe(false);
  });

  it('首行是「标签 + 内容」时不摘成小标题', () => {
    const n = parseNote('> 设计目标：https://example.com/x');
    expect(n.label).toBe('');
    expect(n.body).toBe('设计目标：https://example.com/x');
  });

  it('列表项按缩进挂出层级', () => {
    const n = parseNote('> - 甲\n>   - 甲一\n> - 乙');
    expect(n.blocks).toHaveLength(1);
    const list = n.blocks[0];
    expect(list.kind).toBe('list');
    if (list.kind !== 'list') return;
    expect(list.items.map((i) => i.text)).toEqual(['甲', '乙']);
    expect(list.items[0].children.map((i) => i.text)).toEqual(['甲一']);
    expect(list.items[1].children).toHaveLength(0);
  });

  it('列表与普通行各自成块', () => {
    const n = parseNote('> 一行\n>\n> - 甲\n> - 乙\n>\n> 末行');
    expect(n.blocks.map((b) => b.kind)).toEqual(['line', 'list', 'line']);
  });
});

describe('parseNote —— 普通段', () => {
  it('加粗小标题摘出来，壳记在 wrap 里', () => {
    const n = parseNote('__本周期聚焦__：推动量产');
    expect(n.quote).toBe(false);
    expect(n.label).toBe('本周期聚焦');
    expect(n.wrap).toBe('__');
    expect(n.body).toBe('推动量产');
  });

  it('新格式的 `**` 也认', () => {
    const n = parseNote('**聚焦**：三代迭代');
    expect(n.label).toBe('聚焦');
    expect(n.wrap).toBe('**');
    expect(n.body).toBe('三代迭代');
  });
});

describe('回写 —— 逐字节还原', () => {
  it('引用块原样还原', () => {
    const raw = '> 关键原则：\n>\n> - **甲**：说明\n>   - 甲一\n> - 乙';
    expect(roundTrip(raw)).toBe(raw);
  });

  it('普通段原样还原', () => {
    const raw = '__本周期聚焦__：推动 工业高负载 P 线 + 商用低成本 L 线';
    expect(roundTrip(raw)).toBe(raw);
  });

  // 仓库里没带 OKR.md（发布出来的包就不带）时跳过：这不是本文件的职责
  it.runIf(existsSync(OKR_MD))('OKR.md 里现存的每一段备注都能原样还原', () => {
    const tree = parseMarkdown(readFileSync(OKR_MD, 'utf-8'));
    const raws = Object.values(tree.nodes).flatMap((n) =>
      n.descriptions.map((d) => d.raw)
    );
    expect(raws.length).toBeGreaterThan(0);
    for (const raw of raws) {
      expect(roundTrip(raw)).toBe(raw);
    }
  });
});

describe('回写 —— 改过之后', () => {
  it('引用块改一个字，`>` 标记还在', () => {
    const raw = '> 关键原则：\n>\n> - 甲';
    const n = parseNote(raw);
    const edited = noteToRaw({ ...n, body: n.body.replace('甲', '乙') });
    expect(edited).toBe('> 关键原则：\n>\n> - 乙');
  });

  it('小标题改名后还是引用块', () => {
    const n = parseNote('> 关键原则：\n> - 甲');
    const edited = noteToRaw({ ...n, label: '新的原则' });
    expect(edited).toBe('> 新的原则：\n> - 甲');
  });

  it('普通段改完还是加粗壳', () => {
    const n = parseNote('__聚焦__：甲');
    const edited = noteToRaw({ ...n, body: '乙' });
    expect(edited).toBe('__聚焦__：乙');
  });

  it('用户自己写的 `>` 不会再套一层', () => {
    const n = parseNote('> 甲');
    const edited = noteToRaw({ ...n, body: '> 已经是引用了' });
    expect(edited).toBe('> 已经是引用了');
  });
});
