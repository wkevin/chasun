/**
 * 备注的只读渲染。
 *
 * OKR.md 里每个 O 下面的 `>` 引用块是备注。这里把它按**内容**画出来：
 * `>` 标记不出现（那是 markdown 的语法，不是内容），小标题是小标题，
 * `- ` 是列表，嵌套按缩进挂出层级，裸链接变成能点的链接。
 *
 * 只画不改：改是编辑面板的事（那边拿着的是原文，写回去还得逐字节还原）。
 */

import { parseNote, type NoteItem } from '../utils/note.ts';

/**
 * 行内的三种东西：加粗、裸链接、其余。
 *
 * 链接的尾巴要躲开中文标点 —— `……/view，` 里的 `，` 是句子的，不是网址的。
 */
const INLINE_RE =
  /(\*\*[^*\n]+\*\*|__[^_\n]+__|https?:\/\/[^\s<>"'，。、；：）】》]+)/g;

/** 一行字里的强调与链接 */
function Inline({ text }: { text: string }) {
  // split 带捕获组 → 偶数下标是普通文字，奇数下标是匹配到的片段
  const parts = text.split(INLINE_RE);
  return (
    <>
      {parts.map((p, i) => {
        if (!p) return null;
        if (i % 2 === 0) return <span key={i}>{p}</span>;
        if (p.startsWith('**') || p.startsWith('__')) {
          return <strong key={i}>{p.slice(2, -2)}</strong>;
        }
        return (
          <a key={i} className="note-link" href={p} target="_blank" rel="noreferrer">
            {p}
          </a>
        );
      })}
    </>
  );
}

/** 列表项：缩进深的挂在前一项底下 */
function NoteList({ items }: { items: NoteItem[] }) {
  return (
    <ul className="note-list">
      {items.map((it, i) => (
        <li key={i}>
          <Inline text={it.text} />
          {it.children.length > 0 && <NoteList items={it.children} />}
        </li>
      ))}
    </ul>
  );
}

export function NoteView({ raw }: { raw: string }) {
  const note = parseNote(raw);

  // 引用块画成一段引述（左边一道竖线）；普通段没有 `>`，就是一段普通文字，
  // 硬套一个引述的壳反而会让人以为它是引用来的。
  const Tag = note.quote ? 'blockquote' : 'div';

  return (
    <Tag className="note">
      {note.label && <div className="note-label">{note.label}</div>}
      {note.blocks.map((b, i) =>
        b.kind === 'line' ? (
          <p key={i} className="note-line">
            <Inline text={b.text} />
          </p>
        ) : (
          <NoteList key={i} items={b.items} />
        )
      )}
    </Tag>
  );
}
