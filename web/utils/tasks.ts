/**
 * 任务表里用到的纯函数：中文名、排序权重、相对时间。
 *
 * 单独拆出来是因为它们都能直接测 —— 排序权重错了（比如把「空值」排到最前面）
 * 肉眼很难发现，表看起来只是"顺序有点怪"。
 */

import type {
  TaskDifficulty,
  TaskSummary,
  TaskGiteaChangeKind,
  TaskPriority,
  TaskStatus,
} from '../../shared/tasks.ts';
import type { Dimension, DimensionItem } from '../../shared/types.ts';
import {
  TASK_DIFFICULTIES,
  TASK_PRIORITIES,
  TASK_WORKFLOW_STATUSES,
} from '../../shared/tasks.ts';

export const STATUS_LABEL: Record<TaskStatus, string> = {
  closed: '关闭',
  running: '开发中',
  paused: '挂起',
  blocked: '阻塞',
};

export const PRIORITY_LABEL: Record<TaskPriority, string> = {
  P1: '高',
  P2: '中',
  P3: '低',
};

export const DIFFICULTY_LABEL: Record<TaskDifficulty, string> = {
  L: '高',
  M: '中',
  S: '低',
};

/** 筛选 chips 的顺序：开放的三档在前（默认就选中它们），关闭作为末尾的扩展项 */
export const STATUS_OPTIONS: readonly TaskStatus[] = [...TASK_WORKFLOW_STATUSES, 'closed'];

/**
 * 排序权重：越靠前越"该先看"。
 *
 * 状态：还在动的在前（开发中 → 挂起 → 阻塞），关闭沉底。
 * 优先级 / 难度：空值排最后 —— 没填的不该挤在「高」旁边。
 */
const STATUS_RANK: Record<TaskStatus, number> = {
  running: 0,
  paused: 1,
  blocked: 2,
  closed: 3,
};
const PRIORITY_RANK: Record<TaskPriority, number> = { P1: 0, P2: 1, P3: 2 };
const DIFFICULTY_RANK: Record<TaskDifficulty, number> = { L: 0, M: 1, S: 2 };
const LAST = 99;

export type TaskSortKey =
  | 'number'
  | 'title'
  /** 某个维度一列：`dim:<维度 key>` */
  | `dim:${string}`
  | 'priority'
  | 'difficulty'
  | 'status'
  | 'author'
  | 'assignee'
  | 'updatedAt'
  | 'labels'
  | 'okr';

/** 维度值拼成可排序 / 可搜索的文本（`productions:P:P1.3 teams:platform`） */
function dimensionText(task: TaskSummary): string {
  return Object.entries(task.dimensions ?? {})
    .flatMap(([dim, paths]) => paths.map((p) => `${dim}:${p}`))
    .join(' ');
}

function textCompare(a: string, b: string): number {
  return a.localeCompare(b, 'zh-Hans-CN');
}

/** 没值的排后面 —— 排序里反复用到，抽出来免得每一列各写一遍 */
function emptyLast(a: string, b: string): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return textCompare(a, b);
}

/** 类型的排序口径：按名字拼起来比。`Req` / `Bug` 这类先按字母，没登记的跟着走 */
function labelsText(task: TaskSummary): string {
  return [...task.labels].sort((x, y) => textCompare(x, y)).join(' ');
}

/** OKR 的排序口径：按关联目标的标签比（`O1-1` / `P1.3` 这种），没关联的排最后 */
function okrText(task: TaskSummary): string {
  return task.okrRefs
    .map((r) => r.label)
    .sort((x, y) => textCompare(x, y))
    .join(' ');
}

/** 按某一列比较两条任务（返回负数 = a 在前） */
export function compareTasks(a: TaskSummary, b: TaskSummary, key: TaskSortKey): number {
  switch (key) {
    case 'number':
      return a.number - b.number;
    case 'title':
      return textCompare(a.title, b.title);
    case 'priority':
      return (
        (a.priority ? PRIORITY_RANK[a.priority] : LAST) -
        (b.priority ? PRIORITY_RANK[b.priority] : LAST)
      );
    case 'difficulty':
      return (
        (a.difficulty ? DIFFICULTY_RANK[a.difficulty] : LAST) -
        (b.difficulty ? DIFFICULTY_RANK[b.difficulty] : LAST)
      );
    case 'status':
      return STATUS_RANK[a.status] - STATUS_RANK[b.status];
    case 'author':
      // 没创建人的排后面（Gitea 正常都有，取不到时才空）
      return emptyLast(a.author ?? '', b.author ?? '');
    case 'assignee':
      // 没指派的排后面；多个人时按连起来的名字比
      return emptyLast(a.assignees.join('、'), b.assignees.join('、'));
    case 'updatedAt':
      return timeOf(a) - timeOf(b);
    case 'labels':
      // 没类型的排后面；多个标签按排好序的名字比（不然顺序随 Gitea 给的来，会抖）
      return emptyLast(labelsText(a), labelsText(b));
    case 'okr':
      // 没关联 OKR 的排后面 —— 它们本来也没什么可比的
      return emptyLast(okrText(a), okrText(b));
    default:
      // 维度列：每个维度单独一列（`dim:region`），只比这个维度的值
      if (key.startsWith('dim:')) {
        const dim = key.slice(4);
        return textCompare(
          (a.dimensions?.[dim] ?? []).join(' '),
          (b.dimensions?.[dim] ?? []).join(' ')
        );
      }
      return 0;
  }
}

/** 排序键是不是「某个维度那一列」 */
export function dimensionOfSortKey(key: TaskSortKey): string | null {
  return key.startsWith('dim:') ? key.slice(4) : null;
}

/** 没人置顶时用的空集合：省得每次调用都 new 一个 */
const NO_PINNED: ReadonlySet<number> = new Set();

/**
 * 列表排序：**置顶的永远在最前**，且不随排序方向翻到末尾 ——
 * 「置顶」的意思就是「不管怎么排都先看它」。置顶组内部和其余任务
 * 再各自按当前列、当前方向排。
 *
 * `pinned` 是本浏览器的置顶编号（`uiStore.taskPinned`，存在 localStorage）——
 * 置顶是个人视图偏好，不是任务数据，所以不在这里读 store，由调用方传进来。
 */
export function sortTasks(
  tasks: readonly TaskSummary[],
  key: TaskSortKey,
  dir: 'asc' | 'desc',
  pinned: ReadonlySet<number> = NO_PINNED
): TaskSummary[] {
  return [...tasks].sort((a, b) => {
    const ap = pinned.has(a.number);
    const bp = pinned.has(b.number);
    if (ap !== bp) return ap ? -1 : 1;
    const r = compareTasks(a, b, key);
    return dir === 'asc' ? r : -r;
  });
}

/** 「这条最近什么时候动过」：Gitea 的更新时间优先，其次本地改字段的时间 */
export function timeOf(task: TaskSummary): number {
  const iso = task.giteaUpdatedAt || task.updatedAt;
  const ms = iso ? new Date(iso).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 绝对时间（悬停提示里给全）。
 *
 * formatter 建一次就够 —— `toLocaleString` 每次调用都新建一个 `Intl.DateTimeFormat`，
 * 那比 `.format()` 贵一个数量级。列表上千行时，一次全量渲染要建上千个。
 */
const ABS_TIME_FMT = new Intl.DateTimeFormat('zh-CN');
/** 「多久之前」里超过 30 天就显示日期 —— 选项跟 `toLocaleDateString('zh-CN')` 一致 */
const DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

export function absTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? ABS_TIME_FMT.format(d) : '';
}

/** 「多久之前」；取不到时间就是空串 */
export function relTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '';
  // 向下取整：30 秒算"刚刚"而不是"1 分钟前"（四舍五入会把半分钟报成一分钟）
  const min = Math.max(0, Math.floor(ms / 60000));
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return DATE_FMT.format(new Date(iso));
}

/** 变更类型 → 中文。tip 里一项一行 */
const GITEA_CHANGE_LABEL: Record<TaskGiteaChangeKind, string> = {
  created: '新建',
  title: '修改标题',
  body: '修改正文',
  labels: '修改标签',
  state: '开/关',
  assignees: '修改指派人',
  milestone: '修改里程碑',
  comments_added: '新增评论',
  comments_removed: '删除评论',
  other: '其他改动',
};

/** 「更新时间」的悬停提示：时间 · 人 · 操作类型；缺什么就省什么 */
export function updatedTip(task: TaskSummary): string {
  const iso = task.giteaUpdatedAt || task.updatedAt;
  const time = absTime(iso);
  const kinds = task.giteaChangeKinds;
  const who = task.giteaChangeActor.trim();
  const what = kinds.map((kind) => GITEA_CHANGE_LABEL[kind]).join('、');
  return [time, who, what].filter(Boolean).join(' · ');
}

/**
 * 搜索词命中一条任务吗。
 *
 * `#12` 认的是**整个编号**（搜 `#12` 不该命中 `#123`）；不带井号的按子串搜。
 * 搜的范围都是表上看得见 / 详情里摆着的东西：编号、标题、创建人、负责人、类型、维度、备注。
 */
export function taskMatches(task: TaskSummary, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const num = q.match(/^#(\d+)$/);
  if (num) return task.number === Number(num[1]);
  // 账号 id（Gitea 登录名）跟显示名同等命中：搜 `zhangsan` / `@zhangsan`
  // 都该找到「张三」的卡。带 `@` 的写法在提示里很常见，两种都认。
  const loginTerms = [
    task.authorLogin ?? '',
    ...(task.assigneeLogins ?? []),
  ].flatMap((login) => (login ? [login, `@${login}`] : []));
  const hay = [
    `#${task.number}`,
    task.title,
    task.author ?? '',
    task.assignees.join(' '),
    loginTerms.join(' '),
    task.labels.join(' '),
    dimensionText(task),
    task.note,
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

/**
 * 创建人 / 负责人的悬停提示：只显示账号 id（`@login`）。
 *
 * 卡面上已经有全名了，提示里再重复一遍是噪音；没有登录名
 * （老数据 / 已注销）时才退回显示名，免得提示是空的。
 */
export function personTip(name: string, login?: string): string {
  const id = (login ?? '').trim();
  return id ? `@${id}` : name;
}

/**
 * 维度过滤：`productions:P` 命中 `productions:P` 和它的子条目 `productions:P:P1.3`；
 * `'none'` 命中没有任何维度关联的；`'none:teams'` 命中该维度为空的。
 *
 * 路径用 `:` 连接，所以「前缀 + `:`」就是父子关系 —— 不靠代码里写数字的怪规矩。
 */
export function dimensionMatches(task: TaskSummary, filter: string): boolean {
  const dims = task.dimensions ?? {};
  if (filter === 'all') return true;
  if (filter === 'none') return dimensionValues(task).length === 0;
  const sep = filter.indexOf(':');
  const dim = sep === -1 ? filter : filter.slice(0, sep);
  const path = sep === -1 ? '' : filter.slice(sep + 1);
  const values = dims[dim] ?? [];
  if (path === '') {
    // 只写了维度名：该维度有任何值就命中
    return values.length > 0;
  }
  const leaf = path.split(':').pop() ?? path;
  return values.some((p) => {
    if (p.includes(':')) return p === path || p.startsWith(`${path}:`);
    // 迁移前的旧数据只存叶子代码（`P1.3`），按老口径认：
    // 等于叶子代码，或「父代码 + 数字」（选 P 命中 P1.3）
    if (p === leaf) return true;
    return p.startsWith(path) && /^\d/.test(p.slice(path.length));
  });
}

/** 任务在维度上的全部值（`productions:P:P1.3` 这样的扁平串） */
export function dimensionValues(task: TaskSummary): string[] {
  return Object.entries(task.dimensions ?? {})
    .flatMap(([dim, paths]) => paths.map((p) => `${dim}:${p}`));
}

/* ------------------------- 字段筛选 ------------------------- */

/** 「空值」在筛选里也是一个可选值（用不会和真实值撞的哨兵表示） */
export const FILTER_NONE = '__none__';

/**
 * 固定列。每个维度另外生成一列（`dim:<维度 key>`），不在这里写死 ——
 * 维度是 OKR.md `# dimensions` 里登记出来的，任务表跟着它长。
 *
 * 编号 / 标题 / 更新时间没有筛选项 —— 那几列靠搜索或排序。
 */
export const FILTER_FIELDS = [
  'labels',
  'status',
  'author',
  'assignee',
  'priority',
  'difficulty',
] as const;

export type StaticFilterField = (typeof FILTER_FIELDS)[number];

/** 维度列：`dim:<维度 key>`（用前缀，避免和固定列重名） */
export type DimensionFilterField = `dim:${string}`;

export type TaskFilterField = StaticFilterField | DimensionFilterField;

const DIM_FIELD_PREFIX = 'dim:';

/** 某个维度 key 对应的列 / 筛选器字段 */
export function dimensionField(key: string): DimensionFilterField {
  return `${DIM_FIELD_PREFIX}${key}`;
}

export function isDimensionField(field: string): field is DimensionFilterField {
  return field.startsWith(DIM_FIELD_PREFIX);
}

export function dimensionKeyOf(field: DimensionFilterField): string {
  return field.slice(DIM_FIELD_PREFIX.length);
}

/** 筛选状态：只存设置过的列；没设置 = 不筛 */
export type TaskFilters = Partial<Record<TaskFilterField, string[] | null>>;

/**
 * 任务表打开时的默认筛选：状态只看开放的三档（关闭默认不显示），其余列不筛。
 *
 * 默认值做成**显式的筛选条件**而不是一条看不见的规则 —— 三枚状态 chip 一亮，
 * 用户就能看出「现在筛着什么」，想加关闭再点一下即可。
 *
 * 用 TASK_WORKFLOW_STATUSES 派生而不是写死三档：以后加工作流状态，默认值自动跟上。
 * `null` = 不筛，`[]` = 一个都不显示。
 */
export function defaultTaskFilters(): TaskFilters {
  return { status: [...TASK_WORKFLOW_STATUSES] };
}

/** 每列在界面上叫什么（筛选按钮的 title、banner 里的汇总都用它） */
export const FILTER_FIELD_LABEL: Record<StaticFilterField, string> = {
  labels: '类型',
  priority: '优先级',
  difficulty: '难度',
  status: '状态',
  author: '创建人',
  assignee: '负责人',
};

/** 空值选项在界面上怎么称呼（不同列说法不同） */
const NONE_LABEL: Record<StaticFilterField, string> = {
  labels: '无',
  priority: '无',
  difficulty: '（无）',
  status: '（无）',
  author: '（无）',
  assignee: '（未指派）',
};

export interface TaskFilterOption {
  value: string;
  label: string;
}

/** 「无值」那一项。维度列自己拼全量条目时也要用它，别另写一份标签 */
export function noneFilterOption(field: TaskFilterField): TaskFilterOption {
  return {
    value: FILTER_NONE,
    label: isDimensionField(field) ? '无' : NONE_LABEL[field],
  };
}

/** 一条任务在某个**固定列**上的值（多值列给多个；空值给 FILTER_NONE） */
function filterValues(task: TaskSummary, field: StaticFilterField): string[] {
  switch (field) {
    case 'labels':
      return task.labels.length ? task.labels : [FILTER_NONE];
    case 'priority':
      return [task.priority ?? FILTER_NONE];
    case 'difficulty':
      return [task.difficulty ?? FILTER_NONE];
    case 'status':
      return [task.status];
    case 'author':
      return [task.author ?? FILTER_NONE];
    case 'assignee':
      // 一条任务可以指派给多个人：任一个命中就算
      return task.assignees.length ? task.assignees : [FILTER_NONE];
  }
}

/** 某个值在筛选面板里怎么显示 */
function optionLabel(field: StaticFilterField, value: string): string {
  if (value === FILTER_NONE) return NONE_LABEL[field];
  switch (field) {
    case 'priority':
      return PRIORITY_LABEL[value as TaskPriority];
    case 'difficulty':
      return DIFFICULTY_LABEL[value as TaskDifficulty];
    case 'status':
      return STATUS_LABEL[value as TaskStatus];
    default:
      return value;
  }
}

/** 固定顺序的列按业务顺序排，其余按中文序 */
function orderOptions(field: StaticFilterField, options: TaskFilterOption[]): TaskFilterOption[] {
  const fixed: readonly string[] | null =
    field === 'priority'
      ? TASK_PRIORITIES
      : field === 'difficulty'
        ? TASK_DIFFICULTIES
        : field === 'status'
          ? STATUS_OPTIONS
          : null;
  if (fixed) {
    const rank = new Map(fixed.map((v, i) => [v, i]));
    return [...options].sort((a, b) => {
      const ra = a.value === FILTER_NONE ? -1 : (rank.get(a.value) ?? 99);
      const rb = b.value === FILTER_NONE ? -1 : (rank.get(b.value) ?? 99);
      return ra - rb;
    });
  }
  // 类型列的「无」放在最后：它是兜底项，不该顶在真实标签前面。
  // 其余自由输入的列（创建人 / 负责人）保持「无」在前。
  const noneLast = field === 'labels';
  return [...options].sort((a, b) => {
    const an = a.value === FILTER_NONE;
    const bn = b.value === FILTER_NONE;
    if (an || bn) {
      if (an && bn) return 0;
      return (an ? 1 : -1) * (noneLast ? 1 : -1);
    }
    return a.label.localeCompare(b.label, 'zh-Hans-CN');
  });
}

/**
 * 某一列的候选项。
 *
 * 枚举列（优先级 / 难度 / 状态）**把整套档位都摆出来**：值有限、顺序固定，
 * 全部摊开比「数据里刚好出现过哪几个」好找，也不用先点开菜单。
 * 自由输入的列（类型 / 负责人）才只列数据里出现过的值 —— 那些值没有全集。
 * **维度列**列的是 `# dimensions` 里登记的条目（哪怕眼下没有任务挂在上面），
 * 一个维度一套选项，互不串。
 *
 * 空值只要出现过就给一项（优先级 / 难度可能整列都没填）。
 */
export function taskFilterOptions(
  tasks: readonly TaskSummary[],
  field: TaskFilterField,
  dimensions: readonly Dimension[] = []
): TaskFilterOption[] {
  if (isDimensionField(field)) {
    const key = dimensionKeyOf(field);
    const dim = dimensions.find((d) => d.key === key);
    if (!dim) return [];
    const options = dimensionFilterOptions(dim);
    if (tasks.some((t) => (t.dimensions?.[key] ?? []).length === 0)) {
      // 「无」放最后：它是兜底项，不该排在真实条目前面
      options.push(noneFilterOption(field));
    }
    return options;
  }

  const fixed: readonly string[] | null =
    field === 'priority'
      ? TASK_PRIORITIES
      : field === 'difficulty'
        ? TASK_DIFFICULTIES
        : field === 'status'
          ? STATUS_OPTIONS
          : null;

  if (fixed) {
    const options: TaskFilterOption[] = fixed.map((value) => ({
      value,
      label: optionLabel(field, value),
    }));
    const hasNone =
      field === 'priority'
        ? tasks.some((t) => t.priority === null)
        : field === 'difficulty'
          ? tasks.some((t) => t.difficulty === null)
          : false;
    // 优先级 / 类型 / 维度一样：「无」是兜底项，放最后。
    // 难度列目前整列隐藏，保持原来的位置也无所谓。
    if (hasNone) options.push(noneFilterOption(field));
    return options;
  }

  const seen = new Map<string, TaskFilterOption>();
  for (const task of tasks) {
    for (const value of filterValues(task, field)) {
      if (!seen.has(value)) seen.set(value, { value, label: optionLabel(field, value) });
    }
  }
  return orderOptions(field, [...seen.values()]);
}

/**
 * 一条任务是否通过所有列筛选。
 *
 * `null` = 这一列不筛；一个都不勾 = 什么都不显示。
 * 多值列（类型 / 维度）**任一所选值命中**即可；
 * 维度沿用「选父条目也命中子条目」的口径（见 dimensionMatches）。
 */
export function matchesTaskFilters(task: TaskSummary, filters: TaskFilters): boolean {
  for (const [field, selected] of Object.entries(filters) as [
    TaskFilterField,
    readonly string[] | null,
  ][]) {
    // null / 没设置 = 这列不筛；空数组 = 一个都不勾，一条都不过
    if (!selected) continue;
    if (selected.length === 0) return false;

    if (isDimensionField(field)) {
      const key = dimensionKeyOf(field);
      const values = task.dimensions?.[key] ?? [];
      const ok = selected.some((value) =>
        value === FILTER_NONE
          ? values.length === 0
          : dimensionMatches(task, `${key}:${value}`)
      );
      if (!ok) return false;
      continue;
    }

    const values = filterValues(task, field);
    if (!values.some((value) => selected.includes(value))) return false;
  }
  return true;
}

/** 搜索 + 字段筛选之后剩下的任务（任务表和顶栏的「显示 / 总数」共用一套口径） */
export function filterTasks(
  tasks: readonly TaskSummary[],
  query: string,
  filters: TaskFilters
): TaskSummary[] {
  return tasks.filter((task) => matchesTaskFilters(task, filters) && taskMatches(task, query));
}

/* ------------------------- 维度列 ------------------------- */

/**
 * 一个维度里，**列上能筛**的条目：全部在架条目（含嵌套子项）。
 *
 * 筛选项用「维度坐标」而不是「数据里出现过的值」—— 跟原来产品列一个口径。
 */
export function dimensionFilterOptions(dim: Dimension): TaskFilterOption[] {
  const out: TaskFilterOption[] = [];
  const walk = (item: DimensionItem): void => {
    if (!item.deleted) out.push({ value: item.pathKey, label: item.pathKey });
    for (const child of item.children) walk(child);
  };
  for (const item of dim.items) walk(item);
  return out;
}

/** 这一条任务在某个维度上的值（空值给 FILTER_NONE） */
export function dimensionFilterValues(task: TaskSummary, dimKey: string): string[] {
  const v = task.dimensions?.[dimKey] ?? [];
  return v.length ? v : [FILTER_NONE];
}
