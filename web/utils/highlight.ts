/**
 * 搜索匹配与高亮。
 *
 * 面向中文的朴素子串匹配（大小写不敏感），不引 fuse.js：
 * 27KB 文档一次全量扫描 < 5ms，字符级匹配对中文已经够用。
 */

import type { Tree, KR, KRChild } from '../../shared/types.ts';
import { matchLinkRefs } from '../../shared/links.ts';
import { hitRanges, inlinePlain } from './inline.ts';

/** 一个节点内的命中位置 */
export interface NodeMatch {
  nodeId: string;
  /** 命中的 KR 下标（命中在标题/描述时为 -1） */
  krIndex: number;
  /** 命中子串（用于在卡片里渲染 <mark>） */
  term: string;
}

export interface SearchResult {
  term: string;
  /** 命中的节点（父节点在前） */
  matchedNodeIds: string[];
  matches: NodeMatch[];
}

/** 把搜索词切成"按顺序必须出现的片段"，用于中文逐字匹配 */
function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

function findIn(haystack: string, needle: string): boolean {
  return normalize(haystack).includes(needle);
}

/**
 * 一条 KR 的所有子项文本（含更深一层）。
 *
 * 嵌套的子项在卡面上不直接显示，但详情面板里看得见 —— 搜得到才找得到。
 */
function childTexts(children: KRChild[]): string[] {
  return children.flatMap((c) => [c.text, ...childTexts(c.children ?? [])]);
}

/**
 * **只搜卡面上看得见的字段**：标题、KR 正文/子项、KR 负责人。
 * 负责人现在单独摆在卡面上，搜人名就该能找到这张卡。
 * 描述段、displayId 不参与 —— 它们不在卡片上，搜到了只会把卡片描个黄边，
 * 却找不到是哪个字命中的。
 *
 * 正文按**画出来的那串字**算（utils/inline.ts）：粗体标记去了，
 * 公式算它渲染后的样子（`≥80%`）。跟卡面上画出来的一致 ——
 * 搜"80%"能搜到，搜"80\%"（LaTeX 源码）搜不到：源码在卡面上看不见。
 */
function krHaystack(kr: KR): string {
  return [kr.text, kr.owner ?? '', ...childTexts(kr.children)]
    .map(inlinePlain)
    .join(' ');
}

/**
 * 去掉 Markdown 的强调标记，只留字。
 *
 * 新格式里 KR 正文以 `**小标题**：正文` 开头，卡面上不该露出星号；
 * 编辑面板仍用原文（`kr.text`），所以这里只影响**展示与搜索**，不影响写回。
 */
export function stripEmphasis(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
}

/**
 * 扫描整棵树。
 * 命中父节点时其子孙不再重复计入 matches，但仍会出现在 matchedNodeIds 里
 * （用于"只高亮命中卡片"的模式）。
 *
 * **只搜卡面上看得见的字段**：标题、编号、KR 正文/子项。
 * 描述段和 KR 负责人都不参与——它们已经不在卡片上展示了，搜到了只会把卡片
 * 描个黄边，却找不到是哪个字命中的。
 */
export function searchTree(tree: Tree, rawTerm: string): SearchResult {
  const term = normalize(rawTerm.trim());
  if (!term) return { term: '', matchedNodeIds: [], matches: [] };

  const matchedNodeIds: string[] = [];
  const matches: NodeMatch[] = [];

  const visit = (nodeId: string) => {
    const node = tree.nodes[nodeId];
    if (!node) return;

    // 只搜卡面上看得见的字段。displayId 同理不参与：编号已经不画在卡上了，
    // 搜"o1-1"只会把一堆卡描成黄边，却找不到是哪个字命中的。
    const titleHit = findIn(node.title, term);

    let krHit = false;
    node.krs.forEach((kr, i) => {
      if (findIn(krHaystack(kr), term)) {
        krHit = true;
        matches.push({ nodeId, krIndex: i, term: rawTerm.trim() });
      }
      // 关联编号（用户故事 / Gitea 工单）也搜。
      //
      // 它们平时**不画在卡面上**（卡面只画计数），但命中时会把那个编号
      // 原样端出来（见 flow/nodes/OKRCard.tsx 的 `kr-ref-hit`）——
      // 所以"搜得到"也是"看得见"，跟上面那条规矩不打架：
      // 搜 `ABC-1292` 会亮起挂着这条故事的 KR，并把 `ABC-1292` 摆在那一行。
      if (matchLinkRefs(term, kr.linkRaw).length > 0) {
        krHit = true;
        matches.push({ nodeId, krIndex: i, term: rawTerm.trim() });
      }
    });

    if (titleHit || krHit) {
      matchedNodeIds.push(nodeId);
      if (titleHit) matches.push({ nodeId, krIndex: -1, term: rawTerm.trim() });
    }
    node.childIds.forEach(visit);
  };

  tree.rootIds.forEach(visit);
  return { term, matchedNodeIds, matches };
}

/**
 * 把一段文本按命中子串切成 [普通, 命中, 普通…]，供 React 渲染 <mark>。
 *
 * 命中位置用原始大小写无关的 indexOf 定位，中文无大小写问题。
 *
 * 判定规则跟 KR 正文里那一份是**同一个**（inline.ts 的 hitRanges）——
 * 两处各写一份的话，迟早会走偏：一边认得、一边不认，
 * "搜到了"和"看得见高亮"就对不上了。
 */
export function splitHighlight(text: string, term: string): Array<{ text: string; hit: boolean }> {
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of hitRanges(text, term)) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts.length ? parts : [{ text, hit: false }];
}

/** 卡片摘要用：折叠长文本到 N 个字符 */
export function truncate(s: string, max = 60): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}