/**
 * Tab 条：一个「全部」+ 每个顶层 O 一张。
 *
 * 「全部」tab 只摆顶层卡，子级一张都不画 —— 它是个目录页，作用是让人一眼看完
 * 四个 O 并排做横向比较，而不是让人在 0.16 倍缩放里辨认文字。点任意一张进去。
 *
 * **tab 只影响画哪棵子树，不影响搜索范围。** 搜索仍然是全树的，所以每个 tab
 * 都标着**这个 tab 里几张卡是亮的**；没有这个数字的话，"搜不到"和"在别的 tab 里"
 * 分不清，搜索就废了。
 *
 * 「全部」那个数是那 4 张顶层卡里的命中数，不是全树的总数 —— 它画的就是那 4 张卡，
 * 数目得跟眼睛看到的对得上。全树的总数在搜索框旁边写着（"N 个目标"）。
 */

import { useMemo } from 'react';
import type { Tree } from '../../shared/types.ts';
import { useTreeStore } from '../store/treeStore.ts';

interface TabHit {
  rootId: string;
  title: string;
  krCount: number;
  /** 这个分支里命中的卡数（顶层卡自己 + 所有下级） */
  hits: number;
  /** 顶层卡自己命中没有 —— 「全部」tab 画的就是这几张卡 */
  selfHit: number;
}

/**
 * tab 上的短标签 = 标题前 10 个字。
 *
 * 编号去掉之后 tab 就没有短名可用了，而顶层标题普遍 20+ 字，直接放会把 tab 条
 * 撑到换行。10 个字足够分辨（"让星巧 P/L" / "在灵巧手全栈" / "让灵巧手成为"），
 * 完整标题在 tooltip 里给全（右上角原来还有一行补全，现在去掉了 —— 标题在
 * 画布那张卡上、也在详情面板里，都看得见，不必在 tab 条上再摆一遍）。
 */
function shortTitle(title: string): string {
  return title.length <= 10 ? title : `${title.slice(0, 10)}…`;
}

export function TabStrip() {
  const tree = useTreeStore((s) => s.tree);
  const activeRoot = useTreeStore((s) => s.activeRoot);
  const setActiveRoot = useTreeStore((s) => s.setActiveRoot);
  const search = useTreeStore((s) => s.search);

  const tabs = useMemo<TabHit[]>(() => {
    if (!tree) return [];
    const matched = new Set(search.matchedNodeIds);
    return tree.rootIds.map((rootId) => {
      const node = tree.nodes[rootId];
      let krCount = node.krs.length;
      // 顶层卡自己命中没有（标题命中，或者它自己的 KR 命中）
      const selfHit = matched.has(rootId) ? 1 : 0;
      let hits = selfHit;
      const stack = [...node.childIds];
      while (stack.length) {
        const id = stack.pop()!;
        const n = tree.nodes[id];
        if (!n) continue;
        krCount += n.krs.length;
        if (matched.has(id)) hits++;
        stack.push(...n.childIds);
      }
      return {
        rootId,
        title: node.title,
        krCount,
        hits,
        selfHit,
      };
    });
  }, [tree, search.matchedNodeIds]);

  // 树还没到 / 没有顶层 O 时也把这条画出来（空的）——
  // 第二行的高度得一直在，banner 才不会在加载前后跳。
  /**
   * 「全部」tab 的数字：这几张顶层卡里有几张命中。
   *
   * 不是整棵树的命中总数 —— 那个数搜索框旁边已经写着（"N 个目标"），
   * 挂在这儿是重复；更要紧的是这个 tab 只画 4 张顶层卡，
   * 标个几十的总数在那儿，跟眼前亮着的几张卡对不上。
   *
   * **每个 tab 的数字都是"这个 tab 里几张卡是亮的"** —— 全部 tab 是那 4 张
   * 顶层卡，各 O 的 tab 是那棵子树里的卡。数目对得上眼睛，才有用。
   */
  const overviewHits = tabs.reduce((a, t) => a + t.selfHit, 0);

  return (
    <nav className="tab-strip toolbar-sub" aria-label="按顶层 OKR 切换">
      <button
        className={`tab${activeRoot === null ? ' is-active' : ''}`}
        onClick={() => setActiveRoot(null)}
        title={`四个顶层 OKR 并排，只显示顶层卡${overviewHits > 0 ? `（${overviewHits} 张命中）` : ''}`}
      >
        <span className="tab-label">全部</span>
        {overviewHits > 0 && <span className="tab-hits">{overviewHits}</span>}
      </button>

      {tabs.map((t) => (
        <button
          key={t.rootId}
          className={`tab${activeRoot === t.rootId ? ' is-active' : ''}`}
          onClick={() => setActiveRoot(t.rootId)}
          title={`${t.title}（${t.krCount} 条 KR）`}
        >
          <span className="tab-title">{shortTitle(t.title)}</span>
          {t.hits > 0 && <span className="tab-hits">{t.hits}</span>}
        </button>
      ))}
    </nav>
  );
}