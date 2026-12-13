import { describe, it, expect } from 'vitest';
import {
  normalizeKrBudget,
  krLineCount,
  DEFAULT_KR_BUDGET,
  MAX_KR_BUDGET,
  KR_BUDGET_AUTO,
  KR_BUDGET_UNLIMITED,
} from './config.ts';

describe('normalizeKrBudget', () => {
  it('没配时给默认档（auto：从数据里取）', () => {
    expect(normalizeKrBudget(undefined)).toBe(DEFAULT_KR_BUDGET);
    expect(normalizeKrBudget(null)).toBe(DEFAULT_KR_BUDGET);
    expect(normalizeKrBudget('  ')).toBe(DEFAULT_KR_BUDGET);
    expect(DEFAULT_KR_BUDGET).toBe(KR_BUDGET_AUTO);
  });

  it('认整数，也认 auto / full / off 这几种说法', () => {
    expect(normalizeKrBudget('1')).toBe(1);
    expect(normalizeKrBudget('2')).toBe(2);
    expect(normalizeKrBudget(5)).toBe(5);
    expect(normalizeKrBudget('auto')).toBe(KR_BUDGET_AUTO);
    for (const s of ['FULL', ' off ', '0']) {
      expect(normalizeKrBudget(s)).toBe(KR_BUDGET_UNLIMITED);
    }
  });

  it('认得 "-1" —— vite define 过来的就是归一化后的字符串', () => {
    // 认不得的话 auto 会在前端被当成「不限行」
    expect(normalizeKrBudget('-1')).toBe(KR_BUDGET_AUTO);
    expect(normalizeKrBudget(String(KR_BUDGET_AUTO))).toBe(KR_BUDGET_AUTO);
    expect(normalizeKrBudget(String(KR_BUDGET_UNLIMITED))).toBe(KR_BUDGET_UNLIMITED);
  });

  it('越界和小数都夹回可用范围，看不懂的退回默认', () => {
    expect(normalizeKrBudget('99')).toBe(MAX_KR_BUDGET);
    expect(normalizeKrBudget('2.4')).toBe(2);
    expect(normalizeKrBudget('3.6')).toBe(4);
    for (const s of ['abc', '三行', '2行']) {
      expect(normalizeKrBudget(s)).toBe(DEFAULT_KR_BUDGET);
    }
  });
});

describe('krLineCount', () => {
  it('短正文只占它需要的行数', () => {
    expect(krLineCount('负载 ≥10kg')).toBe(1);
    expect(krLineCount('星'.repeat(21))).toBe(2);
  });

  it('长正文按实际长度算 —— 不设上限，分行预算要靠它', () => {
    expect(krLineCount('星'.repeat(200))).toBe(10);
    expect(krLineCount('')).toBe(1);
  });
});
