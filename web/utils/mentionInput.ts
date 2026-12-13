/**
 * 评论输入框里的 @ 提及：光标前那一段是不是「正在 @ 一个名字」。
 *
 * 判定口径跟 Gitea 的提及差不多：`@` 必须落在行首 / 空白 / 常见标点之后，
 * 否则 `a@b.com` 这种邮箱会被当成一个人在打字。名字部分只取到空白或标点为止。
 */

/**
 * 末尾的 `@…`。`(^|…)` 吃掉 @ 前面那个分隔字符，`([^…]*)` 是已经敲了一半的名字。
 * 名字最长 32 个字符：Gitea 的账号名比这短得多，再长就不是在 @ 人了。
 */
const MENTION_TAIL = /(^|[\s，,。；;、：:（(])@([^\s@，,。；;、：:（）()]{0,32})$/u;

export interface MentionQuery {
  /** `@` 在整段文本里的下标（替换时从这儿开始切） */
  start: number;
  /** `@` 后面已经输入的部分（可能为空 —— 刚敲完 @） */
  query: string;
}

/**
 * 光标停在 `caret` 时，前面是不是一个未完成的 @提及。
 * 是就返回 `@` 的位置和已输入的名字；不是返回 null。
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const m = MENTION_TAIL.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2] };
}

/**
 * 评论正文里的 @提及（全局）。Gitea 的账号名是 ASCII：字母 / 数字 / `_ . -`。
 * 只认前面是行首 / 空白 / 标点的，`someone@corp.com` 那种邮箱不算。
 */
const MENTION_ALL = /(^|[\s，,。；;、：:（(])@[A-Za-z0-9_.-]{1,32}/g;

/**
 * 评论「正文」有多少个字 —— **@账号 不算**。
 *
 * 提醒某个人不是内容：`@zhangsan 好` 不能靠那个 @ 凑够字数。空白也不数。
 */
export function commentTextLength(text: string): number {
  return text.replace(MENTION_ALL, '$1').replace(/\s+/g, '').length;
}
