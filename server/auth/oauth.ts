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

/** 登录流程里的失败。`code` 是给用户看的简短原因，不含任何凭据。 */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'OAuthError';
  }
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
 * 用 code 换 access token。
 *
 * `redirect_uri` 必须和 authorize 那一步**逐字相同**；`code_verifier` 是 PKCE
 * 的另一半。没配 `client_secret` 就不带（公开客户端只靠 PKCE）。
 */
export async function exchangeCode(
  code: string,
  verifier: string,
  redirectUri: string,
  fetchImpl: typeof fetch
): Promise<string> {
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
  const text = await res.text();
  let json: { access_token?: string; error?: string; error_description?: string };
  try {
    json = text.trim().startsWith('{')
      ? (JSON.parse(text) as typeof json)
      : (Object.fromEntries(new URLSearchParams(text)) as typeof json);
  } catch {
    throw new OAuthError('token_exchange_failed', '换 token 失败：Gitea 的响应看不懂');
  }
  if (!json.access_token) {
    throw new OAuthError(
      'token_exchange_failed',
      `换 token 失败：${json.error_description ?? json.error ?? '响应里没有 access_token'}`
    );
  }
  return json.access_token;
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
