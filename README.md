<div align="center">

# 逐日 (chasun)

**让 OKR 目标与任务管理，对齐在同一张桌上。**

<img src="assets/banner.webp" alt="逐日 (chasun) — 让 OKR 目标与任务管理，对齐在同一张桌上" width="100%">

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.13-6b7280.svg)](https://nodejs.org)
[![Version](https://img.shields.io/badge/version-0.1.0-10b981.svg)](./package.json)

</div>

---

## 这是什么

逐日（chasun）是一个把**目标管理**和**任务管理**放在一起的小工具。

目标是 Markdown 里的 OKR，任务是 Gitea 上的 issue。两边各有各的强项，却常常互不相通：目标写在文件里，任务躺在看板里，周会上问一句「这条目标进展如何」，还得有人手工去对一遍。

逐日做的是把这两边接起来：**让目标看得见任务，让任务找得到目标。**

## 为什么需要它

- 目标与任务分居两处。改了 KR，谁知道该做什么？任务挂着，谁知道它服务哪个目标？
- 目标常按产品、团队切分，任务却按迭代推进 —— 两条轴线对不上，进度就说不清。
- 把 OKR 搬进看板工具，就失去了 Markdown 的可读、可 diff、可评审；把任务抄进 OKR 文件，两边迟早对不上。

逐日补的正是这一层对齐：**文件和仓库都留在原处，中间加一条对齐的轴。**

## 你会得到什么

<img src="assets/features.webp" alt="目标画布、任务表，以及两者之间的双向对齐" width="100%">

- **一张目标画布**：OKR 的层级、KR、负责人一眼可见，拖拽就能调整层级，改完写回 Markdown 原文件。
- **一张任务表**：Gitea issue 汇成一张表 —— 状态、优先级、负责人、维度一屏可见，可以就地编辑。
- **一条对齐关系**：KR 行末写 `#ABC-1292`（用户故事）或 `#1`（Gitea issue）就能引用任务；任务表据此反查它服务的目标，点一下就跳回画布。

维度（产品、团队、客户……）是第二条轴线：在独立的 `DIMENSIONS.md` 里登记之后，目标和任务都能挂上去，换一维就能换一种看法。没有 `OKR.md`（或设 `OKR_ENABLE=0`）时只显示任务表，顶栏的「OKR | Task」切换自动隐藏。

## 工作方式

1. **目标侧**：`OKR.md` 是目标的唯一数据源。服务器每次请求现读文件，写之前先备份；解析 → 序列化的结果与原文件字节级一致，只改你改的那一行。
2. **任务侧**：Gitea issue 同步进本地 SQLite，按需同步、缓存 5 分钟；优先级 / 难度 / 状态从 label 推导，人工改过的值不会被同步覆盖。
3. **对齐**：KR 行尾的 `#编号` 引用任务，任务表据此算出「关联目标」列；产品、团队等维度提供另一组正交视角，两边都能挂。
4. **两屏一体**：顶栏在目标画布与任务表之间切换；任务表里点关联目标跳回画布，画布里点编号打开 Gitea issue。

## 快速开始

```bash
npx chasun init my-okr
cd my-okr
# 编辑 .env，填 GITEA_SERVER / GITEA_REPO（任务从这台 Gitea 来）
npm install
npm start
```

打开 <http://localhost:3001>。

- 需要 **Node ≥ 22.13**（任务表用了 `node:sqlite`）。
- 脚手架只铺文件，不替你跑 `npm install`；`.env` 里至少要有 Gitea 地址和仓库。
- 顶栏 / 浏览器标题显示的系统名默认取本项目 `package.json` 的 `name`（中文也行，如 `"name": "逐日研发管理"`）；想单独指定就配 `.env` 里的 `APP_NAME`（优先于 package.json）。改完重启生效。
- 只想看、不想让人改：`READONLY=1 npm start`。编辑入口会消失，写接口一律 403。
- Gitea OAuth 登录是可选的：登录后可以用本人身份往 issue 写评论，不登录不影响其它功能。

> 包还没发布到 registry 时，可以 `node bin/chasun.mjs init my-okr` 从源码铺项目；本地试装见 [doc/development.md](./doc/development.md)。

## 部署

团队访问时，把服务跑在服务器上，前面挂 nginx。最短路径：

```bash
npm ci
npm run build
HOST=127.0.0.1 PORT=3001 npm start
```

systemd 单元、nginx 反代、子路径挂载（`/chasun/`）、Gitea OAuth 登录等场景见
[doc/deployment.md](./doc/deployment.md)；Jenkins 打包与制品库流程见 [DEPLOY.md](./DEPLOY.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [doc/configuration.md](./doc/configuration.md) | 环境变量全表、构建期变量、只读模式 |
| [doc/deployment.md](./doc/deployment.md) | systemd、nginx 反代、子路径挂载、Gitea OAuth 登录 |
| [doc/development.md](./doc/development.md) | 源码开发、生产构建、本地 tarball 试装、测试入口 |
| [doc/format.md](./doc/format.md) | OKR.md 新老两套格式、字节级写回规则、`DIMENSIONS.md` / `# dimensions` 段完整写法 |
| [doc/architecture.md](./doc/architecture.md) | 目录结构、关键不变量、配色规范、API 速览、测试 |
| [doc/design.md](./doc/design.md) | 设计决策：刷新机制、KR 行数预算、分享链接、搜索、任务表性能 |
| [doc/shortcuts.md](./doc/shortcuts.md) | 画布 / 任务表全部键盘快捷键 |

## 不做的事

- 不做 KR 打分、进度条
- 不做多人协同 / CRDT
- 不做外部文件自动监听（手动 `git checkout OKR.md` 即可）
- 不做 PDF 导出、移动端适配、权限系统

## 许可证

[MIT](./LICENSE)

---

由 chasun contributors 维护。界面截图使用演示数据。
