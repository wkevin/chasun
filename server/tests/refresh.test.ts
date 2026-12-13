/**
 * 「刷新页面就能拿到最新的」—— 这条契约的两头。
 *
 * 顶栏那三个刷新按钮拆成一个之后（只留「↻ OKR」重读 OKR.md，用户故事和
 * Gitea issue 靠刷新页面），这套办法能成立的前提就是**刷新页面确实刷新了**：
 *
 *   - `OKR.md`：API 一律 no-store，刷新页面一定拿到服务器此刻那份；
 *   - `UserStory.csv`：条件请求，浏览器拿本地那份来问一句"还是最新的吗"，
 *     服务器说"没变"就 304、不重传那 175KB —— 这就是"本地缓存"。
 *
 * 少了任何一头，"刷新页面 = 刷新全部"就是句空话：前者会拿到旧文件，
 * 后者会每次重下 175KB。
 */

import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tmpDir: string;

/**
 * app 必须在环境变量设好之后才 import ——
 * config.ts 在模块求值时就把路径固化了（跟 api.test.ts 一样）。
 */
const app = await (async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-refresh-test-'));
  process.env.OKR_PATH = join(tmpDir, 'OKR.md');
  process.env.BACKUP_DIR = join(tmpDir, 'backups');
  process.env.OKR_US_CSV = join(tmpDir, 'UserStory.csv');
  writeFileSync(process.env.OKR_PATH!, '# O1 目标\n\n1. 一条 KR —— @某人 #ABC-1\n');
  writeFileSync(
    process.env.OKR_US_CSV!,
    '标识,标题,标签,状态,指派给\nABC-1,做点事,Pro1.2,已完成,@某人\n'
  );
  const { createApp } = await import('../app.ts');
  return createApp();
})();

afterAll(() => {
  if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

describe('刷新页面拿到的数据', () => {
  it('GET /api/tree 不进缓存：刷新页面必须是此刻那份 OKR.md', async () => {
    const res = await request(app).get('/api/tree').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /api/capabilities 同理（"这一版是几点的"也从这儿来）', async () => {
    const res = await request(app).get('/api/capabilities').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('UserStory.csv：条件请求命中就 304，浏览器用本地那份', async () => {
    const first = await request(app).get('/UserStory.csv').expect(200);
    expect(first.headers['last-modified']).toBeTruthy();
    expect(first.text).toContain('ABC-1');

    // 浏览器拿着上次那份的修改时间来问：没变就别重传
    const revalidated = await request(app)
      .get('/UserStory.csv')
      .set('If-Modified-Since', first.headers['last-modified'])
      .expect(304);
    expect(revalidated.text ?? '').toBe('');

    // 变了就得给新的
    const stale = await request(app)
      .get('/UserStory.csv')
      .set('If-Modified-Since', new Date(0).toUTCString())
      .expect(200);
    expect(stale.text).toContain('ABC-1');
  });
});
