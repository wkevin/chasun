/**
 * 挂在子路径下（`OKR_BASE=/chasun/`）：前缀要被剥掉才认得出路由。
 *
 * 这层是所有中间件之前的那一段剥前缀逻辑（见 app.ts 的注释），
 * 这里用 supertest 直接驱动 app，不监听端口。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

const BASE = '/chasun/';

let app: Express;

beforeAll(async () => {
  // config 在模块求值时读 process.env，所以必须先设好再动态 import
  process.env.OKR_BASE = BASE;
  const { createApp } = await import('../app.ts');
  app = createApp();
});

afterAll(() => {
  delete process.env.OKR_BASE;
});

describe('OKR_BASE=/chasun/', () => {
  it('带前缀的接口走 JSON', async () => {
    const res = await request(app).get('/chasun/api/capabilities');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('带前缀的 SPA 路由回到 index.html', async () => {
    const res = await request(app).get('/chasun/task');
    // dist/web 不存在时是 404（交回后面的兜底）；有产物时是 200 的 HTML
    expect([200, 404]).toContain(res.status);
    if (res.status === 200) expect(res.headers['content-type']).toMatch(/html/);
  });

  it('不带前缀的接口一律 404 —— 同一接口不留第二个入口', async () => {
    const res = await request(app).get('/api/capabilities');
    expect(res.status).toBe(404);
  });

  it('前缀只认完整的一段：/chasunx 不算', async () => {
    const res = await request(app).get('/chasunx/api/capabilities');
    expect(res.status).toBe(404);
  });

  it('缺结尾斜杠的 /chasun 跳到 /chasun/（express.static 补的）', async () => {
    const res = await request(app).get('/chasun');
    // 有产物时 static 发现这是个目录，补上斜杠再跳；没产物时是 404
    expect([301, 404]).toContain(res.status);
    if (res.status === 301) expect(res.headers.location).toBe('/chasun/');
  });
});
