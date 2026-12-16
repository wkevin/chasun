/**
 * OKR 视图开关：`OKR_ENABLE=0` 或没有 OKR.md 时，capabilities.okrEnabled = false。
 *
 * 前端据此只显示任务表并藏掉「OKR | Task」切换。文件是否存在**每次请求现看**：
 * 服务起着的时候删掉 / 放回 OKR.md，下一次 capabilities 就跟着变。
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';

let tmpDir: string;
let mdPath: string;

const ENV_KEYS = ['OKR_ENABLE', 'MD_PATH', 'DIMENSIONS_MD', 'DATA_DIR', 'BACKUP_DIR'];

function setBaseEnv(): void {
  process.env.DATA_DIR = tmpDir;
  process.env.MD_PATH = mdPath;
  process.env.DIMENSIONS_MD = join(tmpDir, 'DIMENSIONS.md');
  process.env.BACKUP_DIR = join(tmpDir, 'backups');
  // 避免读到开发机 .env 里的 Gitea 配置
  process.env.GITEA_TOKEN = '';
  process.env.GITEA_SERVER = '';
  process.env.GITEA_REPO = '';
}

async function buildApp(): Promise<Express> {
  vi.resetModules();
  const { createApp } = await import('../app.ts');
  return createApp();
}

async function caps(app: Express) {
  const res = await request(app).get('/api/capabilities').expect(200);
  return res.body.data;
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-enable-'));
  mdPath = join(tmpDir, 'OKR.md');
});

afterAll(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('capabilities.okrEnabled', () => {
  it('有 OKR.md 且未配置 OKR_ENABLE：开启，可编辑', async () => {
    setBaseEnv();
    delete process.env.OKR_ENABLE;
    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    const data = await caps(await buildApp());
    expect(data.okrEnabled).toBe(true);
    expect(data.canEdit).toBe(true);
  });

  it('OKR_ENABLE=0：即使文件存在也关闭，且不给编辑入口', async () => {
    setBaseEnv();
    process.env.OKR_ENABLE = '0';
    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    const data = await caps(await buildApp());
    expect(data.okrEnabled).toBe(false);
    expect(data.canEdit).toBe(false);
  });

  it('OKR_ENABLE=false / off 同样关闭', async () => {
    for (const value of ['false', 'off', 'no']) {
      setBaseEnv();
      process.env.OKR_ENABLE = value;
      const data = await caps(await buildApp());
      expect(data.okrEnabled).toBe(false);
    }
  });

  it('没有 OKR.md：即使 OKR_ENABLE=1 也关闭', async () => {
    setBaseEnv();
    process.env.OKR_ENABLE = '1';
    rmSync(mdPath, { force: true });
    const data = await caps(await buildApp());
    expect(data.okrEnabled).toBe(false);
    expect(data.canEdit).toBe(false);
  });

  it('文件存在性按请求判断：删掉立刻关，放回立刻开', async () => {
    setBaseEnv();
    delete process.env.OKR_ENABLE;
    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    const app = await buildApp();
    expect((await caps(app)).okrEnabled).toBe(true);

    rmSync(mdPath);
    expect((await caps(app)).okrEnabled).toBe(false);

    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    expect((await caps(app)).okrEnabled).toBe(true);
  });

  it('没有 OKR.md 时 /api/tree 仍是 200 空树', async () => {
    setBaseEnv();
    delete process.env.OKR_ENABLE;
    rmSync(mdPath, { force: true });
    const app = await buildApp();
    const res = await request(app).get('/api/tree').expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.rootIds).toEqual([]);
  });
});
