/**
 * 「最后一条评论」的服务端缓存。
 *
 * 预览的调用节奏由人决定（展开详情、刷新页面、几个人同时看同一张表），但上游是
 * **别人的 Gitea**。前端那层 30 分钟缓存只在一个标签页里有效：刷新就没了，几个
 * 人各刷一次就是几次上游请求；匿名还能用服务端的 token 代取，等于开了一个透传口。
 * 所以服务端再挡一层：
 *
 *   - TTL 内同一个 key 只问 Gitea 一次（`null` 也缓存 —— 「确实没有评论」也是答案）；
 *   - 同一个 key 的并发请求合并成一个：第一个还在路上时，后面的等它的结果；
 *   - **出错不缓存**：401 / 403 / 5xx 要能让用户重试，不能被缓存放大成「一直坏」；
 *   - key 里带 token 的身份（见 `tokenCacheKey`）：登录者用自己的 token 看到的东西
 *     取决于他的权限，不能把服务端 token 取到的结果回给他（反过来也一样）。
 *
 * 只是提示，所以宁可旧 60 秒，也不为一条预览去翻 Gitea。
 */

import { createHash } from 'node:crypto';
import type { GiteaComment } from './gitea.ts';

/** 缓存多久。60 秒足够挡住「刷新页面 / 几个人同时展开」，又不会让预览明显过期。 */
const DEFAULT_TTL_MS = 60_000;

/** 条目上限：有人拿编号扫描时，至少别让这张表无限长（超了先扫过期项）。 */
const MAX_ENTRIES = 500;

interface Entry {
  /** 哪个 issue（`forgetNumber` 按它清） */
  number: number;
  /** `null` = 取过、确实没有评论 */
  comment: GiteaComment | null;
  /** 写进来的时刻（`now()`） */
  at: number;
}

export interface LastCommentCache {
  /** 命中且未过期才返回；`undefined` = 没取过 / 已过期（`null` 是有效答案） */
  peek(key: string): GiteaComment | null | undefined;
  /** 未命中就调 `loader`；同 key 并发合并；失败不写缓存 */
  load(
    key: string,
    number: number,
    loader: () => Promise<GiteaComment | null>
  ): Promise<GiteaComment | null>;
  /** 某个 issue 有新评论了：所有 token 维度下这个编号的缓存都作废 */
  forgetNumber(number: number): void;
  /** 当前条目数（测试 / 观察用） */
  size(): number;
}

/**
 * token → 缓存 key 的一段。
 *
 * 不能把 token 明文当 key：它会一直躺在内存里，出错时还可能被打进日志。摘要够用 ——
 * 同一 token 稳定映射到同一段，不同 token 撞上的概率可以忽略。
 */
export function tokenCacheKey(token: string): string {
  return createHash('sha256').update(token).digest('base64url').slice(0, 16);
}

export function createLastCommentCache(
  options: { ttlMs?: number; now?: () => number } = {}
): LastCommentCache {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<GiteaComment | null>>();

  const fresh = (entry: Entry | undefined): entry is Entry =>
    entry !== undefined && now() - entry.at < ttlMs;

  /** 把过期项扫掉（只在超过上限时跑，平时靠 peek 顺手删） */
  const sweep = (): void => {
    for (const [key, entry] of entries) {
      if (!fresh(entry)) entries.delete(key);
    }
  };

  const peek = (key: string): GiteaComment | null | undefined => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (!fresh(entry)) {
      entries.delete(key);
      return undefined;
    }
    return entry.comment;
  };

  const load = (
    key: string,
    number: number,
    loader: () => Promise<GiteaComment | null>
  ): Promise<GiteaComment | null> => {
    // 命中就不必进 loader —— 调用方忘了先 peek 也不会多打一次上游
    const cached = peek(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const running = inFlight.get(key);
    if (running) return running;

    const task = (async () => {
      try {
        const comment = await loader();
        entries.set(key, { number, comment, at: now() });
        if (entries.size > MAX_ENTRIES) sweep();
        return comment;
      } finally {
        // 失败也要摘掉，否则一次超时会让后面 60 秒内的人一直等同一个失败的 Promise
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, task);
    return task;
  };

  return {
    peek,
    load,

    forgetNumber(number) {
      for (const [key, entry] of entries) {
        if (entry.number === number) entries.delete(key);
      }
    },

    size() {
      return entries.size;
    },
  };
}
