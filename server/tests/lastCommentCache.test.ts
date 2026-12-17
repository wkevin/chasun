/**
 * 「最后一条评论」的服务端缓存（lastCommentCache.ts）。
 *
 * 这里只钉最要紧的四条：
 *   - TTL 内只取一次，`null`（确实没有评论）也是有效答案；
 *   - 同一个 key 的并发请求合并成一个；
 *   - 出错**不缓存**，重试还能再问；
 *   - 写完评论能按编号作废（任何 token 维度下的那份）。
 *
 * 时钟是注入的，不睡真的 60 秒。
 */

import { describe, it, expect } from 'vitest';
import { createLastCommentCache, tokenCacheKey } from '../tasks/lastCommentCache.ts';
import type { GiteaComment } from '../tasks/gitea.ts';

const comment = (id: number): GiteaComment => ({
  id,
  author: `人${id}`,
  avatarUrl: '',
  body: `第 ${id} 条`,
  createdAt: '2026-12-17T08:00:00+08:00',
  updatedAt: '2026-12-17T08:00:00+08:00',
  htmlUrl: `http://gitea/issue/5#comment-${id}`,
});

function clock(start = 1_000_000) {
  let at = start;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe('createLastCommentCache', () => {
  it('TTL 内只取一次：第二次直接命中，连 loader 都不调', async () => {
    const time = clock();
    const cache = createLastCommentCache({ ttlMs: 60_000, now: time.now });
    let calls = 0;
    const loader = async () => {
      calls++;
      return comment(1);
    };

    const first = await cache.load('k', 5, loader);
    const second = await cache.load('k', 5, loader);

    expect(first).toMatchObject({ id: 1 });
    expect(second).toMatchObject({ id: 1 });
    expect(calls).toBe(1);
    expect(cache.peek('k')).toMatchObject({ id: 1 });
  });

  it('过期后重新取（过期的那一刻起就算过期）', async () => {
    const time = clock();
    const cache = createLastCommentCache({ ttlMs: 60_000, now: time.now });
    let calls = 0;
    const loader = async () => {
      calls++;
      return comment(calls);
    };

    await cache.load('k', 5, loader);
    time.advance(59_999);
    expect(cache.peek('k')).toMatchObject({ id: 1 });
    time.advance(1);
    expect(cache.peek('k')).toBeUndefined();

    await cache.load('k', 5, loader);
    expect(calls).toBe(2);
  });

  it('`null`（确实没有评论）也是有效答案，TTL 内不再问', async () => {
    const time = clock();
    const cache = createLastCommentCache({ ttlMs: 60_000, now: time.now });
    let calls = 0;
    const loader = async () => {
      calls++;
      return null;
    };

    expect(await cache.load('k', 5, loader)).toBeNull();
    expect(cache.peek('k')).toBeNull();
    expect(await cache.load('k', 5, loader)).toBeNull();
    expect(calls).toBe(1);
  });

  it('同一个 key 的并发请求合并成一个', async () => {
    const cache = createLastCommentCache({ now: clock().now });
    let calls = 0;
    let release!: (c: GiteaComment) => void;
    const loader = () => {
      calls++;
      return new Promise<GiteaComment>((resolve) => {
        release = resolve;
      });
    };

    const a = cache.load('k', 5, loader);
    const b = cache.load('k', 5, loader);
    expect(calls).toBe(1);
    release(comment(7));
    expect(await a).toMatchObject({ id: 7 });
    expect(await b).toMatchObject({ id: 7 });
  });

  it('出错不缓存：失败之后重试还能再问', async () => {
    const cache = createLastCommentCache({ now: clock().now });
    let calls = 0;
    const loader = async () => {
      calls++;
      if (calls === 1) throw new Error('Gitea 挂了');
      return comment(2);
    };

    await expect(cache.load('k', 5, loader)).rejects.toThrow('Gitea 挂了');
    expect(cache.peek('k')).toBeUndefined();
    expect(await cache.load('k', 5, loader)).toMatchObject({ id: 2 });
    expect(calls).toBe(2);
  });

  it('forgetNumber 按编号作废（所有 token 维度）', async () => {
    const cache = createLastCommentCache({ now: clock().now });
    await cache.load('tokenA:5', 5, async () => comment(1));
    await cache.load('tokenB:5', 5, async () => comment(1));
    await cache.load('tokenA:6', 6, async () => comment(2));
    expect(cache.size()).toBe(3);

    cache.forgetNumber(5);

    expect(cache.peek('tokenA:5')).toBeUndefined();
    expect(cache.peek('tokenB:5')).toBeUndefined();
    expect(cache.peek('tokenA:6')).toMatchObject({ id: 2 });
  });

  it('tokenCacheKey：同一个 token 稳定，不同的不撞（且不是明文）', () => {
    const a = tokenCacheKey('admin-token');
    expect(a).toBe(tokenCacheKey('admin-token'));
    expect(a).not.toBe(tokenCacheKey('at-dev1'));
    expect(a).not.toContain('admin-token');
    expect(a.length).toBeLessThanOrEqual(16);
  });
});
