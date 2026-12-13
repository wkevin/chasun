# 逐日 (chasun)

这个目录是一份独立运行的 OKR 看板：

- `OKR.md` —— 数据源，直接改它就等于改数据（页面上的编辑也会写回这里）。
- `.env` —— Gitea 配置。**至少填 `OKR_GITEA_SERVER` 和 `OKR_GITEA_REPO`**。
- `data/`（`tasks.db` / `sessions.db` / `.session-secret`）与 `backups/` —— 运行时生成，不要提交进版本库。

## 跑起来

```bash
npm install
npm start
```

打开 <http://localhost:3001>。

## 第一次用

1. 编辑 `.env`，填自己的 Gitea 地址和仓库。
2. 私有仓库再填 `OKR_GITEA_TOKEN`。
3. 想登录 / 在页面上写评论，就在 Gitea 建一个 OAuth2 公开客户端
   （回调地址 `<你的地址>/api/auth/callback`），把 client id 填进 `.env`。

## 只想看、不想让人改

```bash
OKR_READONLY=1 npm start
```

界面上的编辑入口会消失，写接口一律 403。
