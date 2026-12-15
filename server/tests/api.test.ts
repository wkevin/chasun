/**
 * API 集成测试（supertest 驱动真实 app + 真实文件锁 + 真实磁盘写）。
 *
 * 隔离：MD_PATH / BACKUP_DIR 指向 server/tests/.tmp/ 下的副本，
 *      绝不触碰项目根目录的 OKR.md。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, copyFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dirname, 'fixtures', 'OKR.original.md');

let tmpDir: string;
let ORIGINAL: string;

/** 必须在引入 config.ts 之前设置，config 在模块求值时就固化了路径 */
function bootstrap() {
  tmpDir = mkdtempSync(join(tmpdir(), 'okr-api-test-'));
  process.env.MD_PATH = join(tmpDir, 'OKR.md');
  process.env.BACKUP_DIR = join(tmpDir, 'backups');
  // config.ts 会加载真实 .env，那里的 GITEA_TOKEN 会漏进来；这里钉成空串，
  // 让「没配 token → 400」的用例不依赖机器上有没有 .env。
  process.env.GITEA_TOKEN = '';
  // 站点配好、只缺 token：让上面那条用例测的确实是 token 分支。
  process.env.GITEA_SERVER = 'http://gitea.example/api/v1';
  process.env.GITEA_REPO = 'owner/repo';
}

const app = await (async () => {
  bootstrap();
  ORIGINAL = readFileSync(FIXTURE, 'utf-8');
  copyFileSync(FIXTURE, process.env.MD_PATH!);
  const { createApp } = await import('../app.ts');
  return createApp();
})();

const mdPath = process.env.MD_PATH!;
const readMD = () => readFileSync(mdPath, 'utf-8');

/**
 * 只读模式的 app 实例。
 *
 * `config.readOnly` 在模块求值时就固化了，所以必须 resetModules 后重新 import，
 * 才能拿到一份 `readOnly: true` 的 config。数据路径不变（同一个 MD_PATH）。
 */
const roApp = await (async () => {
  process.env.READONLY = '1';
  vi.resetModules();
  const { createApp } = await import('../app.ts');
  const instance = createApp();
  process.env.READONLY = '';
  return instance;
})();

async function nodeIdByDisplayId(displayId: string): Promise<string> {
  const res = await request(app).get('/api/tree');
  const node = Object.values<any>(res.body.data.nodes).find(
    (n) => n.displayId === displayId
  );
  if (!node) throw new Error(`找不到 ${displayId}`);
  return node.id as string;
}

async function krIdByIndex(displayId: string, index: number): Promise<string> {
  const res = await request(app).get('/api/tree');
  const node = Object.values<any>(res.body.data.nodes).find(
    (n) => n.displayId === displayId
  );
  if (!node) throw new Error(`找不到 ${displayId}`);
  return node.krs[index].id as string;
}

beforeEach(() => {
  copyFileSync(FIXTURE, mdPath);
  rmSync(process.env.BACKUP_DIR!, { recursive: true, force: true });
});

afterAll(() => {
  if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

describe('GET /api/tree', () => {
  it('返回完整树', async () => {
    const res = await request(app).get('/api/tree').expect(200);
    expect(res.body.ok).toBe(true);
    const nodes = Object.values<any>(res.body.data.nodes);
    expect(res.body.data.rootIds).toHaveLength(4);
    expect(nodes).toHaveLength(46);
    expect(nodes.reduce((a: number, n: any) => a + n.krs.length, 0)).toBeGreaterThan(80);
  });
});

describe('GET /api/node/:id', () => {
  it('返回单节点', async () => {
    const id = await nodeIdByDisplayId('O1-1-1');
    const res = await request(app).get(`/api/node/${id}`).expect(200);
    expect(res.body.data.status).toBe('paused');
  });

  it('未知 id 返回 404', async () => {
    const res = await request(app).get('/api/node/o_nope').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('GET /api/gitea-issues', () => {
  it('没配 GITEA_TOKEN 时回 400（前端那边就是"没取到 Gitea issue"）', async () => {
    const res = await request(app).get('/api/gitea-issues').expect(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe('GITEA_NO_TOKEN');
  });
});

describe('写操作的最小 diff', () => {
  it('PATCH 标题只改一行', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const res = await request(app)
      .patch(`/api/node/${id}`)
      .send({ title: '【API 测试】改名' })
      .expect(200);

    expect(res.body.data.node.title).toBe('【API 测试】改名');
    const after = readMD();
    const changed = after
      .split('\n')
      .filter((l, i) => l !== ORIGINAL.split('\n')[i]).length;
    expect(changed).toBe(1);
    expect(after.split('\n').length).toBe(ORIGINAL.split('\n').length);
  });

  it('PATCH KR 只改那一行', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const tree = (await request(app).get('/api/tree')).body.data;
    const kr = Object.values<any>(tree.nodes).find((n) => n.id === id).krs[0];

    await request(app)
      .patch(`/api/kr/${id}/${kr.id}`)
      .send({ text: '【API 测试】改写后的 KR' })
      .expect(200);

    const after = readMD();
    const changed = after
      .split('\n')
      .filter((l, i) => l !== ORIGINAL.split('\n')[i]).length;
    expect(changed).toBe(1);
  });

  it('PATCH KR 的嵌套子项按层级写回', async () => {
    const id = await nodeIdByDisplayId('O2-3-2');
    const krId = await krIdByIndex('O2-3-2', 1);
    await request(app)
      .patch(`/api/kr/${id}/${krId}`)
      .send({
        children: [
          { text: '甲', children: [{ text: '甲的子项' }] },
          { text: '乙' },
        ],
      })
      .expect(200);

    const after = readMD();
    expect(after).toContain('  - 甲\n');
    // fixture 的子项缩进是两格，底下那层就是四格
    expect(after).toContain('    - 甲的子项\n');
    expect(after).toContain('  - 乙\n');
  });

  it('POST KR 追加到文件里', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const res = await request(app)
      .post(`/api/kr/${id}`)
      .send({ text: '【API 测试】新增 KR', owner: '张三' })
      .expect(200);

    expect(res.body.data.kr.index).toBe(4);
    expect(readMD()).toContain('- __KR4__ 【API 测试】新增 KR ——张三');
  });

  it('DELETE KR 会重排后续编号', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const tree = (await request(app).get('/api/tree')).body.data;
    const node = Object.values<any>(tree.nodes).find((n) => n.id === id);
    const removed = node.krs[0].text;
    const second = node.krs[1].text;

    await request(app).delete(`/api/kr/${id}/${node.krs[0].id}`).expect(200);

    const after = readMD();
    expect(after).not.toContain(removed.slice(0, 15));
    // 原 KR2 变成 KR1，但文本不变
    expect(after).toContain(`- __KR1__ ${second.slice(0, 15)}`);
    expect(after).toContain(`- __KR2__ ${node.krs[2].text.slice(0, 15)}`);
  });

  it('POST /api/node 新增子节点', async () => {
    const parentId = await nodeIdByDisplayId('O1-1');
    const res = await request(app)
      .post('/api/node')
      .send({ parentId, level: 3, title: '【API 测试】新里程碑' })
      .expect(200);

    expect(res.body.data.node.displayId).toBe('O1-1-5');
    // 编号只在内存里，写回文件的是无编号标题
    expect(readMD()).toContain('#### __【API 测试】新里程碑__');
  });

  it('DELETE /api/node 级联删除', async () => {
    const id = await nodeIdByDisplayId('O1-1-1');
    const res = await request(app).delete(`/api/node/${id}`).expect(200);
    expect(Object.keys(res.body.data.tree.nodes)).toHaveLength(45);
    expect(readMD()).not.toContain('星巧 P 基础版');
  });

  it('move + renumber 改写 displayId', async () => {
    const id = await nodeIdByDisplayId('O1-1-1');
    const parentId = await nodeIdByDisplayId('O2-1');
    await request(app)
      .post(`/api/node/${id}/move`)
      .send({ newParentId: parentId, position: 'last', renumber: true })
      .expect(200);

    // 只有被改过的节点会重渲染；没动过的行按原样字节保留，
    // 所以别对整份文件断言"没有编号"——迁移是逐节点发生的
    const after = readMD();
    expect(after).toContain('#### __星巧 P 基础版');
    expect(after.split('\n').find((l) => l.includes('星巧 P 基础版'))).not.toMatch(
      /O\d+(-\d+)* /
    );
  });
});

describe('校验与错误码', () => {
  it('空 PATCH 返回 400', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const res = await request(app).patch(`/api/node/${id}`).send({}).expect(400);
    expect(res.body.error.code).toBe('INVALID_BODY');
  });

  it('未知节点返回 400 INVALID_OP（而非 404，避免与 GET 语义混淆）', async () => {
    const res = await request(app)
      .patch('/api/node/o_nope')
      .send({ title: 'x' })
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_OP');
  });

  it('层级跳跃返回 400', async () => {
    const parentId = await nodeIdByDisplayId('O1'); // level 1
    const res = await request(app)
      .post('/api/node')
      .send({ parentId, level: 3, title: 'x' })
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_OP');
  });

  it('title 超长返回 400', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const res = await request(app)
      .patch(`/api/node/${id}`)
      .send({ title: 'x'.repeat(500) })
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_BODY');
  });
});

describe('备份与恢复', () => {
  it('每次写入自动生成备份', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    await request(app).patch(`/api/node/${id}`).send({ title: '第一次改动' }).expect(200);
    await request(app).patch(`/api/node/${id}`).send({ title: '第二次改动' }).expect(200);

    const list = await request(app).get('/api/backups').expect(200);
    expect(list.body.data.length).toBe(2);
    // 最早的备份内容应等于原文
    const oldest = list.body.data.at(-1);
    const res = await request(app)
      .post('/api/restore')
      .send({ backupFile: oldest.file })
      .expect(200);
    expect(res.body.ok).toBe(true);
    expect(readMD()).toBe(ORIGINAL);
  });

  it('拒绝非法备份文件名', async () => {
    await request(app)
      .post('/api/restore')
      .send({ backupFile: '../../etc/passwd' })
      .expect(400);
  });
});

describe('并发写', () => {
  it('并发 PATCH 时至多一个拿到 409，且不产生损坏文件', async () => {
    const id = await nodeIdByDisplayId('O1-1-2');
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        request(app).patch(`/api/node/${id}`).send({ title: `并发改动 ${i}` })
      )
    );
    const codes = results.map((r) => r.status);
    expect(codes.every((c) => c === 200 || c === 409)).toBe(true);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThan(0);

    // 文件必须仍可解析，且只有一行标题被改过
    const after = readMD();
    expect(after.split('\n').length).toBe(ORIGINAL.split('\n').length);
    const changed = after
      .split('\n')
      .filter((l, i) => l !== ORIGINAL.split('\n')[i]);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatch(/^#### __并发改动 \d+__$/);
  });
});

/**
 * 只读模式。config 在模块求值时就固化了 readOnly，所以要另起一个进程级实例：
 * 设好 READONLY 再动态 import 一份新的 app（vitest 的模块缓存用 query 绕过）。
 */
describe('只读模式 (READONLY=1)', () => {
  it('capabilities 报告 readOnly=true，且所有写接口 403、文件零改动', async () => {
    const before = readMD();

    const caps = await request(roApp).get('/api/capabilities').expect(200);
    expect(caps.body.data.readOnly).toBe(true);

    const id = await nodeIdByDisplayId('O1-1-2');
    const krId = await krIdByIndex('O1-1-2', 0);

    const writes = [
      request(roApp).patch(`/api/node/${id}`).send({ title: '不该被写进去' }),
      request(roApp).patch(`/api/kr/${id}/${krId}`).send({ text: '不该被写进去' }),
      request(roApp).post('/api/kr/' + id).send({ text: '不该被写进去' }),
      request(roApp).delete(`/api/kr/${id}/${krId}`),
      request(roApp).post('/api/restore').send({ backupFile: 'x.bak.md' }),
    ];
    for (const w of writes) {
      const res = await w.expect(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe('READ_ONLY');
    }

    // 读接口照常工作
    await request(roApp).get('/api/tree').expect(200);

    expect(readMD()).toBe(before);
  });

  it('读写模式下 capabilities 报告 readOnly=false', async () => {
    const caps = await request(app).get('/api/capabilities').expect(200);
    expect(caps.body.data.readOnly).toBe(false);
  });

  it('capabilities 带部署身份：名字 + chasun 引擎版本', async () => {
    const caps = await request(app).get('/api/capabilities').expect(200);
    const { app: appInfo } = caps.body.data as {
      app: { name: string; engine: string };
    };
    // 测试环境的数据根没有 package.json、也没配 APP_NAME → 默认名
    expect(appInfo.name).toBe('逐日');
    expect(appInfo.engine).toMatch(/^\d+\.\d+\.\d+/);
  });
});
