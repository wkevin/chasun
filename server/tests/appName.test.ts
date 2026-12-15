/**
 * 部署名（顶栏品牌位）：APP_NAME / 数据根 package.json 的 name / 默认「逐日」。
 *
 * config 在模块求值时就固化，所以带 DATA_DIR 的用例都走「设环境 → resetModules
 * → 动态 import」那一套（跟 dataDir.test.ts 同口径）。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dirs: string[] = [];
const makeDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'okr-appname-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete process.env.DATA_DIR;
  delete process.env.APP_NAME;
  vi.resetModules();
});

describe('appNameFromPackage：认什么样的名字', () => {
  it('普通包名 / scoped 包名原样返回（去首尾空白）', async () => {
    const { appNameFromPackage } = await import('../config.ts');
    expect(appNameFromPackage({ name: 'my-okr' })).toBe('my-okr');
    expect(appNameFromPackage({ name: '  @acme/okrs  ' })).toBe('@acme/okrs');
    expect(appNameFromPackage({ name: 'a.b_c-1' })).toBe('a.b_c-1');
  });

  it('中文品牌名也认（不按 npm 包名的口径卡）', async () => {
    const { appNameFromPackage } = await import('../config.ts');
    expect(appNameFromPackage({ name: '逐日研发管理' })).toBe('逐日研发管理');
    expect(appNameFromPackage({ name: '  逐日研发管理  ' })).toBe('逐日研发管理');
    expect(appNameFromPackage({ name: '逐日 研发' })).toBe('逐日 研发');
  });

  it('控制字符（换行 / 制表符）去掉，标题不会被截断', async () => {
    const { appNameFromPackage } = await import('../config.ts');
    expect(appNameFromPackage({ name: '逐日\n研发\t管理' })).toBe('逐日研发管理');
  });

  it('超长的截到 60 字', async () => {
    const { appNameFromPackage } = await import('../config.ts');
    expect(appNameFromPackage({ name: '逐'.repeat(61) })).toBe('逐'.repeat(60));
  });

  it('不是字符串 / 没有 name 字段 / 空名字 → null', async () => {
    const { appNameFromPackage } = await import('../config.ts');
    expect(appNameFromPackage(null)).toBeNull();
    expect(appNameFromPackage('my-okr')).toBeNull();
    expect(appNameFromPackage({})).toBeNull();
    expect(appNameFromPackage({ name: 42 })).toBeNull();
    expect(appNameFromPackage({ name: '' })).toBeNull();
    expect(appNameFromPackage({ name: '   ' })).toBeNull();
  });
});

describe('config.appName 的三级来源', () => {
  it('数据根 package.json 的 name 就是系统名（独立分发的 my-okr 场景）', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'my-okr', version: '0.1.0' }));
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.appName).toBe('my-okr');
  });

  it('package.json 的 name 写成中文也生效（不用非得配 APP_NAME）', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '逐日研发管理' }));
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.appName).toBe('逐日研发管理');
  });

  it('APP_NAME 最优先，压过 package.json', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'my-okr' }));
    process.env.DATA_DIR = dir;
    process.env.APP_NAME = '逐日研发管理';
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.appName).toBe('逐日研发管理');
  });

  it('数据根没有 package.json → 默认「逐日」（仓库里直接开发的场景）', async () => {
    const dir = makeDir();
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const { config, DEFAULT_APP_NAME } = await import('../config.ts');
    expect(config.appName).toBe(DEFAULT_APP_NAME);
    expect(config.appName).toBe('逐日');
  });

  it('package.json 读不懂（坏 JSON）→ 默认「逐日」，服务照常起', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'package.json'), '{ not json');
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.appName).toBe('逐日');
  });
});

describe('config.engineVersion', () => {
  it('读的是 chasun 引擎自己 package.json 的版本，非空', async () => {
    vi.resetModules();
    const { config } = await import('../config.ts');
    expect(config.engineVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});
