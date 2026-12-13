/**
 * 请求封装的「出错时怎么说」。
 *
 * 这里守的是一条踩过的坑：**后端 API 的 404 不该被说成「没有后端」**。
 *
 * 线上出过一次：新版前端先上线、后端还是旧的（没有单条任务接口），
 * 展开正文拿到 404 → 页面弹「找不到后端接口…改用 npm start」。
 * 那话说的是「你只开了静态服务器」，把人引向完全错误的方向。
 *
 * 判据只有一个：**回的是不是 HTML**。后端 API 的 404 都是 JSON 信封，
 * 只有静态服务器才会把 index.html 当 404 塞回来。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { request, ApiError } from './client.ts';

/** 接口前缀跟着 `import.meta.env.BASE_URL` 走（测试里是 `/`） */
const API = `${import.meta.env.BASE_URL}api`;

/** 把 fetch 换成「固定回这个响应」 */
function replyWith(body: string, init: ResponseInit): void {
  vi.stubGlobal('fetch', async () => new Response(body, init));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('404 怎么说', () => {
  it('后端回的 JSON 404：照实说接口自己的说法，别提「没有后端」', async () => {
    replyWith(
      JSON.stringify({ ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务 #60 不在本地任务表里' } }),
      { status: 404, headers: { 'content-type': 'application/json' } }
    );
    const err = (await request('GET', `${API}/tasks/60`).catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('TASK_NOT_FOUND');
    expect(err.message).toBe('任务 #60 不在本地任务表里');
    expect(err.message).not.toContain('找不到后端接口');
  });

  it('静态服务器把 index.html 当 404 塞回来：这时才说「没有后端」', async () => {
    replyWith('<!doctype html><html><body>app</body></html>', {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const err = (await request('GET', `${API}/tasks/60`).catch((e) => e)) as ApiError;
    expect(err.code).toBe('NO_BACKEND');
    expect(err.message).toContain('找不到后端接口');
  });

  it('纯文本的 404（反代的兜底页）：不冒充「没有后端」', async () => {
    replyWith('Not Found（本服务挂在 /chasun/ 下）', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
    const err = (await request('GET', `${API}/tasks/60`).catch((e) => e)) as ApiError;
    expect(err.code).toBe('BAD_RESPONSE');
    expect(err.message).not.toContain('找不到后端接口');
  });
});
