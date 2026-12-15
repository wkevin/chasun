/**
 * 挂在子路径下（`CHASUN_BASE=/chasun/`）：前缀要被剥掉才认得出路由。
 *
 * 这层是所有中间件之前的那一段剥前缀逻辑（见 app.ts 的注释），
 * 这里用 supertest 直接驱动 app，不监听端口。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

const BASE = '/chasun/';

let app: Express;
let injectRuntimeBase: (html: string, base: string) => string;

beforeAll(async () => {
  // config 在模块求值时读 process.env，所以必须先设好再动态 import
  process.env.CHASUN_BASE = BASE;
  const mod = await import('../app.ts');
  injectRuntimeBase = mod.injectRuntimeBase;
  app = mod.createApp();
});

afterAll(() => {
  delete process.env.CHASUN_BASE;
});

describe('CHASUN_BASE=/chasun/', () => {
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

  it('缺结尾斜杠的 /chasun 跳到 /chasun/，或者直接回页面（都是对的）', async () => {
    const res = await request(app).get('/chasun');
    // 有产物时 static 发现这是个目录，补上斜杠再跳；直接回 SPA 兜底（200）也可以；没产物时是 404
    expect([200, 301, 404]).toContain(res.status);
    if (res.status === 301) expect(res.headers.location).toBe('/chasun/');
    if (res.status === 200) expect(res.text).toContain('<base href="/chasun/">');
  });

  it('index.html 注入了运行时前缀（产物是相对 base，换路径不用重新构建）', async () => {
    const res = await request(app).get('/chasun/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<base href="/chasun/">');
    expect(res.text).toContain('window.__OKR_BASE__="/chasun/"');
  });

  it('SPA 兜底和显式 /index.html 也都注入', async () => {
    for (const url of ['/chasun/task', '/chasun/index.html']) {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<base href="/chasun/">');
    }
  });
});

describe('injectRuntimeBase', () => {
  it('把 <base> 和 __OKR_BASE__ 放在 <head> 开头', () => {
    const html = injectRuntimeBase('<html><head><title>x</title></head><body></body></html>', '/okr/');
    expect(html.indexOf('<base href="/okr/">')).toBeLessThan(html.indexOf('<title>'));
    expect(html).toContain('window.__OKR_BASE__="/okr/"');
  });

  it('没有 <head> 时也能用（拼在最前面）', () => {
    const html = injectRuntimeBase('<!doctype html><body></body>', '/');
    expect(html.startsWith('<base href="/">')).toBe(true);
  });
});
