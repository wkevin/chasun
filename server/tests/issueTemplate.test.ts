/**
 * 提单模板可配：各仓库 `.gitea/ISSUE_TEMPLATE/` 里的文件名未必一样。
 *
 * - 默认 = Gitea 约定的那两个路径；
 * - 配了别的文件名 = 用它；
 * - 配成**空串** = 没这个模板 → 前端那个入口不出现。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete process.env.OKR_DATA_DIR;
  delete process.env.OKR_ISSUE_TEMPLATE_REQ;
  delete process.env.OKR_ISSUE_TEMPLATE_BUG;
  vi.resetModules();
});

/** 导一份 config（每次都要新的模块实例，环境变量才生效） */
async function loadConfig(): Promise<{
  issueTemplateReq: string;
  issueTemplateBug: string;
}> {
  vi.resetModules();
  const { config } = await import('../config.ts');
  return { issueTemplateReq: config.issueTemplateReq, issueTemplateBug: config.issueTemplateBug };
}

describe('issue 模板路径', () => {
  it('没配：默认是 Gitea 约定的那两个', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-tpl-'));
    dirs.push(dir);
    process.env.OKR_DATA_DIR = dir;
    const c = await loadConfig();
    expect(c.issueTemplateReq).toBe('.gitea/ISSUE_TEMPLATE/feature-request.yaml');
    expect(c.issueTemplateBug).toBe('.gitea/ISSUE_TEMPLATE/bug-report.yaml');
  });

  it('配了别的文件名：用它', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-tpl-'));
    dirs.push(dir);
    process.env.OKR_DATA_DIR = dir;
    process.env.OKR_ISSUE_TEMPLATE_REQ = '.gitea/ISSUE_TEMPLATE/feature.yml';
    process.env.OKR_ISSUE_TEMPLATE_BUG = '.gitea/ISSUE_TEMPLATE/bug.yml';
    const c = await loadConfig();
    expect(c.issueTemplateReq).toBe('.gitea/ISSUE_TEMPLATE/feature.yml');
    expect(c.issueTemplateBug).toBe('.gitea/ISSUE_TEMPLATE/bug.yml');
  });

  it('配成空串 = 没有这个模板（前端把入口藏掉）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-tpl-'));
    dirs.push(dir);
    process.env.OKR_DATA_DIR = dir;
    process.env.OKR_ISSUE_TEMPLATE_BUG = '';
    const c = await loadConfig();
    expect(c.issueTemplateBug).toBe('');
    expect(c.issueTemplateReq).toBe('.gitea/ISSUE_TEMPLATE/feature-request.yaml');
  });
});
