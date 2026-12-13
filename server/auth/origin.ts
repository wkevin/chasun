/**
 * 「这个请求是从哪个地址进来的」—— 回调地址和同源校验共用。
 *
 * 放在 nginx / Vite 代理后面时，Express 自己看到的 `Host` / `req.protocol`
 * 可能是代理改过的（Vite 的 `changeOrigin`、nginx 剥前缀），所以优先认
 * `X-Forwarded-*`。
 */
import { config } from '../config.ts';
import type express from 'express';

/** 反代可能把多个值用逗号串起来（每经过一层追加一个），取第一个。 */
const firstForwarded = (raw: string | undefined): string | undefined =>
  raw?.split(',')[0]?.trim() || undefined;

/** 这次请求在浏览器眼里的源：`协议://主机`（不带端口以外的任何路径）。 */
export function requestOrigin(req: express.Request): string {
  const proto = firstForwarded(req.get('x-forwarded-proto')) ?? req.protocol ?? 'http';
  const host =
    firstForwarded(req.get('x-forwarded-host')) ?? req.get('host') ?? `localhost:${config.port}`;
  return `${proto}://${host}`;
}

/**
 * 这次登录用的回调地址。
 *
 * 配置里写了（`OKR_AUTH_REDIRECT_URI` / `OKR_PUBLIC_URL`）就用配置；没写就按
 * 这个请求自己的协议 + 主机拼 —— 本地开发从 5173（Vite）进来就回 5173，
 * 从 3001 进来就回 3001，不用为它单独配一行。
 *
 * 不怕被伪造：Gitea 只认 OAuth 应用里**登记过**的地址，拼出别的它直接拒绝。
 */
export function redirectUriFor(req: express.Request): string {
  return config.authRedirectUri || `${requestOrigin(req)}${config.base}api/auth/callback`;
}

/**
 * 写操作是不是同源发起的（防 CSRF）。
 *
 * 浏览器发跨站写请求时会带 `Origin`；它跟请求自己的源对不上就不是本站发起的。
 * 没有 `Origin` 头（curl、脚本）就放行 —— 浏览器的跨站请求一定带，而会话
 * cookie 是 `SameSite=Lax`，跨站的 POST 本来就带不上 cookie。
 */
export function isSameOrigin(req: express.Request): boolean {
  const origin = req.get('origin');
  return !origin || origin === requestOrigin(req);
}
