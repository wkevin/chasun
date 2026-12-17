/**
 * Express app 组装（不监听端口，便于测试用 supertest 直接驱动）。
 */
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs/promises';
import { listBackups, restoreFromBackup, sourceInfo } from './storage/fileStore.ts';
import { readTree } from './domain/document.ts';
import { LockBusyError } from './domain/lock.ts';
import { config } from './config.ts';
import { router as writeRouter } from './routes/index.ts';
import { TaskStore } from './tasks/db.ts';
import { TaskSyncService } from './tasks/sync.ts';
import { createTaskRouter } from './tasks/routes.ts';
import { createAuth, type AuthDeps } from './auth/index.ts';
import { GiteaApiError } from './tasks/gitea.ts';
import type { GiteaUser } from '../shared/giteaUser.ts';
import { injectRuntime } from '../shared/indexHtml.ts';

/** Gitea issue 一页拉多少条（跟前端 issues.ts 的 PAGE_SIZE 对齐） */
const ISSUE_PAGE_SIZE = 100;

/**
 * 建 app 时的可选项 —— 测试用它把任务表指到临时目录、不去碰真实的 `tasks.db`。
 */
export interface AppOptions {
  taskStore?: TaskStore;
  taskSync?: TaskSyncService;
  /** 登录层：测试用它注入假的 fetch / 时钟（见 server/auth/types.ts 的 AuthDeps） */
  auth?: AuthDeps;
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  const ok = <T,>(data: T) => ({ ok: true as const, data });
  const fail = (code: string, message: string, details?: unknown) => ({
    ok: false as const,
    error: { code, message, details },
  });

  /**
   * 登录层。
   *
   * **只做认证，不做授权**：`session` 只把「谁登录了」挂到 `req.auth` 上，不拦
   * 任何请求；`/api/auth/*` 是登录 / 退出 / 我是谁。
   *
   * 装在只读闸门**之前**：闸门会 403 掉所有 POST，那样只读模式下就退不出登录了。
   * 登录接口自己给所有响应加了 `Cache-Control: no-store`。
   */
  const auth = createAuth(options.auth);
  app.use('/api', auth.session);
  app.use('/api/auth', auth.router);

  /**
   * 只读闸门（`READONLY=1` 时生效）。
   *
   * 装在所有路由之前：GET 一律放行，任何写方法直接 403。
   * 这样前端拿到的 `capabilities.readOnly` 和实际能否写是同一个开关，
   * 不会出现"界面显示能编辑、点下去 403"的情况。
   */
  const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
  app.use('/api', (req, res, next) => {
    if (config.readOnly && WRITE_METHODS.has(req.method)) {
      res
        .status(403)
        .json(fail('READ_ONLY', '服务器运行在只读模式（READONLY=1），不接受写操作'));
      return;
    }
    // GET 一律不进缓存。
    //
    // 刷新页面必须拿到服务器**此刻**的那份 OKR.md，而"刷新页面"是这页唯一的
    // 刷新入口（顶栏只剩一个「↻ OKR」，它重读的是同一份数据）。
    // 响应头也标一下 —— 别让中间那层（nginx 之类）拿旧响应顶上来。
    if (req.method === 'GET') res.setHeader('Cache-Control', 'no-store');
    next();
  });

  /**
   * 这台服务器有没有 OKR 可看：显式 `OKR_ENABLE=0`，或者根本没有 OKR.md。
   *
   * **每次现看文件在不在**（不是一个启动时定死的常量）：先起服务、后放
   * OKR.md 的部署，刷新一下就出来了，不必重启。
   */
  const okrAvailable = async (): Promise<boolean> => {
    if (!config.okrEnabled) return false;
    try {
      await fs.access(config.mdPath);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * GET /api/capabilities — 前端据此决定是否显示编辑入口，
   * 顺带拿到"这份数据是哪一版"（OKR.md 的路径与修改时间），
   * 以及"现在是谁登录的、他在 Gitea 里是什么身份"（`auth`）。
   */
  app.get('/api/capabilities', async (req, res) => {
    const user = req.auth;
    // 没有 OKR 可看时就没有编辑入口（编辑的都是 OKR.md 里的东西）
    const okrEnabled = await okrAvailable();
    res.json(
      ok({
        readOnly: config.readOnly,
        // 运行期就能编辑：服务器没开只读就有编辑入口。
        // 生产构建不再把编辑入口烤掉 —— 独立分发的用户装完就是要改 OKR.md 的。
        canEdit: !config.readOnly && okrEnabled,
        /**
         * 这一屏有没有 OKR 可看。false = 只显示任务表：
         * 前端藏掉「OKR | Task」切换和画布，直接落到任务表。
         * 来源：`OKR_ENABLE=0`，或者数据根里根本没有 OKR.md。
         */
        okrEnabled,
        /**
         * 评论框要不要取「最新一条评论」做预览（`TASK_COMMENT_PREVIEW=0` 关）。
         * false = 服务器完全不读 Gitea 评论，前端也不发那个请求。
         */
        commentPreview: config.commentPreviewEnabled,
        // 站点地址在运行期给前端（不再 define 进构建产物）：
        // 换一台 Gitea 不用重新 build。没配 = null，前端把相关链接降级成纯文本。
        gitea:
          config.giteaWeb && config.giteaRepo
            ? { web: config.giteaWeb, repo: config.giteaRepo, org: config.giteaOrg }
            : null,
        story:
          config.storyWeb && config.storyWorkspace
            ? { web: config.storyWeb, workspace: config.storyWorkspace }
            : null,
        // issue 模板路径：各仓库文件名不一样，运行期下发，不用重新 build
        issueTemplates: {
          req: config.issueTemplateReq || null,
          bug: config.issueTemplateBug || null,
        },
        source: await sourceInfo(),
        // 这套部署自己的名字（APP_NAME / 数据根 package.json 的 name）+ 引擎版本
        app: {
          name: config.appName,
          engine: config.engineVersion,
        },
        auth: {
          user: user ? { login: user.login, name: user.name } : null,
          identity: user ? await auth.resolveIdentity({ login: user.login, name: user.name }) : null,
        },
      })
    );
  });

  /**
   * GET /api/tree — 完整树（含维度登记表）。
   *
   * 没有 OKR.md 不是错误（`readTree` 把它当成空文档）：独立分发的用户可能
   * 先只用任务表。返回一棵空树，而不是 500 把整页打挂。
   */
  app.get('/api/tree', async (_req, res) => {
    try {
      res.json(ok(await readTree()));
    } catch (err) {
      res.status(500).json(fail('READ_ERROR', (err as Error).message));
    }
  });

  /**
   * GET /api/gitea-issues — 后端代取 Gitea issue（带 token）。
   *
   * 为什么要有这一层：浏览器直读 Gitea 的 API 发不出 token（token 若烤进产物
   * 就等于公开了）。需要 token 的仓库（私有 / 鉴权）由这里在**服务端**带
   * `Authorization` 去取，token 永不落到客户端。返回体与 Gitea 原样一致（含
   * `X-Total-Count`），前端照旧按页翻、按同一套逻辑投影 —— 后端只是个
   * 加了 token 的透传。
   *
   * 没配 token 就 400：前端那边就是"没取到 Gitea issue"，KR 上的编号还在
   * （点得开），只是看不到标题和状态。
   */
  app.get('/api/gitea-issues', async (req, res) => {
    if (!config.giteaServer || !config.giteaRepo) {
      res
        .status(400)
        .json(fail('GITEA_NOT_CONFIGURED', '服务器没配 GITEA_SERVER / GITEA_REPO，无法代取 Gitea issue'));
      return;
    }
    if (!config.giteaToken) {
      res
        .status(400)
        .json(fail('GITEA_NO_TOKEN', '服务器没配 GITEA_TOKEN，无法代取 Gitea issue'));
      return;
    }
    const qs = new URLSearchParams({
      state: 'all',
      type: 'issues',
      limit: String(ISSUE_PAGE_SIZE),
      page: String(req.query.page ?? '1'),
    }).toString();
    const url = `${config.giteaServer}/repos/${config.giteaRepo}/issues?${qs}`;
    try {
      const up = await fetch(url, {
        headers: { Authorization: `token ${config.giteaToken}` },
      });
      if (!up.ok) {
        res.status(502).json(fail('GITEA_UPSTREAM', `Gitea 返回 HTTP ${up.status}`));
        return;
      }
      // 把总条数带给前端，让它知道要翻几页（照 Gitea 原样透传）
      const total = up.headers.get('x-total-count');
      if (total) res.setHeader('X-Total-Count', total);
      res.type('application/json').send(await up.text());
    } catch (err) {
      res.status(502).json(fail('GITEA_UPSTREAM', (err as Error).message));
    }
  });

  /**
   * 组织成员名单的缓存。
   *
   * @ 提及每敲一个字都会来问一次（前端有防抖），但组织成员很少变 ——
   * 缓存一分钟，别每敲一下就把 Gitea 的成员接口翻一遍。
   */
  let orgMembersCache: { at: number; users: GiteaUser[] } | null = null;
  const ORG_MEMBERS_TTL_MS = 60_000;

  /** 拉当前组织的全部成员（分页拉全），映射成前端要的三个字段。 */
  const fetchOrgMembers = async (giteaFetch: typeof fetch): Promise<GiteaUser[]> => {
    // 没配 Gitea / 组织：@ 提及没有候选，回空列表（不是错误）。
    if (!config.giteaServer || !config.giteaOrg) return [];
    if (orgMembersCache && Date.now() - orgMembersCache.at < ORG_MEMBERS_TTL_MS) {
      return orgMembersCache.users;
    }
    const users: GiteaUser[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= 50; page++) {
      const url =
        `${config.giteaServer}/orgs/${encodeURIComponent(config.giteaOrg)}/members` +
        `?limit=50&page=${page}`;
      const up = await giteaFetch(url, {
        headers: { Authorization: `token ${config.giteaToken}`, Accept: 'application/json' },
      });
      if (!up.ok) throw new GiteaApiError(up.status, `Gitea 返回 HTTP ${up.status}`);
      const raw = (await up.json()) as unknown;
      // Gitea 1.25 这个接口回裸数组；万一以后包成 `{ ok, data }` 也认
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown }).data)
          ? ((raw as { data: unknown[] }).data)
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const u = item as Record<string, unknown>;
        const login = typeof u.login === 'string' ? u.login : '';
        if (!login || seen.has(login)) continue;
        seen.add(login);
        users.push({
          login,
          name: typeof u.full_name === 'string' ? u.full_name : '',
          avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : '',
        });
      }
      if (list.length < 50) break;
    }
    orgMembersCache = { at: Date.now(), users };
    return users;
  };

  /**
   * GET /api/gitea/users?q=… — 在**当前组织**里找 Gitea 账号（评论里 @ 提及用）。
   *
   * 只列组织成员：@ 一个组织外的人，他既不在这个仓库的协作范围里，也多半不该
   * 被这里提醒。名单由服务端拿 Gitea 的成员接口取（浏览器直连带不了 token），
   * 前端只认这里回的人。用服务端 token 是因为登录者的 OAuth token 未必够调 API；
   * 登录还是要的 —— 只有能写评论的人才需要 @ 别人。邮箱等字段一律不透传。
   *
   * `q` 为空 = 刚敲完 `@`：直接列组织成员（前 10 个），而不是回空列表。
   */
  app.get('/api/gitea/users', async (req, res) => {
    if (!req.auth) {
      res.status(401).json(fail('AUTH_REQUIRED', '登录后才能 @ 提及'));
      return;
    }
    if (!config.giteaToken) {
      res
        .status(400)
        .json(fail('GITEA_NO_TOKEN', '服务器没配 GITEA_TOKEN，无法查 Gitea 成员'));
      return;
    }
    // q 为空 = 刚敲完 `@`，把组织成员先列出来（最多 10 个），别让人对着空下拉发呆
    const q = (typeof req.query.q === 'string' ? req.query.q : '').trim();
    try {
      const members = await fetchOrgMembers(options.auth?.fetch ?? fetch);
      const needle = q.toLowerCase();
      const users = members
        .filter(
          (u) =>
            u.login.toLowerCase().includes(needle) || u.name.toLowerCase().includes(needle)
        )
        .slice(0, 10);
      res.json(ok({ users }));
    } catch (err) {
      if (err instanceof GiteaApiError && err.status === 401) {
        res.status(401).json(fail('AUTH_EXPIRED', 'Gitea 不认服务端的 token 了，请联系管理员'));
        return;
      }
      res.status(502).json(fail('GITEA_UPSTREAM', (err as Error).message));
    }
  });

  /** GET /api/node/:id — 单节点详情 */
  app.get('/api/node/:id', async (req, res) => {
    try {
      const node = (await readTree()).nodes[req.params.id];
      if (!node) {
        res.status(404).json(fail('NOT_FOUND', `Node ${req.params.id} not found`));
        return;
      }
      res.json(ok(node));
    } catch (err) {
      res.status(500).json(fail('READ_ERROR', (err as Error).message));
    }
  });

  /** GET /api/backups — 列出备份 */
  app.get('/api/backups', async (_req, res) => {
    try {
      res.json(ok(await listBackups()));
    } catch (err) {
      res.status(500).json(fail('READ_ERROR', (err as Error).message));
    }
  });

  /** POST /api/restore — 从备份还原（先备份当前） */
  app.post('/api/restore', async (req, res) => {
    const { backupFile } = req.body ?? {};
    if (typeof backupFile !== 'string' || !backupFile.endsWith('.bak.md')) {
      res.status(400).json(fail('INVALID_BODY', 'backupFile required'));
      return;
    }
    try {
      await restoreFromBackup(path.basename(backupFile));
      res.json(ok({ restored: backupFile }));
    } catch (err) {
      if (err instanceof LockBusyError) {
        res.status(409).json(fail('LOCK_BUSY', err.message));
        return;
      }
      res.status(500).json(fail('RESTORE_ERROR', (err as Error).message));
    }
  });

  app.use('/api', writeRouter);

  /**
   * 任务表（`/api/tasks`）。
   *
   * **惰性建库**：store / sync 都是第一次访问 `/api/tasks` 时才创建 ——
   * 没人看任务表就不该在项目目录里凭空多出一个 `tasks.db`（测试里也一样，
   * 现有那些只测树 / 写盘的用例不会因此在真实数据目录里留痕）。
   */
  let taskStore = options.taskStore ?? null;
  let taskSync = options.taskSync ?? null;
  const getTaskStore = () => (taskStore ??= new TaskStore(config.taskDbPath));
  const getTaskSync = () =>
    (taskSync ??= new TaskSyncService(
      getTaskStore(),
      config.taskSyncTtlSeconds,
      undefined,
      undefined,
      config.taskForceCooldownSeconds
    ));
  app.use(
    '/api/tasks',
    createTaskRouter({
      getStore: getTaskStore,
      getSync: getTaskSync,
      // 评论：读写 Gitea 都用注入的 fetch（测试里换成假的）；
      // 写评论必须用登录者的 token，读预览时优先用登录者的、没有就回退到服务端 token
      giteaFetch: options.auth?.fetch,
      getAccessToken: auth.accessToken,
    })
  );

  /**
   * 用户故事 CSV —— 前端运行时自己去取。
   *
   * 这份文件每天都在变，OKR.md 很少变，所以它不进树、不进构建产物，
   * 由前端按 `${BASE_URL}UserStory.csv` 现场拉。服务器模式下就由这里提供。
   *
   * 文件不在就 404：前端会看到"没找到用户故事数据"，其余功能照常。
   */
  app.get('/UserStory.csv', async (_req, res) => {
    try {
      const text = await fs.readFile(config.usCsvPath, 'utf-8');
      // 带 Last-Modified：前端靠它说清"这份用户故事是哪天的"
      const st = await fs.stat(config.usCsvPath);
      res.setHeader('Last-Modified', st.mtime.toUTCString());
      res.type('text/csv; charset=utf-8').send(text);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        res.status(404).json(fail('NOT_FOUND', `找不到 ${config.usCsvPath}`));
        return;
      }
      res.status(500).json(fail('READ_ERROR', (err as Error).message));
    }
  });

  /** 错误兜底 */
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error('[unhandled]', err);
      res.status(500).json(fail('INTERNAL_ERROR', err.message));
    }
  );

  /** 托管 Vite 构建产物（默认 dist/web；冒烟测试指到 dist/smoke） */
  const indexFile = path.join(config.distWeb, 'index.html');

  /**
   * 发 `index.html` 前注入运行期的挂载前缀和部署名。
   *
   * 构建产物用相对 base（`./assets/…`），所以同一份 `dist/web` 可以挂到任意
   * 子路径：`<base href>` 让相对地址落到正确前缀，`window.__OKR_BASE__` 给
   * 前端拼接口和视图地址（见 web/runtimeBase.ts）。换路径只改 `CHASUN_BASE`，
   * 不用重新构建。
   *
   * 部署名（`window.__OKR_APP__` + `<title>`）也在这儿一起换掉：等前端拿到
   * `/api/capabilities` 再改，刷新时顶栏会先闪一下默认名「逐日」（见 web/appName.ts）。
   */
  const sendIndex = async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const html = await fs.readFile(indexFile, 'utf-8');
      res
        .type('html')
        .send(injectRuntime(html, { base: config.base, appName: config.appName }));
    } catch {
      // 没有构建产物（开发时前端由 Vite 托管）：交回后面的 404
      next();
    }
  };

  // `/` 和显式的 `/index.html` 要在 static 之前接住，否则会发出未注入的原始文件
  app.get('/', sendIndex);
  app.get('/index.html', sendIndex);

  // index:false：目录请求交给 sendIndex，别让 static 自己发 index.html
  app.use(express.static(config.distWeb, { index: false }));

  /**
   * SPA 兜底：`/okr`、`/task` 这些前端路由要回到 index.html。
   *
   * 视图写在路径上（见 web/utils/viewUrl.ts）—— 直接打开 `/task` 时静态目录里
   * 没有这个文件，不兜底就是 404。**API 不兜**：`/api/...` 的未知路径仍该是
   * JSON 404，不能变成一页 HTML。
   */
  app.get(/^(?!\/api(?:\/|$)).*/, sendIndex);

  // ── 挂载路径（`CHASUN_BASE`，默认 `/`）────────────────────────────
  //
  // 挂在子路径下时，前端产物请求的是 `/chasun/api/…`、`/chasun/assets/…`，
  // 而上面这些路由和静态目录都挂在根上 —— 所以把**整个 app 挂到前缀下**，
  // Express 自己会把前缀从 url 上削掉，里面的一切照常。
  //
  // （别改 `req.url` 手工剥：Express 会在这一层结束后把挂载路径还原回去，
  //   剥过的 url 就成了 `//api/…`，路由一条都对不上。）
  //
  // 这样 nginx（如果有）只要把 `/chasun/` **原样透传**过来，不用它自己剥前缀；
  // 没有 nginx、Express 直接听 80 端口时也成立。
  if (config.base === '/') return app;

  const outer = express();
  outer.use(config.base, app);
  // 不带前缀的请求一律 404 —— 挂在 `/chasun/` 下就不该再应 `/api/…`，
  // 否则同一个接口有两个入口，排查时容易看错。
  outer.use((_req, res) => {
    res
      .status(404)
      .type('text/plain; charset=utf-8')
      .send(`Not Found（本服务挂在 ${config.base} 下）`);
  });
  return outer;
}

