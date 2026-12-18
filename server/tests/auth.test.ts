/**
 * 登录（Gitea OAuth2）+ 身份识别。
 *
 * Gitea 那头用注入的 `fetch` 顶替：这里测的是**我们的**流程（state / PKCE /
 * 会话 / 身份推导），不该依赖别人的服务器。会话存在注入的内存版里。
 *
 * 这一层**只做认证**：所以这里没有任何「写操作被 401/403 拦」的用例 ——
 * 授权是下一阶段的事。反而有一条专门钉住「匿名照样能写」：认证 ≠ 授权。
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import type { GiteaIdentity } from '../../shared/auth.ts';
import type { OAuthState, SessionCookie } from '../auth/types.ts';
import type { SessionStore } from '../auth/sessions.ts';

const SECRET = 'test-session-secret';
const GITEA_WEB = 'http://gitea.test/gitea';
const GITEA_API = `${GITEA_WEB}/api/v1`;
const REDIRECT_URI = 'http://localhost/api/auth/callback';

const tmpRoot = mkdtempSync(join(tmpdir(), 'okr-auth-test-'));
process.env.MD_PATH = join(tmpRoot, 'OKR.md');
process.env.BACKUP_DIR = join(tmpRoot, 'backups');
process.env.US_CSV = join(tmpRoot, 'UserStory.csv'); // 不存在：测「没被登录拦」时拿它当替身
process.env.SESSION_DB = join(tmpRoot, 'sessions.db'); // 不该真开；真开也只开在临时目录
writeFileSync(process.env.MD_PATH, '# O1 目标\n\n1. 一条 KR —— @某人 #1\n');

// config 在模块求值时就固化了 —— 必须在 import 之前设好
process.env.SESSION_SECRET = SECRET;
process.env.GITEA_WEB = GITEA_WEB;
process.env.GITEA_SERVER = GITEA_API;
process.env.GITEA_REPO = 'acme/okr';
process.env.GITEA_TOKEN = 'admin-token';
process.env.GITEA_OAUTH_CLIENT_ID = 'cid';
process.env.GITEA_OAUTH_CLIENT_SECRET = 'csecret';
process.env.PUBLIC_URL = 'http://localhost/';
// 会话相关默认值钉小一点，滑动续期的用例才不用拨几万秒的时钟：
// 滑动窗口 1 小时、绝对寿命 2 小时。
process.env.SESSION_TTL = '3600';
process.env.SESSION_ABSOLUTE_TTL = '7200';

const { createApp } = await import('../app.ts');
const { signToken, verifyToken } = await import('../auth/cookies.ts');
const { kindOf } = await import('../auth/identity.ts');
const { safeReturnTo } = await import('../auth/routes.ts');
const { createMemorySessionStore } = await import('../auth/sessions.ts');

afterAll(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.SESSION_DB;
  delete process.env.SESSION_TTL;
  delete process.env.SESSION_ABSOLUTE_TTL;
  if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

/* ----------------- 假 Gitea ----------------- */

interface FakeUser {
  login: string;
  full_name: string;
  email: string;
  avatar_url: string;
  is_admin: boolean;
}

/** 假 Gitea 上有什么：三个用户、三个团队。`members` 可以在用例里改（测缓存用）。 */
function fakeGitea() {
  const users: Record<string, FakeUser> = {
    'alice': {
      login: 'alice',
      full_name: '李四',
      email: 'wang@corp',
      avatar_url: `${GITEA_WEB}/avatars/1`,
      is_admin: true,
    },
    dev1: {
      login: 'dev1',
      full_name: '张三',
      email: 'liu@corp',
      avatar_url: `${GITEA_WEB}/avatars/2`,
      is_admin: false,
    },
    outsider: {
      login: 'outsider',
      full_name: '路人',
      email: 'lu@corp',
      avatar_url: '',
      is_admin: false,
    },
  };
  const teams = [
    { id: 14, name: 'Owners' },
    { id: 15, name: 'Dev' },
    { id: 16, name: 'User' },
  ];
  const members: Record<number, string[]> = { 14: ['alice'], 15: ['dev1'], 16: ['outsider'] };
  /** 换 token 时失败（模拟 code 过期 / client_secret 不对） */
  let tokenFails = false;
  /** 身份查询时 Gitea 挂掉 */
  let identityFails = false;
  const calls: string[] = [];
  /** 换 token 时实际发出去的表单（用来断言 code_verifier / redirect_uri / client_secret） */
  const tokenBodies: string[] = [];

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (url === `${GITEA_WEB}/login/oauth/access_token`) {
      if (tokenFails) return json({ error: 'invalid_grant' }, 400);
      const body = new URLSearchParams(String(init?.body ?? ''));
      tokenBodies.push(String(init?.body ?? ''));
      // access token 里藏着 login，后面 userinfo 靠它知道「是谁」
      const who = body.get('code') ?? '';
      return json({
        access_token: `at-${who}`,
        refresh_token: `rt-${who}`,
        token_type: 'bearer',
        expires_in: 3600,
      });
    }
    if (url === `${GITEA_WEB}/login/oauth/userinfo`) {
      const token = String(init?.headers && (init.headers as Record<string, string>).authorization);
      const login = token.replace(/^Bearer at-/, '');
      const u = users[login];
      if (!u) return json({ error: 'invalid_token' }, 401);
      return json({
        sub: String(Object.keys(users).indexOf(login) + 1),
        name: u.full_name,
        preferred_username: u.login,
        email: u.email,
        picture: u.avatar_url,
        groups: [],
      });
    }
    if (identityFails) return json({ message: 'boom' }, 500);

    const userMatch = url.match(new RegExp(`^${GITEA_API}/users/([^/]+)$`));
    if (userMatch) {
      const u = users[decodeURIComponent(userMatch[1])];
      return u ? json(u) : json({ message: 'user does not exist' }, 404);
    }
    if (url === `${GITEA_API}/orgs/acme/teams`) return json(teams);
    const memberMatch = url.match(new RegExp(`^${GITEA_API}/teams/(\\d+)/members/([^/]+)$`));
    if (memberMatch) {
      const list = members[Number(memberMatch[1])] ?? [];
      // 跟 Gitea 1.25 实测一致：是成员回 200（带用户资料），不是回 404
      return list.includes(decodeURIComponent(memberMatch[2]))
        ? json({ login: decodeURIComponent(memberMatch[2]) })
        : json({ message: 'not a member' }, 404);
    }
    throw new Error(`假 Gitea 没料到会收到这个请求：${url}`);
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    tokenBodies,
    members,
    failTokenExchange: () => (tokenFails = true),
    failIdentity: () => (identityFails = true),
  };
}

/** 一个 app + 它的假 Gitea + 内存会话 + 一个可以拨的时钟。 */
function makeApp() {
  const gitea = fakeGitea();
  const sessions = createMemorySessionStore();
  let clock = Date.now();
  const app = createApp({ auth: { fetch: gitea.fetchImpl, now: () => clock, sessions } });
  return { app, gitea, sessions, now: () => clock, advance: (ms: number) => (clock += ms) };
}

/* ----------------- 小工具 ----------------- */

const setCookies = (res: request.Response): string[] => {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};
const cookieValue = (res: request.Response, name: string): string | undefined => {
  const line = setCookies(res).find((c) => c.startsWith(`${name}=`));
  return line?.split(';')[0].slice(name.length + 1);
};

/** 在服务端建一条会话，再签一个**只带会话 id** 的 cookie。 */
const sessionCookie = (
  ctx: { sessions: SessionStore; now: () => number },
  login: string,
  ttlSeconds = 3600
): string => {
  const rec = ctx.sessions.create(
    { login, name: `名字-${login}` },
    `token-of-${login}`,
    ttlSeconds,
    ctx.now()
  );
  return `chasun_session=${signToken(
    { v: 2, sid: rec.id, exp: Math.floor(rec.expiresAt / 1000) },
    SECRET
  )}`;
};

/** 走完「跳去 Gitea → 跳回来」两步，返回 callback 的响应。 */
async function loginRoundTrip(app: Express, code = 'alice', query = '') {
  const agent = request.agent(app);
  const first = await agent.get(`/api/auth/login${query}`).expect(302);
  const state = new URL(first.headers.location).searchParams.get('state')!;
  const stored = verifyToken<OAuthState>(cookieValue(first, 'chasun_oauth_state'), SECRET);
  return {
    first,
    stored,
    callback: await agent.get(`/api/auth/callback?code=${code}&state=${state}`).expect(302),
  };
}

/* ----------------- 用例 ----------------- */

describe('没登录时', () => {
  it('照常能读，也照常能写 —— 认证不等于授权', async () => {
    const { app } = makeApp();
    await request(app).get('/api/tree').expect(200);
    await request(app).get('/UserStory.csv').expect(404); // 没这个文件，但没被登录拦
    // 写接口：body 不合法是 400，不是 401 —— 说明这一阶段没有闸门
    const res = await request(app).post('/api/restore').send({ backupFile: 'nope' }).expect(400);
    expect(res.body.error.code).toBe('INVALID_BODY');
  });

  it('capabilities / me 说「没登录」', async () => {
    const { app } = makeApp();
    const caps = await request(app).get('/api/capabilities').expect(200);
    expect(caps.body.data.auth).toEqual({ user: null, identity: null });
    // 老字段原样保留
    expect(caps.body.data.readOnly).toBe(false);

    const me = await request(app).get('/api/auth/me').expect(200);
    expect(me.body.data).toEqual({ user: null, identity: null });
  });
});

describe('第一跳：/api/auth/login', () => {
  it('跳去 Gitea，带齐 state + PKCE', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/auth/login?returnTo=/okr%3Fo%3D1-1').expect(302);

    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe(`${GITEA_WEB}/login/oauth/authorize`);
    const q = location.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe('cid');
    expect(q.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(q.get('scope')).toBe('openid profile email groups');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('state')).toBeTruthy();

    // state cookie：HttpOnly + SameSite=Lax，签名过，里面是 verifier 和回跳地址
    const line = setCookies(res).find((c) => c.startsWith('chasun_oauth_state='))!;
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Path=\//);
    const stored = verifyToken<OAuthState>(cookieValue(res, 'chasun_oauth_state'), SECRET)!;
    expect(stored.state).toBe(q.get('state'));
    expect(stored.returnTo).toBe('/okr?o=1-1');
    expect(stored.redirectUri).toBe(REDIRECT_URI);
    // challenge = base64url(sha256(verifier))
    expect(createHash('sha256').update(stored.verifier).digest('base64url')).toBe(
      q.get('code_challenge')
    );
  });

  it('回跳地址只认站内路径（防开放重定向）', async () => {
    const { app } = makeApp();
    for (const evil of ['//evil.com/x', 'http://evil.com', '/api/auth/login', '']) {
      const res = await request(app)
        .get(`/api/auth/login?returnTo=${encodeURIComponent(evil)}`)
        .expect(302);
      const stored = verifyToken<OAuthState>(cookieValue(res, 'chasun_oauth_state'), SECRET)!;
      expect(stored.returnTo).toBe('/');
    }
    expect(safeReturnTo('//evil.com', '/chasun/')).toBe('/chasun/');
    expect(safeReturnTo('/okr', '/chasun/')).toBe('/chasun/');
    expect(safeReturnTo('/chasun/okr', '/chasun/')).toBe('/chasun/okr');
    expect(safeReturnTo('/chasun/api/auth/callback', '/chasun/')).toBe('/chasun/');
  });
});

describe('第二跳：/api/auth/callback', () => {
  it('换 token → 问出是谁 → 建服务端会话 → cookie 只带会话 id → 跳回原处', async () => {
    const ctx = makeApp();
    const { callback, stored } = await loginRoundTrip(ctx.app, 'alice', '?returnTo=/okr');
    expect(callback.headers.location).toBe('/okr');

    const raw = cookieValue(callback, 'chasun_session')!;
    const session = verifyToken<SessionCookie>(raw, SECRET)!;
    // cookie 里**只有**会话 id：没有「是谁」，更没有 access token
    expect(Object.keys(session).sort()).toEqual(['exp', 'sid', 'v']);
    expect(raw).not.toContain('at-alice');
    // token 在服务端；refresh token / 过期时间也一起存（access token 1 小时就过期）
    expect(ctx.sessions.get(session.sid, ctx.now())).toMatchObject({
      login: 'alice',
      name: '李四',
      token: 'at-alice',
      refreshToken: 'rt-alice',
      tokenExpiresAt: ctx.now() + 3600_000,
    });

    // 换 token 时把 code_verifier 和 redirect_uri 原样带回去了（client_secret 也在）
    expect(ctx.gitea.calls).toContain(`${GITEA_WEB}/login/oauth/access_token`);
    const form = new URLSearchParams(ctx.gitea.tokenBodies[0]);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('alice');
    expect(form.get('code_verifier')).toBe(stored!.verifier);
    expect(form.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(form.get('client_id')).toBe('cid');
    expect(form.get('client_secret')).toBe('csecret');
    // 一次性 cookie 用完就清
    const cleared = setCookies(callback).find((c) => c.startsWith('chasun_oauth_state='))!;
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('登录后 /me 和 capabilities 带上身份（admin）', async () => {
    const { app } = makeApp();
    const { callback } = await loginRoundTrip(app, 'alice');
    const cookie = `chasun_session=${cookieValue(callback, 'chasun_session')}`;

    const me = await request(app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    const identity = me.body.data.identity as GiteaIdentity;
    expect(identity).toMatchObject({
      login: 'alice',
      name: '李四',
      email: 'wang@corp',
      avatarUrl: `${GITEA_WEB}/avatars/1`,
      siteAdmin: true,
      org: 'acme',
      teams: ['Owners'],
      kind: 'admin',
    });
    expect(me.body.data.user).toEqual({ login: 'alice', name: '李四' });

    const caps = await request(app).get('/api/capabilities').set('Cookie', cookie).expect(200);
    expect(caps.body.data.auth.identity.kind).toBe('admin');
  });

  it('Dev 团队的人 → dev；只在 User 团队的人 → guest', async () => {
    const ctx = makeApp();
    const dev = await request(ctx.app)
      .get('/api/auth/me')
      .set('Cookie', sessionCookie(ctx, 'dev1'))
      .expect(200);
    expect(dev.body.data.identity).toMatchObject({
      name: '张三',
      siteAdmin: false,
      teams: ['Dev'],
      kind: 'dev',
    });

    const guest = await request(ctx.app)
      .get('/api/auth/me')
      .set('Cookie', sessionCookie(ctx, 'outsider'))
      .expect(200);
    expect(guest.body.data.identity).toMatchObject({ teams: ['User'], kind: 'guest' });
  });

  it('state 对不上 / 没有 state cookie / 换 token 失败 → 跳回首页带原因，不发会话', async () => {
    const { app, gitea } = makeApp();

    const agent = request.agent(app);
    await agent.get('/api/auth/login').expect(302);
    const mismatch = await agent.get('/api/auth/callback?code=x&state=wrong').expect(302);
    expect(mismatch.headers.location).toBe('/?auth_error=state_mismatch');
    expect(cookieValue(mismatch, 'chasun_session')).toBeUndefined();

    const noCookie = await request(app).get('/api/auth/callback?code=x&state=y').expect(302);
    expect(noCookie.headers.location).toBe('/?auth_error=state_missing');

    gitea.failTokenExchange();
    const badToken = (await loginRoundTrip(app)).callback;
    expect(badToken.headers.location).toBe('/?auth_error=token_exchange_failed');
    expect(cookieValue(badToken, 'chasun_session')).toBeUndefined();

    // 用户在 Gitea 上点了取消
    const denied = await request(app).get('/api/auth/callback?error=access_denied').expect(302);
    expect(denied.headers.location).toBe('/?auth_error=denied');
  });
});

describe('会话', () => {
  it('篡改 / 过期 / 签名密钥不对的 cookie 一律当没登录', async () => {
    const ctx = makeApp();
    const valid = sessionCookie(ctx, 'dev1');
    const [body, mac] = valid.slice('chasun_session='.length).split('.');

    await request(ctx.app).get('/api/auth/me').set('Cookie', valid).expect(200);
    const tampered = await request(ctx.app)
      .get('/api/auth/me')
      .set('Cookie', `chasun_session=${body}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`)
      .expect(200);
    expect(tampered.body.data.user).toBeNull();

    const expired = await request(ctx.app)
      .get('/api/auth/me')
      .set(
        'Cookie',
        `chasun_session=${signToken({ v: 2, sid: 'whatever', exp: Math.floor(Date.now() / 1000) - 1 }, SECRET)}`
      )
      .expect(200);
    expect(expired.body.data.user).toBeNull();

    const otherSecret = await request(ctx.app)
      .get('/api/auth/me')
      .set('Cookie', `chasun_session=${signToken({ v: 2, sid: 'x', exp: 2 ** 40 }, 'nope')}`)
      .expect(200);
    expect(otherSecret.body.data.user).toBeNull();
  });

  it('cookie 签名对，但服务端没有这条会话（被删 / 过期）→ 没登录', async () => {
    const ctx = makeApp();
    // 服务端从没有过这条会话
    const ghost = `chasun_session=${signToken({ v: 2, sid: 'never-existed', exp: 2 ** 40 }, SECRET)}`;
    const none = await request(ctx.app).get('/api/auth/me').set('Cookie', ghost).expect(200);
    expect(none.body.data.user).toBeNull();

    // 服务端那条过期了（cookie 本身写的是一小时后才过期，所以只能靠服务端判）
    const rec = ctx.sessions.create({ login: 'dev1', name: 'x' }, 'tok', 60, ctx.now());
    const longLived = `chasun_session=${signToken(
      { v: 2, sid: rec.id, exp: Math.floor(ctx.now() / 1000) + 3600 },
      SECRET
    )}`;
    ctx.advance(61_000);
    const stale = await request(ctx.app).get('/api/auth/me').set('Cookie', longLived).expect(200);
    expect(stale.body.data.user).toBeNull();
  });

  it('退出：删掉服务端会话 + 清 cookie；留着旧 cookie 也不再算登录', async () => {
    const ctx = makeApp();
    const cookie = sessionCookie(ctx, 'dev1');
    const res = await request(ctx.app).post('/api/auth/logout').set('Cookie', cookie).expect(200);
    expect(res.body.data.loggedOut).toBe(true);
    expect(setCookies(res).find((c) => c.startsWith('chasun_session='))).toMatch(
      /Expires=Thu, 01 Jan 1970/
    );

    // cookie 被人留着也没用：服务端那条已经没了
    const after = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(after.body.data.user).toBeNull();

    // 没登录也能退
    await request(ctx.app).post('/api/auth/logout').expect(200);
  });

  it('滑动续期：剩余过半不写；不足一半时库记录和 cookie 一起顺延一个 TTL', async () => {
    const ctx = makeApp();
    const raw = sessionCookie(ctx, 'dev1'); // TTL 3600，跟 config.sessionTtlSeconds 一致
    const sid = verifyToken<SessionCookie>(
      raw.slice('chasun_session='.length),
      SECRET
    )!.sid;
    const initialExpiresAt = ctx.sessions.get(sid, ctx.now())!.expiresAt;

    // 过了 1000s：还剩 2600s（> 一半 1800s），不续 —— 不发 Set-Cookie，库里不动
    ctx.advance(1000_000);
    const quiet = await request(ctx.app)
      .get('/api/capabilities')
      .set('Cookie', raw)
      .expect(200);
    expect(cookieValue(quiet, 'chasun_session')).toBeUndefined();
    expect(ctx.sessions.get(sid, ctx.now())!.expiresAt).toBe(initialExpiresAt);

    // 再过 1000s（累计 2000s）：只剩 1600s（< 一半），续一个 TTL
    ctx.advance(1000_000);
    const renewed = await request(ctx.app)
      .get('/api/capabilities')
      .set('Cookie', raw)
      .expect(200);
    const nextCookie = verifyToken<SessionCookie>(
      cookieValue(renewed, 'chasun_session')!,
      SECRET
    )!;
    expect(nextCookie.sid).toBe(sid);
    expect(nextCookie.exp).toBe(Math.floor(ctx.now() / 1000) + 3600);
    expect(ctx.sessions.get(sid, ctx.now())!.expiresAt).toBe(ctx.now() + 3600_000);
  });

  it('/api/auth/* 路由自己不触发续期（cookie 只由登录 / 退出路由写）', async () => {
    const ctx = makeApp();
    const raw = sessionCookie(ctx, 'dev1');
    ctx.advance(2000_000); // 已过一半，普通接口此时会续
    const me = await request(ctx.app).get('/api/auth/me').set('Cookie', raw).expect(200);
    expect(me.body.data.user).not.toBeNull();
    expect(cookieValue(me, 'chasun_session')).toBeUndefined();
  });

  it('绝对寿命：续期不能超过首次登录 + SESSION_ABSOLUTE_TTL，到点必须重登', async () => {
    const ctx = makeApp();
    const raw = sessionCookie(ctx, 'dev1');
    const sid = verifyToken<SessionCookie>(
      raw.slice('chasun_session='.length),
      SECRET
    )!.sid;
    const createdAt = ctx.sessions.get(sid, ctx.now())!.createdAt;

    // t=2000s：第一次续期，给到 t=5600（还没碰绝对上限 7200）。
    // 续期会重写 cookie（cookie 自己也带 exp），后面的请求得拿新的。
    ctx.advance(2000_000);
    const first = await request(ctx.app)
      .get('/api/capabilities')
      .set('Cookie', raw)
      .expect(200);
    let cookie = `chasun_session=${cookieValue(first, 'chasun_session')}`;

    // t=4000s：自然续期会给到 t=7600，但绝对上限是 t=7200 → 被钳到 7200
    ctx.advance(2000_000);
    const capped = await request(ctx.app)
      .get('/api/capabilities')
      .set('Cookie', cookie)
      .expect(200);
    const cappedCookie = verifyToken<SessionCookie>(
      cookieValue(capped, 'chasun_session')!,
      SECRET
    )!;
    expect(cappedCookie.exp).toBe(Math.floor(ctx.now() / 1000) + 3200);
    expect(ctx.sessions.get(sid, ctx.now())!.expiresAt).toBe(createdAt + 7200_000);

    // 过了绝对寿命：cookie 自己的 exp 和服务端记录都失效，按没登录处理
    ctx.advance(3300_000);
    const dead = await request(ctx.app)
      .get('/api/capabilities')
      .set('Cookie', cookie)
      .expect(200);
    expect(dead.body.data.auth.user).toBeNull();
  });
});

describe('身份缓存', () => {
  it('TTL 内不重问 Gitea；过期后重新问', async () => {
    const ctx = makeApp();
    const cookie = sessionCookie(ctx, 'dev1');
    const first = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(first.body.data.identity.kind).toBe('dev');
    const asked = () => ctx.gitea.calls.filter((u) => u.includes('/teams/15/members/dev1')).length;
    expect(asked()).toBe(1);

    // 缓存期内再问：不重发请求
    await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(asked()).toBe(1);

    // 人被挪出 Dev 团队，TTL（60s）过后才反映出来
    ctx.gitea.members[15] = [];
    ctx.advance(61_000);
    const after = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(after.body.data.identity.kind).toBe('guest');
    expect(asked()).toBe(2);
  });

  it('Gitea 抽风时沿用旧身份；实在没有旧值才按访客显示（登录本身不受影响）', async () => {
    const ctx = makeApp();
    const cookie = sessionCookie(ctx, 'dev1');
    await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);

    ctx.gitea.failIdentity();
    ctx.advance(61_000);
    const stale = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(stale.body.data.identity.kind).toBe('dev');
    expect(stale.body.data.user.login).toBe('dev1');

    // 失败超过 10 分钟：没有可用的旧值了
    ctx.advance(11 * 60_000);
    const basic = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie).expect(200);
    expect(basic.body.data.user.login).toBe('dev1');
    expect(basic.body.data.identity).toMatchObject({ kind: 'guest', teams: [] });
  });
});

describe('isMember 的判定', () => {
  /**
   * 假 Gitea，只把「dev1 在不在 Dev 团队（15）里」这一个请求的回答换成指定的
   * 状态码；别的团队照常（dev1 本来就不在）。
   */
  const ctxWithMemberStatus = (status: number) => {
    const ctx = makeApp();
    const base = ctx.gitea.fetchImpl;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/teams/15/members/')) {
        return status === 204
          ? new Response(null, { status })
          : new Response(JSON.stringify({ login: 'dev1' }), { status });
      }
      return base(input, init);
    }) as typeof fetch;
    return { ...ctx, app: createApp({ auth: { fetch: fetchImpl, sessions: ctx.sessions } }) };
  };

  it('200（现在的 Gitea）和 204（老版本）都算「是成员」', async () => {
    for (const status of [200, 204]) {
      const ctx = ctxWithMemberStatus(status);
      const res = await request(ctx.app)
        .get('/api/auth/me')
        .set('Cookie', sessionCookie(ctx, 'dev1'))
        .expect(200);
      expect(res.body.data.identity.teams).toEqual(['Dev']);
    }
  });

  it('404 = 不是成员；500 = 查询失败（退回访客，不是「不是成员」）', async () => {
    for (const status of [404, 500]) {
      const ctx = ctxWithMemberStatus(status);
      const res = await request(ctx.app)
        .get('/api/auth/me')
        .set('Cookie', sessionCookie(ctx, 'dev1'))
        .expect(200);
      expect(res.body.data.identity).toMatchObject({ kind: 'guest', teams: [] });
    }
  });
});

describe('kindOf', () => {
  it('站点管理员 / Owners → admin；Dev → dev；其余 → guest', () => {
    expect(kindOf(true, [])).toBe('admin');
    expect(kindOf(false, ['Owners'])).toBe('admin');
    expect(kindOf(false, ['owners'])).toBe('admin');
    expect(kindOf(false, ['Dev'])).toBe('dev');
    expect(kindOf(false, ['User', 'Dev'])).toBe('dev');
    expect(kindOf(false, ['User'])).toBe('guest');
    expect(kindOf(false, [])).toBe('guest');
  });
});

describe('回调地址', () => {
  it('没配 PUBLIC_URL / AUTH_REDIRECT_URI：按请求的协议 + 主机现拼', async () => {
    process.env.PUBLIC_URL = '';
    process.env.AUTH_REDIRECT_URI = '';
    vi.resetModules();
    const { createApp: createDerived } = await import('../app.ts');
    const app = createDerived();
    process.env.PUBLIC_URL = 'http://localhost/';

    const uriOf = async (headers: Record<string, string>) => {
      const res = await request(app).get('/api/auth/login').set(headers).expect(302);
      return new URL(res.headers.location).searchParams.get('redirect_uri');
    };

    // 从 Vite dev（5173）进来就回 5173；从后端自己（3001）进来就回 3001
    expect(await uriOf({ Host: 'localhost:5173' })).toBe('http://localhost:5173/api/auth/callback');
    expect(await uriOf({ Host: 'localhost:3001' })).toBe('http://localhost:3001/api/auth/callback');
    // nginx 终结 HTTPS 时会带 X-Forwarded-Proto
    expect(await uriOf({ Host: 'okr.example.com', 'X-Forwarded-Proto': 'https' })).toBe(
      'https://okr.example.com/api/auth/callback'
    );
    // 反代改了 Host（Vite 的 changeOrigin、nginx 剥前缀）时，以 X-Forwarded-Host 为准：
    // 用户从 5173 进来，回调就得回 5173，不能回后端自己听的那个端口
    expect(
      await uriOf({ Host: 'localhost:3001', 'X-Forwarded-Host': 'localhost:5173' })
    ).toBe('http://localhost:5173/api/auth/callback');
  });

  it('配了 PUBLIC_URL 就用它，不管请求头是什么', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/auth/login').set('Host', 'evil.test').expect(302);
    expect(new URL(res.headers.location).searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  });
});

describe('凭据没配好', () => {
  it('点登录跳回来提示 auth_misconfigured，其余功能照常', async () => {
    process.env.GITEA_OAUTH_CLIENT_ID = '';
    vi.resetModules();
    const { createApp: createBareApp } = await import('../app.ts');
    const bare = createBareApp();
    process.env.GITEA_OAUTH_CLIENT_ID = 'cid';

    const login = await request(bare).get('/api/auth/login').expect(302);
    expect(login.headers.location).toBe('/?auth_error=auth_misconfigured');

    // 没登录的页面照常能读
    await request(bare).get('/api/tree').expect(200);
    const me = await request(bare).get('/api/auth/me').expect(200);
    expect(me.body.data).toEqual({ user: null, identity: null });
  });
});
