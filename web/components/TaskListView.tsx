/**
 * 任务列表：Gitea issue 拉进本地 SQLite 后的一张表。
 *
 * ## 跟画布的关系
 *
 * 画布是"软件视角"的树，这一屏是"活儿视角"的表 —— 一条 issue 一行，
 * 带着本地补的字段（维度 / 优先级 / 难度 / 状态）。顶栏那个分段开关在
 * 两屏之间切（见 uiStore 的 `view`），这一屏要整宽，所以不跟画布并排。
 *
 * ## 哪些字段能改
 *
 * **Gitea 同步来的不改**（标题、开/关、标签、指派人…）—— 那是别人的服务器上的
 * 事实，改了也会被下一次同步盖掉。能改的是本地补的那几个：
 * 维度 / 优先级 / 难度 / 状态 / 置顶 / 备注。
 *   - 优先级 / 难度 / 状态：可以「回到自动」，按 Gitea 标签重新推；
 *   - 维度：**只能手工勾选**（选项来自 OKR.md 的 `# dimensions` 段，**每个维度单独一列**），
 *     不做自动推导 —— 一条 issue 挂在哪个条目上是人的判断。
 *   - 置顶：详情底部的开关，切了就永远排最前。**只存本浏览器**
 *     （localStorage，`uiStore.taskPinned`），不写服务器 —— 各人的置顶互不影响。
 *
 * `closed` 不给手工设：关闭以 Gitea 为准（见 shared/tasks.ts）。
 *
 * 本地补的「备注」（`task.note`）暂时**不在界面上出现**：写权限还没设计好，
 * 先不让人写 —— 字段和接口都还在，等权限管理做完再接回来。
 *
 * ## 能不能改
 *
 * 跟画布的编辑不一样 —— 这里**不看构建期开关**（画布的编辑入口由服务器的 `canEdit` 决定，
 * 是为了不让线上的产物带一个能改 OKR.md 的入口）。任务表写的是**自己的本地库**，
 * 不碰 OKR.md，所以只看服务器只读开关：`READONLY=1` 时全部只读。
 */

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  PatchTaskBody,
  TaskOkrRef,
  TaskPriority,
} from '../../shared/tasks.ts';
import {
  TASK_PRIORITIES,
  TASK_WORKFLOW_STATUSES,
} from '../../shared/tasks.ts';
import { useTaskStore } from '../store/taskStore.ts';
import { useTreeStore } from '../store/treeStore.ts';
import { TASK_SORT_DEFAULT, useUiStore } from '../store/uiStore.ts';
import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  dimensionKeyOf,
  filterTasks,
  isDimensionField,
  relTime,
  sortTasks,
  type TaskFilterField,
  type TaskSortKey,
} from '../utils/tasks.ts';
import { TaskFieldMenu, type FieldMenuOption } from './TaskFieldMenu.tsx';
import { SHOW_DIFFICULTY, TaskRow, releaseRowObserver } from './TaskRow.tsx';
import './TaskListView.css';

/* ------------------------- 小零件 ------------------------- */

function SortTh({
  label,
  sortKey,
  sort,
  onSort,
  className,
}: {
  label: string;
  sortKey: TaskSortKey;
  sort: { key: TaskSortKey; dir: 'asc' | 'desc' };
  onSort: (key: TaskSortKey) => void;
  className?: string;
}) {
  const active = sort.key === sortKey;
  return (
    <th
      className={className}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button className={`task-sort${active ? ' is-active' : ''}`} onClick={() => onSort(sortKey)}>
        {label}
        <span className="task-sort-arrow" aria-hidden="true">
          {active ? (sort.dir === 'asc' ? '↑' : '↓') : ''}
        </span>
      </button>
    </th>
  );
}


/* ------------------------- 键盘下拉（状态 / 优先级） ------------------------- */

/**
 * 键盘下拉里能选的项。
 *
 * 状态：就是工作流的那几档（开发中 / 挂起 / 阻塞…）。
 * 优先级：多一个空档 —— 原生下拉里第一项是空白，选它 = 不设（跟表格里的下拉一致）。
 */
const FIELD_OPTIONS: Record<'status' | 'priority', FieldMenuOption[]> = {
  status: TASK_WORKFLOW_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] })),
  priority: [
    { value: '', label: '不设' },
    ...TASK_PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] })),
  ],
};

/**
 * `Shift+Esc`：把搜索词和所有列筛选一起清掉。
 *
 * 清成 `null`（不限）而不是 `defaultTaskFilters()`（默认藏起已关闭）——
 * 这个键的意思是「把我看乱的那堆条件全撤掉」，所以状态也会连「已关闭」一起放出来；
 * 不是「恢复出厂设置」。要回到默认的开放三档，重新点状态那几枚 chip 即可。
 */
function clearTaskQueryAndFilters(): void {
  const ui = useUiStore.getState();
  ui.setTaskQuery('');
  // 固定列 + 各维度列：把当前设置过的全清掉
  for (const field of Object.keys(ui.taskFilters) as TaskFilterField[]) {
    ui.setTaskFilter(field, null);
  }
}

/* ------------------------- 主体 ------------------------- */

export function TaskListView() {
  const tasks = useTaskStore((s) => s.tasks);
  const meta = useTaskStore((s) => s.meta);
  const loading = useTaskStore((s) => s.loading);
  const error = useTaskStore((s) => s.error);
  const loaded = useTaskStore((s) => s.loaded);
  const load = useTaskStore((s) => s.load);
  const patch = useTaskStore((s) => s.patch);

  const tree = useTreeStore((s) => s.tree);
  /** 服务器没开 OKR 视图时，「OKR」列没有意义（引用来自那棵树）—— 整列不画 */
  const okrEnabled = useTreeStore((s) => s.okrEnabled);
  const serverReadOnly = useTreeStore((s) => s.serverReadOnly);
  const pushToast = useTreeStore((s) => s.pushToast);
  const setView = useUiStore((s) => s.setView);

  // 搜索词在顶栏第一行，列头筛选在各列的表头上 —— 状态都收在 uiStore
  const query = useUiStore((s) => s.taskQuery);
  const filters = useUiStore((s) => s.taskFilters);
  /**
   * 筛选 / 排序用**延迟一拍**的搜索词。
   *
   * 输入框立刻响应（它自己还是受控的），重的部分让路：打字的时候表格先按上一个
   * 词渲染，等这一轮输完再跟上。任务上千条时，全量过滤 + 排序 + 重画是能感觉到的。
   */
  const deferredQuery = useDeferredValue(query);
  // 排序收在 uiStore：跟搜索 / 筛选一样刷新后保持（默认「更新」倒序）
  const sort = useUiStore((s) => s.taskSort);
  const setSort = useUiStore((s) => s.setTaskSort);
  /**
   * 「选中哪一行」「详情开着哪一行」在 **uiStore** 里，不在这里 ——
   * 它们每一变都要重画行，放在这里就是重画整张表（上千行）。
   * 每一行自己订阅自己那份（见 TaskRow.tsx），这里只在键盘操作时**读**它们：
   * `useUiStore.getState()` 读的是最新值，又不会让这个组件重渲染。
   */
  const setSelected = useUiStore((s) => s.setTaskSelected);
  const setExpanded = useUiStore((s) => s.setTaskExpanded);
  const setCommentFocus = useUiStore((s) => s.setTaskCommentFocus);
  /**
   * 置顶是**本浏览器的个人偏好**（存 localStorage，不写服务器）——
   * 订阅在这里是为了排序：置顶一变，列表顺序跟着变。
   */
  const taskPinned = useUiStore((s) => s.taskPinned);
  const toggleTaskPinned = useUiStore((s) => s.toggleTaskPinned);
  const pinnedSet = useMemo(() => new Set(taskPinned), [taskPinned]);
  /**
   * 键盘打开的下拉菜单（`s` / `p`）。
   *
   * 位置存的是**开的那一刻**的坐标：菜单是 fixed 定位的，表格一滚它就跟不上了
   * —— 干脆一滚就关掉（跟 TaskBar 里那个筛选下拉一个做法）。
   */
  const [fieldMenu, setFieldMenu] = useState<{
    field: 'status' | 'priority';
    task: number;
    active: number;
    left: number;
    top: number;
    minWidth: number;
  } | null>(null);
  const rowRefs = useRef(new Map<number, HTMLTableRowElement>());

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  // 这一屏拆掉（切到画布）时把行可见性的观察器放掉 ——
  // 不然它还攥着已经拆掉的表格 DOM。
  useEffect(() => releaseRowObserver, []);

  const canEdit = !serverReadOnly;

  const dimensions = useMemo(() => tree?.dimensions ?? [], [tree]);

  const visible = useMemo(() => {
    const filtered = filterTasks(tasks, deferredQuery, filters);
    return sortTasks(filtered, sort.key, sort.dir, pinnedSet);
  }, [tasks, filters, deferredQuery, sort, pinnedSet]);

  const toggleSort = (key: TaskSortKey) =>
    setSort(
      sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }
    );

  /**
   * 树到了之后，把**已经不存在的维度**从筛选 / 排序里清掉。
   *
   * 读存储的时候不知道现在有哪些维度（树还没加载），所以维度列只能到这里再校验：
   * 维度在 OKR.md 里改名 / 删掉之后，旧筛选会一条都不匹配 —— 表莫名其妙空了，
   * 人只会以为「数据没了」。清掉时顺手写回存储，下次打开就是干净的。
   */
  useEffect(() => {
    if (!tree) return;
    const keys = new Set(dimensions.map((d) => d.key));
    const ui = useUiStore.getState();
    const gone = (Object.keys(ui.taskFilters) as TaskFilterField[]).filter(
      (field) => isDimensionField(field) && !keys.has(dimensionKeyOf(field))
    );
    for (const field of gone) ui.setTaskFilter(field, null);
    if (isDimensionField(ui.taskSort.key) && !keys.has(dimensionKeyOf(ui.taskSort.key))) {
      ui.setTaskSort(TASK_SORT_DEFAULT);
    }
  }, [tree, dimensions]);

  /**
   * OKR 列被藏起来时，别让表格还按一个看不见的列排序 ——
   * 否则行序变了，人却找不到是哪一列在起作用。
   */
  useEffect(() => {
    if (okrEnabled) return;
    const ui = useUiStore.getState();
    if (ui.taskSort.key === 'okr') ui.setTaskSort(TASK_SORT_DEFAULT);
  }, [okrEnabled]);

  // 选中的那条被筛掉 / 换排序之后不在了：清掉选中，别让 j/k 从一个看不见的
  // 位置开始数（下一次按键会落到第一条 / 最后一条）。
  // 读的是 store 里的最新值（这里不订阅，所以不会因为选中变化而重渲染）。
  useEffect(() => {
    const selected = useUiStore.getState().taskSelected;
    if (selected !== null && !visible.some((t) => t.number === selected)) setSelected(null);
  }, [visible, setSelected]);

  /**
   * 下面这几个回调**必须稳定**（useCallback）——
   * 它们会作为 props 传给每一行的 `TaskRow`，而那一行是 memo 化的：
   * 回调一变，所有行的 props 就都变了，memo 就白做了。
   */
  const patchTask = useCallback(
    (number: number, body: PatchTaskBody) => {
      void patch(number, body).catch((err: Error) => pushToast('error', `保存失败：${err.message}`));
    },
    [patch, pushToast]
  );

  /** 键盘下拉里选定了：写回本地库（跟表格里那个下拉改的是同一个字段） */
  const applyField = useCallback(
    (number: number, field: 'status' | 'priority', value: string) => {
      if (field === 'status') {
        patchTask(number, { status: value as (typeof TASK_WORKFLOW_STATUSES)[number] });
      } else {
        patchTask(number, { priority: value ? (value as TaskPriority) : null });
      }
    },
    [patchTask]
  );

  /**
   * 跳到 OKR.md 里的那张卡（OKR 列上那个小标签点一下也是它）。
   *
   * 树从 store 里现取（不把 `tree` 放进依赖）：树一变回调就变、每一行都得重画。
   */
  const jumpToCard = useCallback(
    (ref: TaskOkrRef) => {
      // OKR 视图被关掉时（没有 OKR.md / OKR_ENABLE=0）不离开任务表
      if (!useTreeStore.getState().okrEnabled) {
        pushToast('info', '这台服务器没有启用 OKR 视图');
        return;
      }
      const node = ref.nodeId ? useTreeStore.getState().tree?.nodes[ref.nodeId] : undefined;
      if (!node) {
        pushToast('info', `「${ref.label}」已经不在画布上了`);
        return;
      }
      useTreeStore.getState().focusCard(ref.nodeId!);
      setView('canvas');
    },
    [pushToast, setView]
  );

  /** 选中某一行 */
  const onSelect = useCallback((number: number) => setSelected(number), [setSelected]);

  /** 开 / 收详情（鼠标点开的那一行不该顺手把评论框的焦点抢走） */
  const onToggleDetail = useCallback(
    (number: number) => {
      const cur = useUiStore.getState().taskExpanded;
      setExpanded(cur === number ? null : number);
      setCommentFocus(null);
    },
    [setExpanded, setCommentFocus]
  );

  /** 登记行的 DOM：键盘滚动要靠它定位（也省掉每次重渲染的 ref 拆装） */
  const registerRow = useCallback((number: number, el: HTMLTableRowElement | null) => {
    if (el) rowRefs.current.set(number, el);
    else rowRefs.current.delete(number);
  }, []);

  /**
   * 键盘下拉开着的时候，点外面 / 滚一下 / 窗口变了 → 关掉。
   *
   * 滚一下必须关：菜单是 fixed 定位的，坐标是**开的那一刻**算的，
   * 表格一滚它就留在原地不对着那一格了。
   */
  useEffect(() => {
    if (!fieldMenu) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('.task-field-menu')) return;
      setFieldMenu(null);
    };
    const onMove = () => setFieldMenu(null);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [fieldMenu]);

  /**
   * 任务表的键盘：j/k（或 ↑↓）选行（到头绕回另一头）、Home / End 到头、PgUp / PgDn 翻一屏、
   * Space / Shift+Space 翻详情正文（正文有滚动条时）、
   * d / Enter 开详情、c 去写评论、i / v 去 Gitea（issue）、
   * o / r 跳到关联的 OKR、s / p 开状态 / 优先级的下拉、t 置顶 / 取消置顶、
   * Shift+Esc 清空搜索和筛选、Esc 离开输入。
   *
   * 跟画布的 Shortcuts 分开：那一套挂在画布内部（方向键要知道哪些卡真画出来了），
   * 这一屏没有画布；而且两屏本来就是二选一，不会同时抢键。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 输入法组字中：Enter / 方向键是给输入法的
      if (e.isComposing) return;

      // 「选中哪一行」「详情开着哪一行」在 store 里 —— 这里读最新值，
      // 但**不订阅**：订阅了就会让这个组件跟着重渲染（上千行）。
      const ui = useUiStore.getState();
      const { taskSelected: selected, taskExpanded: expanded } = ui;

      // 浮层（快捷键表 / 数据信息）开着时它独占键盘。
      // 快捷键表现在两屏都有了（挂在 App 上），所以这一屏也得让开。
      if (ui.aboutOpen || ui.helpOpen) return;

      // ⌘/Ctrl/Alt 组合留给浏览器（复制、刷新、前进…）
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const el = e.target;
      /** 打字的地方：键得留给它们（j/k/e/o/v 得能正常写进评论和搜索框） */
      const inField =
        el instanceof HTMLElement &&
        el.closest('input, textarea, [contenteditable]') !== null;
      /**
       * 下拉（状态 / 优先级）：**方向键留给它**（原生 select 用方向键换值，
       * 这是最顺手的），但字母键仍然归我们 —— 否则按 `p` 跳到优先级下拉时，
       * 那个 `p` 会被下拉吃掉（浏览器拿它做「按首字母跳选项」），人看着像没反应。
       */
      const inSelect = el instanceof HTMLElement && el.closest('select') !== null;

      // 在输入框里打字时不劫持。Esc 照旧交还键盘（从写评论里跳出来）。
      // 搜索框是例外：`Shift+Esc` 在那儿也能清掉搜索和筛选 ——
      // 「搜乱了想重来」的时候，多半人还在框里，不该先 Esc 出来再按一次。
      if (inField) {
        if (
          e.key === 'Escape' &&
          e.shiftKey &&
          el instanceof HTMLElement &&
          el.closest('.input-search')
        ) {
          e.preventDefault();
          clearTaskQueryAndFilters();
          return;
        }
        if (e.key === 'Escape' && !e.defaultPrevented) (el as HTMLElement).blur();
        return;
      }

      /**
       * 菜单开着的时候键盘归它：方向键上下、Enter 选中退出、
       * 再按一次 `s` / `p`（或别的键）直接退出，不改值。
       */
      if (fieldMenu) {
        e.preventDefault();
        const options = FIELD_OPTIONS[fieldMenu.field];
        if (e.key === 'ArrowDown') {
          setFieldMenu({ ...fieldMenu, active: (fieldMenu.active + 1) % options.length });
          return;
        }
        if (e.key === 'ArrowUp') {
          setFieldMenu({
            ...fieldMenu,
            active: (fieldMenu.active - 1 + options.length) % options.length,
          });
          return;
        }
        if (e.key === 'Enter') {
          const opt = options[fieldMenu.active];
          setFieldMenu(null);
          if (opt) applyField(fieldMenu.task, fieldMenu.field, opt.value);
          return;
        }
        // Esc / 再按一次 s/p / 别的键：直接退出，不改值
        setFieldMenu(null);
        return;
      }

      // Esc：焦点在下拉里 → 交还键盘；不在输入框里 → 收起详情。
      // 已经被控件自己处理过的（@ 下拉、任务搜索框）不再抢一次 ——
      // 那里 Esc 的意思只是关下拉 / 离开框，不该顺手把详情也关了。
      if (e.key === 'Escape') {
        if (inSelect) {
          if (!e.defaultPrevented) (el as HTMLElement).blur();
          return;
        }
        // Shift+Esc：搜索词 + 所有列筛选一起清掉（鼠标点 chip 之外的另一条路）
        if (e.shiftKey) {
          e.preventDefault();
          clearTaskQueryAndFilters();
          return;
        }
        if (expanded !== null) {
          setExpanded(null);
          setCommentFocus(null);
          e.preventDefault();
        }
        return;
      }

      // 下面几个键都作用在「键盘停着的那条」；还没选就落到第一条
      const target = visible.find((t) => t.number === selected) ?? visible[0];

      switch (e.key) {
        case 'j':
        case 'J':
        case 'k':
        case 'K':
        case 'ArrowDown':
        case 'ArrowUp': {
          // 原生下拉里焦点在它自己身上时，方向键是它换值的，不抢
          if (inSelect && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
          if (visible.length === 0) return;
          e.preventDefault(); // 方向键默认会滚页面
          const dir = e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown' ? 1 : -1;
          const i = selected === null ? -1 : visible.findIndex((t) => t.number === selected);
          // 到头就绕回另一头：还没选时 ↑ 落到最末一条，再 ↓ 就该回到第一条；
          // 同理在最后一条按 j 回到开头、在第一条按 k 落到末尾。
          const next =
            i < 0
              ? dir > 0
                ? 0
                : visible.length - 1
              : (i + dir + visible.length) % visible.length;
          const nextNumber = visible[next].number;
          setSelected(nextNumber);
          // 详情开着的时候，上下扫到哪条就跟着看哪条 —— 不关掉，也不再多开一个。
          // 详情关着时选中就只是选中，不顺手打开（那是 d / Enter 的事）。
          setExpanded(expanded === null ? null : nextNumber);
          setCommentFocus(null);
          return;
        }

        // Home / End：直接到头。千条 issue 时，j/k 一路按到末行要几百下。
        case 'Home':
        case 'End': {
          // 焦点在原生下拉里时 Home/End 是它跳选项的，不抢
          if (inSelect || visible.length === 0) return;
          e.preventDefault(); // Home/End 默认会滚页面
          const nextNumber =
            e.key === 'Home' ? visible[0].number : visible[visible.length - 1].number;
          setSelected(nextNumber);
          setExpanded(expanded === null ? null : nextNumber);
          setCommentFocus(null);
          return;
        }

        // PgUp / PgDn：选中行翻一屏（一屏几行 = 容器高 ÷ 行高，少一行留重叠）。
        // 不是滚动表格：这里跟 j/k 一样是「移动选中」，翻到哪条详情就跟着看哪条。
        case 'PageDown':
        case 'PageUp': {
          // 同理：下拉里的 PgUp/PgDn 归它自己
          if (inSelect || visible.length === 0) return;
          e.preventDefault();
          const wrap = document.querySelector<HTMLElement>('.task-table-wrap');
          const rowEl = rowRefs.current.get(selected ?? visible[0].number);
          const rowH = rowEl?.getBoundingClientRect().height ?? 0;
          // 量不出行高（行还没登记 / 不在视野）就按 10 行算，总比不动强
          const step = wrap && rowH > 0 ? Math.max(1, Math.floor(wrap.clientHeight / rowH) - 1) : 10;
          const delta = e.key === 'PageDown' ? step : -step;
          const i = selected === null ? -1 : visible.findIndex((t) => t.number === selected);
          const base = i < 0 ? (delta > 0 ? -1 : visible.length) : i;
          const next = Math.min(visible.length - 1, Math.max(0, base + delta));
          const nextNumber = visible[next].number;
          setSelected(nextNumber);
          setExpanded(expanded === null ? null : nextNumber);
          setCommentFocus(null);
          return;
        }

        // 空格 / Shift+空格：翻详情里的**正文**（正文比卡片高、有滚动条时）。
        // 跟画布详情面板的 PgUp / PgDn 一个道理：焦点不在那个滚动容器里，
        // 浏览器默认滚的是文档，而文档不滚 —— 这个键就等于没按。
        // 所以自己找到正文卡的内容区滚；正文装得下、或焦点在按钮 / 下拉上时
        // 不抢（空格在那儿是「点按钮 / 开下拉」的意思）。
        case ' ':
        case 'Spacebar': {
          if (inSelect) return;
          if (
            el instanceof HTMLElement &&
            el.closest('button, [role="button"], summary, label, a')
          ) {
            return;
          }
          // 只翻**展开着的那一条**的正文，别去碰别处（窄屏时正文卡是 display:none，
          // 量不出高度，自然也就不会拦这个键）
          const detailRow =
            expanded !== null ? rowRefs.current.get(expanded)?.nextElementSibling : null;
          const body = detailRow?.querySelector<HTMLElement>('.task-detail-main .task-card-body');
          if (!body) return;
          const max = body.scrollHeight - body.clientHeight;
          if (max <= 1) return; // 没滚动条：交给浏览器
          const step = body.clientHeight * 0.9; // 留一点重叠，别翻断一行
          const next = e.shiftKey
            ? Math.max(0, body.scrollTop - step)
            : Math.min(max, body.scrollTop + step);
          // 已经在头 / 尾：不拦，浏览器爱滚哪儿滚哪儿
          if (Math.abs(next - body.scrollTop) < 1) return;
          e.preventDefault();
          body.scrollTo({ top: next, behavior: 'smooth' });
          return;
        }

        // d = detail：开 / 收详情（再按一次关闭）
        case 'd':
        case 'D':
          if (!target) return;
          e.preventDefault();
          setSelected(target.number);
          setExpanded(expanded === target.number ? null : target.number);
          setCommentFocus(null);
          return;

        // Enter：d 的别名（Enter 最顺手，跟画布上「Enter 开详情」也对得上）。
        // 但焦点在按钮 / 链接 / 下拉上时 Enter 是它们自己的动作（点按钮、开下拉），
        // 不能抢 —— 否则点完筛选 chip 顺手按一下 Enter，详情也跟着弹出来。
        case 'Enter': {
          if (!target || inSelect) return;
          if (
            el instanceof HTMLElement &&
            el.closest('button, a, summary, [role="button"], [role="menuitem"]')
          ) {
            return;
          }
          e.preventDefault();
          setSelected(target.number);
          setExpanded(expanded === target.number ? null : target.number);
          setCommentFocus(null);
          return;
        }

        // c = comment：开详情并把光标送进评论框
        case 'c':
        case 'C':
          if (!target) return;
          e.preventDefault();
          setSelected(target.number);
          setExpanded(target.number);
          const focus = useUiStore.getState().taskCommentFocus;
          setCommentFocus({ task: target.number, token: (focus?.token ?? 0) + 1 });
          return;

        // t = Top：置顶 / 取消置顶这条任务（再按一次取消，把它钉在列表最前）。
        // 置顶只改本浏览器的个人偏好（store 里读最新值切换），服务器只读时也能按。
        // p / P 都留给「优先级」下拉，不占。
        case 't':
        case 'T': {
          if (!target) return;
          e.preventDefault();
          setSelected(target.number);
          toggleTaskPinned(target.number);
          return;
        }

        // i / v = issue / view：在 Gitea 上打开这条 issue。
        // 两个键都收：`i` 是 issue 的首字母，`v` 是「看原文」——
        // 有人从浏览器的「查看源码 / 打开原页」习惯里按 v，两个都留着不冲突。
        case 'i':
        case 'I':
        case 'v':
        case 'V':
          if (!target) return;
          e.preventDefault();
          setSelected(target.number);
          window.open(target.htmlUrl, '_blank', 'noopener,noreferrer');
          return;

        // o / r = okr / 关联：跳到这条任务关联的那张 OKR 卡片。
        // 一条任务可能关联好几处（几张卡 / 几个维度条目），取第一个**能跳的**
        // （卡引用才有 nodeId；维度条目跳不了）。一个都没关联 → 什么都不做。
        // 两个键都收：`o` 是 OKR，`r` 是「关联」（relation）—— 各人记法不同。
        // 注意 `g r` 是全局的「提需求」，只有先按过 g 才归它；单按 r 是这里。
        case 'o':
        case 'O':
        case 'r':
        case 'R': {
          if (!target) return;
          const ref = target.okrRefs.find((r) => r.kind === 'kr' && r.nodeId);
          if (!ref) return;
          e.preventDefault();
          setSelected(target.number);
          jumpToCard(ref);
          return;
        }

        // /：聚焦搜索框（跟画布那套一样）。
        // 必须 preventDefault：浏览器的默认动作是把 "/" 这个字符打进**当前
        // 获得焦点**的输入框 —— 焦点刚好被我们挪到搜索框上，它就自己躺在那了。
        case '/': {
          const input = document.querySelector<HTMLInputElement>('.input-search');
          if (!input) return;
          e.preventDefault();
          input.focus();
          // 光标放到词尾，**不选中全文**：框里已经有词的时候，"/" 的意思多半是
          // 「接着改」而不是「推倒重写」。
          const end = input.value.length;
          input.setSelectionRange(end, end);
          return;
        }

        // s / p：打开这一行的「状态」/「优先级」下拉。
        // 菜单自己画（不是原生 select）—— 原生那个没法用键盘打开，
        // 打开之后 Enter / 再按一次 s 这些键也都收不到（见 TaskFieldMenu 的说明）。
        // 菜单已经开着 → 再按一次就退出（不改值）。
        case 's':
        case 'S':
        case 'p':
        case 'P': {
          if (fieldMenu) {
            e.preventDefault();
            setFieldMenu(null);
            return;
          }
          if (!target) return;
          const field = e.key === 's' || e.key === 'S' ? 'status' : 'priority';
          // 格子不是下拉时（只读模式、已关闭的任务）就什么都不做 —— 那里本来就没有可选的
          const cell = rowRefs.current
            .get(target.number)
            ?.querySelector<HTMLSelectElement>(`select[data-task-field="${field}"]`);
          if (!cell) return;
          e.preventDefault();
          setSelected(target.number);
          const rect = cell.getBoundingClientRect();
          const options = FIELD_OPTIONS[field];
          const active = Math.max(
            0,
            options.findIndex((o) => o.value === cell.value)
          );
          const width = Math.max(rect.width, 120);
          setFieldMenu({
            field,
            task: target.number,
            active,
            left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
            top: rect.bottom + 4,
            minWidth: width,
          });
          return;
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, fieldMenu, applyField]);

  return (
    <div className="task-view">
      {meta?.lastSyncError && (
        <div className="task-banner" role="status">
          <strong>同步没完成：</strong>
          {meta.lastSyncError}
          {meta.lastSyncedAt && <>（下面是 {relTime(meta.lastSyncedAt)} 的数据）</>}
        </div>
      )}

      <div className="task-table-wrap">
        {error && tasks.length === 0 ? (
          <div className="task-empty task-error">
            <p>任务表没取到：{error}</p>
            <button className="btn-primary" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : !loaded && loading ? (
          <div className="task-empty">加载中…</div>
        ) : visible.length === 0 ? (
          <div className="task-empty">
            {tasks.length === 0
              ? '库里还没有任务。点右上角「↻ 同步」从 Gitea 拉一遍。'
              : '没有符合条件的任务。'}
          </div>
        ) : (
          <table className="task-table">
            <thead>
              <tr>
                <SortTh label="#" sortKey="number" sort={sort} onSort={toggleSort} className="col-num" />
                {/* 标题列不排序：找活儿看的是编号 / 更新时间 / 优先级，
                    按标题的字典序排没有意义。列宽/内边距跟可排序的列头对齐。 */}
                <th className="col-title task-th-static">标题</th>
                {okrEnabled && (
                  <SortTh label="OKR" sortKey="okr" sort={sort} onSort={toggleSort} className="col-okr" />
                )}
                <SortTh label="类型" sortKey="labels" sort={sort} onSort={toggleSort} className="col-labels" />
                <SortTh label="状态" sortKey="status" sort={sort} onSort={toggleSort} className="col-status" />
                <SortTh label="创建人" sortKey="author" sort={sort} onSort={toggleSort} className="col-author" />
                <SortTh label="负责人" sortKey="assignee" sort={sort} onSort={toggleSort} className="col-assignee" />
                {/* 每个维度一列（`# dimensions` 里登记了几个就有几列） */}
                {dimensions.map((dim) => (
                  <SortTh
                    key={dim.key}
                    label={dim.name}
                    sortKey={`dim:${dim.key}`}
                    sort={sort}
                    onSort={toggleSort}
                    className="col-prod"
                  />
                ))}
                <SortTh label="优先级" sortKey="priority" sort={sort} onSort={toggleSort} className="col-priority" />
                {SHOW_DIFFICULTY && (
                  <SortTh label="难度" sortKey="difficulty" sort={sort} onSort={toggleSort} />
                )}
                <SortTh label="更新" sortKey="updatedAt" sort={sort} onSort={toggleSort} className="col-updated" />
              </tr>
            </thead>
            <tbody>
              {visible.map((task) => (
                <TaskRow
                  key={task.number}
                  task={task}
                  editable={canEdit}
                  pinned={pinnedSet.has(task.number)}
                  dimensions={dimensions}
                  showOkr={okrEnabled}
                  onPatch={patchTask}
                  onJump={jumpToCard}
                  onSelect={onSelect}
                  onToggleDetail={onToggleDetail}
                  onTogglePin={toggleTaskPinned}
                  registerRow={registerRow}
                />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 键盘打开的下拉（s / p）：挂在 body 上，不受表格的 overflow 裁剪 */}
      {fieldMenu && (
        <TaskFieldMenu
          title={fieldMenu.field === 'status' ? '状态' : '优先级'}
          options={FIELD_OPTIONS[fieldMenu.field]}
          active={fieldMenu.active}
          left={fieldMenu.left}
          top={fieldMenu.top}
          minWidth={fieldMenu.minWidth}
          onHover={(i) => setFieldMenu((m) => (m ? { ...m, active: i } : m))}
          onPick={(value) => {
            const m = fieldMenu;
            setFieldMenu(null);
            applyField(m.task, m.field, value);
          }}
        />
      )}
    </div>
  );
}
