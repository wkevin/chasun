/**
 * 搜索栏：改一个字就记下，200ms 后扫整棵树，驱动卡片高亮 + KR 命中标记。
 *
 * **焦点进出是这个栏的全部关键**：
 *   - `/`（或 ⌘F）进来 —— 进来之后所有键都归输入框：正在打字的时候，
 *     方向键 / a / 空格这些就不该劫走（跟浏览器一致）。
 *   - `Esc` 出去 —— **把键盘交还画布，搜索词和高亮都留着**。
 *     出去之后方向键走树、Enter 开详情、空格对镜头，全部照常；
 *     高亮还在，所以还看得见"搜到的是哪几张"。
 *     Esc 之前是"清空搜索 + 交还焦点"：想跳出去看一眼命中，
 *     反而把刚找到的东西一起扔了 —— 两件事不该绑在一起。
 *
 * 搜索词住在 store 里（不在组件里另留一份）：两份词迟早走岔，
 * 一份是框里显示的、一份是正在扫的，"搜出来的"和"看到的"就对不上。
 */

import { useEffect, useRef } from 'react';
import { useTreeStore } from '../store/treeStore.ts';

export function SearchBar() {
  const setSearchTerm = useTreeStore((s) => s.setSearchTerm);
  const searchTerm = useTreeStore((s) => s.searchTerm);
  const search = useTreeStore((s) => s.search);
  const focusNextMatch = useTreeStore((s) => s.focusNextMatch);
  const clearSearch = useTreeStore((s) => s.clearSearch);
  const inputRef = useRef<HTMLInputElement>(null);

  // Cmd/Ctrl+F 聚焦搜索框，并选中全文 —— 这个手势是"重新搜一遍"，
  // 所以全文选中（打完第一个字就替换掉旧的词）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const count = search.matchedNodeIds.length;

  return (
    <div className="search-bar">
      <input
        ref={inputRef}
        className="input input-search"
        placeholder="搜索标题 / KR / 编号（⌘F）"
        title="Esc 交还键盘给画布（搜索词和高亮都留着）"
        value={searchTerm}
        onChange={(e) => setSearchTerm(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            // 跳下一个命中。刚打完字时去抖还没到，focusNextMatch 会先把
            // 欠着的扫描补上 —— 跳过去的是刚打的那个词，不是上一个。
            focusNextMatch(e.shiftKey ? -1 : 1);
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            // 交还焦点，**不清搜索**：高亮和命中数留着，
            // 出去之后画布快捷键全部恢复（方向键 / Enter / 空格）。
            // 想连搜索一起清掉：在框里按 Esc 出去，再在画布上按一次 Esc。
            e.currentTarget.blur();
          }
        }}
      />
      {searchTerm && (
        <>
          <span className="search-count">{count} 个目标</span>
          <button
            className="btn-ghost"
            onClick={(e) => {
              focusNextMatch(-1);
              // 点完就把焦点还给画布：不然焦点留在按钮上，
              // 之后按 Enter 会把按钮再点一遍（按钮的默认动作 + 画布快捷键
              // 同时发生），按方向键也在按钮上白按。
              e.currentTarget.blur();
            }}
            title="上一个 (Shift+Enter)"
          >
            ↑
          </button>
          <button
            className="btn-ghost"
            onClick={(e) => {
              focusNextMatch(1);
              e.currentTarget.blur();
            }}
            title="下一个 (Enter)"
          >
            ↓
          </button>
          <button
            className="btn-ghost"
            onClick={(e) => {
              clearSearch();
              e.currentTarget.blur();
            }}
            title="清空搜索"
          >
            ✕
          </button>
        </>
      )}
    </div>
  );
}
