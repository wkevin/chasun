/**
 * 任务详情里的评论输入框：**写**为主，**只读最近一条**做预览。
 *
 * - **写**：登录前不能写（只给一句「登录后才能评论」）；登录后能写，点「确定」
 *   就**立刻写到对应 issue 的评论区**，用登录者自己的 Gitea token —— 所以评论在
 *   Gitea 上的作者就是他本人，不是 chasun，也不是管理员。
 * - **读**：只为「最新」预览取**最后一条**评论（登录与否都显示；尾部一页、最多
 *   3 条、缓存 30 分钟），不拉评论列表 —— 展开一条任务就把整页评论翻一遍，对别人
 *   的服务器是白白的压力。要看完整评论去 Gitea 看，点左边的编号 `#N` 就到。
 *   服务器关掉预览（`TASK_COMMENT_PREVIEW=0`）时连这个请求都不发，只保留写。
 *
 * 写完不回显成评论列表：评论是 Gitea 上的事实，本地再留一份只会在下次同步时
 * 对不上。刚发的那条只在内存里留一份，给预览用（30 分钟）。
 */
import { useEffect, useState } from 'react';
import type { IssueComment, TaskSummary } from '../../shared/tasks.ts';
import { ApiError } from '../api/client.ts';
import { peekLastComment, tasksApi } from '../api/tasks.ts';
import { useTreeStore } from '../store/treeStore.ts';
import { loginHref } from './AuthControl.tsx';
import { MentionInput } from './MentionInput.tsx';
import { TaskBodyView } from './TaskBodyView.tsx';
import { commentTextLength } from '../utils/mentionInput.ts';
import { relTime } from '../utils/tasks.ts';

/** 太短的评论多半是误触或灌水：不满 10 个字不让发。
 *  只数正文 —— @账号 和空白都不算（提醒人不是内容）。 */
const MIN_COMMENT_LEN = 10;

/** 「最新」评论的预览：登录后叠在输入框上做占位，没登录时直接铺在卡片里。 */
function LatestCommentPreview({
  comment,
  meta,
  overlay = false,
}: {
  comment: IssueComment;
  meta: string;
  overlay?: boolean;
}) {
  return (
    <div className={`task-comment-preview${overlay ? '' : ' is-static'}`}>
      <div className="task-comment-preview-head">最新（{meta}）</div>
      <div className="task-comment-preview-body">
        <TaskBodyView text={comment.body} />
      </div>
    </div>
  );
}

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
  /** 服务器关掉了「最新」预览（`TASK_COMMENT_PREVIEW=0`）时连请求都不发 */
  const commentPreview = useTreeStore((s) => s.commentPreview);
  const pushToast = useTreeStore((s) => s.pushToast);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  /** 这条 issue 的最后一条评论（只给预览用） */
  const [lastComment, setLastComment] = useState<IssueComment | null>(null);
  /** 光标在输入框里：预览要让位 */
  const [focused, setFocused] = useState(false);

  // 取最后一条评论做预览。
  //
  // 不登录也能看（评论本来就是可读的）；只在服务器不是只读、预览没被关掉
  // （`TASK_COMMENT_PREVIEW=0`）、且这条 issue 本地记着有评论时才去取。500ms
  // 防抖 —— 按住 j/k 快速扫任务时，收起前的那一下不该发请求。取不到就算了：
  // 预览只是提示，留空即可，不打扰用户。
  useEffect(() => {
    if (serverReadOnly || !commentPreview) {
      // 关掉了（或只读）：顺手清掉上一条任务留下的预览，别串到这一条上
      setLastComment(null);
      return;
    }
    const cached = peekLastComment(task.number);
    if (cached !== undefined) {
      setLastComment(cached);
      return;
    }
    setLastComment(null);
    if (task.comments === 0) return;
    let alive = true;
    const timer = setTimeout(() => {
      tasksApi
        .lastComment(task.number)
        .then((comment) => {
          if (alive) setLastComment(comment);
        })
        .catch(() => {
          /* 取不到就留空预览 */
        });
    }, 500);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [serverReadOnly, commentPreview, task.number, task.comments]);

  const body = draft.trim();
  const length = commentTextLength(body);
  const tooShort = length < MIN_COMMENT_LEN;

  const lastMeta = lastComment
    ? [lastComment.author, relTime(lastComment.createdAt)].filter(Boolean).join('，')
    : '';
  // 输入框为空、没聚焦时，把最后一条评论按 Markdown 画在输入框上；
  // 点进来（focus）就让位给真正的 textarea。
  const previewComment =
    !focused && draft === '' && lastComment && lastComment.body.trim() ? lastComment : null;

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
      const { comment } = await tasksApi.addComment(task.number, body);
      setDraft('');
      // 刚发的这条就是最后一条：失焦后预览直接换成它
      setLastComment(comment);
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
      <header className="task-card-head">
        写评论
        {!serverReadOnly && !auth.user && (
          <span className="task-card-hint">
            登录后才能评论 · <a href={loginHref()}>去登录</a>
          </span>
        )}
      </header>

      <div className="task-card-body">
        {serverReadOnly ? (
          <p className="task-dim task-comment-hint">服务器在只读模式，不能评论</p>
        ) : !auth.user ? (
          lastComment && lastComment.body.trim() ? (
            <LatestCommentPreview comment={lastComment} meta={lastMeta} />
          ) : null
        ) : (
          <div className="task-comment-compose">
            <div className="task-comment-input-layer">
              <MentionInput
                value={draft}
                onChange={setDraft}
                onSend={() => void send()}
                ariaLabel={`评论到 #${task.number}`}
                disabled={sending}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                focusToken={focusToken}
              />
              {previewComment && (
                <LatestCommentPreview comment={previewComment} meta={lastMeta} overlay />
              )}
            </div>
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
