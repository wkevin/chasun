/**
 * 任务表（Gitea issue 的本地视图）的前后端共享类型。
 *
 * 设计分两层：
 *
 *   1. **Gitea 同步来的事实**：编号、标题、开/关、标签、指派人、正文…
 *      每次同步覆盖，本地不改；
 *   2. **本地补的字段**：优先级 / 难度 / 产品 / 状态 / 备注。
 *      Gitea 没有这些（或者只有粗糙的 label），由本表管理：
 *        - `*Source` 说明这个值是**自动推导**的还是**人工改过**的；
 *        - 同步时只覆盖自动推导的那一份，人工改过的一律保留。
 *
 * 状态（status）有两层含义，别混：
 *   - `giteaState`：issue 在 Gitea 上是 open 还是 closed（同步来的事实）；
 *   - `status`：给人看的状态。`closed` 由 `giteaState === 'closed'` 决定，
 *     其余（开发中 / 挂起 / 阻塞）是本地工作流状态。
 *   所以 `closed` 不能手工设 —— 要关闭就去 Gitea 关，别在本地造一个假关闭。
 *
 * `extra` 是给以后加字段留的口子：不改表结构也能往一条任务上挂键值。
 */

/**
 * 工作流状态（不含 closed —— 那个由 Gitea 的开/关决定）。
 *
 * 选项只有三档：开发中 / 挂起 / 阻塞。
 */
export const TASK_WORKFLOW_STATUSES = ['running', 'paused', 'blocked'] as const;
export type TaskWorkflowStatus = (typeof TASK_WORKFLOW_STATUSES)[number];

/** 给人看的状态（工作流状态 + 关闭） */
export type TaskStatus = TaskWorkflowStatus | 'closed';

/** 优先级：高 / 中 / 低（内部仍用 P1/P2/P3，旧数据里的 P0 迁移到 P1） */
export const TASK_PRIORITIES = ['P1', 'P2', 'P3'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** 难度：高 / 中 / 低（内部仍用 L/M/S，旧数据里的 XL 迁移到 L） */
export const TASK_DIFFICULTIES = ['L', 'M', 'S'] as const;
export type TaskDifficulty = (typeof TASK_DIFFICULTIES)[number];

/** issue 在 Gitea 上的状态；`missing` = 同步时已经不在了（保留本地字段，默认不列） */
export type TaskGiteaState = 'open' | 'closed' | 'missing';

/** 一个值是怎么来的 */
export type TaskValueSource = 'auto' | 'manual' | 'none';

/**
 * 上次同步检测到的 Gitea 变更类型。
 *
 * 不是 Gitea 直接给的：同步时拿这次拉到的字段和库里上一版做 diff，
 * 用来在「更新时间」的悬停提示里说清楚改了什么。
 */
export const TASK_GITEA_CHANGE_KINDS = [
  'created',
  'title',
  'body',
  'labels',
  'state',
  'assignees',
  'milestone',
  'comments_added',
  'comments_removed',
  'other',
] as const;
export type TaskGiteaChangeKind = (typeof TASK_GITEA_CHANGE_KINDS)[number];

/** 一次 Gitea 变更：类型 + 操作人 */
export interface GiteaChangeInfo {
  kinds: TaskGiteaChangeKind[];
  actor: string;
}

/**
 * 产品字段只可能是「手工设的」或「没设」——
 * **不做自动推导**：一条 issue 覆盖哪款产品是人的判断，OKR.md 里没写 `[P]`
 * 就不替它猜（见 server/tasks/derive.ts）。
 */
export type TaskProductionSource = 'manual' | 'none';

/**
 * 通用维度关联：维度 key → 规范路径数组。
 *
 * 路径用 `:` 连接（`['P', 'P1.1']` → `'P:P1.1'`），与 KR 行末
 * `[productions:P:P1.1]` 的写法一致。**人工勾选，Gitea 同步不推导。**
 */
export type TaskDimensionRefs = Record<string, string[]>;

/** OKR.md 里引用这条 issue 的位置 */
export interface TaskOkrRef {
  /**
   * kr = KR 行尾引用；dimension = 维度段里的条目引用；
   * production = 旧 `# Production` 段的兼容形状（等价于
   * `dimension: 'productions'`）。
   */
  kind: 'kr' | 'dimension' | 'production';
  /** 给人看的短标签：只到目标本身（`O2-3` / `P1.3` / `platform`） */
  label: string;
  /** KR 引用：节点内部 id（点一下能跳回画布） */
  nodeId?: string;
  /** KR 引用：节点编号（`O2-3`） */
  displayId?: string;
  /** KR 引用：在节点里的序号（1-based） */
  krIndex?: number;
  /** 维度引用：维度 key（`productions` / `teams`） */
  dimension?: string;
  /** 维度引用：条目路径（`P:P1.1` / `platform:web`） */
  code?: string;
  /** @deprecated 旧产品段引用：产品/版本代码（`P1.3`），等价于 `code` */
  production?: string;
}

/**
 * issue 上的一条评论。
 *
 * Gitea 上的事实。chasun 只**追加**，不改不删，也不拉评论列表；
 * 只为评论框的「最新」预览按需取**最后一条**（尾部一页、带缓存，见 server/tasks/gitea.ts）。
 * 追加时用登录者自己的 Gitea token 写，所以评论在 Gitea 上的作者就是他本人。
 * 这个形状也用于「刚写进去的那一条」原样回给前端。
 */
export interface IssueComment {
  id: number;
  /** 显示名（`full_name || login`） */
  author: string;
  avatarUrl: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
}

/** 任务表的一行 */
export interface Task {
  number: number;
  title: string;
  /** Gitea 上的开/关（同步来的事实） */
  giteaState: TaskGiteaState;
  /** 给人看的状态：closed 由 giteaState 决定，其余是本地工作流状态 */
  status: TaskStatus;
  /** 本地工作流状态（closed 时也保留，重新打开 issue 会回到它） */
  workflowStatus: TaskWorkflowStatus;
  statusSource: TaskValueSource;
  priority: TaskPriority | null;
  prioritySource: TaskValueSource;
  difficulty: TaskDifficulty | null;
  difficultySource: TaskValueSource;
  /**
   * 通用维度关联：维度 key → 规范路径数组（`P:P1.1` / `platform:web`）。
   * 由人在表格里勾选；Gitea 同步不推导、不覆盖。
   */
  dimensions: TaskDimensionRefs;
  /** 维度值是不是人工设的（所有维度共用一档：都是人工） */
  dimensionsSource: TaskValueSource;
  /**
   * @deprecated 等价于 `dimensions.productions` 的叶子代码视图。
   * 保留给旧前端 / 旧数据；新代码请读 `dimensions`。
   */
  production: string[];
  /** @deprecated 与 `dimensionsSource` 同步 */
  productionSource: TaskProductionSource;
  /** 指派人；一条 issue 可以指派给多个人，没指派就是空数组 */
  assignees: string[];
  /** 指派人的 Gitea 登录名（账号 id），与 {@link assignees} 同序 */
  assigneeLogins?: string[];
  author?: string;
  /** 创建者的 Gitea 登录名（账号 id） */
  authorLogin?: string;
  labels: string[];
  milestone?: string;
  comments: number;
  htmlUrl: string;
  body: string;
  /** 本地备注（Gitea 同步不动它） */
  note: string;
  /** 预留的扩展字段（不改表结构也能加东西） */
  extra: Record<string, unknown>;
  /** OKR.md 里引用这条 issue 的位置（自动推导） */
  okrRefs: TaskOkrRef[];
  /** 上次同步检测到的 Gitea 变更（「更新时间」的 tip 用） */
  giteaChangeKinds: TaskGiteaChangeKind[];
  /** 上次变更的操作人（Gitea timeline 给的名字；拿不到就是空串） */
  giteaChangeActor: string;
  giteaCreatedAt?: string;
  giteaUpdatedAt?: string;
  giteaClosedAt?: string;
  /** 最后一次从 Gitea 同步到它的时间 */
  syncedAt: string;
  /** 本地字段最后一次修改的时间 */
  updatedAt: string;
}

/**
 * 列表里的一条任务：**不含正文**。
 *
 * 正文（issue body）平均几百字符、上千条就是几百 KB —— 列表带着它，
 * 每次打开页面都要传一遍、解析一遍。展开详情时再单独取
 * （`GET /api/tasks/:number`）。
 *
 * 注意 `note` 留在摘要里：搜索会搜备注（`web/utils/tasks.ts` 的 `taskMatches`）。
 */
export type TaskSummary = Omit<Task, 'body'>;

/** 任务列表的元信息（页面顶部说清「这版是几点的」） */
export interface TaskMeta {
  /** 最后一次成功同步的时间；从没同步过就是 null */
  lastSyncedAt: string | null;
  /** 最后一次同步的问题（没配 token / 某一页失败…），成功时是空串 */
  lastSyncError: string;
  /** 最后一次同步拿到多少条 issue */
  lastSyncCount: number;
  /** 同步缓存多久（秒）—— 页面据此说「多久内不会再去问 Gitea」 */
  ttlSeconds: number;
  /** 手动「同步」的最小间隔（秒）—— 按钮据此在冷却期里置灰，不让人连点 */
  forceCooldownSeconds: number;
  /** 正在后台同步吗 —— 页面据此在同步完成后自己再取一次 */
  syncing: boolean;
  /** SQLite 文件路径（部署时方便核对数据目录配对了没有） */
  dbPath: string;
}

/** GET /api/tasks 的响应数据 */
export interface TaskListResult {
  tasks: TaskSummary[];
  meta: TaskMeta;
}

/** GET /api/tasks/:number 的响应数据（单条完整任务，含正文） */
export interface TaskDetailResult {
  task: Task;
}

/**
 * PATCH /api/tasks/:number 的请求体。
 *
 * `status` / `priority` / `difficulty` 的 `'auto'` 表示「撤掉人工值，回到自动推导」：
 *   - status → 按 Gitea 开/关 + 标签重新推；
 *   - priority / difficulty → 按标签重新推。
 *
 * `priority: null` / `difficulty: null` 表示**明确清空**（不是自动）。
 *
 * `dimensions` **没有自动推导**：传对象就是手工设定；某个维度传 `[]` = 清空该维度，
 * 传 `{}` = 清空全部维度。维度 key 和路径都必须在 OKR.md 的 `# dimensions` 段里登记过。
 *
 * `production` 是旧入口：等价于 `dimensions.productions`，保留兼容。
 */
export interface PatchTaskBody {
  status?: TaskWorkflowStatus | 'auto';
  priority?: TaskPriority | null | 'auto';
  difficulty?: TaskDifficulty | null | 'auto';
  /** 通用维度关联；整表替换语义（没传的维度保持不变，传 `[]` 清空该维度） */
  dimensions?: TaskDimensionRefs;
  /** @deprecated 等价于 `dimensions.productions` */
  production?: string[];
  note?: string;
  extra?: Record<string, unknown>;
}
