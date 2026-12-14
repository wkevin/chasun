# Changesets

本目录由 [changesets](https://changesets.dev) 管理，用来记录「这次改动要不要发版、
发什么级别、CHANGELOG 写什么」。

## 日常流程

1. 改完代码后跑 `npm run changeset`（交互式）：
   - 空格选中 `chasun`，回车确认
   - 选 bump 级别：`patch`（修复）/ `minor`（新功能，兼容）/ `major`（破坏性变更）
   - 写一句面向使用者的说明（中文即可），会进 `CHANGELOG.md`
2. 生成的 `<随机名>.md` 随代码一起提交、一起走 PR。**纯内部重构、不改使用者体验的
   PR 不需要 changeset。**
3. 合并到 `main` 后，GitHub Actions（`changesets/action`）会自动开一个
   "chore: version packages" PR：消费所有 changeset，改 `package.json` 版本号并追加
   `CHANGELOG.md`。
4. 合并那个 PR 即自动 `npm publish` 并打 git tag（需要仓库配好 `NPM_TOKEN` secret）。

## 本地手动发版（没有 CI 时）

```bash
npm run changeset:version   # 消费 .changeset/*.md → 改版本号 + 写 CHANGELOG.md
git add -A && git commit -m "chore: version packages"
npm run changeset:publish   # prepack 会先 build；发布后自动打 vX.Y.Z tag
```

预发布版本线（`0.2.0-beta.0` 这类）用 `npx changeset pre enter beta` /
`npx changeset pre exit`，见 changesets 文档。
