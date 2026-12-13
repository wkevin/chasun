import { describe, it, expect } from 'vitest';
import { readViewFromUrl, buildViewUrl } from './viewUrl.ts';

describe('readViewFromUrl', () => {
  it('站点根下的 /okr 和 /task', () => {
    expect(readViewFromUrl('/okr', '/')).toBe('canvas');
    expect(readViewFromUrl('/task', '/')).toBe('tasks');
    expect(readViewFromUrl('/task/', '/')).toBe('tasks');
  });

  it('tasks 也认 —— 手打的链接不必纠结单复数', () => {
    expect(readViewFromUrl('/tasks', '/')).toBe('tasks');
  });

  it('根路径 / 不认识的第一段 → null（交给调用方回退）', () => {
    expect(readViewFromUrl('/', '/')).toBeNull();
    expect(readViewFromUrl('/foo', '/')).toBeNull();
    expect(readViewFromUrl('/okr/', '/')).toBe('canvas');
  });

  it('挂在子路径下：先削掉 BASE_URL 再看第一段', () => {
    expect(readViewFromUrl('/okr/okr', '/okr/')).toBe('canvas');
    expect(readViewFromUrl('/okr/task', '/okr/')).toBe('tasks');
    expect(readViewFromUrl('/okr/', '/okr/')).toBeNull();
  });
});

describe('buildViewUrl', () => {
  it('视图写在路径上，查询串原样带着', () => {
    expect(buildViewUrl('/', '', 'tasks')).toBe('/task');
    expect(buildViewUrl('/', '?foo=bar', 'tasks')).toBe('/task?foo=bar');
    expect(buildViewUrl('/', '?o=3-1', 'canvas')).toBe('/okr?o=3-1');
  });

  it('跟着 BASE_URL 走，不写死站点根', () => {
    expect(buildViewUrl('/okr/', '', 'canvas')).toBe('/okr/okr');
    expect(buildViewUrl('/okr/', '?o=3-1', 'tasks')).toBe('/okr/task?o=3-1');
  });

  it('BASE_URL 漏了结尾斜杠也补上', () => {
    expect(buildViewUrl('/okr', '', 'tasks')).toBe('/okr/task');
  });
});
