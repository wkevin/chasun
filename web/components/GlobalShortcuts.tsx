/**
 * 两屏都管用的那几条快捷键。
 *
 * 为什么单独一个组件（不塞进画布或任务表里）：切屏要在两屏之间切，
 * 挂在其中一屏里就有一屏按不到；`h` / `?` 打开的快捷键表也是两屏共用的
 * （表本身在 Shortcuts.tsx，挂在 App 上）。
 *
 * ## 切屏为什么是「g o / g t」两键
 *
 * 浏览器有一批**抢不到也拦不住**的键：Chrome 把 `Ctrl+T` 拿去开新标签页、
 * `Ctrl+N` 开新窗口、`Ctrl+W` 关标签页、`Ctrl+B` 开书签栏、`Ctrl+R` 刷新 ——
 * 页面根本收不到（或拦不住）这些按键，写进代码也不会有反应。
 *
 * 所以这些动作一律走 GitHub 那套 `g` 前缀（`g` 然后 `o` = go to OKR，
 * `g` 然后 `t` = go to Task，`g` 然后 `r` = 提需求，`g` 然后 `b` = 提 Bug）：
 * 两键，没有任何浏览器占着。
 * `Ctrl+O` / `Ctrl+T` 也留着 —— 浏览器放行的时候（自动化、部分环境）它们照样管用。
 * 画布上另有一个单击的 `b`（back，在 `Shortcuts` 里）：从任务表 `o` / `r`
 * 跳过来之后一键回去，不用再按两键。
 *
 * **不再抢 Ctrl+R / Ctrl+B**：一个被浏览器拿去刷新、一个直接弹书签栏，
 * 页面拦不住也挡不住那一下副作用 —— 两个都还给浏览器。
 */
import { useEffect, useRef } from 'react';
import { useUiStore } from '../store/uiStore.ts';
import { useTreeStore } from '../store/treeStore.ts';
import { newIssueUrl } from '../utils/newIssue.ts';

/** 在这些地方打字时不劫持按键 */
const EDITABLE = 'input, textarea, select, [contenteditable]';

/** `g` 之后多久内按第二个键还算「两键」 */
const CHORD_TIMEOUT = 1500;

export function GlobalShortcuts() {
  /** 记着「刚按了 g」：第二键来了才知道是 g o 还是 g t */
  const chordRef = useRef<number | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 输入法组字中
      if (e.isComposing) return;

      const ui = useUiStore.getState();
      // OKR 被关掉时（没有 OKR.md / OKR_ENABLE=0）没有画布可去：
      // g o / Ctrl+O 直接不响应，别把界面切到一个空屏上。
      const goOkr = () => {
        if (useTreeStore.getState().okrEnabled) ui.setView('canvas');
      };
      // 「数据信息」浮层开着时它独占键盘
      if (ui.aboutOpen) return;

      const key = e.key.toLowerCase();

      // 打字的地方：h / ? / g 得能正常输进去
      const el = e.target;
      if (el instanceof HTMLElement && el.closest(EDITABLE)) return;

      // 表开着时键盘归表：h / ? / Esc 关它，别的键不漏给底下那一屏
      if (ui.helpOpen) {
        if (key === 'h' || e.key === '?' || e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          ui.setHelpOpen(false);
        }
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        // Shift / Alt 的组合留给浏览器（硬刷新、重开标签页…）
        if (e.shiftKey || e.altKey) return;
        switch (key) {
          case 'o':
            e.preventDefault();
            e.stopPropagation();
            goOkr();
            return;
          case 't':
            // Chrome 抢了这个键（新标签页），页面收不到 —— 留着只是以防万一
            e.preventDefault();
            e.stopPropagation();
            ui.setView('tasks');
            return;
        }
        return;
      }

      // h / ?：开 / 关快捷键表
      if (key === 'h' || e.key === '?') {
        e.preventDefault();
        e.stopPropagation();
        ui.setHelpOpen(!ui.helpOpen);
        return;
      }

      // 两键（g o / g t / g r / g b）：第一键是 g，第二键才是 o / t / r / b
      if (chordRef.current !== null) {
        const pending = chordRef.current;
        chordRef.current = null;
        if (Date.now() - pending < CHORD_TIMEOUT) {
          if (key === 'o') {
            e.preventDefault();
            e.stopPropagation();
            goOkr();
            return;
          }
          if (key === 't') {
            e.preventDefault();
            e.stopPropagation();
            ui.setView('tasks');
            return;
          }
          if (key === 'r') {
            // 提需求：在 Gitea 上开一张填好模板的新 issue（没配 Gitea 就什么都不做）
            e.preventDefault();
            e.stopPropagation();
            const url = newIssueUrl('req');
            if (url) window.open(url, '_blank', 'noopener,noreferrer');
            return;
          }
          if (key === 'b') {
            // 提 Bug：同上，模板不一样
            e.preventDefault();
            e.stopPropagation();
            const url = newIssueUrl('bug');
            if (url) window.open(url, '_blank', 'noopener,noreferrer');
            return;
          }
          // 不是那几键：这键跟两键无关，放行（让人照常用 j / d / Enter…）
          return;
        }
      }
      if (key === 'g') {
        chordRef.current = Date.now();
        e.preventDefault();
        e.stopPropagation();
      }
    };

    /**
     * **捕获阶段**监听：两键的第二键（o / t）得先于那一屏自己的键被处理 ——
     * 任务表里 `o` 是「跳到关联的 OKR」，不先拦下来就会两个动作一起做。
     */
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return null;
}
