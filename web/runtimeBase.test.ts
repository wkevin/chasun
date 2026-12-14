/**
 * 运行时挂载前缀：注入值优先；没注入时（nginx 直接发静态产物）从地址推。
 *
 * 注入值在模块求值时就定下了（服务端发 index.html 时写进 `<base>` 和
 * `window.__OKR_BASE__`），所以每个用例先设好再 `vi.resetModules()` 重新加载。
 *
 * vitest 默认跑在 node 环境（没有 window），用 `vi.stubGlobal` 临时补一个。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { deriveBaseFromLocation } from './runtimeBase.ts';

function fakeWindow(base: string | undefined) {
  vi.stubGlobal('window', {
    ...(base !== undefined ? { __OKR_BASE__: base } : {}),
    location: { pathname: '/' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function load(base?: string) {
  fakeWindow(base);
  vi.resetModules();
  return import('./runtimeBase.ts');
}

describe('RUNTIME_BASE', () => {
  it('注入值优先（结尾斜杠缺了也补上）', async () => {
    const { RUNTIME_BASE } = await load('/chasun');
    expect(RUNTIME_BASE).toBe('/chasun/');
  });

  it('注入 / 时就是 /', async () => {
    const { RUNTIME_BASE } = await load('/');
    expect(RUNTIME_BASE).toBe('/');
  });

  it('没注入时退回构建时的 BASE_URL（测试环境是 /）', async () => {
    const { RUNTIME_BASE } = await load();
    expect(RUNTIME_BASE).toBe('/');
  });
});

describe('deriveBaseFromLocation', () => {
  it('子路径 + 视图段 → 前缀', () => {
    expect(deriveBaseFromLocation('/chasun/task')).toBe('/chasun/');
    expect(deriveBaseFromLocation('/chasun/okr')).toBe('/chasun/');
  });

  it('根部署 + 视图段 → /', () => {
    expect(deriveBaseFromLocation('/task')).toBe('/');
    expect(deriveBaseFromLocation('/okr')).toBe('/');
  });

  it('前缀本身叫 /okr/ 时也分得清（/okr/okr → /okr/）', () => {
    expect(deriveBaseFromLocation('/okr/okr')).toBe('/okr/');
    expect(deriveBaseFromLocation('/okr/task')).toBe('/okr/');
  });

  it('不在视图路由上时按目录算', () => {
    expect(deriveBaseFromLocation('/chasun/')).toBe('/chasun/');
    expect(deriveBaseFromLocation('/')).toBe('/');
  });

  it('多级前缀也认', () => {
    expect(deriveBaseFromLocation('/apps/okr/task')).toBe('/apps/okr/');
  });
});
