/**
 * 任务详情里的评论输入框：**只写，不读**。
 *
 * - **读**：不拉。展开一条任务时顺手把 Gitea 上那条 issue 的全部评论翻一遍，
 *   对别人的服务器是白白的压力（一条热门 issue 几十条评论，翻页更费劲）。
 *   要看评论去 Gitea 看 —— 点左边的编号 `#N` 就到。
 * - **写**：登录前不能写（只给一句「登录后才能评论」）；登录后能写，点「确定」
 *   就**立刻写到对应 issue 的评论区**，用登录者自己的 Gitea token —— 所以评论在
 *   Gitea 上的作者就是他本人，不是 chasun，也不是管理员。
 *
 * 写完不存本地、不回显：评论是 Gitea 上的事实，本地再留一份只会在下次同步时对不上。
 */
import { useState } from 'react';
import type { TaskSummary } from '../../shared/tasks.ts';
import { ApiError } from '../api/client.ts';
import { tasksApi } from '../api/tasks.ts';
import { useTreeStore } from '../store/treeStore.ts';
import { loginHref } from './AuthControl.tsx';
import { MentionInput } from './MentionInput.tsx';
import { commentTextLength } from '../utils/mentionInput.ts';

/** 太短的评论多半是误触或灌水：不满 10 个字不让发。
 *  只数正文 —— @账号 和空白都不算（提醒人不是内容）。 */
const MIN_COMMENT_LEN = 10;

export function TaskComments({
  task,
  focusToken,
}: {
  task: TaskSummary;
  /** 任务表按 c：把这个数加一，光标就落到评论框里 */
  focusToken?: number;
}) {
  const auth = useTreeStore((s) => s.auth);
  const serverReadOnly = useTreeStore((s) => s.serverReadOnly);
  const pushToast = useTreeStore((s) => s.pushToast);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const body = draft.trim();
  const length = commentTextLength(body);
  const tooShort = length < MIN_COMMENT_LEN;

  const hint =
    length === 0
      ? `至少 ${MIN_COMMENT_LEN} 个字（@账号不算字数，⌘/Ctrl + Enter 也能发）`
      : tooShort
        ? `还差 ${MIN_COMMENT_LEN - length} 个字（@账号不算字数）`
        : `确定后写入 Gitea 上 #${task.number} 的评论区（⌘/Ctrl + Enter 也能发）`;

  const send = async () => {
    if (tooShort || sending) return;
    setSending(true);
    try {
      await tasksApi.addComment(task.number, body);
      setDraft('');
      pushToast('success', `已评论到 #${task.number}（去 Gitea 上看）`);
    } catch (err) {
      const msg =
        err instanceof ApiError && err.isAuthRequired
          ? '登录已经失效，请重新登录后再评论'
          : (err as Error).message;
      pushToast('error', `评论没写进去：${msg}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="task-card task-comments">
      <header className="task-card-head">写评论</header>

      <div className="task-card-body">
        {serverReadOnly ? (
          <p className="task-dim task-comment-hint">服务器在只读模式，不能评论</p>
        ) : !auth.user ? (
          <p className="task-dim task-comment-hint">
            登录后才能评论 ·{' '}
            <a href={loginHref()}>去登录</a>
          </p>
        ) : (
          <div className="task-comment-compose">
            <MentionInput
              value={draft}
              onChange={setDraft}
              onSend={() => void send()}
              placeholder={`以 ${auth.user.name} 的身份评论到 #${task.number}（@ 可提及组织成员）`}
              disabled={sending}
              focusToken={focusToken}
            />
            <div className="task-comment-actions">
              <div className="task-comment-actions-inner">
                <span className="task-dim">{hint}</span>
                <button
                  className="btn-primary"
                  onClick={() => void send()}
                  disabled={sending || tooShort}
                >
                  {sending ? '发送中…' : '确定'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
