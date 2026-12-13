/**
 * 详情面板里两张列表的排序：**按编号从小到大**。
 *
 * 盯两件事：
 *   - **编号是按数比，不是按字符串比**（`ABC-33` 在 `ABC-1128` 前面）
 *   - **排序不碰数据本身**：只动给出的数组，不动它背后的故事/issue
 */

import { describe, it, expect } from 'vitest';
import type { UserStory } from '../../shared/types.ts';
import type { GiteaIssue } from '../api/issues.ts';
import type { IssueRef } from './issueLinks.ts';
import { compareUsId, sortIssueRefs, sortUserStories } from './sort.ts';

const us = (id: string): UserStory => ({
  id,
  title: `故事 ${id}`,
  status: '开发中',
  tags: [],
});

const issue = (number: number, over: Partial<GiteaIssue> = {}): GiteaIssue => ({
  number,
  title: `issue ${number}`,
  state: 'open',
  htmlUrl: '',
  labels: [],
  assignees: [],
  createdAt: '',
  updatedAt: '',
  ...over,
});

const ref = (number: number, over?: Partial<GiteaIssue>): IssueRef => ({
  number,
  issue: over === undefined ? undefined : issue(number, over),
});

describe('compareUsId —— 编号按数比', () => {
  it('尾号比数字，不比字符串', () => {
    expect(compareUsId('ABC-33', 'ABC-1128')).toBeLessThan(0);
    expect(compareUsId('ABC-1128', 'ABC-33')).toBeGreaterThan(0);
    expect(compareUsId('ABC-2577', 'ABC-2578')).toBeLessThan(0);
  });

  it('前缀不同先比前缀', () => {
    expect(compareUsId('ABC-1', 'XYZ-1')).toBeLessThan(0);
  });

  it('尾号不是数字时退回整串比', () => {
    expect(compareUsId('ABC-abc', 'ABC-abc')).toBe(0);
    expect(compareUsId('ABC-abc', 'ABC-1')).toBeGreaterThan(0);
  });
});

describe('sortUserStories —— 按编号升序', () => {
  it('ABC-13 排在 ABC-1127 前面（不是字符串序）', () => {
    const list = [us('ABC-1307'), us('ABC-14'), us('ABC-1127'), us('ABC-13')];
    expect(sortUserStories(list).map((s) => s.id)).toEqual([
      'ABC-13',
      'ABC-14',
      'ABC-1127',
      'ABC-1307',
    ]);
  });

  it('不动传入的数组', () => {
    const src = [us('ABC-1128'), us('ABC-33')];
    sortUserStories(src);
    expect(src.map((s) => s.id)).toEqual(['ABC-1128', 'ABC-33']);
  });
});

describe('sortIssueRefs —— 按编号升序', () => {
  it('编号升序', () => {
    expect(sortIssueRefs([ref(22), ref(3), ref(7)]).map((r) => r.number)).toEqual([3, 7, 22]);
  });

  it('查不到的 issue（没有本体）照样在列表里，按编号排', () => {
    const mixed = [ref(22), ref(3, { title: '甲' }), ref(7)];
    expect(sortIssueRefs(mixed).map((r) => r.number)).toEqual([3, 7, 22]);
  });

  it('不动传入的数组', () => {
    const src = [ref(22), ref(3)];
    sortIssueRefs(src);
    expect(src.map((r) => r.number)).toEqual([22, 3]);
  });
});
