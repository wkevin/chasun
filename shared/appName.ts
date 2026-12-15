/**
 * 部署名（顶栏品牌位 / 浏览器标签页标题）的公共口径。
 *
 * 这套部署叫什么，服务端（`server/config.ts` 认名字、`server/app.ts` 发页面时
 * 注入）和前端（首屏渲染、标题同步）都得按同一套规则来，所以放这里，不各写一遍。
 */

/** 顶栏没配出名字时的默认品牌名 */
export const DEFAULT_APP_NAME = '逐日';

/** 部署名最多显示这么多字（再长顶栏放不下） */
const APP_NAME_MAX = 60;

/**
 * 认一个部署名：去掉控制字符、去首尾空白；空的算没配，超长的截断。
 *
 * **不按 npm 包名的口径卡**：数据根 `package.json` 的 `name` 常被直接写成品牌名
 * （中文、空格都很常见），而这个名字只用来显示 —— 注入页面 / 标题时都做了转义
 * （见 server/app.ts 的 `scriptJson` / `escapeHtml`），没必要拿包名规则把它挡在外面。
 *
 * 控制字符（换行、制表符）去掉：它们会让标题断行，也容易在注入时出岔子。
 */
export function normalizeAppName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '').trim();
  if (!cleaned) return null;
  return [...cleaned].slice(0, APP_NAME_MAX).join('');
}

/**
 * 从一份 package.json 内容里认系统名。
 *
 * 纯函数：读盘 / JSON 解析这些外围留在调用方，这里只钉「什么算合法名字」。
 */
export function appNameFromPackage(pkg: unknown): string | null {
  if (!pkg || typeof pkg !== 'object') return null;
  return normalizeAppName((pkg as { name?: unknown }).name);
}

/** 浏览器标签页标题：`<系统名> · OKR / Task` */
export function appTitle(appName: string): string {
  return `${appName} · OKR / Task`;
}
