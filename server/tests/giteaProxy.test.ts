/**
 * `/api/gitea-issues` 后端代取接口。
 *
 * 需要 token 的仓库（私有 / 鉴权）由后端在服务端带 `Authorization` 去取，
 * token 不落客户端。这里用 mock 的全局 fetch 钉住两件事：
 *   1. 请求确实带着 `token <值>` 头、拼到了正确的 URL；
 *   2. `X-Total-Count` 原样透传给前端（前端靠它知道翻几页）。
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dirname, 'fixtures', 'OKR.original.md');

let tmpDir: string;

function bootstrap() {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-gitea-test-'));
  process.env.OKR_PATH = join(tmpDir, 'OKR.md');
  process.env.BACKUP_DIR = join(tmpDir, 'backups');
  process.env.OKR_GITEA_TOKEN = 'secret-token';
  process.env.OKR_GITEA_SERVER = 'http://gitea.example/api/v1';
  process.env.OKR_GITEA_REPO = 'owner/repo';
}

const app = await (async () => {
  bootstrap();
  copyFileSync(FIXTURE, process.env.OKR_PATH!);
  const { createApp } = await import('../app.ts');
  return createApp();
})();

afterAll(() => {
  delete process.env.OKR_GITEA_TOKEN;
  if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

describe('GET /api/gitea-issues', () => {
  it('带 Authorization 头去取，并把 X-Total-Count 透传回来', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Map([['x-total-count', '150']]) as unknown as Headers,
      text: async () =>
        JSON.stringify([{ number: 1, title: '对齐', state: 'open' }]),
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await request(app).get('/api/gitea-issues?page=2').expect(200);
      expect(res.headers['x-total-count']).toBe('150');
      expect(res.body).toEqual([{ number: 1, title: '对齐', state: 'open' }]);

      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toBe(
        'http://gitea.example/api/v1/repos/owner/repo/issues?state=all&type=issues&limit=100&page=2'
      );
      expect((init as RequestInit).headers).toEqual({
        Authorization: 'token secret-token',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Gitea 返回错误时回 502，不把上游错误吞掉', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401 })
    );
    try {
      const res = await request(app).get('/api/gitea-issues').expect(502);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe('GITEA_UPSTREAM');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
