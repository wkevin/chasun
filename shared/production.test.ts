/**
 * 产品登记表的「解读」：色系、颜色、下线判定。
 *
 * 这里最有价值的是**色系的护栏**：
 *   - 每个颜色在白卡底（`.okr-card` 的底色写死 `#ffffff`）上 ≥3:1
 *     （非文本元素，WCAG 1.4.11）—— 卡面上的圆点是唯一说明「属于哪款产品」的线索；
 *   - 同一个色系里任意两档都要**分得开**：色相差 ≥25° **或** 明度差 ≥1.25:1 ——
 *     两个都占不上的就是「分不出来的颜色」，用了等于没区分。
 *
 * 改色系时这个测试会拦住退步。
 */

import { describe, it, expect } from 'vitest';
import {
  PRODUCTION_FAMILIES,
  isDeletedTitle,
  normalizeLabel,
  familyColor,
  parseProductionColor,
  stripDeleted,
} from './production.ts';

/** 卡面底色（写死白）与深色侧栏底色 */
const CARD_BG = '#ffffff';
const SIDEBAR_BG_DARK = '#1c2028';

/** 相对亮度（WCAG 定义） */
function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** 对比度（WCAG 定义） */
function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** 色相（HSV 的 H，0~360） */
function hue(hex: string): number {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let hDeg: number;
  if (max === r) hDeg = ((g - b) / d) % 6;
  else if (max === g) hDeg = (b - r) / d + 2;
  else hDeg = (r - g) / d + 4;
  hDeg = (hDeg * 60 + 360) % 360;
  return hDeg;
}

/** 色相差（取小的那个） */
function hueDiff(a: string, b: string): number {
  const d = Math.abs(hue(a) - hue(b));
  return Math.min(d, 360 - d);
}

describe('色系', () => {
  it('每个颜色在白卡底上都够 3:1（非文本元素，WCAG 1.4.11）', () => {
    for (const ramp of PRODUCTION_FAMILIES) {
      for (const c of ramp) {
        expect({ color: c, ok: contrast(c, CARD_BG) >= 3 }).toEqual({ color: c, ok: true });
      }
    }
  });

  it('在深色侧栏底上也看得见（≥2.4:1 —— 那一栏旁边就是名字，点是辅助信息）', () => {
    for (const ramp of PRODUCTION_FAMILIES) {
      for (const c of ramp) {
        expect({ color: c, ok: contrast(c, SIDEBAR_BG_DARK) >= 2.4 }).toEqual({
          color: c,
          ok: true,
        });
      }
    }
  });

  it('同一个色系里任意两档都分得开（色相差 ≥25° 或 明度差 ≥1.25:1）', () => {
    for (const ramp of PRODUCTION_FAMILIES) {
      for (let i = 0; i < ramp.length; i++) {
        for (let j = i + 1; j < ramp.length; j++) {
          const a = ramp[i];
          const b = ramp[j];
          const separable = hueDiff(a, b) >= 25 || contrast(a, b) >= 1.25;
          expect({ pair: `${a}/${b}`, separable }).toEqual({
            pair: `${a}/${b}`,
            separable: true,
          });
        }
      }
    }
  });

  it('不同色系之间色相差够远（一眼分得出是哪个大产品）', () => {
    const primaries = PRODUCTION_FAMILIES.map((r) => r[0]);
    for (let i = 0; i < primaries.length; i++) {
      for (let j = i + 1; j < primaries.length; j++) {
        expect(hueDiff(primaries[i], primaries[j])).toBeGreaterThanOrEqual(25);
      }
    }
  });

  it('每个色系至少一档（机型与产品共用，不额外吃档位）', () => {
    for (const ramp of PRODUCTION_FAMILIES) {
      expect(ramp.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('按（色系，档位）取色，取完循环', () => {
    expect(familyColor(0, 0)).toBe(PRODUCTION_FAMILIES[0][0]);
    expect(familyColor(0, 3)).toBe(PRODUCTION_FAMILIES[0][3]);
    expect(familyColor(0, 4)).toBe(PRODUCTION_FAMILIES[0][0]);
    expect(familyColor(PRODUCTION_FAMILIES.length, 0)).toBe(PRODUCTION_FAMILIES[0][0]);
  });
});

describe('下线判定', () => {
  it('标题被 ~~ 划掉 = 已下线', () => {
    expect(isDeletedTitle('~~P1.2~~')).toBe(true);
    expect(isDeletedTitle(' ~~P1.2~~ ')).toBe(true);
    expect(isDeletedTitle('P1.3')).toBe(false);
    expect(isDeletedTitle('~~P1.2~~ 补充说明')).toBe(false);
  });

  it('还原成显示用的名字', () => {
    expect(stripDeleted('~~P1.2~~')).toBe('P1.2');
  });
});

describe('颜色覆盖与段名规整', () => {
  it('认 `> 颜色：#xxxx`', () => {
    expect(parseProductionColor(['> 颜色：#3B82F6'])).toBe('#3B82F6');
    expect(parseProductionColor(['> **颜色**：#3b82f6'])).toBe('#3b82f6');
    expect(parseProductionColor(['> 规格：22DoF'])).toBeUndefined();
    expect(parseProductionColor(['正文里的颜色：红色'])).toBeUndefined();
  });

  it('段名里的多余空白压掉', () => {
    expect(normalizeLabel('  性能指标  ')).toBe('性能指标');
  });
});
