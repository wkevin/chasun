/**
 * OKR 卡片（React Flow 自定义节点）。
 *
 * 点击行为分两级：
 *   - **单击**：只选中，不开面板 —— 浏览时想快速划过一棵树，
 *     不该每点一下就把抽屉顶出来。
 *   - **双击**：打开侧边面板的**只读详情**（描述 / 全文 KR / 负责人）。
 *     想编辑在面板里点「编辑」再进 —— 双击就开可编辑表单太容易误伤。
 *   编辑入口在面板里，折叠走 **a** 快捷键 —— 卡面上一个按钮都不摆。
 *
 * 卡面上只放"看得见的结论"：标题、KR 条目、KR 负责人。
 * 描述段不摆（篇幅长、位置深，要看进详情面板）；**编号也不摆** ——
 * 层级靠连线表达，编号只占标题的宽度。节点身份用 React Flow 自带的
 * data-id（结构路径 o_0_1_2），给测试和定位用，人看不见。
 *
 * **卡面没有页脚**：KR 总数不摆（KR 全部都画出来了，数一下就知道），
 * 折叠按钮也不摆 —— 那是这个界面上唯一一个纯装饰的小控件。
 * 折叠用 **a** 快捷键（选中卡片之后按），见 components/Shortcuts.tsx。
 *
 * 负责人（`@某人`）从 KR 正文里摘出来，排在正文**末尾**跟着一起折行，
 * 见 utils/mention.ts —— 单列成一列的话，它是从每一行都扣宽度。
 *
 * Handle 方向：L1/L2 从 Bottom 向下发边，level ≥ 2 从 Top 接边。
 */

import { memo, useMemo, type CSSProperties } from 'react';
import { Handle, Position, type NodeProps } from 'reactflow';
import type { Dimension, TreeNode } from '../../../shared/types.ts';
import { allocateKrLines } from '../../../shared/krBudget.ts';
import { linkRefText, matchLinkRefs } from '../../../shared/links.ts';
import { KR_TEXT_LIMIT } from '../../config.ts';
import { fitKrText, krNaturalLines, type KrInline } from '../../utils/krFit.ts';
import { splitHighlight, truncate } from '../../utils/highlight.ts';
import { parseInline, truncateAtoms, type InlineAtom } from '../../utils/inline.ts';
import { parseMentions } from '../../utils/mention.ts';
import { buildDimensionIndex, krDimensionRefs } from '../../utils/dimensions.ts';
import { InlineRich } from '../../components/InlineRich.tsx';
import type { KrUsCount } from '../../utils/usLinks.ts';
import type { KrIssueCount } from '../../utils/issueLinks.ts';
import { STATUS_LABEL } from '../../utils/status.ts';
import { useTreeStore } from '../../store/treeStore.ts';
import './OKRCard.css';

export interface OKRCardData {
  node: TreeNode;
  isCollapsed: boolean;
  depth: number;
  isSelected: boolean;
  isHighlighted: boolean;
  hitKRs: Set<number>;
  /** KR id → 关联的用户故事「未完成/总数」；没有关联的 KR 不进这个 map（卡面不画） */
  usCounts: Map<string, KrUsCount>;
  /** KR id → 关联的 Gitea issue「还开着/一共」；没有关联的 KR 不进这个 map（卡面不画） */
  issueCounts: Map<string, KrIssueCount>;
  /**
   * 这张卡的 KR 区一共几行（0 = 不限行）。
   *
   * m = 全树里 KR 最多的那张卡有几条 KR（见 shared/krBudget.ts）。
   * 布局那边算高度用的是同一个值 —— 免得"排的位置"和"画出来的高度"两套口径。
   */
  krBudget: number;
  /** 「全部」tab 里的顶层卡：点一下是切到它自己的 tab，不是选中 */
  isOverview?: boolean;
}

/** 一行最多摆几个负责人，超出的折成 +N —— 名字占的是 KR 正文的宽度 */
const OWNER_CHIP_LIMIT = 2;

/** 登记表是空的时候的占位（引用恒定，别每次渲染造一个新数组） */
const NO_DIMENSIONS: readonly Dimension[] = [];

function Highlighted({ text, term }: { text: string; term: string }) {
  const parts = splitHighlight(text, term);
  return (
    <>
      {parts.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}

/**
 * 行数上限落成内联样式。
 *
 * 每一行 clamp 的上限**不一样**（每条 KR 分到的行数不同），所以不能靠
 * 全局 CSS 变量 —— 只能逐条给内联样式。
 *
 * 不限行（0）时 clamp 整个撤掉：`-webkit-line-clamp` 收不了 0，
 * 得连 `display` 一起放回普通块（`-webkit-box` 是 clamp 的前提）。
 */
function clampStyle(lines: number): CSSProperties {
  return lines > 0
    ? { WebkitLineClamp: lines }
    : { WebkitLineClamp: 'unset', display: 'block' };
}

/** 一条 KR 在卡面上的全部素材：正文、负责人、徽标 */
interface KrRow {
  id: string;
  index: number;
  /**
   * 摘掉 @提及之后的正文，切成最小单位（字 / 粗体 / 公式）。
   *
   * 公式是**一个整体**，不能从中间切开 —— 切开了就是坏公式。
   */
  body: InlineAtom[];
  /**
   * 排在正文末尾的那一串东西（负责人、「+N」、两枚徽标）。
   *
   * **量正文折几行、裁到几行，用的就是这一份** —— 量的时候少算一个，
   * 那个东西就会掉到 clamp 收掉的那些行上（等于没显示）。
   * 渲染也从这一份来，两边永远一致。
   */
  inline: KrInline[];
  /** 完整显示时占几行（量出来的） */
  natural: number;
}

function OKRCardImpl({ id, data }: NodeProps) {
  const { node, isCollapsed, depth, isSelected, isHighlighted, hitKRs, usCounts, issueCounts, krBudget, isOverview } =
    data as OKRCardData;
  const select = useTreeStore((s) => s.select);
  const search = useTreeStore((s) => s.search);
  const toggleDetail = useTreeStore((s) => s.toggleDetail);
  const enterRoot = useTreeStore((s) => s.enterRoot);
  // 维度登记表（`# dimensions` 段）：KR 行末的 `[dim:code:code]` 要靠它翻译成圆点。
  // 产品只是其中一个维度，这里不写死任何 key。
  const dimensions = useTreeStore((s) => s.tree?.dimensions ?? NO_DIMENSIONS);
  const dimensionIndex = useMemo(() => buildDimensionIndex(dimensions), [dimensions]);
  const term = search.term;

  // 折叠只收**子目标**，不收这张卡自己的 KR：折叠的理由是"下面那一片先别看"，
  // 不是"这张卡的内容先别看"。KR 是这张卡的结论，折叠掉它等于把卡收成一张
  // 空壳标题，标题以外什么都不剩。
  //
  // KR 一条都不藏：卡面显示**全部** KR，行数不够就裁文字。
  // 「哪条 KR 占几行」由行数预算决定（见 shared/krBudget.ts）：
  // 预算 m = 全树 KR 最多的那张卡的条数；这张卡条数少，多出来的行数分给正文长的。
  const rows: KrRow[] = node.krs.map((kr) => {
    // 负责人从正文里摘出来（摘干净，免得埋在句子中间找不着），末尾再挂回去
    const { text, owners } = parseMentions(kr);
    const shown = owners.slice(0, OWNER_CHIP_LIMIT);
    const usCount = usCounts.get(kr.id);
    // 徽标跟在正文末尾（跟负责人 一个位置），所以要先算出来 ——
    // 量正文要按它占的位置来算
    const usBadge = usCount ? `${usCount.unfinished}/${usCount.total}` : undefined;
    const issueCount = issueCounts.get(kr.id);
    // issue 也是「还剩多少/一共多少」：开着几个 / 一共几个。
    // 状态不知道（没取到 Gitea 数据）时只给总数 —— 那个数是从 KR 正文
    // 数出来的，一定对；开着几个不知道就别猜。
    const issueBadge = issueCount
      ? issueCount.known
        ? `${issueCount.open}/${issueCount.total}`
        : String(issueCount.total)
      : undefined;

    // 正文末尾那一串东西，**顺序就是画出来的顺序**。
    // 「+N」那枚也在里面 —— 它占着位置，量的时候漏了它，正文就会裁得太长，
    // 「+N」自己被挤到 clamp 外面（看不见了）。
    const inline: KrInline[] = [];
    for (const name of shown) {
      // 不挂 title：悬停弹出来的是「负责人：@张三」—— 跟眼前这行字说的是同一件事，
      // 多一个要关掉的浮层而已。名字自己就是提示。
      inline.push({ text: `@${name}`, cls: 'kr-owner', highlight: true });
    }
    if (owners.length > OWNER_CHIP_LIMIT) {
      inline.push({
        text: `+${owners.length - OWNER_CHIP_LIMIT}`,
        cls: 'kr-owner-more',
        title: owners.map((o) => `@${o}`).join(' '),
      });
    }
    if (usBadge) {
      inline.push({
        text: usBadge,
        // 全做完时颜色沉一点（深蓝=已落地，浅蓝=还在动）—— class 带着走，
        // 量尺里用同一个 class，宽度才准
        cls: usCount!.unfinished === 0 ? 'kr-us-count is-done' : 'kr-us-count',
        title: `关联了 ${usCount!.total} 条用户故事，其中 ${usCount!.unfinished} 条还没完成`,
      });
    }
    if (issueBadge) {
      inline.push({
        text: issueBadge,
        cls:
          issueCount!.known && issueCount!.open === 0
            ? 'kr-issue-count is-done'
            : 'kr-issue-count',
        title: !issueCount!.known
          ? `关联了 ${issueCount!.total} 个 Gitea issue（没取到 Gitea 数据，不知道状态）`
          : issueCount!.open > 0
            ? `关联了 ${issueCount!.total} 个 Gitea issue，其中 ${issueCount!.open} 个还开着`
            : `关联了 ${issueCount!.total} 个 Gitea issue，都关了`,
      });
    }
    // 搜索命中了这条 KR 上的关联编号时，把那个编号端上来。
    //
    // 平时卡面只画**计数**（`3/7`、`1/2`），编号本身不画 —— 画满一排编号
    // 的话，卡面就成了一张索引表。但搜到了却看不见是哪个字命中的，等于没搜
    // （见 utils/highlight.ts 那条"只搜看得见的字段"的规矩）：
    // 所以命中时才把它摆出来，蓝的=用户故事、绿的=Gitea 工单，
    // 跟两枚计数徽标一个色相，一眼知道手上那枚是什么。
    //
    // 摆在计数徽标后面、产品圆点前面：徽标说的是「进度」，编号说的是「是哪一条」，
    // 产品圆点说的是「归属」，归属在最后一层。
    for (const ref of matchLinkRefs(term, kr.linkRaw)) {
      inline.push({
        text: linkRefText(ref),
        cls: ref.kind === 'story' ? 'kr-ref-hit is-us' : 'kr-ref-hit is-issue',
        title:
          ref.kind === 'story'
            ? `关联的用户故事：${ref.key}`
            : `关联的 Gitea issue：#${ref.key}`,
      });
    }
    // 维度圆点：这条 KR 关联了哪些维度条目（`[productions:P][teams:platform]` → 两颗点）。
    // 排在徽标后面 —— 徽标是「进度」，维度是「归属」，归属在后面一层。
    // 颜色 = 条目颜色，大小 = 层级（大点 = 顶层条目，小点 = 版本/子项）。
    for (const ref of krDimensionRefs(kr, dimensionIndex)) {
      inline.push({
        text: '',
        cls: ref.depth > 1 ? 'kr-dim is-sub' : 'kr-dim',
        background: ref.color,
        title: ref.registered
          ? `${ref.dimensionName}：${ref.code}`
          : `${ref.dimensionName}：${ref.code}（未登记）`,
      });
    }

    const body = parseInline(text);
    return {
      id: kr.id,
      index: kr.index,
      body,
      inline,
      // 这条 KR 完整显示时占几行（量出来的，正文 + 末尾那一串）
      natural: krNaturalLines(body, inline),
    };
  });
  // 把行数预算分给各条 KR
  const allowances = allocateKrLines(
    rows.map((r) => r.natural),
    krBudget
  );

  const level = node.level;
  // 有子目标 —— 折叠起来时右下角要有一道影子（见 OKRCard.css）
  const hasChildren = node.childIds.length > 0;

  return (
    <div
      className={[
        'okr-card',
        `depth-${Math.min(depth, 2)}`,
        isSelected && 'is-selected',
        isHighlighted && 'is-highlighted',
        isCollapsed && 'is-collapsed',
        hasChildren && 'has-children',
        isOverview && 'is-overview',
      ]
        .filter(Boolean)
        .join(' ')}
      title={isOverview ? '点开进入这个目标' : '双击查看详情（再点一次关闭）'}
      onClick={(e) => {
        e.stopPropagation();
        // 「全部」tab 里这张卡是个入口，不是内容：点它切到自己的 tab。
        // 切过去的同时**选中它** —— 地址栏里带的是「你正在看的那张卡」，
        // 不选中就没东西可写，分享出去的链接指不到这张卡。
        if (isOverview) {
          enterRoot(id);
          return;
        }
        // 只选中，不开面板
        select(id);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        // 「全部」tab 里单击已经切 tab 了，双击不再抢
        if (isOverview) return;
        // 开/关都是它；只开详情，不动选中态：双击时人正看着这张卡，
        // 顺手改选中会触发 setCenter 把镜头拉走（还会顺手放大到 1x）
        toggleDetail(id);
      }}
    >
      {/* L2 / L3：从上方接边 */}
      {level >= 2 && <Handle type="target" position={Position.Top} className="okr-handle" id="t-top" />}

      <header className="okr-card-head">
        {/* 卡面不摆编号：层级靠树的连线，编号只会占掉标题的宽度。
            节点身份用 React Flow 自带的 data-id（结构路径 o_0_1_2），
            给测试和定位用，人看不见。 */}
        {node.status && (
          <span className={`okr-badge okr-badge-${node.status}`}>
            {STATUS_LABEL[node.status] ?? node.status}
          </span>
        )}
      </header>

      <h3 className="okr-title">
        <Highlighted text={truncate(node.title, 70)} term={term} />
      </h3>

      <ul className="okr-krs">
        {rows.map((row, i) => {
          // 这条 KR 分到几行 —— 整张卡的 KR 区一共 krBudget 行（0 = 不限）
          const allowance = allowances[i];
          // 负责人和徽标跟在正文末尾，就得给最后一行腾出位置：正文按这个行数裁。
          // 不裁的话正文占满 allowance 行，它们掉到第 allowance+1 行被 clamp
          // 一起收掉（实测 7 条带负责人的 KR 里有 5 条整个消失）。见 utils/krFit.ts。
          const body = fitKrText(truncateAtoms(row.body, KR_TEXT_LIMIT), row.inline, allowance);
          return (
            <li key={row.id} className={hitKRs.has(i) ? 'kr-hit' : undefined}>
              <span className="kr-no">KR{row.index}</span>
              <span className="kr-text" style={clampStyle(allowance)}>
                {/* 正文：粗体和公式都排好版了（components/InlineRich.tsx）。
                    量尺量的是同一份块（utils/inline.ts）——
                    量出来的行数就是画出来的行数。 */}
                <InlineRich atoms={body} term={term} />
                {/* 正文末尾那一串：负责人、「+N」、用户故事徽标、issue 徽标、产品圆点。
                    跟量正文时用的是同一份（row.inline）—— 量的时候算进去的，
                    这里就画得出来；少画一个，那枚就会掉到 clamp 外面。 */}
                {row.inline.map((it, k) => (
                  <span
                    key={k}
                    className={it.cls}
                    title={it.title}
                    style={it.background ? { background: it.background } : undefined}
                  >
                    {it.highlight ? <Highlighted text={it.text} term={term} /> : it.text}
                  </span>
                ))}
              </span>
            </li>
          );
        })}
      </ul>

      {/* 卡面没有页脚：KR 总数不摆（KR 全部都画出来了），折叠按钮也不摆
          （折叠走 a 快捷键）。折叠状态也不画文字 —— 没有按钮承载它，
          说一句「已折叠 N 个下级目标」只会占掉一行高度。 */}

      {/* 出边：L1 向下发边 → L2；L2 也向下发边 → L3（让 step 路径最少折弯） */}
      {level <= 2 && <Handle type="source" position={Position.Bottom} className="okr-handle" id="s-bottom" />}
    </div>
  );
}

export const OKRCard = memo(OKRCardImpl);
