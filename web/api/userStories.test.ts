/**
 * 用户故事 CSV 的取数：区分「文件不存在」和「真出故障」。
 *
 * 这两种情况在界面上是两回事：
 *   - 404 = 这台机器没装这个功能 → **不报警告、「数据信息」里不列**；
 *   - 其它错误（网络挂了 / 500 / 解析不出来）= 故障 → 该让人看见。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchUserStories, UserStoriesMissingError } from './userStories.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** 造一个只回应指定状态的 fetch */
function mockFetch(status: number, body = '', headers: Record<string, string> = {}): void {
  globalThis.fetch = vi.fn(async () =>
    new Response(body, { status, headers })
  ) as unknown as typeof fetch;
}

describe('fetchUserStories', () => {
  it('404：抛 UserStoriesMissingError（不是故障，是没这个功能）', async () => {
    mockFetch(404);
    await expect(fetchUserStories('/UserStory.csv')).rejects.toBeInstanceOf(
      UserStoriesMissingError
    );
  });

  it('404 的错误里带着 URL，方便排查', async () => {
    mockFetch(404);
    await expect(fetchUserStories('/UserStory.csv')).rejects.toThrow('/UserStory.csv');
  });

  it('500：普通错误（是故障，要让人看见）', async () => {
    mockFetch(500, 'boom');
    const err = await fetchUserStories('/UserStory.csv').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UserStoriesMissingError);
    expect(err.message).toContain('500');
  });

  it('取到 CSV：解析出故事，带上修改时间', async () => {
    mockFetch(
      200,
      '标识,标题,状态\nABC-1,第一件事,已完成\n',
      { 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }
    );
    const result = await fetchUserStories('/UserStory.csv');
    expect(Object.keys(result.stories)).toEqual(['ABC-1']);
    expect(result.mtime).toBe('Wed, 01 Jan 2025 00:00:00 GMT');
  });

  it('CSV 在但解析不出东西：普通错误（文件坏了，该让人看见）', async () => {
    mockFetch(200, '缺列的表头\n');
    const err = await fetchUserStories('/UserStory.csv').catch((e) => e);
    expect(err).not.toBeInstanceOf(UserStoriesMissingError);
  });
});
