/**
 * 登录层：会话中间件 + `/api/auth/*` 路由。
 *
 * **只做认证，不做授权**：session 中间件只把「谁登录了」挂到 `req.auth` 上，
 * 不拦任何请求。要不要按身份拦操作，是下一阶段的事。
 */
import { randomBytes } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { config } from '../config.ts';
import { SESSION_COOKIE, parseCookies, verifyToken } from './cookies.ts';
import { createIdentityResolver } from './identity.ts';
import { createAuthRouter } from './routes.ts';
import { openSessionStore } from './sessions.ts';
import type { AuthDeps, SessionCookie } from './types.ts';

export type { AuthDeps, OAuthState, SessionCookie, SessionUser } from './types.ts';
export type { SessionRecord, SessionStore } from './sessions.ts';
export { createMemorySessionStore } from './sessions.ts';
export { isSameOrigin, requestOrigin } from './origin.ts';
export { kindOf } from './identity.ts';

export function createAuth(deps: AuthDeps = {}) {
  // 密钥没配就随机生成一个：功能都正常，只是进程一重启所有人的 cookie 都失效。
  // 放在启动时打一条告警，而不是直接拒绝启动 —— 漏配不该让整个服务起不来。
  const secret = config.sessionSecret || randomBytes(32).toString('hex');
  if (!config.sessionSecret) {
    console.warn('[auth] 没配 OKR_SESSION_SECRET：已随机生成一个，重启后所有人需要重新登录');
  }

  const now = () => deps.now?.() ?? Date.now();
  const sessions = deps.sessions ?? openSessionStore(config.sessionDbPath);
  const identity = createIdentityResolver(deps);

  /** 当前会话的 Gitea access token（没登录 / 会话没了 = null）。 */
  const accessToken = (req: Request): string | null => {
    if (!req.auth) return null;
    return sessions.get(req.auth.sid, now())?.token ?? null;
  };

  /**
   * 解析会话 cookie，按 id 去服务端把「是谁」取出来。挂在 `/api` 下、所有路由之前。
   *
   * 验不过（没 cookie / 签名不对 / 过期 / 服务端没有这条会话）就是没登录，
   * 照常 `next()` —— 这一层不做任何拦截。
   */
  const session: RequestHandler = (req, _res, next) => {
    const cookie = verifyToken<SessionCookie>(
      parseCookies(req.headers.cookie)[SESSION_COOKIE],
      secret,
      Math.floor(now() / 1000)
    );
    if (cookie && typeof cookie.sid === 'string' && cookie.sid !== '') {
      const record = sessions.get(cookie.sid, now());
      if (record) {
        req.auth = {
          sid: record.id,
          login: record.login,
          name: record.name,
          exp: Math.floor(record.expiresAt / 1000),
        };
      }
    }
    next();
  };

  const router = createAuthRouter({
    secret,
    sessions,
    resolveIdentity: (login, name) => identity.resolve({ login, name }),
    deps,
  });

  return {
    session,
    router,
    accessToken,
    /** 查某个人在 Gitea 里的身份（带缓存；查不到也返回一个基本身份，不会抛） */
    resolveIdentity: (user: { login: string; name: string }) => identity.resolve(user),
  };
}
