/**
 * 身份：这个人在 Gitea 里是什么身份（admin / dev / guest）。
 *
 * 依据是**组织团队**，不是仓库权限：
 * 示例组织的团队是「仓库级 none + 单元级授权」（Dev 团队对 issues / code 是
 * write，但仓库级 permission 仍报 `none`），所以
 * `GET /repos/{owner}/{repo}/collaborators/{login}/permission` 对大部分成员都返回
 * `none`，拿它当身份会把整个 Dev 团队都判成「外人」。
 *
 * 查法（都用服务端那个管理员 token，不依赖登录者的 access token）：
 *   GET /users/{login}                     → is_admin / full_name / email / avatar_url
 *   GET /orgs/{org}/teams                  → 团队表（很少变，缓存 10 分钟）
 *   GET /teams/{id}/members/{login}        → 204 = 是成员，404 = 不是
 *
 * 结果按 login 缓存 `OKR_IDENTITY_TTL`（默认 60s）：在 Gitea 里把人挪了团队，
 * 一分钟内生效。Gitea 抖了一下就沿用旧值（最多 `OKR_IDENTITY_MAX_STALE`）；
 * 实在没有旧值就退回「只有名字的访客」—— 身份识别失败不该让人登录不了。
 */
import { config } from '../config.ts';
import type { AuthInfo, GiteaIdentity, IdentityKind } from '../../shared/auth.ts';
import type { AuthDeps } from './types.ts';

/** 查身份只需要知道「是谁」，不需要会话本身 */
type Who = NonNullable<AuthInfo['user']>;

/** 团队名（不区分大小写）。默认 `owners` / `dev`，用 OKR_ADMIN_TEAM / OKR_DEV_TEAM 覆盖。 */
const ADMIN_TEAM = config.adminTeam.toLowerCase();
const DEV_TEAM = config.devTeam.toLowerCase();

interface Team {
  id: number;
  name: string;
}

/** 由「站点管理员 + 所在团队」推导粗粒度身份。 */
export function kindOf(siteAdmin: boolean, teams: string[]): IdentityKind {
  const lower = teams.map((t) => t.toLowerCase());
  if (siteAdmin || lower.includes(ADMIN_TEAM)) return 'admin';
  if (lower.includes(DEV_TEAM)) return 'dev';
  return 'guest';
}

/** 身份所属的组织 = 仓库的 owner（`acme/okr` → `acme`）。 */
export function orgOfRepo(repo: string = config.giteaRepo): string {
  return repo.split('/')[0] ?? '';
}

/** 什么都没查出来时的身份：只知道名字，按访客算。 */
export function basicIdentity(user: Who): GiteaIdentity {
  return {
    login: user.login,
    name: user.name,
    email: '',
    avatarUrl: '',
    siteAdmin: false,
    org: orgOfRepo(),
    teams: [],
    kind: 'guest',
  };
}

export function createIdentityResolver(deps: AuthDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, { identity: GiteaIdentity; at: number }>();
  let teamsCache: { teams: Team[]; at: number } | null = null;
  let warnedNoToken = false;

  const headers = () => ({
    authorization: `token ${config.giteaToken}`,
    accept: 'application/json',
  });
  const signal = () => AbortSignal.timeout(config.authFetchTimeoutMs);

  async function getJson<T>(url: string): Promise<T> {
    const res = await fetchImpl(url, { headers: headers(), signal: signal() });
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async function listTeams(org: string): Promise<Team[]> {
    const fresh =
      teamsCache && now() - teamsCache.at < config.teamsTtlSeconds * 1000
        ? teamsCache.teams
        : null;
    if (fresh) return fresh;
    const raw = await getJson<{ id: number; name: string }[]>(
      `${config.giteaServer}/orgs/${encodeURIComponent(org)}/teams`
    );
    const teams = raw.map((t) => ({ id: t.id, name: t.name }));
    teamsCache = { teams, at: now() };
    return teams;
  }

  /**
   * 是不是这个团队的成员。
   *
   * Gitea 1.25 实测：是成员回 **200**（带那个用户的资料），不是成员回 **404**。
   * 老一点的版本是成员回 204 —— 两种都算「是」，2xx 一律认。
   */
  async function isMember(teamId: number, login: string): Promise<boolean> {
    const url = `${config.giteaServer}/teams/${teamId}/members/${encodeURIComponent(login)}`;
    const res = await fetchImpl(url, { headers: headers(), signal: signal() });
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw new Error(`${url} → HTTP ${res.status}`);
  }

  async function fetchIdentity(login: string): Promise<GiteaIdentity> {
    const org = orgOfRepo();
    const [user, teams] = await Promise.all([
      getJson<{
        login?: string;
        full_name?: string;
        email?: string;
        avatar_url?: string;
        is_admin?: boolean;
      }>(`${config.giteaServer}/users/${encodeURIComponent(login)}`),
      listTeams(org),
    ]);
    const mine: string[] = [];
    for (const team of teams) {
      if (await isMember(team.id, login)) mine.push(team.name);
    }
    const siteAdmin = user.is_admin === true;
    return {
      login: user.login || login,
      name: user.full_name || login,
      email: user.email ?? '',
      avatarUrl: user.avatar_url ?? '',
      siteAdmin,
      org,
      teams: mine,
      kind: kindOf(siteAdmin, mine),
    };
  }

  async function resolve(user: Who): Promise<GiteaIdentity> {
    if (!config.giteaToken) {
      if (!warnedNoToken) {
        console.warn(
          '[auth] 没配 OKR_GITEA_TOKEN，查不了 Gitea 身份：所有人都按「访客」显示（登录本身不受影响）'
        );
        warnedNoToken = true;
      }
      return basicIdentity(user);
    }

    const cached = cache.get(user.login);
    if (cached && now() - cached.at < config.identityTtlSeconds * 1000) return cached.identity;

    try {
      const identity = await fetchIdentity(user.login);
      cache.set(user.login, { identity, at: now() });
      // 团队里人不会太多，但缓存总得有个上限：满了就把最旧的那条挤掉。
      if (cache.size > 2000) {
        const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) cache.delete(oldest[0]);
      }
      return identity;
    } catch (err) {
      if (cached && now() - cached.at < config.identityMaxStaleSeconds * 1000) {
        console.warn(`[auth] 查 ${user.login} 的身份失败，沿用旧值：${(err as Error).message}`);
        return cached.identity;
      }
      console.warn(`[auth] 查 ${user.login} 的身份失败，按访客显示：${(err as Error).message}`);
      return basicIdentity(user);
    }
  }

  return { resolve };
}
