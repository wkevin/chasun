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
  process.env.GITEA_TOKEN = 'test-token';
  process.env.GITEA_SERVER = 'http://gitea.example/api/v1';
  process.env.GITEA_REPO = 'owner/repo';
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
    process.env.GITEA_TOKEN = '';
    vi.resetModules();
    const { fetchAllGiteaIssues, GiteaNotConfiguredError } = await import('../tasks/gitea.ts');
    await expect(fetchAllGiteaIssues()).rejects.toBeInstanceOf(GiteaNotConfiguredError);
  });
});

/* ---------------- fetchLastIssueComment（评论框占位符） ---------------- */

type RawComment = { id: number; body: string };

/**
 * 一台假 Gitea 的评论接口：按时间**升序**返回，`limit` 照给、带 `X-Total-Count`。
 * 记录每次请求的 page / limit，用来钉「通常只发一个请求」。
 */
function fakeComments(
  comments: RawComment[],
  opts: { totalHeader?: boolean } = {}
) {
  const calls: { page: number; limit: number; auth: string }[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const page = Number(u.searchParams.get('page') ?? '1');
    const limit = Number(u.searchParams.get('limit') ?? '3');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    calls.push({ page, limit, auth: headers.authorization ?? '' });
    const items = comments.slice((page - 1) * limit, page * limit).map((c) => ({
      id: c.id,
      body: c.body,
      created_at: '2026-12-01T08:00:00Z',
      updated_at: '2026-12-01T08:00:00Z',
      html_url: `http://gitea.example/owner/repo/issues/5#issuecomment-${c.id}`,
      user: { login: `u${c.id}`, full_name: `人${c.id}`, avatar_url: '' },
    }));
    const h = new Headers();
    if (opts.totalHeader !== false) h.set('x-total-count', String(comments.length));
    return new Response(JSON.stringify(items), { status: 200, headers: h });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('fetchLastIssueComment', () => {
  it('本地评论数准确：只发一个请求，落在正确尾页', async () => {
    const { fetchLastIssueComment } = await load();
    const all = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, body: `第 ${i + 1} 条` }));
    const { impl, calls } = fakeComments(all);
    const last = await fetchLastIssueComment(5, 'at-dev1', 10, impl);
    expect(last?.body).toBe('第 10 条');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ page: 4, limit: 3 });
    // 用的是登录者自己的 token
    expect(calls[0].auth).toBe('token at-dev1');
  });

  it('本地评论数落后：按 X-Total-Count 校正页号，补一个请求拿真正的最后一条', async () => {
    const { fetchLastIssueComment } = await load();
    const all = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, body: `第 ${i + 1} 条` }));
    const { impl, calls } = fakeComments(all);
    const last = await fetchLastIssueComment(5, 'at-dev1', 5, impl);
    expect(last?.body).toBe('第 12 条');
    expect(calls.map((c) => c.page)).toEqual([2, 4]);
  });

  it('没有 X-Total-Count：只发一个请求，按本地计数取', async () => {
    const { fetchLastIssueComment } = await load();
    const all = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, body: `第 ${i + 1} 条` }));
    const { impl, calls } = fakeComments(all, { totalHeader: false });
    const last = await fetchLastIssueComment(5, 'at-dev1', 10, impl);
    expect(last?.body).toBe('第 10 条');
    expect(calls).toHaveLength(1);
  });

  it('没有 X-Total-Count 且本地记着 0 条：无法定位尾部，返回 null（不拿最早的冒充最后）', async () => {
    const { fetchLastIssueComment } = await load();
    const { impl } = fakeComments([{ id: 1, body: '最早的一条' }], { totalHeader: false });
    expect(await fetchLastIssueComment(5, 'at-dev1', 0, impl)).toBeNull();
  });

  it('尾部是空正文的系统事件：跳过它，取前一条有正文的', async () => {
    const { fetchLastIssueComment } = await load();
    const all = [
      { id: 1, body: '有内容' },
      { id: 2, body: '最后一条有内容' },
      { id: 3, body: '' },
    ];
    const { impl } = fakeComments(all);
    const last = await fetchLastIssueComment(5, 'at-dev1', 3, impl);
    expect(last?.body).toBe('最后一条有内容');
  });

  it('尾部一页全是空正文：退一页再找', async () => {
    const { fetchLastIssueComment } = await load();
    const all = [
      { id: 1, body: '早先的评论' },
      { id: 2, body: '   ' },
      { id: 3, body: '' },
      { id: 4, body: '' },
      { id: 5, body: '' },
      { id: 6, body: '' },
    ];
    const { impl, calls } = fakeComments(all);
    const last = await fetchLastIssueComment(5, 'at-dev1', 6, impl);
    expect(last?.body).toBe('早先的评论');
    expect(calls.map((c) => c.page)).toEqual([2, 1]);
  });

  it('没有评论：返回 null', async () => {
    const { fetchLastIssueComment } = await load();
    const { impl } = fakeComments([]);
    expect(await fetchLastIssueComment(5, 'at-dev1', 0, impl)).toBeNull();
  });

  it('Gitea 拒绝：抛 GiteaApiError，带着状态码', async () => {
    const { fetchLastIssueComment, GiteaApiError } = await load();
    for (const status of [401, 403, 404, 500]) {
      const impl = (async () => new Response('{}', { status })) as unknown as typeof fetch;
      const err = await fetchLastIssueComment(5, 'at-dev1', 1, impl).catch((e) => e);
      expect(err).toBeInstanceOf(GiteaApiError);
      expect(err.status).toBe(status);
    }
  });
});
