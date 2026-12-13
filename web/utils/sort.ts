/**
 * 详情面板里「用户故事」和「Gitea issue」两张列表的排序。
 *
 * **按编号从小到大** —— 就这一种。编号是这两张列表里唯一稳得住的键：
 * 标题会改、状态会变、负责人会换，只有编号从头到尾不会。
 *
 * **只影响显示，不动 OKR.md**：行末那段关联标记（`kr.linkRaw`）是原样存、
 * 原样写回的（见 shared/links.ts），字节级 round-trip 的保证就在那。
 * 排序是"看"的时候的事，不该顺手把源文件改了。
 */

import type { UserStory } from '../../shared/types.ts';
import type { IssueRef } from './issueLinks.ts';

/** 中文按拼音比；英文和数字按原样 */
const cmpText = (a: string, b: string) => a.localeCompare(b, 'zh-CN');

interface UsIdParts {
  /** 尾号前的那截：`ABC-1128` → `ABC` */
  prefix: string;
  /** 尾号：`ABC-1128` → 1128；不是数字就是 null */
  num: number | null;
}

function splitUsId(id: string): UsIdParts {
  const i = id.lastIndexOf('-');
  if (i < 0) return { prefix: id, num: null };
  const tail = id.slice(i + 1);
  return { prefix: id.slice(0, i), num: /^\d+$/.test(tail) ? Number(tail) : null };
}

/**
 * 用户故事编号的大小：`ABC-1128` 比 `ABC-33` 大。
 *
 * 纯字符串比会把 33 排到 1128 后面（`'33' > '1128'`），所以拆成
 * 「前缀 + 尾号」比：前缀比字母，尾号比数字。
 */
export function compareUsId(a: string, b: string): number {
  const pa = splitUsId(a);
  const pb = splitUsId(b);
  const p = cmpText(pa.prefix, pb.prefix);
  if (p !== 0) return p;
  if (pa.num === null && pb.num === null) return cmpText(a, b);
  if (pa.num === null) return 1; // 没数字的排后面
  if (pb.num === null) return -1;
  return pa.num - pb.num;
}

/**
 * 用户故事列表：按编号升序。
 *
 * 返回新数组（不原地改传入的那个）—— 列表是从 `stories` 查表来的新数组，
 * 但排序函数不该让调用方猜它有没有被改过。
 */
export function sortUserStories(list: UserStory[]): UserStory[] {
  return [...list].sort((a, b) => compareUsId(a.id, b.id));
}

/**
 * issue 列表：按编号升序。
 *
 * 编号是纯数字（`#1` / `#22`），比大小直接比数，不用拆。
 */
export function sortIssueRefs(list: IssueRef[]): IssueRef[] {
  return [...list].sort((a, b) => a.number - b.number);
}
