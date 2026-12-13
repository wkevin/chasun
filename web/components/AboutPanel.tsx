/**
 * 「数据信息」—— 在用的数据源各自是哪一版、什么时候的。
 *
 * **最多三份**（`OKR.md` / `UserStory.csv` / `Gitea issue`），
 * 少一份就少一行：用户故事 CSV 是可选功能，没装的那台机器上不列它。
 *
 * **为什么要有它**：顶栏原来那三个刷新按钮（「↻ OKR」/「↻ RDC」/「↻ ISSUE」）
 * 都拆了 —— 三份数据都没有"从别处重新获取"这回事：
 * `OKR.md` 是服务器上的本地文件、`UserStory.csv` 要靠外部脚本从用户故事系统导出、
 * Gitea issue 是自动缓存的。但"**你看的这一版是几点的**"这句话还得有人说 ——
 * 不然看的人以为自己看的是最新的。
 *
 * **为什么收进一个按钮，而不是常驻顶栏**：这是"信息"，不是"动作"；
 * 而顶栏那点地方已经被统计和图标占满了，挤进去反而看不清。
 * 想问的时候点顶栏那个「表格」图标看一眼 —— 跟快捷键面板（?）一个路子：一个按钮，
 * 一张遮罩，点空白处或按 Esc 关上。
 *
 * 面板里顺带说清"想看新的怎么办"：**刷新页面（F5）**。页面一打开，
 * 三份数据就都取过了（用户故事走条件请求，没变就不重传；issue 有 5 分钟缓存）。
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTreeStore } from '../store/treeStore.ts'
import { useUiStore } from '../store/uiStore.ts'
import { computeUsLinks } from '../utils/usLinks.ts'
import { userStoryUrl } from '../config.ts'

/**
 * 「多久之前」。
 *
 * 跟顶栏那套口径一样（分钟 → 小时 → 天）。
 */
function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms)) return ''
  const min = Math.round(ms / 60000)
  if (min < 60) return `${Math.max(min, 0)} 分钟前`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.round(h / 24)} 天前`
}

/** 一份数据在面板里占一行 */
interface DataSource {
  /** 数据源的名字（就是文件名 / 服务名） */
  name: string
  /** 它在界面上管什么 —— 让人知道这一行跟自己看到的东西有什么关系 */
  what: string
  /** 时间：这个时间是"文件被改到什么时候"还是"什么时候取的"，各源不一样 */
  when: string
  /** ISO 时间；取不到就是 null */
  at: string | null
  /** 取不到时的说法 */
  error: string
  /** 这一行下面要补的东西（比如用户故事的关联情况） */
  extra?: ReactNode
}

export function AboutPanel() {
  const aboutOpen = useUiStore((s) => s.aboutOpen)

  // Esc 关上。自己带一个监听，不依赖别处（快捷键那个监听挂在画布上，
  // 画布没挂载的时候它不在）。
  useEffect(() => {
    if (!aboutOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        useUiStore.getState().setAboutOpen(false)
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [aboutOpen])

  return createPortal(aboutOpen ? <AboutCard /> : null, document.body)
}

function AboutCard() {
  const tree = useTreeStore((s) => s.tree)
  const stories = useTreeStore((s) => s.stories)
  const sourceInfo = useTreeStore((s) => s.sourceInfo)
  const storiesMtime = useTreeStore((s) => s.storiesMtime)
  const storiesError = useTreeStore((s) => s.storiesError)
  const storiesMissing = useTreeStore((s) => s.storiesMissing)
  const issuesFetchedAt = useTreeStore((s) => s.issuesFetchedAt)
  const issuesError = useTreeStore((s) => s.issuesError)

  // 关联情况：哪些用户故事挂上了 KR、哪些没挂上。
  // 以前这个数字在顶栏（点开是一张浮层），现在跟着 UserStory.csv 走 ——
  // 它说的是**这份 CSV 算出来的结果**，摆在别的数据下面会看不懂。
  const links = useMemo(() => computeUsLinks(tree, stories), [tree, stories])
  const [unlinkedOpen, setUnlinkedOpen] = useState(false)

  /**
   * 面板里的行 = 真正在用的数据源。
   *
   * **用户故事 CSV 是可选功能**：这台机器上没有这份文件时，
   * 整行不出现（不是「出了错」那一行）—— 没有的东西不该占位置。
   */
  const okrRow: DataSource = {
    name: 'OKR.md',
    what: '画布上的主要数据',
    when: '修改于',
    at: sourceInfo?.sourceMtime ?? null,
    error: sourceInfo ? '' : '没取到文件信息',
  }

  const storyRow: DataSource = {
    name: 'UserStory.csv',
    what: '用户故事：运行时从 CSV 获取',
    when: '获取于',
    at: storiesMtime,
    error: storiesError ?? '没取到',
    extra: stories ? (
      <div className="about-us">
        <div className="about-us-line">
          <span>{links.linkedCount} 条已关联</span>
          {links.unlinked.length > 0 ? (
            <>
              <span>· {links.unlinked.length} 条未关联</span>
              <button
                className="about-toggle"
                onClick={() => setUnlinkedOpen((v) => !v)}
                title="这些用户故事没挂到任何 KR 上"
              >
                {unlinkedOpen ? '收起' : `看这 ${links.unlinked.length} 条`}
              </button>
            </>
          ) : (
            <span>· 每一条都挂上了 KR</span>
          )}
        </div>

        {/*
          没关联到任何 KR 的用户故事 —— 这份清单本身就是"OKR 覆盖不到的地方"，
          得看得见，不能只在脑子里。以前它是顶栏那个数字点开的浮层，
          现在就在这儿展开。
        */}
        {unlinkedOpen && (
          <ul className="about-unlinked">
            {links.unlinked.map((s) => {
              const url = userStoryUrl(s.id);
              return (
              <li key={s.id}>
                {/* 标识是个链接：跟详情面板里那份一个道理，点开就是用户故事系统上那一条。
                    没配用户故事系统就只显示标识。 */}
                {url ? (
                  <a
                    className="us-id"
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    title={`在用户故事系统上打开用户故事 ${s.id}`}
                  >
                    {s.id}
                  </a>
                ) : (
                  <span className="us-id">{s.id}</span>
                )}
                <span className="us-title">{s.title}</span>
                <span className={`us-status us-status-${statusTone(s.status)}`}>{s.status}</span>
              </li>
              );
            })}
          </ul>
        )}

        {links.unknownIds.length > 0 && (
          <p className="about-warn">
            OKR.md 里引用了 {links.unknownIds.length} 个 CSV 里没有的标识：
            {links.unknownIds.join('、')}
          </p>
        )}
      </div>
    ) : null,
  }

  const issueRow: DataSource = {
    name: 'Gitea issue',
    what: 'Gitea 工单，页面刷新是获取，5 分钟缓存窗口',
    when: '取于',
    at: issuesFetchedAt,
    error: issuesError ?? '没取到',
  }

  // CSV 不存在时整行不出现（没装的功能不该占位置）
  const rows: DataSource[] = storiesMissing
    ? [okrRow, issueRow]
    : [okrRow, storyRow, issueRow]

  return (
    <div
      className="modal-mask"
      role="dialog"
      aria-modal="true"
      aria-label="数据信息"
      onClick={() => useUiStore.getState().setAboutOpen(false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h3>数据信息</h3>
          <span className="modal-hint">点空白处或按 Esc 关闭</span>
        </header>

        <div className="about-rows">
          {rows.map((r) => (
            <div className="about-block" key={r.name}>
              <div className="about-row">
                <div className="about-what">
                  <span className="about-name">{r.name}</span>
                  <span className="about-desc">{r.what}</span>
                </div>
                <div className="about-when">
                  {r.at ? (
                    <>
                      <span className="about-time">
                        {r.when} {new Date(r.at).toLocaleString()}
                      </span>
                      <span className="about-ago">{ago(r.at)}</span>
                    </>
                  ) : (
                    <span className="about-none">{r.error}</span>
                  )}
                </div>
              </div>
              {r.extra}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/** 状态 → 语气档位（颜色与详情面板里那份一致） */
function statusTone(status: string): string {
  switch (status) {
    case '已完成':
      return 'done'
    case '已废弃':
      return 'dead'
    case '已阻塞':
      return 'blocked'
    case '验证中':
    case '已开发':
      return 'wip'
    default:
      return 'todo'
  }
}
