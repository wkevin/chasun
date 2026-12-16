import { useEffect, useRef } from 'react';
import { useTreeStore } from './store/treeStore.ts';
import { FlowCanvas } from './flow/FlowCanvas.tsx';
import { Toolbar } from './components/Toolbar.tsx';
import { EditPanel } from './components/EditPanel.tsx';
import { DimensionSidebar } from './components/DimensionSidebar.tsx';
import { Toasts } from './components/Toasts.tsx';
import { TaskListView } from './components/TaskListView.tsx';
import { AppFooter } from './components/AppFooter.tsx';
import { GlobalShortcuts } from './components/GlobalShortcuts.tsx';
import { ShortcutHelp } from './components/Shortcuts.tsx';
import { useUiStore } from './store/uiStore.ts';
import { findNodeByRef, readCardRef, syncUrlToSelection } from './utils/cardLink.ts';
import { syncViewUrl } from './utils/viewUrl.ts';
import { appTitle } from '../shared/appName.ts';

/** `?auth_error=` 的说法（后端只给一个简短的码，不给凭据）。 */
const AUTH_ERROR_TEXT: Record<string, string> = {
  denied: '你在 Gitea 上取消了授权',
  state_missing: '登录会话已过期，请重新点「登录」',
  state_mismatch: '登录请求对不上（state 不一致），请重试',
  code_missing: 'Gitea 没有返回授权码',
  gitea_error: 'Gitea 返回了错误',
  gitea_unreachable: '连不上 Gitea',
  token_exchange_failed: '换取访问令牌失败',
  userinfo_failed: '没能从 Gitea 拿到用户信息',
  auth_misconfigured: '服务器还没配 Gitea OAuth 应用（GITEA_OAUTH_CLIENT_ID）',
  login_failed: '登录过程出错',
};

export function App() {
  const load = useTreeStore((s) => s.load);
  const loadStories = useTreeStore((s) => s.loadStories);
  const loadIssues = useTreeStore((s) => s.loadIssues);
  const tree = useTreeStore((s) => s.tree);
  const loading = useTreeStore((s) => s.loading);
  const loadError = useTreeStore((s) => s.loadError);
  /** 看的是画布还是任务表（顶栏那个分段开关）。任务表是整页的，跟画布二选一。 */
  const view = useUiStore((s) => s.view);
  const setView = useUiStore((s) => s.setView);
  /**
   * 有没有 OKR 可看（`OKR_ENABLE=0` / 没有 OKR.md）。
   * 关掉时只显示任务表，「OKR | Task」切换由 Toolbar 藏掉。
   */
  const okrEnabled = useTreeStore((s) => s.okrEnabled);
  // 这套部署自己的名字：浏览器标签页标题跟着它走（index.html 里是默认名）
  const appName = useTreeStore((s) => s.appName);

  useEffect(() => {
    void load();
  }, [load]);

  // 标签页标题 / iOS 主屏名跟着部署名走。HTML 里的标题已经在注入时换好了
  // （shared/indexHtml.ts 的 injectRuntime，生产和开发两条路都走它）；
  // 没注入的场景（nginx 直发静态产物）靠这里在 capabilities 回来后补上。
  useEffect(() => {
    document.title = appTitle(appName);
    document
      .querySelector('meta[name="apple-mobile-web-app-title"]')
      ?.setAttribute('content', appName);
  }, [appName]);

  /**
   * 登录失败时后端会跳回首页并带上 `?auth_error=<原因>`：弹一条 toast，然后
   * 把这个参数从地址栏里去掉（刷新 / 分享链接都不该再带着它）。
   *
   * 放在最前面：别的 effect 会按地址栏里的参数定位卡片，别让它抢在清理之前读到。
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get('auth_error');
    if (!err) return;
    params.delete('auth_error');
    const qs = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
    useTreeStore
      .getState()
      .pushToast('error', `登录失败：${AUTH_ERROR_TEXT[err] ?? err}`);
  }, []);

  // 用户故事目录单独拉：它每天都在变，和 OKR.md 没关系，
  // 树没加载出来也不该被它拖住（取不到只是没有关联，其余照常）。
  useEffect(() => {
    void loadStories();
  }, [loadStories]);

  // Gitea issue 目录同理：issue 开着关着会变，比 OKR.md 快得多。
  // 取不到就只剩编号（点得开 Gitea 看），其余照常。
  useEffect(() => {
    void loadIssues();
  }, [loadIssues]);

  /**
   * 地址栏跟着选中态走 + 分享链接的落地 —— 一件事，一个 effect。
   *
   * **为什么不用 store 订阅**：订阅是在第一次挂载时建的。开发模式下热更新换掉了
   * store 的实例，订阅还指着旧的那个 —— 链接就静悄悄地不更新了（而且没有任何报错）。
   * 盯着 [tree, selectedId] 的 effect 不会：依赖一变就重跑，永远指着当前的 store。
   *
   * **顺序上的坑**：树到达之前**不能碰 URL** —— 那时树上还没有东西，一碰就把
   * 还没来得及用的链接参数擦掉了，分享链接就废了。所以第一件事是"树到了吗"。
   *
   * 于是点卡、方向键、搜索跳命中，全都自动带上编号，不用在每个入口各写一遍。
   */
  /**
   * 地址栏跟着视图走：`/okr` 或 `/task`。
   *
   * 第一次打开也跑一遍 —— 根路径（老书签、手打地址）会被规范成当前这一屏，
   * 这样地址栏里永远能看出"这是哪一页"，也能直接分享出去。
   * 查询串原样带着走：任务表以后的 `?foo=bar` 切换视图时不会丢。
   */
  useEffect(() => {
    syncViewUrl(view);
  }, [view]);

  /**
   * OKR 被关掉时（没有 OKR.md / `OKR_ENABLE=0`）强制留在任务表。
   *
   * 直接打开 `/okr`、或上次记住的是画布，都会在这里被规范成 `/task`：
   * 没有 OKR 可看，就不该停在一个空画布上。
   */
  useEffect(() => {
    if (!okrEnabled && view !== 'tasks') setView('tasks');
  }, [okrEnabled, view, setView]);

  const appliedLink = useRef(false);
  const selectedId = useTreeStore((s) => s.selectedId);
  useEffect(() => {
    if (!tree) return;
    const firstRun = !appliedLink.current;
    // appliedRef 保证只处理一次（StrictMode 下 effect 会跑两遍）。
    if (firstRun) appliedLink.current = true;

    // 第一次：处理链接带来的编号。任务表那一屏没有卡片，`o` 不理
    // （切回 OKR 时会按选中态重新写）；OKR 被关掉时同理。
    const onCanvas = okrEnabled && view === 'canvas';
    if (firstRun && onCanvas) {
      const ref = readCardRef(window.location.search);
      if (ref) {
        const node = findNodeByRef(tree, ref);
        if (!node) {
          // 链接指向的卡已经不在了（编号会随结构挪位，见 utils/cardLink.ts）：
          // 把参数清掉，页面照常用 —— 别让一个过期链接把人卡在门外。
          syncUrlToSelection(null);
          useTreeStore.getState().pushToast('info', `链接里的卡片「${ref}」已经不在了`);
          return;
        }
        useTreeStore.getState().focusCard(node.id);
        // 立刻写成规范形式（focusCard 会改 selectedId，下一轮 effect 也会写一遍）
        syncUrlToSelection(node.displayId);
        return;
      }
    }

    // 之后（以及首次没有链接）：URL 跟着选中态走（取消选中 → 参数删掉）。
    // 任务表那一屏不挂卡片参数 —— 那是 OKR 屏的东西。
    const node = onCanvas && selectedId ? tree.nodes[selectedId] : null;
    syncUrlToSelection(node?.displayId ?? null);
  }, [tree, selectedId, view, okrEnabled]);

  // 快捷键（a 折叠、方向键选中…）在画布那一屏的 Shortcuts 里，
  // 任务表那一屏的在 TaskListView 里；两屏都管的那几条在 GlobalShortcuts。
  // 快捷键表（h / ? 打开）在 App 上，两屏共用。

  return (
    <div className="app">
      <GlobalShortcuts />
      <ShortcutHelp />
      <Toolbar />
      <div className="app-body">
        {!okrEnabled || view === 'tasks' ? (
          /* 任务表要整宽：侧栏、画布、详情面板都是画布那一屏的东西 */
          <TaskListView />
        ) : (
          <>
            {/* 维度栏（`# dimensions` 段登记的那些）—— 树是软件视角，这一栏是维度视角 */}
            <DimensionSidebar />
            <main className="canvas">
              {loadError ? (
                <div className="canvas-empty canvas-error">
                  <p>读取 OKR.md 失败：{loadError}</p>
                  <button className="btn-primary" onClick={() => void load()}>
                    重试
                  </button>
                </div>
              ) : loading && !tree ? (
                <div className="canvas-empty">加载中…</div>
              ) : (
                <FlowCanvas />
              )}
            </main>
            {/* 双击卡片打开：只读详情一直能看，服务器只读时面板里不出现「编辑」 */}
            <EditPanel />
          </>
        )}
      </div>
      <AppFooter />
      <Toasts />
    </div>
  );
}
