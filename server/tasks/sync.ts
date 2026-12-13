/**
 * 任务表同步：Gitea → SQLite。
 *
 * 什么时候同步：
 *   - 页面打开 / 手动点「同步」都会走 `ensure({ force })`；
 *   - 距上次成功同步不到 TTL（`OKR_TASK_SYNC_TTL`，默认 5 分钟）就直接用库里的 ——
 *     Gitea 是**别人的**服务器，不该被我们刷；
 *   - 并发请求共用同一次同步（`inflight`）：十个人同时打开页面也只问 Gitea 一遍；
 *   - 手动同步（`force`）另有冷却（`OKR_TASK_FORCE_COOLDOWN`，默认 10 秒）：
 *     连点按钮、或者脚本刷 `?refresh=1`，最多也是每 10 秒问一次 Gitea。
 *
 * 谁决定等不等：路由层。**从没同步过**（库里是空的）就等一次，不然只剩空表；
 * **缓存过期**就先返回旧数据、把同步丢到后台跑 —— issue 上千条时一次同步要翻
 * Gitea 十几页，让第一个打开页面的人干等不划算。
 *
 * 失败不致命：库里已有的任务照常显示，只是 `meta.lastSyncError` 里带着原因，
 * 页面顶部会把它说清楚 —— 「没同步上」和「本来就没有」是两回事。
 */

import { readMD } from '../storage/fileStore.ts';
import { parseMarkdown } from '../domain/parser.ts';
import { fetchAllGiteaIssues } from './gitea.ts';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';
import type { TaskMeta } from '../../shared/tasks.ts';
import type { TaskStore } from './db.ts';
import {
  buildDerivationContext,
  EMPTY_CONTEXT,
  type DerivationContext,
} from './derive.ts';

export type FetchIssues = () => Promise<{ issues: GiteaIssue[]; errors: string[] }>;
export type ReadOkr = () => Promise<string>;

export interface SyncOutcome {
  /** 这次真的去问 Gitea 了吗 */
  synced: boolean;
  /** 这次同步的问题（成功且无告警时是空串） */
  error: string;
  /** 强制同步被冷却挡下时：距离允许再次强制同步还有多少毫秒 */
  retryAfterMs?: number;
}

/** 读当前 OKR.md 并建推导索引；读不到 / 解析失败就退成空索引（不拦同步） */
export async function loadDerivationContext(
  readOkr: ReadOkr = readMD
): Promise<DerivationContext> {
  try {
    return buildDerivationContext(parseMarkdown(await readOkr()));
  } catch {
    return EMPTY_CONTEXT;
  }
}

/**
 * 同步失败后多久不再自动重试（毫秒）。
 *
 * Gitea 挂掉的时候，`last_synced_at` 不会动 —— 缓存就一直「过期」，每个请求都会
 * 又去试一次（页面还会隔一会儿自己来取一次）。那是在拿别人的服务器当靶子。
 * 失败了就歇一会儿：这一段时间里请求照常返回库里的旧数据，只是不再试。
 * 手动同步不受影响（那是人点的按钮，想试就试）。
 */
const FAILURE_BACKOFF_MS = 60_000;

export class TaskSyncService {
  private inflight: Promise<SyncOutcome> | null = null;
  /** 最近一次同步失败的时间；成功了就清掉 */
  private failedAt: number | null = null;

  constructor(
    private readonly store: TaskStore,
    private readonly ttlSeconds: number,
    private readonly fetchIssues: FetchIssues = fetchAllGiteaIssues,
    private readonly readOkr: ReadOkr = readMD,
    /** 手动同步的最小间隔（秒）：连点按钮 / 脚本刷也不会反复打 Gitea */
    private readonly forceCooldownSeconds = 10
  ) {}

  /** 距上次成功同步多久（毫秒）；从没同步过是 Infinity */
  private sinceLastSync(): number {
    const last = this.store.getMetaValue('last_synced_at');
    if (!last) return Number.POSITIVE_INFINITY;
    const ms = Date.now() - new Date(last).getTime();
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  }

  /** 同步过一次吗（库里有没有数据过） */
  hasSynced(): boolean {
    return this.sinceLastSync() !== Number.POSITIVE_INFINITY;
  }

  /** 缓存过期了吗（该去问 Gitea 了） */
  isStale(): boolean {
    return this.sinceLastSync() >= this.ttlSeconds * 1000;
  }

  /** 此刻有没有同步正在跑 */
  isSyncing(): boolean {
    return this.inflight !== null;
  }

  /**
   * 保证库里有一份够新的数据。
   *
   * @param force 忽略 TTL —— 手动「同步」按钮用。
   */
  async ensure(force = false): Promise<SyncOutcome> {
    if (this.inflight) return this.inflight;
    const since = this.sinceLastSync();
    // 强制同步也有冷却：不然按住按钮连点（或脚本刷 ?refresh=1）就是拿 Gitea 当靶子。
    // 只按**成功**同步计时 —— 上次失败时 last_synced_at 没动，重试不会被挡。
    const cooldownMs = this.forceCooldownSeconds * 1000;
    if (force && since < cooldownMs) {
      return {
        synced: false,
        error: this.store.getMetaValue('last_sync_error') ?? '',
        retryAfterMs: cooldownMs - since,
      };
    }
    if (!force && since < this.ttlSeconds * 1000) {
      return { synced: false, error: this.store.getMetaValue('last_sync_error') ?? '' };
    }
    // 刚失败过：歇一会儿，别再去问已经出问题的 Gitea
    if (
      !force &&
      this.failedAt !== null &&
      Date.now() - this.failedAt < FAILURE_BACKOFF_MS
    ) {
      return { synced: false, error: this.store.getMetaValue('last_sync_error') ?? '' };
    }
    const run = this.run().finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async run(): Promise<SyncOutcome> {
    let issues: GiteaIssue[];
    const warnings: string[] = [];
    try {
      const result = await this.fetchIssues();
      issues = result.issues;
      warnings.push(...result.errors);
    } catch (err) {
      const message = (err as Error).message;
      this.store.setMetaValue('last_sync_error', message);
      this.failedAt = Date.now();
      return { synced: false, error: message };
    }

    const ctx = await loadDerivationContext(this.readOkr);
    try {
      this.store.applySync(issues, ctx);
    } catch (err) {
      const message = `写任务表失败：${(err as Error).message}`;
      this.store.setMetaValue('last_sync_error', message);
      this.failedAt = Date.now();
      return { synced: false, error: message };
    }

    const error = warnings.join('；');
    this.store.setMetaValue('last_sync_error', error);
    this.failedAt = null;
    return { synced: true, error };
  }

  /** 给路由层拼响应用的 meta（补上 TTL / 手动同步冷却） */
  meta(): TaskMeta {
    return {
      ...this.store.getMeta(),
      ttlSeconds: this.ttlSeconds,
      forceCooldownSeconds: this.forceCooldownSeconds,
      syncing: this.isSyncing(),
    };
  }
}
