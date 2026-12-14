# chasun

## 0.1.2

### Patch Changes

- e49b796: OKR_BASE 改为运行期生效：构建产物改用相对 base，服务端在 index.html 注入 `<base href>` 和 `window.__OKR_BASE__`。同一份构建现在可以挂在任意子路径，换路径只改 `.env` 重启即可，不再要求「构建期和运行期必须一致」。

## 0.1.1

### Patch Changes

- 3275b0d: fix: 标签图标透明撑满并适配深色模式
