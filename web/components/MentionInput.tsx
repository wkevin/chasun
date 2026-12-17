/**
 * 带 @ 提及的评论输入框。
 *
 * 打到 `@` 就去问 `/api/gitea/users`：那边只列**当前组织**的成员，
 * 所以下拉里出现的每个名字都是这个组织里真实存在的人。插进去的是账号名
 * （`@login`）—— Gitea 的提及认的是它，写显示名过去不会提醒到任何人。
 *
 * 键盘：↑ / ↓ 选，Enter / Tab 插入，Esc 关掉下拉；⌘/Ctrl + Enter 发送。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GiteaUser } from '../../shared/giteaUser.ts';
import { giteaApi } from '../api/client.ts';
import { mentionQueryAt, type MentionQuery } from '../utils/mentionInput.ts';

interface MentionInputProps {
  value: string;
  onChange: (value: string) => void;
  /** ⌘/Ctrl + Enter */
  onSend: () => void;
  placeholder?: string;
  /** 输入框的无障碍名称（没有 placeholder 时尤其需要） */
  ariaLabel?: string;
  disabled?: boolean;
  /** 光标进入 / 离开输入框（评论框据此显示 / 隐藏最新评论预览） */
  onFocus?: () => void;
  onBlur?: () => void;
  /**
   * 外部要「把光标放到这里」时把这个数加一（任务表的 `c` 快捷键）。
   * 用计数而不是布尔：连续按 `c` 每次都该重新聚焦，布尔值第二次就不变了。
   */
  focusToken?: number;
}

export function MentionInput({
  value,
  onChange,
  onSend,
  placeholder,
  ariaLabel,
  disabled,
  onFocus,
  onBlur,
  focusToken,
}: MentionInputProps) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const seq = useRef(0);
  // 程序化 focus（focusToken）也要通知外面；用 ref 避免把它塞进依赖
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;

  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [users, setUsers] = useState<GiteaUser[]>([]);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);

  // 光标前是 `@…` 就去 Gitea 搜（防抖；只认最后一次请求的结果）。
  // 刚敲完 `@`（query 为空）也要弹：服务端会把组织成员先列出来。
  useEffect(() => {
    const mine = ++seq.current;
    if (!query) {
      setUsers([]);
      setOpen(false);
      return;
    }
    const timer = setTimeout(
      () => {
        giteaApi
          .searchUsers(query.query)
          .then((res) => {
            if (mine !== seq.current) return;
            setUsers(res.users);
            setActive(0);
            setOpen(res.users.length > 0);
          })
          .catch(() => {
            if (mine !== seq.current) return;
            setUsers([]);
            setOpen(false);
          });
      },
      // 刚敲 @ 这一下别等：候选立刻出来，人一眼就知道能 @ 谁
      query.query.length === 0 ? 60 : 180
    );
    return () => clearTimeout(timer);
  }, [query?.query]);

  // 外部要求聚焦（任务表按 c）：光标放到词尾，接着写。
  // 已经写了一半再按 c 不该把人打回开头 —— 那是「继续写」，不是「重写」。
  useEffect(() => {
    if (!focusToken) return;
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
    // 程序化 focus 不触发 onFocus：预览也得跟着让位（用户已经在这里打字了）
    onFocusRef.current?.();
  }, [focusToken]);

  // 上下键换到看不见的候选时，把下拉滚到它那儿（不然高亮跑出框，滚动条不动）
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const item = menu?.children[active] as HTMLElement | undefined;
    if (!menu || !item) return;
    const box = menu.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    if (rect.top < box.top) menu.scrollTop -= box.top - rect.top;
    else if (rect.bottom > box.bottom) menu.scrollTop += rect.bottom - box.bottom;
  }, [active, open]);

  /** 光标动了（打字 / 点选 / 方向键）就重新判断是不是在 @ 人 */
  const syncQuery = () => {
    const ta = taRef.current;
    if (!ta) return;
    setQuery(mentionQueryAt(ta.value, ta.selectionStart ?? 0));
  };

  const insert = (user: GiteaUser) => {
    const ta = taRef.current;
    if (!ta || !query) return;
    const caret = ta.selectionStart ?? value.length;
    const next = `${value.slice(0, query.start)}@${user.login} ${value.slice(caret)}`;
    onChange(next);
    setQuery(null);
    setOpen(false);
    setUsers([]);
    // 光标挪到刚插入的「@login 」后面（等 React 把新值写回 textarea 再设）
    const pos = query.start + user.login.length + 2;
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法组字中（拼音还没落成汉字）：Enter / 方向键是给输入法的，别抢
    if (e.nativeEvent.isComposing) return;

    if (open && users.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((i) => (i + 1) % users.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i - 1 + users.length) % users.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insert(users[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      onSend();
    }
  };

  return (
    <div className="task-comment-input-wrap">
      <textarea
        ref={taRef}
        className="task-comment-input"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setQuery(mentionQueryAt(e.target.value, e.target.selectionStart ?? 0));
        }}
        onSelect={syncQuery}
        onKeyDown={handleKeyDown}
        onFocus={onFocus}
        onBlur={() => {
          setOpen(false);
          onBlur?.();
        }}
        placeholder={placeholder}
        aria-label={ariaLabel}
        disabled={disabled}
      />

      {open && users.length > 0 && (
        <ul ref={menuRef} className="mention-menu" role="listbox" aria-label="Gitea 账号">
          {users.map((u, i) => (
            <li key={u.login} role="option" aria-selected={i === active}>
              <button
                type="button"
                className={`mention-item${i === active ? ' is-active' : ''}`}
                // mousedown 拦下来：别让 textarea 先失焦，否则点击落空
                onMouseDown={(e) => {
                  e.preventDefault();
                  insert(u);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="mention-login">@{u.login}</span>
                {u.name && <span className="mention-name">{u.name}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
