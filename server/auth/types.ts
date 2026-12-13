/**
 * 登录相关的类型。
 */
import type { AuthUser } from '../../shared/auth.ts';
import type { SessionStore } from './sessions.ts';

/** 会话 cookie 里放的东西：**只有会话 id + 过期时间**。是谁、token 是什么都在服务端。 */
export interface SessionCookie {
  v: 2;
  /** 服务端会话的 id（随机） */
  sid: string;
  /** 过期时间（秒，Unix 时间） */
  exp: number;
}

/** 挂在 `req.auth` 上的「当前登录的人」。token 不在这里 —— 要用时现取。 */
export interface SessionUser extends AuthUser {
  /** 服务端会话 id（退出登录时按它删） */
  sid: string;
  /** 过期时间（秒，Unix 时间） */
  exp: number;
}

/**
 * 一次性 OAuth cookie 里放的东西：state + PKCE verifier + 校验过的回跳地址。
 * 整个 cookie 是签了名的，客户端改不了。
 */
export interface OAuthState {
  v: 1;
  state: string;
  /** PKCE code_verifier */
  verifier: string;
  /** 登录完跳回哪（已校验：必须是本应用挂载路径下的站内地址） */
  returnTo: string;
  /** 当初发给 Gitea 的 redirect_uri，换 token 时要原样带回去 */
  redirectUri: string;
  exp: number;
}

declare global {
  namespace Express {
    interface Request {
      /** 已登录的人；没登录 = undefined。只在 session 中间件里赋值。 */
      auth?: SessionUser;
    }
  }
}

/**
 * 测试注入用：把「往外发请求」「现在几点」「会话存哪」换成假的。
 * 不传就是真实的 `fetch` / `Date.now()` / SQLite 会话库。
 */
export interface AuthDeps {
  fetch?: typeof fetch;
  now?: () => number;
  sessions?: SessionStore;
}
