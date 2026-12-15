import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { normalizeKrBudget } from './shared/config.ts';
import { DEFAULT_APP_NAME, appNameFromPackage, normalizeAppName } from './shared/appName.ts';
import { injectRuntime } from './shared/indexHtml.ts';

/**
 * 挂载路径（只影响**开发模式**；构建产物用相对 base，见下面的 `base`）。
 *
 * 开发时前端由 Vite 自己托管，代理和页面地址都得跟 `CHASUN_BASE` 走：
 * `CHASUN_BASE=/okr/` 时接口在 `/okr/api`，页面在 `/okr/`。
 *
 * 结尾的斜杠一律补上：`import.meta.env.BASE_URL` 后面是直接拼文件名的，
 * 少了斜杠就会去请求 `/okrapi/…`。
 */
function normalizeBase(base: string): string {
  if (base === '' || base === '/') return '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * 开发模式下把 UserStory.csv 发出去。
 *
 * 生产由 server/ 的 `/UserStory.csv` 提供（服务器模式自带这份文件），
 * 开发时它在仓库根目录、vite 够不着，所以这里补一个路由。生产构建不装
 * 这个插件（apply: 'serve'）。
 */
function serveUserStoryCsv(csvPath: string): Plugin {
  return {
    name: 'serve-user-story-csv',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/UserStory.csv', (_req, res, next) => {
        if (!existsSync(csvPath)) {
          next();
          return;
        }
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        // 和服务器模式一样带上 Last-Modified：
        // 前端靠它说清"这份用户故事是哪天的"。
        res.setHeader('Last-Modified', statSync(csvPath).mtime.toUTCString());
        res.end(readFileSync(csvPath));
      });
    },
  };
}

/**
 * 开发模式下认部署名（口径跟 server/config.ts 的 resolveAppName 一致）：
 *
 *   1. `APP_NAME`（环境变量 / `.env`，`loadEnv` 已经合过，真实环境变量优先）；
 *   2. 数据根 `package.json` 的 `name`；
 *   3. 默认「逐日」。
 *
 * 开发模式 Vite 自己发 `index.html`，不在这里认名字的话首屏只能先亮「逐日」，
 * 等 `/api/capabilities` 回来才换成 `.env` 里的 `APP_NAME` —— 刷新时就闪一下。
 */
function devAppName(env: Record<string, string>): string {
  const explicit = normalizeAppName(env.APP_NAME);
  if (explicit) return explicit;
  const dataRoot = env.DATA_DIR?.trim() ? path.resolve(env.DATA_DIR.trim()) : path.resolve(__dirname, '..');
  try {
    const file = path.join(dataRoot, 'package.json');
    if (existsSync(file)) {
      const fromPkg = appNameFromPackage(JSON.parse(readFileSync(file, 'utf-8')));
      if (fromPkg) return fromPkg;
    }
  } catch {
    /* 读不懂 / 不是合法 JSON：当没配 */
  }
  return DEFAULT_APP_NAME;
}

/**
 * 开发模式下把部署名写进页面（`window.__OKR_APP__` + `<title>`）。
 *
 * 跟生产走同一份注入逻辑（shared/indexHtml.ts），首屏直接是对的名字。
 * 挂载前缀不在这儿注入：开发模式的 base 由 Vite 自己管。
 */
function injectDevAppName(appName: string): Plugin {
  return {
    name: 'inject-dev-app-name',
    apply: 'serve',
    transformIndexHtml(html) {
      return injectRuntime(html, { appName });
    },
  };
}

export default defineConfig(({ command, mode, isPreview }) => {
  /**
   * 构建配置从两处读，命令行优先：
   *   - 命令行 / shell 的真实环境变量（`CHASUN_BASE=/okr/ npm run build`）
   *   - `.env` / `.env.<mode>` 文件（配一次就长期生效）
   *
   * 后者**不会**自己进 `process.env` —— vite 是先解析配置、再去读 .env，
   * 所以配置文件里要用必须显式 loadEnv。第二个参数是目录，第三个是前缀，
   * 传空串表示不按 `VITE_` 过滤（我们要的是 `CHASUN_BASE`，没有 VITE_ 前缀）。
   * loadEnv 内部本来就让真实环境变量压过文件里的同名值。
   */
  const env = loadEnv(mode, __dirname, '');
  /**
   * 构建用**相对 base**（`./`）：产物里是 `./assets/…`，服务端发
   * `index.html` 时注入 `<base href>` 和 `window.__OKR_BASE__`（见
   * server/app.ts），同一份产物因此可以挂在任意子路径，换路径不用重新构建。
   *
   * 开发模式仍用绝对前缀（Vite dev server 要它来发页面和配代理）。
   */
  const base = command === 'build' ? './' : normalizeBase(env.CHASUN_BASE ?? '/');
  /** 用户故事数据源。默认与 OKR.md 同级；**不能 import server/config.ts** ——
      那个模块在求值时读 process.env，拿不到 .env 文件里的值。 */
  const usCsvPath = env.US_CSV ?? path.resolve(__dirname, '..', 'UserStory.csv');
  /** 卡面上整张卡的 KR 区几行（-1 = 从数据里取，0 = 不限），规则见 shared/config.ts */
  const krBudget = normalizeKrBudget(env.KR_LINES);

  return {
    base,
    // 用 define 而不是 envPrefix：环境变量已经不带统一前缀，envPrefix 会把
    // US_CSV 这类服务端文件系统路径也一并暴露到前端产物里。define 精确到这一个键。
    //
    // 站点地址（Gitea / 用户故事系统）**不**在这儿烤 —— 它们由 `/api/capabilities` 在
    // 运行期下发（见 web/config.ts 的 setRuntimeLinks），换一台 Gitea 不用重新 build。
    define: {
      'import.meta.env.KR_LINES': JSON.stringify(String(krBudget)),
    },
    plugins: [
      react(),
      // 开发时把 CSV 也发出去，好让前端那条「运行时去取」的路径在本地也是真的
      serveUserStoryCsv(usCsvPath),
      // 开发模式首屏就显示对的部署名（生产由 server/app.ts 注入）
      injectDevAppName(devAppName(env)),
    ],
    root: '.',
    publicDir: 'public',
    server: {
      port: 5173,
      proxy: {
        // 跟着 base 走：挂在 /okr/ 时开发环境的接口也在 /okr/api
        [`${base}api`]: {
          target: 'http://localhost:3001',
          changeOrigin: true,
          // 把浏览器实际用的 Host / 协议用 X-Forwarded-* 带给后端。
          //
          // **为什么需要**：上面 changeOrigin 会把 Host 改成 localhost:3001，
          // 后端就以为自己是 3001 —— 登录回调地址（redirect_uri）于是被拼成
          // 3001 的，Gitea 把浏览器跳回 3001（那份 dist/web 产物），而不是
          // 你正在用的 5173。带上 X-Forwarded-Host，后端才认得「用户是从哪进来的」。
          xfwd: true,
        },
      },
    },
    build: {
      outDir: 'dist/web',
      emptyOutDir: true,
    },
    resolve: {
      alias: {
        '@shared': path.resolve(__dirname, 'shared'),
        '@web': path.resolve(__dirname, 'web'),
      },
    },
  };
});
