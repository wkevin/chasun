# 配置与环境变量

`template/env.example` 是**用户要填的那几项**（`chasun init` 铺进新项目的 `.env` 就是它）；
这一页是**完整清单**（含少碰的高级项）。`.env` 被 `.gitignore` 挡住，改它不影响别人。

前后端都认这份 `.env`：Vite（构建期）读它，后端（`npm start` / `npm run dev:server`）
在启动时也会把它灌进 `process.env`（见 `server/config.ts` 的 `loadDotEnv`）。
规则跟 Vite 一致——**真实环境变量压过 `.env` 里的同名值**，所以 systemd 的
`EnvironmentFile`、shell 里 `export` 的都优先。

> **旧配置要改名**：本程序自己的变量不再带 `OKR_` 前缀（`OKR_GITEA_SERVER` → `GITEA_SERVER`、
> `OKR_READONLY` → `READONLY`…）。两个例外：`OKR_PATH` → `MD_PATH`（`PATH` 是系统保留变量），
> `OKR_BASE` → `CHASUN_BASE`（`BASE` 太通用，容易和别的工具撞名）。
> 升级后旧变量名一律不再读取，`.env` 和 systemd / shell 里设过的都要按新名字改一遍。

## 必填

| 变量 | 默认 | 说明 |
|---|---|---|
| `GITEA_SERVER` | 空 | Gitea **API** 根（**带主机**，服务端 fetch 用），例 `http://gitea.example.com/api/v1`。**必填**，不配任务表 / issue 代理都不工作 |
| `GITEA_REPO` | 空 | 本仓库（owner/repo）。**必填**；组织（@ 提及候选）默认取它的 owner |
| `GITEA_TOKEN` | 空 | Gitea 访问令牌。**私有仓库 / Gitea 要鉴权时才配**。后端带着它去代取 issue，**token 不落浏览器** |

## 常用

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | 空（所有网卡） | 监听地址。**放 nginx 后面时设成 `127.0.0.1`**，别让接口直接暴露（这服务没有鉴权） |
| `PORT` | `3001` | Express 监听端口 |
| `READONLY` | 空 | 设成 `1`/`true`/`yes`/`on` 进入只读模式，见下 |
| `OKR_ENABLE` | 开 | `0`/`false`/`off` = 关闭 OKR 视图：只显示任务表，左上角「OKR \| Task」切换和任务表的「OKR」列隐藏。**没有 OKR.md 时效果相同**，不用特意配 |
| `DATA_DIR` | 空 | 数据根。设了它，`OKR.md` / `DIMENSIONS.md` / `data/tasks.db` / `data/sessions.db` 的默认位置全落在这底下（部署时推荐）。单项仍可用 `MD_PATH` 等覆盖 |
| `APP_NAME` | 数据根 `package.json` 的 `name`，再没有就是「逐日」 | 顶栏品牌位、浏览器标题显示的系统名。独立分发（`npx chasun init` 建出来的项目）默认自动取项目 package.json 的名字；名字写成中文也行（如 `"name": "逐日研发管理"`），配了 `APP_NAME` 就压过它 |
| `GITEA_OAUTH_CLIENT_ID` | 空 | Gitea OAuth2 应用的 client id（**公开客户端**不用 secret）。不配 = 不能登录 / 不能以本人身份写评论，其余功能照常 |
| `PUBLIC_URL` | `http://localhost:<PORT>/` | 浏览器看到的完整地址（挂在子路径 / 反代后面时填）。回调地址默认 = 它 + `api/auth/callback`，必须跟 Gitea 应用里登记的**逐字一致** |
| `ISSUE_TEMPLATE_REQ` | `.gitea/ISSUE_TEMPLATE/feature-request.yaml` | 「提需求」入口用的 issue 模板路径。各仓库的模板文件名未必一样，可以改。**配成空值 = 没有这个模板**，那个入口就不出现 |
| `ISSUE_TEMPLATE_BUG` | `.gitea/ISSUE_TEMPLATE/bug-report.yaml` | 「提 Bug」入口用的 issue 模板路径，同上 |

## 少碰的（都有合理默认值）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MD_PATH` | 数据根的 `OKR.md` | OKR 目标树文件。**可选**：没有它（或 `OKR_ENABLE=0`）时只显示任务表 |
| `DIMENSIONS_MD` | `OKR.md` 旁边的 `DIMENSIONS.md` | 维度登记表（产品 / 团队 / 区域……）独立文件。**不存在时退回读取 OKR.md 里的 `# dimensions` 段**；两处都有时以本文件为准。详见 [format.md](./format.md) |
| `US_CSV` | 数据根的 `UserStory.csv` | 用户故事清单（用户故事系统导出）。**每天都在变**，不进构建产物，前端运行时去取。**可选**，缺失时关联降级为空（页面也不提示） |
| `BACKUP_DIR` | `backups/` | 自动备份目录，保留最近 50 份 |
| `TASK_DB` | 数据根的 `data/tasks.db` | 任务表（SQLite）。部署时指到数据目录里，见根目录 `DEPLOY.md`。**需要 Node ≥ 22.13** |
| `SESSION_DB` | 数据根的 `data/sessions.db` | 会话库。**服务端机密**（存登录者的 Gitea token），别进制品包、别提交进库 |
| `TASK_SYNC_TTL` | `300` | 任务表多久同步一次 Gitea（秒）。`0` = 每次打开都同步 |
| `TASK_FORCE_COOLDOWN` | `10` | 手动「同步」的最小间隔（秒）：连点按钮 / 脚本刷 `?refresh=1` 时，距上次**成功**同步不到这个时长就返回 429，不再问 Gitea。只按成功计时，上次失败可立即重试 |
| `GITEA_WEB` | 从 `GITEA_SERVER` 去掉 `/api/v1` | Gitea 网页根（OAuth 端点、issue 链接都用它） |
| `GITEA_ORG` | 仓库的 owner | 评论里的 @ 提及只在这个组织里找人 |
| `GITEA_OAUTH_CLIENT_SECRET` | 空 | 只有建成**机密**客户端才需要；公开客户端 + PKCE 不依赖它 |
| `GITEA_OAUTH_SCOPES` | `openid profile email groups` | 申请的身份信息范围 |
| `AUTH_REDIRECT_URI` | `PUBLIC_URL` + `api/auth/callback` | 回调地址。必须跟 Gitea 应用里登记的逐字一致 |
| `SESSION_SECRET` | 自动生成（落 `data/.session-secret`） | 会话 cookie 的签名密钥。**换掉它 = 所有人重新登录**（也是唯一的「踢所有人」手段） |
| `SESSION_TTL` | `604800`（7 天） | 会话有效期（秒）。**滑动窗口**：活跃用户剩余不足一半时自动续期，持续闲置这么久才掉线 |
| `SESSION_ABSOLUTE_TTL` | `2592000`（30 天） | 会话绝对寿命上限（秒）：不管怎么续，从首次登录起超过它必须重新登录。设 `0` = 不设上限 |
| `OAUTH_STATE_TTL` | `600` | OAuth `state` + PKCE 的一次性 cookie 有效期（秒） |
| `IDENTITY_TTL` | `60` | 身份缓存多久（秒）：在 Gitea 里改了团队，一分钟内反映到页面上 |
| `IDENTITY_MAX_STALE` | `600` | 身份查询失败时，最多沿用多久以前的缓存（秒） |
| `TEAMS_TTL` | `600` | 组织团队列表的缓存时长（秒） |
| `AUTH_FETCH_TIMEOUT_MS` | `5000` | 查 Gitea 身份时的超时（毫秒） |
| `COOKIE_SECURE` | 空 | cookie 加 `Secure`。**只有 HTTPS 才该开** —— 线上目前是 HTTP |
| `ADMIN_TEAM` | `owners` | 哪个 Gitea 团队算 admin（不区分大小写） |
| `DEV_TEAM` | `dev` | 哪个团队算 dev |
| `STORY_WEB` | 空 | 用户故事系统的网页根。**可选**：不配只显示标识、不出链接 |
| `STORY_WORKSPACE` | 空 | 用户故事挂在哪个工作区下面。**可选** |
| `DIST_WEB` | `dist/web` | 前端产物目录（自建部署时用；一般不用动） |
| `CHASUN_BASE` | `/` | 挂载路径。挂到子路径用 `CHASUN_BASE=/chasun/`（要带结尾斜杠）。**运行期生效**：服务端把 app 挂到前缀下，并把前缀注入 `index.html`，同一份产物换路径不用重新构建。详见 [deployment.md](./deployment.md) |

`MD_PATH` 不存在时不会拒绝启动：`/api/tree` 返回空树，前端直接落在任务表
（等同于 `OKR_ENABLE=0`）。文件是否存在**每次请求现看**，服务运行期间补上
OKR.md，刷新页面即可看到画布。**写之前总会先把当前文件留一份快照**，
所以删错了可以随时回滚。

## 构建期变量（`vite build` 时给）

站点地址（Gitea / 用户故事系统）已改由 `/api/capabilities` 在运行期下发，
换一台 Gitea 不用重新 build。构建产物还用**相对 base**（`./`），挂载路径
由服务端运行期注入（见上面的 `CHASUN_BASE`）。构建期只剩这一样：

| 变量 | 默认 | 说明 |
|---|---|---|
| `KR_LINES` | `auto` | 卡面上**整张卡的 KR 区**几行（`auto` = 从数据里取），见 [design.md](./design.md) |

> 也写在 `.env` 里就够（Vite 会读 `.env`）。

## 只读模式（服务器部署）

```bash
READONLY=1 npm start
```

打开后：

- 所有写接口（`POST` / `PATCH` / `PUT` / `DELETE`）一律 **403 `READ_ONLY`**，
  读接口照常工作。闸门是装在路由之前的一层中间件，不依赖每个路由自己记得检查。
- `GET /api/capabilities` 返回 `{ readOnly: true, canEdit: false, ... }`，前端据此把
  **所有编辑入口一起藏掉**：详情里的「✎ 编辑」不出现。
  （`source` 是 OKR.md 的路径与修改时间 —— 页面靠它说清“你看到的这一版是什么时候的”。）
- 因此不会出现「界面看着能改，点下去 403」——前后端读的是同一个开关。

本地开发时它照样有用 —— `npm run dev` + `READONLY=1` 就是“能看不能改”。
