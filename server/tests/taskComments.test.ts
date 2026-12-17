/**
 * 往 issue 上写评论：要登录，用**登录者自己的** Gitea token。
 *
 * Gitea 那头用注入的 `fetch` 顶替。这里最要紧的几条：
 *   - 没登录写不了（401），而且**根本没去碰 Gitea**；
 *   - 登录后写，发给 Gitea 的是**登录者自己的 token**，不是服务端那个管理员 token
 *     —— 否则评论在 Gitea 上的作者会变成管理员；
 *   - 读只给预览用：`GET /last-comment` 取尾部一页的最后一条；登录了用本人 token，
 *     没登录用服务端 token。没有「列出全部评论」的接口。
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';

const SECRET = 'comments-test-secret';
const GITEA_WEB = 'http://gitea.test/gitea';
const GITEA_API = `${GITEA_WEB}/api/v1`;
const REPO = 'acme/okr';

const tmpRoot = mkdtempSync(join(tmpdir(), 'okr-comments-test-'));
process.env.MD_PATH = join(tmpRoot, 'OKR.md');
process.env.BACKUP_DIR = join(tmpRoot, 'backups');
process.env.TASK_DB = join(tmpRoot, 'tasks.db');
process.env.SESSION_DB = join(tmpRoot, 'sessions.db');
process.env.SESSION_SECRET = SECRET;
process.env.GITEA_WEB = GITEA_WEB;
process.env.GITEA_SERVER = GITEA_API;
process.env.GITEA_REPO = REPO;
process.env.GITEA_TOKEN = 'admin-token';
process.env.GITEA_OAUTH_CLIENT_ID = 'cid';
process.env.PUBLIC_URL = 'http://localhost/';
writeFileSync(process.env.MD_PATH, '# O1 目标\n\n1. 一条 KR —— @某人 #1\n');

const { createApp } = await import('../app.ts');
const { createMemorySessionStore } = await import('../auth/sessions.ts');

afterAll(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.SESSION_DB;
  delete process.env.TASK_DB;
  delete process.env.GITEA_TOKEN;
  delete process.env.TASK_COMMENT_PREVIEW;
  if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

/* ----------------- 假 Gitea ----------------- */

const rawComment = (
  id: number,
  body: string,
  user: { login: string; full_name: string; avatar_url: string }
) => ({
  id,
  body,
  created_at: `2026-12-0${id}T08:00:00+08:00`,
  updated_at: `2026-12-0${id}T08:30:00+08:00`,
  html_url: `${GITEA_WEB}/${REPO}/issues/5#issuecomment-${id}`,
  user,
});

function fakeGitea() {
  const calls: { method: string; url: string; auth: string; body: string }[] = [];
  let postStatus = 201;
  /** 假 issue 上的评论（按时间升序）；`totalHeader` 关掉就模拟反代吃掉总数头 */
  let comments: { id: number; body: string }[] = [];
  let totalHeader = true;
  /** GET 评论时 Gitea 回什么状态（0 = 正常） */
  let readStatus = 0;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    // fetch 的头不区分大小写（我们代码里写的是 `Authorization`），这里统一成小写再取
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    // 换 token 发的是 URLSearchParams 对象（不是字符串），String() 一下才拿得到 code
    const body = init?.body === undefined ? '' : String(init.body);
    calls.push({ method, url, auth: headers.authorization ?? '', body });
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    // —— 登录（OAuth）——
    if (url === `${GITEA_WEB}/login/oauth/access_token`) {
      const who = new URLSearchParams(body).get('code') ?? '';
      return json({ access_token: `at-${who}`, token_type: 'bearer' });
    }
    if (url === `${GITEA_WEB}/login/oauth/userinfo`) {
      const login = (headers.authorization ?? '').replace(/^Bearer at-/, '');
      return json({
        sub: '1',
        name: `名字-${login}`,
        preferred_username: login,
        email: '',
        picture: '',
      });
    }

    // —— 评论：写一条 / 读最后一条 ——
    const m = url.match(new RegExp(`^${GITEA_API}/repos/${REPO}/issues/(\\d+)/comments(\\?.*)?$`));
    if (m && method === 'POST' && !m[2]) {
      if (postStatus !== 201) return json({ message: 'forbidden' }, postStatus);
      const who = (headers.authorization ?? '').replace(/^token at-/, '');
      const { body: text } = JSON.parse(body) as { body: string };
      return json(rawComment(99, text, { login: who, full_name: `名字-${who}`, avatar_url: '' }), 201);
    }
    if (m && method === 'GET' && m[2]) {
      if (readStatus) return json({ message: 'nope' }, readStatus);
      const qs = new URL(url).searchParams;
      const page = Number(qs.get('page') ?? '1');
      const limit = Number(qs.get('limit') ?? '3');
      const items = comments.slice((page - 1) * limit, page * limit).map((c) =>
        rawComment(c.id, c.body, { login: `u${c.id}`, full_name: `人${c.id}`, avatar_url: '' })
      );
      const res = json(items);
      if (totalHeader) res.headers.set('x-total-count', String(comments.length));
      return res;
    }
    throw new Error(`假 Gitea 没料到会收到这个请求：${method} ${url}`);
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    /** 发到 Gitea 的请求里，「评论」相关的那些（登录的不算） */
    commentCalls: () => calls.filter((c) => c.url.includes('/comments')),
    /** 读评论的那些请求（GET …/comments?…） */
    readCalls: () =>
      calls.filter((c) => c.method === 'GET' && /\/comments\?/.test(c.url)),
    setPostStatus: (s: number) => (postStatus = s),
    setReadStatus: (s: number) => (readStatus = s),
    setComments: (list: { id: number; body: string }[]) => (comments = list),
    setTotalHeader: (on: boolean) => (totalHeader = on),
  };
}

function makeApp() {
  const gitea = fakeGitea();
  const app = createApp({
    auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() },
  });
  return { app, gitea };
}

/** 走完「跳去 Gitea → 跳回来」，返回一个带着会话 cookie 的 agent。 */
async function loginAs(app: Express, login: string) {
  const agent = request.agent(app);
  const first = await agent.get('/api/auth/login').expect(302);
  const state = new URL(first.headers.location).searchParams.get('state')!;
  await agent.get(`/api/auth/callback?code=${login}&state=${state}`).expect(302);
  return agent;
}

/* ----------------- 读最后一条（预览） ----------------- */

describe('GET /api/tasks/:number/last-comment', () => {
  it('没登录也能读：用服务端的 token 去取（评论本来就是可读的）', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([{ id: 1, body: '游客也能看到' }]);
    const res = await request(app).get('/api/tasks/5/last-comment').expect(200);
    expect(res.body.data.comment).toMatchObject({ id: 1, body: '游客也能看到' });
    const reads = gitea.readCalls();
    expect(reads).toHaveLength(1);
    expect(reads[0].auth).toBe('token admin-token');
  });

  it('没登录 + 服务端 token 被拒 → 502（是部署配置问题，不是「要登录」）', async () => {
    const { app, gitea } = makeApp();
    gitea.setReadStatus(401);
    const res = await request(app).get('/api/tasks/5/last-comment').expect(502);
    expect(res.body.error.code).toBe('GITEA_UPSTREAM');
  });

  it('登录后返回最后一条有正文的评论，用的是登录者自己的 token', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([
      { id: 1, body: '第一条' },
      { id: 2, body: '最后一条' },
    ]);
    const agent = await loginAs(app, 'dev1');
    const res = await agent.get('/api/tasks/5/last-comment').expect(200);

    expect(res.body.data.comment).toMatchObject({
      id: 2,
      author: '人2',
      body: '最后一条',
    });
    const reads = gitea.readCalls();
    expect(reads).toHaveLength(1);
    expect(reads[0].url).toContain(`/repos/${REPO}/issues/5/comments?`);
    expect(reads[0].auth).toBe('token at-dev1');
    expect(reads[0].auth).not.toContain('admin-token');
  });

  it('没有评论 → comment: null', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([]);
    const agent = await loginAs(app, 'dev1');
    const res = await agent.get('/api/tasks/5/last-comment').expect(200);
    expect(res.body.data.comment).toBeNull();
  });

  it('Gitea 的拒绝原样翻译：401 → 重新登录，403 → 没权限，404 → 没这条 issue，5xx → 502', async () => {
    const cases: [number, number, string][] = [
      [401, 401, 'AUTH_EXPIRED'],
      [403, 403, 'GITEA_FORBIDDEN'],
      [404, 404, 'ISSUE_NOT_FOUND'],
      [500, 502, 'GITEA_UPSTREAM'],
    ];
    for (const [upstream, status, code] of cases) {
      const { app, gitea } = makeApp();
      gitea.setReadStatus(upstream);
      const agent = await loginAs(app, 'dev1');
      const res = await agent.get('/api/tasks/5/last-comment').expect(status);
      expect(res.body.error.code).toBe(code);
    }
  });

  it('60 秒内重复请求只问 Gitea 一次（匿名共用服务端 token 的那份缓存）', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([{ id: 1, body: '缓存住' }]);
    const first = await request(app).get('/api/tasks/5/last-comment').expect(200);
    const second = await request(app).get('/api/tasks/5/last-comment').expect(200);
    expect(first.body.data.comment).toEqual(second.body.data.comment);
    expect(gitea.readCalls()).toHaveLength(1);
  });

  it('登录者和匿名不共享缓存：各用各的 token 各取一次', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([{ id: 1, body: '同一条' }]);
    await request(app).get('/api/tasks/5/last-comment').expect(200);
    const agent = await loginAs(app, 'dev1');
    await agent.get('/api/tasks/5/last-comment').expect(200);

    const reads = gitea.readCalls();
    expect(reads.map((r) => r.auth)).toEqual(['token admin-token', 'token at-dev1']);
  });

  it('出错不缓存：Gitea 500 之后修好了，下一次还能取到', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([{ id: 1, body: '修好了' }]);
    gitea.setReadStatus(500);
    await request(app).get('/api/tasks/5/last-comment').expect(502);
    gitea.setReadStatus(0);
    const res = await request(app).get('/api/tasks/5/last-comment').expect(200);
    expect(res.body.data.comment).toMatchObject({ id: 1 });
    expect(gitea.readCalls()).toHaveLength(2);
  });

  it('同步过之后，本地表里没有的编号直接 404，不碰 Gitea', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-comments-store-'));
    const { TaskStore } = await import('../tasks/db.ts');
    const store = new TaskStore(join(dir, 'tasks.db'));
    store.applySync(
      [
        {
          number: 5,
          title: 'issue 5',
          state: 'open',
          htmlUrl: '',
          labels: [],
          assignees: [],
          comments: 1,
          body: '',
          createdAt: '2026-12-01T08:00:00+08:00',
          updatedAt: '2026-12-01T08:00:00+08:00',
        },
      ],
      { byIssue: new Map(), knownDimensions: new Map() }
    );
    const gitea = fakeGitea();
    gitea.setComments([{ id: 1, body: '有评论' }]);
    const app = createApp({
      auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() },
      taskStore: store,
    });

    try {
      const ok = await request(app).get('/api/tasks/5/last-comment').expect(200);
      expect(ok.body.data.comment).toMatchObject({ id: 1 });

      const missing = await request(app).get('/api/tasks/999/last-comment').expect(404);
      expect(missing.body.error.code).toBe('TASK_NOT_FOUND');

      // 只有 #5 那一次：不存在的编号没有变成上游请求
      expect(gitea.readCalls()).toHaveLength(1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('写完评论后这个编号的预览缓存作废（任何 token 维度）', async () => {
    const { app, gitea } = makeApp();
    gitea.setComments([{ id: 1, body: '旧的' }]);
    await request(app).get('/api/tasks/5/last-comment').expect(200);

    const agent = await loginAs(app, 'dev1');
    await agent.post('/api/tasks/5/comments').send({ body: '新评论一条' }).expect(201);

    // 匿名那份缓存被作废了，得重新问 Gitea
    await request(app).get('/api/tasks/5/last-comment').expect(200);
    expect(gitea.readCalls()).toHaveLength(2);
  });

  it('只读模式（READONLY=1）下 GET 照常可用', async () => {
    process.env.READONLY = '1';
    vi.resetModules();
    const { createApp: createRo } = await import('../app.ts');
    const gitea = fakeGitea();
    gitea.setComments([{ id: 1, body: '只读也能读' }]);
    const ro = createRo({ auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() } });
    process.env.READONLY = '';

    const agent = await loginAs(ro, 'dev1');
    const res = await agent.get('/api/tasks/5/last-comment').expect(200);
    expect(res.body.data.comment.body).toBe('只读也能读');
  });
});

/* ----------------- 总开关 ----------------- */

describe('评论预览开关（TASK_COMMENT_PREVIEW）', () => {
  it('=0 时接口直接 404，完全不碰 Gitea；capabilities 也说不开', async () => {
    process.env.TASK_COMMENT_PREVIEW = '0';
    vi.resetModules();
    const { createApp: createOff } = await import('../app.ts');
    process.env.TASK_COMMENT_PREVIEW = '';

    const gitea = fakeGitea();
    gitea.setComments([{ id: 1, body: '不该被读到' }]);
    const app = createOff({
      auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() },
    });

    const res = await request(app).get('/api/tasks/5/last-comment').expect(404);
    expect(res.body.error.code).toBe('COMMENT_PREVIEW_DISABLED');
    expect(gitea.readCalls()).toHaveLength(0);

    const caps = await request(app).get('/api/capabilities').expect(200);
    expect(caps.body.data.commentPreview).toBe(false);
  });

  it('不配 = 开：capabilities.commentPreview = true', async () => {
    delete process.env.TASK_COMMENT_PREVIEW;
    vi.resetModules();
    const { createApp: createOn } = await import('../app.ts');
    const app = createOn({
      auth: { fetch: fakeGitea().fetchImpl, sessions: createMemorySessionStore() },
    });

    const caps = await request(app).get('/api/capabilities').expect(200);
    expect(caps.body.data.commentPreview).toBe(true);
  });
});

/* ----------------- 写 ----------------- */

describe('POST /api/tasks/:number/comments', () => {
  it('没登录 → 401，而且根本没去碰 Gitea', async () => {
    const { app, gitea } = makeApp();
    const res = await request(app).post('/api/tasks/5/comments').send({ body: '你好' }).expect(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(gitea.commentCalls()).toHaveLength(0);
  });

  it('登录后能写：用**登录者自己的** token 发到 Gitea，不是管理员的', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    const res = await agent.post('/api/tasks/5/comments').send({ body: '  你好  ' }).expect(201);

    expect(res.body.data.comment).toMatchObject({
      id: 99,
      author: '名字-dev1',
      body: '你好', // 首尾空白被裁掉了
    });
    const posted = gitea.commentCalls().filter((c) => c.method === 'POST');
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toBe(`${GITEA_API}/repos/${REPO}/issues/5/comments`);
    expect(posted[0].auth).toBe('token at-dev1');
    expect(posted[0].auth).not.toContain('admin-token');
    expect(JSON.parse(posted[0].body)).toEqual({ body: '你好' });
  });

  it('空评论 / 没有 body → 400，不碰 Gitea', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    for (const body of [{ body: '' }, { body: '   ' }, {}, { body: 123 }]) {
      const res = await agent.post('/api/tasks/5/comments').send(body).expect(400);
      expect(res.body.error.code).toBe('INVALID_BODY');
    }
    expect(gitea.commentCalls()).toHaveLength(0);
  });

  it('跨站发起的写请求 → 403；同源（代理改了 Host 也认）→ 放行', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');

    const evil = await agent
      .post('/api/tasks/5/comments')
      .set('Origin', 'http://evil.test')
      .send({ body: '你好' })
      .expect(403);
    expect(evil.body.error.code).toBe('CSRF_REJECTED');
    expect(gitea.commentCalls()).toHaveLength(0);

    // 浏览器从 chasun.test 进来，反代把 Host 改成了 127.0.0.1:3001 并带了 X-Forwarded-*
    await agent
      .post('/api/tasks/5/comments')
      .set('Host', '127.0.0.1:3001')
      .set('X-Forwarded-Host', 'chasun.test')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://chasun.test')
      .send({ body: '你好' })
      .expect(201);
    expect(gitea.commentCalls()).toHaveLength(1);
  });

  it('Gitea 的拒绝原样翻译：401 → 重新登录，403 → 没权限，404 → 没这条 issue，5xx → 502', async () => {
    const cases: [number, number, string][] = [
      [401, 401, 'AUTH_EXPIRED'],
      [403, 403, 'GITEA_FORBIDDEN'],
      [404, 404, 'ISSUE_NOT_FOUND'],
      [422, 400, 'INVALID_BODY'],
      [500, 502, 'GITEA_UPSTREAM'],
    ];
    for (const [upstream, status, code] of cases) {
      const { app, gitea } = makeApp();
      gitea.setPostStatus(upstream);
      const agent = await loginAs(app, 'dev1');
      const res = await agent.post('/api/tasks/5/comments').send({ body: '你好' }).expect(status);
      expect(res.body.error.code).toBe(code);
      // Gitea 自己说的那句话带上（方便看出是 scope 不够还是没权限）
      expect(res.body.error.message).toContain(String(upstream));
    }
  });

  it('退出之后旧 cookie 也不能再写', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    await agent.post('/api/auth/logout').expect(200);
    await agent.post('/api/tasks/5/comments').send({ body: '你好' }).expect(401);
    expect(gitea.commentCalls()).toHaveLength(0);
  });

  it('只读模式（READONLY=1）下登录了也写不了', async () => {
    process.env.READONLY = '1';
    vi.resetModules();
    const { createApp: createRo } = await import('../app.ts');
    const gitea = fakeGitea();
    const ro = createRo({ auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() } });
    process.env.READONLY = '';

    const agent = await loginAs(ro, 'dev1');
    const res = await agent.post('/api/tasks/5/comments').send({ body: '你好' }).expect(403);
    expect(res.body.error.code).toBe('READ_ONLY');
    expect(gitea.commentCalls()).toHaveLength(0);
  });
});
