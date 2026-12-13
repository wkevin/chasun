/**
 * `GET /api/gitea/users` — 评论里 @ 提及用的账号搜索。
 *
 * 要证明的几条：
 *   - 要登录（没登录 401，而且根本没去问 Gitea）；
 *   - 只列**当前组织**的成员（拉 `/orgs/:org/members`，不是全站用户），
 *     只回 login / 显示名 / 头像，邮箱这类字段不透传；
 *   - 成员名单有短缓存：连着搜几次只打一次 Gitea。
 */

import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';

const GITEA_WEB = 'http://gitea.test/gitea';
const GITEA_API = `${GITEA_WEB}/api/v1`;
const ADMIN_TOKEN = 'admin-token';

const tmpRoot = mkdtempSync(join(tmpdir(), 'okr-gitea-users-test-'));
process.env.OKR_PATH = join(tmpRoot, 'OKR.md');
process.env.BACKUP_DIR = join(tmpRoot, 'backups');
process.env.OKR_TASK_DB = join(tmpRoot, 'tasks.db');
process.env.OKR_SESSION_DB = join(tmpRoot, 'sessions.db');
process.env.OKR_SESSION_SECRET = 'users-test-secret';
process.env.OKR_GITEA_WEB = GITEA_WEB;
process.env.OKR_GITEA_SERVER = GITEA_API;
process.env.OKR_GITEA_REPO = 'acme/okr';
process.env.OKR_GITEA_TOKEN = ADMIN_TOKEN;
process.env.OKR_GITEA_OAUTH_CLIENT_ID = 'cid';
process.env.OKR_PUBLIC_URL = 'http://localhost/';
writeFileSync(process.env.OKR_PATH, '# O1 目标\n\n1. 一条 KR #1\n');

const { createApp } = await import('../app.ts');
const { createMemorySessionStore } = await import('../auth/sessions.ts');

afterAll(() => {
  delete process.env.OKR_SESSION_SECRET;
  delete process.env.OKR_SESSION_DB;
  delete process.env.OKR_TASK_DB;
  delete process.env.OKR_GITEA_TOKEN;
  if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

const user = (login: string, full_name: string) => ({
  id: 1,
  login,
  login_name: '',
  full_name,
  email: `${login}@corp.example`,
  avatar_url: `${GITEA_WEB}/avatars/${login}.png`,
  username: login,
});

/** 组织里就这三个人；全站还有别人（`outsider`），组织成员接口不该把他们带出来。 */
const ORG_MEMBERS = [
  user('wangjj', '王五'),
  user('lisi', '李四'),
  user('zhangsan', '张三'),
];

function fakeGitea(opts: { envelope?: boolean; membersStatus?: number } = {}) {
  const calls: { method: string; url: string; auth: string }[] = [];

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    calls.push({ method, url, auth: headers.authorization ?? '' });
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    // 登录（OAuth）
    if (url === `${GITEA_WEB}/login/oauth/access_token`) {
      const who = new URLSearchParams(String(init?.body ?? '')).get('code') ?? '';
      return json({ access_token: `at-${who}`, token_type: 'bearer' });
    }
    if (url === `${GITEA_WEB}/login/oauth/userinfo`) {
      const login = headers.authorization.replace(/^Bearer at-/, '');
      return json({ sub: '1', name: `名字-${login}`, preferred_username: login, email: '', picture: '' });
    }

    // 组织成员（第一页就是全部，条数 < 50 让服务端收工）
    if (url.startsWith(`${GITEA_API}/orgs/acme/members`)) {
      if (opts.membersStatus && opts.membersStatus !== 200) {
        return json({ message: 'boom' }, opts.membersStatus);
      }
      return json(opts.envelope ? { ok: true, data: ORG_MEMBERS } : ORG_MEMBERS);
    }

    throw new Error(`假 Gitea 没料到会收到这个请求：${method} ${url}`);
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    memberCalls: () => calls.filter((c) => c.url.includes('/orgs/acme/members')),
  };
}

function makeApp(opts: Parameters<typeof fakeGitea>[0] = {}) {
  const gitea = fakeGitea(opts);
  const app = createApp({ auth: { fetch: gitea.fetchImpl, sessions: createMemorySessionStore() } });
  return { app, gitea };
}

/** 走完「跳去 Gitea → 跳回来」，返回带会话 cookie 的 agent。 */
async function loginAs(app: Express, login: string) {
  const agent = request.agent(app);
  const first = await agent.get('/api/auth/login').expect(302);
  const state = new URL(first.headers.location).searchParams.get('state')!;
  await agent.get(`/api/auth/callback?code=${login}&state=${state}`).expect(302);
  return agent;
}

describe('GET /api/gitea/users', () => {
  it('没登录 → 401，而且根本没去问 Gitea', async () => {
    const { app, gitea } = makeApp();
    const res = await request(app).get('/api/gitea/users?q=wang').expect(401);
    expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(gitea.memberCalls()).toHaveLength(0);
  });

  it('只查当前组织的成员：账号名 / 显示名都能搜，邮箱不出去', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');

    const byLogin = await agent.get('/api/gitea/users?q=wang').expect(200);
    expect(byLogin.body.data.users).toEqual([
      { login: 'wangjj', name: '王五', avatarUrl: `${GITEA_WEB}/avatars/wangjj.png` },
    ]);
    expect(JSON.stringify(byLogin.body)).not.toContain('@corp.example');

    const byName = await agent.get('/api/gitea/users?q=%E7%8E%8B').expect(200); // 王
    expect(byName.body.data.users.map((u: { login: string }) => u.login)).toEqual(['wangjj']);

    const [call] = gitea.memberCalls();
    expect(call.url).toBe(`${GITEA_API}/orgs/acme/members?limit=50&page=1`);
    expect(call.auth).toBe(`token ${ADMIN_TOKEN}`);
  });

  it('组织外的人搜不到（名单就是组织成员，不碰全站用户搜索）', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    const res = await agent.get('/api/gitea/users?q=outsider').expect(200);
    expect(res.body.data.users).toEqual([]);
    expect(gitea.calls.some((c) => c.url.includes('/users/search'))).toBe(false);
  });

  it('刚敲完 @（q 为空）→ 先把组织成员列出来', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    for (const url of ['/api/gitea/users', '/api/gitea/users?q=', '/api/gitea/users?q=%20%20']) {
      const res = await agent.get(url).expect(200);
      expect(res.body.data.users.map((u: { login: string }) => u.login)).toEqual([
        'wangjj',
        'lisi',
        'zhangsan',
      ]);
    }
    // 三次查询共用一份成员缓存
    expect(gitea.memberCalls()).toHaveLength(1);
  });

  it('成员名单有短缓存：连着搜两次只打一次 Gitea', async () => {
    const { app, gitea } = makeApp();
    const agent = await loginAs(app, 'dev1');
    await agent.get('/api/gitea/users?q=w').expect(200);
    await agent.get('/api/gitea/users?q=li').expect(200);
    expect(gitea.memberCalls()).toHaveLength(1);
  });

  it('成员接口包成 `{ ok, data }` 也认', async () => {
    const { app } = makeApp({ envelope: true });
    const agent = await loginAs(app, 'dev1');
    const res = await agent.get('/api/gitea/users?q=li').expect(200);
    expect(res.body.data.users.map((u: { login: string }) => u.login)).toEqual(['lisi']);
  });

  it('Gitea 挂了 → 502；服务端 token 失效 → 401', async () => {
    const boom = makeApp({ membersStatus: 500 });
    const a1 = await loginAs(boom.app, 'dev1');
    const r1 = await a1.get('/api/gitea/users?q=wang').expect(502);
    expect(r1.body.error.code).toBe('GITEA_UPSTREAM');

    const expired = makeApp({ membersStatus: 401 });
    const a2 = await loginAs(expired.app, 'dev1');
    const r2 = await a2.get('/api/gitea/users?q=wang').expect(401);
    expect(r2.body.error.code).toBe('AUTH_EXPIRED');
  });
});
