#!/usr/bin/env node
/**
 * chasun 命令行。
 *
 *   chasun init [目录]     建一个能直接跑的项目（示例 OKR.md + .env + package.json）
 *   chasun start           在当前目录起服务（数据根 = 当前目录）
 *
 * `init` 只铺文件，不替你跑 npm install —— 下一步是什么会打印出来。
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf-8'));
const require = createRequire(import.meta.url);

const HELP = `逐日 (chasun) v${pkg.version}

用法：
  chasun init [目录]      建一个项目（默认 ./okr）
  chasun start            在当前目录起服务

init 选项：
  --gitea-url <url>       Gitea API 根，例：https://gitea.example.com/api/v1
  --repo <owner/repo>     仓库，例：alice/okr
  --force                 目标目录非空也照样写（只覆盖同名文件）

跑起来：
  npx chasun init my-okr
  cd my-okr
  # 编辑 .env，填 OKR_GITEA_SERVER / OKR_GITEA_REPO
  npm install
  npm start
`;

function fail(message) {
  console.error(`chasun: ${message}`);
  process.exit(1);
}

function warn(message) {
  console.error(`chasun: 提示：${message}`);
}

/* ------------------------------- init ------------------------------- */

function parseInitArgs(argv) {
  const opts = { dir: 'okr', giteaUrl: '', repo: '', force: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(HELP);
      process.exit(0);
    } else if (arg === '--gitea-url') {
      opts.giteaUrl = takeValue(argv, ++i, arg);
    } else if (arg === '--repo') {
      opts.repo = takeValue(argv, ++i, arg);
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg.startsWith('-')) {
      fail(`不认识的选项 ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  if (rest.length > 1) fail('init 最多接一个目录参数');
  if (rest[0]) opts.dir = rest[0];
  return opts;
}

/** 取选项的值：缺值、或下一个还是选项，都直接报错（别把 --repo 当 URL 吞掉）。 */
function takeValue(argv, i, flag) {
  const value = argv[i];
  if (value === undefined || value.startsWith('-')) fail(`${flag} 需要一个值`);
  return value;
}

/** 目录名 → 合法的 npm 包名 */
function projectName(dir) {
  const base = path.basename(path.resolve(dir));
  const name = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 214);
  return name || 'my-okr';
}

/** 拒绝符号链接：--force 覆盖时不能写穿到别处。 */
function assertNotSymlink(file) {
  if (!existsSync(file)) return;
  if (lstatSync(file).isSymbolicLink()) fail(`${file} 是符号链接，不覆盖它`);
}

/** 把 .env 里的某个键换成给定值；用函数 replacer，避免 `$&` 之类被特殊解释。 */
function setEnvValue(content, key, value) {
  if (/[\r\n\0]/.test(value)) fail(`${key} 的值里不能有换行或控制字符`);
  return content.replace(new RegExp(`^${key}=.*$`, 'm'), () => `${key}=${value}`);
}

function init(argv) {
  const opts = parseInitArgs(argv);
  const target = path.resolve(process.cwd(), opts.dir);

  if (existsSync(target)) {
    if (lstatSync(target).isSymbolicLink()) fail(`${target} 是符号链接，换个真实目录`);
    if (!statSync(target).isDirectory()) fail(`${target} 已经存在，而且不是目录`);
    if (readdirSync(target).length > 0 && !opts.force) {
      fail(`${target} 不是空目录；换一个目录，或加 --force 覆盖同名文件`);
    }
  }
  mkdirSync(target, { recursive: true });

  const templateDir = path.join(PKG_ROOT, 'template');
  if (!existsSync(templateDir)) fail('安装包里缺 template/ 目录（这份包不完整）');

  const name = projectName(target);
  const replacements = {
    __PROJECT_NAME__: name,
    __CHASUN_VERSION__: pkg.version,
  };

  for (const file of readdirSync(templateDir)) {
    const src = path.join(templateDir, file);
    if (!statSync(src).isFile()) continue;

    // 模板里不用点号开头，免得 npm 打包时漏掉；落到项目里再改回真名。
    const destName = file === 'env.example' ? '.env' : file === 'gitignore' ? '.gitignore' : file;
    const dest = path.join(target, destName);
    assertNotSymlink(dest);

    let content = readFileSync(src, 'utf-8');
    for (const [key, value] of Object.entries(replacements)) {
      content = content.split(key).join(value);
    }
    if (destName === '.env') {
      if (opts.giteaUrl) content = setEnvValue(content, 'OKR_GITEA_SERVER', opts.giteaUrl);
      if (opts.repo) content = setEnvValue(content, 'OKR_GITEA_REPO', opts.repo);
    }
    // 先按 0600 建出来，再补一次 chmod（覆盖已有文件时 mode 不会生效）
    writeFileSync(dest, content, { mode: 0o600 });
    if (destName === '.env') chmodSync(dest, 0o600);
  }

  const rel = path.relative(process.cwd(), target) || '.';
  const cdArg = /[^\w./-]/.test(rel) ? `'${rel.replace(/'/g, `'\\''`)}'` : rel;
  console.log(`\n已在 ${rel}/ 建好项目（chasun v${pkg.version}）\n`);
  console.log('下一步：');
  if (rel !== '.') console.log(`  cd ${cdArg}`);
  console.log('  编辑 .env，填 OKR_GITEA_SERVER / OKR_GITEA_REPO（私有仓库再填 OKR_GITEA_TOKEN）');
  console.log('  npm install');
  console.log('  npm start');
  console.log('\n然后打开 http://localhost:3001\n');
}

/* ------------------------------- start ------------------------------ */

/** 只解析 `KEY=VALUE`，够读 .env 里的路径类配置用；空值当没写。 */
function readEnvFile(file) {
  const map = new Map();
  if (!existsSync(file)) return map;
  let text;
  try {
    text = readFileSync(file, 'utf-8');
  } catch {
    return map;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value !== '') map.set(key, value);
  }
  return map;
}

function start(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }

  const entry = path.join(PKG_ROOT, 'server/index.ts');
  if (!existsSync(entry)) fail('安装包里缺 server/（这份包不完整）');

  let tsxCli;
  try {
    tsxCli = require.resolve('tsx/cli');
  } catch {
    fail('找不到 tsx（依赖没装好？先 npm install）');
  }

  const cwd = process.cwd();
  const dotenv = readEnvFile(path.join(cwd, '.env'));

  // 数据根默认 = 当前目录；但 `.env` 里写了就让它说了算（子进程的 loadDotEnv
  // 不会覆盖已经存在的环境变量，所以这里不能抢先用默认值把它顶掉）。
  const env = { ...process.env };
  const dataDir = process.env.OKR_DATA_DIR?.trim();
  if (dataDir) env.OKR_DATA_DIR = dataDir;
  else if (!dotenv.has('OKR_DATA_DIR')) env.OKR_DATA_DIR = cwd;

  const backupDir = process.env.BACKUP_DIR?.trim();
  if (backupDir) env.BACKUP_DIR = backupDir;
  else if (!dotenv.has('BACKUP_DIR')) env.BACKUP_DIR = path.join(cwd, 'backups');

  if (!existsSync(path.join(cwd, '.env'))) {
    warn('当前目录没有 .env；没有 Gitea 地址时任务表不会同步（画布仍可用）');
  } else {
    const server = dotenv.get('OKR_GITEA_SERVER') ?? '';
    const repo = dotenv.get('OKR_GITEA_REPO') ?? '';
    if (server.includes('your-gitea.example.com') || repo === 'owner/repo') {
      warn('.env 里还是示例值（your-gitea.example.com / owner/repo），记得改成自己的 Gitea');
    }
  }
  if (!dotenv.has('OKR_PATH') && !process.env.OKR_PATH && !existsSync(path.join(cwd, 'OKR.md'))) {
    warn('当前目录没有 OKR.md；画布会是空态（可以先 cp 模板里的 OKR.md）');
  }

  const child = spawn(process.execPath, [tsxCli, entry], { stdio: 'inherit', env });
  child.on('error', (err) => fail(`起不来：${err.message}`));
  child.on('exit', (code, signal) => {
    if (signal) {
      const num = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal] ?? 15;
      process.exit(128 + num);
    }
    process.exit(code ?? 0);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {
        /* 子进程已经没了 */
      }
    });
  }
}

/* ------------------------------- 入口 ------------------------------- */

const [cmd, ...args] = process.argv.slice(2);

if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(HELP);
} else if (cmd === '--version' || cmd === '-v') {
  console.log(pkg.version);
} else if (cmd === 'init') {
  init(args);
} else if (cmd === 'start') {
  start(args);
} else {
  fail(`不认识的命令 ${cmd}\n\n${HELP}`);
}
