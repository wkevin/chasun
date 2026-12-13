# 架构

## 目录

```
shared/       前后端共享类型（TreeNode / KR / Description / Span / Dimension）
              + links（关联尾巴：#ABC / #issue / [维度:路径]）
server/
  domain/     parser / renderer / mutations / renumber / lock
  storage/    锁 + 备份 FIFO + I/O
  routes/     REST 路由 + zod 校验
  tasks/      任务表：gitea（拉 issue）/ derive（关联 OKR·优先级·难度·状态推导）
              / db（SQLite）/ sync（同步编排）/ routes（/api/tasks）
  tests/      单元 + 集成测试（vitest + supertest）
web/
  flow/       FlowCanvas + 自定义 OKRCard + dagre 布局
  store/      Zustand treeStore（树 + 折叠 + 选中 + tab + 搜索 + saveState）
              taskStore（任务表）/ uiStore（视图切换、面板宽度…）
  components/ Toolbar / TabStrip / SearchBar / EditPanel / Toasts / InlineRich（行内标记）
              / DimensionSidebar（左侧维度栏）/ TaskListView（任务列表）
  styles/     global.css（主题 token 全在这）
  utils/      inline（粗体 + 公式的解析与渲染）/ krFit（离屏量尺）/ highlight（搜索）
              / dimensions（维度标记 → 圆点，通用维度）
  api/        fetch 客户端，统一响应信封 / issues（Gitea 查表）/ tasks（任务表）
public/       原样发出去的静态文件（gitea.svg：顶栏那个 Gitea 图标）
scripts/
  browser-smoke.mjs  端到端浏览器冒烟测试（CDP 驱动真实页面）
```

## 关键不变量

`parse(original) → serialize(tree)` 字节级一致（`server/tests/roundtrip.test.ts` 守护）。
任何结构性变更（增删节点、增删 KR、reparent）后必须 `reassignIds()`，保证跨请求寻址稳定。

## 配色：只有一份，在 `web/styles/global.css`

界面跟着系统的深浅色走（`prefers-color-scheme`），**没有手动开关**。
颜色全部是 `:root` 上的 CSS 变量：浅色一套值，`@media (prefers-color-scheme: dark)` 里换另一套。

**组件里不要写死颜色。** 写死的地方深色模式下必然出问题，而且坏法很隐蔽：
底色还是浅的，字却跟着主题翻成了浅色 —— 于是字直接消失在底色里
（详情面板里用户故事那一块，淡蓝底上的正文对比度只有 1.0，肉眼看就是“字没了”）。

新增颜色时的规矩：

- **底 + 字成对**地加（`--us-bg` / `--us-fg-link` …）。深色下这一对要**一起翻**：
  浅色下的「淡底黑字」，深色下是「深底浅字」。色相不变（蓝 = 用户故事、绿 = Gitea issue），
  变的是明暗 —— 「淡底 = 弱信息」这套分层不能塌。
- 画布上的装饰（网格点、连线、缩略图）也在 CSS 里。React Flow 把这些颜色当 SVG
  **呈现属性**写上去，而呈现属性的优先级低于任何 CSS 规则 —— 所以 CSS 盖得住，
  JS 那边不用再自带一套色。

## 测试

```bash
npm test                    # 单元 / 集成测试
npm run test:roundtrip      # 单独跑 parse → serialize 字节级相等
npm run smoke               # 浏览器冒烟：重建前端 → 起沙箱 server → 真实 Chrome → 验证写回路
```

`npm run smoke` 自带沙箱：把 `OKR.md` 复制到 `mkdtempSync()` 临时目录里跑，**不碰真实文件**。
期望值全部从 `/api/tree` 取（顶层 O 的个数、各层节点数…），不写死 —— 文档随讨论结果改结构，
写死的数字下一次迭代就会把冒烟测成一片红，而那些红与程序对错无关。

它**跑之前会先 `vite build`**：脚本开的是 Express，发的是构建产物，
不重建就等于拿旧 bundle 做端到端测试 —— 新代码一行测不到，而且测试会全绿，比没有测试更坏。

那份产物建在 **`dist/smoke/`**，不是 `dist/web/`：冒烟跑的是临时沙箱、服务器没开只读，
而 `dist/web/` 是要发出去的那份。两者分开，互不污染。

冒烟的最后一节反过来验只读模式：另起一台 `OKR_READONLY=1` 的服务器，
确认详情里没有「✎ 编辑」、Shift+Enter 进不去编辑态、快捷键面板里也不列那条。

## API 速览

写接口统一返回 `{ data: { node?, kr?, tree } }`，失败 `409` 表示文件锁冲突，前端可重试。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/tree` | 完整树 |
| GET | `/api/node/:id` | 单节点 |
| PATCH | `/api/node/:id` | `{ title?, status?, descriptions? }` |
| POST | `/api/node` | `{ parentId, level, title, status? }` |
| DELETE | `/api/node/:id` | 级联删除 |
| POST | `/api/node/:id/move` | `{ newParentId, position?, renumber? }` |
| PATCH | `/api/kr/:nodeId/:krId` | `{ text?, owner?, children? }` |
| POST | `/api/kr/:nodeId` | `{ text, owner? }` |
| DELETE | `/api/kr/:nodeId/:krId` | 删除 KR |
| GET | `/api/backups` | 备份列表 |
| POST | `/api/restore` | `{ backupFile }` 从备份还原（会先备份当前） |
| GET | `/UserStory.csv` | 用户故事清单（用户故事系统导出）。**不是接口的一部分**，只是把那份文件原样发出去 —— 前端按 `${BASE_URL}UserStory.csv` 取 |
| GET | `/api/tasks` | 任务表（SQLite）+ 元信息，**不含正文**。缓存过期时**先返回旧数据、同步在后台跑**（`meta.syncing` = 还在同步）；`?refresh=1` 无视缓存并等同步跑完（手动冷却期内返回 429 + `Retry-After`） |
| GET | `/api/tasks/:number` | 单条任务，**含正文** —— 展开那一行时取 |
| POST | `/api/tasks/sync` | 强制同步（脚本用；只读模式下 403 —— 页面上的「同步」走 GET；同样受手动冷却限制） |
| PATCH | `/api/tasks/:number` | `{ status?, priority?, difficulty?, dimensions?, production?, note?, extra? }`；`status` / `priority` / `difficulty` 传 `'auto'` = 回到自动推导，`dimensions` 按维度 key 分组（每个维度由人勾选，`[]` = 清空该维度） |

节点 ID 是结构性路径（`o_0` / `o_0_1` / `o_0_1_2`），跨多次解析稳定。
