# 本地开发与构建

面向改这个程序的人。普通用户只需要脚手架（见根 `README.md` 的「快速开始」）。

## 源码开发

```bash
npm install              # 在 chasun/ 下执行
npm run dev              # 同时启动 Express (3001) + Vite (5173)
# 打开 http://localhost:5173
```

要连自己的 Gitea（任务表、issue 目录）在仓库根建一份 `.env`：

```bash
cp template/env.example .env     # 和用户项目里那份是同一个模板
# 改 OKR_GITEA_SERVER / OKR_GITEA_REPO（要私有仓库再加 OKR_GITEA_TOKEN）
```

`.env` 已被 `.gitignore` 挡住。变量的完整清单见 [configuration.md](./configuration.md)。

`npm run dev` 是两个进程：`dev:server`（tsx watch，改后端自动重启）和
`dev:web`（Vite dev server，热更新）。Vite 把 `/api/*` 代理到 3001 的 Express。

## 生产构建

```bash
npm run build            # vite build（产物在 dist/web/）+ tsc 类型检查
npm start                # 单端口 3001，Express 同时托管 dist/web/
```

- 后端用 `tsx` 直接跑 TS，**没有编译产物** —— 构建只产出 `dist/web/`。
- 需要 Node ≥ 22.13（任务表用了 `node:sqlite`）。
- **`dist/web/` 不能单独打开** —— 不能双击 `index.html`，也不能拿
  `python -m http.server` 之类只发静态文件的服务器托管。页面本身要的是 `/api/*`
  （树在运行时从 `OKR.md` 解析，写回要靠 `server/` 去落盘），静态服务器给不了。
  `npm start` 本身就是「静态服务器 + API」：`server/app.ts` 用
  `express.static(config.distWeb)` 把页面发出去，再叠上读写 `OKR.md` 的路由。
  少了后端时页面会直接说清楚该换 `npm start`，不会只剩一句「非 JSON 响应」。
- 生产构建**不烤掉编辑入口**：独立分发后，别人 `npm run build` 出来的产物也要能编辑
  `OKR.md`。能不能编辑只看服务器的 `OKR_READONLY`（见 [configuration.md](./configuration.md)）。

## 本地试装（包还没发布到 registry 时）

`chasun init` 生成的项目里依赖写的是 `"chasun": "^0.1.0"`，那是去 registry 拉的；
包没发布前直接 `npm install` 会失败。下面三种方式都能绕开，按需选：

### 方式一：全局 `npm link`（推荐，日常调试用）

```bash
cd /path/to/chasun
npm link                         # 在 ~/.npm-global/bin/ 注册 chasun → 当前仓库的 symlink
chasun --version                 # 能看到版本号就成了

cd /tmp && chasun init my-okr
cd my-okr
chasun start                     # 不用 npm install：依赖从全局包解析
# 打开 http://localhost:3001
```

- **不碰任何项目的 `package.json`**，也不往项目里装 `node_modules`。
- 改 chasun 的**后端**代码（`server/`、`shared/`）实时生效；改**前端**（`web/`）要先在
  仓库里 `npm run build` 重新生成 `dist/web/`，因为 `chasun start` 托管的是构建产物。
- 卸载：`npm unlink -g chasun`（或 `npm unlink -g chasun && npm uninstall -g chasun`）。
- 端口被占时用 `PORT=3123 chasun start` 换一个。

### 方式二：打包安装（最接近真实发布）

```bash
npm install -g /path/to/chasun   # 触发 prepack（vite build + tsc），装一份真实副本
```

能顺带验证 `package.json` 的 `files` 白名单有没有漏文件。升级要重新执行一遍。

### 方式三：tarball + 项目内 `file:` 依赖

```bash
cd /path/to/chasun
npm pack                                   # 打出 chasun-0.1.0.tgz（会先 build）
chasun init my-okr
cd my-okr
# 把 package.json 里的 "chasun": "^0.1.0" 改成本地 tarball 路径：
#   "chasun": "file:/path/to/chasun/chasun-0.1.0.tgz"
npm install
npm start
```

适合需要把项目连同依赖一起固化、能离线复现的场景；代价是要改项目自己的 `package.json`。

> 不装全局、只想试一次：`npx --yes --package /path/to/chasun chasun init my-okr`
> 也能跑，但每次都要重新解析包，不如方式一顺手。

## 测试

测试体系与冒烟测试的说明见 [architecture.md](./architecture.md) 的「测试」一节。

## 版本发布（changesets）

版本号、`CHANGELOG.md` 和 npm 发布由 [changesets](https://changesets.dev) 管，配置在
`.changeset/`（操作细则见 `.changeset/README.md`）。

- 开发流程：改代码 → `npm run changeset` 选 bump 级别并写说明 → 提交生成的
  `.changeset/*.md` → 合 PR。
- 合到 `main` 后，`.github/workflows/release.yml` 自动开 "chore: version packages" PR；
  合并它即自动发布到 npm 并打 `vX.Y.Z` tag。
- 没 CI 或要手动发：`npm run changeset:version` → 提交 → `npm run changeset:publish`
  （`prepack` 会先 build）。
- CI 前置：GitHub 仓库 Settings → Secrets and variables → Actions 加 `NPM_TOKEN`
  （npmjs.com 的 **Automation** token）；workflow 里 registry 固定指向
  `https://registry.npmjs.org`，不受本机内网 npm 源影响。
- 纯内部重构、不影响使用者的 PR 不需要 changeset（`npx changeset add --empty` 可显式
  声明跳过）。
