/**
 * 最后一条评论的前端内存缓存。
 *
 * 这是「展开任务不给 Gitea 添压力」的关键：同一任务 30 分钟内反复展开只取一次；
 * 发完评论直接用响应里的那条，不再 GET。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IssueComment } from '../../shared/tasks.ts';
import { peekLastComment, tasksApi } from './tasks.ts';

function comment(id: number, body: string): IssueComment {
  return {
    id,
    author: `人${id}`,
    avatarUrl: '',
    body,
    createdAt: '',
    updatedAt: '',
    htmlUrl: '',
  };
}

function reply(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tasksApi.lastComment', () => {
  it('同一任务第二次取走缓存，不再请求', async () => {
    const fetchMock = vi.fn(async () => reply({ comment: comment(1, '最后一条') }));
    vi.stubGlobal('fetch', fetchMock);

    const first = await tasksApi.lastComment(9101);
    const second = await tasksApi.lastComment(9101);
    expect(first).toMatchObject({ id: 1 });
    expect(second).toMatchObject({ id: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekLastComment(9101)).toMatchObject({ id: 1 });
  });

  it('没有评论的 null 也缓存，避免反复去问', async () => {
    const fetchMock = vi.fn(async () => reply({ comment: null }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await tasksApi.lastComment(9102)).toBeNull();
    expect(await tasksApi.lastComment(9102)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekLastComment(9102)).toBeNull();
  });

  it('发完评论直接更新缓存，之后读预览不再 GET', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return reply({ comment: comment(50, '刚发的') });
      return reply({ comment: comment(49, '之前那条') });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect((await tasksApi.lastComment(9103))?.id).toBe(49);
    const sent = await tasksApi.addComment(9103, '刚发的');
    expect(sent.comment.id).toBe(50);
    expect(await tasksApi.lastComment(9103)).toMatchObject({ id: 50, body: '刚发的' });

    const gets = fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST');
    expect(gets).toHaveLength(1);
  });
});
