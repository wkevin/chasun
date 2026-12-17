/**
 * 任务表的一行（以及行里的那几个小控件）。
 *
 * 单独一个文件、而且是 **memo 化的**：任务上千条时，「每次状态变化都重画整张表」
 * 是撑不住的 —— 按一下 `j`/`k` 就是一次上千行的 React diff，展开一行详情、
 * 改一个下拉也一样。拆成 memo 组件之后，props 没变的行直接跳过渲染：
 * `j`/`k` 只重画两行，改一条字段只重画一行。
 *
 * 前提是**传进来的东西都稳定**：
 *   - `task` 是同一个对象引用（store 里只替换被改的那一条，其余引用不变）；
 *   - 回调都由父组件 `useCallback` 出来（见 TaskListView.tsx）。
 *
 * 「选中 / 展开 / 评论焦点」**不是 props** —— 每一行自己订阅自己那一份
 * （见 `useRowFlags`）。放在父组件里的话，j/k 每按一下都要重画上千行；
 * 每一行自己订阅，就只有真正变了的那两行会重画。
 *
 * 「维度」那一列的菜单**只在展开时才在 DOM 里**：折叠着的时候，浏览器本来就不
 * 把 `<details>` 的内容放进无障碍树，也拿不到焦点 —— 留在 DOM 里只是白白多出
 * 每行几十个节点（上千行就是几万个）。
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import type { Dimension, DimensionItem } from '../../shared/types.ts';
import type {
  PatchTaskBody,
  TaskDifficulty,
  TaskOkrRef,
  TaskPriority,
  TaskSummary,
} from '../../shared/tasks.ts';
import {
  TASK_DIFFICULTIES,
  TASK_PRIORITIES,
  TASK_WORKFLOW_STATUSES,
} from '../../shared/tasks.ts';
import { useTaskStore } from '../store/taskStore.ts';
import { useUiStore, type UiState } from '../store/uiStore.ts';
import { UNKNOWN_DIMENSION_COLOR, buildDimensionIndex } from '../utils/dimensions.ts';
import { labelTone } from '../utils/labelTone.ts';
import {
  DIFFICULTY_LABEL,
  PRIORITY_LABEL,
  STATUS_LABEL,
  personTip,
  relTime,
  updatedTip,
} from '../utils/tasks.ts';
import { TaskBodyView } from './TaskBodyView.tsx';
import { TaskComments } from './TaskComments.tsx';

/** 难度列先隐藏：数据、筛选、详情里的难度都还在，只是表格里不画这一列。
 *  想恢复就把它改回 true（下面的 BASE_COLUMNS 会自动跟着变）。 */
export const SHOW_DIFFICULTY = false;

/**
 * 点标题就地展开详情：正文 / 写评论的输入框。
 *
 * 这块曾经因为「这些信息 Gitea 上本来就有」被关掉过；写评论接进来之后它又有了
 * Gitea 替代不了的东西 —— 登录后不用跳出去就能往 issue 上写评论。
 * 想关掉改回 false 即可（组件都还在）。
 */
export const SHOW_DETAIL = true;

/** 表格的固定列数（# / 标题 / 类型 / OKR / 状态 / 创建人 / 负责人 / [维度×N] / 优先级 / [难度] / 更新）。
 *  维度是**一维一列**，所以真正的列数还要加上 `dimensions.length - 1`。
 *  OKR 列在服务器没开 OKR 视图时不画，详情行的 colSpan 再减 1（见下面 `showOkr`）。 */
const BASE_COLUMNS = (SHOW_DIFFICULTY ? 10 : 9) + 1;

/* ------------------------- 小零件 ------------------------- */

/** 改不了时的静态徽标 */
function Pill({ tone, children }: { tone: string; children: ReactNode }) {
  return (
    <span className={`task-pill ${tone}`}>
      {children}
    </span>
  );
}

/**
 * 优先级：只有 高 / 中 / 低。
 *
 * **没配置就放空**：不再显示「自动」，也不给「清空」——
 * 下拉里第一项是空白，选它 = 不设。值可能是标签推来的，
 * 下拉只显示最终值，不强调它是怎么来的。
 */
function PriorityCell({
  task,
  editable,
  busy,
  onPatch,
}: {
  task: TaskSummary;
  editable: boolean;
  busy: boolean;
  onPatch: (body: PatchTaskBody) => void;
}) {
  if (!editable) {
    return task.priority ? (
      <Pill tone={`prio-${task.priority}`}>
        {PRIORITY_LABEL[task.priority]}
      </Pill>
    ) : (
      <span className="task-dim">—</span>
    );
  }
  return (
    <select
      className={`task-select ${task.priority ? `prio-${task.priority}` : 'prio-auto'}`}
      data-task-field="priority"
      value={task.priority ?? ''}
      disabled={busy}
      onChange={(e) => {
        const v = e.target.value;
        onPatch({ priority: v ? (v as TaskPriority) : null });
      }}
    >
      <option value="" />
      {TASK_PRIORITIES.map((p) => (
        <option key={p} value={p}>
          {PRIORITY_LABEL[p]}
        </option>
      ))}
    </select>
  );
}

/** 难度：同优先级那套（没配置就放空，没有「自动」和「清空」） */
function DifficultyCell({
  task,
  editable,
  busy,
  onPatch,
}: {
  task: TaskSummary;
  editable: boolean;
  busy: boolean;
  onPatch: (body: PatchTaskBody) => void;
}) {
  if (!editable) {
    return task.difficulty ? (
      <Pill tone={`diff-${task.difficulty}`}>
        {DIFFICULTY_LABEL[task.difficulty]}
      </Pill>
    ) : (
      <span className="task-dim">—</span>
    );
  }
  return (
    <select
      className={`task-select ${task.difficulty ? `diff-${task.difficulty}` : 'diff-auto'}`}
      data-task-field="difficulty"
      value={task.difficulty ?? ''}
      disabled={busy}
      onChange={(e) => {
        const v = e.target.value;
        onPatch({ difficulty: v ? (v as TaskDifficulty) : null });
      }}
    >
      <option value="" />
      {TASK_DIFFICULTIES.map((d) => (
        <option key={d} value={d}>
          {DIFFICULTY_LABEL[d]}
        </option>
      ))}
    </select>
  );
}

/**
 * 状态：Gitea 上关掉了就是「关闭」，不给改（要关去 Gitea 关）。
 * 开着的时候才是本地工作流状态（开发中 / 挂起 / 阻塞）。
 */
function StatusCell({
  task,
  editable,
  busy,
  onPatch,
}: {
  task: TaskSummary;
  editable: boolean;
  busy: boolean;
  onPatch: (body: PatchTaskBody) => void;
}) {
  if (task.giteaState === 'closed') {
    return <Pill tone="status-closed">关闭</Pill>;
  }
  if (!editable) {
    return <Pill tone={`status-${task.status}`}>{STATUS_LABEL[task.status]}</Pill>;
  }
  return (
    <select
      className={`task-select status-${task.workflowStatus}`}
      data-task-field="status"
      value={task.workflowStatus}
      disabled={busy}
      onChange={(e) => {
        onPatch({ status: e.target.value as (typeof TASK_WORKFLOW_STATUSES)[number] });
      }}
    >
      {/* 开放着就默认开发中（Gitea 上关掉的那条走上面的「关闭」徽标，不进下拉） */}
      {TASK_WORKFLOW_STATUSES.map((s) => (
        <option key={s} value={s}>
          {STATUS_LABEL[s]}
        </option>
      ))}
    </select>
  );
}

/**
 * OKR 列：这条 issue 被 OKR.md 里的哪张卡 / 哪个维度条目引用。
 *
 * 一条任务可以挂多处，所以是**一串小标签**：一行放不下就裁掉。
 * 卡引用点一下跳回画布上那张卡。
 */
function OkrRefsCell({
  refs,
  onJump,
}: {
  refs: TaskOkrRef[];
  onJump: (ref: TaskOkrRef) => void;
}) {
  // 同一张卡可能被三条 KR 引用：列上只该出现一个 `O1-1`；
  // 维度引用按「维度 + 路径」去重（两个维度都叫 web 也不能并成一条）
  const keyOf = (r: TaskOkrRef) =>
    r.kind === 'dimension'
      ? `${r.kind}:${r.dimension}:${r.code}`
      : `${r.kind}:${r.label}`;
  const shown = [...new Map(refs.map((r) => [keyOf(r), r])).values()];
  return (
    <div className="task-okrs">
      {shown.slice(0, 2).map((ref) =>
        ref.kind === 'kr' && ref.nodeId ? (
          <button
            key={keyOf(ref)}
            className="task-ref"
            onClick={() => onJump(ref)}
          >
            {ref.label}
          </button>
        ) : (
          <span key={keyOf(ref)} className="task-ref is-static">
            {ref.label}
          </span>
        )
      )}
      {shown.length > 2 && <span className="task-ref is-more">+{shown.length - 2}</span>}
    </div>
  );
}

/** 一枚维度徽标：色点（色相 = 条目）+ 叶子代码 */
function DimensionBadge({
  dim,
  path,
  color,
  label,
}: {
  dim: string;
  path: string;
  color: string;
  label: string;
}) {
  return (
    <span className="task-prod" title={`${dim}：${path}`}>
      <span className="task-prod-dot" style={{ background: color }} />
      {label}
    </span>
  );
}

/**
 * **一个维度一列**：多选，原生 `<details>` 就地展开。
 *
 * 列头已经写着维度名，菜单里不再分组；选项只来自这一个维度。
 * 已下线 / 未登记的旧值也显示，允许取消勾选。
 */
function DimensionCell({
  task,
  editable,
  busy,
  dimension,
  onPatch,
}: {
  task: TaskSummary;
  editable: boolean;
  busy: boolean;
  dimension: Dimension;
  onPatch: (body: PatchTaskBody) => void;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);

  const index = useMemo(() => buildDimensionIndex([dimension]), [dimension]);
  const refs = task.dimensions?.[dimension.key] ?? [];

  const badges: ReactNode[] = refs.map((path) => {
    const hit =
      index.live.get(dimension.key)?.get(path) ??
      index.byCode.get(dimension.key)?.get(path);
    return (
      <DimensionBadge
        key={path}
        dim={dimension.name}
        path={path}
        color={hit?.color ?? UNKNOWN_DIMENSION_COLOR}
        label={path.split(':').pop() ?? path}
      />
    );
  });

  const badgeNodes = badges.length ? badges : <span className="task-dim">—</span>;

  const options: DimensionItem[] = [];
  const collect = (item: DimensionItem): void => {
    if (!item.deleted) options.push(item);
    for (const child of item.children) collect(child);
  };
  for (const item of dimension.items) collect(item);

  if (!editable || (options.length === 0 && refs.length === 0)) {
    return <div className="task-prods">{badgeNodes}</div>;
  }

  const toggle = (path: string, code: string) => {
    const has = refs.includes(path) || refs.includes(code);
    const next = has
      ? refs.filter((p) => p !== path && p !== code)
      : [...refs, path];
    // 只提交这一维，别的维度原样留在库里
    onPatch({ dimensions: { [dimension.key]: next } });
  };

  /** 展开 / 收起：收起时把焦点送回 summary，别留在已经没了的菜单里 */
  const handleToggle = () => {
    const el = detailsRef.current;
    if (!el) return;
    setOpen(el.open);
    if (!el.open && el.contains(document.activeElement)) {
      el.querySelector('summary')?.focus();
    }
  };

  return (
    <details className="task-prod-picker" ref={detailsRef} onToggle={handleToggle}>
      <summary className="task-prod-summary">
        <div className="task-prods">{badgeNodes}</div>
        <span className="task-prod-caret" aria-hidden="true">
          ▾
        </span>
      </summary>
      {open && (
        <div className="task-prod-menu">
          {options.map((item) => {
            const path = item.pathKey;
            const checked = refs.includes(path) || refs.includes(item.code);
            return (
              <label key={`${dimension.key}:${path}`} className="task-prod-option">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={busy}
                  onChange={() => toggle(path, item.code)}
                />
                <span className="task-prod-dot" style={{ background: item.color }} />
                <span className="task-prod-code">{item.pathKey}</span>
                <span className="task-dim">{item.children.length ? '父条目' : ''}</span>
              </label>
            );
          })}
          <div className="task-prod-foot">
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() => onPatch({ dimensions: { [dimension.key]: [] } })}
            >
              清空
            </button>
            <span className="task-dim task-prod-source">
              {refs.length > 0 ? '手工设置' : '未关联'}
            </span>
          </div>
        </div>
      )}
    </details>
  );
}

/**
 * 置顶开关：详情底部的一个小按钮（在详情里，不占表格列）。
 *
 * 置顶是**本浏览器的个人偏好**（`localStorage`），不是任务数据：
 * 不写服务器，所以别人看不到、也不受影响；服务器只读时照样能切。
 * 排序列怎么换，置顶的任务都留在最前（见 utils/tasks.ts 的 sortTasks）。
 */
function PinToggle({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={`btn-ghost task-pin-toggle${pinned ? ' is-pinned' : ''}`}
      onClick={onToggle}
      aria-pressed={pinned}
      title={
        pinned
          ? '取消置顶（快捷键 t）'
          : '置顶：不管怎么排序都排在最前（只影响你自己；快捷键 t）'
      }
    >
      <span className="task-pin-icon" aria-hidden="true">
        📌
      </span>
      {pinned ? '取消置顶' : '置顶'}
    </button>
  );
}

/**
 * 展开的一行：左「评论」（登录后可写）、右「正文」（只读），宽屏并排、窄屏上下。
 *
 * 评论（`TaskComments`）：登录后能往对应的 issue 上写；**最后一条**评论会在卡片里
 * 预览（Markdown 渲染；登录时叠在空输入框上，没登录直接铺在卡片里），按需取尾部
 * 一页、缓存 30 分钟，但不拉评论列表 —— 完整评论要去 Gitea 看，免得每展开一行就把
 * 那条 issue 的评论翻一遍。
 *
 * **正文按需取**：列表接口不带正文（上千条 issue 的正文就是几百 KB），展开时
 * 单独取这一条（`GET /api/tasks/:number`），取回来缓存在 store 里。
 *
 * 这一栏里**不再重复**表格里已经有的东西：「关联 OKR」表格里单独有一列；「来自
 * Gitea 的事实」（创建者 / 指派 / 里程碑 / 时间戳……）和「扩展字段」那些 Gitea 上
 * 本来就有。这些都还在 git 历史里，想接回来随时能接。
 *
 * **备注先不摆**：它是个可写的本地字段，写权限还没设计好 ——
 * 先整个隐藏，免得谁写了一段又发现没有归属/审计。等权限管理做完再接回来
 * （数据还在 `task.note` 里，没删）。
 */
function TaskDetail({
  task,
  focusToken,
  pinned,
  onTogglePin,
}: {
  task: TaskSummary;
  focusToken?: number;
  /** 这条任务在本浏览器里被置顶了吗 */
  pinned: boolean;
  /** 置顶 / 取消置顶（只改本地偏好，不碰服务器） */
  onTogglePin: () => void;
}) {
  const body = useTaskStore((s) => s.bodies[task.number]);
  const loading = useTaskStore((s) => s.bodyLoading[task.number]);
  const error = useTaskStore((s) => s.bodyErrors[task.number]);
  const loadBody = useTaskStore((s) => s.loadBody);

  // 正文还没取过 → 取一条。
  //
  // 依赖里带着 `error` 和 `loading`，两个都是为了「别卡在加载中」：
  //   - 同步把缓存清掉时错误也跟着没了 → 重新取一次；
  //   - 在途的请求撞上同步（代次变了、被丢弃）时，正文还是 undefined ——
  //     那一次请求不会再写回缓存，得由这里重新发起，不然永远停在「加载中…」。
  useEffect(() => {
    if (body === undefined && !error && !loading) void loadBody(task.number);
  }, [body, error, loading, loadBody, task.number]);

  const created = relTime(task.giteaCreatedAt);

  return (
    <div className="task-detail">
      <TaskComments task={task} focusToken={focusToken} />

      <section className="task-card task-detail-main">
        <header className="task-card-head">
          <span>
            正文
            {created && <span className="task-card-hint">（{created}）</span>}
          </span>
          <span className="task-card-hint">空格翻页</span>
        </header>
        <div className="task-card-body">
          {error ? (
            <div className="task-dim">
              正文没取到：{error}{' '}
              <button
                className="btn-ghost"
                onClick={() => void loadBody(task.number, true)}
              >
                重试
              </button>
            </div>
          ) : body === undefined || loading ? (
            <span className="task-dim">正文加载中…</span>
          ) : body ? (
            <TaskBodyView text={body} />
          ) : (
            <span className="task-dim">这条 issue 没有正文</span>
          )}
        </div>
      </section>

      {/* 详情里的操作条：置顶开关不占表格列，摆在两张卡片下面（跨满两栏） */}
      <div className="task-detail-bar">
        <PinToggle pinned={pinned} onToggle={onTogglePin} />
      </div>
    </div>
  );
}

/* ------------------------- 行 ------------------------- */

/** 这一行自己的三个状态 */
interface RowFlags {
  /** 键盘停在这一行吗 */
  selected: boolean;
  /** 详情开着吗 */
  open: boolean;
  /** 「把光标送进评论框」的令牌 */
  focusToken?: number;
}

/**
 * 这一行的状态压成一个键 —— 用来判断「这次变化跟这一行有没有关系」。
 *
 * 字符串是为了能当快照：数字 / 字符串是**按值**比的，对象不是。
 */
function flagsKey(s: UiState, number: number): string {
  const focus = s.taskCommentFocus?.task === number ? s.taskCommentFocus.token : '';
  return `${s.taskSelected === number ? 1 : 0}${s.taskExpanded === number ? 1 : 0}:${focus}`;
}

/**
 * 订阅「这一行自己的」三个状态。
 *
 * **只听跟我有关的变化**：选中从 A 挪到 B 时，只有 A 和 B 两行被叫醒（其余的行
 * 只跑一次廉价的比较，不会重渲染）。用普通的 `useUiStore(sel)` 的话，一次按键
 * 要把上千行都过一遍（每行都要跑选择器 + 触发 React 的重新检查），十几毫秒就没了。
 *
 * 快照必须**稳定**：每次现造一个对象会被 React 判成「一直在变」，于是每一行
 * 都会不停重渲染。所以这里按值缓存 —— 键一样就还是上回那个对象。
 */
function useRowFlags(number: number): RowFlags {
  const cache = useRef<{ key: string; value: RowFlags } | null>(null);

  const subscribe = useCallback(
    (onChange: () => void) =>
      useUiStore.subscribe((s) => s, onChange, {
        equalityFn: (a, b) => flagsKey(a, number) === flagsKey(b, number),
      }),
    [number]
  );

  const getSnapshot = useCallback((): RowFlags => {
    const s = useUiStore.getState();
    const key = flagsKey(s, number);
    if (!cache.current || cache.current.key !== key) {
      cache.current = {
        key,
        value: {
          selected: s.taskSelected === number,
          open: s.taskExpanded === number,
          focusToken: s.taskCommentFocus?.task === number ? s.taskCommentFocus.token : undefined,
        },
      };
    }
    return cache.current.value;
  }, [number]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface TaskRowProps {
  /** 这一条任务（摘要，不含正文） */
  task: TaskSummary;
  /** 服务器只读吗（只读时这一行没有编辑入口） */
  editable: boolean;
  /** 这条任务在本浏览器里被置顶了吗（个人偏好，存在 localStorage） */
  pinned: boolean;
  /** OKR.md `# dimensions` 段里登记的维度（引用稳定） */
  dimensions: readonly Dimension[];
  /**
   * 要不要显示「OKR」列。
   *
   * 服务器没开 OKR 视图（`OKR_ENABLE=0` / 没有 OKR.md）时这一列没有意义 ——
   * 引用本身也来自那棵树，干脆整列不画（详情里那几处同理）。
   */
  showOkr: boolean;
  /** 改字段（编号 + 改什么） */
  onPatch: (number: number, body: PatchTaskBody) => void;
  /** 跳到关联的 OKR 卡 */
  onJump: (ref: TaskOkrRef) => void;
  /** 选中这一行 */
  onSelect: (number: number) => void;
  /** 开 / 收详情 */
  onToggleDetail: (number: number) => void;
  /** 置顶 / 取消置顶（只改本浏览器偏好） */
  onTogglePin: (number: number) => void;
  /** 登记行的 DOM（键盘滚动要拿它定位） */
  registerRow: (number: number, el: HTMLTableRowElement | null) => void;
}

/**
 * 现在**在视野里**的那些行。
 *
 * 为什么要知道这个：选中一行之后要把它滚进视野，而「滚进视野」得先量它的位置
 * —— 量位置会**强制整张表重新布局**（表格是 `table-layout: auto`，布局时每个
 * 单元格都要量一遍）。上千行时这一下就是十几毫秒，按键会顿。
 *
 * 所以先问一句「它已经在视野里了吗」：在的话根本不用滚，也就用不着量。
 * 「在不在视野里」由 IntersectionObserver 维护 —— 它在浏览器自己的布局之后
 * 算，不占按键那一刻的主线程。
 *
 * **表头那块不算视野**：表头是 sticky 的，行滚到容器顶边会被它盖住，可
 * IntersectionObserver 只看「在不在容器的框里」，不看被谁盖着 —— 被表头盖住的
 * 行也会被判成整行可见，于是往上按 k 时不再滚，选中的行就藏在表头后面了。
 * 所以观察器的 rootMargin 从顶上让出表头的高度，跟下面自己滚动时用的
 * `topEdge` 是同一个口径。
 */
const visibleRows = new Set<number>();
/** 共用一个观察器：一千行就一千个观察器太浪费 */
let rowObserver: IntersectionObserver | null = null;
/** 观察器当前认的滚动容器（换一张表就得换） */
let observerRoot: HTMLElement | null = null;

function observeRow(el: HTMLElement, number: number): void {
  const wrap = el.closest<HTMLElement>('.task-table-wrap');
  // 换了一张表（切到画布再切回来）就是换了一个容器 —— 观察器的 root 得跟着换，
  // 不然它盯的是已经拆掉的旧容器：新表里的行永远进不了集合，滚动优化就废了，
  // 旧容器那棵 DOM 子树还会被观察器攥着不放手。
  if (!rowObserver || observerRoot !== wrap) {
    rowObserver?.disconnect();
    visibleRows.clear();
    // 表头高度在行挂上来的这一刻量一次就够：它是固定的一行，不随内容变
    const headH = wrap?.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    rowObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const n = Number((entry.target as HTMLElement).dataset.taskNumber);
          if (!Number.isFinite(n)) continue;
          // **整个**露出来才算「不用滚了」（ratio = 1）—— 没整个露出来就滚一点。
          if (entry.intersectionRatio >= 1) visibleRows.add(n);
          else visibleRows.delete(n);
        }
      },
      {
        root: wrap,
        // 顶上让出 sticky 表头：被它盖住的行不算「看得见」
        rootMargin: `-${headH}px 0px 0px 0px`,
        // 阈值取 1：ratio 跨过 1 时才通知（整个露出来 ↔ 没整个露出来）。
        // 取 0 的话，露一半 → 露一点这种变化不会通知，集合就旧了。
        threshold: [1],
      }
    );
    observerRoot = wrap ?? null;
  }
  rowObserver.observe(el);
}

function unobserveRow(el: HTMLElement, number: number): void {
  rowObserver?.unobserve(el);
  visibleRows.delete(number);
}

/**
 * 整张表拆了（切到画布）就把观察器放掉 —— 不然它还攥着旧的那棵 DOM 子树，
 * 旧容器也要等下次挂上一行才被换掉。
 */
export function releaseRowObserver(): void {
  rowObserver?.disconnect();
  rowObserver = null;
  observerRoot = null;
  visibleRows.clear();
}

export const TaskRow = memo(function TaskRow({
  task,
  editable,
  pinned,
  dimensions,
  showOkr,
  onPatch,
  onJump,
  onSelect,
  onToggleDetail,
  onTogglePin,
  registerRow,
}: TaskRowProps) {
  /**
   * 「选中 / 展开 / 正在保存」都是**这一行自己的**状态，所以在这里订阅 ——
   * 不放在父组件里。放在父组件里的话，j/k 每按一下都要重画上千行。
   *
   * 订阅用的是 `useSyncExternalStore` + uiStore 的 `subscribeWithSelector`：
   * **只听跟我有关的变化**。选中从 A 挪到 B 时，只有 A 和 B 两行被叫醒
   * （其余的行只跑一次廉价的比较，不会重渲染）。普通订阅的话，一次按键要把
   * 上千行都过一遍。
   */
  const flags = useRowFlags(task.number);
  const selected = flags.selected;
  const open = SHOW_DETAIL && flags.open;
  const focusToken = flags.focusToken;
  const busy = useTaskStore((s) => s.pending === task.number);

  const rowRef = useRef<HTMLTableRowElement | null>(null);
  /** ref 回调要稳：否则每次父组件重渲染，每行都要「旧 ref(null) → 新 ref(el)」走一遍 */
  const setRef = useCallback(
    (el: HTMLTableRowElement | null) => {
      const prev = rowRef.current;
      if (prev && prev !== el) {
        unobserveRow(prev, task.number);
      }
      rowRef.current = el;
      if (el) {
        el.dataset.taskNumber = String(task.number);
        observeRow(el, task.number);
      }
      registerRow(task.number, el);
    },
    [registerRow, task.number]
  );
  /** 这一行的「改字段」闭包 */
  const patch = useCallback(
    (body: PatchTaskBody) => onPatch(task.number, body),
    [onPatch, task.number]
  );
  /** 点整行：选中 + 开 / 收详情 */
  const handleClick = useCallback(
    (e: ReactMouseEvent<HTMLTableRowElement>) => {
      // 整行（包括标题文字）都能开 / 收详情。
      // 行里的链接 / 下拉 / 复选框 / 维度菜单各有各的用处，点到它们不切；
      // 正在拖选文字也不算点击。
      if (window.getSelection()?.toString()) return;
      onSelect(task.number);
      const el = e.target as Element;
      if (el.closest('a, button, select, input, textarea, label, summary, details')) return;
      onToggleDetail(task.number);
    },
    [onSelect, onToggleDetail, task.number]
  );

  /**
   * 键盘挪到看不见的行时把它带进视野。
   *
   * **详情开着时要连详情一起看**：只把行滚进来（`nearest`）是不够的 ——
   * 详情在行下面三百来像素，j 往下走的时候行刚好贴在视野底边，详情整个在
   * 视野之外，等于「选中了但看不见内容」。所以这里自己算：
   *   - 行跑到表头上面了（往上翻）→ 把行拉回表头下面；
   *   - 详情超出视野下边 → 往下卷，但**最多卷到行贴住表头**（详情比可见区
   *     还高时，优先保证行看得见）。
   * 没有详情就还是老办法：`nearest`，已经看得见就一点都不动。
   *
   * 这段以前在 TaskListView 里（那时"选中"是父组件的状态）。挪到行里，
   * 父组件就不用因为 j/k 重渲染了。
   */
  useEffect(() => {
    if (!selected) return;
    const row = rowRef.current;
    if (!row) return;
    const wrap = row.closest<HTMLElement>('.task-table-wrap');
    const detail = row.nextElementSibling;
    const hasDetail =
      detail instanceof HTMLElement && detail.classList.contains('task-detail-row');
    // 已经在视野里、又没有详情要一起看 → 不用滚。
    // （滚之前要量位置，量位置会强制整张表重新布局 —— 上千行时那一下十几毫秒。）
    // visibleRows 的观察器把表头那块让出去了，所以被表头盖住的行不在此列。
    if (!hasDetail && visibleRows.has(task.number)) return;
    if (!wrap) {
      row.scrollIntoView({ block: 'nearest' });
      return;
    }

    const wrapRect = wrap.getBoundingClientRect();
    // 表头是 sticky 的：行滚到容器顶边会被它盖住，得让出它的高度。
    // 不能交给 `scrollIntoView({block:'nearest'})`：它不知道表头，
    // 把行停到容器顶边就算完，行正好藏在表头后面（往上按 k 时就是这样丢的）。
    const headH = wrap.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    const topEdge = wrapRect.top + headH;
    const rowRect = row.getBoundingClientRect();

    let delta = 0;
    if (rowRect.top < topEdge) {
      delta = rowRect.top - topEdge; // 往上翻：把行拉回表头下面
    } else if (hasDetail) {
      // 详情超出视野下边 → 往下卷，但最多卷到行贴住表头（详情比可见区还高时，
      // 优先保证行看得见）
      const detailBottom = (detail as HTMLElement).getBoundingClientRect().bottom;
      if (detailBottom > wrapRect.bottom) {
        delta = Math.min(detailBottom - wrapRect.bottom, rowRect.top - topEdge);
      }
    } else if (rowRect.bottom > wrapRect.bottom) {
      delta = rowRect.bottom - wrapRect.bottom; // 往下翻：行底超出容器下边
    }
    if (delta) wrap.scrollTop += delta;
  }, [selected, open]);

  return (
    <>
      <tr
        ref={setRef}
        className={`task-row${selected ? ' is-selected' : ''}${open ? ' is-open' : ''}${task.status === 'closed' ? ' is-closed' : ''}`}
        onClick={handleClick}
      >
        <td className="col-num">
          <a
            href={task.htmlUrl}
            target="_blank"
            rel="noreferrer"
          >
            #{task.number}
          </a>
        </td>
        <td className="col-title">
          {/* 标题就是普通文字：点整行（含这里）都能开 / 收详情，
              不再单独做一个按钮。要去 Gitea 看工单点左边的编号 #N。

              图钉和标题放在一个 flex 行里：`.task-title` 是 `-webkit-box`
              （两行截断），它的**元素子节点会各自成为一个 box item** ——
              图钉塞进去就会被顶成单独一行。所以图钉得做它的兄弟，
              由外面这层 flex 保证同排。 */}
          <div className="task-title-cell">
            {pinned && (
              <span className="task-pin-marker" title="已置顶" aria-label="已置顶">
                📌
              </span>
            )}
            <span className="task-title">{task.title}</span>
          </div>
        </td>
        {showOkr && (
          <td className="col-okr">
            {task.okrRefs.length > 0 && (
              <OkrRefsCell refs={task.okrRefs} onJump={onJump} />
            )}
          </td>
        )}
        <td className="col-labels">
          {task.labels.length > 0 && (
            <div className="task-labels">
              {task.labels.slice(0, 2).map((l) => (
                <span key={l} className={`task-label ${labelTone(l)}`}>
                  {l}
                </span>
              ))}
              {task.labels.length > 2 && (
                <span className="task-label is-more">+{task.labels.length - 2}</span>
              )}
            </div>
          )}
        </td>
        <td>
          <StatusCell task={task} editable={editable} busy={busy} onPatch={patch} />
        </td>
        <td className="col-person">
          {task.author ? (
            <span className="task-person" title={personTip(task.author, task.authorLogin)}>
              {task.author}
            </span>
          ) : (
            <span className="task-dim">—</span>
          )}
        </td>
        <td className="col-person">
          {task.assignees.map((name, i) => (
            <span key={`${name}-${i}`}>
              <span
                className="task-person"
                title={personTip(name, task.assigneeLogins?.[i])}
              >
                {name}
              </span>
              {i < task.assignees.length - 1 && '、'}
            </span>
          ))}
        </td>
        {dimensions.map((dim) => (
          <td key={dim.key} className="col-prod">
            <DimensionCell
              task={task}
              editable={editable}
              busy={busy}
              dimension={dim}
              onPatch={patch}
            />
          </td>
        ))}
        <td>
          <PriorityCell task={task} editable={editable} busy={busy} onPatch={patch} />
        </td>
        {SHOW_DIFFICULTY && (
          <td>
            <DifficultyCell task={task} editable={editable} busy={busy} onPatch={patch} />
          </td>
        )}
        <td className="col-updated" title={updatedTip(task)}>
          {relTime(task.giteaUpdatedAt || task.updatedAt) || <span className="task-dim">—</span>}
        </td>
      </tr>
      {open && (
        <tr className="task-detail-row">
          {/* 空着的第一格跟「#」列同宽（编号几位数都自动对上）：
              详情从「标题」列起头，左边跟任务标题对齐 ——
              写死一个 padding 的话，# 列一宽（三位数）就又错开了 */}
          <td className="task-detail-gutter" />
          <td colSpan={BASE_COLUMNS + dimensions.length - 2 - (showOkr ? 0 : 1)}>
            <TaskDetail
              task={task}
              focusToken={focusToken}
              pinned={pinned}
              onTogglePin={() => onTogglePin(task.number)}
            />
          </td>
        </tr>
      )}
    </>
  );
});
