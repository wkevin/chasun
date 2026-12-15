/**
 * cookie 的解析、签名与写入。
 *
 * 不引 `cookie-parser`：这里只需要「读一个 cookie、验一个签名、写一个 cookie」，
 * 三样各十几行，够用。
 *
 * 会话 cookie 是**签了名的**（HMAC-SHA256），payload 里只有「会话 id + 何时过期」：
 * 是谁、Gitea token 是什么都在服务端的会话库里（见 sessions.ts）。签名让浏览器
 * 改不了 id / exp，但会话本身仍以服务端那条记录为准 —— 退出登录删掉记录就立刻作废。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';

/** 已登录的会话 */
export const SESSION_COOKIE = 'chasun_session';
/** OAuth 跳转期间的一次性 cookie（state + PKCE verifier） */
export const OAUTH_COOKIE = 'chasun_oauth_state';

export interface CookieScope {
  /** cookie 的 Path：跟着应用挂载路径走（`/` 或 `/chasun/`） */
  path: string;
  /** 是否加 `Secure`（只有 HTTPS 才该开） */
  secure: boolean;
}

/**
 * 解析 `Cookie` 请求头。
 *
 * 拿不到 / 格式不对都不算错：返回空表，调用方按「没登录」处理。
 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      // 不是合法的百分号编码：原样留着，验签自然会失败
      out[key] = raw;
    }
  }
  return out;
}

const b64url = (input: Buffer | string): string => Buffer.from(input).toString('base64url');

/** `base64url(payload).base64url(HMAC)`。 */
export function signToken(payload: object, secret: string): string {
  const body = b64url(JSON.stringify(payload));
  const mac = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/**
 * 验签并解出 payload；签名不对 / 过期 / 格式不对一律返回 null（= 没登录）。
 *
 * 比较签名用 `timingSafeEqual`，别用 `===` —— 逐字节比较会把「对了几个字节」
 * 通过耗时漏出去。
 */
export function verifyToken<T extends { exp: number }>(
  token: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): T | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(body).digest();
  let got: Buffer;
  try {
    got = Buffer.from(mac, 'base64url');
  } catch {
    return null;
  }
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as T;
    if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) return null;
    if (parsed.exp <= nowSeconds) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 写一个签名的 HttpOnly cookie。
 *
 * `SameSite=Lax`：从 Gitea 跳回来的那一跳是顶层 GET 导航，Lax 会带上 cookie
 * （state 校验靠它）；跨站的表单 POST / fetch 则带不上，顺手挡掉一类 CSRF。
 */
export function setSignedCookie(
  res: Response,
  name: string,
  payload: object,
  secret: string,
  scope: CookieScope,
  maxAgeSeconds: number
): void {
  res.cookie(name, signToken(payload, secret), {
    httpOnly: true,
    sameSite: 'lax',
    secure: scope.secure,
    path: scope.path,
    maxAge: maxAgeSeconds * 1000,
  });
}

/** 清掉一个 cookie（属性必须和写的时候一样，否则浏览器不认）。 */
export function clearCookie(res: Response, name: string, scope: CookieScope): void {
  res.clearCookie(name, {
    httpOnly: true,
    sameSite: 'lax',
    secure: scope.secure,
    path: scope.path,
  });
}
