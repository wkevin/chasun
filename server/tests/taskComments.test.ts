/**
 * 往 issue 上写评论：要登录，用**登录者自己的** Gitea token。
 *
 * Gitea 那头用注入的 `fetch` 顶替。这里最要紧的三条：
 *   - 没登录写不了（401），而且**根本没去碰 Gitea**；
 *   - 登录后写，发给 Gitea 的是**登录者自己的 token**，不是服务端那个管理员 token
 *     —— 否则评论在 Gitea 上的作者会变成管理员；
 *   - **没有读评论的接口**（GET → 404，也不碰 Gitea）—— 详情里不拉评论列表。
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
process.env.OKR_PATH = join(tmpRoot, 'OKR.md');
process.env.BACKUP_DIR = join(tmpRoot, 'backups');
process.env.OKR_TASK_DB = join(tmpRoot, 'tasks.db');
process.env.OKR_SESSION_DB = join(tmpRoot, 'sessions.db');
process.env.OKR_SESSION_SECRET = SECRET;
process.env.OKR_GITEA_WEB = GITEA_WEB;
process.env.OKR_GITEA_SERVER = GITEA_API;
process.env.OKR_GITEA_REPO = REPO;
process.env.OKR_GITEA_TOKEN = 'admin-token';
process.env.OKR_GITEA_OAUTH_CLIENT_ID = 'cid';
process.env.OKR_PUBLIC_URL = 'http://localhost/';
writeFileSync(process.env.OKR_PATH, '# O1 目标\n\n1. 一条 KR —— @某人 #1\n');

const { createApp } = await import('../app.ts');
const { createMemorySessionStore } = await import('../auth/sessions.ts');

afterAll(() => {
  delete process.env.OKR_SESSION_SECRET;
  delete process.env.OKR_SESSION_DB;
  delete process.env.OKR_TASK_DB;
  delete process.env.OKR_GITEA_TOKEN;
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

    // —— 评论：只有「写」这一种。读评论的请求一律当没料到（说明代码里不该有）——
    const m = url.match(new RegExp(`^${GITEA_API}/repos/${REPO}/issues/(\\d+)/comments$`));
    if (m && method === 'POST') {
      if (postStatus !== 201) return json({ message: 'forbidden' }, postStatus);
      const who = (headers.authorization ?? '').replace(/^token at-/, '');
      const { body: text } = JSON.parse(body) as { body: string };
      return json(rawComment(99, text, { login: who, full_name: `名字-${who}`, avatar_url: '' }), 201);
    }
    throw new Error(`假 Gitea 没料到会收到这个请求：${method} ${url}`);
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    /** 发到 Gitea 的请求里，「评论」相关的那些（登录的不算） */
    commentCalls: () => calls.filter((c) => c.url.includes('/comments')),
    setPostStatus: (s: number) => (postStatus = s),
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

/* ----------------- 不读 ----------------- */

describe('GET /api/tasks/:number/comments', () => {
  it('没有这个接口：404，而且不去碰 Gitea（详情里不拉评论列表）', async () => {
    const { app, gitea } = makeApp();
    await request(app).get('/api/tasks/5/comments').expect(404);
    const agent = await loginAs(app, 'dev1');
    await agent.get('/api/tasks/5/comments').expect(404);
    expect(gitea.commentCalls()).toHaveLength(0);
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

  it('只读模式（OKR_READONLY=1）下登录了也写不了', async () => {
    process.env.OKR_READONLY = '1';
    vi.resetModules();
    const { createApp: createRo } = await import('../app.ts');
    const gitea = fakeGitea();
    const ro = createRo({ auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() } });
    process.env.OKR_READONLY = '';

    const agent = await loginAs(ro, 'dev1');
    const res = await agent.post('/api/tasks/5/comments').send({ body: '你好' }).expect(403);
    expect(res.body.error.code).toBe('READ_ONLY');
    expect(gitea.commentCalls()).toHaveLength(0);
  });
});
