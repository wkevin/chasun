/**
 * Gitea issue 目录的解析。
 *
 * 只测纯函数那一层（`parseIssues`）—— 网络那部分由浏览器冒烟测试兜着。
 * Gitea 返回的字段又多又杂，投影成"哪几个字段算数"是唯一该被钉住的口径。
 */

import { describe, it, expect } from 'vitest';
import { parseIssues } from '../../web/api/issues.ts';

/** 一条 Gitea issue 的最小样本（字段名照 Gitea 的来） */
const one = {
  number: 1,
  title: '深圳、上海、南京多个团队对齐 OKR',
  state: 'open',
  html_url: 'http://gitea.example.com/acme/okr/issues/1',
  body: '对齐目标，统一部署 Task',
  labels: [{ name: '对齐' }],
  assignee: null,
  user: { login: 'alice', full_name: '' },
  created_at: '2026-10-26T14:48:29+08:00',
  updated_at: '2026-10-26T14:48:29+08:00',
};

describe('Gitea issue 目录', () => {
  it('投影出用得上的那几个字段', () => {
    const { issues, errors } = parseIssues([one]);
    expect(errors).toEqual([]);
    const issue = issues['1'];
    expect(issue.number).toBe(1);
    expect(issue.title).toBe('深圳、上海、南京多个团队对齐 OKR');
    expect(issue.state).toBe('open');
    expect(issue.htmlUrl).toBe('http://gitea.example.com/acme/okr/issues/1');
    expect(issue.labels).toEqual(['对齐']);
    expect(issue.createdAt).toBe('2026-10-26T14:48:29+08:00');
  });

  it('关掉的 issue 也留着（关了的也得看得见）', () => {
    const { issues } = parseIssues([{ ...one, number: 2, state: 'closed' }]);
    expect(issues['2'].state).toBe('closed');
  });

  it('不认识的 state 当作关着（别在界面上出现一个看不懂的状态）', () => {
    const { issues } = parseIssues([{ ...one, number: 3, state: 'whatever' }]);
    expect(issues['3'].state).toBe('closed');
  });

  it('没有编号的条目报错，不静默丢', () => {
    const { issues, errors } = parseIssues([{ title: '没有编号' }]);
    expect(Object.keys(issues)).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('返回的不是数组就报错', () => {
    const { issues, errors } = parseIssues({ nope: true });
    expect(issues).toEqual({});
    expect(errors).toHaveLength(1);
  });

  it('指派人取 Gitea 的 assignees，全名优先，没有就用登录名', () => {
    const withName = parseIssues([
      { ...one, number: 4, assignees: [{ login: 'abc', full_name: '张三' }] },
    ]);
    expect(withName.issues['4'].assignees).toEqual(['张三']);
    const withLogin = parseIssues([
      { ...one, number: 5, assignees: [{ login: 'abc', full_name: '' }] },
    ]);
    expect(withLogin.issues['5'].assignees).toEqual(['abc']);
  });

  it('登录名（账号 id）跟显示名一起留着，和 assignees 同序', () => {
    const { issues } = parseIssues([
      {
        ...one,
        number: 10,
        user: { login: 'boss', full_name: '老板' },
        assignees: [
          { login: 'abc', full_name: '张三' },
          { login: 'def', full_name: '' },
        ],
      },
    ]);
    expect(issues['10'].assignees).toEqual(['张三', 'def']);
    expect(issues['10'].assigneeLogins).toEqual(['abc', 'def']);
    expect(issues['10'].authorLogin).toBe('boss');
  });

  it('指派人多个时全都留着，顺序照 Gitea 的；老接口的单数 assignee 也认', () => {
    const many = parseIssues([
      { ...one, number: 6, assignees: [{ login: 'a', full_name: '甲' }, { login: 'b', full_name: '乙' }] },
    ]);
    expect(many.issues['6'].assignees).toEqual(['甲', '乙']);
    const single = parseIssues([{ ...one, number: 7, assignee: { login: 'b', full_name: '乙' } }]);
    expect(single.issues['7'].assignees).toEqual(['乙']);
  });

  it('同一个人重复出现只算一次', () => {
    const dup = parseIssues([
      {
        ...one,
        number: 9,
        assignees: [{ login: 'a', full_name: '甲' }, { login: 'a', full_name: '甲' }],
        assignee: { login: 'a', full_name: '甲' },
      },
    ]);
    expect(dup.issues['9'].assignees).toEqual(['甲']);
  });

  it('没指派就是空数组 —— 别把创建者当成指派人', () => {
    const { issues } = parseIssues([{ ...one, number: 8, user: { login: 'abc', full_name: '张三' } }]);
    expect(issues['8'].assignees).toEqual([]);
  });
});
