/**
 * 左侧栏：通用维度（`DIMENSIONS.md` 登记的那些；老部署是 OKR.md 顶部 `# dimensions` 段）。
 *
 * 维度是**正交的坐标轴**，产品（`productions`）只是其中一个 key。
 * 这一栏按 `tree.dimensions` 渲染，**不写死任何维度名**：
 * 新增一个 `## teams` 段，侧栏就多一组团队维度。
 *
 * ## 长什么样
 *
 * 每个维度一组；组内是顶层条目，条目下可展开版本/子项：
 *
 *     产品
 *       ● P              ← 顶层条目：头部行
 *         ● P1.3         ← 版本/子项：可展开（展开看它的段）
 *       ● L
 *     团队
 *       ● platform
 *         ● web
 *
 * 维度标题（名称 + key）始终显示，哪怕只有一个维度 —— 不然「这一组是什么」
 * 只能靠条目名猜。
 *
 * 收起态（`is-collapsed`）也是同一棵树：维度标题 + 每个条目（含子条目，
 * 靠缩进分层级），点任意一行都会展开侧栏并把它的祖先链一起打开。
 *
 * ## 折叠为什么用原生 `<details>`
 *
 * 折叠起来的内容**必须留在 DOM 里**：Ctrl+F 要能搜到、读屏软件要能读到、
 * `<summary>` 自带展开状态语义。条件渲染把内容删掉，这三件事一起丢。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTreeStore } from '../store/treeStore.ts';
import { useUiStore } from '../store/uiStore.ts';
import { SIDEBAR_MIN, SIDEBAR_MAX, SIDEBAR_WIDTH_DEFAULT } from '../store/uiStore.ts';
import { parseIssueNumbers, parseUsIds } from '../../shared/links.ts';
import { isUnfinished } from '../utils/usLinks.ts';
import { InlineRichText } from './InlineRich.tsx';
import {
  countByDimension,
  UNKNOWN_DIMENSION_COLOR,
} from '../utils/dimensions.ts';
import type { GiteaIssue } from '../api/issues.ts';
import type {
  Dimension,
  DimensionItem,
  DimensionSection,
  ProductionItem,
} from '../../shared/types.ts';
import './DimensionSidebar.css';

/** 登记表是空的时候的占位（引用恒定，别每次渲染造一个新数组） */
const NO_DIMENSIONS: readonly Dimension[] = [];
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();

type Stories = Record<string, { status: string }> | null;
type Issues = Record<string, GiteaIssue> | null;

/** 一条目：正文 + 负责人 + 两枚徽标 */
function DimensionItemView({
  item,
  stories,
  issues,
  depth = 0,
}: {
  item: ProductionItem;
  stories: Stories;
  issues: Issues;
  depth?: number;
}) {
  const usIds = parseUsIds(item.linkRaw);
  const usList = usIds.map((id) => stories?.[id]).filter(Boolean) as { status: string }[];
  const us = usList.length
    ? {
        unfinished: usList.filter((s) => isUnfinished(s.status)).length,
        total: usList.length,
      }
    : null;

  const issueNums = parseIssueNumbers(item.linkRaw);
  const openIssues = issueNums.filter((n) => issues?.[String(n)]?.state === 'open').length;

  return (
    <li className={`pr-item${depth > 0 ? ' is-child' : ''}`}>
      <span className="pr-item-text">
        <InlineRichText text={item.text} />
      </span>
      <span className="pr-item-meta">
        {item.owner && <span className="pr-owner">{item.owner}</span>}
        {us && (
          <span className={`pr-badge pr-us${us.unfinished === 0 ? ' is-done' : ''}`}>
            {us.unfinished}/{us.total}
          </span>
        )}
        {issueNums.length > 0 && (
          <span className={`pr-badge pr-issue${issues && openIssues === 0 ? ' is-done' : ''}`}>
            {issues ? `${openIssues}/${issueNums.length}` : issueNums.length}
          </span>
        )}
      </span>
      {item.children.length > 0 && (
        <ul className="pr-children">
          {item.children.map((c, i) => (
            <DimensionItemView
              key={i}
              item={c}
              stories={stories}
              issues={issues}
              depth={depth + 1}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * 一段：段名 + 一行摘要，点开才铺开条目。
 *
 * 摘要在 `<summary>` 里 —— 展开时它让位给条目（CSS 藏起来），
 * 折叠时它替条目站在那儿，一眼知道这段大概有什么。
 */
function DimensionSectionView({
  section,
  stories,
  issues,
}: {
  section: DimensionSection;
  stories: Stories;
  issues: Issues;
}) {
  const empty = section.items.length === 0;

  return (
    <details className={`pr-det pr-section${empty ? ' is-empty' : ''}`}>
      <summary className="pr-sum">
        <span className="pr-label">{section.label}</span>
        {!empty && (
          <span className="pr-preview" aria-hidden="true">
            {section.items.map((item, i) => (
              <span key={i}>
                {i > 0 && '、'}
                <InlineRichText text={item.text} />
              </span>
            ))}
          </span>
        )}
        {!empty && <span className="pr-count">{section.items.length}</span>}
      </summary>
      <ul className="pr-items">
        {section.items.map((item, i) => (
          <DimensionItemView key={i} item={item} stories={stories} issues={issues} />
        ))}
      </ul>
    </details>
  );
}

/** 版本/子项：可展开，支持继续嵌套 */
function DimensionSubItemView({
  item,
  stories,
  issues,
  openIds,
  setOpen,
}: {
  item: DimensionItem;
  stories: Stories;
  issues: Issues;
  openIds: Set<string>;
  setOpen: (id: string, open: boolean) => void;
}) {
  const open = openIds.has(item.id);
  const deleted = item.deleted;
  return (
    <details
      className={`pr-det pr-version${deleted ? ' is-deleted' : ''}`}
      open={open}
      onToggle={(e) => setOpen(item.id, e.currentTarget.open)}
    >
      <summary className="pr-sum">
        <span
          className="pr-dot pr-dot-sm"
          style={{ background: deleted ? UNKNOWN_DIMENSION_COLOR : item.color }}
        />
        <span className={`pr-version-title${deleted ? ' is-deleted' : ''}`}>{item.name}</span>
        <span className="pr-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </summary>
      <div className="pr-sections">
        {item.sections.map((s, i) => (
          <DimensionSectionView key={`s${i}`} section={s} stories={stories} issues={issues} />
        ))}
        {item.children.map((c) => (
          <DimensionSubItemView
            key={c.id}
            item={c}
            stories={stories}
            issues={issues}
            openIds={openIds}
            setOpen={setOpen}
          />
        ))}
      </div>
    </details>
  );
}

/** 顶层条目：头部行 + 自己的段 + 版本/子项 */
function DimensionItemRow({
  item,
  related,
  stories,
  issues,
  openIds,
  setOpen,
}: {
  item: DimensionItem;
  related: ReadonlyMap<string, number>;
  stories: Stories;
  issues: Issues;
  openIds: Set<string>;
  setOpen: (id: string, open: boolean) => void;
}) {
  const deleted = item.deleted;
  return (
    <li className="pr-production">
      <div className="pr-product-row">
        <span
          className="pr-dot"
          style={{ background: deleted ? UNKNOWN_DIMENSION_COLOR : item.color }}
        />
        <span className={`pr-name${deleted ? ' is-deleted' : ''}`}>{item.name}</span>
        <span className="pr-count">
          <span className="visually-hidden">关联 </span>
          {related.get(item.code) ?? 0}
          <span className="visually-hidden"> 处</span>
        </span>
      </div>
      {/* 段（目标 / 职责 …）整体缩进一级：三角对齐条目名，文字再深一点。
          子条目（A1 等）本身已有自己的缩进，不放进这个容器，免得叠两层。 */}
      {item.sections.length > 0 && (
        <div className="pr-item-sections">
          {item.sections.map((s, i) => (
            <DimensionSectionView key={`s${i}`} section={s} stories={stories} issues={issues} />
          ))}
        </div>
      )}
      {item.children.map((c) => (
        <DimensionSubItemView
          key={c.id}
          item={c}
          stories={stories}
          issues={issues}
          openIds={openIds}
          setOpen={setOpen}
        />
      ))}
    </li>
  );
}

/**
 * 收起态的一行：色点 + 名字。子条目也列出来，靠缩进分层级。
 *
 * 点哪一行都会展开侧栏；点子条目时把祖先链一起打开，否则它藏在
 * 收起的 `<details>` 里，展开侧栏也看不见它。
 */
function RailItemButton({
  item,
  depth,
  ancestors,
  onOpen,
}: {
  item: DimensionItem;
  depth: number;
  ancestors: readonly string[];
  onOpen: (ids: readonly string[]) => void;
}) {
  const deleted = item.deleted;
  return (
    <>
      <button
        type="button"
        className={`pr-rail-btn is-version${deleted ? ' is-deleted' : ''}${
          depth > 0 ? ' is-nested' : ''
        }`}
        style={depth > 0 ? { paddingLeft: 12 + depth * 10 } : undefined}
        title={`展开 ${item.name}`}
        onClick={() => onOpen([...ancestors, item.id])}
      >
        <span
          className="pr-dot pr-dot-sm"
          style={{ background: deleted ? UNKNOWN_DIMENSION_COLOR : item.color }}
          aria-hidden="true"
        />
        <span className={`pr-rail-name is-version${deleted ? ' is-deleted' : ''}`}>
          {item.name}
        </span>
      </button>
      {item.children.map((child) => (
        <RailItemButton
          key={child.id}
          item={child}
          depth={depth + 1}
          ancestors={[...ancestors, item.id]}
          onOpen={onOpen}
        />
      ))}
    </>
  );
}

/**
 * 维度栏右缘的拖拽把手：宽度存在 uiStore，刷新后还在。
 */
function SidebarResizer() {
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const resetSidebarWidth = useUiStore((s) => s.resetSidebarWidth);

  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [dragging]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startW: sidebarWidth };
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    // 维度栏在左边：往右拖变宽，位移方向跟面板正好相反
    setSidebarWidth(d.startW + (e.clientX - d.startX));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    switch (e.key) {
      case 'ArrowRight':
        setSidebarWidth(sidebarWidth + step);
        break;
      case 'ArrowLeft':
        setSidebarWidth(sidebarWidth - step);
        break;
      case 'Home':
        setSidebarWidth(SIDEBAR_MIN);
        break;
      case 'End':
        setSidebarWidth(SIDEBAR_MAX);
        break;
      case 'Enter':
        resetSidebarWidth();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      className="pr-resizer"
      data-dragging={dragging || undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整维度栏宽度"
      aria-valuenow={sidebarWidth}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      aria-valuetext={`${sidebarWidth} 像素（默认 ${SIDEBAR_WIDTH_DEFAULT}）`}
      tabIndex={0}
      title="拖动调整宽度 · 双击回默认 · ← → 微调"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={resetSidebarWidth}
      onKeyDown={onKeyDown}
    />
  );
}

/**
 * 左侧栏本体。
 *
 * 整个栏是**从树里派生**的：维度来自 `tree.dimensions`，关联处数是现算的。
 * 什么都不落盘 —— 树上没有「侧栏」这个概念，只有「维度」。
 */
export function DimensionSidebar() {
  const tree = useTreeStore((s) => s.tree);
  const stories = useTreeStore((s) => s.stories);
  const issues = useTreeStore((s) => s.issues);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);

  const dimensions = tree?.dimensions ?? NO_DIMENSIONS;

  // 关联处数：整棵树里带这个标记的 KR 有几条（派生值，不另存）
  const related = useMemo(
    () => countByDimension(tree?.nodes ?? {}, dimensions),
    [tree, dimensions]
  );

  // 展开的版本/子项：谁开着。收起时点某个条目，就顺手把它打开。
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const setOpen = (id: string, open: boolean) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  // 打开一整条祖先链（收起态点子条目时用）
  const openChain = (ids: readonly string[]) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });

  // 开合原则：只要有任意一个版本/子项展开，侧栏就展开；全部收起就自动收起。
  const sidebarOpen = openIds.size > 0;

  // 收起态：每个维度一组，组内是所有条目（子条目也列，缩进分层级）
  if (!sidebarOpen) {
    return (
      <aside className="pr-sidebar is-collapsed" aria-label="维度">
        <ul className="pr-rail">
          {dimensions.map((dim) => (
            <li key={dim.key} className="pr-rail-item">
              <div className="pr-rail-btn pr-rail-head" title={dim.name}>
                <span className="pr-rail-name">{dim.name}</span>
              </div>
              {dim.items.map((item) => (
                <RailItemButton
                  key={item.id}
                  item={item}
                  depth={0}
                  ancestors={[]}
                  onOpen={openChain}
                />
              ))}
            </li>
          ))}
        </ul>
      </aside>
    );
  }

  return (
    <aside className="pr-sidebar" aria-label="维度" style={{ width: sidebarWidth }}>
      {dimensions.length === 0 ? (
        <p className="pr-empty">
          没有登记任何维度。
          <br />
          在 <code>DIMENSIONS.md</code> 里写一段 <code># productions</code>
          这样的标题，维度就登记进来了。
        </p>
      ) : (
        <ul className="pr-list">
          {dimensions.map((dim) => (
            <li key={dim.key} className="pr-dimension">
              <div className="pr-dim-heading">
                <span className="pr-dim-name">{dim.name}</span>
                {/* 没写 `> 名称` 时 name 就是 key，别重复显示两遍 */}
                {dim.name !== dim.key && <span className="pr-dim-key">{dim.key}</span>}
              </div>
              {dim.items.map((item) => (
                <DimensionItemRow
                  key={item.id}
                  item={item}
                  related={related.get(dim.key) ?? EMPTY_COUNTS}
                  stories={stories}
                  issues={issues}
                  openIds={openIds}
                  setOpen={setOpen}
                />
              ))}
            </li>
          ))}
        </ul>
      )}
      {/* 底部边缘的收起按钮：一下把全部版本/子项收起 → 侧栏跟着收起 */}
      <button
        type="button"
        className="pr-collapse"
        title="收起侧边栏"
        onClick={() => setOpenIds(new Set())}
      >
        <span aria-hidden="true">‹</span>
        <span className="visually-hidden">收起侧边栏</span>
      </button>
      <SidebarResizer />
    </aside>
  );
}
