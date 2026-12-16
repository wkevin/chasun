/**
 * 文档加载：OKR.md 的树 + 独立的 DIMENSIONS.md。
 *
 * 守三件事：
 *   1. 独立维度文件存在时，以它为准（忽略 OKR.md 里内嵌的旧段）；
 *   2. 不存在时退回 OKR.md 的 `# dimensions`（老部署兼容）；
 *   3. 没有 OKR.md 时是空文档，不抛错（只用任务表的部署）。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';

let tmpDir: string;
let mdPath: string;
let dimsPath: string;
let readTree: typeof import('../domain/document.ts').readTree;
let attachDimensions: typeof import('../domain/document.ts').attachDimensions;
let parseMarkdown: typeof import('../domain/parser.ts').parseMarkdown;
let app: Express;

const OKR_WITH_DIMS = `# dimensions

## teams
### inline-team

---

# O1 目标

1. 一条 KR
`;

// 独立文件的一级标题就是 key（不再需要 `# dimensions` 包裹）
const DIMENSIONS_FILE = `# region

## A
`;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-dims-file-'));
  mdPath = join(tmpDir, 'OKR.md');
  dimsPath = join(tmpDir, 'DIMENSIONS.md');
  process.env.DATA_DIR = tmpDir;
  process.env.MD_PATH = mdPath;
  process.env.DIMENSIONS_MD = dimsPath;
  const document = await import('../domain/document.ts');
  readTree = document.readTree;
  attachDimensions = document.attachDimensions;
  parseMarkdown = (await import('../domain/parser.ts')).parseMarkdown;
  app = (await import('../app.ts')).createApp();
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('readTree', () => {
  it('DIMENSIONS.md 存在时覆盖 OKR.md 内嵌段', async () => {
    writeFileSync(mdPath, OKR_WITH_DIMS);
    writeFileSync(dimsPath, DIMENSIONS_FILE);
    const tree = await readTree();
    expect(tree.dimensions.map((d) => d.key)).toEqual(['region']);
    // OKR 树本身照常解析，preamble 原样保留
    expect(Object.keys(tree.nodes)).toHaveLength(1);
    expect(tree.preamble).toContain('# dimensions');
  });

  it('DIMENSIONS.md 不存在时退回 OKR.md 内嵌段', async () => {
    rmSync(dimsPath, { force: true });
    writeFileSync(mdPath, OKR_WITH_DIMS);
    const tree = await readTree();
    expect(tree.dimensions.map((d) => d.key)).toEqual(['teams']);
  });

  it('OKR.md 不存在时返回空树；维度文件仍能加载', async () => {
    rmSync(mdPath, { force: true });
    writeFileSync(dimsPath, DIMENSIONS_FILE);
    const tree = await readTree();
    expect(tree.rootIds).toEqual([]);
    expect(tree.dimensions.map((d) => d.key)).toEqual(['region']);
  });
});

describe('attachDimensions', () => {
  it('给已 parse 的树补上独立维度（写操作响应复用）', async () => {
    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    writeFileSync(dimsPath, DIMENSIONS_FILE);
    const tree = await attachDimensions(parseMarkdown('# O1 目标\n\n1. KR\n'));
    expect(tree.dimensions.map((d) => d.key)).toEqual(['region']);
  });
});

describe('写操作', () => {
  it('响应里的 tree 带独立维度，且维度不会被写回 OKR.md', async () => {
    writeFileSync(mdPath, '# O1 目标\n\n1. KR\n');
    writeFileSync(dimsPath, DIMENSIONS_FILE);

    const before = await request(app).get('/api/tree').expect(200);
    const nodeId = before.body.data.rootIds[0] as string;

    const res = await request(app)
      .patch(`/api/node/${nodeId}`)
      .send({ title: '改过的目标' })
      .expect(200);

    expect(res.body.data.tree.dimensions.map((d: { key: string }) => d.key)).toEqual([
      'region',
    ]);
    const okrText = readFileSync(mdPath, 'utf-8');
    expect(okrText).toContain('改过的目标');
    expect(okrText).not.toContain('## region');
  });
});
