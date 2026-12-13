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

```bash
npm pack                                   # 在 chasun/ 下打出 chasun-0.1.0.tgz（会先 build）
node bin/chasun.mjs init my-okr            # 直接用源码里的 CLI 铺项目
cd my-okr
# 把 package.json 里的 "chasun": "^0.1.0" 改成本地 tarball 路径：
#   "chasun": "file:/path/to/chasun/chasun-0.1.0.tgz"
npm install
npm start
```

> 生成出来的 `my-okr/package.json` 默认依赖 `chasun@^0.1.0`，那是去 registry 拉的；
> 包没发布前会失败。本地试装要改成上面的 `file:` 路径（或在源码目录 `npm link` 后
> 在项目里 `npm link chasun`）。

## 测试

测试体系与冒烟测试的说明见 [architecture.md](./architecture.md) 的「测试」一节。
