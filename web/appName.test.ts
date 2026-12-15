/**
 * 首屏部署名：注入值优先；没注入 / 值不合法时落默认名「逐日」。
 *
 * 注入值在模块求值时由 `window.__OKR_APP__` 读入，所以每个用例先设好
 * 再 `vi.resetModules()` 重新加载（跟 runtimeBase.test.ts 同口径）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { DEFAULT_APP_NAME } from '../shared/appName.ts';

function fakeWindow(appName: string | undefined) {
  vi.stubGlobal('window', appName === undefined ? {} : { __OKR_APP__: appName });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function load(appName?: string) {
  fakeWindow(appName);
  vi.resetModules();
  const mod = await import('./appName.ts');
  return mod.initialAppName();
}

describe('initialAppName', () => {
  it('注入了就用注入的名字（首屏不闪默认名）', async () => {
    expect(await load('ABCDEFG')).toBe('ABCDEFG');
  });

  it('没注入 → 默认名「逐日」', async () => {
    expect(await load()).toBe(DEFAULT_APP_NAME);
  });

  it('空串 / 纯空白也落默认名', async () => {
    expect(await load('')).toBe(DEFAULT_APP_NAME);
    expect(await load('   ')).toBe(DEFAULT_APP_NAME);
  });
});
