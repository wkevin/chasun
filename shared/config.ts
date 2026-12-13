/**
 * 卡面上「KR 区总共几行」。
 *
 * 纯展示参数，**构建期**烤进产物，机制和 `OKR_BASE` 一模一样：
 * vite.config.ts 用 loadEnv 读 `.env` / `.env.<mode>` 里的 `OKR_KR_LINES`，
 * 再 define 进 `import.meta.env.OKR_KR_LINES`；运行时（server/）不参与这件事。
 * 解析规则放在这里，是为了让 vite.config.ts（Node）和前端（浏览器）
 * 认同一份 —— 两边各自 parse 一次，早晚会对不上。
 *
 * **这不是「一条 KR 几行」，是「整张卡的 KR 区几行」** ——
 * 预算怎么分给各条 KR，见 shared/krBudget.ts。
 *
 * 取值：
 *   - `auto`（默认）→ 从数据里取：全树里 KR 最多的那张卡有几条 KR，
 *     每张卡的 KR 区就有几行。数据变了，预算跟着变。
 *   - 整数 N → 固定 N 行（每条 KR 至少 1 行，所以 KR 条数多于 N 的卡会超出 ——
 *     宁可超出也不丢掉某条 KR）
 *   - `0` / `full` / `off` → 不限行，每条 KR 完整显示，卡会长
 *   - 非法值 → 退回默认（auto）。一个装饰参数不该让程序起不来。
 *
 * 为什么值得做成变量：预算跟着数据走是对的（数据里最挤的那张卡决定全局），
 * 但真遇上「某张卡有 30 条 KR」时，可以把预算钉死，不必改代码。
 */

/** 预算档位：从数据里取（全树 KR 最多的那张卡有几条，就几行） */
export const KR_BUDGET_AUTO = -1;
/** 预算档位：不限行 */
export const KR_BUDGET_UNLIMITED = 0;
/** 没配、或配了看不懂时的档位 */
export const DEFAULT_KR_BUDGET = KR_BUDGET_AUTO;

/** 手写档位的上限：再多卡就成一根柱子，树状布局会垮 */
export const MAX_KR_BUDGET = 12;

/** 一行放得下几个中文字符（13px 字号 ÷ 13.6px 字宽 ≈ 20.3，取整 20） */
export const KR_CHARS_PER_LINE = 20;

/**
 * 任何来源（.env / 命令行 / define 进来的字符串）都走这一个函数。
 *
 * 返回值：`KR_BUDGET_AUTO`(-1) / `KR_BUDGET_UNLIMITED`(0) / 正整数（固定行数）。
 *
 * **认得 "-1"**：vite define 过来的就是归一化后的字符串（"-1"），
 * 认不得的话 auto 会在前端被当成「不限行」。
 */
export function normalizeKrBudget(raw: string | number | undefined | null): number {
  if (raw === undefined || raw === null) return DEFAULT_KR_BUDGET;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return DEFAULT_KR_BUDGET;
  if (s === 'auto') return KR_BUDGET_AUTO;
  if (s === 'full' || s === 'off') return KR_BUDGET_UNLIMITED;
  const n = Number(s);
  if (!Number.isFinite(n)) return DEFAULT_KR_BUDGET;
  if (n === KR_BUDGET_AUTO) return KR_BUDGET_AUTO;
  if (n <= 0) return KR_BUDGET_UNLIMITED;
  return Math.min(MAX_KR_BUDGET, Math.max(1, Math.round(n)));
}

/**
 * 一段正文（已摘掉 @提及 的）自然折成几行。
 *
 * 这是**估算**：按「一行 20 个中文字」折。卡面上真正怎么折由浏览器量
 * （见 web/utils/krFit.ts），这里用来估卡片高度、以及分配行数预算时当参考。
 */
export function krLineCount(text: string): number {
  return Math.max(1, Math.ceil(Array.from(text).length / KR_CHARS_PER_LINE));
}