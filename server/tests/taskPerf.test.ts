/**
 * 任务表在「上千条」下的体量。
 *
 * 任务表迟早会长到几百上千条 issue（这个仓库现在 61 条）。这里钉住两件
 * **确定**的事：列表不带正文（正文按需取），以及响应体别膨胀到没法接受。
 *
 * **不写死「必须多快」**：CI 机器有快有慢，写死一个秒数只会让这条用例在某台
 * 慢机器上飘红，而那次飘红跟程序对不对毫无关系。耗时只打印，不断言。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../tasks/db.ts';
import type { GiteaIssue } from '../../shared/giteaIssue.ts';
import type { DerivationContext } from '../tasks/derive.ts';

/** 目标规模：1000 条 */
const N = 1000;

/** 正文的长度照着真实数据来（实测平均 329 字符） */
const BODY = 'x'.repeat(330);

const issue = (number: number): GiteaIssue => ({
  number,
  title: `把第 ${number} 个模块的抓手角度标定流程跑通并补上回归用例`,
  state: 'open',
  htmlUrl: `http://gitea/issues/${number}`,
  labels: ['需求'],
  assignees: ['李四'],
  comments: number % 5,
  body: BODY,
  createdAt: '2026-10-26T14:48:29+08:00',
  updatedAt: '2026-10-26T14:48:29+08:00',
});

const ctx: DerivationContext = {
  byIssue: new Map(),
  knownDimensions: new Map([['productions', new Set(['P', 'P1.3', 'L'])]]),
};

let dir: string;
let store: TaskStore;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'okr-task-perf-'));
  store = new TaskStore(join(dir, 'tasks.db'));
  store.applySync(
    Array.from({ length: N }, (_, i) => issue(i + 1)),
    ctx
  );
});

afterAll(() => {
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe(`${N} 条任务`, () => {
  it('列表不带正文；单条才有', () => {
    const list = store.list();
    expect(list).toHaveLength(N);
    expect(list[0]).not.toHaveProperty('body');
    expect(store.get(1)?.body).toBe(BODY);
  });

  it('响应体在预算内（比带着正文小得多）', () => {
    const list = store.list();
    const size = (tasks: unknown[]) => Buffer.byteLength(JSON.stringify(tasks), 'utf8');

    const withoutBody = size(list);
    // 假设列表还带着正文（改动前的样子），拿来比一比
    const withBody = size(list.map((t) => ({ ...t, body: BODY })));

    console.log(
      `列表响应：${(withoutBody / 1024).toFixed(0)} KB（不带正文） / ` +
        `${(withBody / 1024).toFixed(0)} KB（带正文）`
    );

    // 不带正文：1000 条摘要应该在 1.5 MB 以内
    expect(withoutBody).toBeLessThan(1.5 * 1024 * 1024);
    // 至少比带正文小 30%（正文是这里最肥的一块）
    expect(withoutBody).toBeLessThan(withBody * 0.7);
  });

  it('取列表不慢（耗时只打印，不断言）', () => {
    const t0 = performance.now();
    const list = store.list();
    const ms = performance.now() - t0;
    console.log(`读 + 序列化 ${N} 条：${ms.toFixed(1)} ms`);
    expect(list).toHaveLength(N);
  });
});
