/**
 * 画布主体：只读 React Flow + dagre。
 *
 * 没有拖拽、没有改父级 —— 卡片位置完全由自动布局决定，
 * 折叠/选中/搜索等结构状态变化时重新铺位。
 *
 * 布局全在 layout.ts 里：整棵树（L1/L2/L3）先交给 dagre，再把同层兄弟的顶边
 * 拉齐（都在那个文件里，不在本文件）。
 * 不重叠由 dagre 对声明尺寸的保证负责，本文件只负责一件事：
 * 首帧渲染后把卡片的真实高度量出来喂回 dagre，让估算换成实测，
 * 排出来的间距才是紧凑且准确的（measure → relayout）。
 *
 * 反馈环路会收敛：卡片宽度固定 300px 且只做 translate 定位，
 * 实测高度与画布缩放无关，量到同样的值就停止重排。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactFlow, {
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  MiniMap,
  ReactFlowProvider,
  useReactFlow,
  useStoreApi,
  type Edge,
  type EdgeTypes,
  type Node,
  type NodeTypes,
} from 'reactflow';
import 'reactflow/dist/style.css';

import { Shortcuts } from '../components/Shortcuts.tsx';
import { useTreeStore } from '../store/treeStore.ts';
import { useUiStore } from '../store/uiStore.ts';
import { KR_BUDGET } from '../config.ts';
import { resolveKrBudget } from '../../shared/krBudget.ts';
import { TreeEdge } from './edges/TreeEdge.tsx';
import { buildFlow, layoutFlow, CARD_WIDTH, CARD_MIN_HEIGHT } from './layout.ts';
import { OKRCard } from './nodes/OKRCard.tsx';
import { revealViewport, type Viewport } from './reveal.ts';

const nodeTypes: NodeTypes = { okr: OKRCard };
const edgeTypes: EdgeTypes = { tree: TreeEdge };

/**
 * 图里只剩一张卡时，别用 dagre 给的位置，沿用它原来待的地方。
 *
 * dagre 面对「一个节点、没有边」的图是拿图自己的原点摆的：节点落在
 * (width/2, height/2)，换成左上角坐标就是 (0,0)。所以折叠一个 tab 的
 * 顶层卡（折完只剩它自己）时，那张卡会被甩到画布左上角 —— 看着就是
 * 「一折叠就跳走了」。一个节点的图本来就没有布局可言，位置没有信息量，
 * 直接沿用上一次的即可。
 *
 * 只在这一种退化情形下接管：节点数 ≥ 2 时 dagre 仍然说了算（它那份
 * 「两两不重叠」的保证不能碰）。
 */
function keepPositionWhenDegenerate(prev: readonly Node[], next: Node[]): Node[] {
  if (next.length > 1 || prev.length === 0) return next;
  return next.map((n) => {
    const old = prev.find((p) => p.id === n.id);
    return old ? { ...n, position: old.position } : n;
  });
}

function CanvasInner() {
  const tree = useTreeStore((s) => s.tree);
  /** 用户故事目录（CSV 查表来的）：卡面上的「未完成/总数」要靠它 */
  const stories = useTreeStore((s) => s.stories);
  /** Gitea issue 目录：卡面上的 issue 徽标要靠它 */
  const issues = useTreeStore((s) => s.issues);
  const collapsedIds = useTreeStore((s) => s.collapsedIds);
  const activeRoot = useTreeStore((s) => s.activeRoot);
  const selectedId = useTreeStore((s) => s.selectedId);
  /** 镜头要对准哪张卡（分享链接进来时才有）；对完就清 */
  const focusId = useTreeStore((s) => s.focusId);
  const clearFocus = useTreeStore((s) => s.clearFocus);
  const search = useTreeStore((s) => s.search);
  const select = useTreeStore((s) => s.select);
  const { fitView, getViewport, setViewport } = useReactFlow();
  /** 画布容器的宽高（算"在不在视野里"要用），只在事件里读，不订阅 */
  const flowStore = useStoreApi();

  // 缩略图默认开着，但它是压在画布右下角的一大块，遮视野。
  // 纯画布视图开关，放 uiStore：快捷键也要能翻它（m）。
  const showMinimap = useUiStore((s) => s.showMinimap);

  const matchedIds = useMemo(() => new Set(search.matchedNodeIds), [search.matchedNodeIds]);
  const hitKRs = useMemo(() => {
    const m = new Map<string, Set<number>>();
    for (const hit of search.matches) {
      if (hit.krIndex < 0) continue;
      if (!m.has(hit.nodeId)) m.set(hit.nodeId, new Set());
      m.get(hit.nodeId)!.add(hit.krIndex);
    }
    return m;
  }, [search.matches]);

  // 布局结果放在 state 里，而不是 ref：ref 要等 passive effect 才更新，
  // React Flow 会因此晚一拍拿到坐标（新树到达的那次提交里它渲染的是空数组），
  // fitView 也就跟着错过。用 state 则同一次提交就拿到最新坐标。
  const [layout, setLayout] = useState<{ nodes: Node[]; edges: Edge[] }>({
    nodes: [],
    edges: [],
  });
  /** 每张卡的真实渲染高度，量到之后替代估算值喂回 dagre */
  const measuredHeights = useRef<Map<string, number>>(new Map());

  // 结构状态变化 → 重算布局（measured 里已有的高度继续生效）
  const laid = useMemo(() => {
    if (!tree) return { nodes: [] as Node[], edges: [] as Edge[] };
    // 「全部」tab：只摆顶层卡，子级由 buildFlow 的 overview 直接不进图
    // （不是折叠——那会把 L2 也画出来）。折叠状态仍走 collapsedIds，不受影响。
    const overview = activeRoot === null;
    // 卡面 KR 区的行数预算：默认从数据里取（全树 KR 最多的那张卡有几条，
    // 每张卡的 KR 区就有几行）。树一变，预算跟着变。
    const krBudget = resolveKrBudget(KR_BUDGET, tree);
    const built = buildFlow(tree, collapsedIds, {
      selectedId,
      matchedIds,
      hitKRs,
      krBudget,
      // 用户故事目录：算「未完成/总数」要用。目录是运行时拉的 CSV，
      // 变了徽标上的数就跟着变 —— 所以它是重算布局的依赖之一。
      stories,
      // Gitea issue 目录：算 issue 徽标要用（issue 开着关着会变，
      // 徽标上的数跟着变 —— 同样是重算布局的依赖之一）。
      issues,
      roots: overview ? tree.rootIds : [activeRoot],
      overview,
    });
    return {
      nodes: layoutFlow(built.nodes, built.edges, measuredHeights.current),
      edges: built.edges,
    };
  }, [tree, collapsedIds, activeRoot, selectedId, matchedIds, hitKRs, stories, issues]);

  useEffect(() => {
    setLayout((cur) => ({
      nodes: keepPositionWhenDegenerate(cur.nodes, laid.nodes),
      edges: laid.edges,
    }));
  }, [laid]);

  // 量真实高度 → 若与上次不同，用实测值重跑一次 dagre。
  // 收敛：第二次量到的高度与第一次一致就停。
  //
  // 不能放在 useLayoutEffect：React Flow 是把 props 灌进它自己的内部 store 才换掉
  // 节点 DOM 的，那一步发生在**它自己的 effect** 里，而本组件是它的父级 —— 子树的
  // effect 先跑，我们量到的是**上一版**的卡面高度。折叠/展开正好会改卡高，于是实测表
  // 被写成折叠时的高度，而这个值下一次又「等于 prev」，修正永远不再触发：dagre 从此
  // 一直按折叠时的高度排版，卡片间距静默错着。
  //
  // 改在 rAF 里量，并且**连量两帧**：DOM 换成新节点可能比第一帧还晚一帧。第一帧量到
  // 旧值时它已经「等于 prev」，不会触发任何修正，第二帧才是这次变更的真实高度。
  // 只要某一帧发现差异就重跑 dagre 并换掉 layout，依赖随之触发新一轮两帧采样，
  // 于是偏差一定会在下一轮被抹平，没有"静默锁死在错值上"的状态。
  useEffect(() => {
    let rafA = 0;
    let rafB = 0;
    let cancelled = false;

    const remeasure = () => {
      const next = new Map<string, number>();
      for (const el of document.querySelectorAll<HTMLElement>('.react-flow__node-okr')) {
        const id = el.getAttribute('data-id');
        if (id) next.set(id, el.offsetHeight);
      }
      if (next.size === 0) return;

      const prev = measuredHeights.current;
      for (const [id, h] of next) {
        if (prev.get(id) !== h) {
          measuredHeights.current = next;
          setLayout((cur) => ({
            // 重跑 dagre 换的是高度，同样要防「只剩一个节点」把位置甩回 (0,0)
            nodes: keepPositionWhenDegenerate(cur.nodes, layoutFlow(cur.nodes, cur.edges, next)),
            edges: cur.edges,
          }));
          return;
        }
      }
    };

    rafA = requestAnimationFrame(() => {
      if (cancelled) return;
      remeasure();
      rafB = requestAnimationFrame(() => {
        if (!cancelled) remeasure();
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafA);
      cancelAnimationFrame(rafB);
    };
  }, [layout]);

  // fitView 的时机：首帧，以及每次切 tab。
  //
  // 用 pendingFit 这个 ref 而不是「跑过没有」的单次标志，是因为切 tab 要重新框。
  // 它由上面那个 effect 置位，所以声明顺序很重要——必须排在下面这个 effect 前面，
  // 否则同一次提交里读到的是还没置位的旧值。
  const pendingFit = useRef(true);
  useEffect(() => {
    pendingFit.current = true;
  }, [activeRoot]);

  // 等实测高度全部到位再 fitView，避免先用估算坐标跳一次。
  // fitView() 在 React Flow 还没量到节点尺寸时会静默返回 false
  // （core 里的 nodesInitialized 判断：每个节点都得有 width/height），
  // 所以逐帧重试到它真的返回 true，最多约 3 秒。
  //
  // 选中态引起的变化不会再 fit：那一步交给下面的 setCenter，只重定镜头不缩放。
  //
  // **有定位请求时（focusId）不 fit**：从分享链接进来时，人就是冲着那张卡来的 ——
  // 先把整棵树框一遍再把镜头挪到卡上，中间那一帧是白闪；而且 fitView 的重试
  // 是在 React 提交之外直接改 zoom 的，可能落在"居中"之后，把镜头又抢回去。
  useEffect(() => {
    if (!pendingFit.current || layout.nodes.length === 0) return;
    if (focusId) {
      // 定位完就别再框了（见下面 centerOn 那个 effect）
      pendingFit.current = false;
      return;
    }

    let raf = 0;
    let tries = 0;
    const tryFit = () => {
      if (!pendingFit.current) return;
      if (fitView({ padding: 0.1, duration: 0 })) {
        pendingFit.current = false;
        return;
      }
      if (++tries > 180) return;
      raf = requestAnimationFrame(tryFit);
    };
    tryFit();
    return () => cancelAnimationFrame(raf);
  }, [layout, fitView, focusId]);

  /**
   * 把镜头对准一张卡：居中，缩放回 1x。
   *
   * 为什么不用 ensureSelectedVisible（revealViewport）：那个只在卡片**不在视野里**
   * 时才动镜头。而刚打开页面时 fitView 已经把整棵树框住了 —— 目标卡明明在画面里，
   * "带进视野"就什么也不做，链接带来的"定位"落空。
   *
   * 缩放固定 1x：卡宽 300px，1x 刚好读得清；再大就只剩一张卡，周围的结构全没了。
   */
  const centerOn = useCallback(
    (nodeId: string, duration = 0): boolean => {
      const n = layout.nodes.find((x) => x.id === nodeId);
      if (!n) return false;
      const { width, height } = flowStore.getState();
      // 卡高：实测优先；还没量到就用布局里的估算（比一个拍脑袋的常数准得多）
      const h =
        measuredHeights.current.get(nodeId) ??
        (n.data as { cardHeight?: number } | undefined)?.cardHeight ??
        CARD_MIN_HEIGHT;
      const z = 1;
      setViewport(
        {
          x: width / 2 - (n.position.x + CARD_WIDTH / 2) * z,
          y: height / 2 - (n.position.y + h / 2) * z,
          zoom: z,
        },
        { duration }
      );
      return true;
    },
    [layout, setViewport, flowStore]
  );

  /**
   * 深链定位：镜头对准那张卡。
   *
   * 排序上排在 fitView 那个 effect 后面：有定位请求时 fit 被跳过（见那里），
   * 这里接手把镜头落到卡上。卡还没进图（布局还没算出来）就等下一轮。
   */
  useEffect(() => {
    if (!focusId) return;
    if (!centerOn(focusId)) return;
    clearFocus();
  }, [focusId, centerOn, clearFocus]);

  // 「选中的卡必须完整在视野里」—— 全篇只有这两个函数，三条触发源都走它们。
  // revealViewport 已经在里面就返回 null，所以默认代价是一个像素都不动。
  //
  // 拆成"算"和"推"是因为缩放那条路需要先算：缩放和"带进视野"必须合成一次
  // setViewport，不能分两步做（原因见 zoomBy 的注释）。
  const viewportKeepingSelected = useCallback(
    (vp: Viewport): Viewport | null => {
      if (!selectedId) return null;
      const n = layout.nodes.find((x) => x.id === selectedId);
      if (!n) return null;
      const { width, height } = flowStore.getState();
      return revealViewport(
        {
          x: n.position.x,
          y: n.position.y,
          width: CARD_WIDTH,
          // 量过的真实高度（没量到就用布局里存的估算）
          height: measuredHeights.current.get(n.id) ?? CARD_MIN_HEIGHT,
        },
        vp,
        { width, height }
      );
    },
    [selectedId, layout, flowStore]
  );

  /** 推一下镜头，把选中的卡带进视野 */
  const ensureSelectedVisible = useCallback(
    (duration: number) => {
      const next = viewportKeepingSelected(getViewport());
      if (next) setViewport(next, { duration });
    },
    [viewportKeepingSelected, getViewport, setViewport]
  );

  /**
   * 缩放：焦点落在选中的卡上，把它一并留在视野里。
   *
   * 为什么不用 zoomIn/zoomOut 之后再去"带进视野"：那是两步，而第二步要判断
   * React Flow 的缩放动画停了没有 —— 猜早了就拿动画**中间**的 zoom 去 setViewport，
   * 缩放会直接卡在那个值上再也到不了目标（实测放大两次停在 1.10 而不是 1.27）。
   * 所以自己算目标视口：以视口中心为焦点缩放（等价于 zoomIn/zoomOut 的行为），
   * 紧接着把「带进视野」的结果并进同一个目标，**一次动画**到位，没有中间态。
   *
   * factor > 1 放大（1.2 一档，与 React Flow 默认一致），< 1 缩小。
   */
  const zoomBy = useCallback(
    (factor: number) => {
      const vp = getViewport();
      const { width, height, minZoom, maxZoom } = flowStore.getState();
      const zoom = Math.min(maxZoom, Math.max(minZoom, vp.zoom * factor));
      const cx = width / 2;
      const cy = height / 2;
      // screen = flow * zoom + translate；视口中心那个 flow 点缩放前后待在原地
      const zoomed = {
        zoom,
        x: cx - ((cx - vp.x) / vp.zoom) * zoom,
        y: cy - ((cy - vp.y) / vp.zoom) * zoom,
      };
      setViewport(viewportKeepingSelected(zoomed) ?? zoomed, { duration: 140 });
    },
    [getViewport, setViewport, flowStore, viewportKeepingSelected]
  );

  // 选中节点露到视野外时，把它**最小平移**进来（搜索"跳到下一个命中"依赖这个）
  //
  // 声明在 fitView 之后是故意的：搜索跳到别的 tab 的命中时，两件事会在同一次提交里
  // 发生，「镜头对准命中」应该赢过「框住整个 tab」。
  //
  // 以前这里是无条件 setCenter(zoom 1) —— 看得到的那张卡一点也会把镜头拽走，
  // 方向键连按几下就只剩一张 1x 的卡在屏幕中央，整棵树的结构感没了。改成
  // "露头才推"之后，方向键连按时镜头是安静的，只有跳去看不见的命中才会动。
  useEffect(() => {
    ensureSelectedVisible(240);
  }, [ensureSelectedVisible]);

  // 订阅走 ref：这两个函数每次重排都是新的，放进依赖里会让订阅跟着重排反复
  // 退订重订 —— 正处在去抖计时中的一次缩放会被中途取消。
  const ensureRef = useRef(ensureSelectedVisible);
  ensureRef.current = ensureSelectedVisible;
  const keepingRef = useRef(viewportKeepingSelected);
  keepingRef.current = viewportKeepingSelected;

  // 缩放也会把选中的卡甩出视野：左下角 ⊞/⊟ 按钮、滚轮捏合都算（zoomBy 那条
  // 快捷键的路已经自己算好了，这里是兜底）。
  //
  // 订阅整个 store 但**只认 zoom 变化** —— 用户自己平移去别处看的时候不该被拽
  // 回来，那是在浏览别的分支，不是在看选中项。
  //
  // 兜底这条用 panBy 而不是 setViewport：panBy 只挪 x/y、绝不回写 zoom，万一
  // 又落在别人的缩放动画中间，最坏是这次平移被下一帧覆盖，绝不会把缩放值钉死。
  useEffect(() => {
    let timer = 0;
    const last = { zoom: getViewport().zoom };
    const unsub = flowStore.subscribe(() => {
      const zoom = getViewport().zoom;
      if (zoom === last.zoom) return;
      last.zoom = zoom;
      window.clearTimeout(timer);
      // 等缩放停稳再复查：每次变化都重置计时器
      timer = window.setTimeout(() => {
        const vp = getViewport();
        const next = keepingRef.current(vp);
        if (next) flowStore.getState().panBy({ x: next.x - vp.x, y: next.y - vp.y });
      }, 200);
    });
    return () => {
      unsub();
      window.clearTimeout(timer);
    };
  }, [flowStore, getViewport]);

  // 画布尺寸变了（开/关详情面板、拖面板宽度、缩放浏览器窗口）也会让选中的卡溢出，
  // 而上面那些依赖一个都没动 —— 所以盯容器尺寸，变了就复查一次。
  useEffect(() => {
    // .canvas 是 App.tsx 里那个 <main>，画布一直挂在它底下
    const el = document.querySelector('.canvas');
    if (!el) return;
    const ro = new ResizeObserver(() => ensureRef.current(0));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (!tree) return <div className="canvas-empty">加载中…</div>;

  return (
    <ReactFlow
      nodes={layout.nodes}
      edges={layout.edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodeClick={(_, n) => select(n.id)}
      onPaneClick={() => select(null)}
      // 双击留给"打开卡片详情"，不能拿去放大画布（React Flow 默认开着的）
      zoomOnDoubleClick={false}
      // 竖排树里同一层的兄弟并排，L3 有 32 个 → 树宽约 10000px，
      // minZoom 必须低到能把它整个框进视口，否则 fitView 会被截断。
      minZoom={0.05}
      maxZoom={2}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
      {/* 自带的 ⊡ 就是 fitView。padding 从默认 0.1 收到 0.06 让它贴边一点，
          加个短动画，免得折叠状态一变就瞬移。
          children 里挂的是缩略图开关：Controls 会把 children 渲染进同一个面板，
          于是它和缩放/撑满并排待在一处（都在左下角），工具栏不用再塞一个开关。 */}
      <Controls
        showInteractive={false}
        fitViewOptions={{ padding: 0.06, duration: 300 }}
      >
        <ControlButton
          className={`minimap-toggle${showMinimap ? ' is-on' : ''}`}
          onClick={() => useUiStore.getState().toggleMinimap()}
          aria-pressed={showMinimap}
          title={showMinimap ? '隐藏缩略图' : '显示缩略图'}
        >
          {/* 外框用四根实心条拼的：图标的 fill 会被 .react-flow__controls button
              的 CSS 覆盖，描边式画法在浅色按钮上看不见 */}
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden>
            <path
              d="M2 2.6h12v1.7H2zM2 11.7h12v1.7H2zM2 2.6h1.7v10.8H2zM12.3 2.6H14v10.8h-1.7z"
              fill="currentColor"
            />
            <path d="M4.6 6h3.1v2.3H4.6zM8.7 6h2.9v2.3H8.7zM4.6 9.5h7v1.5h-7z" fill="currentColor" />
          </svg>
        </ControlButton>
      </Controls>
      {showMinimap && (
        /* 缩略图的颜色也在 CSS 里（.react-flow__minimap-node / -mask）：
           这里原来写死的是浅色主题的值 —— 深色模式下遮罩是一层白纱，
           盖得连缩略图本身都看不清。 */
        <MiniMap
          pannable
          zoomable
          nodeClassName={(n) => (n.data?.isHighlighted ? 'is-hit' : '')}
        />
      )}
      {/* 快捷键要拿画布上的节点列表来算方向键的落点，所以放在 provider 里面。
          缩放也交给他：zoomBy 在这里算好了「缩放 + 把选中的卡留在视野里」。
          镜头对准（空格）也交给他：centerOn 在这里算好了「居中 + 1x」 */}
      <Shortcuts getNodes={() => layout.nodes} zoomBy={zoomBy} centerOn={centerOn} />
    </ReactFlow>
  );
}

export function FlowCanvas() {
  return (
    <ReactFlowProvider>
      <CanvasInner />
    </ReactFlowProvider>
  );
}