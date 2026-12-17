/**
 * 任务屏 banner 里的两样东西：第一行的搜索框、第二行的字段筛选 + 同步。
 *
 * 第二行是摊开的 chips（类型 / 状态 / 维度 / 优先级）：
 * 这些列的值是有限的，直接摆出来，点一下就筛，不用先开菜单再选一步。
 * 创建人 / 负责人是自由输入、值没有全集，夹在中间，仍旧用下拉。
 * 整排的顺序跟着表格的列走。右端只留同步按钮 —— 条数（显示 / 总数）
 * 挪到第一行去了，这一行的宽度全留给 chips。
 *
 * 一列只筛一个值（维度 / 状态除外，可多选）；点已选中的 chip 取消，
 * 点这一组的列名清掉整列。状态默认选中开放的三档，所以打开时
 * 「关闭」的任务不显示 —— 这个默认就写在 chip 上，一眼能看见。
 * 筛选状态收在 uiStore（见那里的 `taskQuery` / `taskFilters`）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTaskStore } from '../store/taskStore.ts';
import { useTreeStore } from '../store/treeStore.ts';
import { useUiStore } from '../store/uiStore.ts';
import { labelTone } from '../utils/labelTone.ts';
import { newIssueUrl } from '../utils/newIssue.ts';
import {
  FILTER_FIELDS,
  FILTER_FIELD_LABEL,
  dimensionField,
  dimensionKeyOf,
  isDimensionField,
  taskFilterOptions,
  type TaskFilterField,
  type TaskFilterOption,
} from '../utils/tasks.ts';

/** 任务搜索框：放在顶栏第一行中间，跟 OKR 屏的搜索框同一个位置 */
export function TaskSearchBar() {
  const query = useUiStore((s) => s.taskQuery);
  const setQuery = useUiStore((s) => s.setTaskQuery);

  return (
    <div className="search-bar">
      <input
        className="input input-search"
        placeholder="搜编号 / 标题 / 创建人 / 负责人（名字或账号）/ 类型 / 维度"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.currentTarget.blur();
        }}
      />
    </div>
  );
}

/** 一组摊开的筛选 chips：值有限，点一下就筛，不用先开菜单 */
function FilterChips({
  field,
  label,
  options,
}: {
  field: TaskFilterField;
  label: string;
  options: TaskFilterOption[];
}) {
  const selected = useUiStore((s) => s.taskFilters[field]);
  const setFilter = useUiStore((s) => s.setTaskFilter);
  const selectedValues = selected ?? [];
  // 维度可以多选：几个条目一起看（选父条目仍然连带它下面的子条目）。
  // 状态也放开多选：默认选中开放三档，想连「关闭」一起看就再点一下。
  const multi = isDimensionField(field) || field === 'status';

  // 已选值在当前选项里找不到时（标签被删、人员没有任务了），补成一枚 chip：
  // 刷新后筛选是从 localStorage 恢复的，看不见的筛选条件会把表悄悄筛空。
  const known = new Set(options.map((o) => o.value));
  const shownOptions: TaskFilterOption[] = [
    ...options,
    ...selectedValues
      .filter((v) => !known.has(v))
      .map((v) => ({ value: v, label: v })),
  ];

  const toggle = (value: string) => {
    const active = selectedValues.includes(value);
    if (!multi) {
      setFilter(field, active ? null : [value]);
      return;
    }
    const next = active
      ? selectedValues.filter((v) => v !== value)
      : [...selectedValues, value];
    setFilter(field, next.length ? next : null);
  };

  return (
    <div
      className="task-filter-group"
      data-field={field}
      role="group"
      aria-label={`按${label}筛选`}
    >
      {/* 列名本身就是「全部」：点它清掉这一列的筛选 */}
      <button
        className="task-filter-group-label"
        onClick={() => setFilter(field, null)}
        title={field === 'status' ? '不限状态（含已关闭）' : `不限${label}`}
      >
        {label}
      </button>
      {shownOptions.map((o) => {
        const active = selectedValues.includes(o.value);
        // 类型 chips 跟表格里的标签同一套色相（未登记的返回空串，保持中性）
        const tone = field === 'labels' ? labelTone(o.value) : '';
        return (
          <button
            key={o.value}
            className={`task-filter-chip${tone ? ` ${tone}` : ''}${active ? ' is-active' : ''}`}
            onClick={() => toggle(o.value)}
            title={active ? `取消${label}筛选：${o.label}` : `只看${o.label}`}
            aria-pressed={active}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** 自由输入字段的筛选胶囊：点开选一个值，选「全部」清掉 */
function FilterSelect({
  field,
  label,
  options,
}: {
  field: TaskFilterField;
  label: string;
  options: TaskFilterOption[];
}) {
  const selected = useUiStore((s) => s.taskFilters[field]);
  const setFilter = useUiStore((s) => s.setTaskFilter);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [dropPos, setDropPos] = useState<{ top: number; left: number } | null>(null);
  // 一列只筛一个值；存的是数组是为了跟筛选逻辑共用一套形状
  const current = selected?.[0] ?? '';
  const currentLabel = current ? (options.find((o) => o.value === current)?.label ?? current) : null;

  // 点外面 / 按 Esc 收起；窗口挪了尺寸或哪里滚了，下拉也跟着收起
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onMove = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    // 胶囊排在一行会横向滚动的那条里，下拉用 fixed 定位才不会跟着被裁掉
    const rect = btnRef.current?.getBoundingClientRect();
    if (rect) {
      const width = 180;
      setDropPos({
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      });
    }
    setOpen(true);
  };

  const choose = (value: string) => {
    setFilter(field, value ? [value] : null);
    setOpen(false);
  };

  return (
    <div className="task-filter-wrap" ref={wrapRef}>
      <button
        ref={btnRef}
        className={`task-filter-pill${current ? ' is-active' : ''}`}
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? `已按${label}筛选：${currentLabel}，点开改` : `按${label}筛选`}
      >
        <span>{label}</span>
        {currentLabel && <span className="task-filter-pill-value">{currentLabel}</span>}
        <span className={`task-filter-chev${open ? ' is-open' : ''}`} aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <ul
          className="task-filter-dropdown"
          role="listbox"
          aria-label={`按${label}筛选`}
          style={dropPos ? { position: 'fixed', top: dropPos.top, left: dropPos.left } : undefined}
        >
          <li>
            <button className={current ? '' : 'is-active'} onClick={() => choose('')}>
              全部
            </button>
          </li>
          {options.map((o) => (
            <li key={o.value}>
              <button
                className={current === o.value ? 'is-active' : ''}
                onClick={() => choose(o.value)}
              >
                {o.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 任务屏 banner 第二行：一排字段筛选 + 「↻ 同步」 */
export function TaskBar() {
  const tasks = useTaskStore((s) => s.tasks);
  const loading = useTaskStore((s) => s.loading);
  const load = useTaskStore((s) => s.load);
  const tree = useTreeStore((s) => s.tree);
  // 没配 Gitea 就不出「提需求 / 提 Bug」（订阅 store，拿到那一刻就重画）
  const gitea = useTreeStore((s) => s.gitea);
  // 提单地址：模板路径由服务器运行期下发（各仓库文件名不一样）。
  // 订阅 gitea 是为了「运行期配置到位后重画一次」——地址本身在模块里取。
  const reqIssueUrl = gitea ? newIssueUrl('req') : null;
  const bugIssueUrl = gitea ? newIssueUrl('bug') : null;

  const dimensions = useMemo(() => tree?.dimensions ?? [], [tree]);

  /**
   * 每个维度一列、一个筛选器（`dim:<key>`）。列的顺序跟表格一致：
   * 类型 / 状态 / 创建人 / 负责人 → 各维度 → 优先级。
   */
  const filterFields = useMemo(() => {
    const shown = FILTER_FIELDS.filter((field) => field !== 'difficulty');
    const at = shown.indexOf('priority');
    return [
      ...shown.slice(0, at),
      ...dimensions.map((dim) => dimensionField(dim.key)),
      ...shown.slice(at),
    ] as TaskFilterField[];
  }, [dimensions]);

  const labelOf = (field: TaskFilterField): string => {
    if (isDimensionField(field)) {
      const key = dimensionKeyOf(field);
      return dimensions.find((dim) => dim.key === key)?.name ?? key;
    }
    return FILTER_FIELD_LABEL[field];
  };

  /**
   * 每列筛选项。
   *
   * 维度例外：它列的是 `# dimensions` 里登记的条目，哪怕眼下没有任务挂在上面
   * —— 筛选项是「维度坐标系」，不是数据里出现过的值。
   * 其余列只列数据里出现过的值（筛一个空档只会得到空表）。
   */
  const options = useMemo(() => {
    const map = {} as Partial<Record<TaskFilterField, TaskFilterOption[]>>;
    for (const field of FILTER_FIELDS) map[field] = taskFilterOptions(tasks, field, dimensions);
    for (const dim of dimensions) {
      map[dimensionField(dim.key)] = taskFilterOptions(tasks, dimensionField(dim.key), dimensions);
    }
    return map;
  }, [tasks, dimensions]);

  /**
   * 手动同步的冷却倒计时（秒）。
   *
   * 服务端本来就会挡（429 + Retry-After），这里再挡一层是给点击的人一个
   * 「为什么没反应」的答案：按钮自己置灰、把剩余秒数写在按钮上，不用弹 toast。
   * 只按**成功**同步计时 —— 失败了 `error` 有值，这里不进入冷却，可以立刻重试。
   */
  const [cooldownLeft, setCooldownLeft] = useState(0);

  useEffect(() => {
    if (cooldownLeft <= 0) return;
    const timer = window.setTimeout(() => setCooldownLeft((s) => s - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldownLeft]);

  const handleSync = async () => {
    await load(true);
    const state = useTaskStore.getState();
    if (state.error) return; // 同步失败：允许立刻重试，不进冷却
    const seconds = state.meta?.forceCooldownSeconds ?? 0;
    if (seconds > 0) setCooldownLeft(seconds);
  };

  const cooling = cooldownLeft > 0;

  return (
    <div className="toolbar-sub task-bar">
      <div className="task-bar-filters">
        {filterFields.map((field) =>
          // 创建人 / 负责人是自由输入，值没有全集，用下拉；其余列摊开成 chips
          field === 'author' || field === 'assignee' ? (
            <FilterSelect
              key={field}
              field={field}
              label={labelOf(field)}
              options={options[field] ?? []}
            />
          ) : (
            <FilterChips
              key={field}
              field={field}
              label={labelOf(field)}
              options={options[field] ?? []}
            />
          )
        )}
      </div>

      <div className="task-bar-actions">
        {/* 没配 Gitea、或这台服务器没有对应的 issue 模板 → 不出这个入口 */}
        {reqIssueUrl && (
          <a
            className="btn-ghost"
            href={reqIssueUrl}
            target="_blank"
            rel="noreferrer"
            title="在 Gitea 上提需求"
          >
            ✨ 提需求
          </a>
        )}
        {bugIssueUrl && (
          <a
            className="btn-ghost"
            href={bugIssueUrl}
            target="_blank"
            rel="noreferrer"
            title="在 Gitea 上提 Bug"
          >
            🐞 提 Bug
          </a>
        )}
        <button
          className="btn-ghost task-bar-sync"
          onClick={() => void handleSync()}
          disabled={loading || cooling}
          title={
            'step1: 从 Gitea 拉取全部 issue 写入后端数据库（tasks.db）；\n' +
            'step2: 从数据库刷新任务表。\n' +
            '本按钮立即执行两步，且有 10 秒防过载。\n' +
            '浏览器打开页面（包括 F5）时，会检查 Step1 TTL，超过 5 分钟会先跑 step1。'
          }
        >
          {loading ? '同步中…' : cooling ? `↻ 同步 (${cooldownLeft}s)` : '↻ 同步'}
        </button>
      </div>
    </div>
  );
}
