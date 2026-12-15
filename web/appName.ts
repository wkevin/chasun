/**
 * 部署名（顶栏品牌位 / 浏览器标签页标题）。
 *
 * 页面 HTML 里就写好了名字（生产由 server/app.ts、开发由 vite.config.ts 注入
 * `window.__OKR_APP__`，逻辑都在 shared/indexHtml.ts），首屏直接是对的名字 ——
 * 不用等 `/api/capabilities` 回来，刷新时也就不会先闪一下默认名「逐日」。
 *
 * 没注入的场景（nginx 直接发静态产物）：退回默认名，capabilities 回来后 store 再换成真名。
 */

import { DEFAULT_APP_NAME } from '../shared/appName.ts';

declare global {
  interface Window {
    __OKR_APP__?: string;
  }
}

/** 首屏该显示的名字：页面注入的值优先，没有就是默认名 */
export function initialAppName(): string {
  const injected = typeof window !== 'undefined' ? window.__OKR_APP__ : undefined;
  return typeof injected === 'string' && injected.trim() ? injected : DEFAULT_APP_NAME;
}
