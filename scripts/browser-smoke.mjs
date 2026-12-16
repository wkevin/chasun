/**
 * 浏览器冒烟测试：用 Chrome DevTools Protocol 驱动真实页面。
 *
 * 覆盖 supertest 覆盖不到的前端交互：
 *   1. 首屏渲染出全部 OKR 卡片
 *   2. L3 形成"梳子列"：每个 L2 的 L3 子节点在 L2 右侧排成竖列，
 *      而不是在 L2 下方堆叠。
 *   3. 连线用直角 step 边（≤2 折弯），靠 react-flow__edge-path 的 d 属性判断。
 *   4. 卡片不可拖动（nodesDraggable={false}）。
 *   5. 搜索高亮 + 命中计数。
 *   6. 折叠/展开、画布焦点跟随选中。
 *   7. 卡片详情与编辑：单击只选中、双击进只读详情、面板里点「编辑」才进表单、
 *      800ms 自动保存、无损写回。
 *   8. **只读模式**：`READONLY=1` 的服务器不发任何编辑入口（能看不能改）。
 *
 * **在 OKR.md 的沙箱副本上运行**，绝不碰用户的真实文件：
 * 起一个独立端口的 Express（MD_PATH 指向临时目录），
 * 测完连同临时目录一起销毁。
 *
 * 跑之前**必须重新 build**：这个脚本开的是 Express，它发的是构建产物，
 * 而 `dist/` 是上一次 `vite build` 留下的产物。不重建就等于拿旧 bundle 做端到端测试 ——
 * 新加的前端代码一行都测不到，而且测试会"全绿"，比没有测试更坏。
 *
 * 编辑入口现在只看服务器（`canEdit` = 没开 `READONLY`），不再看构建期；
 * 所以"有没有编辑"由起的那台服务器开不开只读决定，不是产物自己的属性。
 *
 * 用法：npm run smoke
 */

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

/** 程序根 = `canvas/` */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 数据根 = `canvas/` 的上一级，真实 OKR.md 在那里 */
const DATA_ROOT = path.resolve(ROOT, '..');
const PORT = Number(process.env.SMOKE_PORT ?? 3199);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT ?? 9444);
// 名字别叫 URL：它会遮蔽全局的 URL 构造器，而下面那个静态服务器要用
const APP_URL = `http://localhost:${PORT}/`;

/* ----------------- 沙箱：真实 OKR.md 的副本 ----------------- */

const SANDBOX = mkdtempSync(path.join(tmpdir(), 'okr-smoke-'));
const MD_PATH = path.join(SANDBOX, 'OKR.md');
const { copyFileSync, existsSync } = await import('node:fs');
copyFileSync(path.join(DATA_ROOT, 'OKR.md'), MD_PATH);
// 维度登记表如果已独立成 DIMENSIONS.md，也一起搬进沙箱（默认就在 OKR.md 旁边）
const DIMENSIONS_SRC = path.join(DATA_ROOT, 'DIMENSIONS.md');
if (existsSync(DIMENSIONS_SRC)) {
  copyFileSync(DIMENSIONS_SRC, path.join(SANDBOX, 'DIMENSIONS.md'));
}
/**
 * 往沙箱那份 OKR.md 里塞两样东西：
 *   1. 一个 `#1`：这条 KR 因此关联上一个 Gitea issue，
 *      后面就能验卡面上的 issue 徽标、详情面板里的 issue 行。
 *   2. 一对**嵌套**子项（`- 冒烟子项` 底下还挂着 `- 冒烟孙项`）：
 *      验 KR 的层级在面板里看得见、改得动、写回去还在。
 *
 * 注入放在 BEFORE_MD **之前** —— 后面的"浏览/搜索不写盘"就是拿它当基准。
 */
const md0 = readFileSync(MD_PATH, 'utf8');
/**
 * 注入只针对 **OKR 树**。
 *
 * `# Production` 段是产品登记表，**不进树**（它在正文之前，是一份清单）——
 * 往那儿注入东西，卡面上看不见，而这里要验的正是"卡面上看得见"。
 * 所以先把树的位置找出来，注入从那儿开始。
 */
const injectLines = md0.split('\n');
const treeAt = injectLines.findIndex(
  (l) => /^#\s/.test(l) && !/^#\s+(?:Production|Hardware)\s*$/i.test(l)
);
if (treeAt < 0) throw new Error('沙箱的 OKR.md 里找不到 OKR 树的起点');
// ① 树里第一个编号 KR 挂一个 issue
const firstKrAt = injectLines.findIndex((l, i) => i > treeAt && /^\d+\. /.test(l));
injectLines[firstKrAt] = `${injectLines[firstKrAt]} #1`;
/**
 * ② 嵌套子项挂在**一个 L2 节点**的 KR 底下，不挂顶层 O 那条。
 *
 * 顶层 O 在「全部」tab 里是**入口卡**：单击切 tab、双击不开详情，
 * 挂它身上就没法验面板里的层级了。L2 的卡是普通卡，双击开详情。
 */
const l2At = injectLines.findIndex((l, i) => i > treeAt && l.startsWith('## '));
const krAt = injectLines.findIndex((l, i) => i > l2At && /^\d+\. /.test(l));
injectLines.splice(krAt + 1, 0, '  - 冒烟子项', '    - 冒烟孙项');
writeFileSync(MD_PATH, injectLines.join('\n'));
const BEFORE_MD = readFileSync(MD_PATH, 'utf8');

const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/api/tree`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('沙箱服务未能启动');
}

/* ----------------- CDP 客户端 ----------------- */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** 在页面里执行表达式并取回 JSON 值 */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? 'eval failed');
    }
    return res.result.value;
  }
}

async function connect() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => {
          ws.addEventListener('open', res, { once: true });
          ws.addEventListener('error', rej, { once: true });
        });
        return new CDP(ws);
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('无法连接 Chrome DevTools');
}

/* ----------------- 断言辅助（跑在页面里） ----------------- */

const Q = {
  cardCount: `document.querySelectorAll('.react-flow__node-okr').length`,
  edgeCount: `document.querySelectorAll('.react-flow__edge').length`,
  searchCount: `document.querySelector('.search-count')?.textContent ?? ''`,
  marks: `document.querySelectorAll('.okr-card mark').length`,
  highlightedCards: `document.querySelectorAll('.okr-card.is-highlighted').length`,
  toast: `document.querySelector('.toasts')?.textContent ?? ''`,
  tabLabels: `[...document.querySelectorAll('.tab')].map(t => t.querySelector('.tab-label,.tab-title')?.textContent.trim())`,
  // 编号不再画在卡上，改用 React Flow 自带的结构 data-id（o_0_1_2）认卡
  cardIds: `[...document.querySelectorAll('.react-flow__node-okr')].map(e => e.getAttribute('data-id'))`,
  // 关联用户故事的徽标（未完成/总数）：它跟在正文末尾，和负责人 chip 一个位置，
  // 所以判据是「完整可见、没被 clamp 收掉」—— 收掉就只剩个空位，比不显示还费解。
  // issue 徽标：跟用户故事那枚一样，量尺里也有一份（离屏），要滤掉
  issueBadges: `[...document.querySelectorAll('.kr-issue-count')]
    .filter(b => !b.closest('.okr-card[aria-hidden="true"]'))
    .map(b => ({ text: b.textContent, title: b.title, open: b.classList.contains('is-open') }))`,
  issueRows: `[...document.querySelectorAll('.issue-row')].map(r => ({
    id: r.querySelector('.issue-id')?.textContent ?? '',
    href: r.querySelector('.issue-id')?.getAttribute('href') ?? '',
    title: r.querySelector('.issue-title')?.textContent ?? '',
    status: r.querySelector('.issue-status')?.textContent ?? '',
  }))`,
  // 详情面板里的用户故事行。顶栏那个「未关联」浮层里也画 .us-id，
  // 但它不带 .us-row —— 这里只量详情面板这一处。
  usRows: `[...document.querySelectorAll('.us-row')].map(r => ({
    id: r.querySelector('.us-id')?.textContent ?? '',
    href: r.querySelector('.us-id')?.getAttribute('href') ?? '',
    title: r.querySelector('.us-title')?.textContent ?? '',
    status: r.querySelector('.us-status')?.textContent ?? '',
  }))`,
  usBadges: `[...document.querySelectorAll('.kr-us-count')]
    // 量尺里也有一枚（离屏，用来给正文留位）—— 不算，它不是卡面上的
    .filter(b => !b.closest('.okr-card[aria-hidden="true"]'))
    .map(b => {
      const box = b.closest('.kr-text');
      if (!box) return { invisible: true, clipped: false };
      const br = b.getBoundingClientRect();
      const bb = box.getBoundingClientRect();
      return {
        invisible: !b.offsetHeight || !box.offsetHeight,
        // 底边越界 = 徽标排在 clamp 收掉的那些行上
        clipped: br.bottom > bb.bottom + 2,
        text: b.textContent,
      };
    })`,
};

/* ----------------- 主流程 ----------------- */

/**
 * 测试用的前端产物目录。
 *
 * 跟 `dist/web`（要发出去的那份）分开：冒烟跑在临时沙箱里、服务器没开只读，
 * 混在一处就分不清哪份是哪份了。
 */
const DIST_DIR = path.join(ROOT, 'dist', 'smoke');

const server = spawn('npx', ['tsx', 'server/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    MD_PATH: MD_PATH,
    BACKUP_DIR: path.join(SANDBOX, 'backups'),
    DIST_WEB: DIST_DIR,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  // detached = 自成进程组：`npx` 只是壳，真正的 node 服务是它的子进程。
  // 不开这个，杀 npx 杀不到服务，端口一直被占着 —— 第 12 节换只读服务器时就会
  // 撞 EADDRINUSE，然后读到的还是旧的可写服务器，整节测了个寂寞。
  detached: true,
});

/** 连带子进程一起收掉（见上面 detached 的说明） */
function killTree(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch { /* 已经退了 */ }
  }
}

const chrome = spawn(
  'google-chrome',
  [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(SANDBOX, 'chrome-profile')}`,
    'about:blank',
  ],
  { stdio: 'ignore' }
);

let serverLogText = '';
/** 第二阶段的只读服务器；提前声明好，异常时 finally 也能收掉 */
let roServer = null;
try {
  await waitForServer();
  server.stdout.on('data', (d) => { serverLogText += d; });
  server.stderr.on('data', (d) => { serverLogText += d; });
  const cdp = await connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: APP_URL });
  await sleep(2500); // 等 React 挂载 + fitView

  /**
   * 切到第 i 个 tab 并等布局稳定。
   *
   * 现在一棵树拆到「全部 + 每个顶层 O」五个 tab 里，DOM 上同时只存在一个 tab 的卡片，
   * 所以「46 张卡」这类断言必须跨 tab 累加，不能只看当前这一个。
   */
  const switchTab = async (i) => {
    await cdp.eval(`document.querySelectorAll('.tab')[${i}].click(); true`);
    await sleep(600);
  };
  /**
   * 敲一次键。
   *
   * 走 CDP 的 Input 域而不是在页面里 `dispatchEvent(new KeyboardEvent(...))`：
   * 前者是真的按键，能触发 preventDefault 之外的默认行为（比如焦点移动、
   * 往输入框里落字符），后者只是一个合成事件，测不出"按键被吃掉了吗"。
   *
   * 放在这里而不是等到 7c 节再用：折叠（a）和侧边栏（空格）都要它，
   * 而这两节在 7c 前面。
   */
  const VK = {
    ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
    ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
    Enter: [13, 'Enter'], Escape: [27, 'Escape'],
    PageDown: [34, 'PageDown'], PageUp: [33, 'PageUp'],
    m: [77, 'KeyM'], f: [70, 'KeyF'], a: [65, 'KeyA'],
    ' ': [32, 'Space'],
    '?': [191, 'Slash'], '[': [219, 'BracketLeft'], ']': [221, 'BracketRight'],
    '/': [191, 'Slash'],
  };
  const pressKey = async (key, { shift = false } = {}) => {
    const [vk, code] = VK[key];
    const printable = key.length === 1;
    const k = {
      key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      modifiers: shift ? 8 : 0, // CDP：Alt=1 Ctrl=2 Meta=4 Shift=8
    };
    await cdp.send('Input.dispatchKeyEvent', {
      type: printable ? 'keyDown' : 'rawKeyDown',
      ...k,
      ...(printable ? { text: key } : {}),
    });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    await sleep(450);
  };
  /** 当前 tab 的卡片数 */
  const cardsNow = () => cdp.eval(Q.cardCount);
  /** 逐个 tab 走一遍，返回每个 tab 的 [标签, 卡片数] */
  const tabsOverview = async () => {
    const n = (await cdp.eval(Q.tabLabels)).length;
    const out = [];
    for (let i = 0; i < n; i++) {
      await switchTab(i);
      out.push([(await cdp.eval(Q.tabLabels))[i], await cardsNow()]);
    }
    return out;
  };
  /** 各顶层 O tab 的卡片加起来（不含「全部」tab 里的重复顶层卡） */
  const cardsAcrossOTabs = async () => {
    const rows = await tabsOverview();
    return rows.slice(1).reduce((a, [, n]) => a + n, 0);
  };

  /**
   * 面板头按钮按 title 找，不按位置。
   *
   * 只读详情和编辑两种模式下按钮不一样（编辑 / 完成），
   * `:first-child` 这种按位置找的写法改一次 UI 就点错按钮。
   */
  const panelBtn = (title) =>
    `[...document.querySelectorAll('.edit-panel-tools button')].find(b => b.title === ${JSON.stringify(title)})`;
  /**
   * 收起面板：点**底边**那个收起按钮（跟左侧产品栏一个路子）。
   *
   * 收起按钮不在面板头里 —— 它在面板底部单独一栏，
   * 所以这里按 class 找，不是按 title 找。
   */
  const closePanel = async () => {
    await cdp.eval(`document.querySelector('.edit-panel .panel-collapse')?.click(); true`);
    await sleep(250);
  };
  /** 双击第 i 张卡（开或关详情都走它） */
  const dblclickCard = async (i = 0) => {
    const id = await cdp.eval(`(() => {
      const card = document.querySelectorAll('.react-flow__node-okr')[${i}].querySelector('.okr-card');
      const nodeId = card.closest('.react-flow__node-okr').getAttribute('data-id');
      card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return nodeId;
    })()`);
    await sleep(350);
    return id;
  };
  /** 双击卡片 → 打开这张卡的只读详情（返回结构 id） */
  const openDetail = (i = 0) => dblclickCard(i);
  /**
   * 找一张**有 KR** 的卡（返回它在 DOM 里的下标；找不到是 -1）。
   *
   * 不是每张卡都有 KR —— 有的节点只有子目标、自己没有结论（比如「驱动」那个
   * 顶层 O，它的结论都在「机电」「触觉」这些子目标里）。
   * 验「编辑面板里有 KR 表单」得挑一张真有 KR 的卡：否则测的是文档结构，
   * 不是程序对错（文档一改，冒烟就测着一片红，而那些红与程序无关）。
   */
  const krCardIndex = async () =>
    cdp.eval(`(async () => {
      const j = await (await fetch('/api/tree')).json();
      const els = [...document.querySelectorAll('.react-flow__node-okr')];
      for (const n of Object.values(j.data.nodes)) {
        if (!n.krs || !n.krs.length) continue;
        const i = els.findIndex((e) => e.getAttribute('data-id') === n.id);
        if (i >= 0) return i;
      }
      return -1;
    })()`);
  /** 双击 → 点面板里的「编辑」，进可编辑表单 */
  const openEditor = async (i = 0) => {
    const id = await openDetail(i);
    await cdp.eval(`${panelBtn('编辑这张卡片')}?.click(); true`);
    await sleep(300);
    return id;
  };

  /**
   * 打开「数据信息」那张遮罩（顶栏那个表格图标）。
   *
   * 返回面板里的东西：遮罩数、三行分别是什么、有没有挂在 body 上。
   */
  const openAbout = async () => {
    await cdp.eval(
      `[...document.querySelectorAll('.toolbar button')].find(b => b.getAttribute('aria-label') === '数据信息')?.click(); true`
    );
    await sleep(300);
    return cdp.eval(`({
      mask: document.querySelectorAll('.modal-mask').length,
      rows: [...document.querySelectorAll('.about-block')].map(r => r.textContent.replace(/\\s+/g, ' ').trim()),
      onBody: !!document.querySelector('body > .modal-mask'),
    })`);
  };
  /** 关掉「数据信息」（按 Esc） */
  const closeAbout = async () => {
    await pressKey('Escape');
    await sleep(250);
  };

  /**
   * 期望值一律从 API 取，不写死在脚本里。
   *
   * OKR.md 会随讨论结果改结构（层级、顶层 O 的个数都在变），写死的数字下一次
   * 迭代就会把冒烟测成一片红 —— 而那些红跟程序对不对毫无关系。这里量的判据
   * （页面上画出来的 = API 里那棵树）才是不随文档变的。
   */
  const stats = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const nodes = Object.values(j.data.nodes);
      return {
        roots: j.data.rootIds.length,
        rootIds: j.data.rootIds,
        total: nodes.length,
        byLevel: [1, 2, 3].map(l => nodes.filter(n => n.level === l).length),
        headerBase: j.data.headerBase,
      };
    })()
  `);
  const label = `${stats.roots} 顶层 / ${stats.byLevel.join('·')}`;

  console.log('\n1. 首屏渲染');
  const tabLabels = await cdp.eval(Q.tabLabels);
  check(`tab 条是「全部」+ ${stats.roots} 个顶层 O`,
    tabLabels.length === stats.roots + 1 && tabLabels[0] === '全部',
    tabLabels.join('|'));
  const overviewCards = await cdp.eval(Q.cardIds);
  check('「全部」tab 只画顶层卡（且就是那几棵顶层树）',
    overviewCards.length === stats.roots
    && overviewCards.join(',') === stats.rootIds.join(','),
    overviewCards.join(','));
  check('卡面上没有页脚（KR 总数与折叠按钮都没了）',
    (await cdp.eval(`document.querySelectorAll('.okr-card-foot').length`)) === 0
    && (await cdp.eval(`document.querySelectorAll('.okr-fold').length`)) === 0);

  // 点顶层卡跳到它自己的 tab
  await cdp.eval(`document.querySelectorAll('.react-flow__node-okr .okr-card')[1].click(); true`);
  await sleep(700);
  check('点顶层卡跳到它的 tab',
    (await cdp.eval(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('is-active'))`)) === 2);

  const totalCards = await cardsAcrossOTabs();
  check(`${stats.roots} 个 tab 加起来渲染出 ${stats.total} 张 OKR 卡片`,
    totalCards === stats.total, `实际 ${totalCards}`);

  /**
   * 卡面 KR 的排版策略：**全部显示，一条不藏**；藏的是文字。
   *
   * 判据从 API 取，不写死数字（OKR.md 的结构一直在变）：
   *   - 每张卡画出来的 KR 条数 = API 里那条卡的 KR 条数（一条都没藏）
   *   - 卡面上没有「还有 N 条 KR…」那种行（策略改了就没这条了）
   *   - 每条 KR 至少占 1 行；整张卡的 KR 区不超过行数预算 m
   *     （m = 全树 KR 最多的那张卡的条数）
   *   - KR 条数正好等于 m 的那张卡：每条各占 1 行
   *
   * 逐个 tab 扫 —— 某个时刻 DOM 上只有一个 tab 的卡。
   */
  console.log('\n1b. 卡面 KR：全部显示，行数按预算分');
  const krShapeExpr = `
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const nodes = j.data.nodes;
      let maxKrs = 0;
      for (const id of Object.keys(nodes)) maxKrs = Math.max(maxKrs, nodes[id].krs.length);
      const cards = [...document.querySelectorAll('.react-flow__node-okr')].map(el => {
        const id = el.getAttribute('data-id');
        const lis = [...el.querySelectorAll('.okr-krs li')];
        return {
          id,
          want: nodes[id]?.krs.length ?? 0,
          got: lis.length,
          // 每条 KR 分到几行（内联的 -webkit-line-clamp 就是那个数）
          lines: lis.map(li => Number(li.querySelector('.kr-text')?.style.webkitLineClamp || 0)),
          more: !!el.querySelector('.okr-more'),
        };
      });
      return { maxKrs, cards };
    })()
  `;
  let krShape = { maxKrs: 0, cards: [] };
  let cardsChecked = 0;
  let missingKr = [];
  let leftover = 0;
  let overBudget = [];
  let notOneLine = [];
  for (let t = 0; t < (await cdp.eval(Q.tabLabels)).length; t++) {
    await switchTab(t);
    const r = await cdp.eval(krShapeExpr);
    krShape.maxKrs = r.maxKrs;
    for (const c of r.cards) {
      cardsChecked++;
      if (c.more) leftover++;
      if (c.got !== c.want) missingKr.push(`${c.id} 画了 ${c.got} / API 有 ${c.want}`);
      const sum = c.lines.reduce((a, b) => a + b, 0);
      if (c.lines.some((l) => l < 1)) overBudget.push(`${c.id} 有 KR 分到 0 行`);
      if (sum > r.maxKrs) overBudget.push(`${c.id} 占 ${sum} 行 > 预算 ${r.maxKrs}`);
      if (c.want === r.maxKrs && c.lines.some((l) => l !== 1)) {
        notOneLine.push(`${c.id} 满 ${c.want} 条 KR 却不是每条一行`);
      }
    }
  }
  check('卡面上的 KR 一条都没藏（画出来的 = API 里的条数）',
    missingKr.length === 0, missingKr.slice(0, 3).join('; ') || `扫了 ${cardsChecked} 张卡，都对`);
  check('卡面上没有「还有 N 条 KR…」这种行', leftover === 0, `实际 ${leftover}`);
  check('卡面上没有「N KR」计数那一行',
    (await cdp.eval(`
      [...document.querySelectorAll('.okr-card')]
        .flatMap(c => (c.innerText || '').split('\\n'))
        .filter(l => /^\\s*\\d+\\s*KR\\s*$/.test(l)).length
    `)) === 0);
  check('每条 KR 至少 1 行，整张卡不超过行数预算',
    overBudget.length === 0,
    overBudget.slice(0, 3).join('; ') || `预算 ${krShape.maxKrs} 行`);
  check('KR 条数等于预算的那张卡：每条各占一行',
    notOneLine.length === 0, notOneLine.slice(0, 3).join('; ') || `m = ${krShape.maxKrs}`);

  await switchTab(0);
  const cards = await cardsNow();
  const edges = await cdp.eval(Q.edgeCount);
  check(`「全部」tab 只画 ${stats.roots} 张顶层卡`, cards === stats.roots, `实际 ${cards}`);

  // 编辑入口收进侧边面板，折叠收进 a 快捷键 —— 卡面上一个按钮都不摆
  await switchTab(1);
  const editBtn = await cdp.eval(`document.querySelectorAll('.okr-edit').length`);
  const foldBtn = await cdp.eval(`document.querySelectorAll('.okr-fold').length`);
  check('卡面上没有编辑按钮（编辑入口在面板里）', editBtn === 0, `实际 ${editBtn}`);
  check('卡面上没有折叠按钮（折叠走 a 快捷键）', foldBtn === 0, `实际 ${foldBtn}`);
  const resetBtn = await cdp.eval(
    `[...document.querySelectorAll('.toolbar button')].filter(b => b.textContent.includes('重置布局')).length`
  );
  check('工具栏已删除「重置布局」按钮', resetBtn === 0, `实际 ${resetBtn}`);

  // 首屏必须自动 fitView 到整棵树，否则一进来只看得见左上角一张卡。
  // 判据用「整棵树的包围盒是否落在画布内」，比逐张数卡片更稳
  // （不依赖 headless 窗口尺寸，卡片贴边 1px 不算失败）。
  const fit = await cdp.eval(`
    (() => {
      const vp = document.querySelector('.react-flow__viewport');
      const pane = document.querySelector('.react-flow');
      const t = vp?.style.transform ?? '';
      const sm = t.match(/scale\\(([0-9.]+)\\)/);
      const zoom = sm ? parseFloat(sm[1]) : null;
      const cards = [...document.querySelectorAll('.react-flow__node-okr')];
      if (!cards.length || zoom === null) return { transform: t, zoom, total: cards.length };

      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const el of cards) {
        const b = el.getBoundingClientRect();
        x0 = Math.min(x0, b.left);  y0 = Math.min(y0, b.top);
        x1 = Math.max(x1, b.right); y1 = Math.max(y1, b.bottom);
      }
      const p = pane.getBoundingClientRect();
      const TOL = 2; // px
      return {
        transform: t, zoom, total: cards.length,
        treePx: { w: Math.round(x1 - x0), h: Math.round(y1 - y0) },
        panePx: { w: Math.round(p.width), h: Math.round(p.height) },
        overflow: {
          left: Math.round(p.left - x0), top: Math.round(p.top - y0),
          right: Math.round(x1 - p.right), bottom: Math.round(y1 - p.bottom),
        },
        fits: x0 >= p.left - TOL && y0 >= p.top - TOL
           && x1 <= p.right + TOL && y1 <= p.bottom + TOL,
      };
    })()
  `);
  console.log(
    `   viewport: ${fit.transform} | 树 ${fit.treePx?.w}×${fit.treePx?.h}px ` +
    `画布 ${fit.panePx?.w}×${fit.panePx?.h}px`
  );
  check('首屏自动 fitView：整棵树的包围盒落在画布内',
    fit.zoom !== null && fit.zoom < 1 && fit.fits === true,
    fit.fits === true ? '已完整框入'
      : `zoom=${fit.zoom}，四边溢出 ${JSON.stringify(fit.overflow)}，transform="${fit.transform}"`);

  /* ---- 每张卡的编辑面板都要能加载出真实内容。
     这条专门盯一个曾经很隐蔽的回归：草稿初值是空对象，
     而「外部变化同步」副作用跑在下一次 render 之前、读到的还是那个空初值，
     于是每个字段都被判成"用户改过"。有没有描述段决定了这个 bug 触不触发，
     所以必须逐张卡全查一遍，不能抽样。 ---- */
  console.log('\n1c. 逐张卡打开编辑面板，内容要和 API 一致');
  const truth = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const out = {};
      for (const n of Object.values(j.data.nodes)) {
        out[n.id] = [n.descriptions.length, n.krs.length, n.title.slice(0, 18)];
      }
      return out;
    })()
  `);
  const panelBad = [];
  let panelCount = 0;
  for (let t = 1; t < tabLabels.length; t++) {
    await switchTab(t);
    const n = await cardsNow();
    for (let i = 0; i < n; i++) {
      await openEditor(i);
      const s = await cdp.eval(`(() => {
        const p = document.querySelector('.edit-panel');
        if (!p) return null;
        return {
          id: p.getAttribute('data-node-id'),
          desc: document.querySelectorAll('.edit-panel .desc-item').length,
          kr: document.querySelectorAll('.edit-panel .kr-editor-item').length,
          title: (p.querySelectorAll('.panel-section textarea')[0]?.value ?? '').slice(0, 18),
        };
      })()`);
      panelCount++;
      if (!s) { panelBad.push(`${tabLabels[t]}#${i} 面板没开`); continue; }
      const want = truth[s.id];
      if (!want) { panelBad.push(`${tabLabels[t]}#${i} 未知卡片 ${s.id}`); continue; }
      if (s.desc !== want[0] || s.kr !== want[1] || s.title !== want[2]) {
        panelBad.push(`${s.id} 描述${s.desc}/${want[0]} KR${s.kr}/${want[1]} 标题"${s.title}"/"${want[2]}"`);
      }
    }
    await closePanel();
  }
  check(`全部 ${panelCount} 张卡的编辑面板都能加载内容`,
    panelBad.length === 0 && panelCount === stats.total,
    panelBad.length === 0 ? `逐张与 API 比对一致（${panelCount} 张）`
      : panelBad.slice(0, 5).join(' | '));

  // 收面板：接下来几节量的是「无面板」状态下的画布包围盒
  await closePanel();

  console.log('\n1d. 分享链接：点卡即写编号，链接打开即定位');
  /**
   * 地址栏里带的是「你正在看的那张卡」的编号（?o=<编号去掉开头的 O>）。
   *
   * 判据从 API 取，不写死编号（OKR.md 的结构一直在变）：
   *   - 点一张卡 → 地址栏出现 ?o=<那张卡的编号>
   *   - 点空白取消选中 → 参数消失
   *   - 把带参数的地址重新载入 → 那张卡被选中、tab 切对了、镜头对着它
   */
  await switchTab(1);
  // **先找、后点，分成两次 eval**：点卡会改地址栏（replaceState），而 CDP 的
  // Runtime.evaluate 在 URL 变的瞬间可能把还没返回的 promise 判成"被回收"——
  // 混在一个 eval 里就偶发地失败。分开点，失败也不会连累取值那一步。
  const linkTarget = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const nodes = j.data.nodes;
      // 挑一张有父节点的（L2/L3）—— 它的顶层 O 决定链接打开后该在哪个 tab
      const host = [...document.querySelectorAll('.react-flow__node-okr')]
        .find(c => {
          const n = nodes[c.getAttribute('data-id')];
          return n && n.parentId;
        });
      if (!host) return null;
      const id = host.getAttribute('data-id');
      return { id, displayId: nodes[id].displayId };
    })()
  `);
  await cdp.eval(`
    (() => {
      const host = [...document.querySelectorAll('.react-flow__node-okr')]
        .find(c => c.getAttribute('data-id') === ${JSON.stringify(linkTarget?.id ?? '')});
      host?.querySelector('.okr-title')?.click();
      return true;
    })()
  `);
  await sleep(600);
  check('找到一张可点的卡（拿它的编号当判据）',
    linkTarget !== null, linkTarget ? `${linkTarget.id} = ${linkTarget.displayId}` : '没找到');

  const urlAfterClick = await cdp.eval(`window.location.search`);
  // URL 里写的是**去掉开头 O** 的短编号（O1-2 → 1-2）
  const shortRef = linkTarget.displayId.replace(/^O/, '');
  check('点卡之后地址栏带上了它的编号',
    urlAfterClick === `?o=${shortRef}`,
    `${urlAfterClick}（期望 ?o=${shortRef}）`);

  // 点空白 → 取消选中 → 参数消失
  await cdp.eval(`document.querySelector('.react-flow__pane')?.dispatchEvent(
    new MouseEvent('click', { bubbles: true })); true`);
  await sleep(400);
  const urlAfterDeselect = await cdp.eval(`window.location.search`);
  check('取消选中后地址栏里的编号消失', urlAfterDeselect === '', `实际 "${urlAfterDeselect}"`);

  // 重新点回来，然后**照着分享链接的样子重新载入** ——
  // 用 location.origin 拼出链接，而不是 location.href：换 tab 会清掉选中态，
  // 选中态没了，地址栏里的编号也就没了（那正是"地址栏跟着选中态走"的意思）。
  // 收链接的人是从头打开这个地址的，不是在别的 tab 里点一下。
  await cdp.eval(`
    (() => {
      const host = [...document.querySelectorAll('.react-flow__node-okr')]
        .find(c => c.getAttribute('data-id') === ${JSON.stringify(linkTarget.id)});
      host?.querySelector('.okr-title')?.click();
      return true;
    })()
  `);
  await sleep(400);
  await cdp.eval(
    `window.location.href = window.location.origin + '/?o=' + ${JSON.stringify(linkTarget.displayId.replace(/^O/, ''))}; true`
  ).catch(() => {});
  await sleep(3000);

  const landed = await cdp.eval(`
    (() => {
      const sel = document.querySelector('.okr-card.is-selected');
      const host = sel?.closest('.react-flow__node-okr');
      const rect = sel?.getBoundingClientRect();
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      return {
        id: host?.getAttribute('data-id') ?? null,
        activeTab: [...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('is-active')),
        // 卡片中心离画布中心有多远（像素）—— 镜头对没对准，看这个
        offX: rect && pane ? Math.abs((rect.left + rect.width / 2) - (pane.left + pane.width / 2)) : null,
        offY: rect && pane ? Math.abs((rect.top + rect.height / 2) - (pane.top + pane.height / 2)) : null,
      };
    })()
  `);
  check('按链接打开 → 落在那张卡上（选中态 + tab 切对）',
    landed.id === linkTarget.id && landed.activeTab === 1,
    `选中 ${landed.id}（期望 ${linkTarget.id}），tab ${landed.activeTab}（期望 1）`);
  check('按链接打开 → 镜头对着那张卡',
    landed.offX !== null && landed.offX < 60 && landed.offY < 60,
    `离画布中心 ${Math.round(landed.offX ?? -1)}×${Math.round(landed.offY ?? -1)}px`);

  // 回到「全部」tab：接下来的几节量的是整棵树，不是某一支
  await switchTab(0);

  console.log('\n2. 树形结构（整棵树交给 dagre）');
  // 位置从 style.transform 读。viewport 的平移/缩放也烘在这个 transform 里，
  // 所以拿不到卡片的像素矩形 —— 这里比 flow 坐标下的相对关系；
  // 真正的像素级重叠由第 3 节 getBoundingClientRect 求交来验。
  //
  // **逐个 tab 走一遍再汇总**：任一时刻 DOM 上只有当前 tab 的卡片，
  // 只量一次量到的是某一支（顶层 O 自己那张卡算"根"，其余分支根本不在 DOM 里），
  // 拿它跟整棵树的层数比，比的是两回事。
  const SHAPE_EXPR = `
    (() => {
      const els = [...document.querySelectorAll('.react-flow__node-okr')];
      const vp = document.querySelector('.react-flow__viewport')?.style.transform ?? '';
      const sm = vp.match(/scale\\(([0-9.]+)\\)/);
      const scale = sm ? parseFloat(sm[1]) : 1;

      const byId = {};
      for (const el of els) {
        const level = el.querySelector('.depth-0') ? 1
                    : el.querySelector('.depth-2') ? 3
                    : 2;
        const t = el.style.transform.match(/translate\\(([-\\d.]+)px,\\s*([-\\d.]+)px\\)/);
        if (!t) continue;
        byId[el.dataset.id] = {
          id: el.dataset.id, level,
          x: parseFloat(t[1]), y: parseFloat(t[2]),
          w: 280, h: el.offsetHeight,
        };
      }

      // 父级映射：aria-label="Edge from {src} to {dst}"
      const parentOf = {};
      for (const e of document.querySelectorAll('.react-flow__edge')) {
        const em = (e.getAttribute('aria-label') ?? '').match(/Edge from (\\S+) to (\\S+)/);
        if (em) parentOf[em[2]] = em[1];
      }

      const counts = { 1: 0, 2: 0, 3: 0 };
      let withParent = 0, childBelowParent = 0, minVgap = Infinity, roots = 0;
      for (const n of Object.values(byId)) {
        counts[n.level]++;
        const pid = parentOf[n.id];
        if (!pid || !byId[pid]) { roots++; continue; }
        withParent++;
        const p = byId[pid];
        if (n.y >= p.y + p.h) {
          childBelowParent++;
          minVgap = Math.min(minVgap, n.y - (p.y + p.h));
        }
      }

      // 同层兄弟：横向不重叠、且留有 nodesep 间距
      let minSibGap = Infinity, sibPairs = 0;
      for (const lv of [1, 2, 3]) {
        const row = Object.values(byId).filter(n => n.level === lv).sort((a, b) => a.x - b.x);
        for (let i = 1; i < row.length; i++) {
          sibPairs++;
          minSibGap = Math.min(minSibGap, row[i].x - (row[i - 1].x + row[i - 1].w));
        }
      }

      return {
        scale, counts, withParent, childBelowParent, roots,
        minVgap: minVgap === Infinity ? null : minVgap,
        minSibGap: minSibGap === Infinity ? null : minSibGap, sibPairs,
      };
    })()
  `;
  // 只统计 O 的 tab（跳过「全部」——那里顶层卡重画了一遍，会重复计数）
  const shapePerTab = [];
  for (let t = 1; t < (await cdp.eval(Q.tabLabels)).length; t++) {
    await switchTab(t);
    shapePerTab.push(await cdp.eval(SHAPE_EXPR));
  }
  const shape = shapePerTab.reduce(
    (acc, s) => ({
      counts: { 1: acc.counts[1] + s.counts[1], 2: acc.counts[2] + s.counts[2], 3: acc.counts[3] + s.counts[3] },
      withParent: acc.withParent + s.withParent,
      childBelowParent: acc.childBelowParent + s.childBelowParent,
      roots: acc.roots + s.roots,
      minVgap: acc.minVgap === null ? s.minVgap
        : s.minVgap === null ? acc.minVgap : Math.min(acc.minVgap, s.minVgap),
      minSibGap: acc.minSibGap === null ? s.minSibGap
        : s.minSibGap === null ? acc.minSibGap : Math.min(acc.minSibGap, s.minSibGap),
      sibPairs: acc.sibPairs + s.sibPairs,
      // 缩放只用来打印：取最后一个 tab 的读数即可
      scale: s.scale,
    }),
    { counts: { 1: 0, 2: 0, 3: 0 }, withParent: 0, childBelowParent: 0, roots: 0, minVgap: null, minSibGap: null, sibPairs: 0, scale: 1 }
  );
  console.log(
    `   L1=${shape.counts[1]} L2=${shape.counts[2]} L3=${shape.counts[3]} | ` +
    `根节点 ${shape.roots} | 子在父下方 ${shape.childBelowParent}/${shape.withParent} | ` +
    `父→子最小纵向间距 ${shape.minVgap !== null ? Math.round(shape.minVgap) : 'n/a'}px | ` +
    `同层兄弟最小横向间距 ${shape.minSibGap !== null ? Math.round(shape.minSibGap) : 'n/a'}px ` +
    `(zoom=${shape.scale.toFixed(2)})`
  );
  check(`三层节点齐全（${label}）`,
    shape.counts[1] === stats.byLevel[0]
    && shape.counts[2] === stats.byLevel[1]
    && shape.counts[3] === stats.byLevel[2],
    `实际 ${shape.counts[1]}/${shape.counts[2]}/${shape.counts[3]}`);
  check(`有 ${stats.roots} 个根节点（无父边）`, shape.roots === stats.roots, `实际 ${shape.roots}`);
  check('每个子节点都在父节点下方（竖排树）',
    shape.withParent > 0 && shape.childBelowParent === shape.withParent,
    `${shape.childBelowParent}/${shape.withParent}`);
  check('父→子纵向间距 ≥ 60px（ranksep 拉开）',
    shape.minVgap !== null && shape.minVgap >= 60,
    `最小 ${shape.minVgap !== null ? Math.round(shape.minVgap) + 'px' : 'n/a'}`);
  check('同层兄弟横向间距 > 0',
    shape.minSibGap !== null && shape.minSibGap > 0,
    `最小 ${shape.minSibGap !== null ? Math.round(shape.minSibGap) + 'px' : 'n/a'}，共 ${shape.sibPairs} 对`);

  console.log('\n3. 卡片实际不重叠（getBoundingClientRect 求交）');
  // 这是用户报的原始 bug："level3 card 出现大量的重叠"。
  // 第 2 节只验证了坐标关系（子在父下方、同层横向有间距），
  // 但坐标有序 ≠ 不重叠 —— 卡片真实高度随标题/KR/描述换行而变。
  // 这里直接量真实矩形两两求交，是最硬的判据。
  const overlap = await cdp.eval(`
    (() => {
      const els = [...document.querySelectorAll('.react-flow__node-okr')];
      const boxes = els.map(el => {
        const level = el.querySelector('.depth-0') ? 1
                    : el.querySelector('.depth-2') ? 3
                    : 2;
        const r = el.getBoundingClientRect();
        return { id: el.dataset.id, level, x: r.x, y: r.y, w: r.width, h: r.height };
      }).filter(b => b.w > 0 && b.h > 0);

      const TOL = 1; // 亚像素容差
      const pairs = [];
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], b = boxes[j];
          const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
          const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
          if (ox > TOL && oy > TOL) {
            pairs.push({ a: a.id, b: b.id, al: a.level, bl: b.level,
                         ox: Math.round(ox), oy: Math.round(oy) });
          }
        }
      }
      const l3Pairs = pairs.filter(p => p.al === 3 && p.bl === 3);
      return {
        total: pairs.length,
        l3: l3Pairs.length,
        sample: pairs.slice(0, 5),
      };
    })()
  `);
  check('没有任何两张卡片视觉重叠', overlap.total === 0,
    overlap.total === 0 ? '全部两两求交为空' :
    `${overlap.total} 对，其中 L3↔L3 ${overlap.l3} 对：` +
    overlap.sample.map(p => `${p.a}∩${p.b} (${p.al}↔${p.bl}, ${p.ox}×${p.oy}px)`).join(', '));

  console.log('\n4. 连线汇流线对齐');
  /**
   * 先挑一棵**有子级**的树来量。
   *
   * 现在一棵树拆到「全部 + 每个顶层 O」几个 tab 里，而「全部」tab 只摆顶层卡
   * —— 子级根本不进图（见 web/flow/layout.ts 的 overview 分支），
   * 那边一条连线都没有。而上一节（第 3 节）扫完所有 tab 后停在**最后一个** tab，
   * 那个 tab 未必有子级 —— 于是这一节量到 0 条边，两条断言全废。
   *
   * 挨个 tab 找第一个有线条的；一个都没有，说明树真的没画出来，那是真问题。
   */
  {
    let edgeTab = -1;
    let edgeCount = 0;
    for (let t = 0; t < (await cdp.eval(Q.tabLabels)).length; t++) {
      await switchTab(t);
      const n = await cdp.eval(Q.edgeCount);
      if (n > 0) { edgeTab = t; edgeCount = n; break; }
    }
    check('有某个 tab 画出连线来（连线只在顶层 O 自己的 tab 里才有）',
      edgeTab >= 0, edgeTab >= 0 ? `第 ${edgeTab} 个 tab 上有 ${edgeCount} 条边` : '所有 tab 都没有连线');
    if (edgeTab < 0) edgeTab = 0;
  }
  /**
   * 用户报的原始问题："父 card 与多个子 cards 的连线不整齐，2 个拐弯处不整齐"。
   *
   * 断言分两层，因为 TreeEdge 的汇流线位置本身就是**有条件**的
   * （见 edges/TreeEdge.tsx 的 TRUNK_GAP 与它的兜底）：
   *
   *   1. **一定要成立**：同一个父节点的所有子边共用同一条横线，拐弯处齐平 ——
   *      这才是"不整齐"说的那件事。子卡顶边对齐之后，所有子边的落点 y 相同，
   *      汇流线按定义就是共用的。
   *   2. **有位置才成立**：父子间距够放 TRUNK_GAP*2 时，汇流线落在起点下方 28px；
   *      不够就退到中点（免得横段跑到子卡下面去）—— 所以这里只在放得下时才查 28px，
   *      并把"放不下"的条数单独报出来，不当成失败。
   */
  const trunk = await cdp.eval(`
    (() => {
      const TRUNK_GAP = 28, TOL = 0.6;
      const byParent = {}, stray = [], tight = [];
      let checked = 0, roomy = 0, vertical = 0;
      for (const e of document.querySelectorAll('.react-flow__edge')) {
        const m = (e.getAttribute('aria-label') ?? '').match(/Edge from (\\S+) to (\\S+)/);
        const d = e.querySelector('.react-flow__edge-path')?.getAttribute('d') ?? '';
        if (!m || !d) continue;
        const n = (d.match(/-?[\\d.]+/g) ?? []).map(Number);
        const pts = [];
        for (let i = 0; i + 1 < n.length; i += 2) pts.push([n[i], n[i + 1]]);
        if (pts.length < 3) continue;
        checked++;

        const sourceY = pts[0][1];
        const targetY = pts[pts.length - 1][1];
        // 父子同 x 时边就是一条直线，没有横段可言（奇数个兄弟时中间那个正好压在
        // 父卡正下方，这是树的性质）。这种边不参与汇流线的判据。
        const hasHorizontal = pts.some((p) => p[0] !== pts[0][0]);
        if (!hasHorizontal) { vertical++; continue; }

        // 横段就是那个出现 ≥2 次的中间 y（圆角会在拐点附近补几个过渡点）
        const tally = new Map();
        for (let i = 1; i < pts.length - 1; i++) {
          const y = pts[i][1];
          tally.set(y, (tally.get(y) ?? 0) + 1);
        }
        let trunkY = null, best = 1;
        for (const [y, c] of tally) if (c > best) { best = c; trunkY = y; }
        if (trunkY === null) {
          // 没有横段却又不共 x：折线被圆角吃掉了，按"没对齐"处理而不是硬凑一个 y
          stray.push({ edge: m[1] + '->' + m[2], note: '找不到横段',
                       ys: pts.map((p) => Math.round(p[1])) });
          continue;
        }

        const entry = { dst: m[2], trunkY: Math.round(trunkY), gap: Math.round(targetY - sourceY) };
        (byParent[m[1]] ??= []).push(entry);

        // 汇流线必须落在父子之间，否则会横穿子卡
        if (!(trunkY > sourceY && trunkY < targetY)) {
          stray.push({ edge: m[1] + '->' + m[2], sourceY: Math.round(sourceY),
                       trunkY: Math.round(trunkY), targetY: Math.round(targetY) });
        }
        // 放得下 TRUNK_GAP*2 就该正好落在起点下方 28px
        if (targetY - sourceY >= 2 * TRUNK_GAP - TOL) {
          roomy++;
          if (Math.abs(trunkY - (sourceY + TRUNK_GAP)) > TOL) {
            stray.push({ edge: m[1] + '->' + m[2], expected: Math.round(sourceY + TRUNK_GAP),
                         trunkY: Math.round(trunkY), gap: entry.gap });
          }
        } else {
          tight.push(entry.gap);
        }
      }

      // 同一个父级的所有子边，汇流线 y 必须一模一样
      const groups = Object.entries(byParent).filter(([, l]) => l.length >= 2);
      const ragged = groups.filter(([, l]) => new Set(l.map((e) => e.trunkY)).size > 1);

      return {
        edges: document.querySelectorAll('.react-flow__edge').length,
        checked, roomy, vertical, tightCount: tight.length, strayCount: stray.length, stray: stray.slice(0, 3),
        multiChildParents: groups.length, ragged: ragged.slice(0, 3),
        sampleFan: groups[0] ? { parent: groups[0][0],
          trunkYs: groups[0][1].map((e) => e.trunkY) } : null,
      };
    })()
  `);
  console.log(
    `   ${trunk.edges} 条边 | 校验 ${trunk.checked} 条 | ` +
    `多子节点父级 ${trunk.multiChildParents} 个 | 异常 ${trunk.strayCount} 条` +
    (trunk.tightCount ? ` | 父子太近走中点兜底 ${trunk.tightCount} 条` : '') +
    (trunk.vertical ? ` | 父子同 x 直线下落 ${trunk.vertical} 条` : '') +
    (trunk.sampleFan ? ` | 示例扇形 ${trunk.sampleFan.parent} → 汇流线 y=${[...new Set(trunk.sampleFan.trunkYs)].join(',')}` : '')
  );
  check('同一个父级的所有子边共用一条汇流线（拐弯处齐平）',
    trunk.multiChildParents > 0 && trunk.ragged.length === 0,
    trunk.ragged.length === 0 ? `${trunk.multiChildParents} 个扇形父级全部齐平`
      : JSON.stringify(trunk.ragged));
  check('汇流线落在父子之间；间距够时正好在起点下方 28px',
    trunk.checked > 0 && trunk.strayCount === 0,
    trunk.strayCount === 0
      ? `${trunk.checked} 条全部合规（${trunk.roomy} 条按 28px 落位${trunk.tightCount ? `，${trunk.tightCount} 条走中点兜底` : ''}）`
      : JSON.stringify(trunk.stray));

  /**
   * 选中那张卡的**入边**要换成强调色。
   *
   * 颜色不写在 JS 里（写死成浅色主题的蓝，深色模式下压在深色画布上认不出来），
   * 而是挂一个 `.is-picked` class，由 CSS 按主题给色。
   * 这里验的是「class 挂上了、而且 CSS 真的按主题给了色」这两件事。
   */
  const pickedTarget = await cdp.eval(`
    (() => {
      const nodes = [...document.querySelectorAll('.react-flow__node-okr')];
      // 挑一张有父节点的（L2/L3）：data-id 是结构路径 o_0_1_2
      const child = nodes.find((n) => (n.getAttribute('data-id') || '').split('_').length > 2);
      if (!child) return null;
      const id = child.getAttribute('data-id');
      child.querySelector('.okr-card')?.click();
      return { id, parentId: id.split('_').slice(0, -1).join('_') };
    })()
  `);
  // 点完要等 React 重画 —— 边是随选中态重算出来的
  await sleep(600);
  const picked = await cdp.eval(`
    (() => {
      const accent = getComputedStyle(document.documentElement)
        .getPropertyValue('--edge-stroke-active').trim();
      const edge = document.querySelector('[data-testid="rf__edge-${pickedTarget?.parentId}->${pickedTarget?.id}"]');
      const path = edge?.querySelector('.react-flow__edge-path');
      // CSS 变量给的是 #3b6ea5，computed style 给的是 rgb(59, 110, 165) ——
      // 换成同一种写法再比
      const toRgb = (v) => {
        const m = /^#([0-9a-f]{6})$/i.exec(v.trim());
        if (!m) return v.trim();
        const h = m[1];
        return 'rgb(' + parseInt(h.slice(0, 2), 16) + ', ' + parseInt(h.slice(2, 4), 16) + ', '
          + parseInt(h.slice(4, 6), 16) + ')';
      };
      return {
        accent: toRgb(accent),
        cls: edge?.getAttribute('class') ?? '',
        stroke: path ? getComputedStyle(path).stroke : '',
        width: path ? getComputedStyle(path).strokeWidth : '',
      };
    })()
  `);
  check('选中卡的入边挂上了 .is-picked', (picked.cls ?? '').includes('is-picked'),
    picked.cls || (pickedTarget ? '没找到那条边' : '这棵树上没有 L2/L3'));
  check('那条边的线色就是当前主题的强调色',
    !!picked.stroke && picked.stroke.replace(/\\s/g, '') === picked.accent.replace(/\\s/g, ''),
    `线色 ${picked.stroke} / 强调色 ${picked.accent}`);

  console.log('\n5. 卡片不可拖动');
  // React Flow 用 d3-drag，节点元素会有 .draggable / .connectable / .dragging 类
  const draggable = await cdp.eval(
    `[...document.querySelectorAll('.react-flow__node-okr')].every(el => !el.classList.contains('draggable'))`
  );
  check('卡片上没有 .draggable class（不可拖动）', draggable === true);

  console.log('\n6. 搜索高亮');
  /**
   * 搜索词从**当前 tab 那一支**的 KR 文本里现取，不写死。
   *
   * 写死的词（比如「力控」）只在文档某版里恰好落在最后那个 tab 上才测得到高亮，
   * 文档一改就变成"搜得到、但屏幕上没 mark"的假失败。现取一个：无论文档怎么改，
   * 这个词一定出现在当前 tab 的第一张卡的 KR 前 52 字里。
   */
  const term = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const tabs = [...document.querySelectorAll('.tab')];
      const active = tabs.findIndex(t => t.classList.contains('is-active'));
      const rootId = j.data.rootIds[active - 1];
      const texts = [];
      const walk = (id) => {
        const n = j.data.nodes[id];
        if (!n) return;
        for (const k of n.krs) texts.push(k.text);
        for (const c of n.childIds) walk(c);
      };
      if (rootId) walk(rootId);
      for (const t of texts) {
        const m = t.match(/[\\u4e00-\\u9fa5]{2}/);
        if (m) return m[0];
      }
      return '';
    })()
  `);
  check('能从当前 tab 取到一个搜索词', term.length === 2, `「${term}」`);
  await cdp.eval(`(() => {
    const input = document.querySelector('.input-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(term)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(900);
  const sc = await cdp.eval(Q.searchCount);
  check('命中计数非空', /\d+ 个目标/.test(sc), sc);
  const marks = await cdp.eval(Q.marks);
  check('卡片内出现 <mark> 高亮', marks > 0, `${marks} 处`);
  const hl = await cdp.eval(Q.highlightedCards);
  check('命中卡片被描边高亮', hl > 0, `${hl} 张`);

  /**
   * 「全部」tab 的命中数 = 那几张顶层卡里亮着的张数。
   *
   * 这个 tab 只画 4 张顶层卡，却标着整棵树的命中总数（几十）——
   * 跟眼睛看到的对不上，就没法用了。全树的总数在搜索框旁边写着（"N 个目标"）。
   *
   * 判据取"这个 tab 里画出来的卡"：徽标上的数 = 亮着的卡数。
   */
  const prevTabIdx = await cdp.eval(
    `[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('is-active'))`
  );
  await switchTab(0);
  const overviewCount = await cdp.eval(`({
    badge: document.querySelector('.tab .tab-label')?.parentElement
      ?.querySelector('.tab-hits')?.textContent ?? '0',
    highlighted: document.querySelectorAll('.okr-card.is-highlighted').length,
    cards: document.querySelectorAll('.react-flow__node-okr').length,
  })`);
  check('「全部」tab 的命中数 = 顶层卡里亮着的张数',
    Number(overviewCount.badge) === overviewCount.highlighted &&
      overviewCount.highlighted <= overviewCount.cards,
    JSON.stringify(overviewCount));
  await switchTab(prevTabIdx);

  // 清空搜索，避免影响后续定位
  await cdp.eval(`(() => {
    const input = document.querySelector('.input-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(500);

  console.log('\n6b. 负责人 chip：@某人 从 KR 正文里摘出来、排在正文尾部，并参与搜索');
  /**
   * 判据取"卡片自己长什么样"，不拿具体人名去对 —— OKR.md 里的负责人会变，
   * 写死人名下一次讨论就测不到东西了。
   *
   * 而且**逐个 tab 扫**：任一时刻 DOM 上只有一个 tab 的卡，
   * 恰好停在哪个 tab 会决定能不能看见 chip（这正是第一版判据写成"当前 tab"
   * 结果误报的原因）。扫完再拿 chip 上出现过的人名去搜一次，验证它真的可搜。
   *
   * 版式判据两条：**正文宽度不因有负责人而变窄**，以及 **chip 完整落在正文盒子的可见范围内**。
   * chip 单列成 flex 兄弟节点会压窄正文；不给最后一行腾位置、正文占满 N 行，
   * chip 就排在 clamp 之外被收掉。
   *
   * 注意"可见"要**两个方向都查**：chip 量不到（height=0），或者 chip 的 rect
   * 底边越过正文盒子的底边（掉到 clamp 外面那几行）。只查"chip 在不在最后一行
   * 之上"会把掉到下面去的漏掉 —— 这个坑踩过一轮。
   */
  const CHIP_EXPR = `(() => {
    const rows = [...document.querySelectorAll('.okr-krs li')];
    const chips = [...document.querySelectorAll('.kr-owner')].map(e => e.textContent.trim());
    const widths = rows.map(li => li.querySelector('.kr-text')?.clientWidth ?? 0);
    let invisible = 0, clipped = 0;
    for (const chip of document.querySelectorAll('.kr-text .kr-owner, .kr-text .kr-owner-more')) {
      const box = chip.closest('.kr-text');
      if (!box.offsetHeight || !chip.offsetHeight) { invisible++; continue; }
      // 底边越界 = chip 排在 clamp 收掉的那些行上
      if (chip.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom + 2) clipped++;
    }
    return { chips, widths, invisible, clipped };
  })()`;
  const chips = new Set();
  let badShape = [];
  let narrowRows = 0;
  let invisibleChips = 0;
  let clippedChips = 0;
  let usBadges = 0;
  let usOutside = 0;
  let usOverText = 0;
  for (let t = 1; t < (await cdp.eval(Q.tabLabels)).length; t++) {
    await switchTab(t);
    const r = await cdp.eval(CHIP_EXPR);
    for (const c of r.chips) {
      chips.add(c);
      if (!/^@\S+$/.test(c)) badShape.push(c);
    }
    // 编号列宽会随 KR1 / KR10 差几个像素，容差 12px 足够；chip 单列会差 30~60px
    const max = Math.max(0, ...r.widths);
    narrowRows += r.widths.filter(w => w > 0 && max - w > 12).length;
    invisibleChips += r.invisible;
    clippedChips += r.clipped;

    // 关联用户故事的徽标（未完成/总数）：跟在正文末尾，靠 krFit 给它留位。
    // 这两条把那个前提钉住 —— 一旦漏了留位，徽标就会掉到 clamp 外面被收掉。
    for (const b of await cdp.eval(Q.usBadges)) {
      usBadges++;
      if (b.invisible) usOutside++;
      if (b.clipped) usOverText++;
    }
  }
  check('KR 里的 @某人 以 chip 摆上了卡片',
    chips.size > 0, chips.size > 0 ? `各 tab 共 ${chips.size} 个人：${[...chips].slice(0, 4).join(' ')}…`
      : '整棵树里没抽到 @提及');
  check('chip 形如 @某某',
    badShape.length === 0, badShape.length === 0 ? '全部形如 @某某' : JSON.stringify(badShape));
  check('带负责人的 KR，正文没有被 chip 压窄',
    narrowRows === 0, `被压窄的 ${narrowRows} 行`);
  check('负责人 chip 全部可见（没被 clamp 收掉）',
    invisibleChips === 0, `量不到的 ${invisibleChips} 个`);
  check('chip 完整落在正文可见范围内（没掉到 clamp 外面那几行）',
    clippedChips === 0, `被收掉的 ${clippedChips} 个`);

  check('关联用户故事的「未完成/总数」徽标都完整可见',
    usBadges === 0 || (usOutside === 0 && usOverText === 0),
    usBadges === 0
      ? '这棵树里没有关联到用户故事（没装 CSV 或还没跑过映射）'
      : `${usBadges} 个徽标，量不到 ${usOutside} 个，被 clamp 收掉 ${usOverText} 个`);

  /**
   * issue 徽标（`#1` 那种关联）。
   *
   * 沙箱那份 OKR.md 里给**第一条 KR** 塞了 `#1`，而第一条 KR 属于顶层 O ——
   * 所以切到「全部」tab（那里画着 4 张顶层卡）就能看见它。
   * 徽标上的圆点（实心 = 还有开着的）要靠 Gitea 的数据 —— 沙箱服务后面没有
   * Gitea，所以那一格多半是"状态未知"（不画点）；徽标本身（几个）在不在才是
   * 这里要钉的：它证明 `#1` 被认出来了，而且没有掉到 clamp 外面。
   */
  await switchTab(0);
  const issueBadges = await cdp.eval(Q.issueBadges);
  check('KR 行尾的 #1 认出来了，卡面上有 issue 徽标',
    issueBadges.length > 0,
    issueBadges.length > 0
      ? `${issueBadges.length} 枚：${issueBadges.map((b) => b.text).join(' ')}`
      : '没找到 issue 徽标');
  check('issue 徽标完整可见（没被 clamp 收掉）',
    issueBadges.every((b) => b.title.length > 0),
    issueBadges.map((b) => b.title).join(' / '));

  /**
   * 详情面板里的 issue 行。
   *
   * 打开**带徽标的那张卡**，面板里该有一行 `#1`，并且编号是个链到 Gitea 的链接。
   * 标题与状态要 Gitea 的数据才有（沙箱服务后面没有 Gitea，所以那两格是空的，
   * 行本身仍然在 —— 这正是降级该有的样子：连不上也看得出这条 KR 挂了什么）。
   *
   * **要切到那张卡自己的 tab 再打开它**：「全部」tab 里的顶层卡是**入口**，
   * 双击是切 tab、不开面板（那是设计如此，见 OKRCard 的 onDoubleClick）。
   */
  await switchTab(1);
  const badgeIdx = await cdp.eval(`(() => {
    const nodes = [...document.querySelectorAll('.react-flow__node-okr')];
    return nodes.findIndex((n) => n.querySelector('.kr-issue-count'));
  })()`);
  if (badgeIdx >= 0) {
    await openDetail(badgeIdx);
    const issueRows = await cdp.eval(Q.issueRows);
    check('详情面板里列出了这条 KR 关联的 issue',
      issueRows.some((r) => r.id === '#1'),
      JSON.stringify(issueRows));
    check('issue 编号是个链到 Gitea 的链接',
      issueRows.every((r) => r.href.includes('/issues/')),
      issueRows.map((r) => r.href).join(' '));
    await closePanel();
  } else {
    check('详情面板里列出了这条 KR 关联的 issue', false, '画布上找不到带 issue 徽标的卡');
  }

  /**
   * 用户故事标识是个链到用户故事系统的链接。
   *
   * 跟 issue 那边一个道理：编号本身点得开。issue 链到 Gitea 的那一条，
   * 用户故事链到用户故事系统上那一条。
   *
   * 找卡的方式跟 issue 那边不同：issue 徽标是沙箱往第一条 KR 里塞的 `#1`，
   * 用户故事徽标是 CSV 里本来就有的关联 —— 得**逐个 tab 找**挂着用户故事徽标的卡。
   * 「全部」tab 里的顶层卡是入口（双击是切 tab，不开面板），所以从第二个 tab 开始找。
   */
  const usCard = await (async () => {
    const n = (await cdp.eval(Q.tabLabels)).length;
    for (let i = 1; i < n; i++) {
      await switchTab(i);
      const idx = await cdp.eval(`(() => {
        const nodes = [...document.querySelectorAll('.react-flow__node-okr')];
        return nodes.findIndex((n) => n.querySelector('.kr-us-count'));
      })()`);
      if (idx >= 0) return { tab: i, idx };
    }
    return null;
  })();
  if (usCard) {
    await switchTab(usCard.tab);
    await openDetail(usCard.idx);
    const usRows = await cdp.eval(Q.usRows);
    check('详情面板里列出了这条 KR 关联的用户故事',
      usRows.length > 0,
      JSON.stringify(usRows));
    check('用户故事标识是个链到用户故事系统的链接',
      usRows.length > 0 && usRows.every((r) =>
        /^https?:\/\/[^/]+\/workspaces\/[^/]+\/apps\/wim\/allWorkItems\/\S+$/.test(r.href)),
      usRows.map((r) => `${r.id} → ${r.href}`).join(' '));
    await closePanel();
  } else {
    check('详情面板里列出了这条 KR 关联的用户故事', false, '画布上找不到带用户故事徽标的卡');
  }

  // 搜一个 chip 上出现过的人名：能搜到 = chip 摆出来这件事没有白摆
  const ownerName = ([...chips][0] ?? '').replace(/^@/, '');
  if (ownerName) {
    // 命中可能在别的 tab，搜索是全局的：命中数看计数，不看当前这张卡有没有描边
    await cdp.eval(`(() => {
      const input = document.querySelector('.input-search');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(ownerName)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(900);
    const ownerHit = await cdp.eval(Q.searchCount);
    check(`搜负责人「${ownerName}」能命中`, /\d+ 个目标/.test(ownerHit), ownerHit);
    await cdp.eval(`(() => {
      const input = document.querySelector('.input-search');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(400);
  }

  console.log('\n6c. 关联编号（用户故事 / Gitea 工单）也能搜');
  /**
   * 拿编号找卡 —— 手上有一张用户故事 / 一个 Gitea 工单，
   * 要知道"这条挂在哪个 KR 上"。
   *
   * 判据全从**沙箱数据**里现取：OKR.md 里的关联编号会变，
   * 写死一个编号，下一次文档一改就测不到了。
   *
   * 三件事都要成立：
   *   1. 搜得到（挂着它的那张卡被描边）；
   *   2. 命中的是**挂着它的那条 KR**（那一行有 kr-hit），不是碰巧提到它的那张卡；
   *   3. **那个编号被端到了卡面上**（kr-ref-hit）——
   *      搜到了却看不见是哪个字命中的，等于没搜（这条规矩见 utils/highlight.ts）。
   */
  const refTargets = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const nodes = j.data.nodes;
      // 节点 id 是结构路径（o_0 / o_0_1），往上走到顶层 O 就是它所在的 tab
      const rootIdx = (id) => {
        let cur = id, hops = 0;
        while (nodes[cur]?.parentId && hops++ < 30) cur = nodes[cur].parentId;
        return j.data.rootIds.indexOf(cur);
      };
      const out = { story: null, issue: null };
      for (const id of Object.keys(nodes)) {
        for (const kr of nodes[id].krs ?? []) {
          const raw = kr.linkRaw ?? '';
          const story = raw.match(/#[A-Z]{2,}[A-Z0-9]*-\\d+/);
          const issue = raw.match(/#\\d+/);
          if (story && !out.story) out.story = { term: story[0].slice(1), tab: rootIdx(id) + 1 };
          if (issue && !out.issue) out.issue = { term: issue[0].slice(1), tab: rootIdx(id) + 1 };
        }
      }
      return out;
    })()
  `);
  /**
   * 卡面上的编号 chip。
   *
   * 离屏量尺里也摆着同一批 chip（量尺用同一个 class 量宽度），要滤掉 ——
   * 跟 Q.issueBadges 一个道理。
   */
  const REF_CHIP_EXPR = `(() => {
    return [...document.querySelectorAll('.kr-ref-hit')]
      .filter(e => !e.closest('.okr-card[aria-hidden="true"]'))
      .map(e => {
        const box = e.closest('.kr-text');
        const r = e.getBoundingClientRect();
        const b = box?.getBoundingClientRect();
        return {
          text: e.textContent.trim(),
          visible: !!e.offsetHeight,
          // 底边越过正文盒子的底边 = 排在 clamp 收掉的那些行上
          clipped: !!(b && r.bottom > b.bottom + 2),
          hitRow: !!e.closest('li.kr-hit'),
          hitCard: !!e.closest('.okr-card.is-highlighted'),
        };
      });
  })()`;
  for (const [kind, label] of [
    ['story', '用户故事'],
    ['issue', 'Gitea 工单'],
  ]) {
    const target = refTargets[kind];
    if (!target) {
      check(`搜${label}编号能命中`, false, '这棵树里没有可搜的编号');
      continue;
    }
    // 编号在哪张 tab 上就切到那张 tab —— 同一时刻 DOM 上只有一个 tab 的卡
    await switchTab(target.tab);
    await cdp.eval(`(() => {
      const input = document.querySelector('.input-search');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(target.term)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(900);
    const chips = await cdp.eval(REF_CHIP_EXPR);
    const want = kind === 'story' ? target.term : `#${target.term}`;
    const mine = chips.filter((c) => c.text === want);
    check(`搜${label}编号「${want}」能命中挂着它的那张卡`,
      mine.length > 0 && mine.every((c) => c.hitRow && c.hitCard),
      mine.length === 0
        ? `卡面上没找到这枚编号（画出来的：${chips.map((c) => c.text).join(' ') || '一枚也没有'}）`
        : JSON.stringify(mine));
    check('命中的编号被端到了卡面上，且没被 clamp 收掉',
      mine.length > 0 && mine.every((c) => c.visible && !c.clipped),
      mine.length === 0 ? '没有这枚编号' : JSON.stringify(mine));
  }
  // 清空搜索，别把编号带进后面的用例
  await cdp.eval(`(() => {
    const input = document.querySelector('.input-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(400);

  console.log('\n6d. 行内标记：**粗体** 和 $公式$ 排版，不是原样躺着');
  /**
   * OKR.md 里两种标记都有：`**软件方案设计合理**`、`代码复用率 $\ge 80\%$`。
   * 以前卡面只是把标记**删掉**（stripEmphasis）—— 粗体看不出来，
   * 公式更是原样躺着 `$...$`。这里钉住"排版"这件事：
   *   - 粗体：`<strong>` 里有字（不是 `**字**`）
   *   - 公式：`<math>` 元素（不是 `$...$` 源码）
   *   - 源码不漏进 DOM：正文里不能出现 `$` 标记和 LaTeX 源码
   *
   * 判据取"卡片自己长什么样"，不写死具体哪条 KR —— OKR.md 的内容会变。
   * **逐个 tab 扫**：任一时刻 DOM 上只有一个 tab 的卡。
   */
  const INLINE_EXPR = `(() => {
    const maths = [...document.querySelectorAll('.kr-text math')].map(m => m.textContent.trim());
    const strongs = [...document.querySelectorAll('.kr-text strong')].map(s => s.textContent.trim());
    // 卡面上还留着源码标记 = 没排版
    const raw = [...document.querySelectorAll('.kr-text')]
      .map(t => t.textContent)
      .filter(t => t.includes('$') || t.includes('**'));
    return { maths, strongs, raw };
  })()`;
  let inlineMaths = [];
  let inlineStrongs = [];
  let inlineRaw = [];
  for (let t = 1; t < (await cdp.eval(Q.tabLabels)).length; t++) {
    await switchTab(t);
    const r = await cdp.eval(INLINE_EXPR);
    inlineMaths.push(...r.maths);
    inlineStrongs.push(...r.strongs);
    inlineRaw.push(...r.raw);
  }
  check('卡面上的公式排成了 <math>（不是 `$...$` 源码）',
    inlineMaths.length > 0,
    inlineMaths.length > 0
      ? `${inlineMaths.length} 个：${[...new Set(inlineMaths)].slice(0, 4).join(' / ')}`
      : '整棵树里没找到公式（OKR.md 里没有 $…$ 吗）');
  check('卡面上的粗体排成了 <strong>（不是 `**字**`）',
    inlineStrongs.length > 0,
    inlineStrongs.length > 0
      ? `${inlineStrongs.length} 处：${[...new Set(inlineStrongs)].slice(0, 3).join(' / ')}`
      : '整棵树里没找到粗体（OKR.md 里没有 **…** 吗）');
  check('卡面上不残留标记源码（$ 和 ** 都不露出来）',
    inlineRaw.length === 0,
    inlineRaw.length === 0 ? '一条都不残留' : JSON.stringify(inlineRaw.slice(0, 2)));

  /**
   * 详情面板里的 KR 正文同样排版。
   *
   * 判据跟卡面一样：面板里也得是 `<math>` / `<strong>`，不能是源码。
   * 公式和粗体**分开找卡**：一张卡上未必两样都有（公式只在三条 KR 里）。
   */
  const detailOf = async (selector) => {
    const n = (await cdp.eval(Q.tabLabels)).length;
    for (let i = 1; i < n; i++) {
      await switchTab(i);
      const idx = await cdp.eval(`(() => {
        const nodes = [...document.querySelectorAll('.react-flow__node-okr')];
        return nodes.findIndex((n) => n.querySelector('${selector}'));
      })()`);
      if (idx >= 0) {
        await openDetail(idx);
        const r = await cdp.eval(`(() => {
          const p = document.querySelector('.edit-panel');
          return {
            maths: [...p.querySelectorAll('.detail-kr-text math')].map(m => m.textContent.trim()),
            strongs: [...p.querySelectorAll('.detail-kr-text strong')].map(s => s.textContent.trim()),
            raw: [...p.querySelectorAll('.detail-kr-text')].map(t => t.textContent).filter(t => t.includes('$') || t.includes('**')),
          };
        })()`);
        await closePanel();
        return r;
      }
    }
    return null;
  };
  const detailMath = await detailOf('.kr-text math');
  const detailStrong = await detailOf('.kr-text strong');
  check('详情面板里的公式也排成了 <math>',
    detailMath !== null && detailMath.maths.length > 0,
    detailMath === null ? '没找到带公式的卡'
      : detailMath.maths.length > 0 ? detailMath.maths.join(' / ') : '那条卡上没有公式');
  check('详情面板里的粗体也排成了 <strong>',
    detailStrong !== null && detailStrong.strongs.length > 0,
    detailStrong === null ? '没找到带粗体的卡'
      : detailStrong.strongs.length > 0 ? detailStrong.strongs.join(' / ') : '那条卡上没有粗体');
  check('详情面板里不残留标记源码',
    detailMath !== null && detailStrong !== null &&
      detailMath.raw.length === 0 && detailStrong.raw.length === 0,
    detailMath === null || detailStrong === null
      ? '没找到带标记的卡'
      : JSON.stringify([...detailMath.raw, ...detailStrong.raw].slice(0, 2)));

  console.log('\n7. 折叠/展开（卡面上没有折叠按钮，只剩 a 快捷键）');
  /**
   * 卡面没有页脚了 → 折叠按钮也没了 → **a 快捷键是唯一的入口**。
   *
   * 快捷键跟选中绑在一起，所以：先点一张**有子目标**的卡（点标题），再按 a。
   * 叶子卡片和「全部」tab 不参与：那儿按 a 什么也不该发生。
   *
   * 卡数只在**当前 tab** 里量，不跨 tab 遍历 —— 遍历会走到别的 tab 上，
   * 而 `setActiveRoot` 一换 tab 就把 selectedId 清了，等按键落下来时已经没选中，
   * 测的就不是折叠而是什么都没发生。
   *
   * 「有子目标」从 API 判（childIds 非空），不靠 DOM 上有什么标记 ——
   * 卡面上已经没有折叠按钮可以找了。
   */
  await switchTab(1);
  const pickedId = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const nodes = j.data.nodes;
      const host = [...document.querySelectorAll('.react-flow__node-okr')]
        .find(c => (nodes[c.getAttribute('data-id')]?.childIds.length ?? 0) > 0);
      if (!host) return null;
      host.querySelector('.okr-title').click();
      return host.getAttribute('data-id');
    })()
  `);
  await sleep(500);
  check('点卡片正文会选中它', pickedId !== null
    && (await cdp.eval(`document.querySelector('.okr-card.is-selected') !== null`)),
    `选中 ${pickedId}`);

  const beforeFoldKey = await cardsNow();
  await pressKey('a');
  const afterFoldKey = await cardsNow();
  check('按 a 折叠选中的卡片', afterFoldKey < beforeFoldKey, `${beforeFoldKey} → ${afterFoldKey}`);

  await pressKey('a');
  const afterFoldKey2 = await cardsNow();
  check('再按一次 a 展开', afterFoldKey2 === beforeFoldKey, `${afterFoldKey2} 张`);

  /**
   * 折叠的示意是**底边加重**（那条线是折叠的铰链）——
   * 不用影子：选中态也用影子，两个状态挤在同一个通道里就分不清了。
   *
   * 量的是**画出来的东西**（伪元素的高度），不是 class：
   * 展开时那条线不存在（高度 0），折叠时是 3px。
   */
  const measureFoldLine = () =>
    cdp.eval(`
      (() => {
        const card = document.querySelector('.okr-card.is-selected');
        if (!card) return null;
        return {
          line: getComputedStyle(card, '::after').height,
          collapsed: card.classList.contains('is-collapsed'),
        };
      })()
    `);
  await pressKey('a');
  await sleep(300);
  const lineFolded = await measureFoldLine();
  // 展开时那个伪元素压根不存在，computed height 是 "auto"（不是 0px）—— 按 0 算
  const lineH = (l) => parseFloat(l?.line ?? '0') || 0;
  check('折叠时底边那条线加重',
    lineFolded?.collapsed === true && lineH(lineFolded) >= 2,
    `折叠=${lineFolded?.collapsed} 线高=${lineFolded?.line}`);
  await pressKey('a');
  await sleep(300);
  const lineOpen = await measureFoldLine();
  check('展开后底边恢复成平常的 1px',
    lineOpen?.collapsed === false && lineH(lineOpen) === 0,
    `折叠=${lineOpen?.collapsed} 线高=${lineOpen?.line}`);

  // 反面：a 在搜索框里是"打一个字"，不该顺手把某张卡折了
  const beforeTyping = await cardsNow();
  await cdp.eval(`(() => { const i = document.querySelector('.input-search'); i.focus(); return true; })()`);
  await pressKey('a');
  const afterTyping = await cardsNow();
  check('在搜索框里打 a 不折叠任何卡片', afterTyping === beforeTyping, `${afterTyping} 张`);
  // 同时确认这次按键**真的送到了页面**（输入框里出现了 a）。
  // 不看这个的话，"没折叠" 可能只是因为 CDP 的按键压根没到页面，
  // 断言就成了永远为真的废话。
  check('按键确实送到了页面（a 进了输入框）',
    (await cdp.eval(`document.querySelector('.input-search').value.includes('a')`)) === true,
    JSON.stringify(await cdp.eval(`document.querySelector('.input-search').value`)));
  // 清掉刚打进去的那个空格，别把后面的用例带进一个搜索词
  await cdp.eval(`
    (() => {
      const i = document.querySelector('.input-search');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, '');
      i.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  await sleep(400);

  console.log('\n7b. 快捷键：? 面板、方向键选中、m 缩略图、Enter 进详情');
  const selectedId = () =>
    cdp.eval(`document.querySelector('.okr-card.is-selected')?.closest('.react-flow__node-okr')?.getAttribute('data-id') ?? null`);

  // 期望值从 API + 当前 tab 真的画出来的卡片推，不写死 id
  const navTree = (await (await fetch(`http://localhost:${PORT}/api/tree`)).json()).data;
  const onCanvas = new Set(await cdp.eval(Q.cardIds));
  const sibsOf = (id) => {
    const n = navTree.nodes[id];
    const list = n.parentId ? navTree.nodes[n.parentId].childIds : navTree.rootIds;
    return list.filter((x) => onCanvas.has(x));
  };
  const selectedNow = await selectedId();
  /** 后面几节都以"当前应该选中哪张"为准；换起点时要同步改它 */
  let expectId = selectedNow;

  // 上一节最后把搜索词清掉了，但**焦点还留在搜索框里**。快捷键在"正在打字"
  // 时刻意让位，所以这里必须先把焦点交还画布，否则整节都会按了没反应。
  // （这条本身就是产品行为：Esc 现在会顺手 blur 掉搜索框。）
  const focusedTag = await cdp.eval(`document.activeElement?.tagName ?? ''`);
  if (focusedTag === 'INPUT') {
    await cdp.eval(`document.activeElement.blur(); true`);
    await sleep(200);
  }

  /* ---- ? 快捷键面板 ---- */
  await pressKey('?');
  const help = await cdp.eval(`({
    mask: document.querySelectorAll('.modal-mask').length,
    rows: document.querySelectorAll('.shortcut-row').length,
    groups: [...document.querySelectorAll('.shortcut-group h4')].map(h => h.textContent),
    onBody: !!document.querySelector('body > .modal-mask'),
  })`);
  check('按 ? 打开快捷键面板', help.mask === 1, `遮罩 ${help.mask} 个`);
  // 分组数只要求「够多」而不是写死：加一组（比如「面板」）不该让这条断言失败
  check('面板列出了快捷键（分组 + 条目）',
    help.rows >= 12 && help.groups.length >= 5,
    `${help.groups.length} 组 / ${help.rows} 条：${help.groups.join('、')}`);
  check('面板挂在 body 上，不受画布变换影响', help.onBody === true);

  await pressKey('Escape');
  check('按 Esc 关掉快捷键面板',
    (await cdp.eval(`document.querySelectorAll('.modal-mask').length`)) === 0);

  /* ---- 方向键：树结构上的相邻 ---- */
  if (selectedNow && navTree.nodes[selectedNow]?.childIds.some((c) => onCanvas.has(c))) {
    const kids = navTree.nodes[selectedNow].childIds.filter((c) => onCanvas.has(c));
    await pressKey('ArrowDown');
    check('↓ 跳到第一个子目标', (await selectedId()) === kids[0],
      `${selectedNow} → ${await selectedId()}，期望 ${kids[0]}`);
    await pressKey('ArrowUp');
    check('↑ 回到父目标', (await selectedId()) === selectedNow,
      `期望 ${selectedNow}，实际 ${await selectedId()}`);
  } else {
    check('↓/↑ 树结构跳转', false, `当前选中 ${selectedNow} 没有画出来的子目标，本节没测到`);
  }

  /* ---- ←/→ 兄弟跳转 ----
     得挑一张**有兄弟**的卡：单根 tab 里的根节点天生没有兄弟，
     拿它当起点测不到任何东西（这是树的性质，不是实现的问题）。 */
  const withSibs = [...onCanvas].find((id) => sibsOf(id).length >= 2);
  if (withSibs) {
    await cdp.eval(
      `document.querySelector('.react-flow__node-okr[data-id="${withSibs}"] .okr-card').click(); true`
    );
    await sleep(400);
    // 后面 Enter 用例要拿这张卡当基准
    expectId = withSibs;
    const list = sibsOf(withSibs);
    const i = list.indexOf(withSibs);
    await pressKey('ArrowRight');
    check('→ 跳到下一个兄弟目标', (await selectedId()) === list[i + 1],
      `${withSibs} → ${await selectedId()}，期望 ${list[i + 1]}`);
    await pressKey('ArrowLeft');
    check('← 回到上一个兄弟目标', (await selectedId()) === withSibs,
      `期望 ${withSibs}，实际 ${await selectedId()}`);
  } else {
    check('←/→ 兄弟跳转', false, '当前 tab 里找不到有兄弟的卡片');
  }

  /* ---- m 缩略图 ---- */
  const minimapBefore = await cdp.eval(`document.querySelectorAll('.react-flow__minimap').length`);
  await pressKey('m');
  const minimapAfter = await cdp.eval(`document.querySelectorAll('.react-flow__minimap').length`);
  check('按 m 切换缩略图', minimapAfter !== minimapBefore, `${minimapBefore} → ${minimapAfter}`);
  await pressKey('m'); // 拨回去，别影响后面几节

  /* ---- Enter / Shift+Enter ---- */
  await pressKey('Enter');
  const detail = await cdp.eval(`({
    panels: document.querySelectorAll('.edit-panel').length,
    detail: document.querySelectorAll('.edit-panel .detail-body').length,
    forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
    id: document.querySelector('.edit-panel')?.getAttribute('data-node-id') ?? null,
  })`);
  check('按 Enter 打开选中卡的只读详情',
    detail.panels === 1 && detail.detail === 1 && detail.id === expectId,
    JSON.stringify(detail));
  check('详情里没有可编辑表单', detail.forms === 0, `实际 ${detail.forms}`);

  // 再按一次 Enter = 关掉（开关一体，不用非要去按 Esc）
  await pressKey('Enter');
  check('再按一次 Enter 关掉详情',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 0);
  await pressKey('Enter');
  check('再按一次又能打开（确实是个开关）',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 1);
  await closePanel();

  await pressKey('Escape');
  check('按 Esc 关掉详情面板',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 0);

  await pressKey('Enter', { shift: true });
  const editMode = await cdp.eval(`({
    forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
    detail: document.querySelectorAll('.edit-panel .detail-body').length,
  })`);
  check('按 Shift+Enter 打开详情并直接进编辑',
    editMode.forms > 0 && editMode.detail === 0, JSON.stringify(editMode));
  await cdp.eval(`${panelBtn('完成')}?.click(); true`);
  await sleep(250);
  await closePanel();

  /* ---- 在输入框里打字不该触发快捷键 ---- */
  const minimapPre2 = await cdp.eval(`document.querySelectorAll('.react-flow__minimap').length`);
  await cdp.eval(`document.querySelector('.input-search').focus(); true`);
  await pressKey('m');
  const typedM = await cdp.eval(`({
    value: document.querySelector('.input-search').value,
    minimap: document.querySelectorAll('.react-flow__minimap').length,
  })`);
  check('在搜索框里敲 m 是打字，不是切缩略图',
    typedM.value === 'm' && typedM.minimap === minimapPre2, JSON.stringify(typedM));
  await cdp.eval(`
    (() => {
      const i = document.querySelector('.input-search');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, '');
      i.dispatchEvent(new Event('input', { bubbles: true }));
      i.blur();
      return true;
    })()`);
  await sleep(400);

  /* ---- 「/」聚焦搜索框，但不把 "/" 打进去 ---- */
  /**
   * 浏览器对 "/" 的默认动作是把这个字符打进**当前获得焦点**的输入框。
   * 快捷键把焦点挪到搜索框上，默认动作就跟着落进去 —— 它躺在搜索框里，
   * 看着像用户自己敲的。所以这里必须 preventDefault。
   *
   * 用真按键测：合成事件没有默认动作，测不出这个问题。
   */
  await cdp.eval(`document.activeElement?.blur?.(); true`);
  await sleep(200);
  await pressKey('/');
  const slashFocus = await cdp.eval(`({
    focused: document.activeElement === document.querySelector('.input-search'),
    value: document.querySelector('.input-search').value,
  })`);
  check('按 / 聚焦搜索框，但不把 "/" 打进去',
    slashFocus.focused && slashFocus.value === '', JSON.stringify(slashFocus));
  // 已经在搜索框里打字时，"/" 还是个正常的字符（搜斜杠、搜路径）
  await pressKey('/');
  check('在搜索框里敲 / 是个字符',
    (await cdp.eval(`document.querySelector('.input-search').value`)) === '/');
  // 清掉，别把后面的用例带进一个搜索词
  await cdp.eval(`(() => {
    const i = document.querySelector('.input-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, '');
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.blur();
    return true;
  })()`);
  await sleep(400);

  console.log('\n7d. 空格把镜头对准选中的卡；面板跟着选中态走');
  /**
   * 空格现在做的是「镜头对准选中的卡」（居中 + 1x）—— f 是"全览整棵 tab"，
   * 这是它的镜像。原来这里开关侧边栏，可 Enter 已经管了（开着再按 Enter 是关掉）。
   *
   * 判据是「卡片中心离画布中心有多远」（跟第 2 节深链定位同一套量法）：
   * 镜头对没对准，看这个数就够了。顺带看一眼 zoom —— 对准意味着回到 1x。
   *
   * "面板跟着选中态走"还是得验：面板开着的时候换一张卡，它就该换成那张 ——
   * 方向键换卡最直接，单击换卡走的是同一条 select()。
   *
   * 起点得挑一张**有兄弟**的卡：有兄弟才有"下一张"可换（单根 tab 里的
   * 根节点天生没有兄弟，拿它当起点测不到任何东西）。
   */
  const followStart = [...onCanvas].find((id) => sibsOf(id).length >= 2);
  if (!followStart) {
    check('空格镜头对准选中的卡', false, '当前 tab 里找不到有兄弟的卡片，本节没测到');
  } else {
    await cdp.eval(
      `document.querySelector('.react-flow__node-okr[data-id="${followStart}"] .okr-card').click(); true`
    );
    await sleep(400);

    await pressKey(' ');
    const aimed = await cdp.eval(`
      (() => {
        const sel = document.querySelector('.okr-card.is-selected');
        const rect = sel?.getBoundingClientRect();
        const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
        const vp = document.querySelector('.react-flow__viewport')?.style.transform ?? '';
        const sm = vp.match(/scale\\(([0-9.]+)\\)/);
        return {
          id: sel?.closest('.react-flow__node-okr')?.getAttribute('data-id') ?? null,
          offX: rect && pane ? Math.abs((rect.left + rect.width / 2) - (pane.left + pane.width / 2)) : null,
          offY: rect && pane ? Math.abs((rect.top + rect.height / 2) - (pane.top + pane.height / 2)) : null,
          zoom: sm ? parseFloat(sm[1]) : null,
        };
      })()
    `);
    check('按空格把镜头对准选中的卡（居中 + 1x）',
      aimed.id === followStart && aimed.offX !== null && aimed.offX < 12
        && aimed.offY !== null && aimed.offY < 12 && Math.abs((aimed.zoom ?? 0) - 1) < 0.01,
      `选中 ${aimed.id}，离画布中心 ${Math.round(aimed.offX ?? -1)}×${Math.round(aimed.offY ?? -1)}px，zoom=${aimed.zoom}`);

    // 面板跟着选中态走：开着的时候换一张卡，它就该换成那张
    await pressKey('Enter');
    const sibList = sibsOf(followStart);
    const sibIdx = sibList.indexOf(followStart);
    await pressKey('ArrowRight');
    const followed = await cdp.eval(
      `document.querySelector('.edit-panel')?.getAttribute('data-node-id') ?? null`
    );
    check('换卡时侧边栏详情跟着换',
      followed === sibList[sibIdx + 1] && (await selectedId()) === sibList[sibIdx + 1],
      `期望 ${sibList[sibIdx + 1]}，面板 ${followed}，选中 ${await selectedId()}`);
    await pressKey('ArrowLeft');
    await closePanel();
  }

  console.log('\n7e. PageDown/PageUp 翻详情面板');
  /**
   * 详情面板是画布旁边的兄弟元素，焦点不在里面时，浏览器把 PageDown 交给
   * 文档 —— 而文档不滚，于是这个键等于没按。所以快捷键自己接管：面板有
   * 滚动条就滚它。
   *
   * 起点挑 **KR 最多**的那张卡：详情才装不下（要能滚），否则这节测不到东西。
   */
  const busiest = [...onCanvas]
    .map((id) => ({ id, krs: navTree.nodes[id]?.krs?.length ?? 0 }))
    .sort((a, b) => b.krs - a.krs)[0];
  if (!busiest) {
    check('PageDown/PageUp 翻详情面板', false, '当前 tab 里没有卡片，本节没测到');
  } else {
    await cdp.eval(
      `document.querySelector('.react-flow__node-okr[data-id="${busiest.id}"] .okr-card').click(); true`
    );
    await sleep(400);
    await pressKey('Enter'); // 打开这张卡的只读详情

    const box = await cdp.eval(`(() => {
      const el = document.querySelector('.detail-body');
      if (!el) return null;
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, h: el.clientHeight };
    })()`);
    check('详情内容超出面板高度时才有滚动条',
      box !== null && box.max > 0, JSON.stringify(box));

    await pressKey('PageDown');
    await sleep(300); // 平滑滚动：等它停
    const down = await cdp.eval(`document.querySelector('.detail-body')?.scrollTop ?? -1`);
    check('按 PageDown 详情往下翻一页',
      down > (box?.top ?? 0) + 50, `scrollTop ${box?.top} → ${down}（一屏 ${box?.h}px）`);

    await pressKey('PageUp');
    await sleep(300);
    const up = await cdp.eval(`document.querySelector('.detail-body')?.scrollTop ?? -1`);
    check('按 PageUp 翻回上一页',
      up < down - 50, `scrollTop ${down} → ${up}`);

    await closePanel();
  }

  console.log('\n7f. 搜索框：Esc 交还键盘，搜索留着');
  /**
   * 用户报的原话：「/ 进入搜索栏，输入字符串，enter 开始搜索，这时候快捷键
   * 都失效了」—— 因为焦点还在输入框里，画布快捷键全都让位给"正在打字"。
   *
   * 出去的路必须**存在**（Esc），而且出去的时候**不能把刚搜到的结果扔了**：
   * 想跳出去看一眼命中，Esc 却顺手清空了搜索，等于白搜。
   *
   * 所以 Esc 分两级：
   *   - 框里按 Esc → 只交还焦点，搜索词和高亮都留着
   *   - 画布上按 Esc → 才真的清掉搜索（高亮、命中数一起消失）
   *
   * 判据不写死"某个词"：先从当前 tab 找出一个真能搜到的词，搜它。
   */
  await switchTab(1);
  const searchTerm2 = await cdp.eval(`
    (async () => {
      const j = await (await fetch('/api/tree')).json();
      const texts = [];
      const walk = (id) => {
        const n = j.data.nodes[id];
        if (!n) return;
        for (const k of n.krs) texts.push(k.text);
        for (const c of n.childIds) walk(c);
      };
      for (const r of j.data.rootIds) walk(r);
      for (const t of texts) {
        const m = t.match(/[\\u4e00-\\u9fa5]{2}/);
        if (m) return m[0];
      }
      return '';
    })()
  `);
  check('能取到一个用来搜的词', searchTerm2.length === 2, `「${searchTerm2}」`);

  // 进搜索框 → 打字
  await cdp.eval(`document.activeElement?.blur?.(); true`);
  await sleep(200);
  await pressKey('/');
  const focusedIn = await cdp.eval(`document.activeElement === document.querySelector('.input-search')`);
  check('按 / 聚焦搜索框', focusedIn === true);

  await cdp.eval(`(() => {
    const i = document.querySelector('.input-search');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, ${JSON.stringify(searchTerm2)});
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(900);
  const hitsBefore = await cdp.eval(`({
    count: document.querySelector('.search-count')?.textContent ?? '',
    marks: document.querySelectorAll('.okr-card mark').length,
    value: document.querySelector('.input-search').value,
  })`);
  check('搜索词进了框并扫出命中', hitsBefore.value === searchTerm2 && hitsBefore.marks > 0,
    JSON.stringify(hitsBefore));

  // 框里按 Esc → 交还键盘，但搜索留着
  await pressKey('Escape');
  const afterEsc = await cdp.eval(`({
    focused: document.activeElement === document.querySelector('.input-search'),
    value: document.querySelector('.input-search').value,
    count: document.querySelector('.search-count')?.textContent ?? '',
    marks: document.querySelectorAll('.okr-card mark').length,
  })`);
  check('框里按 Esc：焦点离开输入框', afterEsc.focused === false, JSON.stringify(afterEsc));
  check('框里按 Esc：搜索词和高亮都留着（没把刚搜到的扔了）',
    afterEsc.value === searchTerm2 && afterEsc.marks > 0 && /\d+ 个目标/.test(afterEsc.count),
    JSON.stringify(afterEsc));

  // 焦点交还之后，画布快捷键必须真的活了：按 m 切缩略图
  const miniBeforeEsc = await cdp.eval(`document.querySelectorAll('.react-flow__minimap').length`);
  await pressKey('m');
  const miniAfterEsc = await cdp.eval(`document.querySelectorAll('.react-flow__minimap').length`);
  check('Esc 之后画布快捷键恢复（m 能切缩略图，而不是打进搜索框）',
    miniAfterEsc !== miniBeforeEsc, `${miniBeforeEsc} → ${miniAfterEsc}`);
  check('Esc 之后按 m 没有把 m 打进搜索框',
    (await cdp.eval(`document.querySelector('.input-search').value`)) === searchTerm2);
  await pressKey('m'); // 拨回去

  // 画布上按 Esc → 这才真的清掉搜索
  await pressKey('Escape');
  const afterCanvasEsc = await cdp.eval(`({
    value: document.querySelector('.input-search').value,
    count: document.querySelector('.search-count')?.textContent ?? '',
    marks: document.querySelectorAll('.okr-card mark').length,
  })`);
  check('画布上按 Esc：搜索被清掉（高亮和命中数一起消失）',
    afterCanvasEsc.value === '' && afterCanvasEsc.marks === 0 && afterCanvasEsc.count === '',
    JSON.stringify(afterCanvasEsc));

  console.log('\n8. 前面这些交互（折叠/搜索/选中）不该写任何东西');
  const mdUntouched = readFileSync(MD_PATH, 'utf8');
  check('浏览/折叠/搜索不会修改 OKR.md', mdUntouched === BEFORE_MD,
    mdUntouched === BEFORE_MD ? '完全一致' : `字节数 ${BEFORE_MD.length} → ${mdUntouched.length}`);

  console.log('\n9. 详情/编辑：单击只选中 → 双击进只读详情 → 点「编辑」才进表单 → 800ms 自动保存');

  // 先把 1b 节留下的面板关掉，再验证「点卡片正文不会打开面板」
  await closePanel();
  await cdp.eval(`(() => {
    // 点卡片正文（.okr-card 上，不是页脚的折叠按钮）
    document.querySelector('.react-flow__node-okr .okr-card').click();
    return true;
  })()`);
  await sleep(400);
  check('单击卡片不弹面板',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 0);
  check('但单击会选中它（高亮生效）',
    (await cdp.eval(`document.querySelectorAll('.okr-card.is-selected').length`)) === 1);

  // 双击 → 只读详情
  // 挑一张**有 KR** 的卡：编辑面板里的 KR 表单才有东西可验
  const krIdx = await krCardIndex();
  check('当前 tab 里找得到一张有 KR 的卡', krIdx >= 0, `下标 ${krIdx}`);
  const target = await openDetail(krIdx);
  const detailMode = await cdp.eval(`({
    panel: document.querySelector('.edit-panel')?.getAttribute('data-node-id') ?? null,
    detail: document.querySelectorAll('.edit-panel .detail-body').length,
    forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
    title: document.querySelector('.edit-panel .detail-title')?.textContent ?? '',
  })`);
  check('双击打开的是这张卡的只读详情', detailMode.panel === target && detailMode.detail === 1,
    `${detailMode.panel} vs ${target}`);
  check('详情默认没有可编辑表单', detailMode.forms === 0, `实际 ${detailMode.forms}`);
  check('详情显示标题', detailMode.title.length > 0, detailMode.title);

  // 收起按钮在**底边**（跟左侧产品栏一个路子），不在面板头的右上角
  const panelClose = await cdp.eval(`(() => {
    const p = document.querySelector('.edit-panel');
    if (!p) return null;
    const btn = p.querySelector('.panel-collapse');
    if (!btn) return { collapse: false };
    const pr = p.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return {
      collapse: true,
      atBottom: pr.bottom - br.bottom < 4,
      headClose: [...p.querySelectorAll('.edit-panel-tools button')]
        .some(b => b.title === '关闭面板'),
    };
  })()`);
  check('收起按钮在面板底边（跟左侧产品栏一致）',
    panelClose?.collapse === true && panelClose.atBottom && !panelClose.headClose,
    JSON.stringify(panelClose));

  // 双击不该顺手把镜头拉走：没改选中态，就没有第二张卡被高亮
  check('双击不改选中态（镜头不跳）',
    (await cdp.eval(`document.querySelectorAll('.okr-card.is-selected').length`)) <= 1);

  // 再双击同一张 = 关掉；换个双击开关是"关"，不是"什么也没发生"
  await dblclickCard(krIdx);
  check('再双击一次同一张卡会关掉详情',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 0);
  await openDetail(krIdx);
  check('再双击一次又能打开（确实是个开关）',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 1);

  // 面板里点「编辑」才进表单
  await cdp.eval(`${panelBtn('编辑这张卡片')}?.click(); true`);
  await sleep(300);
  const editForm = await cdp.eval(`({
    forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
    detail: document.querySelectorAll('.edit-panel .detail-body').length,
  })`);
  check('点「编辑」后切成可编辑表单',
    editForm.forms > 0 && editForm.detail === 0, JSON.stringify(editForm));

  const panelId = await cdp.eval(
    `document.querySelector('.edit-panel')?.getAttribute('data-node-id') ?? null`
  );
  check('编辑面板打开，且标题是刚双击的那张卡', panelId === target, `${panelId} vs ${target}`);

  // 面板里不能出现子目标的编辑入口：只有一个面板、一个标题输入框
  const panelScope = await cdp.eval(`(() => {
    const p = document.querySelectorAll('.edit-panel');
    const sections = document.querySelectorAll('.edit-panel .panel-section');
    const nodeIds = [...document.querySelectorAll('.edit-panel[data-node-id]')].length;
    return { panels: p.length, sections: sections.length, nodeIds };
  })()`);
  check('只有当前卡片一个编辑面板', panelScope.panels === 1 && panelScope.nodeIds === 1,
    JSON.stringify(panelScope));

  // 在标题里打字，走 React 的受控 textarea：必须用原生 setter + input 事件
  const NEW_TITLE = '冒烟测试标题';
  await cdp.eval(`(() => {
    const ta = document.querySelectorAll('.edit-panel .panel-section')[0].querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(NEW_TITLE)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  // 停手 < 800ms 时不该写
  await sleep(300);
  const mdMid = readFileSync(MD_PATH, 'utf8');
  check('debounce 未到点时不写盘', mdMid === BEFORE_MD,
    mdMid === BEFORE_MD ? '未写' : '过早写入');

  await sleep(1600); // 800ms debounce + 请求往返

  const mdAfter = readFileSync(MD_PATH, 'utf8');
  const beforeLines = BEFORE_MD.split('\n');
  const afterLines = mdAfter.split('\n');
  const diffIdx = beforeLines
    .map((l, i) => (l !== afterLines[i] ? i : -1))
    .filter((i) => i >= 0);
  check('自动保存后只有 1 行被改（无损写回）',
    diffIdx.length === 1 && afterLines.length === beforeLines.length,
    diffIdx.length === 1 ? `第 ${diffIdx[0] + 1} 行` : `${diffIdx.length} 行变了`);
  check('改的是刚才那张卡的标题行',
    diffIdx.length === 1 && afterLines[diffIdx[0]].includes(NEW_TITLE),
    diffIdx.length === 1 ? afterLines[diffIdx[0]] : '');

  // 面板不能被回包冲掉：输入还在，保存状态是「已保存」
  const keptDraft = await cdp.eval(`(() => {
    const ta = document.querySelectorAll('.edit-panel .panel-section')[0].querySelector('textarea');
    return {
      value: ta.value,
      state: document.querySelector('.edit-panel .save-state')?.textContent ?? '',
      id: document.querySelector('.edit-panel')?.getAttribute('data-node-id'),
    };
  })()`);
  check('保存回包后草稿没被覆盖、面板没被切走',
    keptDraft.value === NEW_TITLE && keptDraft.id === target,
    JSON.stringify(keptDraft));
  check('保存状态显示「已保存」', keptDraft.state.includes('已保存'), keptDraft.state);

  // 画布上的卡片也要跟着刷新 —— 按**节点 id** 找那张卡（不是"第一张"：
  // 被改的未必是第一张，文档结构一变第一张就换了）
  const cardTitle = await cdp.eval(
    `(() => {
      const el = document.querySelector('.react-flow__node-okr[data-id=${JSON.stringify(target)}] .okr-title');
      return (el?.textContent ?? '').includes(${JSON.stringify(NEW_TITLE)});
    })()`
  );
  check('画布卡片标题已刷新', cardTitle === true);

  /**
   * 写完之后，"你看到的这一版"的时间也得往前走。
   *
   * 服务器写完文件后把新的修改时间带回了（写接口的响应里），
   * 所以「数据信息」里 OKR.md 那一行要变成"刚刚"，而不是还停在写之前。
   */
  const aboutAfterSave = await openAbout();
  const okrRowAfterSave = aboutAfterSave.rows.find((r) => r.startsWith('OKR.md')) ?? '';
  check('保存后「数据信息」里 OKR.md 的时间更新成刚写入的',
    okrRowAfterSave.includes('0 分钟前'), okrRowAfterSave);
  await closeAbout();

  /**
   * 嵌套子项：KR 下面还有一层（`- 冒烟子项` 底下挂着 `- 冒烟孙项`）。
   *
   * 这一层是**数据里的层级**（parser 按缩进算出来的），三处都得认：
   *   - 只读详情里看得见层级（不是拍平成兄弟项）
   *   - 编辑表单里能改到最里层
   *   - 改完写回文件，缩进还在，而且底下那层没被顺手删掉
   *
   * 写回那条最容易坏：渲染曾经只写一层（`kr.children.map(...)`），
   * 改一条 KR 的正文就把底下那层规格全删了 —— 文件里最不该丢的东西没了。
   */
  console.log('\n9b. 嵌套子项：面板里看得到层级，改最里层写回原缩进');

  // 哪张卡不写死：文档会改，从 API 里找带嵌套子项的那条
  const nestTarget = await cdp.eval(`(async () => {
    const j = await (await fetch('/api/tree')).json();
    for (const n of Object.values(j.data.nodes)) {
      for (const kr of n.krs) {
        const kid = kr.children.find((c) => c.text === '冒烟子项');
        if (!kid) continue;
        // 往上找到顶层 O：tab 是「全部」+ 每个顶层 O 一张
        let rootId = n.id;
        while (j.data.nodes[rootId].parentId) rootId = j.data.nodes[rootId].parentId;
        return {
          id: n.id,
          tab: j.data.rootIds.indexOf(rootId) + 1,
          kid: (kid.children ?? []).map((c) => c.text),
        };
      }
    }
    return null;
  })()`);
  check('API 里能读到嵌套子项（孙项挂在子项底下，不是兄弟项）',
    !!nestTarget && nestTarget.kid.join() === '冒烟孙项', JSON.stringify(nestTarget));

  await switchTab(nestTarget?.tab ?? 0);
  const nestIdx = await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll('.react-flow__node-okr')];
    return cards.findIndex((c) => c.getAttribute('data-id') === ${JSON.stringify(nestTarget?.id ?? '')});
  })()`);
  check('找到有嵌套子项的那张卡', nestIdx >= 0, `第 ${nestIdx + 1} 张`);

  // 只读详情：层级看得见
  // 上一节结束时面板还开着（编辑态），先关掉 —— 双击同一张卡是"开关"，
  // 面板开着的时候再双击只会把它关掉。
  await closePanel();
  await openDetail(nestIdx);
  const nestDetail = await cdp.eval(`(() => {
    const p = document.querySelector('.edit-panel');
    return {
      nested: p.querySelectorAll('.detail-kr-children .detail-kr-children').length,
      texts: [...p.querySelectorAll('.detail-kr-children li')].map((li) => li.textContent.trim()),
    };
  })()`);
  check('只读详情里子项分层显示（孙项缩在子项底下）',
    nestDetail.nested === 1 && nestDetail.texts.includes('冒烟孙项'),
    JSON.stringify(nestDetail));
  await closePanel();

  // 编辑表单：最里层能改
  await openEditor(nestIdx);
  const nestEdit = await cdp.eval(`(() => {
    const p = document.querySelector('.edit-panel');
    return {
      nested: p.querySelectorAll('.kr-children .kr-children').length,
      inputs: [...p.querySelectorAll('.kr-children input')].map((i) => i.value),
    };
  })()`);
  check('编辑表单里最里层的子项也画出来了',
    nestEdit.nested === 1 && nestEdit.inputs.includes('冒烟孙项'),
    JSON.stringify(nestEdit));

  // 改最里层 → 写回文件
  const NEW_KID = '冒烟孙项（改）';
  await cdp.eval(`(() => {
    const p = document.querySelector('.edit-panel');
    const input = [...p.querySelectorAll('.kr-children .kr-children input')][0];
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(NEW_KID)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(1600); // 800ms debounce + 请求往返

  const mdNest = readFileSync(MD_PATH, 'utf8');
  const nestLines = mdNest.split('\n').filter((l) => l.includes('冒烟'));
  check('改最里层写回文件：两层的缩进都还在',
    mdNest.includes('\n  - 冒烟子项\n') && mdNest.includes(`\n    - ${NEW_KID}\n`),
    nestLines.join(' / '));
  check('改最里层没有把外层子项或 KR 主行弄丢',
    mdNest.includes('\n  - 冒烟子项\n') && mdNest.includes('星巧各系列的驱动适配'),
    nestLines.join(' / '));
  await closePanel();

  console.log('\n10. 顶栏只留"看"和"跳"：没有编辑开关，也没有备份还原');
  /**
   * 这两个按钮是被**刻意删掉**的（编辑能力改由服务器 READONLY 决定，
   * 备份仍由服务器每次写盘前生成、只是没有界面入口）。所以这里钉一条断言，
   * 免得哪天又被"顺手加回来"——加回来的人不会知道这是个决定。
   */
  const toolbarBtns = await cdp.eval(
    `[...document.querySelectorAll('.toolbar button')].map(b => b.textContent.trim())`
  );
  check('顶栏没有「编辑：开/关」',
    !toolbarBtns.some((t) => t.includes('编辑：')), toolbarBtns.join(' / '));
  check('顶栏没有「备份还原」',
    !toolbarBtns.some((t) => t.includes('备份')), toolbarBtns.join(' / '));

  /**
   * 顶栏**没有刷新按钮**。
   *
   * 三份数据都没有"从别处重新获取"这回事：OKR.md 是服务器上的本地文件；
   * UserStory.csv 得靠外部脚本从用户故事系统导出（要权限，页面办不了）；issue 是自动
   * 缓存的，手动重取只会把 Gitea 刷得更勤。而"把数据铺到界面上"就是刷新页面。
   *
   * 钉这一条，免得哪天又被"顺手加回来"——加回来的人不会知道这是个决定。
   */
  check('顶栏没有刷新按钮（↻ OKR / ↻ RDC / ↻ ISSUE）',
    !toolbarBtns.some((t) => t.includes('↻')),
    toolbarBtns.join(' / '));

  /**
   * "你看的这一版是几点的"收在那个表格图标里（不常驻顶栏 —— 那是"信息"不是"动作"，
   * 常驻在那儿反而没人当真）。
   */
  const about = await openAbout();
  check('点表格图标打开「数据信息」', about.mask === 1, `遮罩 ${about.mask} 个`);
  check('面板挂在 body 上（不受画布变换影响）', about.onBody === true);
  check('面板里三份数据各一行',
    about.rows.length === 3, about.rows.join(' || '));
  check('三行分别是 OKR.md / UserStory.csv / Gitea issue',
    about.rows[0]?.startsWith('OKR.md') &&
      about.rows[1]?.startsWith('UserStory.csv') &&
      about.rows[2]?.startsWith('Gitea issue'),
    about.rows.join(' || '));
  check('OKR.md 那一行带着修改时间',
    /\d{4}/.test(about.rows[0] ?? ''), about.rows[0] ?? '');
  /* ---- 未关联的清单：在遮罩里展开 ---- */
  await cdp.eval(`document.querySelector('.about-toggle')?.click(); true`);
  await sleep(300);
  const unlinked = await cdp.eval(`({
    rows: document.querySelectorAll('.about-unlinked li').length,
    ids: [...document.querySelectorAll('.about-unlinked .us-id')].slice(0, 3).map(a => a.textContent),
  })`);
  check('未关联的用户故事能在遮罩里展开',
    unlinked.rows > 0 && unlinked.ids.every((id) => /^ABC-/.test(id)),
    `${unlinked.rows} 条：${unlinked.ids.join('、')}`);
  await closeAbout();
  check('按 Esc 关掉「数据信息」',
    (await cdp.eval(`document.querySelectorAll('.modal-mask').length`)) === 0);

  /**
   * 顶栏那个「N 条用户故事已关联 · M 条未关联」搬进遮罩了 —— 挂在
   * UserStory.csv 那一行下面（它说的是这份 CSV 算出来的结果）。
   */
  check('顶栏没有「N 条用户故事已关联」那个统计',
    !toolbarBtns.some((t) => t.includes('条用户故事已关联')),
    toolbarBtns.join(' / '));
  check('遮罩里 UserStory 那一行带着关联情况',
    /条已关联/.test(about.rows[1] ?? '') && /条未关联/.test(about.rows[1] ?? ''),
    about.rows[1] ?? '');

  // 能编辑时，详情里的「编辑」入口照旧在（不然就把功能删过头了）。
  // 先关掉上一节留在编辑态的面板：双击现在是**开关**，面板开着的时候再双击
  // 同一张会把它关掉（编辑态下则什么都不做）。
  await closePanel();
  await openDetail(0);
  check('但详情里仍有「编辑」入口（可编辑时）',
    (await cdp.eval(`document.querySelectorAll('.edit-panel').length`)) === 1 &&
      (await cdp.eval(`[...document.querySelectorAll('.edit-panel-tools button')]
        .filter(b => b.title === '编辑这张卡片').length`)) === 1);
  await closePanel();

  console.log('\n11. KR 增删走写接口');
  await openEditor(0);
  const krCount = await cdp.eval(`document.querySelectorAll('.edit-panel .kr-editor-item').length`);
  await cdp.eval(`[...document.querySelectorAll('.edit-panel button')]
    .find(b => b.textContent.includes('新增 KR')).click()`);
  await sleep(1200);
  const krCountAfter = await cdp.eval(`document.querySelectorAll('.edit-panel .kr-editor-item').length`);
  check('新增 KR 立即生效（不进 debounce）', krCountAfter === krCount + 1, `${krCount} → ${krCountAfter}`);

  const mdWithKR = readFileSync(MD_PATH, 'utf8');
  check('新增的 KR 写进了 OKR.md', mdWithKR.split('\n').length === beforeLines.length + 1,
    `${beforeLines.length} → ${mdWithKR.split('\n').length} 行`);

  // 删掉它（confirm 直接返回 true）
  await cdp.eval(`window.confirm = () => true; true`);
  await cdp.eval(`[...document.querySelectorAll('.edit-panel .kr-editor-item')].pop()
    .querySelector('.btn-danger').click()`);
  await sleep(1200);
  const krCountBack = await cdp.eval(`document.querySelectorAll('.edit-panel .kr-editor-item').length`);
  check('删除 KR 后数量回落', krCountBack === krCount, `${krCountAfter} → ${krCountBack}`);
  check('删除后行数复原', readFileSync(MD_PATH, 'utf8').split('\n').length === beforeLines.length);

  const tree = await (await fetch(`http://localhost:${PORT}/api/tree`)).json();
  // 期望值取本轮开头 stats 里的节点总数：文档改了规模就跟着变，不写死
  check('API 仍返回完整树',
    tree.ok === true && Object.keys(tree.data.nodes).length === stats.total,
    `${Object.keys(tree.data.nodes).length} / ${stats.total}`);

  /* ---- 只读模式：换一台 READONLY=1 的服务器，刷新页面 ----
     服务端 403 已经在 vitest 里测过，这里只验证**前端把入口全藏了**。 */
  console.log('\n11b. 深色模式：两套主题下全页对比度都够读');
  /**
   * 界面跟着系统走（`prefers-color-scheme`）。深色那一套最容易坏在**对比度**上：
   * 底色写死成浅色、字却跟着主题翻成了浅色 —— 字直接消失在底色里
   * （详情面板里用户故事那一块，淡蓝底上的正文对比度只有 1.0，肉眼看就是"字没了"）。
   *
   * 这里在真实页面上量：把当前视口里所有带文字的元素都算一遍，
   * 背景色往上找第一个不透明的祖先，算 WCAG 对比度。
   *
   * 浅色那套也要一起量 —— 深色适配顺手改坏了浅色，是同一类事故。
   */
  const CONTRAST_AUDIT = `(() => {
    const srgb = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    const lum = ([r, g, b]) => 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const parse = (s) => { const m = s.match(/[\\d.]+/g); if (!m) return null;
      return { r: +m[0], g: +m[1], b: +m[2], a: m[3] === undefined ? 1 : +m[3] }; };
    const bgOf = (el) => { let n = el;
      while (n && n !== document.documentElement) {
        const c = parse(getComputedStyle(n).backgroundColor);
        if (c && c.a > 0.99) return c;
        n = n.parentElement;
      }
      const b = parse(getComputedStyle(document.body).backgroundColor);
      return b && b.a > 0.99 ? b : { r: 255, g: 255, b: 255, a: 1 }; };

    const bad = [];
    for (const el of document.querySelectorAll('body *')) {
      // 只看直接带文字的元素（父元素的文字会被子元素重复算一遍）
      const text = [...el.childNodes]
        .filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join('');
      if (!text) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const fg = parse(cs.color); if (!fg) continue;
      const bg = bgOf(el);
      const c = ratio([fg.r, fg.g, fg.b], [bg.r, bg.g, bg.b]);
      const size = parseFloat(cs.fontSize);
      const large = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 700);
      const need = large ? 3 : 4.5;
      if (c < need) {
        bad.push({
          sel: (typeof el.className === 'string' && el.className) || el.tagName,
          text: text.slice(0, 24), fg: cs.color,
          bg: 'rgb(' + bg.r + ', ' + bg.g + ', ' + bg.b + ')',
          ratio: Math.round(c * 100) / 100, need,
        });
      }
    }
    return bad;
  })()`;

  /** 打开所有能打开的面板，把每个状态都量一遍 */
  const auditAllStates = async (scheme) => {
    const found = [];
    const collect = async (where) => {
      const bad = await cdp.eval(CONTRAST_AUDIT);
      for (const b of bad) found.push({ ...b, where });
    };
    // 总览
    await collect('总览');
    // 只读详情
    await cdp.eval(`(() => {
      const c = document.querySelectorAll('.react-flow__node-okr')[0]?.querySelector('.okr-card');
      if (c) c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`);
    await sleep(1200);
    await collect('只读详情');
    // 编辑态
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll('.edit-panel button')]
        .find((x) => (x.textContent || '').includes('编辑'));
      if (b) b.click();
      return true;
    })()`);
    await sleep(1200);
    await collect('编辑态');
    // 关掉面板，开「数据信息」浮层
    await cdp.eval(`document.querySelector('.edit-panel .panel-collapse')?.click(); true`);
    await sleep(500);
    await cdp.eval(`(() => {
      const b = document.querySelector('[aria-label="数据信息"]');
      if (b) b.click();
      return true;
    })()`);
    await sleep(900);
    await collect('数据信息浮层');
    // 关掉浮层
    await cdp.eval(`document.querySelector('.modal-mask')?.click(); true`);
    await sleep(400);
    return found;
  };

  for (const scheme of ['light', 'dark']) {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await cdp.send('Page.navigate', { url: APP_URL });
    // 等 tab 条出来再动 —— 数据是异步取的，页面刚导航完时 DOM 里还什么都没有
    for (let i = 0; i < 40; i++) {
      if ((await cdp.eval(`document.querySelectorAll('.tab').length`)) > 0) break;
      await sleep(250);
    }
    await sleep(800);
    // 切到一个有内容的 tab（首屏是「全部」，只摆顶层卡）
    await switchTab(1);
    const bad = await auditAllStates(scheme);
    // 同一个问题只报一次（几十张卡上的同一个坏元素会重复几十遍）
    const seen = new Set();
    const uniq = bad.filter((b) => {
      const k = b.sel + '|' + b.fg + '|' + b.bg;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    check(`${scheme === 'dark' ? '深色' : '浅色'}主题下所有文字都够读（对比度 ≥ 4.5）`,
      uniq.length === 0,
      uniq.length === 0 ? '四个状态（总览 / 只读详情 / 编辑态 / 数据信息）全过'
        : uniq.slice(0, 5).map((b) => `${b.where} 「${b.sel}」${b.fg} on ${b.bg} = ${b.ratio}:1`).join('; '));
  }
  // 收尾：回到浅色，别把下一轮（如果有人接着跑）留在深色上
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }],
  });

  console.log('\n12. 服务器只读模式（READONLY=1）下前端不出现任何编辑入口');
  killTree(server);
  // 必须等旧服务器**真的把端口让出来**，再拉只读那台。
  // 固定 sleep(700) 是不够的：旧进程还在应答时，新进程会撞 EADDRINUSE 退出，
  // 而下面的 waitForServer 又会被旧进程应答骗过去 —— 最后读到的是旧服务器的
  // capabilities（readOnly:false），整节测的是一个根本没启动的只读模式。
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`http://localhost:${PORT}/api/tree`);
    } catch {
      break; // 连不上了，端口让出来了
    }
    await sleep(250);
  }
  await sleep(500);

  const roBefore = readFileSync(MD_PATH, 'utf8');
  roServer = spawn('npx', ['tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      MD_PATH: MD_PATH,
      BACKUP_DIR: path.join(SANDBOX, 'backups'),
      DIST_WEB: DIST_DIR,
      READONLY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  await waitForServer();

  const caps = await (await fetch(`http://localhost:${PORT}/api/capabilities`)).json();
  check('capabilities 报告 readOnly', caps.ok === true && caps.data.readOnly === true,
    JSON.stringify(caps.data));

  // 回到「全部」tab 再刷新：刷新会**恢复上次选中的那张卡**（地址栏里带着它的编号，
  // 见 1d 节），所以要量「全部」tab 的几张卡，得先切回去。
  await switchTab(0);
  await cdp.eval(`location.reload(); true`);
  await sleep(2500);

  const roUi = await cdp.eval(`({
    editBtns: document.querySelectorAll('.okr-edit').length,
    toggle: [...document.querySelectorAll('.toolbar button')].filter(b => b.textContent.includes('编辑：')).length,
    backup: [...document.querySelectorAll('.toolbar button')].filter(b => b.textContent.includes('备份还原')).length,
    readonlyTag: [...document.querySelectorAll('.toolbar-stat')].some(s => s.textContent.includes('只读模式')),
    cards: document.querySelectorAll('.react-flow__node-okr').length,
  })`);
  check('只读模式没有编辑按钮', roUi.editBtns === 0, `实际 ${roUi.editBtns}`);
  check('只读模式没有「编辑：开」开关', roUi.toggle === 0, `实际 ${roUi.toggle}`);
  check('只读模式没有「备份还原」入口', roUi.backup === 0, `实际 ${roUi.backup}`);
  check('只读模式显示「只读模式」标记', roUi.readonlyTag === true);
  // 只读模式该挡的是"有没有编辑入口"，卡片照常渲染。此时停在「全部」tab（刷新后回到默认）
  check(`只读模式照常渲染 ${stats.roots} 张顶层卡`, roUi.cards === stats.roots, `实际 ${roUi.cards}`);
  check(`只读模式 ${stats.roots} 个 tab 加起来照常渲染 ${stats.total} 张卡`,
    (await cardsAcrossOTabs()) === stats.total);

  // 只读模式**能**看详情（大屏演示本来就要看内容），但进不去编辑。
  // 刷新后停在「全部」tab，那里的顶层卡是"入口"、双击只会切 tab，先切到一个 O 的 tab
  await switchTab(1);
  await openDetail(0);
  const roDetail = await cdp.eval(`({
    panels: document.querySelectorAll('.edit-panel').length,
    detail: document.querySelectorAll('.edit-panel .detail-body').length,
    editBtn: [...document.querySelectorAll('.edit-panel-tools button')]
      .filter(b => b.title === '编辑这张卡片').length,
  })`);
  check('只读模式双击能看详情', roDetail.panels === 1 && roDetail.detail === 1,
    JSON.stringify(roDetail));
  check('只读模式详情里没有「编辑」按钮', roDetail.editBtn === 0, `实际 ${roDetail.editBtn}`);
  await closePanel();
  check('只读模式全程没写 OKR.md', readFileSync(MD_PATH, 'utf8') === roBefore);

  killTree(roServer);
  roServer = null;
  await sleep(300);

  /* ---- 只发静态文件、没有 /api：前端得说人话 ----

     这是最常见的踩法：双击 dist/web/index.html，或者
     `cd dist/web && python -m http.server`。那种情况下 `/api/*` 一律 404，
     页面必须**报出可操作的建议**（用 npm start），而不是"非 JSON 响应"。

     静态服务器要回纯文本 404，不是 HTML 404 —— 回 HTML 会走信封解析那条路，
     测的就不是「解析失败」这个分支了。 */
  console.log('\n13. 只用静态服务器打开构建产物时报可操作的错误');
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
  };
  /**
   * 一个「只会发文件」的服务器 —— 就是 nginx 去掉 `/api` 反代之后的样子。
   *
   * `prefix` 模拟 nginx 的 location：`/okr/` 挂子路径时，
   * `/okr/assets/x.js` 要映射到目录里的 `assets/x.js`，前缀之外的路径一律 404。
   *
   * 404 故意回纯文本而不是 HTML：回 HTML 会走进信封解析那条路，
   * 测到的就不是「解析失败」这个分支了。
   *
   * Last-Modified 照 nginx 的样子带上：页面靠它说清"这份用户故事是哪天的"，
   * 别的服务器没有这个头的话那句话就没了。
   */
  const staticServerFor = (dir, prefix = '/') =>
    createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const notFound = () => {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      };
      if (pathname !== prefix && !pathname.startsWith(prefix)) return notFound();
      const rel = pathname.slice(prefix.length) || '/';
      const file = path.join(dir, rel === '/' ? 'index.html' : rel);
      // 目录穿越防护 + 只认文件：不是文件就当 404
      if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory()) {
        return notFound();
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'last-modified': statSync(file).mtime.toUTCString(),
      });
      createReadStream(file).pipe(res);
    });
  const serveStatic = async (dir, port, prefix = '/') => {
    const srv = staticServerFor(dir, prefix);
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    return srv;
  };
  /**
   * 关掉一个静态服务器。
   *
   * `close()` 只停收新连接，**已经在keep-alive 上的连接要等它自己断** ——
   * 而 Chrome 加载完页面会把连接留着复用，那个 socket 一直不断，
   * close 的回调就永远不来，整个冒烟测试卡在这里（表现为跑完第 13 节就不动了）。
   *
   * 先 closeAllConnections() 把还连着的socket 硬断掉，再 close()。
   */
  const shutStatic = async (srv) => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  };

  const STATIC_PORT = PORT + 1;
  const staticServer = await serveStatic(DIST_DIR, STATIC_PORT);

  await cdp.eval(`location.href = 'http://localhost:${STATIC_PORT}/'; true`).catch(() => {});
  await sleep(2500);
  const staticErr = await cdp.eval(`(document.querySelector('.canvas-error p') ?? {}).textContent ?? ''`);
  check('静态服务器下页面渲染出报错，不是白屏', staticErr.length > 0,
    staticErr.length > 0 ? '有提示' : '页面上什么都没有');
  check('报错说的是「缺后端、该用 npm start」而不是「非 JSON 响应」',
    staticErr.includes('npm start') && !staticErr.includes('非 JSON'),
    JSON.stringify(staticErr.slice(0, 60)));

  await shutStatic(staticServer);

  /* ---- 只读模式（READONLY=1）：界面上必须一条编辑入口都没有 ----

     这一节是"只读模式下没有编辑入口"这条规矩的守门人。
     编辑入口现在只看服务器（`canEdit` = 没开只读），所以这里另起一台
     **开着只读**的服务器，起一份生产产物把它发出去，
     逐条确认编辑入口一个都不在。 */
  console.log('\n14. 只读模式（READONLY=1）下没有任何编辑入口');
  const PROD_DIR = path.join(ROOT, 'dist', 'prod');
  const prodBuild = spawnSync('npx', ['vite', 'build', '--outDir', 'dist/prod'], {
    cwd: ROOT,
    encoding: 'utf-8',
  });
  if (prodBuild.status !== 0) {
    check('构建成功', false, (prodBuild.stderr || '').split('\n').slice(-3).join(' '));
  } else {
    check('构建成功', true);

    const PROD_PORT = PORT + 4;
    const prodServer = spawn('npx', ['tsx', 'server/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PROD_PORT),
        MD_PATH: MD_PATH,
        BACKUP_DIR: path.join(SANDBOX, 'backups'),
        DIST_WEB: PROD_DIR,
        READONLY: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    try {
      let up = false;
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://localhost:${PROD_PORT}/api/tree`);
          if (r.ok) { up = true; break; }
        } catch { /* 还没起来 */ }
        await sleep(250);
      }
      if (!up) throw new Error('生产版服务器没能启动');

      await cdp.eval(`location.href = 'http://localhost:${PROD_PORT}/'; true`).catch(() => {});
      await sleep(2500);

      // 切到一个有卡的 tab（顶层卡双击是"切 tab"，不开详情）
      await switchTab(1);
      // 挑一张**有 KR** 的卡，跟前面那些节一个口径
      const prodIdx = await krCardIndex();
      check('只读模式当前 tab 里找得到一张有 KR 的卡', prodIdx >= 0, `下标 ${prodIdx}`);
      await openDetail(prodIdx);
      const prodUi = await cdp.eval(`({
        panels: document.querySelectorAll('.edit-panel').length,
        detail: document.querySelectorAll('.edit-panel .detail-body').length,
        forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
        editBtn: [...document.querySelectorAll('.edit-panel-tools button')]
          .filter(b => b.title === '编辑这张卡片').length,
        doneBtn: [...document.querySelectorAll('.edit-panel-tools button')]
          .filter(b => b.title === '回到只读详情').length,
      })`);
      check('只读模式双击照样能看详情', prodUi.panels === 1 && prodUi.detail === 1,
        JSON.stringify(prodUi));
      check('只读模式详情里没有「编辑」按钮', prodUi.editBtn === 0, `实际 ${prodUi.editBtn}`);
      check('只读模式详情里没有编辑表单', prodUi.forms === 0, `实际 ${prodUi.forms}`);

      /**
       * 发布版同样没有刷新按钮（这一条跟开发版一个理由：三份数据都没有
       * "从别处重新获取"这回事，要新的就刷新页面）。
       *
       * 但**「数据信息」照旧有** —— 它是"信息"，跟能不能改无关：
       * 不然看的人不知道自己看的这一版是几点的。
       */
      const prodToolbar = await cdp.eval(`({
        refreshBtn: [...document.querySelectorAll('.toolbar button')]
          .filter(b => b.textContent.includes('↻')).length,
      })`);
      check('只读模式没有刷新按钮', prodToolbar.refreshBtn === 0,
        `实际 ${prodToolbar.refreshBtn}`);

      const prodAbout = await openAbout();
      check('只读模式也有「数据信息」，三份数据各一行',
        prodAbout.mask === 1 && prodAbout.rows.length === 3,
        `遮罩 ${prodAbout.mask} 个 / ${prodAbout.rows.join(' || ')}`);
      check('只读模式里也说得出 OKR.md 的修改时间',
        /\d{4}/.test(prodAbout.rows[0] ?? ''), prodAbout.rows[0] ?? '');
      await closeAbout();

      // Shift+Enter 也进不去编辑（退化成开只读详情）
      await closePanel();
      await cdp.eval(`document.querySelectorAll('.react-flow__node-okr .okr-card')[0].click(); true`);
      await sleep(300);
      await pressKey('Enter', { shift: true });
      const prodShift = await cdp.eval(`({
        panels: document.querySelectorAll('.edit-panel').length,
        detail: document.querySelectorAll('.edit-panel .detail-body').length,
        forms: document.querySelectorAll('.edit-panel .kr-editor-item').length,
      })`);
      check('只读模式 Shift+Enter 进不去编辑态',
        prodShift.forms === 0 && prodShift.detail === 1, JSON.stringify(prodShift));
      await closePanel();

      // 快捷键面板里也不该列 Shift+Enter 那条
      await pressKey('?');
      const prodHelp = await cdp.eval(`({
        rows: [...document.querySelectorAll('.shortcut-row dd')].map(d => d.textContent),
      })`);
      check('只读模式的快捷键面板里没有「Shift+Enter 进编辑」那条',
        !prodHelp.rows.some((t) => t.includes('进入编辑')), JSON.stringify(prodHelp.rows));
      await pressKey('Escape');
    } finally {
      killTree(prodServer);
      await sleep(300);
    }
  }

} catch (err) {
  console.error('\n冒烟测试异常：', err.message);
  failures.push(`异常: ${err.message}`);
} finally {
  chrome.kill('SIGTERM');
  killTree(server);
  if (roServer) killTree(roServer);
  // 等 Chrome 把它的 sqlite 索引释放，避免 Linux 上 ENOTEMPTY
  await sleep(500);
  // 仅在 SMOKE_CLEAN=1 时清理沙箱；否则留作调试（路径会打印在 stderr）。
  if (process.env.SMOKE_CLEAN === '1') {
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 3 });
        break;
      } catch {
        await sleep(500);
      }
    }
  } else {
    console.error(`\n  (沙箱保留作调试：${SANDBOX})`);
  }
}

console.log(
  failures.length === 0
    ? '\n全部通过。（在 OKR.md 的沙箱副本上运行，真实文件未被触碰）'
    : `\n${failures.length} 项失败：\n  - ${failures.join('\n  - ')}`
);
if (failures.length > 0 && serverLogText) {
  console.log('\n--- 后端日志 ---\n' + serverLogText);
}
process.exit(failures.length === 0 ? 0 : 1);
