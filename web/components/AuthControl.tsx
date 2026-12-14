/**
 * 顶栏最右端的登录控件。
 *
 * 没登录：一个「登录」链接（跳转，不是 fetch —— 登录要走 Gitea 的页面）。
 * 登录了：**只显示头像 + 名字**，点开下拉才看得到身份（管理员 / 开发 / 访客）、
 * 账号、邮箱、团队这些「不常看但要查得到」的信息，以及退出按钮。
 *
 * 为什么收进下拉：顶栏右端是一排图标，常驻一个「名字 + 角色 + 退出」会把
 * 搜索框和图标挤走；这些信息属于「偶尔确认一下」，点开看就够了。
 *
 * **只显示，不拦**：这里没有任何「能不能编辑」的判断 —— 授权是下一阶段的事。
 */
import { useEffect, useRef, useState } from 'react';
import { useTreeStore } from '../store/treeStore.ts';
import { authApi } from '../api/client.ts';
import type { IdentityKind } from '../../shared/auth.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

const KIND_LABEL: Record<IdentityKind, string> = {
  admin: '管理员',
  dev: '开发',
  guest: '访客',
};

/** 下拉宽度（fixed 定位算左右位置时要用到） */
const MENU_WIDTH = 240;

/** 登录完跳回当前这一页（路径 + 查询串，带着选中哪张卡一起回去）。 */
export function loginHref(): string {
  const here = window.location.pathname + window.location.search;
  return `${RUNTIME_BASE}api/auth/login?returnTo=${encodeURIComponent(here)}`;
}

async function logout() {
  try {
    await authApi.logout();
  } finally {
    // 重新加载：capabilities 会重新取一次，页面才知道「现在没登录了」
    window.location.reload();
  }
}

export function AuthControl() {
  const auth = useTreeStore((s) => s.auth);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // 点外面 / 按 Esc 收起；窗口挪了尺寸或哪里滚了，下拉也跟着收起
  // （跟任务表筛选胶囊同一套：TaskBar.tsx 的 FilterSelect）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onMove = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]);

  if (!auth.user) {
    return (
      <a className="btn-ghost auth-login" href={loginHref()} title="用 Gitea 账户登录">
        登录
      </a>
    );
  }

  const identity = auth.identity;
  const kind = identity?.kind;

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    // 顶栏这一条不滚动，但下拉用 fixed 定位最稳：不会被任何祖先的
    // overflow / 层级裁掉，靠右对齐（right 边贴着按钮）
    const rect = btnRef.current?.getBoundingClientRect();
    if (rect) {
      setPos({
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8)),
      });
    }
    setOpen(true);
  };

  return (
    <div className="auth-control" ref={wrapRef}>
      <button
        ref={btnRef}
        className="btn-ghost auth-trigger"
        onClick={toggle}
        aria-expanded={open}
        aria-controls="auth-menu"
        title={auth.user.name}
      >
        {identity?.avatarUrl && (
          <img className="auth-avatar" src={identity.avatarUrl} alt="" width="18" height="18" />
        )}
        <span className="auth-name">{auth.user.name}</span>
        {/* 箭头用 SVG 画，不用「▾」这个字符：字符的形状 / 朝向取决于 fallback 字体，
            换个环境可能指向别的方向；图标跟顶栏那排图标也才是一套语言 */}
        <svg
          className={`auth-chev${open ? ' is-open' : ''}`}
          width="10"
          height="10"
          viewBox="0 0 10 10"
          aria-hidden="true"
        >
          <path
            d="M2 3.5 L5 6.5 L8 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        // role 用 group 而不是 menu：menu 会把里面的说明文字（账号 / 团队 / 邮箱）
        // 从读屏里抹掉，只剩 menuitem。group 原样暴露，退出就是下面那个普通按钮。
        <div
          id="auth-menu"
          className="auth-menu"
          role="group"
          aria-label="账户信息"
          style={
            pos ? { position: 'fixed', top: pos.top, left: pos.left, width: MENU_WIDTH } : undefined
          }
        >
          <div className="auth-menu-head">
            <div className="auth-menu-id">
              <div className="auth-menu-name">{auth.user.name}</div>
              <div className="auth-menu-sub">{auth.user.login}</div>
            </div>
            <span className={`auth-kind auth-kind-${kind ?? 'unknown'}`}>
              {kind ? KIND_LABEL[kind] : '…'}
            </span>
          </div>

          {identity && (
            <dl className="auth-menu-info">
              {identity?.email && (
                <>
                  <dt>邮箱</dt>
                  <dd>{identity.email}</dd>
                </>
              )}
              {identity && (
                <>
                  <dt>团队</dt>
                  <dd>
                    {identity.teams.length
                      ? `${identity.org} · ${identity.teams.join('、')}`
                      : `不在 ${identity.org} 的任何团队`}
                  </dd>
                </>
              )}
              {identity?.siteAdmin && (
                <>
                  <dt>Gitea</dt>
                  <dd>站点管理员</dd>
                </>
              )}
            </dl>
          )}

          <button className="auth-menu-logout" onClick={() => void logout()}>
            退出登录
          </button>
        </div>
      )}
    </div>
  );
}
