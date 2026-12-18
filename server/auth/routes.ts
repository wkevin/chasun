/**
 * 登录相关的路由：`/api/auth/*`。
 *
 *   GET  /api/auth/login     → 302 去 Gitea 登录页（state + PKCE 存在一次性签名 cookie 里）
 *   GET  /api/auth/callback  → Gitea 跳回来：验 state、换 token、问「你是谁」，建会话
 *   POST /api/auth/logout    → 删掉服务端会话 + 清 cookie
 *   GET  /api/auth/me        → 当前登录的人 + 他在 Gitea 里的身份
 *
 * 这一层**只做认证**：它不拦任何别的接口。授权（哪些操作要什么身份）是下一阶段的事。
 */
import express from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';
import type { AuthInfo, GiteaIdentity } from '../../shared/auth.ts';
import {
  OAUTH_COOKIE,
  SESSION_COOKIE,
  clearCookie,
  parseCookies,
  setSignedCookie,
  verifyToken,
} from './cookies.ts';
import { redirectUriFor } from './origin.ts';
import { OAuthError, buildAuthorizeUrl, exchangeCode, fetchUser, pkceChallenge } from './oauth.ts';
import type { SessionStore } from './sessions.ts';
import type { AuthDeps, OAuthState, SessionCookie } from './types.ts';

export interface AuthRouterDeps {
  /** 会话 / state cookie 的 HMAC 密钥 */
  secret: string;
  sessions: SessionStore;
  resolveIdentity: (login: string, name: string) => Promise<GiteaIdentity>;
  deps: AuthDeps;
}

/** 登录完跳回哪：只认本应用挂载路径下的站内地址。 */
export function safeReturnTo(raw: unknown, base: string = config.base): string {
  if (typeof raw !== 'string' || raw === '') return base;
  // `//evil.com` 也是以 `/` 开头，但那是另一个站
  if (!raw.startsWith('/') || raw.startsWith('//')) return base;
  if (!raw.startsWith(base)) return base;
  // 别跳回登录接口自己 —— 那就绕圈了
  if (raw.startsWith(`${base}api/auth/`)) return base;
  return raw;
}

/** 常量时间比较两个字符串（state 校验用）。 */
function sameString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createAuthRouter({
  secret,
  sessions,
  resolveIdentity,
  deps,
}: AuthRouterDeps): express.Router {
  const router = express.Router();
  const fetchImpl = deps.fetch ?? fetch;
  const now = () => deps.now?.() ?? Date.now();
  const scope = { path: config.base, secure: config.cookieSecure };

  const ok = <T,>(data: T) => ({ ok: true as const, data });

  /** 登录失败：跳回首页，错误码放查询串里（前端弹 toast）。URL 里不放任何凭据。 */
  const redirectError = (res: express.Response, code: string) => {
    res.redirect(302, `${config.base}?auth_error=${encodeURIComponent(code)}`);
  };

  // 这些响应都跟「此刻登录的是谁」有关，一律不进缓存
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  /** 第一跳：去 Gitea 登录页。 */
  router.get('/login', (req, res) => {
    if (!config.oauthClientId) {
      // 凭据没配好：跳回去让页面弹 toast 说清楚，别甩一页 JSON 给用户
      redirectError(res, 'auth_misconfigured');
      return;
    }
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const redirectUri = redirectUriFor(req);
    const payload: OAuthState = {
      v: 1,
      state,
      verifier,
      returnTo: safeReturnTo(req.query.returnTo),
      redirectUri,
      exp: Math.floor(now() / 1000) + config.oauthStateTtlSeconds,
    };
    setSignedCookie(res, OAUTH_COOKIE, payload, secret, scope, config.oauthStateTtlSeconds);
    res.redirect(302, buildAuthorizeUrl(state, pkceChallenge(verifier), redirectUri));
  });

  /** 第二跳：Gitea 带着 code 跳回来。 */
  router.get('/callback', async (req, res) => {
    // state cookie 是一次性的：不管成没成，先清掉
    const stored = verifyToken<OAuthState>(
      parseCookies(req.headers.cookie)[OAUTH_COOKIE],
      secret,
      Math.floor(now() / 1000)
    );
    clearCookie(res, OAUTH_COOKIE, scope);

    const q = req.query;
    if (typeof q.error === 'string' && q.error !== '') {
      redirectError(res, q.error === 'access_denied' ? 'denied' : 'gitea_error');
      return;
    }
    // cookie 不在 / 过期 / 签名不对：多半是直接敲了这个地址，或者隔了太久
    if (!stored) {
      redirectError(res, 'state_missing');
      return;
    }
    if (typeof q.state !== 'string' || !sameString(q.state, stored.state)) {
      redirectError(res, 'state_mismatch');
      return;
    }
    if (typeof q.code !== 'string' || q.code === '') {
      redirectError(res, 'code_missing');
      return;
    }

    try {
      const tokens = await exchangeCode(
        q.code,
        stored.verifier,
        stored.redirectUri,
        fetchImpl,
        now()
      );
      const user = await fetchUser(tokens.accessToken, fetchImpl);
      // token 存服务端；cookie 里只放会话 id。
      // refresh token / 过期时间一起存：access token 默认 1 小时就过期，
      // 不存这两样就没法续期（见 auth/index.ts 的 accessToken）。
      const record = sessions.create(
        { login: user.login, name: user.name },
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenExpiresAt: tokens.expiresAt,
        },
        config.sessionTtlSeconds,
        now()
      );
      const cookie: SessionCookie = {
        v: 2,
        sid: record.id,
        exp: Math.floor(record.expiresAt / 1000),
      };
      setSignedCookie(res, SESSION_COOKIE, cookie, secret, scope, config.sessionTtlSeconds);
      res.redirect(302, stored.returnTo);
    } catch (err) {
      // 日志里只留原因，不留 code / token
      console.warn(`[auth] 登录失败：${(err as Error).message}`);
      redirectError(res, err instanceof OAuthError ? err.code : 'login_failed');
    }
  });

  /** 退出：删掉服务端那条会话（cookie 就算被人留着也作废了）+ 清 cookie。幂等。 */
  router.post('/logout', (req, res) => {
    if (req.auth) sessions.delete(req.auth.sid);
    clearCookie(res, SESSION_COOKIE, scope);
    res.json(ok({ loggedOut: true }));
  });

  /** 当前登录的人 + 身份。没登录也回 200（前端不用特判状态码）。 */
  router.get('/me', async (req, res) => {
    const user = req.auth;
    const info: AuthInfo = {
      user: user ? { login: user.login, name: user.name } : null,
      identity: user ? await resolveIdentity(user.login, user.name) : null,
    };
    res.json(ok(info));
  });

  return router;
}
