/**
 * 登录与身份（前后端共用）。
 *
 * 这一层只管**你是谁、你在 Gitea 里是什么身份**，不管你能干什么 ——
 * 哪些操作要什么身份是下一阶段的事，这里没有任何「能不能」的判断。
 *
 * 身份从 Gitea 的**组织团队**来（如 `owners` / `dev` 团队）：
 * 团队是「仓库级 none + 单元级授权」，所以仓库级的 collaborator permission
 * 对大部分成员都返回 `none`，不能拿来当身份依据 —— 见 server/auth/identity.ts。
 */

export type IdentityKind = 'admin' | 'dev' | 'guest';

/** 登录的人：只说「是谁」，不带权限。 */
export interface AuthUser {
  /** Gitea login（这里是账号，如 `alice`） */
  login: string;
  /** 显示名（`full_name || login`，如 `李四`） */
  name: string;
}

/** 这个人在 Gitea 里的身份。 */
export interface GiteaIdentity extends AuthUser {
  email: string;
  avatarUrl: string;
  /** Gitea 站点管理员 */
  siteAdmin: boolean;
  /** 身份所属的组织（= 仓库 owner，如 `acme`） */
  org: string;
  /** 所在团队名，原样返回（`['Dev']` / `['Owners']` / `[]`） */
  teams: string[];
  /** 由 siteAdmin + teams 推导出来的粗粒度身份，见 server/auth/identity.ts 的 kindOf */
  kind: IdentityKind;
}

/** `GET /api/capabilities` 与 `GET /api/auth/me` 里的 `auth` 字段。 */
export interface AuthInfo {
  /** 当前登录的人；没登录 = null */
  user: AuthUser | null;
  /** 当前登录的人的身份；没登录 / 查不到 = null */
  identity: GiteaIdentity | null;
}
