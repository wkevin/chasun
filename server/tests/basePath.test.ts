/**
 * 挂在子路径下（`CHASUN_BASE=/chasun/`）：前缀要被剥掉才认得出路由。
 *
 * 这层是所有中间件之前的那一段剥前缀逻辑（见 app.ts 的注释），
 * 这里用 supertest 直接驱动 app，不监听端口。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { injectRuntime } from '../../shared/indexHtml.ts';

const BASE = '/chasun/';

let app: Express;

beforeAll(async () => {
  // config 在模块求值时读 process.env，所以必须先设好再动态 import
  process.env.CHASUN_BASE = BASE;
  const mod = await import('../app.ts');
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

describe('injectRuntime', () => {
  const opts = { base: '/okr/', appName: 'my-okr' };

  it('把 <base>、__OKR_BASE__、__OKR_APP__ 放在 <head> 开头', () => {
    const html = injectRuntime('<html><head><title>x</title></head><body></body></html>', opts);
    expect(html.indexOf('<base href="/okr/">')).toBeLessThan(html.indexOf('<title>'));
    expect(html).toContain('window.__OKR_BASE__="/okr/"');
    expect(html).toContain('window.__OKR_APP__="my-okr"');
  });

  it('标题在服务端就换成部署名 —— 首屏不先闪默认名', () => {
    const html = injectRuntime(
      '<html><head><title>逐日 · OKR / Task</title></head><body></body></html>',
      opts
    );
    expect(html).toContain('<title>my-okr · OKR / Task</title>');
    expect(html).not.toContain('逐日');
  });

  it('名字里带 </script> / < 也关不掉 script 标签', () => {
    const html = injectRuntime('<html><head></head><body></body></html>', {
      base: '/',
      appName: '</script><script>alert(1)</script>',
    });
    // 注入的那段 script 里不该出现原样的 `</script>`
    const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>') + 9);
    expect(script.match(/<\/script>/g)).toHaveLength(1);
    expect(html).toContain('\\u003c/script>');
  });

  it('没有 <head> 时也能用（拼在最前面）', () => {
    const html = injectRuntime('<!doctype html><body></body>', { base: '/', appName: '逐日' });
    expect(html.startsWith('<base href="/">')).toBe(true);
  });

  it('开发模式只给 appName：不注入 base，标题照样换（Vite transformIndexHtml 那条路）', () => {
    const html = injectRuntime(
      '<html><head><title>逐日 · OKR / Task</title></head><body></body></html>',
      { appName: '老虎屁股' }
    );
    expect(html).not.toContain('<base');
    expect(html).not.toContain('__OKR_BASE__');
    expect(html).toContain('window.__OKR_APP__="老虎屁股"');
    expect(html).toContain('<title>老虎屁股 · OKR / Task</title>');
  });

  it('什么都不传：原样返回', () => {
    const src = '<html><head><title>逐日 · OKR / Task</title></head><body></body></html>';
    expect(injectRuntime(src, {})).toBe(src);
  });
});
