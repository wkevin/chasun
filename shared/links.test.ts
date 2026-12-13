/**
 * 关联标记的**搜索匹配**：拿编号找关联。
 *
 * 这里守的是三条容易走样的规矩：
 *
 *   1. **整个编号才算数**，不是子串 —— 搜 `19` 不该命中 `#1291`。
 *   2. **故事和工单各认各的形状** —— `ABC-19` 是用户故事系统上的条目，
 *      `#19` 是 Gitea 上的工单；编号撞了不认错。
 *   3. **产品标记不参与** —— 它在卡面上是颗色点，没有字可搜。
 */

import { describe, it, expect } from 'vitest';
import { matchLinkRef, matchLinkRefs, linkRefText, parseLinks } from './links.ts';

describe('按编号找关联标记', () => {
  it('故事：写全 id 才认', () => {
    expect(matchLinkRef('ABC-1292', { kind: 'story', key: 'ABC-1292' })).toBe(true);
    expect(matchLinkRef('#ABC-1292', { kind: 'story', key: 'ABC-1292' })).toBe(true);
    expect(matchLinkRef('abc-1292', { kind: 'story', key: 'ABC-1292' })).toBe(true);
    expect(matchLinkRef('ABC-129', { kind: 'story', key: 'ABC-1292' })).toBe(false);
    expect(matchLinkRef('ABC-12920', { kind: 'story', key: 'ABC-1292' })).toBe(false);
  });

  it('故事：只抄了数字也认（用户故事系统里复制来的常常只有数字）', () => {
    expect(matchLinkRef('1292', { kind: 'story', key: 'ABC-1292' })).toBe(true);
    expect(matchLinkRef('#1292', { kind: 'story', key: 'ABC-1292' })).toBe(true);
    expect(matchLinkRef('129', { kind: 'story', key: 'ABC-1292' })).toBe(false);
  });

  it('工单：就是那个数', () => {
    expect(matchLinkRef('22', { kind: 'issue', key: '22' })).toBe(true);
    expect(matchLinkRef('#22', { kind: 'issue', key: '22' })).toBe(true);
    expect(matchLinkRef('222', { kind: 'issue', key: '22' })).toBe(false);
    expect(matchLinkRef('2', { kind: 'issue', key: '22' })).toBe(false);
  });

  it('数字撞号时，两个都算命中 —— 卡片会把命中的那个编号端出来分清', () => {
    expect(matchLinkRef('19', { kind: 'story', key: 'ABC-19' })).toBe(true);
    expect(matchLinkRef('19', { kind: 'issue', key: '19' })).toBe(true);
  });

  it('产品标记不参与搜索', () => {
    expect(matchLinkRef('P', { kind: 'prod', key: 'P' })).toBe(false);
    expect(matchLinkRef('P1.3', { kind: 'prod', key: 'P1.3' })).toBe(false);
  });

  it('空词不命中任何东西', () => {
    expect(matchLinkRef('', { kind: 'story', key: 'ABC-1292' })).toBe(false);
    expect(matchLinkRef('   ', { kind: 'issue', key: '22' })).toBe(false);
  });
});

describe('在一段尾巴里找命中的编号', () => {
  const tail = ' #ABC-19 #ABC-22 #ABC-1308 [P1.3] [P2.0] #41 #46';

  it('找出所有命中的（故事 + 工单）', () => {
    expect(matchLinkRefs('ABC-22', tail).map((r) => r.kind)).toEqual(['story']);
    expect(matchLinkRefs('41', tail).map((r) => r.kind)).toEqual(['issue']);
    expect(matchLinkRefs('1308', tail).map((r) => r.kind)).toEqual(['story']);
  });

  it('撞号的两个都找出来', () => {
    // 尾巴里既有故事 ABC-19、也有工单 #19 —— 同一个数，两种东西
    const both = matchLinkRefs('19', ' #ABC-19 #19 #41');
    expect(both.map((r) => r.kind)).toEqual(['story', 'issue']);
    expect(both.map(linkRefText)).toEqual(['ABC-19', '#19']);
  });

  it('产品标记不算命中', () => {
    expect(matchLinkRefs('P1.3', tail)).toEqual([]);
  });

  it('整段正文当尾巴传进来也行（parseLinks 自己挑）', () => {
    expect(matchLinkRefs('ABC-19', '触觉传感器驱动 #ABC-19 #41').map(linkRefText)).toEqual([
      'ABC-19',
    ]);
  });

  it('没有尾巴时什么都不匹配', () => {
    expect(matchLinkRefs('ABC-19', '')).toEqual([]);
  });

  it('尾巴里的三种标记各归各（parseLinks 的判定没被带偏）', () => {
    expect(parseLinks(tail).map((r) => `${r.kind}:${r.key}`)).toEqual([
      'story:ABC-19',
      'story:ABC-22',
      'story:ABC-1308',
      'prod:P1.3',
      'prod:P2.0',
      'issue:41',
      'issue:46',
    ]);
  });
});
