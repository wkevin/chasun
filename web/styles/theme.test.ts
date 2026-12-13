/**
 * 主题对比度守卫。
 *
 * 深色模式那套 bug 的根子只有一句话：**颜色写死在组件里**。
 * 底色还是浅的，字却跟着主题翻成了浅色 —— 字直接消失在底色里
 * （详情面板里用户故事那一块，淡蓝底上的正文对比度只有 1.0，
 *  肉眼看就是"字没了"）。
 *
 * 这里做两道**静态**检查，都不依赖浏览器：
 *
 *   1. **两套主题的 token 必须一一对应**：浅色 `:root` 里有的变量，
 *      深色 `:root` 里也得有 —— 少一个，就是某个颜色忘了翻。
 *   2. **同一条规则里的「底 + 字」必须够读**：把 CSS 规则里成对的
 *      背景色变量和文字色变量抠出来，逐对算 WCAG 对比度，两套主题都要 ≥ 4.5。
 *      抓的正是「淡底 + 浅字」这一类。
 *
 * 另有一处**动态**检查在浏览器里跑（对比度要看真实渲染出来的祖先背景），
 * 那是冒烟测试那一层的事；这里守的是"别再写死颜色"这条规矩。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 样式表所在目录（global.css） */
const STYLE_DIR = HERE;
/** 前端源码根：所有 .css 都在这儿下面 */
const WEB_DIR = path.resolve(HERE, '..');

/* ---------------- 颜色工具 ---------------- */

type Rgb = { r: number; g: number; b: number };

/** #rgb / #rrggbb → Rgb；不是颜色就返回 null */
function parseHex(v: string): Rgb | null {
  const s = v.trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (!m) return null;
  const h = m[1];
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

/** rgb(...) / rgba(...) → Rgb（只看前三个通道） */
function parseRgb(v: string): Rgb | null {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(v);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3] };
}

/** 认不出来的（渐变、box-shadow、var(...)）一律不当颜色 */
function parseColor(v: string): Rgb | null {
  return parseHex(v) ?? parseRgb(v);
}

function srgb(c: number): number {
  const x = c / 255;
  return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

function luminance(c: Rgb): number {
  return 0.2126 * srgb(c.r) + 0.7152 * srgb(c.g) + 0.0722 * srgb(c.b);
}

/** WCAG 对比度 */
function contrast(a: Rgb, b: Rgb): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/* ---------------- CSS 解析 ---------------- */

/** 去掉注释 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 取出 `selector { body }` 里的 body；嵌套的 at-rule 也按普通规则拆 */
function rules(css: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    out.push({ selector: m[1].trim(), body: m[2] });
  }
  return out;
}

/** 某个块里的 `--name: value` */
function tokensOf(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /--([\w-]+)\s*:\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) out.set(m[1], m[2].trim());
  return out;
}

/** 变量里可能还套着 var()，递归解开（最多 5 层） */
function resolve(name: string, tokens: Map<string, string>, depth = 0): string {
  if (depth > 5) return '';
  const raw = tokens.get(name);
  if (raw === undefined) return '';
  const nested = /^var\(\s*--([\w-]+)\s*\)$/.exec(raw);
  if (nested) return resolve(nested[1], tokens, depth + 1);
  return raw;
}

/** 取某个 token 在这套主题下的颜色 */
function colorOf(name: string, tokens: Map<string, string>): Rgb | null {
  return parseColor(resolve(name, tokens));
}

/* ---------------- 载入 ---------------- */

const GLOBAL = path.join(STYLE_DIR, 'global.css');
const globalCss = stripComments(readFileSync(GLOBAL, 'utf8'));

/**
 * 从 from 往后找第一个 `:root` 块，返回它的 body（按大括号配对）。
 *
 * 不能靠正则拆嵌套的 at-rule —— `@media { :root { … } }` 里那层大括号
 * 会把正则的 `[^{}]*` 卡住，拆出来的"规则"selector 会带上 @media 的前半截。
 */
function extractRoot(css: string, from: number): string {
  const at = css.indexOf(':root', from);
  if (at < 0) return '';
  const open = css.indexOf('{', at);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

/** 浅色：第一个 :root 块；深色：@media (prefers-color-scheme: dark) 里的 :root */
function rootBlocks(): { light: string; dark: string } {
  const light = extractRoot(globalCss, 0);
  const at = globalCss.indexOf('@media (prefers-color-scheme: dark)');
  const dark = at < 0 ? '' : extractRoot(globalCss, at);
  return { light, dark };
}

const blocks = rootBlocks();
const LIGHT = tokensOf(blocks.light);
const DARK = tokensOf(blocks.dark);

/** 要检查的样式表：web/ 底下所有的 .css */
function cssFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.css')) files.push(p);
    }
  };
  walk(WEB_DIR);
  return files;
}

/* ---------------- 检查 1：两套主题的 token 要一一对应 ---------------- */

describe('主题 token', () => {
  it('浅色 :root 不是空的', () => {
    expect(LIGHT.size).toBeGreaterThan(10);
  });

  it('深色 :root 不是空的', () => {
    expect(DARK.size).toBeGreaterThan(10);
  });

  it('深色 :root 覆盖了浅色 :root 的每一个 token', () => {
    const missing = [...LIGHT.keys()].filter((k) => !DARK.has(k));
    expect(missing).toEqual([]);
  });

  it('深色 :root 没有多余的 token', () => {
    const extra = [...DARK.keys()].filter((k) => !LIGHT.has(k));
    expect(extra).toEqual([]);
  });
});

/* ---------------- 检查 2：同一条规则里的「底 + 字」要够读 ---------------- */

/**
 * 从一条规则里找出「背景色变量」和「文字色变量」。
 *
 * 只认 `var(--x)` 形式 —— 写死的颜色（#fff / rgba(...)）说明还漏在组件里，
 * 那正是这个测试要赶出去的东西。
 */
function pairOf(body: string): { bg: string; fg: string } | null {
  let bg: string | null = null;
  let fg: string | null = null;
  for (const decl of body.split(';')) {
    const [rawProp, ...rest] = decl.split(':');
    if (rest.length === 0) continue;
    const prop = rawProp.trim().toLowerCase();
    const value = rest.join(':').trim();
    const v = /^var\(\s*--([\w-]+)\s*\)$/.exec(value);
    if (!v) continue;
    if (prop === 'background' || prop === 'background-color') bg = bg ?? v[1];
    if (prop === 'color') fg = fg ?? v[1];
  }
  return bg && fg ? { bg, fg } : null;
}

/**
 * Gitea 标签（类型列）的底色是外部给定的品牌色，文字色跟着 Gitea 的观感走
 * （一律白字）。这几个底色不参与 4.5 检查 —— 想提对比度得连 Gitea 那边的
 * 标签色一起改，不是前端单方面能决定的。
 */
const LABEL_BRAND_BG = new Set([
  'label-bug-bg',
  'label-info-bg',
  'label-req-bg',
  'label-notes-bg',
]);

describe('同一条规则里的底 + 字', () => {
  const cases: { file: string; selector: string; bg: string; fg: string }[] = [];

  for (const file of cssFiles()) {
    const css = stripComments(readFileSync(file, 'utf8'));
    for (const rule of rules(css)) {
      const pair = pairOf(rule.body);
      if (!pair) continue;
      cases.push({
        file: path.relative(path.dirname(STYLE_DIR), file),
        selector: rule.selector,
        bg: pair.bg,
        fg: pair.fg,
      });
    }
  }

  it('真的抓到了成对的底 + 字（否则这个检查是空的）', () => {
    expect(cases.length).toBeGreaterThan(5);
  });

  for (const theme of [
    { name: '浅色', tokens: LIGHT },
    { name: '深色', tokens: DARK },
  ]) {
    it(`${theme.name}主题里每一对都够读（对比度 ≥ 4.5）`, () => {
      const bad: string[] = [];
      for (const c of cases) {
        const bg = colorOf(c.bg, theme.tokens);
        const fg = colorOf(c.fg, theme.tokens);
        // token 的值不是纯颜色（比如 box-shadow）就跳过
        if (!bg || !fg) continue;
        // Gitea 标签品牌色：文字色跟着 Gitea 的观感走，见上面的说明
        if (LABEL_BRAND_BG.has(c.bg)) continue;
        const r = contrast(fg, bg);
        if (r < 4.5) {
          bad.push(
            `${c.file} 「${c.selector}」 ${c.fg} on ${c.bg} = ${r.toFixed(2)}:1`
          );
        }
      }
      expect(bad).toEqual([]);
    });
  }
});
