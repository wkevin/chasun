/**
 * Express 入口：只负责监听端口，app 本身在 app.ts（便于测试直接引入）。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { createApp } from './app.ts';

const app = createApp();

const hasUi = existsSync(path.join(config.distWeb, 'index.html'));

/**
 * HOST 设了就只绑那一段地址（nginx 反代场景用 127.0.0.1），
 * 没设就沿用"所有网卡"（部署在公网前先看 doc/deployment.md 的安全说明（HOST / READONLY））。
 */
const onListening = () => {
  console.log(
    `[okr-md] listening on http://${config.host ?? '0.0.0.0'}:${config.port}`
  );
  console.log(`[okr-md] md path: ${config.mdPath}`);
  console.log(`[okr-md] dimensions path: ${config.dimensionsPath}`);
  console.log(`[okr-md] task db: ${config.taskDbPath}`);
  console.log(`[okr-md] base path: ${config.base}`);
  if (!hasUi) {
    console.warn(
      `[okr-md] dist/web/index.html 不存在；前端 UI 不可用。运行 \`npm run build\` 然后重启。`
    );
  }
};

if (config.host) app.listen(config.port, config.host, onListening);
else app.listen(config.port, onListening);