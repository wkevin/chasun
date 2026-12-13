/**
 * Gitea 上一个**真实存在**的账号（@ 提及用）。
 *
 * 只带前端要用的三个字段：Gitea 的 `/users/search` 还会回邮箱之类的信息，
 * 那属于别人的隐私，服务端映射时一律丢掉。
 */
export interface GiteaUser {
  /** 账号名 —— Gitea 的 @ 提及认的是它（`@login`），不是显示名 */
  login: string;
  /** 显示名（`full_name`），可能为空 */
  name: string;
  avatarUrl: string;
}
