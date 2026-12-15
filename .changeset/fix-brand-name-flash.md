---
'chasun': patch
---

- 修复：刷新页面时顶栏品牌位（以及标签页标题）先闪一下默认名「逐日」、再换成部署名。发页面时就把名字注入 HTML（`window.__OKR_APP__`，标题一并替换）：生产由 Express、开发由 Vite 插件注入，两边走同一份逻辑（`shared/indexHtml.ts`）；`.env` 里的 `APP_NAME` 同样首屏生效，不再等 `/api/capabilities`
- 修复：数据根 `package.json` 的 `name` 写成中文（如 `"name": "逐日研发管理"`）不再被判为不合法、退回「逐日」。现在名字只做「去控制字符 / 去首尾空白 / 超长截到 60 字」的清理，不再按 npm 包名的口径卡
