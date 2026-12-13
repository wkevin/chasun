/**
 * 任务正文（markdown）的只读渲染。
 *
 * 块和行内都拆好了（见 utils/taskMarkdown.ts），这里只管画：
 *   - 行内的加粗 / 公式走 `InlineRichText` —— 跟 KR 卡面同一套，
 *     `**xx**` 和 `$公式$` 两处长得一样；
 *   - 勾选框是只读的（`disabled`）：正文是 Gitea 上的事实，在这儿打勾写不回去。
 *
 * 只画不改：改正文要走 Gitea。
 */

import { memo, useMemo } from 'react';
import type { InlineAtom } from '../utils/inline.ts';
import { InlineRich } from './InlineRich.tsx';
import type { MdBlock, MdItem } from '../utils/taskMarkdown.ts';
import { parseMarkdownBlocks } from '../utils/taskMarkdown.ts';

/** 一行行内内容（加粗 / 公式） */
function Rich({ atoms }: { atoms: InlineAtom[] }) {
  return <InlineRich atoms={atoms} />;
}

function Items({ items }: { items: MdItem[] }) {
  return (
    <ul className={items.some((it) => it.check !== null) ? 'md-list is-task' : 'md-list'}>
      {items.map((it, i) => (
        <li key={i} className={it.check !== null ? 'md-item is-task' : 'md-item'}>
          {it.check !== null && (
            <input className="md-check" type="checkbox" checked={it.check} disabled readOnly />
          )}
          <span className="md-item-text">
            <Rich atoms={it.atoms} />
          </span>
          {it.children.length > 0 && <Items items={it.children} />}
        </li>
      ))}
    </ul>
  );
}

function Block({ block }: { block: MdBlock }) {
  switch (block.kind) {
    case 'heading': {
      // 正文里的标题不该盖过面板自己的「正文」这一级：1–2 级降成 5/6 级的观感，
      // 3 级往下就是加粗的一段
      const level = Math.min(block.level, 3);
      const Tag = (level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5') as 'h3' | 'h4' | 'h5';
      return <Tag className="md-heading"><Rich atoms={block.atoms} /></Tag>;
    }
    case 'para':
      return (
        <p className="md-para">
          <Rich atoms={block.atoms} />
        </p>
      );
    case 'list':
      return <Items items={block.items} />;
    case 'quote':
      return (
        <blockquote className="md-quote">
          {block.lines.map((atoms, i) => (
            <p key={i} className="md-quote-line">
              <Rich atoms={atoms} />
            </p>
          ))}
        </blockquote>
      );
    case 'code':
      return (
        <pre className="md-code" data-lang={block.lang || undefined}>
          <code>{block.text}</code>
        </pre>
      );
    case 'hr':
      return <hr className="md-hr" />;
  }
}

export const TaskBodyView = memo(function TaskBodyView({ text }: { text: string }) {
  // 解析一次就够：正文最长好几千字符，父组件每重渲染一次就重解析一遍太浪费
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div className="task-md">
      {blocks.map((b, i) => (
        <Block key={i} block={b} />
      ))}
    </div>
  );
});
