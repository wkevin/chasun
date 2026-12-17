/**
 * Gitea issue 的投影（前后端共用）。
 *
 * Gitea 返回的字段又多又杂，而且不同版本 / 不同接口给的形状略有出入。
 * 这一层把「哪几个字段算数」钉死，前后端拿到的都是同一份形状：
 *
 *   - 前端：KR 行尾 `#1` 的查表目录（标题、状态、指派人）；
 *   - 后端：任务表同步进 SQLite 的原始字段（还多要 body / labels / 里程碑…）。
 *
 * 投影规则刻意保守：
 *   - `state` 只认 `open`，别的（包括 Gitea 以后加的）一律当 `closed`
 *     —— 界面上不该出现一个看不懂的状态；
 *   - 编号不是数字的条目报错、不静默丢；
 *   - 指派人取 `assignees` 全部（一条 issue 可以指派给多个人），
 *     老接口的单数 `assignee` 也认；`user` 是**创建者**，别拿它顶指派人。
 */

/** 一条 issue（前后端共用的最小形状 + 任务表要用的扩展字段） */
export interface GiteaIssue {
  number: number;
  title: string;
  state: 'open' | 'closed';
  /** Gitea 上的网页地址（点开看详情） */
  htmlUrl: string;
  labels: string[];
  /** 指派人（全名优先，没有就用登录名）；一条 issue 可以指派给多个人，没指派就是空数组 */
  assignees: string[];
  /**
   * 指派人的 Gitea 登录名（账号 id），与 {@link assignees} **同序**。
   *
   * 卡面上显示的是全名，登录名只用来做悬停提示和搜索 —— 两者不是一回事：
   * 全名可能重名、也可能改，登录名才是账号的唯一标识。
   */
  assigneeLogins?: string[];
  /** 创建者（全名优先，没有就用登录名） */
  author?: string;
  /** 创建者的 Gitea 登录名（账号 id） */
  authorLogin?: string;
  /** 里程碑标题（没设就是 undefined） */
  milestone?: string;
  /**
   * 评论数。
   *
   * 缺省是前端那套查表用不到它（KR 详情里只列标题和开/关）；
   * 任务表同步时要它，所以服务端解析出来的总是带值。
   */
  comments?: number;
  /** 正文（任务详情里展示）。缺省同上 */
  body?: string;
  createdAt: string;
  updatedAt: string;
  /** 关闭时间（没关就是 undefined） */
  closedAt?: string;
}

/** Gitea 返回的一条原始 JSON 投影成 {@link GiteaIssue}；坏条目返回 error。 */
export function parseGiteaIssue(raw: unknown): { issue?: GiteaIssue; error?: string } {
  const it = raw as Record<string, unknown>;
  const number = Number(it?.number);
  if (!Number.isFinite(number)) {
    return { error: `一条 issue 没有编号：${JSON.stringify(raw).slice(0, 60)}` };
  }

  const labels = Array.isArray(it.labels)
    ? it.labels
        .map((l) =>
          typeof l === 'object' && l !== null
            ? String((l as { name?: unknown }).name ?? '')
            : ''
        )
        .filter(Boolean)
    : [];

  // Gitea 的指派人字段是 `assignees`（数组，一条 issue 可以指派给多个人）；
  // 老版本/部分接口只给单个 `assignee`。两个都认，人名去重。
  // 显示名和登录名一起留着：卡面显示全名，悬停提示 / 搜索用登录名。
  const person = (v: unknown): { name: string; login: string } | undefined => {
    if (!v || typeof v !== 'object') return undefined;
    const p = v as { login?: string; full_name?: string };
    const login = typeof p.login === 'string' ? p.login : '';
    const name = (typeof p.full_name === 'string' ? p.full_name : '') || login;
    return name ? { name, login } : undefined;
  };
  const rawAssignees = Array.isArray(it.assignees) ? it.assignees : [it.assignee];
  const assigneeInfos: { name: string; login: string }[] = [];
  const seen = new Set<string>();
  for (const raw of rawAssignees) {
    const info = person(raw);
    if (!info || seen.has(info.name)) continue;
    seen.add(info.name);
    assigneeInfos.push(info);
  }
  const assignees = assigneeInfos.map((p) => p.name);
  const assigneeLogins = assigneeInfos.map((p) => p.login);

  // `user` 是创建者 —— 跟指派人不是一回事，分开存。
  const authorInfo = person(it.user);
  const author = authorInfo?.name;
  const authorLogin = authorInfo?.login || undefined;

  const milestone =
    it.milestone && typeof it.milestone === 'object'
      ? String((it.milestone as { title?: unknown }).title ?? '') || undefined
      : undefined;

  return {
    issue: {
      number,
      title: String(it.title ?? ''),
      state: it.state === 'open' ? 'open' : 'closed',
      htmlUrl: String(it.html_url ?? ''),
      labels,
      assignees,
      assigneeLogins,
      author,
      authorLogin,
      milestone,
      comments: Number.isFinite(Number(it.comments)) ? Number(it.comments) : 0,
      body: String(it.body ?? ''),
      createdAt: String(it.created_at ?? ''),
      updatedAt: String(it.updated_at ?? ''),
      closedAt: it.closed_at ? String(it.closed_at) : undefined,
    },
  };
}

/**
 * 把 Gitea 返回的数组投影成 issue 列表。
 *
 * 返回 `errors` 而不是静默丢坏条目 —— 少了一条 issue，界面上看不出来，
 * 但 KR 上的 `#编号` 就查不到标题了。
 */
export function parseGiteaIssues(json: unknown): {
  issues: GiteaIssue[];
  errors: string[];
} {
  if (!Array.isArray(json)) {
    return { issues: [], errors: ['Gitea 返回的不是数组'] };
  }
  const issues: GiteaIssue[] = [];
  const errors: string[] = [];
  for (const raw of json) {
    const parsed = parseGiteaIssue(raw);
    if (parsed.issue) issues.push(parsed.issue);
    else if (parsed.error) errors.push(parsed.error);
  }
  return { issues, errors };
}
