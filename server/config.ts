/**
 * 后端配置。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  statSync,
  chmodSync,
  mkdirSync,
  renameSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { DEFAULT_APP_NAME, appNameFromPackage, normalizeAppName } from '../shared/appName.ts';

// 老代码 / 单测从 `server/config.ts` 取这两个名字，继续从这里导出
export { DEFAULT_APP_NAME, appNameFromPackage };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** node:sqlite 是 Node ≥ 22.5 才有的内置模块：惰性 require，老 Node 上只是搬不了库 */
const require = createRequire(import.meta.url);

/** 程序根 = `canvas/`，也就是 package.json 所在的地方 */
export const APP_ROOT = path.resolve(__dirname, '..');

/**
 * 加载 `.env` 里的配置进 `process.env`。
 *
 * 为什么要有这一层：`.env` 默认只有 Vite（构建期）会读，后端（`tsx server/…`）
 * 直接看 `process.env`，不会自己去读 `.env` —— 于是 `GITEA_TOKEN` 这类**运行时**
 * 变量在 `.env` 里写了也白写。这里在后端读配置之前把 `.env` 灌进 `process.env`，
 * 让「`.env` 配一次、前后端都能用」成立（`template/env.example` 头里就是这么说的）。
 *
 * 读两处，**当前工作目录优先**：
 *   1. `process.cwd()/.env` —— 脚手架建出来的项目目录（`npx chasun init` 之后，
 *      `npm start` 就在那里跑）。装成 npm 包时这是用户自己的配置。
 *   2. `APP_ROOT/.env` —— 在源码仓库里直接 `npm start` 时的那份。
 * 同一个文件只读一次；真实环境变量永远压过文件里的同名值。
 *
 * 规则（跟 Vite 的 loadEnv 一个口径）：
 *   - **真实环境变量压过 `.env` 里的同名值**：`process.env` 里已经有的就不再覆盖，
 *     这样 systemd 的 `EnvironmentFile`、shell 里 `export` 的都优先。
 *   - `.env` 不存在、或某一行看不懂，都不算错：照常往下走，相关项退回默认值。
 */
function loadDotEnv(): void {
  const files = [path.join(process.cwd(), '.env'), path.join(APP_ROOT, '.env')];
  const seen = new Set<string>();
  for (const envFile of files) {
    if (seen.has(envFile) || !existsSync(envFile)) continue;
    seen.add(envFile);
    let text: string;
    try {
      text = readFileSync(envFile, 'utf-8');
    } catch {
      continue;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      // 剥掉成对的引号（.env 里常见 `KEY="value"` / `KEY='value'`）
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // 真实环境变量优先：已经设了的就不覆盖
      if (key && !(key in process.env)) process.env[key] = value;
    }
  }
}

loadDotEnv();

/**
 * 数据根 = `canvas/` 的上一级，OKR.md 放在那里。
 *
 * 分成两个是因为程序和数据要能各自搬走：删掉 `canvas/` 重装一份，OKR.md 不受影响；
 * 只把 OKR.md 拷到别的机器，程序那边不用动。默认路径都从这两个常量推出来，
 * 免得升级时忘了改某一处。
 */
export const DATA_ROOT = process.env.DATA_DIR?.trim()
  ? path.resolve(process.env.DATA_DIR.trim())
  : path.resolve(APP_ROOT, '..');

/**
 * 旧版本把数据库直接放在数据根（`tasks.db` / `sessions.db` / `.session-secret`），
 * 新版本归到 `data/` 子目录下。
 *
 * **升级时自动搬一次**：新位置还没有、旧位置还在，就把它挪过去 ——
 * 不然升级完服务起来，任务表是空的（看着像数据丢了，其实只是没去新地方找）。
 * 搬不动（只读挂载之类）就留在原地，下次启动再试。
 */
function moveLegacyDataFiles(): void {
  // 测试里默认数据根是仓库本身，别动真数据；测试显式指了 DATA_DIR（临时目录）就照搬
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  if (process.env.TASK_DB || process.env.SESSION_DB) return; // 指了别的位置，不动
  const dataDir = path.join(DATA_ROOT, 'data');
  for (const name of ['tasks.db', 'sessions.db', '.session-secret']) {
    const from = path.join(DATA_ROOT, name);
    const to = path.join(dataDir, name);
    if (!existsSync(from)) continue;
    if (existsSync(to)) continue; // 新位置已经有文件了，不覆盖
    if (name.endsWith('.db')) {
      // 别的进程正用着这个库就别搬：改名会让它把 WAL 写到老路径上，
      // 新旧两份数据就分家了。停掉旧服务再启动一次就好。
      const lock = lockExclusive(from);
      if (!lock.ok) {
        console.log(
          `[okr-md] ${name} 正被别的进程占用，这次不挪（停掉旧服务再启动一次即可）`
        );
        continue;
      }
      try {
        mkdirSync(dataDir, { recursive: true });
        renameSync(from, to);
        for (const suffix of ['-wal', '-shm']) {
          if (existsSync(`${from}${suffix}`)) renameSync(`${from}${suffix}`, `${to}${suffix}`);
        }
        console.log(`[okr-md] 已把 ${name} 挪到 data/ 下`);
      } catch {
        // 搬不动就算了：留在原地也能用（下次启动会再试）
      } finally {
        try {
          lock.db.exec('ROLLBACK;');
          lock.db.close();
        } catch {
          /* 已经关了 */
        }
      }
      continue;
    }
    // 不是数据库的文件（.session-secret）：直接搬
    try {
      mkdirSync(dataDir, { recursive: true });
      renameSync(from, to);
      console.log(`[okr-md] 已把 ${name} 挪到 data/ 下`);
    } catch {
      /* 留在原地也能用 */
    }
  }
}

/**
 * 拿一把**写锁**（BEGIN EXCLUSIVE）：拿不到 = 有别的进程正在用这个库。
 *
 * 拿得到就顺手把 WAL checkpoint 掉（数据全在主文件里，搬过去才是完整的一份）。
 */
function lockExclusive(dbPath: string): { ok: boolean; db: { exec: (sql: string) => void; close: () => void } } {
  const empty = { ok: false, db: null as unknown as { exec: (sql: string) => void; close: () => void } };
  try {
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (path: string) => {
        exec: (sql: string) => void;
        close: () => void;
      };
    };
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 500;');
    // WAL 落回主文件：**要在事务外做**（事务里 checkpoint 会报 database table is locked）。
    // 失败就算了 —— 真失败说明有别的连接在读，搬的时候把 -wal 一起搬即可。
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* 非 WAL 模式 / 别的连接正占着：不影响搬家 */
    }
    // 拿写锁：搬的过程中不许别人写
    db.exec('BEGIN EXCLUSIVE;');
    return { ok: true, db };
  } catch {
    return empty;
  }
}

moveLegacyDataFiles();

/**
 * 挂载路径（运行期决定，**不用重新构建**）。
 *
 * 默认 `/` —— 挂在站点根，后端什么都不用做。挂到子路径（`CHASUN_BASE=/chasun/`）
 * 时后端把整个 app 挂到这个前缀下（见 app.ts 末尾的 `outer.use(config.base, app)`），
 * 同时把前缀注入 `index.html`（`<base href>` + `window.__OKR_BASE__`），前端据此
 * 拼接口和资源地址。所以同一份 `dist/web` 换路径部署只需改这个变量。
 *
 * 结尾斜杠一律补上：前端直接拿它拼 `api`、文件名，少了斜杠就成了 `/chasunapi/…`。
 */
function normalizeBase(raw: string | undefined): string {
  const base = (raw ?? '/').trim();
  if (base === '' || base === '/') return '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * 读一个非负整数配置，认不出来就退回默认值。
 * （任务表那两个 TTL 原本各自写了一遍同样的判断，这里抽出来给新增的项用。）
 */
function num(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 1/true/yes/on 判定为开，忽略大小写。 */
function flag(raw: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(raw ?? '');
}

/** 浏览器看到的完整应用地址（**带结尾斜杠**）。 */
function publicUrl(): string {
  const raw =
    process.env.PUBLIC_URL?.trim() || `http://localhost:${Number(process.env.PORT ?? 3001)}/`;
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/**
 * 会话 cookie 的签名密钥。
 *
 * 没配就**首次启动生成一份、落到数据根的 `data/` 下**（`DATA_ROOT/data/.session-secret`，0600）：
 * 功能照常，而且重启后还认同一份 —— 不配不等于每次重启全员重登。
 * 测试（VITEST）下只生成不落盘，免得往仓库根写文件。
 */
function resolveSessionSecret(): string {
  const raw = process.env.SESSION_SECRET?.trim();
  if (raw) return raw;

  const file = path.join(DATA_ROOT, 'data', '.session-secret');
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf-8').trim();
      if (saved) {
        // 历史文件可能是 0644，顺手收紧到 0600（做不到就算了，不影响功能）。
        try {
          if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
        } catch {
          /* 只读挂载之类：跳过 */
        }
        return saved;
      }
    }
    const secret = randomBytes(32).toString('hex');
    if (!process.env.VITEST) {
      // data/ 可能还不存在（第一次启动）：建出来再写
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${secret}\n`, { mode: 0o600 });
    }
    return secret;
  } catch {
    // 数据目录不可写（只读挂载之类）：退回进程内随机，功能不受影响。
    return randomBytes(32).toString('hex');
  }
}


/**
 * 读一个 issue 模板路径。
 *
 * - 没设这个环境变量 → 用默认值；
 * - 设了（哪怕是空串）→ 用它。**空串 = 没有这个模板**（前端据此藏掉入口）。
 */
function issueTemplate(envKey: string, fallback: string): string {
  const raw = process.env[envKey];
  if (raw === undefined) return fallback;
  return raw.trim();
}

/**
 * 这套部署在顶栏显示什么名字：
 *
 *   1. `APP_NAME` 显式指定（最高优先）；
 *   2. 数据根 `package.json` 的 `name` —— 独立分发时 CLI 把 `DATA_DIR` 指到
 *      用户自己的项目目录（如 `my-okr/`），那份 package.json 的 name 就是系统名；
 *   3. 都没有 → 默认「逐日」（在 chasun 仓库里直接 npm start 的开发场景）。
 *
 * 名字写成中文 / 带空格都认（见 shared/appName.ts 的 normalizeAppName）。
 */
function resolveAppName(): string {
  const explicit = normalizeAppName(process.env.APP_NAME);
  if (explicit) return explicit;
  try {
    const file = path.join(DATA_ROOT, 'package.json');
    if (existsSync(file)) {
      const fromPkg = appNameFromPackage(JSON.parse(readFileSync(file, 'utf-8')));
      if (fromPkg) return fromPkg;
    }
  } catch {
    /* 文件读不懂 / 不是合法 JSON：当没配，落默认名 */
  }
  return DEFAULT_APP_NAME;
}

/**
 * 默认开、写 `0` 关的开关（`OKR_ENABLE` / `TASK_COMMENT_PREVIEW` 共用）。
 *
 * 不配 = 开（老部署行为不变）。认 `1/true/yes/on` 为开，其余非空值都算关 ——
 * 写成 `false` / `off` / `0` 都是同一个意思。
 *
 * `OKR_ENABLE` 的「文件不存在也算关」那层判断在 `app.ts`（每次请求现看
 * `OKR.md` 在不在，不必为了加一个文件重启服务）；这里只负责显式配置。
 */
function flagDefaultOn(raw: string | undefined): boolean {
  const s = raw?.trim();
  if (!s) return true;
  return /^(1|true|yes|on)$/i.test(s);
}

/** chasun 引擎自己的版本（APP_ROOT/package.json）；读不到给空串，页脚就不挂版本段 */
function resolveEngineVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(APP_ROOT, 'package.json'), 'utf-8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '';
  } catch {
    return '';
  }
}

/** OKR.md 数据源路径。独立维度文件默认就放在它旁边。 */
const mdPath = process.env.MD_PATH ?? path.join(DATA_ROOT, 'OKR.md');

export const config = {
  /** Express 端口 */
  port: Number(process.env.PORT ?? 3001),
  /** 挂载路径。`/` 或 `/chasun/` 这样的前缀，带结尾斜杠（见上面的 normalizeBase） */
  base: normalizeBase(process.env.CHASUN_BASE),
  /**
   * 监听地址。不设 = 所有网卡（本地开发的老行为）。
   *
   * 放到 nginx 后面时**务必设成 `127.0.0.1`**：这个服务没有任何鉴权，
   * 谁能连上就能改写 OKR.md。绑到回环上，它就只接受 nginx 的转发。
   */
  host: process.env.HOST || undefined,
  /**
   * 这套部署自己的名字（顶栏品牌位、文档标题）。
   * APP_NAME 或数据根 package.json 的 name，都没有就是「逐日」。
   */
  appName: resolveAppName(),
  /** chasun 引擎版本（页脚版权行的「由谁驱动」） */
  engineVersion: resolveEngineVersion(),
  /** OKR.md 数据源路径 */
  mdPath,
  /**
   * 维度登记表文件（`DIMENSIONS.md`）。
   *
   * 维度**不是 OKR 的一条层级**，没必要挤在 OKR.md 的 preamble 里：独立成一份
   * 文件，OKR.md 就只剩目标树本身。默认放在 OKR.md 旁边（`MD_PATH` 的同一个
   * 目录）；设 `DIMENSIONS_MD` 可以指到别处。
   *
   * **文件不存在时退回 OKR.md 里的 `# dimensions` 段**（老部署照旧能读）。
   * 两处都有时以这份文件为准。
   */
  dimensionsPath:
    process.env.DIMENSIONS_MD ?? path.join(path.dirname(mdPath), 'DIMENSIONS.md'),
  /**
   * OKR 视图总开关（`OKR_ENABLE=0` = 只显示任务表）。
   *
   * 显式关掉时前端连「OKR | Task」切换都不出现；`OKR.md` 不存在时同样是关，
   * 那个判断在运行期做（见 `app.ts` 的 `okrAvailable`），这里只管配置。
   */
  okrEnabled: flagDefaultOn(process.env.OKR_ENABLE),
  /**
   * 任务详情评论框的「最新」预览开关。
   *
   * 开（默认）：有评论的任务展开时，会去 Gitea 取那条 issue 的最后一条评论做
   * 占位（尾部一页、服务端 60 秒缓存，见 tasks/lastCommentCache.ts）。
   * 关（`TASK_COMMENT_PREVIEW=0`）：**完全不读 Gitea 的评论** —— 接口直接 404，
   * 前端也不再发请求，只保留「写评论」。取值规则同 `OKR_ENABLE`。
   */
  commentPreviewEnabled: flagDefaultOn(process.env.TASK_COMMENT_PREVIEW),
  /**
   * 用户故事导出（用户故事系统 CSV）。
   *
   * 这份文件每天都在变，OKR.md 很少变 —— 所以它不进树、不进构建产物，
   * 前端运行时自己去取（服务器模式由 /UserStory.csv 发）。
   * 缺这个文件不算错误：关联整体降级为空，其余功能照常。
   */
  usCsvPath: process.env.US_CSV ?? path.join(DATA_ROOT, 'UserStory.csv'),
  /**
   * 前端产物目录。默认 `dist/web`（`npm run build` 的输出）。
   *
   * 冒烟测试把它指到别处（`dist/smoke`）：那份产物是**开着编辑**的测试版，
   * 混进 `dist/web` 就分不清哪份是哪份了。
   * 部署时永远用默认值。
   */
  distWeb: process.env.DIST_WEB
    ? path.resolve(APP_ROOT, process.env.DIST_WEB)
    : path.join(APP_ROOT, 'dist/web'),
  /** 自动备份目录（程序自己的产物，跟着 canvas/ 走） */
  backupDir: process.env.BACKUP_DIR ?? path.join(APP_ROOT, 'backups'),
  /** 备份保留份数（FIFO） */
  backupRetention: 50,
  /**
   * 任务表数据库（SQLite）。
   *
   * 默认落在数据根的 `data/` 下（`DATA_ROOT/data/tasks.db`）—— **数据库文件
   * 单独归一处**，不跟 OKR.md 混在数据根里。数据是数据、程序是程序，
   * 重装程序不该把任务表一起删了；把它指到独立的数据目录里
   * （`TASK_DB=/srv/okr-data/data/tasks.db`），重装程序数据还在。
   *
   * 用 Node 内置的 `node:sqlite`（Node ≥ 22.13），不额外装原生依赖。
   */
  taskDbPath: process.env.TASK_DB ?? path.join(DATA_ROOT, 'data', 'tasks.db'),
  /**
   * Gitea → 任务表的同步缓存（秒）。
   *
   * 页面每次打开都会 GET /api/tasks，但不会每次都去问 Gitea：
   * 距上次成功同步不到这个时长就直接用库里的。`0` = 每次都同步。
   * 手动「同步」按钮走 `?refresh=1`，不看这个值。
   */
  taskSyncTtlSeconds: num(process.env.TASK_SYNC_TTL, 300),
  /**
   * 手动同步的最小间隔（秒）。`?refresh=1` / POST /api/tasks/sync 在这之内
   * 只读库、不去 Gitea —— 连点按钮、脚本刷也不会拿别人的服务器当靶子。
   * 只按**成功**同步计时：上次失败了，下一次点立刻重试。
   */
  taskForceCooldownSeconds: num(process.env.TASK_FORCE_COOLDOWN, 10),
  /** 文件锁 stale 超时（毫秒） */
  lockStaleMs: 5000,
  /**
   * 只读模式。服务器部署时用 `READONLY=1` 打开：
   * 所有写接口（PATCH/POST/DELETE）一律 403，前端也不会显示任何编辑入口。
   * 取值按 1/true/yes/on 判定，忽略大小写。
   */
  readOnly: flag(process.env.READONLY),

  /* ── 登录（Gitea OAuth2）────────────────────────────────────
   *
   * 这一层只做**认证 + 身份识别**：登录、退出、当前用户是谁、在 Gitea 里是什么
   * 身份。它**不拦任何接口** —— 授权（哪些操作要什么身份）是下一阶段的事。
   *
   * 没有总开关：登录入口一直有。凭据没配好时点「登录」会带着
   * `?auth_error=auth_misconfigured` 跳回来（页面弹 toast 说清楚缺什么），
   * 其余功能照常。
   */
  /** Gitea 网页根（OAuth 端点都挂在它下面）。不设 = 从 API 根去掉 `/api/v1`。 */
  giteaWeb: (
    process.env.GITEA_WEB?.trim() ||
    (process.env.GITEA_SERVER?.trim() ?? '').replace(/\/api\/v1\/?$/, '')
  ).replace(/\/+$/, ''),
  oauthClientId: process.env.GITEA_OAUTH_CLIENT_ID ?? '',
  oauthClientSecret: process.env.GITEA_OAUTH_CLIENT_SECRET ?? '',
  oauthScopes: process.env.GITEA_OAUTH_SCOPES ?? 'openid profile email groups',
  /**
   * 回调地址，必须与 Gitea OAuth 应用里登记的**逐字一致**。
   *
   * 优先级：`AUTH_REDIRECT_URI` > `PUBLIC_URL` + `api/auth/callback` >
   * 按当前请求的协议 / 主机现拼（见 `auth/routes.ts` 的 `redirectUriFor`）。
   *
   * 都不写就现拼：本地开发从 5173 还是 3001 进来，回调就回哪儿，不用配。
   * 现拼出来的地址也必须登记在 Gitea 应用里 —— Gitea 只认登记过的地址，
   * 没登记的会被它直接拒掉，不存在「被拼到别处」的风险。
   */
  authRedirectUri:
    process.env.AUTH_REDIRECT_URI?.trim() ||
    (process.env.PUBLIC_URL?.trim() ? `${publicUrl()}api/auth/callback` : ''),
  /**
   * 会话 cookie 的 HMAC 密钥。
   *
   * 开了登录却没配：启动时随机生成一个并告警（重启后所有人的会话失效）——
   * 不至于因为漏配就登录不了，只是得重登一次。
   */
  sessionSecret: resolveSessionSecret(),
  /**
   * 会话有效期（秒），默认 7 天。
   *
   * 这是**滑动窗口**：活跃用户的会话会在中间件里自动续期（见 auth/index.ts），
   * 只有持续闲置这么久才会掉线；`SESSION_ABSOLUTE_TTL` 另给一个总寿命上限。
   */
  sessionTtlSeconds: num(process.env.SESSION_TTL, 7 * 24 * 3600),
  /**
   * 会话的**绝对寿命上限**（秒），默认 30 天：不管中间怎么续，从首次登录起
   * 超过它就必须重新登录（防止一个会话无限续命）。设成 0 = 不设上限。
   */
  sessionAbsoluteTtlSeconds: num(process.env.SESSION_ABSOLUTE_TTL, 30 * 24 * 3600),
  /**
   * 会话库（SQLite）：登录者的 Gitea access token 存在这里，cookie 里只有会话 id。
   *
   * 默认跟 tasks.db 一起落在数据根的 `data/` 下，重装程序不会把大家的登录弄丢。
   * 这个库起不来（Node < 22.13）会自动退回内存 —— 只是重启后要重新登录。
   */
  sessionDbPath: process.env.SESSION_DB ?? path.join(DATA_ROOT, 'data', 'sessions.db'),
  /** OAuth `state` + PKCE 的一次性 cookie 有效期（秒），默认 10 分钟。 */
  oauthStateTtlSeconds: num(process.env.OAUTH_STATE_TTL, 600),
  /** 身份缓存多久（秒），默认 60：在 Gitea 里改了团队，1 分钟内生效。 */
  identityTtlSeconds: num(process.env.IDENTITY_TTL, 60),
  /** 身份查询失败时，最多沿用多久以前的缓存（秒），默认 10 分钟。 */
  identityMaxStaleSeconds: num(process.env.IDENTITY_MAX_STALE, 600),
  /** 团队列表缓存多久（秒），默认 10 分钟（团队很少变）。 */
  teamsTtlSeconds: num(process.env.TEAMS_TTL, 600),
  /** 登录相关请求 Gitea 的超时（毫秒）。 */
  authFetchTimeoutMs: num(process.env.AUTH_FETCH_TIMEOUT_MS, 5000),
  /** cookie 加 `Secure`。只有 HTTPS 才该开 —— 线上目前是 HTTP。 */
  cookieSecure: flag(process.env.COOKIE_SECURE),
  /**
   * Gitea issue 目录的后端代理参数。
   *
   * 浏览器直读 Gitea 时**带不了 token**（token 会漏进产物），所以 issue 一律由
   * 后端代取：前端只调 `/api/gitea-issues`，token 留在服务端。
   * 这里的 `giteaServer` 是**带主机**的完整 API 根 —— 服务端 fetch 不像浏览器那样
   * 被同源限制，必须知道往哪台机器发。
   *
   * 不配 token 时该代理返回 400：前端那边就是"没取到 Gitea issue"，
   * KR 上的编号还在（点得开），只是看不到标题和状态。
   */
  giteaServer: process.env.GITEA_SERVER?.trim() ?? '',
  /** 本仓库（owner/repo）：issue 从它那里取 */
  giteaRepo: process.env.GITEA_REPO?.trim() ?? '',
  /**
   * 组织（评论 @ 提及只在这个组织里找人）。
   *
   * 默认取仓库的 owner（`acme/okr` → `acme`）—— 给这个仓库写评论的人，
   * 要 @ 的也基本就是这个组织里的人。要放宽 / 收紧再设 `GITEA_ORG`。
   */
  giteaOrg: (
    process.env.GITEA_ORG?.trim() ||
    (process.env.GITEA_REPO?.trim() ?? '').split('/')[0] ||
    ''
  ).trim(),
  /** Gitea 访问令牌（`token <值>`，Gitea 的 Authorization 格式）。没配 = 不代理 */
  giteaToken: process.env.GITEA_TOKEN ?? '',

  /* ── 提单模板（.gitea/ISSUE_TEMPLATE/ 下的文件名）─────────────── */
  /**
   * 「提需求」「提 Bug」两个入口用的 issue 模板路径。
   *
   * **默认是 Gitea 的约定路径**，但各仓库自己的模板文件名未必一样
   * （有人叫 `feature.yml`、有人叫 `需求.yaml`），所以可以配。
   *
   * 配成**空字符串** = 没这个模板 → 前端把对应的入口藏掉
   * （仓库里压根没有 issue 模板时，点过去只会打开一个空白表单）。
   */
  issueTemplateReq: issueTemplate('ISSUE_TEMPLATE_REQ', '.gitea/ISSUE_TEMPLATE/feature-request.yaml'),
  issueTemplateBug: issueTemplate('ISSUE_TEMPLATE_BUG', '.gitea/ISSUE_TEMPLATE/bug-report.yaml'),

  /* ── 身份口径（Gitea 组织团队名）────────────────────────────── */
  /**
   * 哪两个团队算 admin / dev（不区分大小写）。
   *
   * 默认 `owners` / `dev` 是示例组织里的叫法；别的组织多半不叫这个，
   * 所以做成配置项。都不匹配时，站点管理员仍是 admin，其余人一律 guest ——
   * 身份只影响显示，不影响能不能用（当前唯一的授权是「写评论要登录」）。
   */
  adminTeam: process.env.ADMIN_TEAM?.trim() || 'owners',
  devTeam: process.env.DEV_TEAM?.trim() || 'dev',

  /* ── 用户故事链接（可选）──────────────────────── */
  /**
   * 用户故事系统网页根 / 工作区。都不配 = 用户故事只显示标识、不出链接。
   * 取数不走它（清单来自 CSV），它只负责「点开用户故事」跳到哪。
   */
  storyWeb: process.env.STORY_WEB?.trim() ?? '',
  storyWorkspace: process.env.STORY_WORKSPACE?.trim() ?? '',
} as const;
