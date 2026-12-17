# OKR 画布 · 全栈部署指导

## 角色与数据流

```
Jenkins ──(打 tar 包)──▶ 制品库 ◀──(curl 拉包)── Nginx/Caddy server
  拉代码 · npm ci · build · test      │           解压即跑 · nohup 常驻
                                      └── 运行时数据目录（独立、不被覆盖）
```

如果 Jenkins 与 Server 在同一台机子，则可以省去 打包、制品库、拉包 3 步骤。

## Jenkins 编译（Build + 打制品包）

### Build

```bash
cd canvas
npm ci                     # 装依赖（含构建工具，锁定版本）
npm run build              # = `vite build && tsc -p tsconfig.node.json`。后端没有编译产物，
npm test                   # 全部测试（建议做门禁）
```

跑的是 `tsx server/index.ts`（直跑 TS），所以"编译"主要指 `dist/web/`。

> 编辑入口现在只看服务器（`canEdit` = 没开 `READONLY`），构建产物里**有**编辑功能。
> 要锁成「能看不能改」就在 `.env` 里加 `READONLY=1`（见下文「线上的那份是只读的」）。

### 打包

```bash
VERSION=1.0.0                                    # 跟本次构建版本一致
tar -czf okr-md-$VERSION.tar.gz \
  -C . \
  --exclude='canvas/backups' \
  --exclude='canvas/node_modules/.cache' \
  canvas/dist/web canvas/server canvas/shared canvas/node_modules \
  canvas/package.json canvas/package-lock.json canvas/.env
```

这个包里已经包含：`dist/web/`（前端产物）+ `server/`、`shared/`（后端源码，tsx 直跑）+
`node_modules/`（装好的依赖）+ `package.json`。**拿到 server 上解压就能跑**。

把 `okr-md-$VERSION.tar.gz` 上传到制品库。

> 想给 candy 减负：制品包里 `node_modules` 用 `npm ci --omit=dev` 装（只留运行时依赖，
> `tsx` 在 dependencies 里，够用）。构建和测试那一步仍用完整 `npm ci`。

## server 部署

### 获取文件（Server 与 Jenkins 同机时跳过）

略

### 启动前后端

很多种方式：

- systemd
- pm2: `pm2 start server/index.ts --name okr --cwd /path/to/okr/canvas` —— **推荐**
- nohub: `nohup npm start`

健康检查：

```bash
curl -s http://127.0.0.1:3001/api/capabilities   # {"ok":true,...} 即活着
```

### 运行时数据

程序（`canvas/`）和**数据**是分开的。数据有四样，都不该跟着制品包走：

| 数据 | 默认位置 | 环境变量 |
|---|---|---|
| OKR.md | `canvas/` 的上一级 | `MD_PATH` |
| DIMENSIONS.md（维度登记） | `OKR.md` 旁边 | `DIMENSIONS_MD` |
| 任务表（SQLite） | 同上，`data/tasks.db` | `TASK_DB` |
| 登录会话（SQLite） | 同上，`data/sessions.db` | `SESSION_DB` |
| 会话签名密钥 | 同上，`data/.session-secret` | `SESSION_SECRET` |
| 自动备份 | `canvas/backups/` | `BACKUP_DIR` |

**数据库文件都归在 `data/` 子目录下**（`data/tasks.db`、`data/sessions.db`、
`data/.session-secret`），不跟 `OKR.md` 混在数据根里 —— 一眼能看出哪些是
「跑出来的」、哪些是「人写的」。

想把这些统一放到一个目录，设 `DATA_DIR` 就够（`MD_PATH` 等单项仍可覆盖）：

```bash
DATA_DIR=/srv/okr-data npm start
```

- `data/tasks.db` / `data/sessions.db` 用 WAL 模式，会多出 `*.db-wal` / `*.db-shm` 两个文件 ——
  **整个 `data/` 目录一起备份**，只拷单个 `.db` 会丢 WAL 里的数据。
  （停服后拷：`tasks.db-wal` 通常已被 checkpoint 掉；不停服就要连它一起拷。）
- `sessions.db` 存的是登录会话（含登录者的 Gitea access token，**服务端机密**）：
  权限跟 `OKR.md` / `tasks.db` 一样，别进制品包、别提交进库。
- 备份 `tasks.db` 就是拷文件（`sqlite3 tasks.db ".backup out.db"`，或者直接停服务后 `cp`）。
- 换 Postgres / MySQL：改 `server/tasks/db.ts` 那一层 SQL 就行，路由和前端拿到的形状不变。

> **任务表需要 Node ≥ 22.13**（用的是 Node 内置的 `node:sqlite`，不用装原生依赖）。

### 登录（Gitea OAuth2）

登录入口一直有，凭据没配时点「登录」只会提示「还没配 Gitea OAuth 应用」，其余功能照常。
**它只做认证，不做授权** —— 匿名照旧可读可写，目前只有**往 issue 上写评论**要登录。
「最新」评论预览不登录也能看：登录了用本人的 token，没登录用服务端 token；只取尾部
一页、最多 3 条，不拉评论列表 —— 展开一条就把 Gitea 上那条 issue 的评论翻一遍，
对 Gitea 是白白的压力。为了不给别人的 Gitea 添堵：本地同步过的编号才去问（同步是
全量，表里没有的直接 404）、同一个（token, 编号）60 秒内只问一次、并发请求合并、
出错不缓存；前端另有一层 30 分钟缓存。**完全不想让预览去读 Gitea 就设
`TASK_COMMENT_PREVIEW=0`**：接口直接 404、前端也不发请求，只保留写评论。

服务器上的 `.env`（**不要打进制品包**，那是每台机器自己的凭据）要加：

```
GITEA_OAUTH_CLIENT_ID=...       # 线上这个 OAuth 应用
SESSION_SECRET=...              # `openssl rand -hex 32`，生成一次，之后别换
PUBLIC_URL=https://okr.example.com/   # 建议钉死，别靠请求头推
```

**会话库**（`sessions.db`，`SESSION_DB`）要放在数据目录里 —— 里面是登录者的
Gitea access token，服务端机密；丢了它只是所有人要重登。

线上这个 OAuth 应用在 Gitea 里建一次（任意登录用户，设置 → 应用 → OAuth2 应用；
用 API 建要带 `write:user` scope 的 token）：

- 名称：`chasun`
- 重定向 URI：`https://okr.example.com/api/auth/callback`
- 公开客户端（不勾「机密客户端」）即可：chasun 是公开客户端 + PKCE，不依赖 secret

**本地开发不用共享线上这个应用**：每个开发者在 Gitea 上给自己建一个
（回调地址只填 `http://localhost:5173/api/auth/callback`），把 `client_id` 写进本机的
`.env`（`.env` 在 gitignore 里）。不配也能开发 —— 登录之外的功能都不依赖它。

### nginx/candy 反代

- caddy
  ```caddyfile
  okr.example.com {
      reverse_proxy 127.0.0.1:3001
  }
  ```
  替换 `okr.example.com` 为你真实的域名。Caddy 会自动申请/续期 HTTPS 证书。
- naginx
  ```default.conf
  location /chasun/ {
          # 结尾**不要**带斜杠：后端自己认 /chasun 前缀（CHASUN_BASE），
          # nginx 再剥一次的话 Express 收到 /api/… 就 404 了
          proxy_pass http://localhost:3001;
          proxy_set_header Host $host;
          proxy_set_header X-Real-IP $remote_addr;
          client_max_body_size 200M;
      }

  # 老地址 /okr 之前发出去的链接（书签、报告里的超链接）别断：带参数一起转过去
  location /okr/ { return 301 /chasun/$is_args$args; }
  location = /okr { return 301 /chasun/; }

  # 任务表的列表接口（/api/tasks）在 issue 上千条时有几百 KB —— 开 gzip 省带宽
  gzip on;
  gzip_types application/json;
  gzip_min_length 1024;
  ```

注意适当修改 okr/canvas/.env

```
CHASUN_BASE=/chasun/
```

### 线上的那份是只读的

编辑入口由服务器决定（`canEdit` = 没开 `READONLY`）。要让线上「能看不能改」，
在 `.env` 里加一行：

```
READONLY=1
```

这样所有写接口（PATCH / POST / DELETE）一律 403，界面上的「✎ 编辑」也不出现 ——
界面没入口，接口也堵着，不会出现「看着能改，点下去 403」。

**任务表是另一回事**：它写的是**自己的本地库**（`tasks.db`），不碰 OKR.md，
所以线上那份产物里任务表照样能改 —— 改不了的是 `READONLY=1` 打开时
（同一个闸门，PATCH `/api/tasks/*` 也 403）。反过来，**同步**（把 Gitea 的最新
状态拉到本地库）走 GET，只读模式下照常工作。
