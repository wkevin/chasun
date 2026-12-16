/**
 * 画布快捷键 + 快捷键面板（那张表两屏共用，挂在 App 上，见 `ShortcutHelp`）。
 *
 * 为什么单独一个组件：方向键跳转要看画布上"哪些卡真的画出来了"（切 tab 之后
 * 子目标不在当前 tab，就不该跳进去），这件事只有画布自己知道；而快捷键面板是
 * 全屏浮层，跟 React Flow 的变换无关，用 portal 挂到 body 上，不受画布变换影响。
 *
 * 方向键走**树结构**而不是几何邻近：→ 下一个兄弟、← 上一个兄弟、↓ 第一个子目标、
 * ↑ 父目标 —— 跟文件管理器 / 大纲视图一套心智模型，连按方向键就能顺着树走一遍，
 * 比"找最近的那张卡"可预期得多。没有对应方向时按经典规则兜底（↓ 没有子级就
 * 下一个兄弟，↑ 没有父级就上一个兄弟），跟 Windows 资源管理器一致。
 *
 * 镜头不归这里管：选中的变化由 FlowCanvas 负责"露头才推"，所以这里只管选。
 */

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useReactFlow, type Node } from 'reactflow';
import type { Tree } from '../../shared/types.ts';
import { useTreeStore, useCanEdit } from '../store/treeStore.ts';
import { useUiStore, type AppView } from '../store/uiStore.ts';

/** 在输入框/可编辑区域里打字时不劫持按键（跟浏览器默认行为一致） */
const EDITABLE = 'input, textarea, select, [contenteditable]';

type Dir = 'up' | 'down' | 'left' | 'right';

/**
 * 树上的相邻节点；只认画布上真的画出来的那些。
 *
 * collapsed 的子节点仍然算（折叠的卡自己还画在画布上），但切 tab 后看不见的
 * 那一整支不算 —— 否则方向键会把选中态扔进一个当前视图里没有的卡。
 */
function neighbor(tree: Tree, onCanvas: Set<string>, id: string, dir: Dir): string | null {
  const node = tree.nodes[id];
  if (!node) return null;

  const siblings = (node.parentId ? tree.nodes[node.parentId]?.childIds : tree.rootIds) ?? [];
  const shown = siblings.filter((x) => onCanvas.has(x));
  const i = shown.indexOf(id);
  const prev = i > 0 ? shown[i - 1] : null;
  const next = i >= 0 && i + 1 < shown.length ? shown[i + 1] : null;

  switch (dir) {
    case 'left':
      return prev;
    case 'right':
      return next;
    case 'up':
      return node.parentId && onCanvas.has(node.parentId) ? node.parentId : prev;
    case 'down':
      return node.childIds.find((c) => onCanvas.has(c)) ?? next;
  }
}

/** tab 下标：0 = 「全部」，之后是各个顶层 O */
function tabIndex(tree: Tree, activeRoot: string | null): number {
  return activeRoot === null ? 0 : tree.rootIds.indexOf(activeRoot) + 1;
}

/**
 * 详情面板里能滚的那一块：只读详情是 `.detail-body`，编辑态是 `.edit-panel-body`
 * —— 两种模式只有一个在 DOM 里（见 EditPanel 的 render）。
 */
const PANEL_SCROLLER = '.edit-panel .detail-body, .edit-panel .edit-panel-body';

/**
 * 翻详情面板：一页 = 可见高度的一屏（留一成重叠，翻起来有连续感）。
 *
 * 返回**有没有真的滚**：面板没开、内容装得下（没有滚动条）、已经到头，
 * 都算没翻 —— 这时不该 preventDefault，浏览器该滚哪儿让它滚。
 */
function pagePanel(dir: 1 | -1): boolean {
  const el = document.querySelector<HTMLElement>(PANEL_SCROLLER);
  if (!el) return false;
  const max = el.scrollHeight - el.clientHeight;
  if (max <= 1) return false;
  const step = el.clientHeight * 0.9;
  const next =
    dir > 0
      ? Math.min(max, el.scrollTop + step)
      : Math.max(0, el.scrollTop - step);
  if (Math.abs(next - el.scrollTop) < 1) return false;
  el.scrollTo({ top: next, behavior: 'smooth' });
  return true;
}

export function Shortcuts({
  getNodes,
  zoomBy,
  centerOn,
}: {
  getNodes: () => Node[];
  /** 放大/缩小一档，焦点与「把选中的卡留在视野里」由画布算好 */
  zoomBy: (factor: number) => void;
  /** 镜头对准一张卡：居中 + 缩放回 1x（深链定位用的就是它） */
  centerOn: (id: string, duration?: number) => void;
}) {
  const { fitView } = useReactFlow();

  // getNodes 每帧都是新数组，放 ref 里免得为了它反复重挂监听
  const nodesRef = useRef(getNodes);
  nodesRef.current = getNodes;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ui = useUiStore.getState();

      // 「数据信息」开着的时候，它独占键盘：除了 Esc，别的全给它吞掉。
      // （Esc 由 AboutPanel 自己处理 —— 它的监听不依赖画布挂没挂载。）
      if (ui.aboutOpen) {
        return;
      }

      // 面板开着的时候它独占键盘（开 / 关由 GlobalShortcuts 管：h / ? / Esc）
      if (ui.helpOpen) return;

      const el = e.target;
      // data-keys-off：自己要用方向键的元素（面板宽度把手）——聚焦时别抢它的键
      if (el instanceof HTMLElement && el.closest(`${EDITABLE}, [data-keys-off]`)) return;
      // ⌘/Ctrl/Alt 组合留给浏览器和系统（复制、刷新、前进…）
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const s = useTreeStore.getState();
      const nodes = nodesRef.current();
      const onCanvas = new Set(nodes.map((n) => n.id));

      // 1–9：直接切到第 N 个 tab（1 = 「全部」，2 = 第一个顶层 O …）。
      // `[ ]` 是逐个翻；顶层 O 就四五个，知道是第几个时直选更快。
      if (e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        if (!s.tree || idx >= s.tree.rootIds.length + 1) return;
        s.setActiveRoot(idx === 0 ? null : s.tree.rootIds[idx - 1]);
        return;
      }

      switch (e.key) {
        case 'PageDown':
        case 'PageUp':
          // 详情面板翻页：面板有滚动条时，PageDown/PageUp 滚它。
          //
          // 为什么不让浏览器自己滚：面板是**兄弟**元素（aside 挂在画布旁边），
          // 焦点不在里面时，PageDown 找的"最近的滚动祖先"是文档 —— 而文档
          // 不滚，于是这个键等于没按。面板关着、或内容装得下时也不拦，
          // 交给浏览器（滚哪儿算哪儿）。
          if (pagePanel(e.key === 'PageDown' ? 1 : -1)) e.preventDefault();
          return;

        case 'Escape':
          // 逐级关闭：详情 → 搜索 → 收工。
          //
          // 搜索框自己的 Esc 由它处理（上面已经 return 了）——那个 Esc 只是
          // **交还焦点**，不清搜索：清搜索是"退出搜索"这件事，跟"离开输入框"
          // 是两件事，绑在一起的话，想跳出去看一眼命中反而把刚找到的东西扔了。
          if (s.panelId) {
            s.closePanel();
            e.preventDefault();
            return;
          }
          // 画布上的 Esc：把搜索也收掉（高亮、命中数一起消失）。
          // 这是"完全退出搜索"的最后一步 —— 框里的词还在，但人已经不在框里了。
          if (s.searchTerm) {
            s.clearSearch();
            e.preventDefault();
          }
          return;

        case ' ':
          // 镜头对准选中的卡：居中 + 缩放回 1x。
          // f 是「全览整棵 tab」，这是它的镜像 —— 看一张卡时用。
          // （原来这里是侧边栏详情的开关，可 Enter 已经管了：面板开着再按 Enter
          //   是关掉。空格腾出来干一件不重复的事。）
          if (!s.selectedId) return;
          e.preventDefault(); // 空格默认会滚页面
          centerOn(s.selectedId, 300);
          return;

        case 'a':
        case 'A': {
          // 折叠 / 展开选中的卡片。
          // 卡面上没有折叠按钮了（页脚整个去掉了），这里是唯一的入口 ——
          // 判据：有子目标、且不在「全部」tab。
          if (!s.selectedId || s.activeRoot === null) return;
          const n = s.tree?.nodes[s.selectedId];
          if (!n || n.childIds.length === 0) return;
          s.toggleCollapse(s.selectedId);
          return;
        }

        case 'ArrowUp':
        case 'ArrowDown':
        case 'ArrowLeft':
        case 'ArrowRight': {
          if (s.tree === null || nodes.length === 0) return;
          e.preventDefault(); // 方向键默认会滚页面
          const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[
            e.key
          ] as Dir;
          // 还没选中任何卡时，任意方向都从当前 tab 的第一张卡开始
          const target =
            s.selectedId && onCanvas.has(s.selectedId)
              ? neighbor(s.tree, onCanvas, s.selectedId, dir)
              : (nodes[0]?.id ?? null);
          if (target) s.select(target);
          return;
        }

        case 'Enter':
          // 镜头交给选中态那个副作用，这里只管开/关。Shift 直接进编辑
          // （不能编辑的产物里退化成开只读详情 —— 跟按 Enter 一样，
          //   总比"按了没反应"好）。
          if (!s.selectedId) return;
          if (e.shiftKey) s.openPanel(s.selectedId, 'edit');
          else s.toggleDetail(s.selectedId);
          e.preventDefault();
          return;

        case 'b':
        case 'B':
          // b = back：一键回任务表（`g t` 的单击版）。
          //
          // 主要是给「任务表里 `o` / `r` 跳到 OKR 之后怎么回来」用的：
          // 两键的 `g t` 在这里要换手，跳过来看一眼再回去就得按两下，
          // 单键顺手得多。选中行存在 store 里，回去还在原位、
          // 自动滚回视野 —— 相当于"从哪儿来回哪儿去"。
          // 不跟 `g b`（提 Bug）冲突：那个只有先按过 g 才归 GlobalShortcuts。
          e.preventDefault();
          ui.setView('tasks');
          return;

        // e = edit：打开选中卡的编辑面板（Shift+Enter 的单击版）。
        // 不能编辑时（服务器只读）openPanel 自己退化成只读详情，
        // 跟 Shift+Enter 走的是同一条路。
        case 'e':
        case 'E':
          if (!s.selectedId) return;
          e.preventDefault();
          s.openPanel(s.selectedId, 'edit');
          return;

        // i = info：打开顶栏那个「数据信息」面板（各份数据的时间）。
        // 任务表里 `i` 是「打开 issue」，两屏本来就不会同时抢键。
        case 'i':
        case 'I':
          ui.setAboutOpen(true);
          return;

        case 'm':
        case 'M':
          ui.toggleMinimap();
          return;

        case 'f':
        case 'F':
          void fitView({ padding: 0.08, duration: 300 });
          return;

        // 缩放：/= 放大、-_ 缩小。
        // '=' / '+' 都收 —— '+' 是 Shift+= 的结果，不按 Shift 时 e.key 就是 '='；
        // '_' 同理是 Shift+-。合在一起写，少一个 Shift 少一次猜。
        // 不抢 ⌘/Ctrl 的组合（浏览器自己就用它缩放页面），上面已经 return 了。
        case '=':
        case '+':
          zoomBy(1.2);
          return;

        case '-':
        case '_':
          zoomBy(1 / 1.2);
          return;

        case '[':
        case ']': {
          if (!s.tree) return;
          const total = s.tree.rootIds.length + 1;
          const cur = tabIndex(s.tree, s.activeRoot);
          const next = (((cur + (e.key === ']' ? 1 : -1)) % total) + total) % total;
          s.setActiveRoot(next === 0 ? null : s.tree.rootIds[next - 1]);
          return;
        }

        case '/': {
          const input = document.querySelector<HTMLInputElement>('.input-search');
          // 必须 preventDefault：浏览器的默认动作是把 "/" 这个字符打进
          // **当前获得焦点**的输入框 —— 焦点刚好被我们挪到搜索框上，
          // 于是它就自己躺在搜索框里了。挡掉默认动作才是"只聚焦"。
          // （⌘F 那条在 SearchBar 里已经这么做了。）
          e.preventDefault();
          input?.focus();
          // 光标放到词尾，**不选中全文**：框里已经有词的时候，
          // "/" 的意思多半是"接着改"而不是"推倒重写"。
          // 真要重写：⌘F（选全文，打字即替换）。
          if (input) {
            const end = input.value.length;
            input.setSelectionRange(end, end);
          }
          return;
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fitView, zoomBy, centerOn]);

  // 快捷键表不在这里渲染：它两屏都要有（画布 / 任务表），挂在 App 上。
  // 这里只管画布自己的键。
  return null;
}

/* ----------------- 面板内容 ----------------- */

/**
 * 面板里写什么，照着"够用 + 好记"来：
 *   - 方向键按树结构走，所以写清楚"没有子级就落到兄弟"这类兜底规则
 *   - Enter 在画布和搜索框里是两件事，分开放，别合成一行让人以为按了没反应
 *
 * `canEdit` 决定要不要列 Shift+Enter 那条：编辑入口不在的场合（服务器只读）
 * 列一个按了没反应的键，不如不列。
 *
 * **按当前这一屏列**：画布屏列画布的键，任务屏列任务表的键 ——
 * 面板是"这一屏能按什么"的说明，列别的屏的键等于骗人。
 */
function shortcutGroups(
  canEdit: boolean,
  view: AppView,
  okrEnabled: boolean
): { group: string; items: [string, string][] }[] {
  // 两屏都有的那几条。OKR 被关掉时没有另一屏可切，g o / g t 都不列。
  const switchItems: [string, string][] = okrEnabled
    ? [
        ['g o', '切到 OKR（画布）'],
        ['g t', '切到 Task（任务表）'],
      ]
    : [];
  const common: { group: string; items: [string, string][] } = {
    group: '通用',
    items: [
      ['h ?', '显示 / 隐藏这张表'],
      ...switchItems,
      ['g r', '提需求（Gitea 上开新 issue）'],
      ['g b', '提 Bug（Gitea 上开新 issue）'],
    ],
  };

  if (view === 'tasks') {
    /*
     * 任务表按**手**分两列：右手留在 j/k 上管上下选行，其余动作尽量左手。
     *
     * 分列是**按物理键位**分的，不是按动作类型 —— 所以 `i` / `o` / `p` / `/`
     * 这些右手键就列在右列（哪怕它们是"动作"），左列只放左手够得着的键。
     * 想少动右手：`v` 代 `i`、`r` 代 `o`、`d` 代 `Enter`。
     * 键盘上分不清的（`g o` 这种两键、`h` / `?`）放在下面的「通用」里。
     */
    return [
      {
        group: '左手',
        items: [
          ['c', 'c(omment) 写评论'],
          ['d', 'd(etail) 开 / 收详情'],
          ['v', '同右（issue）'],
          // OKR 被关掉时没有 OKR 可跳，o / r 不列
          ...(okrEnabled ? ([['r', '同右（okr）']] as [string, string][]) : []),
          ['s', 's(tatus) 修改状态，esc 取消'],
          ['t', 't(op) 置顶 / 取消置顶（只影响你自己）'],
          ['Shift+Esc', '清空搜索词和所有列筛选（搜索框里也能按）'],
        ],
      },
      {
        group: '右手',
        items: [
          ['j k ↑↓', '上下选择'],
          ['Enter', '同左（detail）'],
          ['i', 'i(ssue) 打开工单'],
          ...(okrEnabled ? ([['o', 'o(kr) 打开OKR，b 返回']] as [string, string][]) : []),
          ['p', 'p(riority) 修改优先级，esc 取消'],
          ['Space', '翻详情正文（Shift+Space 往回；正文有滚动条时）'],
          ['/', '聚焦搜索框（词已在就接着改）'],
        ],
      },
      common,
    ];
  }

  return [
    {
      group: '画布导航',
      items: [
        ['↑', '父目标（没有父级就退到上一个兄弟）'],
        ['↓', '第一个子目标（没有子级就下一个兄弟）'],
        ['← →', '上一个 / 下一个兄弟目标'],
      ],
    },
    {
      group: '卡片',
      items: [
        ['Enter', '打开选中卡的详情（只读），再按一次关闭'],
        ...(canEdit
          ? ([
              ['Shift+Enter', '打开详情并直接进入编辑'],
              ['e', '编辑选中的卡（跟 Shift+Enter 一样）'],
            ] as [string, string][])
          : []),
        ['a', '折叠 / 展开选中的卡片'],
      ],
    },
    {
      group: '视图',
      items: [
        ['b', '回到任务表（从任务表 o / r 跳过来时，选中的行还在）'],
        ['Space', '镜头对准选中的卡（居中 + 1x）'],
        ['= +', '放大'],
        ['- _', '缩小'],
        ['m', '显示 / 隐藏缩略图'],
        ['f', '全览当前 tab'],
        ['[ ]', '上一个 / 下一个 tab'],
        ['1–9', '直接切到第 N 个 tab（1 = 「全部」）'],
      ],
    },
    {
      group: '面板',
      items: [['i', '打开「数据信息」（各份数据的时间）']],
    },
    {
      group: '详情面板',
      items: [
        ['PgUp PgDn', '详情面板里翻页（内容有滚动条时）'],
        ['Esc', '关掉详情面板'],
      ],
    },
    {
      group: '搜索',
      items: [
        ['/', '聚焦搜索框（词已在就接着改）'],
        ['⌘F', '聚焦搜索框并选中全文（重写）'],
        ['Enter', '搜索框内：跳到下一个命中'],
        ['Shift+Enter', '搜索框内：跳到上一个命中'],
        ['Esc', '搜索框内：交还键盘给画布（搜索留着）；画布上：清掉搜索'],
      ],
    },
    common,
  ];
}

/**
 * 快捷键表（两屏共用，挂在 App 上）。
 *
 * 挂在 body 上（portal）：它在顶栏的图标下拉之外、还是在最上层，
 * 不受画布的变换 / overflow 影响。
 */
export function ShortcutHelp() {
  const helpOpen = useUiStore((s) => s.helpOpen);
  const view = useUiStore((s) => s.view);
  const okrEnabled = useTreeStore((s) => s.okrEnabled);
  const canEdit = useCanEdit();
  if (!helpOpen) return null;
  // OKR 关掉时实际渲染的是任务表（App 会强制切过去），说明也按任务表列
  const shownView: AppView = okrEnabled ? view : 'tasks';
  const groups = shortcutGroups(canEdit, shownView, okrEnabled);
  return createPortal(
    <div
      className="modal-mask"
      role="dialog"
      aria-modal="true"
      aria-label="键盘快捷键"
      onClick={() => useUiStore.getState().setHelpOpen(false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h3>键盘快捷键</h3>
          <span className="modal-hint">
            按 <kbd>?</kbd> 或 <kbd>Esc</kbd> 关闭
          </span>
        </header>

        <div className="shortcut-groups">
          {groups.map((g) => (
            <section
              className={`shortcut-group${g.group === '通用' ? ' shortcut-group-wide' : ''}`}
              key={g.group}
            >
              <h4>{g.group}</h4>
              <dl>
                {g.items.map(([key, desc]) => (
                  <div className="shortcut-row" key={`${g.group}-${key}-${desc}`}>
                    <dt>
                      {/* "a / A"、"← →" 里的 / 只是分隔符，别也画成一颗键 */}
                      {key.split(' / ').map((group, gi) => (
                        <span className="shortcut-keyset" key={group}>
                          {gi > 0 && <i aria-hidden="true">/</i>}
                          {group.split(' ').map((k) => (
                            <kbd key={k}>{k}</kbd>
                          ))}
                        </span>
                      ))}
                    </dt>
                    <dd>{desc}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>

        {/* 双击不是"键"，不占键位那一列；放在脚注里说 */}
        <footer className="modal-foot">
          {shownView === 'tasks' ? (
            <>
              <span>点标题也能就地展开详情；点行里的下拉改字段。</span>
              <span>
                右手留在 <kbd>j</kbd> <kbd>k</kbd> 上管上下选行；其余动作尽量用左手 ——{' '}
                <kbd>v</kbd> 代 <kbd>i</kbd>、<kbd>r</kbd> 代 <kbd>o</kbd>、<kbd>d</kbd> 代{' '}
                <kbd>Enter</kbd>。
              </span>
              <span>在输入框里打字时，这些快捷键不会触发 —— 按 Esc 交还键盘。</span>
            </>
          ) : (
            <>
              <span>双击卡片同样能开 / 关它的详情。</span>
              <span>详情面板可拖左边缘调宽，双击边缘回默认宽度。</span>
              <span>在输入框里打字时，这些快捷键不会触发 —— 按 Esc 交还键盘。</span>
            </>
          )}
        </footer>
      </div>
    </div>,
    document.body
  );
}