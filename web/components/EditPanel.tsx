/**
 * 右侧抽屉：**只读详情 + 编辑**，同一个组件两种模式。
 *
 * 双击卡片打开的是只读详情（描述全文、KR 全文、负责人、编号），
 * 面板头点「编辑」才切成可编辑表单 —— 双击就落进表单太容易误伤。
 *
 * 编辑范围刻意很窄：**只编辑当前卡片**——标题 / 状态 / 描述 / KR（含增删）。
 * 不碰子节点：新增、删除、改父级都是树结构操作，不属于"编辑这张卡片"，
 * 真要做需要单独的交互设计（拖拽 + 确认 + 重编号）。
 *
 * 编辑态界面上只留三块：标题（含状态）、描述、KR。段落数、空态提示、底部说明
 * 全去掉了——它们占的地方比它解释的内容多，鼠标悬停的 title 已经够用。
 * 输入框默认不画边框（`.panel-ghost`），靠底色块分组，聚焦时才显形。
 *
 * 保存策略：
 *   - 文字改动：停手 800ms 后自动 PATCH，只发变化的字段
 *   - KR 增删：立即执行，不进 debounce
 *   - `synced` 是"服务端已确认的内容"基线，diff 全靠它。写成功的字段才推进基线，
 *     失败的字段留在脏状态：外部同步不会覆盖用户正在输的字，也不会假装已保存。
 *
 * 两种模式共用同一套草稿状态：只读模式下草稿照常按当前卡片初始化，
 * 点「编辑」不用等一个异步过程就能直接落在已经对的内容上。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  Description,
  KR,
  KRChild,
  Status,
  TreeNode,
  UserStory,
} from '../../shared/types.ts';
import { parseUsIds } from '../../shared/links.ts';
import { api } from '../api/client.ts';
import { useTreeStore, usePanelNode, useCanEdit, type SaveState } from '../store/treeStore.ts';
import { krIssueRefs, issueTone, issueStateLabel, type IssueRef } from '../utils/issueLinks.ts';
import { sortUserStories, sortIssueRefs } from '../utils/sort.ts';
import { giteaIssueUrl, userStoryUrl } from '../config.ts';
import {
  useUiStore,
  clampPanelWidth,
  PANEL_MIN,
  PANEL_MAX,
  PANEL_WIDTH_DEFAULT,
} from '../store/uiStore.ts';
import { stripEmphasis } from '../utils/highlight.ts';
import { parseMentions } from '../utils/mention.ts';
import { InlineRichText } from './InlineRich.tsx';
import { noteToRaw, parseNote, type NoteDraft } from '../utils/note.ts';
import { NoteView } from './NoteView.tsx';
import { STATUS_LABEL } from '../utils/status.ts';

/** 停手多久自动保存 */
const AUTOSAVE_MS = 800;

const STATUS_OPTIONS: { value: Status | null; label: string }[] = [
  { value: null, label: '无状态标记' },
  { value: 'active', label: '进行中' },
  { value: 'paused', label: '已暂停' },
  { value: 'adjusted', label: '已调整' },
];

/**
 * 描述段的编辑草稿。
 *
 * 引用块（`>` 开头）的 `>` 标记**不在草稿里** —— 那是 markdown 的语法，
 * 存回去时由 noteToRaw 补回来（见 utils/note.ts）。草稿里放的是人能读懂的内容。
 */
type DescDraft = NoteDraft;

interface KRDraft {
  text: string;
  owner: string;
  children: ChildDraft[];
}

/**
 * 子项草稿：文本 + 下一层的子项。
 *
 * 层级是**数据里的**（parser 按缩进算出来的），这里只是把它原样搬进草稿，
 * 免得界面上看着是一层、存回去变成另一层。
 */
interface ChildDraft {
  text: string;
  children: ChildDraft[];
}

interface Draft {
  title: string;
  status: Status | null;
  descs: DescDraft[];
  krs: KRDraft[];
}

const empty = (): Draft => ({ title: '', status: null, descs: [], krs: [] });

/**
 * 描述 → 编辑草稿：拆成「小标题 + 正文」分开摆。
 *
 * 小标题有两种写法，按段落类型认（见 utils/note.ts）：
 *   - 引用块：`> 关键原则：` —— 裸标签，没有加粗壳
 *   - 普通段：`__本周期聚焦__：` —— 有壳（老格式 `__` / 新格式 `**`）
 * 壳用哪种由原文决定 —— 存回去时才不会把新格式的 `**` 写成老格式的 `__`。
 */
function descToDraft(d: Description): DescDraft {
  const n = parseNote(d.raw);
  return {
    label: n.label,
    body: n.body,
    wrap: n.wrap,
    quote: n.quote,
    sep: n.sep,
  };
}

/** 存回去时拼回去；引用块补回 `>`，小标题为空就原样存正文，不硬塞前缀 */
function draftToText(d: DescDraft): string {
  return noteToRaw(d);
}

function childToDraft(c: KRChild): ChildDraft {
  return { text: c.text, children: (c.children ?? []).map(childToDraft) };
}

function krToDraft(k: KR): KRDraft {
  return { text: k.text, owner: k.owner ?? '', children: k.children.map(childToDraft) };
}

function toDraft(n: TreeNode): Draft {
  return {
    title: n.title,
    status: n.status,
    descs: n.descriptions.map(descToDraft),
    krs: n.krs.map(krToDraft),
  };
}

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 全空的描述段等于不存在，不往 OKR.md 里写空行 */
const isBlankDesc = (d: DescDraft) => d.label === '' && d.body.trim() === '';

/**
 * toast / confirm 里用来指认"是哪一张卡"的短名。
 *
 * 编号去掉之后没有短编号可用了，就取标题前 12 个字；标题为空时退回结构 id，
 * 免得 toast 里出现一句没头没尾的「更新 」。
 */
function shortName(node: TreeNode): string {
  const t = node.title.trim();
  if (!t) return node.id;
  return t.length <= 12 ? t : `${t.slice(0, 12)}…`;
}

const SAVE_TEXT: Record<SaveState, string> = {
  idle: '',
  saving: '保存中…',
  saved: '已保存',
  error: '保存失败',
};

/**
 * 子项编辑：一层一层往下缩。
 *
 * 画出来的缩进只是把**数据里的**层级显示出来（parser 按缩进算出来的），
 * 写回去时服务端按原文的缩进步长补齐 —— 界面不决定排版。
 */
function ChildEditor({
  items,
  onChange,
}: {
  items: ChildDraft[];
  onChange: (next: ChildDraft[]) => void;
}) {
  const replace = (i: number, item: ChildDraft) =>
    onChange(items.map((y, j) => (j === i ? item : y)));

  return (
    <ul className="kr-children">
      {items.map((c, i) => (
        <li key={i}>
          <div className="kr-child-row">
            <input
              className="input panel-ghost"
              value={c.text}
              onChange={(e) => replace(i, { ...c, text: e.target.value })}
            />
            <button
              className="btn-ghost btn-danger panel-drop"
              title="删除子项"
              onClick={() => onChange(items.filter((_, j) => j !== i))}
            >
              ✕
            </button>
          </div>
          {c.children.length > 0 && (
            <ChildEditor
              items={c.children}
              onChange={(next) => replace(i, { ...c, children: next })}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

export function EditPanel() {
  const node = usePanelNode();
  const editing = useTreeStore((s) => s.panelEditing);
  const canEdit = useCanEdit();
  const saveState = useTreeStore((s) => s.saveState);
  const setPanelEditing = useTreeStore((s) => s.setPanelEditing);
  const closePanel = useTreeStore((s) => s.closePanel);
  const runWrite = useTreeStore((s) => s.runWrite);
  const panelWidth = useUiStore((s) => s.panelWidth);

  const [draft, setDraft] = useState<Draft>(empty);
  /** 服务端已确认的内容基线 */
  const synced = useRef<Draft>(empty());
  /** 草稿对应哪个卡片 id；换卡片时整体重置 */
  const draftFor = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 结构性操作期间，暂停"外部变化同步"，避免用半张卡片的树覆盖草稿 */
  const structuralRun = useRef(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const nodeRef = useRef(node);
  nodeRef.current = node;

  const cancelTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  /**
   * 把草稿推给服务端。
   *
   * 只推进"写成功"的字段基线：某个字段写失败就留在脏状态，
   * 下一次外部同步不会覆盖它，用户可以手动再触发一次保存。
   *
   * 基线是在**当前** `synced.current` 上就地推进的，不是把快照换掉——
   * await 期间可能有并发的写已经刷新过基线（同步副作用），换掉会把别人的更新抹了。
   */
  const save = useCallback(
    async (nodeId: string, node: TreeNode, d: Draft) => {
      const prev = synced.current;

      /**
       * 推进基线，但只在基线还是 `prev` 时推。
       *
       * await 期间可能已经切到别的卡片、把 `synced.current` 整个换掉了；
       * 这时再写就是把上一张卡的字段塞进新卡片的基线。
       */
      const confirm_ = (fn: (base: Draft) => void) => {
        if (synced.current === prev) fn(synced.current);
      };

      /* ---- 卡片字段（一次 PATCH 打包 title/status/descriptions） ---- */
      const body: Parameters<typeof api.patchNode>[1] = {};
      if (d.title !== prev.title) body.title = d.title;
      if (d.status !== prev.status) body.status = d.status;
      const descs = d.descs.filter((x) => !isBlankDesc(x));
      if (!eq(descs, prev.descs)) {
        body.descriptions = descs.map((x) => ({ label: x.label, text: draftToText(x) }));
      }

      if (Object.keys(body).length > 0) {
        const ok = await runWrite(`更新「${shortName(node)}」`, async () => {
          const r = await api.patchNode(nodeId, body);
          return { tree: r.tree, result: true, source: r.source };
        });
        if (ok) {
          confirm_((b) => {
            b.title = d.title;
            b.status = d.status;
            b.descs = d.descs;
          });
        }
      }

      /* ---- KR 逐条 PATCH。KR 的 id 是序号派生的，
             只有数量一致时才能按下标配对，否则交给结构性操作整表重建 ---- */
      if (d.krs.length === prev.krs.length) {
        for (let i = 0; i < d.krs.length; i++) {
          const k = d.krs[i];
          const p = prev.krs[i];
          if (eq(k, p)) continue;
          const krId = node.krs[i]?.id;
          if (!krId) continue;
          const kb: Parameters<typeof api.patchKR>[2] = {};
          if (k.text !== p.text) kb.text = k.text;
          if (k.owner !== p.owner) kb.owner = k.owner.trim() === '' ? null : k.owner.trim();
          if (!eq(k.children, p.children)) kb.children = k.children;
          if (Object.keys(kb).length === 0) continue;
          const ok = await runWrite(`更新「${shortName(node)}」KR${i + 1}`, async () => {
            const r = await api.patchKR(nodeId, krId, kb);
            return { tree: r.tree, result: true, source: r.source };
          });
          if (ok) confirm_((b) => (b.krs[i] = k));
        }
      }
    },
    [runWrite]
  );

  /**
   * 立刻把挂起的改动落盘。
   *
   * 不只是"取消 debounce"：关面板、切卡片、增删 KR 之前都必须先冲掉，
   * 否则最后 800ms 里打的字会被静默丢掉。没有挂起时什么都不做。
   */
  const flush = useCallback(async () => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
    const id = draftFor.current;
    const n = nodeRef.current;
    const d = draftRef.current;
    if (id && n && d) await save(id, n, d);
  }, [save]);

  /** 改草稿 → 800ms 后保存 */
  const edit = useCallback(
    (mutate: (d: Draft) => Draft) => {
      setDraft((cur) => mutate(cur));
      cancelTimer();
      timer.current = setTimeout(() => {
        timer.current = null;
        const id = draftFor.current;
        const n = nodeRef.current;
        const d = draftRef.current;
        if (!id || !n) return;
        void save(id, n, d);
      }, AUTOSAVE_MS);
    },
    [cancelTimer, save]
  );

  /* ---- 切换卡片：整体重置草稿。
        用 layoutEffect 是为了在 paint 之前换掉草稿，
        否则切卡片会有一帧闪出上一张卡的内容。
        flush 要在换 id 之前调用：它同步抓取当前 id/草稿，换晚了就抓空了。

        draftRef.current 必须在这里同步赋值：它平时只在 render 里刷新，
        而下面的同步副作用会跑在下一次 render 之前。不同步写，
        那个副作用读到的还是上一次的 empty()，会把整张卡判成"用户改过"。 ---- */
  useLayoutEffect(() => {
    if (draftFor.current === (node?.id ?? null)) return;
    void flush();
    draftFor.current = node?.id ?? null;
    const d = node ? toDraft(node) : empty();
    synced.current = d;
    draftRef.current = d;
    setDraft(d);
  }, [node, flush]);

  /* ---- 同一张卡片的外部变化（别的窗口改了文件 / 结构性操作回包）：
         只把与基线一致的字段刷成服务端值，正在输入的字段保持不动 ---- */
  useEffect(() => {
    if (!node || structuralRun.current || draftFor.current !== node.id) return;
    const cur = draftRef.current;
    const prev = synced.current;
    const fresh = toDraft(node);
    if (
      cur.title === prev.title &&
      cur.status === prev.status &&
      eq(cur.descs, prev.descs) &&
      eq(cur.krs, prev.krs) &&
      eq(prev, fresh)
    ) {
      return;
    }
    const merged: Draft = {
      title: cur.title === prev.title ? fresh.title : cur.title,
      status: cur.status === prev.status ? fresh.status : cur.status,
      descs: eq(cur.descs, prev.descs) ? fresh.descs : cur.descs,
      krs: eq(cur.krs, prev.krs) ? fresh.krs : cur.krs,
    };
    // 基线永远取服务端最新的，即使某些字段还没存成功
    synced.current = fresh;
    // 按**值**比，不能比引用：merged.descs 取自 fresh 时是新数组，
    // 内容却和 cur.descs 一样，用引用判会误判成"变了"，把草稿刷成一次多余的重渲染。
    if (
      merged.title !== cur.title ||
      merged.status !== cur.status ||
      !eq(merged.descs, cur.descs) ||
      !eq(merged.krs, cur.krs)
    ) {
      draftRef.current = merged;
      setDraft(merged);
    }
  }, [node]);

  /* ---- 卸载时别漏保存 ---- */
  useEffect(() => () => void flush(), [flush]);

  /* ---- 结构性操作：立即执行；先把挂起的文字改动冲掉，再整表重建草稿 ---- */
  const structural = useCallback(
    async (fn: () => Promise<void>) => {
      const id = draftFor.current;
      await flush();
      structuralRun.current = true;
      try {
        await fn();
      } finally {
        structuralRun.current = false;
      }
      // 从 store 读最新节点：闭包里的 nodeRef 还是写入前的那一版
      const fresh = id ? useTreeStore.getState().tree?.nodes[id] : undefined;
      const d = fresh ? toDraft(fresh) : empty();
      synced.current = d;
      draftRef.current = d;
      setDraft(d);
    },
    [flush]
  );

  const addKR = useCallback(async () => {
    const n = nodeRef.current;
    if (!n) return;
    await structural(async () => {
      await runWrite(`在「${shortName(n)}」新增 KR`, async () => {
        const r = await api.createKR(n.id, { text: '新 KR' });
        return { tree: r.tree, result: true, source: r.source };
      });
    });
  }, [structural, runWrite]);

  const delKR = useCallback(
    async (index: number) => {
      const n = nodeRef.current;
      const kr = n?.krs[index];
      if (!n || !kr) return;
      const preview = kr.text.slice(0, 20) || '（空）';
      if (!confirm(`删除「${shortName(n)}」的 KR${index + 1}「${preview}」？\n此操作会写回 OKR.md。`)) return;
      await structural(async () => {
        await runWrite(`删除「${shortName(n)}」KR${index + 1}`, async () => {
          const r = await api.deleteKR(n.id, kr.id);
          return { tree: r.tree, result: true, source: r.source };
        });
      });
    },
    [structural, runWrite]
  );

  const krs = useMemo(() => draft.krs, [draft.krs]);

  if (!node) return null;

  const setDesc = (i: number, patch: Partial<DescDraft>) =>
    edit((d) => ({
      ...d,
      descs: d.descs.map((x, j) => (j === i ? { ...x, ...patch } : x)),
    }));

  const setKR = (i: number, patch: Partial<KRDraft>) =>
    edit((d) => ({
      ...d,
      krs: d.krs.map((x, j) => (j === i ? { ...x, ...patch } : x)),
    }));

  /**
   * 面板上的操作按钮。
   *
   * **不占顶上那条横栏**：只读态贴在编号那一行的右端，编辑态贴在状态选择器
   * 那一行的右端。面板原来为这几个小按钮单留了一条空栏，右上角一空出来，
   * 那条栏就只剩一条边线和一片空白 —— 内容直接顶到边，跟左侧维度栏一样。
   */
  const tools = (
    <div className="edit-panel-tools">
      {editing && SAVE_TEXT[saveState] && (
        <span className={`save-state save-${saveState}`}>{SAVE_TEXT[saveState]}</span>
      )}
      {/* 编辑只在面板里进：详情是默认态，双击卡片不会直接落进表单 */}
      {editing ? (
        <button className="btn-ghost" onClick={() => setPanelEditing(false)} title="回到只读详情">
          完成
        </button>
      ) : (
        canEdit && (
          <button className="btn-ghost" onClick={() => setPanelEditing(true)} title="编辑这张卡片">
            ✎ 编辑
          </button>
        )
      )}
    </div>
  );

  return (
    <aside className="edit-panel" data-node-id={node.id} style={{ width: panelWidth }}>
      <PanelResizer />

      {editing ? (
        <div className="edit-panel-body">
          {/* ---------- 标题 + 状态：不设小标题 ----------
              这块是面板的主语，字号和留白已经能把它和下面两个列表分开，
              再套一层「基本信息」标题只会多一行噪音。 */}
          <section className="panel-section">
            <textarea
              className="input panel-title"
              rows={2}
              value={draft.title}
              placeholder="目标标题"
              onChange={(e) => edit((d) => ({ ...d, title: e.target.value }))}
            />
            <div className="panel-status-row">
              <select
                className="input input-sm panel-status"
                value={draft.status ?? ''}
                title="状态：写进标题行末尾，如「（已暂停）」"
                onChange={(e) => edit((d) => ({ ...d, status: (e.target.value || null) as Status | null }))}
              >
                {STATUS_OPTIONS.map((o) => (
                  <option key={o.label} value={o.value ?? ''}>
                    {o.label}
                  </option>
                ))}
              </select>
              {tools}
            </div>
          </section>

          {/* ---------- 描述 ---------- */}
          <section className="panel-section">
            <div className="panel-section-head">
              <h4>描述</h4>
              <button
                className="btn-ghost panel-add"
                title="新增一段描述"
                onClick={() =>
                  edit((d) => ({
                    ...d,
                    descs: [...d.descs, { label: '', body: '', wrap: '', quote: false, sep: '：' }],
                  }))
                }
              >
                ＋
              </button>
            </div>

            {draft.descs.map((d, i) => (
              <div className={['desc-item', d.quote && 'is-quote'].filter(Boolean).join(' ')} key={i}>
                <div className="desc-head">
                  <input
                    className="input input-sm panel-ghost desc-label"
                    value={d.label}
                    placeholder={d.quote ? '小标题' : '小标题（加粗）'}
                    onChange={(e) => setDesc(i, { label: e.target.value })}
                  />
                  <button
                    className="btn-ghost btn-danger panel-drop"
                    title="删除这段描述"
                    onClick={() => edit((d) => ({ ...d, descs: d.descs.filter((_, j) => j !== i) }))}
                  >
                    ✕
                  </button>
                </div>
                <textarea
                  className="input panel-ghost"
                  rows={3}
                  value={d.body}
                  placeholder="描述正文"
                  title={d.quote ? '引用块：保存时自动补回 > 标记' : '描述正文'}
                  onChange={(e) => setDesc(i, { body: e.target.value })}
                />
              </div>
            ))}
          </section>

          {/* ---------- KR ---------- */}
          <section className="panel-section">
            <div className="panel-section-head">
              <h4>KR</h4>
              <button
                className="btn-ghost panel-add"
                title="新增 KR（追加到末尾，编号自动重排）"
                onClick={() => void addKR()}
              >
                ＋ 新增 KR
              </button>
            </div>

            <ul className="kr-editor-list">
              {krs.map((k, i) => (
                <li className="kr-editor-item" key={i}>
                  <div className="kr-editor-head">
                    <span className="kr-editor-no">KR{i + 1}</span>
                    <input
                      className="input kr-owner-input"
                      value={k.owner}
                      placeholder="负责人"
                      onChange={(e) => setKR(i, { owner: e.target.value })}
                    />
                    <button
                      className="btn-ghost btn-danger panel-drop"
                      title="删除这条 KR"
                      onClick={() => void delKR(i)}
                    >
                      ✕
                    </button>
                  </div>

                  <textarea
                    className="input panel-ghost"
                    rows={2}
                    value={k.text}
                    placeholder="KR 内容"
                    onChange={(e) => setKR(i, { text: e.target.value })}
                  />

                  {k.children.length > 0 && (
                    <ChildEditor
                      items={k.children}
                      onChange={(next) => setKR(i, { children: next })}
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : (
        <DetailBody node={node} tools={tools} />
      )}

      {/* 底部边缘的收起按钮：跟左侧维度栏一个路子 —— 收起在**底边**，
          不在右上角。两边的侧栏用同一种手势，肌肉记忆不用重建。 */}
      <button
        type="button"
        className="panel-collapse"
        title="收起侧边栏"
        onClick={closePanel}
      >
        <span aria-hidden="true">›</span>
        <span className="visually-hidden">收起侧边栏</span>
      </button>
    </aside>
  );
}

/**
 * 面板左缘的拖拽把手：宽度存在 uiStore，刷新后还在。
 *
 * 用 pointer 事件而不是 mouse —— 触屏上同一套代码就能拖，不用再写一份触摸分支。
 * 把手在指针按下时捕获自己，鼠标移出把手、甚至移出窗口，后续事件照样收得到。
 *
 * 键盘也留着：← → 逐步调、Home/End 到两端、双击回默认宽度。窄把手对鼠标友好，
 * 对纯键盘用户不太友好，而方向键调整一条竖分隔线本来就是它的标准语义。
 */
function PanelResizer() {
  const panelWidth = useUiStore((s) => s.panelWidth);
  const setPanelWidth = useUiStore((s) => s.setPanelWidth);
  const resetPanelWidth = useUiStore((s) => s.resetPanelWidth);

  const [dragging, setDragging] = useState(false);
  /** 拖动起点；存起始宽度而不是累加位移，抖动和丢失事件都不会积累误差 */
  const drag = useRef<{ startX: number; startW: number } | null>(null);

  /** 拖动时把鼠标样式和选中态钉在 body 上：指针离开把手也不会变回箭头、也不会选中文字 */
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
    // 主键之外（右键、触控笔尾端）不开始拖
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startW: panelWidth };
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    // 面板在右边：往左拖它变宽，所以位移要反过来算
    setPanelWidth(clampPanelWidth(d.startW + (d.startX - e.clientX)));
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
    // 面板在右边：← 变宽、→ 变窄
    switch (e.key) {
      case 'ArrowLeft':
        setPanelWidth(clampPanelWidth(panelWidth + step));
        break;
      case 'ArrowRight':
        setPanelWidth(clampPanelWidth(panelWidth - step));
        break;
      case 'Home':
        setPanelWidth(PANEL_MIN);
        break;
      case 'End':
        setPanelWidth(PANEL_MAX);
        break;
      case 'Enter':
        resetPanelWidth();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      className="panel-resizer"
      data-dragging={dragging || undefined}
      data-keys-off=""
      role="separator"
      aria-orientation="vertical"
      aria-label="调整面板宽度"
      aria-valuenow={panelWidth}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={PANEL_MAX}
      aria-valuetext={`${panelWidth} 像素（默认 ${PANEL_WIDTH_DEFAULT}）`}
      tabIndex={0}
      title="拖动调整宽度 · 双击回默认 · ← → 微调"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={resetPanelWidth}
      onKeyDown={onKeyDown}
    />
  );
}

/**
 * 一条 KR 关联的用户故事。
 *
 * 一条都没关联时不画任何东西：写一句"还没有用户故事"会误导成"确认没有"，
 * 而关联本来就是部分的，大部分 KR 本来就没有对应的用户故事。
 */
function UsList({ stories }: { stories: UserStory[] }) {
  return (
    <div className="us-list">
      <ul>
        {stories.map((s) => (
          <UsRow key={s.id} story={s} />
        ))}
      </ul>
    </div>
  );
}

function UsRow({ story }: { story: UserStory }) {
  const url = userStoryUrl(story.id);
  return (
    <li className="us-row">
      {/* 标识是个链接：点开就是用户故事系统上那一条（跟 issue 那边一个道理）。
          没配用户故事系统就只显示标识，不出链接。 */}
      {url ? (
        <a
          className="us-id"
          href={url}
          target="_blank"
          rel="noreferrer"
          title={`在用户故事系统上打开用户故事 ${story.id}`}
        >
          {story.id}
        </a>
      ) : (
        <span className="us-id">{story.id}</span>
      )}
      <span className="us-title">{stripEmphasis(story.title)}</span>
      <span className={`us-status us-status-${statusTone(story.status)}`}>{story.status}</span>
      {story.assignee && <span className="us-owner">{story.assignee}</span>}
    </li>
  );
}

/**
 * 一条 KR 关联的 Gitea issue。
 *
 * 一条都没关联时不画任何东西（跟用户故事同一个道理：关联本来就是部分的）。
 * 编号本身是个链接 —— 点开就是 Gitea 上那一条。
 *
 * Gitea 上查不到这个编号时（写错了、或者被删了）照样列出来，标成警告色：
 * 悄悄藏起来会让人以为那条 KR 本来就没挂 issue。
 */
function IssueList({ refs, loaded }: { refs: IssueRef[]; loaded: boolean }) {
  return (
    <div className="issue-list">
      <ul>
        {refs.map((item) => (
          <IssueRow key={item.number} item={item} loaded={loaded} />
        ))}
      </ul>
    </div>
  );
}

// 属性不能叫 `ref` —— 那是 React 的保留名，会被当成 ref 传进来（值是 undefined）
function IssueRow({ item, loaded }: { item: IssueRef; loaded: boolean }) {
  const issue = item.issue;
  const url = giteaIssueUrl(item.number);
  return (
    <li className="issue-row">
      {url ? (
        <a
          className="issue-id"
          href={url}
          target="_blank"
          rel="noreferrer"
          title={`在 Gitea 上打开 issue #${item.number}`}
        >
          #{item.number}
        </a>
      ) : (
        <span className="issue-id">#{item.number}</span>
      )}
      <span className="issue-title">
        {issue ? issue.title : loaded ? 'Gitea 上没有这个 issue' : '没取到 Gitea 数据'}
      </span>
      {!!issue?.assignees?.length && (
        <span className="issue-assignee">{issue.assignees.join('、')}</span>
      )}
      {issue ? (
        <span className={`issue-status issue-status-${issueTone(issue)}`}>
          {issueStateLabel(issue)}
        </span>
      ) : loaded ? (
        <span className="issue-status issue-status-missing">不存在</span>
      ) : (
        <span className="issue-status issue-status-missing">状态未知</span>
      )}
    </li>
  );
}

/** 状态 → 语气档位（颜色在 global.css 里，跟状态徽标同一套色） */
function statusTone(status: string): string {
  switch (status) {
    case '已完成':
      return 'done';
    case '已废弃':
      return 'dead';
    case '已阻塞':
      return 'blocked';
    case '验证中':
    case '已开发':
      return 'wip';
    default:
      return 'todo';
  }
}

/**
 * 只读详情里的子项列表：层级照原样缩下去。
 *
 * `- PHand` 下面那层规格是**数据里的**层级（parser 按缩进算出来的），
 * 摊平显示会让人以为那些规格是 PHand 的兄弟项。
 */
function DetailChildren({ children }: { children: KRChild[] }) {
  return (
    <ul className="detail-kr-children">
      {children.map((c, i) => (
        <li key={i}>
          <InlineRichText text={c.text} />
          {c.children?.length ? <DetailChildren children={c.children} /> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * 只读详情：双击卡片打开的那一面。
 *
 * 摆的是卡片上摆不下、又不能编辑时看不到的东西 —— 编号、描述全文、
 * KR 全文与子项、负责人。KR 正文里的 @提及 照样摘出来单列，
 * 和卡片上一套视觉（见 utils/mention.ts）。
 */
function DetailBody({ node, tools }: { node: TreeNode; tools: ReactNode }) {
  const stories = useTreeStore((s) => s.stories);
  const issues = useTreeStore((s) => s.issues);

  // 这张卡名下总共关联了多少条用户故事
  const totalUs = useMemo(() => {
    if (!stories) return 0;
    return node.krs.reduce((sum, kr) => sum + parseUsIds(kr.linkRaw).length, 0);
  }, [stories, node]);

  return (
    <div className="detail-body">
      {/* 编号卡面上不画（层级靠连线），但"这张卡是 O2-3-1"这种信息总得有处可查。
          这一行右边空着，「编辑」就贴在这儿 —— 编号本来就要占一行，
          工具条搭个顺风车，不另起一条空栏。 */}
      <div className="detail-meta">
        <span className="detail-id">{node.displayId}</span>
        {tools}
      </div>

      <h3 className="detail-title">{node.title}</h3>

      {node.status && (
        <span className={`okr-badge detail-badge okr-badge-${node.status}`}>
          {STATUS_LABEL[node.status] ?? node.status}
        </span>
      )}

      {/* 没有描述就整节不画：空 section 在 flex 容器里照样占一个 gap，
          会在标题和 KR 之间白留一段（原来还垫了一句空的 panel-hint）。 */}
      {node.descriptions.length > 0 && (
        <section className="detail-section">
          {/* 备注（`>` 引用块）按内容画：`>` 是 markdown 的语法，不该出现在内容里。
              文字一字不改，改的是**画法**。 */}
          {node.descriptions.map((d, i) => (
            <NoteView key={i} raw={d.raw} />
          ))}
        </section>
      )}

      {/* KR 块：上半是「这个目标是什么」，下半是「它承诺了什么」。
          两段之间原来隔着一道粗横线，那道线拿掉了 —— 但它顺带撑出来的
          间距得补回来，否则备注和 KR1 会挤在一起。 */}
      <section className="detail-section detail-kr-block">
        {node.krs.length === 0 ? (
          <p className="panel-hint">还没有 KR。</p>
        ) : (
          <ul className="detail-krs">
            {node.krs.map((kr) => {
              const { text, owners } = parseMentions(kr);
              const usIds = parseUsIds(kr.linkRaw);
              // 两张列表都按编号升序（见 utils/sort.ts）
              const list = stories
                ? sortUserStories(usIds.map((id) => stories[id]).filter((s): s is UserStory => !!s))
                : [];
              // Gitea issue：跟用户故事同一个函数出引用（web/utils/issueLinks.ts）——
              // 卡面徽标和这里算的是同一份
              const issueRefs = sortIssueRefs(krIssueRefs(kr, issues));
              return (
                <li className="detail-kr" key={kr.id}>
                  <div className="detail-kr-head">
                    <span className="detail-kr-no">KR{kr.index}</span>
                    {owners.map((name) => (
                      <span className="kr-owner" key={name}>
                        @{name}
                      </span>
                    ))}
                  </div>
                  <p className="detail-kr-text">
                    <InlineRichText text={text} />
                  </p>
                  {kr.children.length > 0 && <DetailChildren children={kr.children} />}
                  {list.length > 0 && <UsList stories={list} />}
                  {issueRefs.length > 0 && <IssueList refs={issueRefs} loaded={!!issues} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
