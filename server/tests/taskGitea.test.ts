/**
 * Gitea 分页（任务表同步的数据源）。
 *
 * 这里钉的是一条**踩过的坑**：Gitea 把 `limit` 封顶在 `MAX_RESPONSE_ITEMS`
 * （默认 50），请求 100 条也只回 50 条。按请求的页大小算页数，
 * 56 条的仓库只会翻第 1 页 —— 后面 6 条静默丢掉，界面上看不出任何异常。
 */

import { describe, it, expect, vi } from 'vitest';

type Raw = { number: number };

/** 一台把 limit 封顶在 50 的假 Gitea */
function fakeGitea(total: number, withTotalHeader = true) {
  const all: Raw[] = Array.from({ length: total }, (_, i) => ({ number: i + 1 }));
  const pages: number[] = [];
  const impl = (async (url: string | URL) => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get('page') ?? '1');
    pages.push(page);
    const items = all.slice((page - 1) * 50, page * 50);
    const headers = new Headers();
    if (withTotalHeader) headers.set('x-total-count', String(total));
    return new Response(JSON.stringify(items), { status: 200, headers });
  }) as unknown as typeof fetch;
  return { impl, pages };
}

async function load() {
  process.env.OKR_GITEA_TOKEN = 'test-token';
  process.env.OKR_GITEA_SERVER = 'http://gitea.example/api/v1';
  process.env.OKR_GITEA_REPO = 'owner/repo';
  vi.resetModules();
  return import('../tasks/gitea.ts');
}

describe('fetchAllGiteaIssues', () => {
  it('Gitea 把一页封顶在 50 时，仍然翻到最后一页', async () => {
    const { fetchAllGiteaIssues } = await load();
    const { impl, pages } = fakeGitea(56);
    const { issues, errors } = await fetchAllGiteaIssues(impl);
    expect(errors).toEqual([]);
    expect(issues).toHaveLength(56);
    expect(pages).toEqual([1, 2]);
  });

  it('总数正好是一页的整数倍：不多翻一页', async () => {
    const { fetchAllGiteaIssues } = await load();
    const { impl, pages } = fakeGitea(100);
    expect((await fetchAllGiteaIssues(impl)).issues).toHaveLength(100);
    expect(pages).toEqual([1, 2]);
  });

  it('不足一页：只请求第 1 页', async () => {
    const { fetchAllGiteaIssues } = await load();
    const { impl, pages } = fakeGitea(7);
    expect((await fetchAllGiteaIssues(impl)).issues).toHaveLength(7);
    expect(pages).toEqual([1]);
  });

  it('没有 X-Total-Count（反代吃掉了）：翻到不满一页为止', async () => {
    const { fetchAllGiteaIssues } = await load();
    const { impl } = fakeGitea(56, false);
    expect((await fetchAllGiteaIssues(impl)).issues).toHaveLength(56);
  });

  it('第 2 页失败：已拿到的照常返回，并带着一条 error（不静默丢）', async () => {
    const { fetchAllGiteaIssues } = await load();
    const { impl } = fakeGitea(56);
    const flaky = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.searchParams.get('page') === '2') return new Response('boom', { status: 502 });
      return impl(url);
    }) as unknown as typeof fetch;
    const { issues, errors } = await fetchAllGiteaIssues(flaky);
    expect(issues).toHaveLength(50);
    expect(errors[0]).toContain('第 2 页');
  });

  it('没配 token：抛 GiteaNotConfiguredError', async () => {
    process.env.OKR_GITEA_TOKEN = '';
    vi.resetModules();
    const { fetchAllGiteaIssues, GiteaNotConfiguredError } = await import('../tasks/gitea.ts');
    await expect(fetchAllGiteaIssues()).rejects.toBeInstanceOf(GiteaNotConfiguredError);
  });
});
