/**
 * Gitea OAuth2（授权码 + PKCE）—— 拼跳转地址、换 token、取用户。
 *
 * chasun **不碰密码**：用户是在 Gitea 自己的登录页上登录的，我们只拿到一个
 * code、换成 access token、再问 Gitea「这个人是谁」。
 *
 * 端点全部来自 Gitea 的 OIDC discovery（`{giteaWeb}/.well-known/openid-configuration`）：
 *   authorize  {giteaWeb}/login/oauth/authorize
 *   token      {giteaWeb}/login/oauth/access_token
 *   userinfo   {giteaWeb}/login/oauth/userinfo
 */
import { createHash } from 'node:crypto';
import { config } from '../config.ts';

/**
 * 登录流程里的失败。`code` 是给用户看的简短原因，不含任何凭据。
 *
 * `permanent` = 上游明确说「这个 refresh token 不能再用了」（`invalid_grant` /
 * `invalid_token`，比如过期 / 被吊销）。网络不通、5xx、429、client 配置错误这类
 * 不是这个会话的问题 —— 调用方据此决定要不要作废会话。
 */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly permanent = false
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/**
 * 一次 OAuth 换回来的令牌。
 *
 * **为什么要有 refreshToken / expiresAt**：Gitea 的 access token 默认 1 小时
 * 就过期（`[oauth2] ACCESS_TOKEN_EXPIRATION_TIME`），而 chasun 的会话是 7 天。
 * 只存 access token 的话，登录一小时后所有以本人身份做的操作（评论预览 / 写评论）
 * 都会被 Gitea 回 401，看起来像「登录坏了」，只能退出重登。有了 refresh token
 * 就能在过期前自动续，不用打扰用户。
 */
export interface OAuthTokenSet {
  accessToken: string;
  /** 续期用。Gitea 没给就是空串（老版本 / 该应用没开 refresh token） */
  refreshToken: string;
  /** access token 的过期时刻（毫秒时间戳）；0 = 不知道 / 不会过期 */
  expiresAt: number;
}

/** Gitea 的 token 响应（JSON 或 form 编码都按这个形状读） */
interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  /** 秒。可能是数字，form 编码里会是字符串 */
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}

/** 解析 token 响应：Gitea 正常给 JSON，个别配置 / 老版本会给 form 编码。 */
function parseTokenResponse(text: string): RawTokenResponse {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as RawTokenResponse;
  return Object.fromEntries(new URLSearchParams(trimmed)) as RawTokenResponse;
}

/** 把原始响应收成 `OAuthTokenSet`；`expires_in` 缺失 / 非正数 = 不知道什么时候过期。 */
function toTokenSet(
  raw: RawTokenResponse,
  nowMs: number,
  previousRefreshToken = ''
): OAuthTokenSet {
  const accessToken = raw.access_token;
  if (!accessToken) {
    throw new OAuthError(
      'token_exchange_failed',
      `换 token 失败：${raw.error_description ?? raw.error ?? '响应里没有 access_token'}`
    );
  }
  const expiresIn = Number(raw.expires_in);
  return {
    accessToken,
    refreshToken:
      typeof raw.refresh_token === 'string' && raw.refresh_token !== ''
        ? raw.refresh_token
        : previousRefreshToken,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? nowMs + expiresIn * 1000 : 0,
  };
}

/** 从 Gitea 问出来的「你是谁」（还没查身份）。 */
export interface OAuthUser {
  /** Gitea login（这里是账号） */
  login: string;
  /** `full_name || login` */
  name: string;
  email: string;
  avatarUrl: string;
  /** OIDC subject，没有就空串 */
  sub: string;
}

/** PKCE：`verifier` 留在 cookie 里，`challenge = base64url(sha256(verifier))` 发给 Gitea。 */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** 跳去 Gitea 登录页的地址。 */
export function buildAuthorizeUrl(state: string, challenge: string, redirectUri: string): string {
  const url = new URL(`${config.giteaWeb}/login/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.oauthClientId,
    redirect_uri: redirectUri,
    scope: config.oauthScopes,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

/**
 * 用 code 换 access token（以及续期用的 refresh token / 过期时间）。
 *
 * `redirect_uri` 必须和 authorize 那一步**逐字相同**；`code_verifier` 是 PKCE
 * 的另一半。没配 `client_secret` 就不带（公开客户端只靠 PKCE）。
 *
 * `nowMs` 只影响算出来的 `expiresAt`；测试里拨时钟用。
 */
export async function exchangeCode(
  code: string,
  verifier: string,
  redirectUri: string,
  fetchImpl: typeof fetch,
  nowMs: number = Date.now()
): Promise<OAuthTokenSet> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: config.oauthClientId,
    code_verifier: verifier,
  });
  if (config.oauthClientSecret) body.set('client_secret', config.oauthClientSecret);

  let res: Response;
  try {
    res = await fetchImpl(`${config.giteaWeb}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(config.authFetchTimeoutMs),
    });
  } catch (err) {
    throw new OAuthError('gitea_unreachable', `连不上 Gitea：${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new OAuthError('token_exchange_failed', `换 token 失败：Gitea 返回 HTTP ${res.status}`);
  }

  // 要了 JSON，Gitea 正常会给 JSON；万一给的是 form 编码（`access_token=…`）也能认。
  let json: RawTokenResponse;
  try {
    json = parseTokenResponse(await res.text());
  } catch {
    throw new OAuthError('token_exchange_failed', '换 token 失败：Gitea 的响应看不懂');
  }
  return toTokenSet(json, nowMs);
}

/**
 * 用 refresh token 换一对新令牌。
 *
 * 参数和第一次换 token 是同一个端点、同一套 client 凭据；区别只是
 * `grant_type=refresh_token`。Gitea 的 `INVALIDATE_REFRESH_TOKENS` 默认是关的，
 * 但打开时每次续期都会给一个新的 refresh token —— 所以返回的 `refreshToken`
 * 要存回去，不能继续用旧的。
 *
 * 失败分两类（见 `OAuthError.permanent`）：
 *   - `invalid_grant` / `invalid_token`：refresh token 已经不能用了（过期 / 被吊销）
 *     → 会话只能作废，让用户重新登录；
 *   - 网络 / 5xx / 429 / `invalid_client`（client 配置错了）等：不是这个会话的错，
 *     会话留着，配置修好 / 过一会儿还能再试。
 */
export async function refreshAccessToken(
  refreshToken: string,
  fetchImpl: typeof fetch,
  nowMs: number = Date.now()
): Promise<OAuthTokenSet> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.oauthClientId,
  });
  if (config.oauthClientSecret) body.set('client_secret', config.oauthClientSecret);

  let res: Response;
  try {
    res = await fetchImpl(`${config.giteaWeb}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(config.authFetchTimeoutMs),
    });
  } catch (err) {
    throw new OAuthError('gitea_unreachable', `续期时连不上 Gitea：${(err as Error).message}`);
  }

  const text = await res.text();
  let raw: RawTokenResponse;
  try {
    raw = parseTokenResponse(text);
  } catch {
    raw = {};
  }

  // 只有「这个 refresh token 不行了」才作废会话。client 凭据配错（invalid_client）
  // 也可能是 4xx，但那不是用户会话的问题，不能把所有人都踢下线。
  const errorCode = typeof raw.error === 'string' ? raw.error : '';
  const permanent = errorCode === 'invalid_grant' || errorCode === 'invalid_token';
  if (!res.ok || !raw.access_token) {
    const detail =
      raw.error_description ?? raw.error ?? (res.ok ? '响应里没有 access_token' : `HTTP ${res.status}`);
    throw new OAuthError('refresh_failed', `续期登录失败：${detail}`, permanent);
  }
  return toTokenSet(raw, nowMs, refreshToken);
}

/**
 * 问 Gitea「这个 token 是谁的」。
 *
 * 先走 OIDC 的 userinfo 端点（只要授权时带了 `openid` scope 就一定能用）；
 * 它失败才退回 REST 的 `/api/v1/user` —— 后者要 access token 本身有读用户的
 * 权限，不一定成立，所以只当退路。
 */
export async function fetchUser(accessToken: string, fetchImpl: typeof fetch): Promise<OAuthUser> {
  const timeout = AbortSignal.timeout(config.authFetchTimeoutMs);

  try {
    const res = await fetchImpl(`${config.giteaWeb}/login/oauth/userinfo`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: timeout,
    });
    if (res.ok) {
      const j = (await res.json()) as {
        sub?: string;
        name?: string;
        preferred_username?: string;
        email?: string;
        picture?: string;
      };
      const login = j.preferred_username || j.name;
      if (login) {
        return {
          login,
          name: j.name || login,
          email: j.email ?? '',
          avatarUrl: j.picture ?? '',
          sub: j.sub ?? '',
        };
      }
    }
  } catch {
    /* 落到下面的退路 */
  }

  try {
    const res = await fetchImpl(`${config.giteaServer}/user`, {
      headers: { authorization: `token ${accessToken}`, accept: 'application/json' },
      signal: timeout,
    });
    if (res.ok) {
      const j = (await res.json()) as {
        id?: number;
        login?: string;
        full_name?: string;
        email?: string;
        avatar_url?: string;
      };
      if (j.login) {
        return {
          login: j.login,
          name: j.full_name || j.login,
          email: j.email ?? '',
          avatarUrl: j.avatar_url ?? '',
          sub: j.id === undefined ? '' : String(j.id),
        };
      }
    }
  } catch {
    /* 两处都没拿到 */
  }

  throw new OAuthError('userinfo_failed', '没能从 Gitea 拿到用户信息');
}
