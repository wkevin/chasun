/**
 * 往 `index.html` 里注入运行期值（挂载前缀、部署名）。
 *
 * 两条发页面的路径都走这里，首屏看到的值才不会各是一套：
 *   - 生产：Express 发 `dist/web/index.html` 时调用（server/app.ts 的 sendIndex）；
 *   - 开发：Vite 自己发 `index.html`，由 vite.config.ts 的 `transformIndexHtml` 调用。
 */

import { appTitle } from './appName.ts';

/** 要注入的运行期值；缺哪项就不注入哪项 */
export interface RuntimeInjection {
  /**
   * 挂载前缀（带结尾斜杠）。
   * 不传就不注入 `<base>` / `window.__OKR_BASE__` —— 开发模式 Vite 自己管 base。
   */
  base?: string;
  /** 这套部署自己的名字；不传就不动标题、不注入 `window.__OKR_APP__` */
  appName?: string;
}

/**
 * 往 index.html 里注入运行期值。
 *
 * - `<base href>`：产物里的相对地址（`./assets/…`、`%BASE_URL%favicon.svg`
 *   替换出来的 `./favicon.svg`）都以它为基准；
 * - `window.__OKR_BASE__`：前端据此拼接口地址和视图路径；
 * - `window.__OKR_APP__` + `<title>`：部署名，首屏（还没拿到 capabilities 时）
 *   就渲染对的名字，不会先闪一下默认名「逐日」。
 *
 * 根路径（`/`）也注入：省得前端在“没注入”和“挂在根上”之间再猜一次。
 */
export function injectRuntime(html: string, { base, appName }: RuntimeInjection): string {
  const head: string[] = [];
  const script: string[] = [];
  if (base !== undefined) {
    head.push(`<base href="${base}">`);
    script.push(`window.__OKR_BASE__=${scriptJson(base)}`);
  }
  if (appName !== undefined) script.push(`window.__OKR_APP__=${scriptJson(appName)}`);
  if (script.length) head.push(`<script>${script.join(';')}</script>`);

  // 标题一起换：交给前端在挂载后改的话，标签页会先亮一下默认名
  const titled =
    appName === undefined
      ? html
      : html.replace(
          /<title>[^<]*<\/title>/,
          `<title>${escapeHtml(appTitle(appName))}</title>`
        );

  if (head.length === 0) return titled;
  const injected = head.join('\n    ');
  // 放在 <head> 开头：<base> 只对后面的地址生效，越早越好
  if (titled.includes('<head>')) return titled.replace('<head>', `<head>\n    ${injected}`);
  return injected + titled;
}

/** 放进 `<script>` 里的 JSON：连 `<` 一起转义，名字里带 `</script>` 也关不掉标签 */
function scriptJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** 放进 `<title>` 的文本 */
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
