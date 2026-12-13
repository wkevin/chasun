/**
 * 产品登记表（`# Production` 段）的「解读」：颜色从色板分配、覆盖项从描述里读。
 *
 * 这一层是**纯函数**：吃一段解析好的内容，吐出颜色与名字。
 * 它不碰文件、不碰 DOM —— 前后端都能用。
 */

/**
 * 产品**色系**：一款大产品一个色系，色系里的**所有机型（版本）共用同一档**
 * —— 机型与产品永远同色，只差大小（大球=产品、小球=机型）。
 *
 * ## 怎么挑的
 *
 * 颜色要同时站在两种底上：
 *   - **卡面是白底**（`.okr-card` 的底色写死 `#ffffff`，深色模式下也是白的）
 *     —— 卡面上的圆点是**唯一**说明「这条 KR 属于哪款」的线索，对比度按
 *     WCAG 1.4.11 的非文本标准 **≥3:1**（亮度 L ≤ 0.30）；
 *   - **侧栏底随主题走**（深色模式下 `#1c2028`）—— 那一栏的圆点旁边就是
 *     产品/版本的名字，是辅助信息，可以暗一点（≥2.4:1 就够看得见）。
 *
 * 合起来，亮度得落在 **L ∈ [0.08, 0.30]** 这条带子里。
 *
 * 一个产品就一个颜色：产品与它的机型共用，靠**大小**区分层级。
 * 相邻两个大产品之间保证「色相差 ≥ 25° **或** 明度差 ≥ 1.25:1」——
 * 两个都占不上的，就是分不出来的颜色，不能用（`shared/production.test.ts` 守着这条）。
 *
 * ## 档位怎么排
 *
 * 一款产品只取第 0 档（`[P]` 那种标整款的标记用它），
 * 产品的所有机型都沿用这同一档 —— 只差大小不差色相。
 */
export const PRODUCTION_FAMILIES: readonly (readonly string[])[] = [
  // 冷色系（蓝 → 青 → 紫 → 深蓝）
  ['#3b82f6', '#0891b2', '#8b5cf6', '#1d4ed8'],
  // 暖色系（绿 → 黄绿 → 琥珀 → 橙红）
  ['#16a34a', '#65a30d', '#d97706', '#c2410c'],
  // 玫红系（备用：第三款产品）
  ['#e11d48', '#d946ef', '#be185d', '#a21caf'],
];

/** 色系里第 shade 档的颜色（family 从 0 起、shade 从 0 起） */
export function familyColor(family: number, shade: number): string {
  const ramp = PRODUCTION_FAMILIES[family % PRODUCTION_FAMILIES.length];
  return ramp[shade % ramp.length];
}

/** `> 颜色：#3B82F6` / `> **颜色**：#3B82F6` */
const COLOR_META_RE =
  /^\s*>\s*(?:\*\*|__)?(?:颜色|色值|color)(?:\*\*|__)?\s*[:：]\s*(#[0-9a-fA-F]{3,8})\s*$/i;

/**
 * 从一段原始行里读显式写的产品颜色。
 *
 * 只认**独占一行**的 `颜色：` —— 正文里出现「颜色：红色」是散文，不是配置。
 * 文件没写就是 undefined（调用方去取色板）。
 */
export function parseProductionColor(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const m = line.match(COLOR_META_RE);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * 标题是不是被 `~~` 划掉了（= 已下线，画布上不显示）。
 *
 * `~~P1.2~~` → 已下线。写全了也认（`~~ P1.2 ~~`）。
 */
export function isDeletedTitle(title: string): boolean {
  return /^\s*~~.+~~\s*$/.test(title);
}

/** 把 `~~P1.2~~` 还原成 `P1.2` */
export function stripDeleted(title: string): string {
  return title.replace(/~~/g, '').trim();
}

/**
 * 段的显示名。
 *
 * 段名在文件里是顶格 bullet（`- 产品目标`），段里的条目是它的子 bullet。
 * 这里只把两者的空白规整一下 —— 解析器已经分好了。
 */
export function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim();
}
