/**
 * 顶栏：数据出处、保存状态、快捷键入口。
 *
 * 这里刻意只有"看"和"跳"的东西。**没有编辑开关**：能不能编辑由服务器决定
 * （`READONLY`，运行时，经 `/api/capabilities` 的 `canEdit` 下发）。
 * 不能编辑时界面上一条编辑入口都不出现。
 * **没有备份还原**：每次写盘前的备份照旧由服务器留着（`GET /api/backups` +
 * `POST /api/restore` 还在），只是没有界面入口 —— 需要时走接口，不必在顶栏
 * 常驻一个低频按钮。
 * **没有"全部折叠 / 全部展开"**：一按就把整棵树改样，想撤销只能一张张点回来，
 * 而这两个按钮几乎没人用（真要大面积折叠，切 tab 更直接）。折叠交给快捷键 a。
 *
 * **没有刷新按钮**（以前有过三个：「↻ OKR」/「↻ RDC」/「↻ ISSUE」）。
 * 三份数据都**没有"从别处重新获取"这回事**：
 *   - `OKR.md` 是服务器上的本地文件 —— 服务器每个请求都现读盘，
 *     "重新获取"重读的还是同一份；
 *   - `UserStory.csv` 得靠外部脚本从用户故事系统导出（要它的权限，页面办不了）；
 *   - Gitea issue 是自动缓存的，手动重取只会把别人的服务器刷得更勤。
 * 而"把数据铺到界面上"就是**刷新页面**（F5）：页面一打开，三份数据就都取过了
 * （CSV 走条件请求，没变就不重传；issue 走 5 分钟的本地缓存）。
 *
 * **"你看的这一版是几点的"收在一个「表格」图标里**（见 AboutPanel.tsx）——
 * 那话得有人说（不然看的人以为自己看的是最新的），但它是"信息"不是"动作"，
 * 常驻顶栏只是碍眼。想问的时候点开看一眼。
 */

import { useDeferredValue, useMemo, type CSSProperties } from 'react';
import logoMarkUrl from '../assets/logo-mark.png';
import { useTreeStore } from '../store/treeStore.ts';
import { useUiStore } from '../store/uiStore.ts';
import { SearchBar } from './SearchBar.tsx';
import { TabStrip } from './TabStrip.tsx';
import { TaskBar, TaskSearchBar } from './TaskBar.tsx';
import { AboutPanel } from './AboutPanel.tsx';
import { AuthControl } from './AuthControl.tsx';
import { filterTasks, relTime } from '../utils/tasks.ts';
import { useTaskStore } from '../store/taskStore.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

/**
 * Gitea 上的本仓库。
 *
 * 图标用的就是 Gitea 自己的 logo.svg（从站点上取下来的那份，放在 public/ 里），
 * 不是自己描的 —— 一眼认得出是哪个站点。图标地址跟着 BASE_URL 走，
 * 挂在子路径下时图标照样找得到。
 *
 * 仓库地址本身来自 `/api/capabilities`（下面按 `gitea.web` + `gitea.repo` 拼）——
 * 跟 KR 行尾 `#1` 指向的那个仓库是同一处，不两处各写一遍。
 */
const GITEA_LOGO_URL = `${RUNTIME_BASE}gitea.svg`;

export function Toolbar() {
  const tree = useTreeStore((s) => s.tree);
  const sourceInfo = useTreeStore((s) => s.sourceInfo);
  const saveState = useTreeStore((s) => s.saveState);
  const serverReadOnly = useTreeStore((s) => s.serverReadOnly);
  const setHelpOpen = useUiStore((s) => s.setHelpOpen);
  const setAboutOpen = useUiStore((s) => s.setAboutOpen);
  const helpOpen = useUiStore((s) => s.helpOpen);
  const view = useUiStore((s) => s.view);
  const setView = useUiStore((s) => s.setView);
  /** 没有 OKR 可看时（`OKR_ENABLE=0` / 没有 OKR.md）整个 OKR 屏不存在 */
  const okrEnabled = useTreeStore((s) => s.okrEnabled);
  /** 当前是不是 OKR 屏。两屏共用同一条 banner，第二行各放各的东西 */
  const onCanvas = okrEnabled && view === 'canvas';

  // 任务屏第一行的统计（当前显示 / 总数、最后同步什么时候）
  const tasks = useTaskStore((s) => s.tasks);
  const taskCount = tasks.length;
  const taskMeta = useTaskStore((s) => s.meta);
  const taskQuery = useUiStore((s) => s.taskQuery);
  const taskFilters = useUiStore((s) => s.taskFilters);
  /**
   * 计数用**延迟一拍**的搜索词 —— 跟任务表那边同一个口径、同一个延迟值，
   * 这样打字的时候数字和行数不会各走各的。
   */
  const deferredTaskQuery = useDeferredValue(taskQuery);
  /** 搜索 + 字段筛选之后还剩多少条 —— 跟任务表同一套口径 */
  const shownCount = useMemo(
    () => filterTasks(tasks, deferredTaskQuery, taskFilters).length,
    [tasks, deferredTaskQuery, taskFilters]
  );

  // 用户故事：树里只存标识，目录是运行时另外拉的 CSV
  const storiesError = useTreeStore((s) => s.storiesError);
  const issuesError = useTreeStore((s) => s.issuesError);
  const loadIssues = useTreeStore((s) => s.loadIssues);
  const loadStories = useTreeStore((s) => s.loadStories);

  const nodeCount = tree ? Object.keys(tree.nodes).length : 0;
  const krCount = tree
    ? Object.values(tree.nodes).reduce((a, n) => a + n.krs.length, 0)
    : 0;

  // 站点地址来自运行期 capabilities（订阅 store，拿到那一刻就重画）；
  // 没配 Gitea 就没有「在 Gitea 打开仓库」这个图标
  const gitea = useTreeStore((s) => s.gitea);
  const giteaRepoUrlValue = gitea ? `${gitea.web}/${gitea.repo}` : null;
  // 这套部署自己的名字（独立分发时来自用户项目 package.json 的 name）
  const appName = useTreeStore((s) => s.appName);

  return (
    <header className="toolbar">
      <div className="toolbar-row">
        <div className="toolbar-left">
          {/* 系统名：独立分发后显示这套部署自己的名字（capabilities 下发），
              没配就是默认名「逐日」。左边那枚「日轨」标志见 global.css 的
              .toolbar-brand::before：透明 PNG 当遮罩、颜色跟文字走。 */}
          <strong
            className="toolbar-brand"
            title={appName}
            style={{ '--logo-mark': `url("${logoMarkUrl}")` } as CSSProperties}
          >
            {appName}
          </strong>
          {/*
            OKR / 任务表：同一个东西的两种看法（树 vs 表），所以是分段开关，
            不是两个并排的按钮。任务表要整宽，它和 OKR 二选一。

            **没有 OKR 可看时整个开关藏掉**（`OKR_ENABLE=0` / 没有 OKR.md）：
            只剩任务表一屏，摆一个二选一的开关只会让人点进空画布。
          */}
          {okrEnabled && (
            <div className="view-switch" role="group" aria-label="切换视图">
              <button
                className={onCanvas ? 'is-active' : ''}
                aria-pressed={onCanvas}
                onClick={() => setView('canvas')}
              >
                OKR
              </button>
              <button
                className={!onCanvas ? 'is-active' : ''}
                aria-pressed={!onCanvas}
                onClick={() => setView('tasks')}
                title="Gitea issue 拉进本地库后的任务表（产品 / 优先级 / 难度 / 状态）"
              >
                Task
              </button>
            </div>
          )}
          {onCanvas ? (
            <span className="toolbar-stat">
              {nodeCount} 个目标 · {krCount} 条 KR
            </span>
          ) : (
            <span
              className="toolbar-stat"
              title={[
                shownCount === taskCount
                  ? `共 ${taskCount} 条（含已关闭）`
                  : `当前显示 ${shownCount} 条 / 共 ${taskCount} 条（含已关闭）`,
                taskMeta
                  ? `${gitea ? `Gitea ${gitea.repo} · ` : ''}本地库 ${taskMeta.dbPath
                      .split('/')
                      .pop()}${serverReadOnly ? ' · 只读模式' : ''}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n')}
            >
              {shownCount}/{taskCount} 条
              {taskMeta?.lastSyncedAt && <> · 最后同步 {relTime(taskMeta.lastSyncedAt)}</>}
            </span>
          )}
          {/*
            取不到的时候，告警本身就是重试入口。
            刷新按钮拆掉之后，这里是唯一的重试路子 —— 不然只能 F5 重来一遍。
            平时不占地方：只有真的取不到才出现。

            **CSV 不存在不算「取不到」** —— 用户故事清单是可选功能，
            没上传的那台机器上这一条压根不出现（见 treeStore 的 storiesMissing）。
          */}
          {onCanvas && storiesError && (
            <button
              className="toolbar-stat toolbar-warn toolbar-stat-retry"
              onClick={() => void loadStories()}
              title={`${storiesError}\n点一下重试`}
            >
              没取到用户故事数据 · 重试
            </button>
          )}
          {/* Gitea 的 issue 取不到：KR 上的 #编号还在（点得开），只是看不到标题和状态 */}
          {onCanvas && issuesError && (
            <button
              className="toolbar-stat toolbar-warn toolbar-stat-retry"
              onClick={() => void loadIssues()}
              title={`${issuesError}\n点一下重试`}
            >
              没取到 Gitea issue · 重试
            </button>
          )}
        </div>

        {onCanvas ? <SearchBar /> : <TaskSearchBar />}

        <div className="toolbar-right">
          {/* 存盘状态说的是 OKR.md —— 任务表那一屏不摆它。
              没有状态时整块不渲染：一个空 span 也会算进 flex 的 6px gap，
              两屏右边那排图标的宽度就会差 6px，切屏时搜索框跟着横跳。 */}
          {onCanvas && saveState !== 'idle' && (
            <span className={`save-state save-${saveState}`}>
              {saveState === 'saving' && '保存中…'}
              {saveState === 'saved' && '已写入 OKR.md'}
              {saveState === 'error' && '保存失败'}
            </span>
          )}

          {/* 服务器还活着、只是不让你改 —— 这跟"没有服务器"是两回事，说清楚 */}
          {serverReadOnly && (
            <span className="toolbar-stat" title={sourceInfo?.sourcePath}>
              只读模式
            </span>
          )}

          {/*
            「数据信息」：三份数据各自是哪一版、什么时候的。

            **为什么是个按钮而不是常驻的一行字**：那三份数据的时间在顶栏里
            是"信息"不是"动作"，可它占着的地方是顶栏最显眼的一格 ——
            常驻在那儿，看的人反而不会当真。收进一个按钮，问的时候点开看。

            图标跟右边那排（快捷键、Gitea）是同一套语言：24px、线性、无文字。
            画的是一张表（数据），不是那个 ⓘ（"说明"）—— 这里摆的是数据本身。
          */}
          <button
            className="btn-ghost toolbar-icon"
            onClick={() => setAboutOpen(true)}
            title="数据信息（各份数据的时间）"
            aria-label="数据信息"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              {/*
                一张表（外框 + 两道横线 + 一道竖线）—— "数据"的意思。

                **为什么不是那个 ⓘ**：ⓘ 说的是"关于/说明"，跟这张表里摆的
                三份数据没关系。表 / 数据集才是这里的东西。
              */}
              <rect
                x="3.5"
                y="5"
                width="17"
                height="14"
                rx="2"
                stroke="currentColor"
                strokeWidth="1.4"
              />
              <path d="M3.5 9.67h17" stroke="currentColor" strokeWidth="1.4" />
              <path d="M3.5 14.33h17" stroke="currentColor" strokeWidth="1.4" />
              <path d="M9.67 5v14" stroke="currentColor" strokeWidth="1.4" />
            </svg>
          </button>

          {/* 快捷键面板的入口。没人会凭空知道它 —— 这里放一个图标，
              免得整条画布交互只能靠"试"。图标比「?」这个字符更像按钮。

              **viewBox 收紧到图形本身**（"8 8 32 32"）：这两个叠着的菱形在
              原来那个 48×48 的画布里只占了 30×30 —— 画到 24px 的按钮上就只剩
              15px，看着比旁边那个撑满的表格图标小一圈。斜着的形状尤其吃亏：
              它的"视觉大小"比外接矩形小，所以画布得贴着它裁。 */}
          <button
            className="btn-ghost toolbar-icon"
            onClick={() => setHelpOpen(!helpOpen)}
            title="键盘快捷键 (h / ?)"
            aria-label="键盘快捷键"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="8 8 32 32"
              fill="none"
              aria-hidden="true"
            >
              {/* 交叠的两个菱形 */}
              <path
                d="M14 18 L21 12.5 Q24 10 27 12.5 L34 18
                  Q37 20.5 34 23 L27 28.5 Q24 31 21 28.5 L14 23
                  Q11 20.5 14 18 Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />

              <path
                d="M14 25 L21 19.5 Q24 17 27 19.5 L34 25
                  Q37 27.5 34 30 L27 35.5 Q24 38 21 35.5 L14 30
                  Q11 27.5 14 25 Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          {/* 源码在 Gitea 上。图标直接取自 Gitea 自己的 logo.svg，
              不是自己描的 —— 一眼认得出是哪个站点。没配 Gitea 就不显示。 */}
          {giteaRepoUrlValue && (
            <a
              className="btn-ghost toolbar-icon"
              href={giteaRepoUrlValue}
              target="_blank"
              rel="noreferrer"
              title={`在 Gitea 上打开 ${gitea?.repo}`}
              aria-label="在 Gitea 上打开仓库"
            >
              <img src={GITEA_LOGO_URL} alt="Gitea" width="17" height="17" />
            </a>
          )}

          {/* 登录 / 当前账号：钉在最右端。登录后只显示头像 + 名字，
              身份、账号、团队和「退出」都收在点开的下拉里（见 AuthControl）。 */}
          <AuthControl />
        </div>
      </div>

      {/*
        第二行两屏各放各的：OKR 屏是 tab 条，任务屏是筛选 chips + 同步。
        两行同高（.toolbar-sub），切屏时 banner 不会跳一下。
      */}
      {onCanvas ? <TabStrip /> : <TaskBar />}

      {/* 「数据信息」那张遮罩：内容挂在 body 上（createPortal），
          不受顶栏的 overflow / 层级影响 —— 跟快捷键那张表一个路子。
          放在 <header> 里只是因为它是这儿唯一的出口。 */}
      <AboutPanel />
    </header>
  );
}