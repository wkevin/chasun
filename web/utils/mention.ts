/**
 * KR 里的 @提及 = 负责人。
 *
 * 数据里 @某人 有两个位置，两种都要认，否则一半的负责人会看不见：
 *   - 行末 `…… —— @张三 @王五`：解析器已经把它抽进 `kr.owner`
 *   - 正文尾部直接跟一句 `…… 可商业化能力 @钱七`：还留在 `kr.text` 里
 *
 * 卡面上把 @提及 从正文里摘出来单列出来：负责人是"谁负责"这个信号，
 * 埋在句子中间、又常常落在 truncate 截断之外，等于没有。
 */

import type { KR } from '../../shared/types.ts';

/**
 * `@` 前面必须是行首或空白/标点 —— 否则 `someone@corp.com` 会被当成一个人名。
 * 人名取 @ 后紧跟的字母（含中文）/数字/下划线/连字符/间隔号，最多 20 个字符。
 */
const MENTION_RE = /(^|[\s:：;；,，。、()（）【】\[\]——-])@([\p{L}\p{N}_·-]{1,20})/gu;

/** 摘掉 @提及 后留在句子末尾的悬空标点（`…供电； @孙八` → `…供电；`） */
const TRAILING_PUNCT_RE = /[\s，,。；;、：:]+$/;

export interface Mentions {
  /** 摘掉 @提及 之后的正文 */
  text: string;
  /** 负责人（不含 `@`，去重且保持出现顺序） */
  owners: string[];
}

/**
 * 把 text 里的 @提及 摘进 into，返回剩余正文。
 *
 * 匹配里 `@` 前面那个分隔字符保留（多半是个空格），交给调用方收拾空白 ——
 * 直接吃掉的话 `能力 @钱七` 会变成 `能力` + 粘成一坨的相邻文字。
 */
function pull(text: string, into: string[]): string {
  return text.replace(MENTION_RE, (_all, pre: string, name: string) => {
    if (!into.includes(name)) into.push(name);
    return pre;
  });
}

/**
 * 从一条 KR 里抽出负责人，并把正文里的 @提及 摘干净。
 *
 * owner 里的 @ 通常成串（`@张三 @王五`），按出现顺序去重；
 * 正文里再出现同一个名字不会重复出一份。
 */
export function parseMentions(kr: KR): Mentions {
  const owners: string[] = [];
  if (kr.owner) pull(kr.owner, owners);
  const text = pull(kr.text, owners)
    .replace(/\s{2,}/g, ' ')
    .replace(TRAILING_PUNCT_RE, '')
    // pull 保留的是 @ 前面那个分隔字符，@ 出现在句首时它就变成了一段前导空白
    .trim();
  return { text, owners };
}