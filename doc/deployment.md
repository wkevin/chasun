# 部署

页面和数据由同一个 Express 进程产出，所以 nginx 做的是**分工**：
自己发静态文件，把 `/api/` 转发给 Express。Express 那边只绑回环。

完整的 Jenkins 打包 / 制品库流程见根目录 [`DEPLOY.md`](../DEPLOY.md)，本文只讲运行时拓扑。

> 线上这份产物是**只读**的：编辑入口在构建期就没有了（`npm run build`）。
> 要“接口也不许写”，给 `.env` 加一行 `READONLY=1`（见 [configuration.md](./configuration.md)）。

## 1. Express（systemd）

```ini
# /etc/systemd/system/okr-md.service
[Unit]
Description=OKR.md canvas
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/okr/canvas
EnvironmentFile=-/etc/okr-md.env
ExecStart=/srv/okr/canvas/node_modules/.bin/tsx server/index.ts
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
```

```bash
# /etc/okr-md.env
HOST=127.0.0.1          # 只绑回环：这个服务没有鉴权，谁连上就能改 OKR.md
PORT=3001
MD_PATH=/srv/okr/OKR.md
BACKUP_DIR=/srv/okr/backups
READONLY=1          # 只给人看就留着；要能改就删掉这行
GITEA_TOKEN=xxx     # 仓库要 token 才配（私有 / 鉴权）；公开仓库留空即可
```

```bash
cd /srv/okr/canvas && npm ci          # tsx 已在 dependencies 里，--omit=dev 也能跑
cd /srv/okr/canvas && npm run build   # 产出 dist/web/
chown -R okr:okr /srv/okr             # OKR.md 和 backups/ 要对运行用户可写
systemctl enable --now okr-md
```

`OKR.md` 放在**服务进程能写**的地方（`BACKUP_DIR` 同理）——写之前会先备份，
目录不存在或没权限时每个写请求都会失败。

## 2. nginx

```nginx
server {
    listen 80;
    server_name okr.example.com;

    # 指到 dist/web/ —— 构建产物是 ./assets/xxx.js 这样的相对路径，
    # root 对上就能解析，不用改 vite 的 base
    root /srv/okr/canvas/dist/web;
    index index.html;

    # 数据与写回
    location /api/ {
        # 结尾**不要**加斜杠：proxy_pass 带 URI 时 nginx 会用 / 替换掉匹配到的
        # /api/ 前缀，/api/tree 会被转成 /tree，Express 那边直接 404。
        # 不带 URI 就原样透传，这正是这里要的。
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;

        # 后端收 10mb 的 JSON；nginx 默认只给 1m，超了会回一个 HTML 的 413，
        # 前端只能报“非 JSON 响应”，看不出是自己超的
        client_max_body_size 12m;
    }

    # 带 hash 的构建产物，可以放心长期缓存
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    # index.html 绝不能缓存：它里面写着当前那个 hash 的文件名，
    # 缓存住了就等于把整个部署钉死在旧版本上
    location = /index.html {
        add_header Cache-Control "no-store";
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

```bash
nginx -t && systemctl reload nginx
```

`location /api/` 是前缀匹配，比 `location /` 长，所以 `/api/*` 不会被
`try_files` 抢走，顺序不用调。

### 挂到子路径（`CHASUN_BASE=/chasun/`）

构建产物用相对 base，挂载路径在**运行期**决定：Express 发 `index.html` 时注入
`<base href="/chasun/">` 和 `window.__OKR_BASE__`，所以换子路径只改 `.env`、
重启服务即可，不用重新构建。

推荐让 Express 托管整个前缀（`DEPLOY.md` 的 `location /chasun/` 原样透传就是这种）。
如果像本节这样由 nginx 直接发静态文件，前端没有注入，会从地址栏自己推前缀 ——
此时 nginx 必须把 `/chasun/api/` 也代理到 Express，并且地址用带结尾斜杠的规范形式。

## 3. 部署顺序

```bash
cd /srv/okr/canvas && git pull
npm ci && npm run build        # dist/web 换新
systemctl restart okr-md        # 后端也要重启（tsx 直接跑 TS，没有编译产物）
```

> 数据库的版本升级在**服务启动时自动完成**（按版本阶梯升到当前版）。
> 换机器 / 搬数据：把**数据根整个拷过去**（`OKR.md`、`data/`、`backups/`），
> 新机器上把 `DATA_DIR` 指到它 —— `data/` 要整个拷，任务表是 WAL 模式，
> 只拷 `tasks.db` 会丢掉 `-wal` 里的数据。

HTTPS 交给 nginx 终结就行，浏览器只跟 nginx 说话，不存在混合内容的问题。
**这个服务没有授权**：谁能连上就能改写 OKR.md —— 线上那份产物没有编辑入口
（构建期定的），要连接口也堵住就设 `READONLY=1`。登录（见下）只解决
「你是谁」；目前只有**往 issue 上写评论**要登录。最后一条评论的预览不登录也能看
（登录了用本人 token，没登录用服务端 token；只取尾部一页，完整评论列表不拉，
要看去 Gitea。上游是别人的 Gitea：本地同步过的编号才去问、同一个编号 60 秒内
只问一次并合并并发请求，前端另有一层 30 分钟缓存；`TASK_COMMENT_PREVIEW=0`
可以整体关掉 —— 接口直接 404、前端也不发请求）。

## 系统名与页脚

顶栏品牌位显示的是**这套部署自己的名字**，来源按优先级：

1. 环境变量 `APP_NAME`（显式指定，最高优先）；
2. 数据根 `package.json` 的 `name` —— `npx chasun init` 建出来的项目
   （如 `my-okr/`）自动生效，零配置；写成中文品牌名（`"name": "逐日研发管理"`）也认；
3. 都没有就是默认名「逐日」（在 chasun 仓库里直接开发的场景）。

名字经 `/api/capabilities` 运行期下发，改名只需重启，不用重新构建；浏览器标签页标题
会一起换。页面底部有一行小字页脚：版权年份 + 系统名，并注明由逐日（chasun）引擎驱动
及其版本号。

## 登录（Gitea 账户）

登录入口一直在（顶栏右端）。走 Gitea 的 OAuth2（授权码 + PKCE）：用户是在 Gitea
自己的登录页上登录的，chasun 不碰密码。登录后顶栏右端显示名字和身份；凭据没配好时
点「登录」会跳回来提示缺什么。

**它只做认证，不做授权** —— 匿名照旧可读可写（除了写评论要登录）。哪些操作要
什么身份，是下一阶段的事。

```
GET  /api/auth/login     302 去 Gitea 登录页（state + PKCE 存在一次性签名 cookie 里）
GET  /api/auth/callback  Gitea 跳回来：验 state → 换 token → 问「你是谁」→ 建会话
POST /api/auth/logout    删掉服务端那条会话 + 清 cookie
GET  /api/auth/me        当前登录的人 + 他在 Gitea 里的身份
```

`GET /api/capabilities` 的返回多一个 `auth` 字段：`{ user, identity }`。

**身份从 Gitea 的组织团队来**（`server/auth/identity.ts`）：站点管理员或在
`Owners` 团队 → `admin`；在 `Dev` 团队 → `dev`；其余 → `guest`。原始的
`siteAdmin` / `teams` 一并返回。**不能**用仓库级的 collaborator permission ——
示例组织的团队是「仓库级 none + 单元级授权」，那个接口对 Dev 团队的人全返回 `none`。

**会话存在服务端**（SQLite，默认放在数据根的 `data/sessions.db`，`SESSION_DB` 可改）：
cookie 是签了名的（HMAC-SHA256，`SESSION_SECRET`），但里面**只有会话 id** ——
是谁、token 是什么都在库里。退出登录就删掉那一行，留着旧 cookie 也没用。

**滑动续期**：会话默认 7 天有效（`SESSION_TTL`），但不是从登录那一刻硬倒计时 ——
已登录的请求在剩余有效期不足一半时会自动顺延一个 TTL（库记录和 cookie 一起更新），
天天用就不会掉线；只有持续闲置满 TTL 才需要重新登录。另有绝对寿命
`SESSION_ABSOLUTE_TTL`（默认 30 天，设 `0` 关闭）：不管中间怎么续，从首次登录起
超过它必须重登，防止一个会话无限续命。

为什么不是纯无状态 cookie：**写评论要用登录者自己的 Gitea access token**，而它只在
登录那一刻出现过一次。这个 token 能直接操作 Gitea，所以放在服务端、不进 cookie。
身份每次现查 Gitea，缓存 `IDENTITY_TTL`（默认 60s）。

**Gitea token 会自动续期**：access token 的寿命远比会话短 —— Gitea 默认
`ACCESS_TOKEN_EXPIRATION_TIME = 3600`（1 小时），而 chasun 会话默认 7 天。登录时
chasun 会把 OAuth 响应里的 refresh token 和过期时间一起存进会话库，之后用到本人
token（评论预览 / 写评论）时若快过期，就先向 Gitea 续一次并写回库；并发请求共用
同一次续期。续期是**惰性**的（不是后台定时任务）：浏览器关着 / 页面闲置期间不续，
下次真正用到时再补 —— 所以隔几天再打开也能接着用，只要会话和 refresh token 都还没过期。
refresh token 被明确拒绝（`invalid_grant` / `invalid_token`）时才删掉会话、要求重新登录。

**升级前已存在的老会话没有 refresh token**：评论预览在本人 token 失效后会回退到
服务端 token（照常显示），写评论则要求重新登录一次；之后就能自动续。

Gitea 侧的 `REFRESH_TOKEN_EXPIRATION_TIME`（默认约 730 小时 / 30 天）要
**不短于** `SESSION_TTL`，否则会出现「会话还在、但已经续不了」——只能重新登录。

Gitea 侧要建一个 OAuth2 应用。**公开客户端**（`confidential_client: false`）就行 ——
chasun 走的是公开客户端 + PKCE，不依赖 secret；建成机密客户端也可以，把 secret 配进
`GITEA_OAUTH_CLIENT_SECRET`。用 API 建要带 `write:user` scope 的 token：

```bash
curl -X POST "$GITEA_SERVER/user/applications/oauth2" \
  -H "Authorization: token $WRITE_USER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"chasun","confidential_client":false,
       "redirect_uris":["http://gitea.example.com/chasun/api/auth/callback",
                        "http://localhost:5173/api/auth/callback"]}'
```

回调地址（`AUTH_REDIRECT_URI`，或 `PUBLIC_URL` + `api/auth/callback`）必须和
Gitea 应用里登记的**逐字一致**。两个都不写就按当前请求的协议 + 主机现拼 —— 本地从
5173 进来就回 5173，从 3001 进来就回 3001；现拼出来的地址同样得登记在应用里。
变量说明见 [configuration.md](./configuration.md) 的「常用」一节。

**多人开发不共享 secret**：每个开发者在 Gitea 上给自己建一个 OAuth2 应用
（设置 → 应用 → OAuth2 应用，回调地址填 `http://localhost:5173/api/auth/callback`），
把自己那对 id/secret 写进本机 `.env`（gitignore 里）。不配也能开发 ——
登录之外的功能都不依赖它。

> 线上是纯 HTTP：OAuth code 和会话 cookie 都在明文里传。能上 HTTPS 就上，然后开
> `COOKIE_SECURE=1`。

## 挂在子路径下（`/chasun/`）

默认挂在站点根。想挂到子路径，给构建一个 `CHASUN_BASE`。三选一：

**① 每次命令行给**（临时试、CI 里最灵活）

```bash
CHASUN_BASE=/chasun/ npm run build
```

**② 写进 `.env`**（配一次就长期生效，推荐）

```bash
CHASUN_BASE=/chasun/
```

之后直接 `npm run build`，什么都不用带。

> 这个变量不是密钥，可以进 git（`.gitignore` 挡了 `.env` 和 `.env.local`）——
> 部署路径记在版本里比记在某个人脑子里靠谱。真要进版本就另建一个
> `.env.production` 之类（文件名带 mode 后缀，只影响那个 mode 的构建）。

**③ 直接改 `package.json`**（就想钉死这一个部署）

```json
"build": "CHASUN_BASE=/chasun/ vite build && tsc -p tsconfig.node.json"
```

三种写法命令行都压过文件：`CHASUN_BASE=/ npm run build` 就能临时回到站点根。
结尾的斜杠不给也会自动补，但写上 `/chasun/` 更不容易被后来的人看漏。

配完之后 `index.html` 里的引用会变成 `/chasun/assets/…`，**接口也跟着 base 走**
（`/chasun/api/…` 而不是 `/api/…`）—— 整个应用自包含在一个前缀里，
跟站上别的 `/api` 打架不了。

后端也认这个前缀：Express 把整个 app 挂在 `CHASUN_BASE` 下（见 `server/app.ts` 末尾），
所以**构建和启动都要给同一个 `CHASUN_BASE`**。不一致时前端要的 `/chasun/api/…`
后端不认，页面能打开但一条数据都取不到。

nginx 那边最省事的一种：**整个前缀原样转给 Express**。Express 自己会发 `dist/web`，
也会自己剥前缀 —— 所以 `proxy_pass` 结尾**不要**带斜杠：

```nginx
server {
    listen 80;
    server_name okr.example.com;

    location /chasun/ {
        proxy_pass http://127.0.0.1:3001;   # 结尾不带斜杠：/chasun/api/tree 原样过去
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        client_max_body_size 200M;
    }
}
```

> 结尾**不能**带斜杠：带了 nginx 会自己把 `/chasun/` 换成 `/`，Express 收到的是
> `/api/tree`，再剥一次前缀就成了 404（挂在 `/chasun/` 下时，不带前缀的路径一律 404）。
>
> 没有 nginx 也行 —— Express 直接听 80 端口（`PORT=80`，要 root 或
> `setcap cap_net_bind_service=+ep`），`http://<ip>/chasun` 一样能开。

想让 nginx 自己发静态文件（Express 只管接口）也行：接口那段**原样透传**，
静态用 `alias` 指到 `dist/web`（后端接口已经跟着 base 走，不用改写）：

```nginx
server {
    listen 80;
    server_name okr.example.com;

    location /chasun/api/ {
        proxy_pass http://127.0.0.1:3001;        # 原样透传，后端自己剥 /chasun
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        client_max_body_size 200M;
    }

    location /chasun/ {
        alias /srv/chasun/canvas/dist/web/;     # 用 alias 而不是 root
        try_files $uri $uri/ /chasun/index.html;
    }
    location ~ ^/chasun/assets/ { expires 1y; add_header Cache-Control "public, immutable"; }
    location = /chasun/index.html { add_header Cache-Control "no-store"; }
}
```

`alias` 和 `root` 在子路径下不一样，是最容易踩的一个：

| | `/chasun/assets/x.js` 实际读的是 |
|---|---|
| `root /srv/chasun/canvas/dist/web;` | `/srv/chasun/canvas/dist/web/chasun/assets/x.js` ❌ |
| `alias /srv/chasun/canvas/dist/web/;` | `/srv/chasun/canvas/dist/web/assets/x.js` ✅ |

`root` 是「根目录 + 完整 URI」，`alias` 是「把 location 前缀换成这个目录」。
