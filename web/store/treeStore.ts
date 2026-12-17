/**
 * 全局状态：树 + 选中 + 折叠 + 搜索 + 面板 + 保存状态 + 提示。
 *
 * 侧边面板有两个维度，别混在一起：
 *   - `panelId`：面板在讲哪张卡（双击卡片进的是**只读详情**）
 *   - `panelEditing`：面板当前能不能改（详情里点「编辑」才为真）
 * 只读详情永远能开（服务器只读、大屏演示照样要看内容），只是编辑态进不去。
 *
 * 能不能编辑只看**服务器**（`GET /api/capabilities` 的 `canEdit`，当前 = 没开
 * `READONLY`）。不再看构建期：独立分发后，别人 `vite build` 出来的产物
 * 也要能编辑 OKR.md —— 「这份产物是不是开发版」不该决定装完能不能用。
 *
 * UI 上一律走 `useCanEdit()`，不能编辑时不出现任何编辑入口。
 *
 * 编辑范围刻意限制在「当前卡片」：标题 / 状态 / 描述 / KR（含增删），
 * 不提供子目标的新增、删除、改父级 —— 那是树结构操作，不是卡片编辑。
 */

import { create } from 'zustand';
import type { Tree, TreeNode, SourceInfo, UserStory } from '../../shared/types.ts';
import type { AuthInfo } from '../../shared/auth.ts';
import { api, ApiError } from '../api/client.ts';
import { fetchUserStories, UserStoriesMissingError } from '../api/userStories.ts';
import {
  fetchIssues,
  readIssuesCache,
  writeIssuesCache,
  isIssuesCacheFresh,
  type GiteaIssue,
} from '../api/issues.ts';
import { searchTree, type SearchResult } from '../utils/highlight.ts';
import { setRuntimeLinks, type GiteaLinks, type StoryLinks } from '../config.ts';
import { initialAppName } from '../appName.ts';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  message: string;
}

interface TreeState {
  tree: Tree | null;
  loading: boolean;
  loadError: string | null;

  /**
   * 这份数据的出处：源文件路径 + 修改时间。
   *
   * 服务器上那个活的 OKR.md（写一次就变一次）。
   * 页面靠它说清"你看到的这一版是什么时候的" —— 顶栏「↻ OKR」的悬停提示用它。
   */
  sourceInfo: SourceInfo | null;

  /**
   * 用户故事目录（CSV 查表来的）。
   *
   * **不进树**：CSV 每天都在变，OKR.md 很少变。树里只存 `#ABC-xxxx` 这样的
   * 标识，这份目录是运行时另外拉来的 —— 更新 CSV 不需要重建站点。
   */
  stories: Record<string, UserStory> | null;
  /** 取 CSV 时的错误（网络挂了 / HTTP 500 / 解析不出东西）。
   *  **文件不存在不算错误** —— 见 `storiesMissing`。 */
  storiesError: string | null;
  /**
   * 用户故事 CSV **不存在**（HTTP 404）。
   *
   * 这台机器没装这个功能：顶栏不报警告，「数据信息」里也不列这一行。
   * 只有真的出故障（网络 / 500 / 解析失败）才进 `storiesError`。
   */
  storiesMissing: boolean;
  /** CSV 解析出来的问题（列数对不上之类），不静默丢 */
  storiesWarnings: string[];
  /**
   * CSV 自己的修改时间（Last-Modified）。
   *
   * 就是"这份用户故事是哪天的" —— 看的人关心的是这个，不是"我什么时候拉的"。
   * 顶栏「N 条用户故事已关联」的悬停提示里用它。
   */
  storiesMtime: string | null;
  /** 正在取 */
  storiesLoading: boolean;

  /**
   * Gitea issue 目录（运行时从 Gitea 拉的）。
   *
   * 跟用户故事那份目录一个位置：树里只存 `#1` 这样的编号，标题和状态在这里查。
   * **不进树**：issue 开着关着会变，树很少变。
   */
  issues: Record<string, GiteaIssue> | null;
  /** 取 issue 时的错误（连不上 Gitea、仓库不对…） */
  issuesError: string | null;
  /** 拉取过程中的问题（某一页没取到之类），不静默丢 */
  issuesWarnings: string[];
  /**
   * 上次取到 issue 的时间（"数据信息"面板里说"什么时候取的"）。
   *
   * 注意跟 issue 的"状态"不是一回事：issue 开着关着会变，但这份目录是**某一刻**
   * 从 Gitea 拉的快照 —— 说清楚是什么时候拉的，看的人才知道它可能有多旧。
   */
  issuesFetchedAt: string | null;
  /** 正在取 */
  issuesLoading: boolean;

  /**
   * 服务器是否只读（`READONLY=1`）。
   */
  serverReadOnly: boolean;
  /**
   * 能不能给编辑入口（服务器 capabilities 下发，当前 = 服务器没开只读）。
   * 还没拿到 capabilities 时是 false —— 别在拿到之前把编辑入口亮出来。
   */
  canEdit: boolean;
  /**
   * 这一屏有没有 OKR 可看（`capabilities.okrEnabled`）。
   *
   * false = 只显示任务表（`OKR_ENABLE=0`，或者服务器上没有 OKR.md）：
   * 顶栏藏掉「OKR | Task」切换，直接落在任务表。老服务器不下发这个字段，
   * 按 true 处理 —— 老行为不变。
   */
  okrEnabled: boolean;
  /**
   * 评论框要不要取「最新一条评论」做预览（`capabilities.commentPreview`）。
   *
   * false = 服务器关掉了（`TASK_COMMENT_PREVIEW=0`）：前端连请求都不发，
   * 只保留「写评论」。老服务器不下发这个字段，按 true 处理。
   */
  commentPreview: boolean;
  /**
   * Gitea 站点信息（运行期 capabilities 下发）。null = 没配，链接降级成纯文本。
   */
  gitea: GiteaLinks | null;
  /**
   * 这套部署自己的名字（顶栏品牌位）。
   *
   * 初值来自页面注入的 `window.__OKR_APP__`（见 web/appName.ts，生产和开发
   * 两条路都会注入），所以首屏就是对的；capabilities 回来后再以它为准。
   * 老服务器不带这字段时沿用初值。
   */
  appName: string;
  /** chasun 引擎版本（页脚版权行）；老服务器不下发就是空串，页脚不挂版本段 */
  engineVersion: string;
  /**
   * 用户故事系统站点信息（运行期 capabilities 下发）。null = 没配。
   */
  story: StoryLinks | null;
  /**
   * 登录状态：现在是谁、他在 Gitea 里是什么身份（服务器配了 OAuth 时才有内容）。
   *
   * **只是显示用**（顶栏的 AuthControl）：它不参与任何「能不能编辑」的判断 ——
   * 能不能编辑只看 `canEdit`。要按身份拦操作是下一阶段的事。
   */
  auth: AuthInfo;
  /**
   * 面板当前展示的卡片 id；null = 面板关闭。与 selectedId 分开，关面板不取消选中。
   *
   * 面板开着的时候它**跟着选中态走**：选中换到别的卡，面板就换成那张
   * （见 followSelection）。
   */
  panelId: string | null;
  /** 面板是否处于可编辑状态（false = 只读详情） */
  panelEditing: boolean;

  selectedId: string | null;

  /**
   * 镜头要对准哪张卡（null = 不用对准）。
   *
   * 只有"从分享链接进来"才会置上：那种情况下人就是冲着这张卡来的，
   * 镜头得落在它身上，而不是把整棵树框一遍。
   *
   * 与 selectedId 分开：选中态是"用户在看哪张卡"（一直跟着），
   * 这个是"一次性把镜头放到某张卡上"（放到就算数，随即清掉）。
   */
  focusId: string | null;

  /**
   * 当前 tab。`null` = 「全部」tab（只摆 4 张顶层卡），否则是该顶层 O 的 nodeId。
   *
   * tab 只是「画哪棵子树」的开关，不改变 `collapsedIds`：同一个 O1-1 在哪个 tab 里
   * 折叠状态都该一致，分开存会出现"刚才明明展开着怎么又缩回去了"。
   */
  activeRoot: string | null;

  collapsedIds: Set<string>;

  /**
   * 搜索词：**输入框里的字**，立刻更新。
   *
   * 扫描结果在 search 上，**去抖 200ms** 后才跟上 —— 打字时每敲一下都扫整棵
   * 树太浪费。两者分开之后，"刚打完字就按 Enter"能拿到刚打的那几个字：
   * focusNextMatch 会先把欠着的扫描补上（flushSearch）。
   */
  searchTerm: string;
  /** 扫描结果：命中哪些卡、命中在哪（去抖后才更新） */
  search: SearchResult;

  saveState: SaveState;
  toasts: Toast[];

  /* ---- actions ---- */
  /**
   * 取整棵树（服务器上那份 OKR.md）。
   *
   * **页面打开时取一次**，没有第二个入口 —— 顶栏没有刷新按钮
   * （见 components/Toolbar.tsx 的文件头：那份文件是本地文件，
   * "重新获取"重读的还是同一份）。要新的就刷新页面。
   */
  load: () => Promise<void>;
  /** 取用户故事 CSV（每天才更新一次，所以靠刷新页面触发，不是轮询） */
  loadStories: () => Promise<void>;
  /** 取 Gitea issue 目录（页面打开时自动取一次；缓存 5 分钟内不重复问 Gitea） */
  loadIssues: () => Promise<void>;

  select: (id: string | null) => void;
  setActiveRoot: (rootId: string | null) => void;
  /**
   * 「全部」tab 里点一张顶层卡：切到它自己的 tab，**并选中它**。
   *
   * 为什么要选中：地址栏里带的是"你正在看的那张卡"。只切 tab 不选中的话，
   * 就没有东西可写进 URL，分享出去的链接指不到这张卡。
   * 切过去之后它就是那个 tab 的顶卡，选中它正好当"你在这儿"的锚点。
   */
  enterRoot: (rootId: string) => void;
  /**
   * 深链定位：切到这张卡所在的 tab、展开被折叠的上级、选中它，并让镜头对准它。
   *
   * 一次 set() 写完 —— setActiveRoot 会清掉 selectedId，分两步写等于自己把
   * 刚选中的卡又抹了（focusNextMatch 也是这么绕过去的）。
   */
  focusCard: (nodeId: string) => void;
  /** 镜头已经对到那张卡了，把这个请求清掉 */
  clearFocus: () => void;
  /** nodeId 属于哪个顶层 O；本身就是顶层时返回自己 */
  rootOf: (nodeId: string) => string | null;
  /** 打开面板；id 为 null 等于关闭。mode 缺省 'view' —— 双击进的是只读详情 */
  openPanel: (id: string | null, mode?: 'view' | 'edit') => void;
  /**
   * 双击 / Enter 的动作：**详情开着就关掉，没开或开着别的卡就打开这张**。
   *
   * 两条入口共用这一个动作，免得"什么算开着"在两处各写一遍、慢慢走样。
   * 正在编辑时不动它 —— 一脚把表单踢掉既突然，又像是在说改动丢了
   * （要退出编辑用面板里的「完成」）。
   */
  toggleDetail: (id: string) => void;
  closePanel: () => void;
  /** 面板内切只读 / 可编辑 */
  setPanelEditing: (on: boolean) => void;

  toggleCollapse: (id: string) => void;

  setSearchTerm: (term: string) => void;
  /** 立刻扫一遍，不等去抖（Enter 跳命中前要用） */
  flushSearch: () => void;
  /** 清掉搜索词和所有高亮 */
  clearSearch: () => void;
  focusNextMatch: (dir?: 1 | -1) => string | null;

  applyTree: (tree: Tree) => void;

  pushToast: (kind: Toast['kind'], message: string) => void;
  dismissToast: (id: number) => void;

  /**
   * 包一层：写操作失败时统一弹 toast 并置 saveState=error。
   *
   * `fn` 除了树和结果，还可以带上服务端算好的数据出处（文件刚写完的修改时间）——
   * 带上它，"你看到的这一版"就跟着往前走。
   */
  runWrite: <T>(
    label: string,
    fn: () => Promise<{ tree: Tree; result: T; source?: SourceInfo | null }>
  ) => Promise<T | null>;
}

let toastSeq = 0;
/** 保存成功后的回 idle 定时器 */
let savedTimer: ReturnType<typeof setTimeout> | null = null;

export const useTreeStore = create<TreeState>((set, get) => {
  /**
   * 搜索扫描的去抖定时器。
   *
   * **住在 store 里，不在组件里**：搜索词现在也住在 store 里（`searchTerm`），
   * 组件不再自己留一份 `local`。两份词迟早走岔 —— 一份是框里显示的、一份是
   * 正在扫的，"搜出来的"和"看到的"对不上。
   */
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** 上一次扫描用的词：跟当前词不一样，就说明有欠着的扫描 */
  let scannedTerm = '';

  /**
   * 立刻重扫整棵树：树的形状变了（载入、写回），或者去抖到了。
   *
   * 搜索结果是一个**新的对象**（新的 matchedNodeIds 数组）—— 订阅它的组件
   * 会重排一次画布。所以别为"其实没变"的搜索重扫（见 flushSearch）。
   */
  const rescan = () => {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    const tree = get().tree;
    const term = get().searchTerm;
    scannedTerm = term;
    set({
      search: tree
        ? searchTree(tree, term)
        : { term: '', matchedNodeIds: [], matches: [] },
    });
  };

  /**
   * 面板跟着选中态走：面板开着的时候换了一张卡，它就换成那张卡。
   *
   * 只在**只读详情**下跟随 —— 正在编辑时换卡会把表单踢掉，用户正输的东西
   * 会跟着没掉。面板没开着也不主动开：选中一张卡不等于要看它的详情。
   */
  const followSelection = (id: string | null) => {
    if (!id) return;
    const s = get();
    if (!s.panelId || s.panelEditing) return;
    if (s.panelId === id) return;
    get().openPanel(id, 'view');
  };

  return {
    tree: null,
    loading: false,
    loadError: null,
    sourceInfo: null,
    stories: null,
    storiesError: null,
    storiesMissing: false,
    storiesWarnings: [],
    storiesMtime: null,
    storiesLoading: false,

    issues: null,
    issuesError: null,
    issuesWarnings: [],
    issuesFetchedAt: null,
    issuesLoading: false,

    serverReadOnly: false,
    canEdit: false,
    okrEnabled: true,
    commentPreview: true,
    gitea: null,
    appName: initialAppName(),
    engineVersion: '',
    story: null,
    auth: { user: null, identity: null },
    panelId: null,
    panelEditing: false,

    selectedId: null,
    focusId: null,

    activeRoot: null,

    collapsedIds: new Set<string>(),

    searchTerm: '',
    search: { term: '', matchedNodeIds: [], matches: [] },

    saveState: 'idle',
    toasts: [],

    async load() {
      set({ loading: true, loadError: null });
      try {
        // capabilities 单独 try：拿不到就沿用当前值，
        // 让真实写操作的 403 来兜底，而不是整个页面都打不开。
        // （能不能编辑还有构建期那一层 —— 见文件头。）
        // 它顺带带回"这份数据是哪一版"（源文件 + 修改时间）。
        try {
          const caps = await api.getCapabilities();
          // 站点地址装进 web/config.ts（链接拼接都从那儿取）
          setRuntimeLinks(caps);
          set({
            serverReadOnly: caps.readOnly,
            canEdit: caps.canEdit ?? !caps.readOnly,
            // 老服务器不带 okr：按「有 OKR」处理，老行为不变
            okrEnabled: caps.okrEnabled ?? true,
            // 老服务器不带 commentPreview：按「开」处理，老行为不变
            commentPreview: caps.commentPreview ?? true,
            gitea: caps.gitea ?? null,
            // 老服务器不下发 app：沿用首屏那个名字，不把品牌位闪空
            appName: caps.app?.name || get().appName,
            engineVersion: caps.app?.engine ?? '',
            story: caps.story ?? null,
            sourceInfo: caps.source,
            // 老服务器不带 auth 字段：按「没登录」显示，顶栏不出现登录入口
            auth: caps.auth ?? { user: null, identity: null },
          });
        } catch {
          /* 忽略，沿用当前值 */
        }
        const tree = await api.getTree();
        // 面板里的卡片可能已经被别人删了，关掉面板避免对着一片空气
        const panelId = get().panelId && tree.nodes[get().panelId!] ? get().panelId : null;
        set({ tree, loading: false, panelId });
        // 顶层 O 被外部删掉了就退回「全部」，别停在一个画不出东西的 tab 上
        const root = get().activeRoot;
        if (root && !tree.nodes[root]) set({ activeRoot: null });
        // 树换了 → 命中集合全变了，立刻重扫（不等去抖）
        rescan();
      } catch (err) {
        set({ loading: false, loadError: (err as Error).message });
      }
    },

    /**
     * 取用户故事 CSV。
     *
     * **失败不阻塞页面**：CSV 没上传是常态（那台机器没这个文件），
     * 关联降级为空，其余功能照常。**文件不存在不算错误**（不报警告、
     * 「数据信息」里不列）；真出故障才把错误摆到顶栏，让人知道"为什么没有关联"。
     */
    async loadStories() {
      if (get().storiesLoading) return;
      set({ storiesLoading: true, storiesError: null });
      try {
        const { stories, errors, mtime } = await fetchUserStories();
        set({
          stories,
          storiesWarnings: errors,
          storiesError: null,
          storiesMtime: mtime,
          storiesLoading: false,
        });
      } catch (err) {
        // 文件不存在 = 没这个功能，不是错误：不报警告，「数据信息」里也不列
        const missing = err instanceof UserStoriesMissingError;
        set({
          stories: null,
          storiesError: missing ? null : (err as Error).message,
          storiesMissing: missing,
          storiesWarnings: [],
          storiesMtime: null,
          storiesLoading: false,
        });
      }
    },

    /**
     * 取 Gitea issue 目录。
     *
     * **缓存优先**：Gitea 是别人的服务器，不该被我们刷。缓存（浏览器 localStorage）
     * 5 分钟内还是新鲜的，就直接用它，不发请求。
     *
     * **没有"强制重取"**：手动重取只会把 Gitea 刷得更勤，而 issue 开着关着
     * 一天里也变不了几次。刷新页面（F5）就是刷新全部数据的入口，issue 跟着走
     * —— 缓存过期才真的去问 Gitea。
     *
     * **失败不阻塞页面**：连不上 Gitea 就只有编号、没有标题和状态，其余照常。
     * 错误摆到顶栏，让人知道"为什么看不到 issue 的状态"。
     */
    async loadIssues() {
      if (get().issuesLoading) return;
      const cached = readIssuesCache();
      if (isIssuesCacheFresh(cached)) {
        set({
          issues: cached!.issues,
          issuesError: null,
          issuesFetchedAt: new Date(cached!.fetchedAt).toISOString(),
        });
        return;
      }
      set({ issuesLoading: true, issuesError: null });
      try {
        const { issues, errors } = await fetchIssues();
        writeIssuesCache(issues);
        set({
          issues,
          issuesWarnings: errors,
          issuesError: null,
          issuesFetchedAt: new Date().toISOString(),
          issuesLoading: false,
        });
      } catch (err) {
        set({
          issues: null,
          issuesError: (err as Error).message,
          issuesWarnings: [],
          issuesLoading: false,
        });
      }
    },

    select(id) {
      // 手动选了别的卡 → 之前那个"镜头对准它"的请求作废（不然镜头会抢过去）
      set({ selectedId: id, focusId: null });
      followSelection(id);
    },

    setActiveRoot(rootId) {
      if (get().activeRoot === rootId) return;
      // 面板和选中态都指向一张「这个 tab 里看不见」的卡，没有意义：
      // 留着面板像在看一张不在眼前的卡，留着选中态则会在 fit 之后
      // 又被 setCenter 抢走镜头。
      set({ activeRoot: rootId, panelId: null, panelEditing: false, selectedId: null });
    },

    enterRoot(rootId) {
      // 「全部」tab 里点顶层卡 = 切到它自己的 tab + 选中它。
      // 一次 set() 写完（setActiveRoot 会清 selectedId）。
      set({
        activeRoot: rootId,
        panelId: null,
        panelEditing: false,
        selectedId: rootId,
        focusId: null,
      });
    },

    focusCard(nodeId) {
      const tree = get().tree;
      const node = tree?.nodes[nodeId];
      if (!tree || !node) return;
      const root = get().rootOf(nodeId);

      // 折叠的上级要先展开 —— 不展开的话那张卡根本不在图里
      // （buildFlow 碰到折叠节点就停，子节点不进图），镜头也就无从对准。
      const collapsed = new Set(get().collapsedIds);
      let p = node.parentId;
      let guard = 0;
      while (p && guard++ < 64) {
        collapsed.delete(p);
        p = tree.nodes[p]?.parentId ?? null;
      }

      // 一次 set()：切 tab + 展开上级 + 选中 + 镜头对准，全在一帧里完成。
      // 分开写的话 setActiveRoot 会把 selectedId 抹掉，等于自己把刚选中的卡又清了。
      set({
        activeRoot: root,
        collapsedIds: collapsed,
        selectedId: nodeId,
        focusId: nodeId,
        panelId: null,
        panelEditing: false,
      });
    },

    clearFocus() {
      if (get().focusId === null) return;
      set({ focusId: null });
    },

    rootOf(nodeId) {
      const tree = get().tree;
      if (!tree) return null;
      let n = tree.nodes[nodeId];
      if (!n) return null;
      let guard = 0;
      while (n.parentId && guard++ < 64) {
        const p = tree.nodes[n.parentId];
        if (!p) break;
        n = p;
      }
      return n.level === 1 ? n.id : null;
    },

    openPanel(id, mode = 'view') {
      if (id === null) {
        set({ panelId: null, panelEditing: false });
        return;
      }
      // 只读详情不受编辑开关限制：不能编辑时（服务器只读）
      // 照样要看内容，只是进不去编辑态。
      set((s) => ({
        panelId: id,
        panelEditing: mode === 'edit' && s.canEdit,
      }));
    },

    toggleDetail(id) {
      const s = get();
      // 开着同一张的详情 → 关掉；开着别的卡 / 没开 → 换成这张
      if (s.panelId === id) {
        // 正在编辑就当没看见：把表单一脚踢掉既突然，又像是在说改动丢了
        if (!s.panelEditing) s.closePanel();
        return;
      }
      s.openPanel(id, 'view');
    },

    closePanel() {
      set({ panelId: null, panelEditing: false });
    },

    setPanelEditing(on) {
      set((s) => ({ panelEditing: on && s.canEdit }));
    },

    toggleCollapse(id) {
      const next = new Set(get().collapsedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      set({ collapsedIds: next });
    },

    /**
     * 改搜索词。
     *
     * **词立刻进 store**（框里显示的就是它），**扫描去抖 200ms** ——
     * 打字时每敲一下都扫整棵树太浪费。
     */
    setSearchTerm(term) {
      if (term === get().searchTerm) return;
      set({ searchTerm: term });
      if (searchTimer !== null) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = null;
        rescan();
      }, 200);
    },

    /**
     * 立刻扫一遍，不等去抖。
     *
     * 给"刚打完字就按 Enter"用：去抖还没到的时候，命中集合还是上一个词的，
     * 跳过去的是张不相干的卡。宁可多扫一次，也不能跳错地方。
     */
    flushSearch() {
      if (scannedTerm === get().searchTerm) return;
      rescan();
    },

    /** 清掉搜索词和所有高亮（框里的字也一并清掉） */
    clearSearch() {
      set({ searchTerm: '' });
      rescan();
    },

    focusNextMatch(dir = 1) {
      // 先把欠着的扫描补上：去抖还没到的时候，命中集合还是上一个词的，
      // 按 Enter 会跳到一张不相干的卡。宁可多扫一次，也不能跳错地方。
      get().flushSearch();
      const { search, selectedId, tree, rootOf, activeRoot } = get();
      if (!tree || search.matchedNodeIds.length === 0) return null;
      const list = search.matchedNodeIds;
      const cur = selectedId ? list.indexOf(selectedId) : -1;
      const next = list[(cur + dir + list.length) % list.length];
      // 命中在别的 tab 就顺手切过去。搜索是全局的（tab 上显示各自分支的命中数），
      // 不跟着切的话连按 Enter 会连着按几次没反应。
      const root = rootOf(next);
      const open = get().panelId !== null;
      set({
        selectedId: next,
        // 换 tab 时面板也跟着换到那张卡：切过去之后那张卡就在眼前，
        // 面板还开着别的那张反而对不上。面板本来没开就不开。
        // 这里不管"正在编辑"——换 tab 本身就换了卡，表单留着只会更乱。
        ...(root && root !== activeRoot
          ? { activeRoot: root, panelId: open ? next : null, panelEditing: false }
          : {}),
      });
      followSelection(next);
      return next;
    },

    applyTree(tree) {
      set({ tree });
      // 树换了 → 命中集合全变了，立刻重扫
      rescan();
    },

    pushToast(kind, message) {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts, { id, kind, message }] }));
      setTimeout(() => get().dismissToast(id), kind === 'error' ? 8000 : 3500);
    },

    dismissToast(id) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },

    async runWrite(label, fn) {
      set({ saveState: 'saving' });
      try {
        const { tree, result, source } = await fn();
        // 写接口都在文件锁内重算过整棵树，直接落盘状态，不做乐观更新 → 回滚那一套
        get().applyTree(tree);
        // 文件刚被写过，"你看到的这一版"也跟着往前走。
        // 服务端把新的修改时间带回来了 —— 用它，不用本地时钟猜（服务器和浏览器未必同一台机器）。
        if (source) set({ sourceInfo: source });
        set({ saveState: 'saved' });
        // 「已保存」只是短暂反馈，停一会儿就回到 idle，
        // 否则工具栏会一直挂着"已写入 OKR.md"，看不出后面还有没有在存
        if (savedTimer !== null) clearTimeout(savedTimer);
        savedTimer = setTimeout(() => set({ saveState: 'idle' }), 2500);
        return result;
      } catch (err) {
        if (savedTimer !== null) clearTimeout(savedTimer);
        set({ saveState: 'error' });
        const apiErr = err as ApiError;
        const hint = apiErr instanceof ApiError && apiErr.isLockBusy
          ? '（文件被其它进程占用，稍后会自动重试）'
          : '';
        get().pushToast('error', `${label}失败：${(err as Error).message}${hint}`);
        return null;
      }
    },
  };
});

/* ----------------- 派生选择器 ----------------- */

/**
 * 能不能编辑。这是唯一的判定入口，UI 全部走它，
 * 免得"面板能打开但保存 403"这类前后端不一致。
 *
 * 判定在服务器（`GET /api/capabilities` 的 `canEdit`）：服务器没开只读就有编辑入口。
 */
export function useCanEdit(): boolean {
  return useTreeStore((s) => s.canEdit);
}

/**
 * 这一屏有没有 OKR 可看。false 时只显示任务表（藏掉视图切换与画布）。
 * 还没拿到 capabilities 时是 true —— 先按老行为画，别让首屏闪成任务表。
 */
export function useOkrEnabled(): boolean {
  return useTreeStore((s) => s.okrEnabled);
}

export function useSelectedNode(): TreeNode | null {
  return useTreeStore((s) =>
    s.tree && s.selectedId ? (s.tree.nodes[s.selectedId] ?? null) : null
  );
}

/** 面板正在展示的卡片；面板关闭或节点已消失时为 null */
export function usePanelNode(): TreeNode | null {
  return useTreeStore((s) =>
    s.tree && s.panelId ? (s.tree.nodes[s.panelId] ?? null) : null
  );
}

/** 统计某节点下（不含自身）的子孙数量，用于"折叠了 N 个" */
export function useDescendantCount(id: string): number {
  return useTreeStore((s) => {
    if (!s.tree) return 0;
    const count = (nid: string): number => {
      const n = s.tree!.nodes[nid];
      if (!n) return 0;
      return n.childIds.reduce((sum, c) => sum + 1 + count(c), 0);
    };
    return count(id);
  });
}
