/**
 * 登录层：会话中间件 + `/api/auth/*` 路由。
 *
 * **只做认证，不做授权**：session 中间件只把「谁登录了」挂到 `req.auth` 上，
 * 不拦任何请求。要不要按身份拦操作，是下一阶段的事。
 */
import { randomBytes } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { config } from '../config.ts';
import { SESSION_COOKIE, parseCookies, setSignedCookie, verifyToken } from './cookies.ts';
import { createIdentityResolver } from './identity.ts';
import { OAuthError, refreshAccessToken } from './oauth.ts';
import { createAuthRouter } from './routes.ts';
import { openSessionStore, type SessionRecord } from './sessions.ts';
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
    console.warn('[auth] 没配 SESSION_SECRET：已随机生成一个，重启后所有人需要重新登录');
  }

  const now = () => deps.now?.() ?? Date.now();
  const fetchImpl = deps.fetch ?? fetch;
  const sessions = deps.sessions ?? openSessionStore(config.sessionDbPath);
  const identity = createIdentityResolver(deps);

  /**
   * 提前多久续期。
   *
   * Gitea 的 access token 默认 1 小时（`ACCESS_TOKEN_EXPIRATION_TIME`）。留 60 秒
   * 余量，避免「刚好在路上过期」—— 一次 401 用户就会看到「登录失效」，体验上
   * 跟真的要重登没区别。
   */
  const TOKEN_REFRESH_MARGIN_MS = 60_000;

  /** 同一个会话的续期请求合并：并发接口不该各自去换一次 token（refresh token 可能一次性） */
  const refreshing = new Map<string, Promise<SessionRecord | null>>();

  /**
   * 用 refresh token 换一对新令牌，写回会话。
   *
   * 上游明确拒绝（4xx）时**删掉会话**：留着只会让页面「看着登录着、其实什么都
   * 做不了」，删了下次 /me 就是没登录，用户能看见重新登录的入口。网络 / 5xx
   * 这类临时故障不动会话，下次请求还会再试。
   */
  const refreshSession = (record: SessionRecord): Promise<SessionRecord | null> => {
    const running = refreshing.get(record.id);
    if (running) return running;

    const task = (async () => {
      try {
        const tokens = await refreshAccessToken(record.refreshToken, fetchImpl, now());
        return sessions.updateTokens(
          record.id,
          {
            accessToken: tokens.accessToken,
            // Gitea 开了 INVALIDATE_REFRESH_TOKENS 时每次续期都会换一个新的
            refreshToken: tokens.refreshToken || record.refreshToken,
            tokenExpiresAt: tokens.expiresAt,
          },
          now()
        );
      } catch (err) {
        if (err instanceof OAuthError && err.permanent) {
          sessions.delete(record.id);
        } else {
          console.warn(`[auth] 续期 Gitea token 失败：${(err as Error).message}`);
        }
        return null;
      } finally {
        refreshing.delete(record.id);
      }
    })();
    refreshing.set(record.id, task);
    return task;
  };

  /**
   * 当前会话的 Gitea access token（没登录 / 会话没了 = null）。
   *
   * **快过期就先续**：Gitea 的 access token 只活 1 小时，而会话是 7 天。不续的话
   * 登录一小时后预览评论 / 写评论都会 401，用户只能退出重登（这就是「过一会儿
   * 最新评论就不加载」的原因）。`forceRefresh` 给「上游已经回了 401」的调用方
   * 用：可能是时钟偏差或 token 被提前吊销，强制换一次再说。
   */
  const accessToken = async (
    req: Request,
    opts: { forceRefresh?: boolean } = {}
  ): Promise<string | null> => {
    if (!req.auth) return null;
    const record = sessions.get(req.auth.sid, now());
    if (!record) return null;

    const expiringSoon =
      record.tokenExpiresAt > 0 && record.tokenExpiresAt - now() <= TOKEN_REFRESH_MARGIN_MS;
    if (!opts.forceRefresh && !expiringSoon) return record.token;

    if (!record.refreshToken) {
      // 升级前建的老会话没有 refresh token：续不了。已经过期就别再拿去撞 401，
      // 让读接口回退到服务端 token、写接口明确说「重新登录」。
      const expired = record.tokenExpiresAt > 0 && record.tokenExpiresAt <= now();
      return opts.forceRefresh || expired ? null : record.token;
    }

    const renewed = await refreshSession(record);
    return renewed?.token ?? null;
  };

  /**
   * 滑动续期：剩余有效期不足 TTL 的一半，就把会话和 cookie 一起顺延一个 TTL。
   *
   * 为什么是「过半才续」而不是每个请求都写：接口请求很密（一棵树加载就好几个），
   * 每个都 UPDATE SQLite + Set-Cookie 是白花钱；过半才写，一次登录最多写两次。
   *
   * 绝对上限：续到的新过期时间不能超过「首次登录 + SESSION_ABSOLUTE_TTL」，
   * 到了上限就不续，让它自然过期、重新登录 —— 滑动窗口不等于永久会话。
   */
  const renew = (res: Response, sid: string): void => {
    const ttlMs = config.sessionTtlSeconds * 1000;
    const record = sessions.get(sid, now());
    if (!record) return;
    if (record.expiresAt - now() >= ttlMs / 2) return;

    let nextExpiresAt = now() + ttlMs;
    const absoluteMs = config.sessionAbsoluteTtlSeconds * 1000;
    if (absoluteMs > 0) {
      nextExpiresAt = Math.min(nextExpiresAt, record.createdAt + absoluteMs);
    }
    if (nextExpiresAt <= now()) return; // 绝对寿命已到：不续，等它过期

    const touched = sessions.touch(sid, nextExpiresAt, now());
    if (!touched) return;
    const maxAgeSeconds = Math.ceil((touched.expiresAt - now()) / 1000);
    setSignedCookie(
      res,
      SESSION_COOKIE,
      { v: 2, sid: touched.id, exp: Math.floor(touched.expiresAt / 1000) },
      secret,
      { path: config.base, secure: config.cookieSecure },
      maxAgeSeconds
    );
  };

  /**
   * 解析会话 cookie，按 id 去服务端把「是谁」取出来。挂在 `/api` 下、所有路由之前。
   *
   * 验不过（没 cookie / 签名不对 / 过期 / 服务端没有这条会话）就是没登录，
   * 照常 `next()` —— 这一层不做任何拦截。
   */
  const session: RequestHandler = (req, res, next) => {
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
        // 登录 / 回调 / 退出这些 /api/auth/* 路由自己管 cookie，不参与滑动续期
        // （尤其退出：先续回来再清掉纯属浪费，还可能和清 cookie 的响应头打架）。
        if (!req.url.startsWith('/auth/')) renew(res, record.id);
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
