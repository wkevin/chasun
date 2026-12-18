/**
 * 任务表路由（`/api/tasks/*`）。
 *
 *   GET   /api/tasks            列表 + 元信息。**不含正文**（正文按需取下面那条）。
 *                               缓存过期时同步在后台跑，不让第一个打开页面的人干等；
 *                               `?refresh=1` 无视缓存立即同步（页面上的「同步」按钮走它）
 *   GET   /api/tasks/:number    单条任务（**含正文**）—— 展开详情时取
 *   GET   /api/tasks/:number/last-comment   这条 issue 的**最后一条**评论
 *                                       （只给评论框的「最新」预览用；不拉列表）
 *   POST  /api/tasks/sync       强制同步（脚本 / curl 用；只读模式下会被全局闸门 403）
 *   PATCH /api/tasks/:number    改本地字段（优先级 / 难度 / 状态 / 产品 / 备注 / 扩展字段）
 *   POST  /api/tasks/:number/comments   往这条 issue 上写一条评论（**要登录**，
 *                                       用登录者自己的 Gitea token 写，作者就是他本人）
 *
 * 评论**不拉列表**：没有「列出全部评论」的接口。详情里只为预览取最后一条
 * （尾部一页、最多 3 条，见 gitea.ts），并且只在本地同步过的编号上去取、同一个
 * （token, 编号）60 秒内只问一次（见 lastCommentCache.ts）；`TASK_COMMENT_PREVIEW=0`
 * 可以整体关掉，关掉后这条路径完全不读 Gitea。要看完整评论去 Gitea 看。
 *
 * 为什么「同步」是 GET：服务器只读（`READONLY=1`）时所有 POST/PATCH 都被闸门挡掉，
 * 但「把 Gitea 上最新的状态拉到本地库」这件事不该因此做不了 —— 它是**刷新缓存**，
 * 不是用户写操作。数据库写盘由服务端自己负责，客户端改不了它。
 */

import express from 'express';
import { z } from 'zod';
import type { TaskStore } from './db.ts';
import { TaskNotFoundError, TaskValidationError } from './db.ts';
import type { TaskSyncService } from './sync.ts';
import { loadDerivationContext, type ReadOkr } from './sync.ts';
import {
  GiteaApiError,
  fetchLastIssueComment,
  postIssueComment,
} from './gitea.ts';
import { createLastCommentCache, tokenCacheKey } from './lastCommentCache.ts';
import { isSameOrigin } from '../auth/index.ts';
import { config } from '../config.ts';
import {
  TASK_DIFFICULTIES,
  TASK_PRIORITIES,
  TASK_WORKFLOW_STATUSES,
} from '../../shared/tasks.ts';

type FetchLike = typeof fetch;

export interface TaskRouterDeps {
  /** 惰性取库：没人访问 /api/tasks 就不该在项目目录里凭空建一个 tasks.db */
  getStore: () => TaskStore;
  getSync: () => TaskSyncService;
  /** 读 OKR.md（校验手工填的产品代码、给「关联 OKR」列） */
  readOkr?: ReadOkr;
  /** 写 Gitea 评论用的 fetch（测试注入假 Gitea；不传就是真的） */
  giteaFetch?: FetchLike;
  /**
   * 取当前登录者的 Gitea access token（没登录 / 会话失效 = null）。
   *
   * 是异步的：access token 快过期时会先用 refresh token 续一次（见
   * auth/index.ts 的 accessToken）。`forceRefresh` = 「上游已经回了 401，
   * 强制换一对新的再试」。
   */
  getAccessToken?: (
    req: express.Request,
    opts?: { forceRefresh?: boolean }
  ) => Promise<string | null>;
}

/** 评论正文：不能空、不能光是空白，也不能长到把 issue 刷爆 */
const CommentSchema = z.object({
  body: z.string().trim().min(1, '评论不能为空').max(20000, '评论太长（最多 2 万字）'),
});

/**
 * 本地字段的校验。
 *
 * `auto` = 撤掉人工值、回到自动推导；`null`（优先级 / 难度）= 明确清空。
 * 状态**不能设成 `closed`** —— 关闭以 Gitea 为准，要关就去 Gitea 关。
 *
 * `dimensions` 由人在表里勾选，没有「自动」这一档：维度 key → 路径数组，
 * `[]` = 清空该维度。key 和路径都必须在 OKR.md 的 `# dimensions` 段里登记过。
 * `production` 是旧入口，等价于 `dimensions.productions`。
 */
const PatchTaskSchema = z
  .object({
    status: z.union([z.enum([...TASK_WORKFLOW_STATUSES]), z.literal('auto')]).optional(),
    priority: z
      .union([z.enum([...TASK_PRIORITIES]), z.literal('auto'), z.null()])
      .optional(),
    difficulty: z
      .union([z.enum([...TASK_DIFFICULTIES]), z.literal('auto'), z.null()])
      .optional(),
    dimensions: z
      .record(
        z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,31}$/, '维度 key 不合法'),
        z.array(z.string().trim().min(1).max(64)).max(50)
      )
      .optional(),
    production: z.array(z.string().trim().min(1).max(24)).max(20).optional(),
    note: z.string().max(4000).optional(),
    extra: z.record(z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: '请求体为空' });

export function createTaskRouter(deps: TaskRouterDeps): express.Router {
  const router = express.Router();

  const fail = (code: string, message: string) => ({ ok: false, error: { code, message } });

  /** 「最后一条评论」的服务端缓存（每个 app 一份，见 lastCommentCache.ts） */
  const lastComments = createLastCommentCache();

  /**
   * 登录者 token 的请求失败。
   *
   * `retriedWithNewToken` 区分两种 401：
   *   - `false`：根本没换成新 token（老会话没有 refresh token / 续期被拒）；
   *   - `true`：已经续过一次、用新 token 重试仍然 401。
   * 读预览只在**前者**回退服务端 token —— 后者说明 Gitea 对这个登录本身仍回 401，
   * 再拿服务端 token 试会把「该重新登录」和「服务端配置坏了」混在一起。
   */
  class UserTokenRequestError extends GiteaApiError {
    constructor(
      original: GiteaApiError,
      readonly retriedWithNewToken: boolean
    ) {
      super(original.status, original.message);
      this.name = 'UserTokenRequestError';
    }
  }

  /**
   * 用登录者的 token 调 Gitea；上游回 401 就强制续一次再试。
   *
   * 正常路径上 token 已经按过期时间续过了（见 auth/index.ts 的 accessToken），
   * 这里是兜底：Gitea 没给 `expires_in`、两边时钟有偏差、或者 token 被提前吊销。
   * 续期成功就带着新 token 重试一次；续不了就抛 `UserTokenRequestError`（带着
   * 原始状态码），由路由决定要不要回退 / 怎么提示。
   */
  const withUserToken = async <T>(
    req: express.Request,
    token: string,
    run: (token: string) => Promise<T>
  ): Promise<T> => {
    try {
      return await run(token);
    } catch (err) {
      if (!(err instanceof GiteaApiError) || err.status !== 401) throw err;
      const renewed = (await deps.getAccessToken?.(req, { forceRefresh: true })) ?? null;
      if (!renewed || renewed === token) {
        throw new UserTokenRequestError(err, false);
      }
      try {
        return await run(renewed);
      } catch (retryErr) {
        if (retryErr instanceof GiteaApiError && retryErr.status === 401) {
          throw new UserTokenRequestError(retryErr, true);
        }
        throw retryErr;
      }
    }
  };

  /** `:number` 不是正整数就回 400，返回 null；是就返回那个数 */
  const parseNumber = (raw: string, res: express.Response): number | null => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      res.status(400).json(fail('INVALID_NUMBER', '任务编号必须是正整数'));
      return null;
    }
    return n;
  };

  router.get('/', async (req, res) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const sync = deps.getSync();
      if (force) {
        // 手动同步：等它跑完（用户主动点的，等一下是合理的）。
        // 冷却中的按老规矩回 429 —— 前端据此把按钮置灰、倒计时。
        const outcome = await sync.ensure(true);
        if (outcome.retryAfterMs !== undefined) {
          const seconds = Math.ceil(outcome.retryAfterMs / 1000);
          res
            .status(429)
            .set('Retry-After', String(seconds))
            .json(fail('TASK_SYNC_COOLDOWN', `刚同步过，${seconds} 秒后才能再同步`));
          return;
        }
      } else if (!sync.hasSynced()) {
        // 从没同步过：库里是空的，不等就只剩一张空表。
        await sync.ensure(false);
      } else if (sync.isStale()) {
        // 缓存过期：**不等**。先把库里的旧数据返回，同步丢到后台跑。
        // issue 上千条时一次同步要翻 Gitea 十几页，让第一个打开页面的人干等不划算。
        // 页面看到 `meta.syncing` 会自己再来取一次（见 web/store/taskStore.ts）。
        void sync.ensure(false).catch(() => {});
      }
      res.json({
        ok: true,
        data: { tasks: deps.getStore().list(), meta: sync.meta() },
      });
    } catch (err) {
      res.status(500).json(fail('TASK_READ_ERROR', (err as Error).message));
    }
  });

  /**
   * 单条任务（**含正文**）。
   *
   * 列表不带正文（正文平均几百字符，上千条就是几百 KB）；展开一行要看到正文时
   * 来这里取一条。
   */
  router.get('/:number', (req, res) => {
    const number = parseNumber(req.params.number, res);
    if (number === null) return;
    try {
      const task = deps.getStore().get(number);
      if (!task) {
        res.status(404).json(fail('TASK_NOT_FOUND', `任务 #${number} 不在本地任务表里`));
        return;
      }
      res.json({ ok: true, data: { task } });
    } catch (err) {
      res.status(500).json(fail('TASK_READ_ERROR', (err as Error).message));
    }
  });

  /**
   * 这条 issue 的最后一条评论（**只给评论框的「最新」预览用**）。
   *
   * 不是评论列表：只取尾部一页、最多 3 条，挑最后一条有正文的。
   * **不登录也能读**（评论本来就是可读的）：登录了优先用登录者自己的 token，跟写评论
   * 同一套权限；本人 token 失效且无法续期时，读会回退到服务端 token（写不会）；
   * 没登录直接用服务端 token。只读模式（`READONLY=1`）下 GET 照常放行。
   *
   * 上游是**别人的 Gitea**，所以这里挡四道：
   *   - 总开关关掉（`TASK_COMMENT_PREVIEW=0`）就直接 404 —— 一个字节都不去 Gitea 取；
   *   - 本地同步是全量的 —— 表里没有的编号直接 404，不让任意编号都变成一次上游
   *     请求（还没同步过时不挡：那时本地什么都不知道，交给 Gitea 判定）；
   *   - 同一个（token, 编号）60 秒内只问一次，并发请求合并（lastCommentCache.ts）；
   *   - 出错不缓存 —— 401 / 403 / 5xx 之后用户重试还能再问。
   */
  router.get('/:number/last-comment', async (req, res) => {
    const number = parseNumber(req.params.number, res);
    if (number === null) return;

    // 总开关：关掉时连 token 都不看，保证这条路径完全不碰 Gitea
    if (!config.commentPreviewEnabled) {
      res
        .status(404)
        .json(
          fail('COMMENT_PREVIEW_DISABLED', '服务器关掉了评论预览（TASK_COMMENT_PREVIEW=0）')
        );
      return;
    }

    const userToken = (await deps.getAccessToken?.(req)) ?? null;
    const serverToken = config.giteaToken || null;
    const token = userToken || serverToken;
    if (!token) {
      res
        .status(400)
        .json(fail('GITEA_NO_TOKEN', '服务器没配 GITEA_TOKEN，读不到评论'));
      return;
    }

    let knownComments = 0;
    let taskExists = false;
    /** 本地同步过 = 本地这份是全量（含已关闭的）；没同步过就什么都不知道 */
    let storeKnowsAll = false;
    try {
      // 本地同步来的评论数只用来定位尾部页（通常省掉一次探测请求）；
      // 读不到也不影响：从第 1 页开始，Gitea 的总数头会把页号校正过来。
      const task = deps.getStore().get(number);
      knownComments = task?.comments ?? 0;
      taskExists = task !== null;
      storeKnowsAll = deps.getSync().hasSynced();
    } catch {
      // 库读不了就不在这里挡，交给 Gitea 判定
    }

    if (storeKnowsAll && !taskExists) {
      res.status(404).json(fail('TASK_NOT_FOUND', `任务 #${number} 不在本地任务表里`));
      return;
    }

    // token 的身份进缓存 key：不同 token 看到的评论可能不同（权限），不能串
    const readWith = (tok: string) => {
      const key = `${tokenCacheKey(tok)}:${number}`;
      const cached = lastComments.peek(key);
      if (cached !== undefined) return Promise.resolve(cached);
      return lastComments.load(key, number, () =>
        fetchLastIssueComment(number, tok, knownComments, deps.giteaFetch)
      );
    };

    // 最后这次请求实际用的是不是登录者的 token：决定 401 该翻译成
    // 「请重新登录」还是「服务端 token 配置有问题」。
    let usedUserToken = userToken !== null;
    try {
      // 登录者的 token 被上游回 401：强制续一次再试。匿名用的是服务端 token，
      // 没有「续期」这回事（它过期是部署配置问题，重试也一样）。
      let comment: Awaited<ReturnType<typeof readWith>>;
      if (userToken) {
        try {
          comment = await withUserToken(req, userToken, readWith);
        } catch (err) {
          // 本人 token 彻底不能用（升级前的老会话没有 refresh token，或续期被拒）：
          // 读预览本来就允许匿名、匿名走的是服务端 token，所以这里**只对读**回退一次，
          // 不让「登录坏了」连累一个本来能看的提示。写评论不做这种回退 ——
          // 那就变成拿管理员身份替用户发言了。
          if (
            !(err instanceof UserTokenRequestError) ||
            err.retriedWithNewToken ||
            err.status !== 401 ||
            !serverToken ||
            serverToken === userToken
          ) {
            throw err;
          }
          usedUserToken = false;
          comment = await readWith(serverToken);
        }
      } else {
        usedUserToken = false;
        comment = await readWith(token);
      }
      res.json({ ok: true, data: { comment } });
    } catch (err) {
      if (err instanceof GiteaApiError) {
        if (err.status === 401) {
          // 登录者的 token 过期 → 让他重新登录；服务端 token 被拒 → 是部署配置问题
          if (usedUserToken) {
            res
              .status(401)
              .json(fail('AUTH_EXPIRED', `Gitea 不认这个登录了，请重新登录（${err.message}）`));
          } else {
            res
              .status(502)
              .json(fail('GITEA_UPSTREAM', `服务端的 Gitea token 被拒绝（${err.message}）`));
          }
          return;
        }
        if (err.status === 403) {
          res.status(403).json(fail('GITEA_FORBIDDEN', `Gitea 不让读：${err.message}`));
          return;
        }
        if (err.status === 404) {
          res.status(404).json(fail('ISSUE_NOT_FOUND', `Gitea 上没有这条 issue（${err.message}）`));
          return;
        }
      }
      res.status(502).json(fail('GITEA_UPSTREAM', (err as Error).message));
    }
  });

  router.post('/sync', async (_req, res) => {
    try {
      const sync = deps.getSync();
      const outcome = await sync.ensure(true);
      if (outcome.retryAfterMs !== undefined) {
        const seconds = Math.ceil(outcome.retryAfterMs / 1000);
        res
          .status(429)
          .set('Retry-After', String(seconds))
          .json(fail('TASK_SYNC_COOLDOWN', `刚同步过，${seconds} 秒后才能再同步`));
        return;
      }
      res.json({
        ok: true,
        data: {
          tasks: deps.getStore().list(),
          meta: sync.meta(),
          synced: outcome.synced,
        },
      });
    } catch (err) {
      res.status(500).json(fail('TASK_SYNC_ERROR', (err as Error).message));
    }
  });

  router.patch('/:number', async (req, res) => {
    const number = parseNumber(req.params.number, res);
    if (number === null) return;
    try {
      const body = PatchTaskSchema.parse(req.body);
      // 现读 OKR.md：产品代码要对着当前的 `# Production` 段校验
      const ctx = await loadDerivationContext(deps.readOkr);
      const task = deps.getStore().patch(number, body, ctx);
      res.json({ ok: true, data: { task, meta: deps.getSync().meta() } });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res
          .status(400)
          .json(fail('INVALID_BODY', err.issues[0]?.message ?? '参数不合法'));
        return;
      }
      if (err instanceof TaskNotFoundError) {
        res.status(404).json(fail('TASK_NOT_FOUND', err.message));
        return;
      }
      if (err instanceof TaskValidationError) {
        res.status(400).json(fail('INVALID_TASK', err.message));
        return;
      }
      res.status(500).json(fail('INTERNAL_ERROR', (err as Error).message));
    }
  });

  /**
   * 往这条 issue 上写一条评论。
   *
   * **要登录**：没登录 401。写了之后**立刻落到 Gitea**，不是先存本地 —— 评论是
   * 别人的服务器上的事实，本地再存一份只会在下次同步时对不上。
   */
  router.post('/:number/comments', async (req, res) => {
    const number = parseNumber(req.params.number, res);
    if (number === null) return;

    if (!req.auth) {
      res.status(401).json(fail('AUTH_REQUIRED', '评论前请先登录（顶栏最右端）'));
      return;
    }
    const token = (await deps.getAccessToken?.(req)) ?? null;
    if (!token) {
      res.status(401).json(fail('AUTH_REQUIRED', '登录已经失效，请重新登录'));
      return;
    }
    if (!isSameOrigin(req)) {
      res.status(403).json(fail('CSRF_REJECTED', '这个请求不是从本站发起的'));
      return;
    }

    const parsed = CommentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(fail('INVALID_BODY', parsed.error.issues[0]?.message ?? '参数不合法'));
      return;
    }

    try {
      const comment = await withUserToken(req, token, (tok) =>
        postIssueComment(number, parsed.data.body, tok, deps.giteaFetch)
      );
      // 刚发的这条就是最后一条：预览缓存里这个编号的旧结果全部作废
      lastComments.forgetNumber(number);
      res.status(201).json({ ok: true, data: { comment } });
    } catch (err) {
      if (err instanceof GiteaApiError) {
        // Gitea 不认这个 token 了（被吊销 / 过期）：让用户重新登录
        if (err.status === 401) {
          res
            .status(401)
            .json(fail('AUTH_EXPIRED', `Gitea 不认这个登录了，请重新登录（${err.message}）`));
          return;
        }
        // 登录的人在这个仓库上没有写评论的权限
        if (err.status === 403) {
          res.status(403).json(fail('GITEA_FORBIDDEN', `Gitea 不让写：${err.message}`));
          return;
        }
        if (err.status === 404) {
          res.status(404).json(fail('ISSUE_NOT_FOUND', `Gitea 上没有这条 issue（${err.message}）`));
          return;
        }
        if (err.status === 422) {
          res.status(400).json(fail('INVALID_BODY', `Gitea 嫌这条评论有问题：${err.message}`));
          return;
        }
      }
      res.status(502).json(fail('GITEA_UPSTREAM', (err as Error).message));
    }
  });

  return router;
}
