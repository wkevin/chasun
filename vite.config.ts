import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { normalizeKrBudget } from './shared/config.ts';

/**
 * 挂载路径。
 *
 * 默认 `/` —— 部署在站点根目录时什么都不用配。挂到子路径（比如 `/okr/`）就
 * 设 `OKR_BASE=/okr/`，构建产物里的 `index.html` 会引用 `/okr/assets/…`，
 * 前端请求接口也会跟着走 `/okr/api/…`。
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

export default defineConfig(({ command, mode, isPreview }) => {
  /**
   * 构建配置从两处读，命令行优先：
   *   - 命令行 / shell 的真实环境变量（`OKR_BASE=/okr/ npm run build`）
   *   - `.env` / `.env.<mode>` 文件（配一次就长期生效）
   *
   * 后者**不会**自己进 `process.env` —— vite 是先解析配置、再去读 .env，
   * 所以配置文件里要用必须显式 loadEnv。第二个参数是目录，第三个是前缀，
   * 传空串表示不按 `VITE_` 过滤（我们要的是 `OKR_BASE`，没有 VITE_ 前缀）。
   * loadEnv 内部本来就让真实环境变量压过文件里的同名值。
   */
  const env = loadEnv(mode, __dirname, '');
  /** 挂到子路径下时由 OKR_BASE 指定，默认站点根 */
  const base = normalizeBase(env.OKR_BASE ?? '/');
  /** 用户故事数据源。默认与 OKR.md 同级；**不能 import server/config.ts** ——
      那个模块在求值时读 process.env，拿不到 .env 文件里的值。 */
  const usCsvPath = env.OKR_US_CSV ?? path.resolve(__dirname, '..', 'UserStory.csv');
  /** 卡面上整张卡的 KR 区几行（-1 = 从数据里取，0 = 不限），规则见 shared/config.ts */
  const krBudget = normalizeKrBudget(env.OKR_KR_LINES);

  return {
    base,
    // 用 define 而不是 envPrefix：envPrefix: 'OKR_' 会把 OKR_US_CSV 这类服务端
    // 文件系统路径也一并暴露到前端产物里。define 精确到这一个键。
    //
    // 站点地址（Gitea / 用户故事系统）**不**在这儿烤 —— 它们由 `/api/capabilities` 在
    // 运行期下发（见 web/config.ts 的 setRuntimeLinks），换一台 Gitea 不用重新 build。
    define: {
      'import.meta.env.OKR_KR_LINES': JSON.stringify(String(krBudget)),
    },
    plugins: [
      react(),
      // 开发时把 CSV 也发出去，好让前端那条「运行时去取」的路径在本地也是真的
      serveUserStoryCsv(usCsvPath),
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
