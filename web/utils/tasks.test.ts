/**
 * 任务表的纯函数：排序权重、搜索、产品过滤。
 *
 * 排序权重错了（比如把没填的优先级排到 P0 前面）肉眼很难发现 ——
 * 表看起来只是"顺序有点怪"，所以在这里钉住。
 */

import { describe, it, expect } from 'vitest';
import { TASK_WORKFLOW_STATUSES, type Task, type TaskSummary } from '../../shared/tasks.ts';
import type { Dimension } from '../../shared/types.ts';
import {
  FILTER_FIELDS,
  FILTER_NONE,
  compareTasks,
  defaultTaskFilters,
  filterTasks,
  matchesTaskFilters,
  dimensionMatches,
  personTip,
  relTime,
  sortTasks,
  taskFilterOptions,
  taskMatches,
  updatedTip,
  absTime,
  dimensionField,
  type TaskFilters,
  type TaskSortKey,
} from './tasks.ts';

/** 什么筛选都没开（不设置任何列） */
const noFilters = (): TaskFilters => ({});

const task = (number: number, over: Partial<Task> = {}): Task => ({
  number,
  title: `任务 ${number}`,
  giteaState: 'open',
  status: 'running',
  workflowStatus: 'running',
  statusSource: 'auto',
  priority: null,
  prioritySource: 'none',
  difficulty: null,
  difficultySource: 'none',
  dimensions: {},
  dimensionsSource: 'none',
  production: [],
  productionSource: 'none',
  assignees: [],
  labels: [],
  comments: 0,
  htmlUrl: '',
  body: '',
  note: '',
  extra: {},
  okrRefs: [],
  giteaChangeKinds: [],
  giteaChangeActor: '',
  syncedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const sortBy = (list: Task[], key: TaskSortKey) => [...list].sort((a, b) => compareTasks(a, b, key));

describe('排序', () => {
  it('编号按数比，不按字符串比', () => {
    const sorted = sortBy([task(9), task(10), task(2)], 'number');
    expect(sorted.map((t) => t.number)).toEqual([2, 9, 10]);
  });

  it('维度列：每个维度单独排，只比这一维的值', () => {
    const sorted = sortBy(
      [
        task(1, { dimensions: { region: ['B'], team: ['qa'] } }),
        task(2, { dimensions: { region: ['A'] } }),
        task(3, {}),
      ],
      'dim:region'
    );
    // 空值（''）排最前，然后按 A / B
    expect(sorted.map((t) => t.number)).toEqual([3, 2, 1]);
  });

  it('优先级：高 → 低，没填的最后', () => {
    const sorted = sortBy(
      [
        task(1, { priority: null }),
        task(2, { priority: 'P2' }),
        task(3, { priority: 'P3' }),
        task(4, { priority: 'P1' }),
      ],
      'priority'
    );
    expect(sorted.map((t) => t.number)).toEqual([4, 2, 3, 1]);
  });

  it('难度：高 → 低，没填的最后', () => {
    const sorted = sortBy(
      [
        task(1, { difficulty: null }),
        task(2, { difficulty: 'M' }),
        task(3, { difficulty: 'S' }),
        task(4, { difficulty: 'L' }),
      ],
      'difficulty'
    );
    expect(sorted.map((t) => t.number)).toEqual([4, 2, 3, 1]);
  });

  it('状态：还在动的在前，关闭沉底', () => {
    const sorted = sortBy(
      [
        task(1, { status: 'closed', giteaState: 'closed' }),
        task(2, { status: 'blocked' }),
        task(3, { status: 'running' }),
        task(5, { status: 'paused' }),
      ],
      'status'
    );
    expect(sorted.map((t) => t.number)).toEqual([3, 5, 2, 1]);
  });

  it('负责人：没指派的排后面', () => {
    const sorted = sortBy(
      [task(1, { assignees: ['张三'] }), task(2), task(3, { assignees: ['李四'] })],
      'assignee'
    );
    expect(sorted.map((t) => t.number)).toEqual([3, 1, 2]);
  });

  it('创建人：按名字排，没创建人的排后面', () => {
    const sorted = sortBy(
      [task(1, { author: '王五' }), task(2), task(3, { author: '安六' })],
      'author'
    );
    expect(sorted.map((t) => t.number)).toEqual([3, 1, 2]);
  });

  it('更新：按时间先后（缺时间的当 0）', () => {
    const sorted = sortBy(
      [
        task(1, { giteaUpdatedAt: '2026-12-05T00:00:00.000Z' }),
        task(2, { giteaUpdatedAt: '2026-12-01T00:00:00.000Z' }),
        task(3, { giteaUpdatedAt: '', updatedAt: '' }),
      ],
      'updatedAt'
    );
    expect(sorted.map((t) => t.number)).toEqual([3, 2, 1]);
  });
});

describe('置顶排序', () => {
  it('置顶的永远在最前，组内按当前列排', () => {
    const list = [task(2), task(1), task(3)];
    const pinned = new Set([1, 3]);
    expect(sortTasks(list, 'number', 'asc', pinned).map((t) => t.number)).toEqual([1, 3, 2]);
  });

  it('降序也不把置顶翻到末尾：置顶组内部倒序，未置顶仍在后面', () => {
    const list = [task(2), task(1), task(3)];
    const pinned = new Set([1, 3]);
    expect(sortTasks(list, 'number', 'desc', pinned).map((t) => t.number)).toEqual([3, 1, 2]);
  });

  it('没置顶时跟普通排序完全一样', () => {
    const list = [task(2), task(1), task(3)];
    expect(sortTasks(list, 'number', 'asc').map((t) => t.number)).toEqual([1, 2, 3]);
    expect(sortTasks(list, 'number', 'desc').map((t) => t.number)).toEqual([3, 2, 1]);
  });
});

describe('搜索', () => {
  const t = task(12, {
    title: '触觉传感器驱动',
    author: '赵六',
    authorLogin: 'zhaoliu',
    assignees: ['张三'],
    assigneeLogins: ['zhangsan'],
    labels: ['对齐'],
    dimensions: { productions: ['P:P1.3'] },
    note: '先做接口',
  });

  it('空词全命中', () => {
    expect(taskMatches(t, '   ')).toBe(true);
  });

  it('#12 认整个编号（#123 不该命中 #12）', () => {
    expect(taskMatches(t, '#12')).toBe(true);
    expect(taskMatches(task(123), '#12')).toBe(false);
  });

  it('不带井号的按子串搜；标题 / 创建人 / 负责人 / 标签 / 产品 / 备注都搜得到', () => {
    expect(taskMatches(t, '触觉')).toBe(true);
    expect(taskMatches(t, '赵六')).toBe(true);
    expect(taskMatches(t, '张三')).toBe(true);
    expect(taskMatches(t, '对齐')).toBe(true);
    expect(taskMatches(t, 'P1.3')).toBe(true);
    expect(taskMatches(t, '先做接口')).toBe(true);
    expect(taskMatches(t, '没有这个词')).toBe(false);
  });

  it('账号 id（登录名）跟显示名同等命中，带不带 @ 都认', () => {
    expect(taskMatches(t, 'zhangsan')).toBe(true);
    expect(taskMatches(t, '@zhangsan')).toBe(true);
    expect(taskMatches(t, 'zhaoliu')).toBe(true);
    expect(taskMatches(t, '@zhaoliu')).toBe(true);
    expect(taskMatches(t, 'nobody')).toBe(false);
  });
});

describe('人员悬停提示', () => {
  it('只显示账号 id（@login），不重复显示名', () => {
    expect(personTip('张三', 'zhangsan')).toBe('@zhangsan');
    expect(personTip('zhangsan', 'zhangsan')).toBe('@zhangsan');
  });

  it('没有登录名（老数据 / 已注销）：退回显示名，别给空提示', () => {
    expect(personTip('张三')).toBe('张三');
    expect(personTip('张三', '')).toBe('张三');
  });
});

describe('维度过滤', () => {
  it('all 全命中；none 只命中没挂任何维度的', () => {
    expect(dimensionMatches(task(1, { dimensions: { productions: ['P'] } }), 'all')).toBe(true);
    expect(dimensionMatches(task(1, { dimensions: { productions: ['P'] } }), 'none')).toBe(false);
    expect(dimensionMatches(task(1), 'none')).toBe(true);
  });

  it('选父条目连带子条目（productions:P 命中 productions:P:P1.3）', () => {
    const t = task(1, { dimensions: { productions: ['P:P1.3'] } });
    expect(dimensionMatches(t, 'productions:P')).toBe(true);
    expect(dimensionMatches(t, 'productions:P:P1.3')).toBe(true);
    expect(dimensionMatches(task(1, { dimensions: { productions: ['P'] } }), 'productions:P:P1.3')).toBe(false);
    expect(dimensionMatches(task(1, { dimensions: { productions: ['L:L1.0'] } }), 'productions:P')).toBe(false);
  });

  it('迁移前的旧数据（只存叶子代码）也按同一口径命中', () => {
    const legacy = task(1, { dimensions: { productions: ['P1.3'] } });
    expect(dimensionMatches(legacy, 'productions:P')).toBe(true);
    expect(dimensionMatches(legacy, 'productions:P:P1.3')).toBe(true);
    expect(dimensionMatches(legacy, 'productions:L')).toBe(false);
  });

  it('通用维度：teams / platform 一样能筛，互不串', () => {
    const t = task(1, { dimensions: { productions: ['P:P1.3'], teams: ['platform:web'] } });
    expect(dimensionMatches(t, 'teams:platform')).toBe(true);
    expect(dimensionMatches(t, 'teams:platform:web')).toBe(true);
    expect(dimensionMatches(t, 'teams:web')).toBe(false);
    expect(dimensionMatches(t, 'productions:P')).toBe(true);
    expect(dimensionMatches(task(2, { dimensions: { teams: ['platform'] } }), 'productions:P')).toBe(false);
  });
});

describe('相对时间', () => {
  it('取不到时间就是空串（不是 NaN）', () => {
    expect(relTime(null)).toBe('');
    expect(relTime('')).toBe('');
    expect(relTime('不是时间')).toBe('');
  });

  it('分钟 / 小时 / 天', () => {
    const now = Date.now();
    expect(relTime(new Date(now - 30 * 1000).toISOString())).toBe('刚刚');
    expect(relTime(new Date(now - 5 * 60000).toISOString())).toBe('5 分钟前');
    expect(relTime(new Date(now - 3 * 3600 * 1000).toISOString())).toBe('3 小时前');
    expect(relTime(new Date(now - 2 * 86400 * 1000).toISOString())).toBe('2 天前');
  });
});

describe('更新时间的悬停提示', () => {
  const at = '2026-12-07T22:05:11+08:00';

  it('没有变更记录：只给时间', () => {
    expect(updatedTip(task(1, { giteaUpdatedAt: at }))).toBe(absTime(at));
  });

  it('有变更：时间 · 人 · 操作类型', () => {
    const tip = updatedTip(
      task(1, {
        giteaUpdatedAt: at,
        giteaChangeActor: '李四',
        giteaChangeKinds: ['title', 'labels', 'comments_added'],
      })
    );
    expect(tip).toBe(`${absTime(at)} · 李四 · 修改标题、修改标签、新增评论`);
  });

  it('拿不到操作人：省掉这一段', () => {
    const local = '2026-12-01T00:00:00.000Z';
    expect(updatedTip(task(1, { updatedAt: local, giteaChangeKinds: ['body'] }))).toBe(
      `${absTime(local)} · 修改正文`
    );
  });
});

describe('列头筛选', () => {
  const a = task(1, {
    labels: ['Req', 'Info'],
    dimensions: { productions: ['P:P1.3'] },
    priority: 'P1',
    difficulty: 'M',
    status: 'running',
    assignees: ['张三'],
  });
  const b = task(2, {
    labels: [],
    dimensions: {},
    priority: null,
    difficulty: null,
    status: 'closed',
    giteaState: 'closed',
  });

  it('没开筛选时全过', () => {
    expect(matchesTaskFilters(a, noFilters())).toBe(true);
    expect(matchesTaskFilters(b, noFilters())).toBe(true);
  });

  it('多值列：任一所选值命中即可；空值要单独勾', () => {
    expect(matchesTaskFilters(a, { ...noFilters(), labels: ['Req'] })).toBe(true);
    expect(matchesTaskFilters(a, { ...noFilters(), labels: ['Req', 'Bug'] })).toBe(true);
    expect(matchesTaskFilters(a, { ...noFilters(), labels: ['Bug'] })).toBe(false);
    expect(matchesTaskFilters(b, { ...noFilters(), labels: [FILTER_NONE] })).toBe(true);
    expect(matchesTaskFilters(b, { ...noFilters(), labels: ['Req'] })).toBe(false);
  });

  it('单值列：没填的算「空白」，得单独勾才出现', () => {
    expect(matchesTaskFilters(b, { ...noFilters(), priority: [FILTER_NONE] })).toBe(true);
    expect(matchesTaskFilters(a, { ...noFilters(), priority: [FILTER_NONE] })).toBe(false);
    expect(matchesTaskFilters(a, { ...noFilters(), priority: ['P1'] })).toBe(true);
    expect(matchesTaskFilters(a, { ...noFilters(), priority: ['P2'] })).toBe(false);
  });

  it('每个维度一列：选父条目也命中子条目，只筛自己那一维', () => {
    const prod = dimensionField('productions');
    const team = dimensionField('team');
    expect(matchesTaskFilters(a, { [prod]: ['P'] })).toBe(true);
    expect(matchesTaskFilters(a, { [prod]: ['L'] })).toBe(false);
    expect(matchesTaskFilters(b, { [prod]: [FILTER_NONE] })).toBe(true);
    // team 这一列不认 productions 的值
    const withTeam = task(6, { dimensions: { productions: ['P:P1.3'], team: ['dev'] } });
    expect(matchesTaskFilters(withTeam, { [team]: ['dev'] })).toBe(true);
    expect(matchesTaskFilters(withTeam, { [team]: ['qa'] })).toBe(false);
    expect(matchesTaskFilters(withTeam, { [team]: [FILTER_NONE] })).toBe(false);
    expect(matchesTaskFilters(a, { [team]: [FILTER_NONE] })).toBe(true);
  });

  it('维度多选：任一命中即可', () => {
    const prod = dimensionField('productions');
    const l = task(3, { dimensions: { productions: ['L:L1.0'] } });
    const p = task(4, { dimensions: { productions: ['P:P2.0'] } });
    const none = task(5);
    const multi = { [prod]: ['P', 'L'] };
    expect(matchesTaskFilters(l, multi)).toBe(true);
    expect(matchesTaskFilters(p, multi)).toBe(true);
    expect(matchesTaskFilters(none, multi)).toBe(false);
    expect(matchesTaskFilters(l, { [prod]: ['P', FILTER_NONE] })).toBe(false);
  });

  it('几列同时筛：每列都得过', () => {
    expect(matchesTaskFilters(a, { ...noFilters(), status: ['running'], assignee: ['张三'] })).toBe(true);
    expect(matchesTaskFilters(a, { ...noFilters(), status: ['closed'], assignee: ['张三'] })).toBe(false);
  });

  it('负责人可以有多个：任一个命中即可；没人被指派要单独勾', () => {
    const two = task(4, { assignees: ['王五', '钟潇'] });
    expect(matchesTaskFilters(two, { ...noFilters(), assignee: ['王五'] })).toBe(true);
    expect(matchesTaskFilters(two, { ...noFilters(), assignee: ['钟潇'] })).toBe(true);
    expect(matchesTaskFilters(two, { ...noFilters(), assignee: ['赵六'] })).toBe(false);
    expect(matchesTaskFilters(two, { ...noFilters(), assignee: [FILTER_NONE] })).toBe(false);
    expect(matchesTaskFilters(b, { ...noFilters(), assignee: [FILTER_NONE] })).toBe(true);
    expect(taskFilterOptions([two, b], 'assignee').map((o) => o.value)).toEqual([
      FILTER_NONE,
      '王五',
      '钟潇',
    ]);
  });

  it('创建人：按名字筛，没创建人的算「无」', () => {
    const byWang = task(4, { author: '王五' });
    const byLi = task(5, { author: '李四' });
    const nobody = task(6);
    expect(matchesTaskFilters(byWang, { ...noFilters(), author: ['王五'] })).toBe(true);
    expect(matchesTaskFilters(byWang, { ...noFilters(), author: ['李四'] })).toBe(false);
    expect(matchesTaskFilters(nobody, { ...noFilters(), author: [FILTER_NONE] })).toBe(true);
    expect(matchesTaskFilters(byLi, { ...noFilters(), author: [FILTER_NONE] })).toBe(false);
    expect(taskFilterOptions([byWang, byLi, nobody], 'author').map((o) => o.value)).toEqual([
      FILTER_NONE,
      '李四',
      '王五',
    ]);
  });

  it('一个都不勾 = 什么都不显示', () => {
    expect(matchesTaskFilters(a, { ...noFilters(), status: [] })).toBe(false);
    expect(matchesTaskFilters(b, { ...noFilters(), status: [] })).toBe(false);
  });

  it('枚举列摆出整套档位，自由输入的列只列数据里出现过的值', () => {
    expect(taskFilterOptions([a, b], 'priority').map((o) => o.value)).toEqual([
      'P1',
      'P2',
      'P3',
      FILTER_NONE,
    ]);
    // 优先级的兜底项也叫「无」，排在最后
    expect(taskFilterOptions([a, b], 'priority').at(-1)).toEqual({
      value: FILTER_NONE,
      label: '无',
    });
    // 开放三档在前（默认就选中它们），关闭作为末尾的扩展项
    expect(taskFilterOptions([a, b], 'status').map((o) => o.label)).toEqual([
      '开发中',
      '挂起',
      '阻塞',
      '关闭',
    ]);
    expect(taskFilterOptions([a, b], 'labels').map((o) => o.value)).toEqual([
      'Info',
      'Req',
      FILTER_NONE,
    ]);
    // 类型列的兜底项叫「无」，且排在真实标签后面
    expect(taskFilterOptions([a, b], 'labels').at(-1)).toEqual({
      value: FILTER_NONE,
      label: '无',
    });
    expect(taskFilterOptions([a, b], 'author').map((o) => o.value)).toEqual([FILTER_NONE]);
  });

  it('每个维度一列：选项来自 `# dimensions` 的登记条目，互不串', () => {
    const dims: Dimension[] = [
      {
        key: 'region',
        name: '区域',
        order: 0,
        levels: [],
        source: 'okr',
        items: [
          {
            id: 'd1',
            code: 'A',
            name: '东区',
            path: ['A'],
            pathKey: 'A',
            color: '#3b82f6',
            colorExplicit: false,
            deleted: false,
            sections: [],
            children: [
              {
                id: 'd2',
                code: 'A1',
                name: 'A1',
                path: ['A', 'A1'],
                pathKey: 'A:A1',
                color: '#3b82f6',
                colorExplicit: false,
                deleted: false,
                sections: [],
                children: [],
              },
            ],
          },
          {
            id: 'd3',
            code: 'X',
            name: 'X',
            path: ['X'],
            pathKey: 'X',
            color: '#16a34a',
            colorExplicit: false,
            deleted: true,
            sections: [],
            children: [],
          },
        ],
      },
      {
        key: 'team',
        name: '团队',
        order: 1,
        levels: [],
        source: 'okr',
        items: [
          {
            id: 'd4',
            code: 'dev',
            name: '研发',
            path: ['dev'],
            pathKey: 'dev',
            color: '#e11d48',
            colorExplicit: false,
            deleted: false,
            sections: [],
            children: [],
          },
        ],
      },
    ];
    const hasRegion = task(1, { dimensions: { region: ['A:A1'] } });
    const noRegion = task(2, { dimensions: { team: ['dev'] } });

    // 登记过的条目都摆出来（哪怕没任务挂上去），下线的不摆，「无」在最后
    expect(
      taskFilterOptions([hasRegion, noRegion], dimensionField('region'), dims).map((o) => o.value)
    ).toEqual(['A', 'A:A1', FILTER_NONE]);
    expect(
      taskFilterOptions([hasRegion, noRegion], dimensionField('team'), dims).map((o) => o.value)
    ).toEqual(['dev', FILTER_NONE]);
    // 维度没登记 → 没有选项
    expect(taskFilterOptions([hasRegion], dimensionField('nope'), dims)).toEqual([]);
  });

  it('枚举列一个空值都没有时，不摆「空白」', () => {
    const full = task(3, { priority: 'P2', difficulty: 'S' });
    expect(taskFilterOptions([full], 'priority').map((o) => o.value)).toEqual(['P1', 'P2', 'P3']);
    expect(taskFilterOptions([full], 'difficulty').map((o) => o.value)).toEqual(['L', 'M', 'S']);
  });
});

describe('默认筛选：只看开放任务', () => {
  const running = task(1, { status: 'running' });
  const paused = task(2, { status: 'paused' });
  const blocked = task(3, { status: 'blocked' });
  const closed = task(4, { status: 'closed', giteaState: 'closed' });
  const all = [running, paused, blocked, closed];
  const numbers = (list: TaskSummary[]) => list.map((t) => t.number);

  it('默认只勾状态，且是全部开放档位；其余列不筛', () => {
    const filters = defaultTaskFilters();
    expect(filters.status).toEqual([...TASK_WORKFLOW_STATUSES]);
    // 只存「设置过的列」：其余列（含各维度列）没设置 = 不筛
    expect(Object.keys(filters)).toEqual(['status']);
  });

  it('每次调用都给一份新的状态数组（别共享可变值）', () => {
    expect(defaultTaskFilters().status).not.toBe(defaultTaskFilters().status);
  });

  it('默认筛掉关闭，其余全过', () => {
    expect(numbers(filterTasks(all, '', defaultTaskFilters()))).toEqual([1, 2, 3]);
  });

  it('清掉状态筛选（null）就重新看到关闭', () => {
    const filters = { ...defaultTaskFilters(), status: null };
    expect(numbers(filterTasks(all, '', filters))).toEqual([1, 2, 3, 4]);
  });

  it('多选：开放 + 关闭一起看，没勾的档位不出现', () => {
    const filters = { ...defaultTaskFilters(), status: ['running', 'closed'] };
    expect(numbers(filterTasks(all, '', filters))).toEqual([1, 4]);
  });
});

