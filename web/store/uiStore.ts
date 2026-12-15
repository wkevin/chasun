/**
 * 纯界面状态：缩略图开关、快捷键面板的开关、"数据信息"面板的开关、详情面板宽度。
 *
 * 刻意不进 treeStore —— 它跟树、跟 tab、跟选中都无关，混进去会让"这份状态
 * 要不要触发重排"变得没法一眼判断。但它确实被两个地方读写（画布自己，和
 * 快捷键），所以单独开一个 store，而不是各拿一个 useState 互不相认。
 */

import { create, type StateCreator } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { TaskFilterField, TaskFilters, TaskSortKey } from '../utils/tasks.ts';
import { FILTER_FIELDS, defaultTaskFilters, isDimensionField } from '../utils/tasks.ts';
import { currentBase, readViewFromUrl } from '../utils/viewUrl.ts';

/**
 * 顶栏那个切换开关：画布，还是任务表。
 *
 * 任务表是整页的（一张表要整宽才看得清），所以它不挤在画布旁边，
 * 而是和画布**二选一** —— 顶栏左侧那个分段开关就是干这个的。
 */
export type AppView = 'canvas' | 'tasks';

/** 任务表按哪一列、哪个方向排（刷新后保持，见下面的 `taskSort`） */
export interface TaskSort {
  key: TaskSortKey;
  dir: 'asc' | 'desc';
}

/** 默认按「更新」倒序：最近动过的活儿先看 */
export const TASK_SORT_DEFAULT: TaskSort = { key: 'updatedAt', dir: 'desc' };

export interface UiState {
  /** 当前看的是画布还是任务表 */
  view: AppView;
  /** 右下角缩略图 */
  showMinimap: boolean;
  /** 「?」打开的快捷键面板 */
  helpOpen: boolean;
  /** 顶栏那个表格图标打开的"数据信息"面板 */
  aboutOpen: boolean;
  /** 详情 / 编辑面板的宽度（px） */
  panelWidth: number;
  /** 左侧维度栏的宽度（px） */
  sidebarWidth: number;
  /**
   * 任务表的搜索词 + 字段筛选。
   *
   * 筛选按列存（`null` = 这列不筛，`[]` = 一个都不显示）。初始值来自
   * `defaultTaskFilters()`：状态只看开放三档，关闭默认不显示 —— 这个默认
   * 是**显式写在筛选器上的**（三枚 chip 高亮），不是一条看不见的隐藏规则。
   * 状态放在 store 里，是因为顶栏第二行的筛选器和表格本体要读同一份；
   * 右上角的「共 N 条」也算的是同一份。
   */
  taskQuery: string;
  taskFilters: TaskFilters;
  /**
   * 任务表的排序列 + 方向。
   *
   * 和搜索 / 筛选一样存在本浏览器（`localStorage`）：刷新一次表格不该
   * 把「我正按这个顺序看」也一起丢掉。
   */
  taskSort: TaskSort;
  /**
   * 任务表：**键盘停着的那一行**（j/k 移动的那条）。
   *
   * 为什么放在 store 里而不是 TaskListView 的 useState：这一条一变，
   * 父组件就会重渲染 —— 而任务上千条时，重渲染父组件意味着把上千行
   * 的 React 元素重新过一遍。放在 store 里，每一行自己订阅「我是不是被选中的
   * 那一条」，父组件就不用动，只有真正变了的那两行重画。
   */
  taskSelected: number | null;
  /** 任务表：详情开着的那一行（展开的那一条） */
  taskExpanded: number | null;
  /**
   * 「把光标送进评论框」的请求（`c` 每按一次加一）。
   *
   * 带上任务编号是必须的 —— 只记次数的话，之后点开别的详情，
   * 那个还留着的次数会让人一打开就被抢走焦点。
   */
  taskCommentFocus: { task: number; token: number } | null;
  /**
   * 任务表：**置顶的任务编号**。
   *
   * 这是**个人视图偏好**，不是任务本身的属性 —— 只存浏览器本地
   * （`localStorage`），不写服务器：否则一个人置顶，别人的任务表也跟着变。
   * 换浏览器 / 清缓存就没了，这正是想要的「各看各的」。
   */
  taskPinned: number[];
  toggleMinimap: () => void;
  setView: (view: AppView) => void;
  setTaskQuery: (q: string) => void;
  /** 整列替换这一列的选择（`null` = 不筛，`[]` = 一个都不显示） */
  setTaskFilter: (field: TaskFilterField, values: string[] | null) => void;
  setTaskSort: (sort: TaskSort) => void;
  setTaskSelected: (n: number | null) => void;
  setTaskExpanded: (n: number | null) => void;
  setTaskCommentFocus: (f: { task: number; token: number } | null) => void;
  /** 置顶 / 取消置顶一条任务（只改本地偏好，不碰服务器） */
  toggleTaskPinned: (n: number) => void;
  setHelpOpen: (open: boolean) => void;
  setAboutOpen: (open: boolean) => void;
  setPanelWidth: (w: number) => void;
  resetPanelWidth: () => void;
  setSidebarWidth: (w: number) => void;
  resetSidebarWidth: () => void;
}

/** 拖窄到比这还小，KR 正文就没法看了 */
export const PANEL_MIN = 280;
/** 再宽就盖过画布了 */
export const PANEL_MAX = 720;
/** 画布至少留这么宽，超出的部分面板吃不到（窗口窄的时候面板跟着收） */
const CANVAS_MIN = 340;

export const PANEL_WIDTH_DEFAULT = 360;
/** 侧栏的宽度下限：太窄名字放不下，也就没意义了 */
export const SIDEBAR_MIN = 160;
/** 侧栏的宽度上限：再宽就盖过画布了 */
export const SIDEBAR_MAX = 420;
export const SIDEBAR_WIDTH_DEFAULT = 286;

const clamp = (n: number) => Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(n)));
const clampSidebar = (n: number) => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(n)));

/**
 * 拖动过程中的实时钳制：除了固定上下限，还要给画布留够宽度。
 *
 * 上限跟**当前窗口**挂钩而不是写死 —— 窗口窄的时候 PANEL_MAX 会大于可用宽度，
 * 不看窗口就会把画布挤没。这条只在拖动时算（宽度存进 store 的永远是钳过的值）。
 */
export const clampPanelWidth = (n: number) => {
  const room = typeof window === 'undefined' ? PANEL_MAX : Math.max(PANEL_MIN, window.innerWidth - CANVAS_MIN);
  return clamp(Math.min(n, room));
};

/**
 * 本地设置的前缀：系统英文名是 **chasun**（chase sun，界面写「逐日」）。
 *
 * 旧的 `zori.*` / `okr.*` 键仍然按顺序读 —— 改了名不该把大家拖过的面板宽度、
 * 上次看的那一屏一起清掉；下一次写入就落到新键上。
 */
const STORAGE_PREFIX = 'chasun.';
const LEGACY_PREFIXES = ['zori.', 'okr.'];

function readSetting(key: string): string | null {
  try {
    const value = localStorage.getItem(STORAGE_PREFIX + key);
    if (value !== null) return value;
    for (const prefix of LEGACY_PREFIXES) {
      const legacy = localStorage.getItem(prefix + key);
      if (legacy !== null) return legacy;
    }
    return null;
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, value);
  } catch {
    /* 存不了就算了，本次会话内照样能用 */
  }
}

const STORAGE_KEY = 'panelWidth';
const VIEW_KEY = 'view';

/**
 * 打开时看哪一屏：**地址栏优先**（`/task` 分享出去就得落到任务表），
 * 地址栏里没有视图段（老链接、根路径）才回退到上次看的那屏。
 */
function loadView(): AppView {
  if (typeof window !== 'undefined') {
    const fromUrl = readViewFromUrl(window.location.pathname, currentBase());
    if (fromUrl) return fromUrl;
  }
  return readSetting(VIEW_KEY) === 'tasks' ? 'tasks' : 'canvas';
}

const SIDEBAR_WIDTH_KEY = 'sidebarWidth';

/** 上次拖的宽度；读不到（隐私模式 / 坏值）就用默认值，不让界面开不起来 */
function loadPanelWidth(): number {
  const raw = readSetting(STORAGE_KEY);
  if (raw === null) return PANEL_WIDTH_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n) : PANEL_WIDTH_DEFAULT;
}

/** 上次拖的侧栏宽度；读不到（隐私模式 / 坏值）就用默认值 */
function loadSidebarWidth(): number {
  const raw = readSetting(SIDEBAR_WIDTH_KEY);
  if (raw === null) return SIDEBAR_WIDTH_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) ? clampSidebar(n) : SIDEBAR_WIDTH_DEFAULT;
}

const PINNED_KEY = 'pinnedTasks';

/**
 * 本浏览器置顶的任务编号。
 *
 * 坏值（手改过 / 旧格式）当没置顶：一条任务都不该因为读不懂存储而消失。
 * 去重 + 只留正整数，跟任务编号的口径一致。
 */
function loadPinned(): number[] {
  const raw = readSetting(PINNED_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter((n): n is number => Number.isInteger(n) && n > 0)
      ),
    ];
  } catch {
    return [];
  }
}

/* --------------------- 任务表的搜索 / 筛选 / 排序（刷新后保持） --------------------- */

const TASK_QUERY_KEY = 'taskQuery';
const TASK_FILTERS_KEY = 'taskFilters';
const TASK_SORT_KEY = 'taskSort';

/** 固定列的白名单：存下来的筛选里，不认识的列（老版本 / 手改）一律丢掉 */
const STATIC_FILTER_FIELDS = new Set<string>(FILTER_FIELDS);

/**
 * 上次的搜索词。
 *
 * 搜索词只是个字符串，原样读回来；读不到就是空（不筛）。
 */
function loadTaskQuery(): string {
  return readSetting(TASK_QUERY_KEY) ?? '';
}

/**
 * 上次的列筛选。
 *
 * 只认当前存在的列（固定列 + `dim:` 维度列）：**读不懂的列直接丢掉**，
 * 不能让它留在状态里 —— 一条看不见的筛选条件会把整张表筛空，
 * 人只会以为「数据没了」。坏值 / 旧格式退回默认（状态只看开放三档）。
 *
 * 维度列这里没法校验（树还没加载，不知道现在有哪些维度），
 * 由任务表在树到了之后清掉已经不存在的那几列（见 TaskListView 的 prune）。
 */
function loadTaskFilters(): TaskFilters {
  const raw = readSetting(TASK_FILTERS_KEY);
  if (raw === null) return defaultTaskFilters();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaultTaskFilters();
    }
    const out: TaskFilters = {};
    for (const [field, values] of Object.entries(parsed)) {
      if (!STATIC_FILTER_FIELDS.has(field) && !isDimensionField(field)) continue;
      if (values === null) out[field as TaskFilterField] = null;
      else if (Array.isArray(values) && values.every((v) => typeof v === 'string')) {
        out[field as TaskFilterField] = values;
      }
    }
    return out;
  } catch {
    return defaultTaskFilters();
  }
}

/**
 * 上次的排序。
 *
 * 除了筛选列，`title` / `okr` / `updatedAt` 这几个「能排但没有筛选器」的列
 * 也要认 —— 直接按 TaskSortKey 的完整清单判断，再加维度列（`dim:`）。
 */
const SORT_KEYS = new Set<string>([
  'number',
  'title',
  'okr',
  'labels',
  'status',
  'author',
  'assignee',
  'priority',
  'difficulty',
  'updatedAt',
]);

function loadTaskSort(): TaskSort {
  const raw = readSetting(TASK_SORT_KEY);
  if (raw === null) return { ...TASK_SORT_DEFAULT };
  try {
    const parsed = JSON.parse(raw) as { key?: unknown; dir?: unknown };
    if (!parsed || typeof parsed !== 'object') return { ...TASK_SORT_DEFAULT };
    const { key, dir } = parsed;
    const validKey =
      typeof key === 'string' && (SORT_KEYS.has(key) || key.startsWith('dim:'));
    if (!validKey || (dir !== 'asc' && dir !== 'desc')) return { ...TASK_SORT_DEFAULT };
    return { key: key as TaskSortKey, dir };
  } catch {
    return { ...TASK_SORT_DEFAULT };
  }
}

/**
 * `subscribeWithSelector`：让订阅者能「只听自己关心的那一部分」。
 *
 * 任务表上千行时，每一行都要知道「我是不是被选中的那一条」。用普通的
 * `useStore(sel)` 的话，一次选中变化会把**上千个**订阅者都叫醒一遍
 * （每个都要跑一遍选择器 + 触发 React 的检查），一次按键十几毫秒就没了。
 *
 * 有了这个中间件，每一行可以只订阅「跟我有关的变化」：选中从 A 挪到 B 时，
 * 只有 A 和 B 两行被叫醒，其余的行连选择器都不用跑。键盘上下扫就变成 O(1)。
 */
const uiCreator: StateCreator<UiState> = (set) => ({
  view: loadView(),
  showMinimap: true,
  helpOpen: false,
  aboutOpen: false,
  panelWidth: loadPanelWidth(),
  sidebarWidth: loadSidebarWidth(),
  taskQuery: loadTaskQuery(),
  taskFilters: loadTaskFilters(),
  taskSort: loadTaskSort(),
  taskSelected: null,
  taskExpanded: null,
  taskCommentFocus: null,
  taskPinned: loadPinned(),
  toggleMinimap: () => set((s) => ({ showMinimap: !s.showMinimap })),
  setView: (view) => {
    set({ view });
    writeSetting(VIEW_KEY, view);
  },
  setTaskQuery: (taskQuery) => {
    set({ taskQuery });
    writeSetting(TASK_QUERY_KEY, taskQuery);
  },
  setTaskFilter: (field, values) =>
    set((s) => {
      const taskFilters = { ...s.taskFilters, [field]: values };
      writeSetting(TASK_FILTERS_KEY, JSON.stringify(taskFilters));
      return { taskFilters };
    }),
  setTaskSort: (taskSort) => {
    set({ taskSort });
    writeSetting(TASK_SORT_KEY, JSON.stringify(taskSort));
  },
  setTaskSelected: (taskSelected) => set({ taskSelected }),
  setTaskExpanded: (taskExpanded) => set({ taskExpanded }),
  setTaskCommentFocus: (taskCommentFocus) => set({ taskCommentFocus }),
  toggleTaskPinned: (n) => {
    const cur = useUiStore.getState().taskPinned;
    const next = cur.includes(n) ? cur.filter((x) => x !== n) : [...cur, n];
    set({ taskPinned: next });
    writeSetting(PINNED_KEY, JSON.stringify(next));
  },
  setHelpOpen: (open) => set({ helpOpen: open }),
  setAboutOpen: (open) => set({ aboutOpen: open }),
  setPanelWidth: (w) => {
    const next = clamp(w);
    set({ panelWidth: next });
    // 存的不是"这次拖到哪"，而是钳过的结果：下次开界面拿到的一定是合法宽度
    writeSetting(STORAGE_KEY, String(next));
  },
  resetPanelWidth: () => useUiStore.getState().setPanelWidth(PANEL_WIDTH_DEFAULT),
  setSidebarWidth: (w) => {
    const next = clampSidebar(w);
    set({ sidebarWidth: next });
    writeSetting(SIDEBAR_WIDTH_KEY, String(next));
  },
  resetSidebarWidth: () => useUiStore.getState().setSidebarWidth(SIDEBAR_WIDTH_DEFAULT),
});

export const useUiStore = create<UiState>()(subscribeWithSelector(uiCreator));
