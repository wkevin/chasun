/**
 * 关联标记：KR 行里的 `#US-ID` / `#issue` + CSV 解析 + 关联算术。
 *
 * 关联只存在于 OKR.md 里（标记长在 KR 行尾），CSV 只是一张查表用的目录。
 * 这几层都是纯函数，直接拿构造出来的样本打 —— 不碰真实文件。
 */

import { describe, it, expect } from 'vitest';
import { parseMarkdown } from '../domain/parser.ts';
import { serializeTree } from '../domain/serializer.ts';
import { patchKR } from '../domain/mutations.ts';
import { parseUserStories } from '../../shared/userStoryCsv.ts';
import { parseUsIds, parseIssueNumbers, splitLinkTail } from '../../shared/links.ts';
import { computeUsLinks } from '../../web/utils/usLinks.ts';
import type { UserStory } from '../../shared/types.ts';

/* ---------------- KR 行里的关联标记 ---------------- */

describe('KR 行内的用户故事标记', () => {
  const roundTrip = (line: string) => {
    const md = `# O\n\n${line}\n`;
    return { tree: parseMarkdown(md), md };
  };

  it('抽出行尾的标记，正文与负责人保持干净', () => {
    const { tree } = roundTrip('1. 力控区间 5N~50N —— @张三 #ABC-1292 #ABC-1287');
    const kr = tree.nodes['o_0'].krs[0];
    expect(kr.text).toBe('力控区间 5N~50N');
    expect(kr.owner).toBe('@张三');
    expect(parseUsIds(kr.linkRaw)).toEqual(['ABC-1292', 'ABC-1287']);
  });

  it('没有负责人时也认得出来', () => {
    const { tree } = roundTrip('2. 重复定位精度≤0.8mm #ABC-1291');
    const kr = tree.nodes['o_0'].krs[0];
    expect(kr.text).toBe('重复定位精度≤0.8mm');
    expect(kr.owner).toBeUndefined();
    expect(parseUsIds(kr.linkRaw)).toEqual(['ABC-1291']);
  });

  it('不把版本号、章节号误判成标记', () => {
    // `#V2-4` / `#P-1` 只有一个大写字母 —— 都该留在正文里
    const { tree } = roundTrip('3. 版本号 #V2-4 #P-1 都不是标记');
    const kr = tree.nodes['o_0'].krs[0];
    expect(parseUsIds(kr.linkRaw)).toEqual([]);
    expect(kr.text).toBe('版本号 #V2-4 #P-1 都不是标记');
  });

  it('只认行尾：正文中间出现的井号不动它', () => {
    const { tree } = roundTrip('4. 见 #ABC-1000 的说明，这一条是正文');
    const kr = tree.nodes['o_0'].krs[0];
    expect(kr.text).toBe('见 #ABC-1000 的说明，这一条是正文');
  });

  it('原样往返（字节级）', () => {
    for (const line of [
      '1. 力控区间 5N~50N —— @张三 #ABC-1292 #ABC-1287',
      '2. 没有负责人的 #ABC-1291',
      '3. 完全没有标记 —— @王五',
    ]) {
      const { tree, md } = roundTrip(line);
      // 没有前言的最小样本，序列化器会在开头补一个空行（既有行为，见 roundtrip 测试）
      expect(serializeTree(tree).trim()).toBe(md.trim());
    }
  });

  it('在面板里改正文时，标记不会被抹掉', () => {
    // 这是整个方案最容易坏的地方：编辑正文会重写整行
    const { tree } = roundTrip('1. 力控区间 5N~50N —— @张三 #ABC-1292');
    patchKR(tree, 'o_0', 'kr_0', { text: '改过的正文' });
    expect(serializeTree(tree).trimEnd().endsWith('1. 改过的正文 —— @张三 #ABC-1292')).toBe(true);
  });

  it('splitLinkTail 保留前导空白，写回去才一模一样', () => {
    expect(splitLinkTail('正文  #AA-1')).toEqual({ content: '正文', linkRaw: '  #AA-1' });
  });
});

/* ---------------- KR 行里的 issue 标记 ---------------- */

describe('KR 行内的 Gitea issue 标记', () => {
  const roundTrip = (line: string) => {
    const md = `# O\n\n${line}\n`;
    return { tree: parseMarkdown(md), md };
  };

  it('行尾的 #1 是 issue 标记，不是用户故事', () => {
    const { tree } = roundTrip('1. 交付 5 套 —— @张三 #1');
    const kr = tree.nodes['o_0'].krs[0];
    expect(kr.text).toBe('交付 5 套');
    expect(kr.owner).toBe('@张三');
    expect(parseIssueNumbers(kr.linkRaw)).toEqual([1]);
    // 关键：不能被当成用户故事 id（那会变成"CSV 里没有的标识"的假警告）
    expect(parseUsIds(kr.linkRaw)).toEqual([]);
  });

  it('正文中间的 #1 不算标记', () => {
    const { tree } = roundTrip('2. 见 #1 的说明，这一条是正文');
    const kr = tree.nodes['o_0'].krs[0];
    expect(kr.text).toBe('见 #1 的说明，这一条是正文');
    expect(parseIssueNumbers(kr.linkRaw)).toEqual([]);
  });

  it('两种标记混在一段尾巴里，各自认各自的', () => {
    const { tree } = roundTrip('3. 交付 5 套 —— @张三 #ABC-6 #1');
    const kr = tree.nodes['o_0'].krs[0];
    expect(parseUsIds(kr.linkRaw)).toEqual(['ABC-6']);
    expect(parseIssueNumbers(kr.linkRaw)).toEqual([1]);
  });

  it('混着写也字节级往返（顺序不能被动过）', () => {
    for (const line of [
      '1. 交付 5 套 —— @张三 #ABC-6 #1',
      '2. 交付 5 套 —— @张三 #1 #ABC-6',
      '3. 没有负责人的 #1',
    ]) {
      const { tree, md } = roundTrip(line);
      expect(serializeTree(tree).trim()).toBe(md.trim());
    }
  });

  it('编辑正文时 issue 标记也不会被抹掉', () => {
    const { tree } = roundTrip('1. 交付 5 套 —— @张三 #ABC-6 #1');
    patchKR(tree, 'o_0', 'kr_0', { text: '改过的正文' });
    expect(serializeTree(tree).trimEnd().endsWith('1. 改过的正文 —— @张三 #ABC-6 #1')).toBe(true);
  });
});

/* ---------------- CSV ---------------- */

describe('用户故事 CSV', () => {
  const head = '标识,标题,标签,状态,指派给';

  it('剥掉 BOM，按 CRLF 切', () => {
    const csv = '﻿' + head + '\r\nABC-1,标题A,Pro1.2,已完成,张三10000002\r\n';
    const { stories } = parseUserStories(csv);
    expect(Object.keys(stories)).toEqual(['ABC-1']);
    expect(stories['ABC-1'].status).toBe('已完成');
  });

  it('引号里的逗号与换行不算记录分隔符', () => {
    const csv =
      head + '\n' +
      'ABC-1,"描述：1, 2, 3\n第二行还在同一个字段里",Pro1.2,开发中,张三10000002\n' +
      'ABC-2,标题B,Lite1.1,新建,周九10000003\n';
    const { stories, errors } = parseUserStories(csv);
    expect(errors).toEqual([]);
    expect(Object.keys(stories)).toEqual(['ABC-1', 'ABC-2']);
    expect(stories['ABC-1'].title).toContain('第二行还在同一个字段里');
    expect(stories['ABC-2'].title).toBe('标题B');
  });

  it('引号转义 ""', () => {
    const csv = head + '\nABC-1,"含 "" 双引号的标题",Pro1.2,已完成,甲\n';
    expect(parseUserStories(csv).stories['ABC-1'].title).toBe('含 " 双引号的标题');
  });

  it('剥掉指派给里的账号，标签切开', () => {
    const csv = head + '\nABC-1,标题,"Pro1.2; 算法",已完成,张三10000002\n';
    const s = parseUserStories(csv).stories['ABC-1'];
    expect(s.assignee).toBe('张三');
    expect(s.tags).toEqual(['Pro1.2', '算法']);
  });

  it('列数对不上的行被跳过并报错 —— 不静默丢', () => {
    const csv = head + '\nABC-1,标题,Pro1.2,已完成\nABC-2,完整行,Lite1.1,新建,周九10000003\n';
    const { stories, errors } = parseUserStories(csv);
    expect(Object.keys(stories)).toEqual(['ABC-2']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('列');
  });

  it('缺必需列就整体报错，而不是返回半份数据', () => {
    const { stories, errors } = parseUserStories('a,b,c\n1,2,3\n');
    expect(stories).toEqual({});
    expect(errors[0]).toContain('缺少必需列');
  });

  it('空文件不炸', () => {
    expect(parseUserStories('').stories).toEqual({});
    expect(parseUserStories('').errors.length).toBeGreaterThan(0);
  });
});

/* ---------------- 关联算术 ---------------- */

describe('关联', () => {
  const story = (id: string): UserStory => ({ id, title: `故事 ${id}`, status: '开发中', tags: [] });
  const stories = Object.fromEntries(['ABC-1', 'ABC-2', 'ABC-3', 'ABC-9'].map((i) => [i, story(i)]));

  const buildTree = () =>
    parseMarkdown(
      '# O\n\n## 子\n\n1. 一条 KR —— @甲 #ABC-1\n\n## 子2\n\n1. 第二条 KR\n2. 第三条 KR #ABC-2\n'
    );

  it('标记里的标识查到故事', () => {
    const tree = buildTree();
    const links = computeUsLinks(tree, stories);
    const first = tree.nodes['o_0_0'].krs[0];
    expect(links.byKr.get(`o_0_0/${first.id}`)?.map((s) => s.id)).toEqual(['ABC-1']);
  });

  it('没标记的 KR 不进关联表', () => {
    const tree = buildTree();
    const links = computeUsLinks(tree, stories);
    const second = tree.nodes['o_0_1'].krs[0];
    expect(links.byKr.get(`o_0_1/${second.id}`)).toBeUndefined();
  });

  it('CSV 里没有的标识要被报出来，不能悄悄丢掉', () => {
    const tree = parseMarkdown('# O\n\n1. KR #ABC-404\n');
    const links = computeUsLinks(tree, stories);
    expect(links.unknownIds).toEqual(['ABC-404']);
  });

  it('没被任何 KR 引用的故事进「未关联」', () => {
    const links = computeUsLinks(buildTree(), stories);
    expect(links.linkedCount).toBe(2);
    expect(links.unlinked.map((s) => s.id).sort()).toEqual(['ABC-3', 'ABC-9']);
  });

  it('没有 CSV 时不算错误，只是没有关联', () => {
    const links = computeUsLinks(buildTree(), null);
    expect(links.byKr.size).toBe(0);
    expect(links.unlinked).toEqual([]);
    expect(links.linkedCount).toBe(0);
  });
});
