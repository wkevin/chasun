/**
 * 写操作路由。
 *
 * 所有写路径统一走 `applyMutation`：
 *   拿文件锁 → 重新读 MD → parse → mutate → serialize → 备份 → 写回
 *
 * 关键点：在锁内重新读盘（而不是复用请求开始时的快照），
 * 这样并发请求不会基于过期内容做决策而互相覆盖。
 */

import express from 'express';
import { z } from 'zod';
import { updateMD, sourceInfo } from '../storage/fileStore.ts';
import { parseMarkdown } from '../domain/parser.ts';
import { attachDimensions } from '../domain/document.ts';
import { serializeTree } from '../domain/serializer.ts';
import { LockBusyError } from '../domain/lock.ts';
import {
  ValidationError,
  patchNode,
  deleteNode,
  createNode,
  moveNode,
  patchKR,
  createKR,
  deleteKR,
} from '../domain/mutations.ts';
import type { Tree, ChildInput } from '../../shared/types.ts';

export const router = express.Router();

/* ----------------- 校验 schema ----------------- */

const StatusSchema = z.enum(['active', 'paused', 'adjusted']).nullable();

const PatchNodeSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    status: StatusSchema.optional(),
    descriptions: z
      .array(
        z.object({
          label: z.string().max(60).default(''),
          text: z.string().max(4000).default(''),
        })
      )
      .max(20)
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: '请求体为空' });

const CreateNodeSchema = z.object({
  parentId: z.string().min(1),
  level: z.union([z.literal(2), z.literal(3)]),
  title: z.string().min(1).max(200),
  status: StatusSchema.optional(),
});

const MoveNodeSchema = z.object({
  newParentId: z.string().min(1),
  position: z.enum(['first', 'last']).optional(),
  renumber: z.boolean().optional(),
});

/**
 * 子项（可嵌套）：层级靠嵌套表达，缩进由服务端按原文补。
 *
 * `z.lazy` 是递归 schema 的常规写法 —— 直接写会撞上「类型引用了自己」。
 */
const ChildSchema: z.ZodType<ChildInput> = z.lazy(() =>
  z.object({
    text: z.string().max(1000),
    children: z.array(ChildSchema).max(50).optional(),
  })
);

const PatchKRSchema = z
  .object({
    text: z.string().max(2000).optional(),
    owner: z.string().max(80).nullable().optional(),
    children: z.array(ChildSchema).max(50).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: '请求体为空' });

const CreateKRSchema = z.object({
  text: z.string().min(1).max(2000),
  owner: z.string().max(80).optional(),
});

/* ----------------- 执行器 ----------------- */

type Res = express.Response;

/** 把 ZodError / ValidationError / LockBusyError 映射成合适的 HTTP 状态码 */
function sendError(res: Res, err: unknown): void {
  if (err instanceof z.ZodError) {
    res.status(400).json({
      ok: false,
      error: { code: 'INVALID_BODY', message: err.issues[0]?.message ?? '参数不合法' },
    });
    return;
  }
  if (err instanceof ValidationError) {
    res
      .status(400)
      .json({ ok: false, error: { code: 'INVALID_OP', message: err.message } });
    return;
  }
  if (err instanceof LockBusyError) {
    res
      .status(409)
      .json({ ok: false, error: { code: 'LOCK_BUSY', message: err.message } });
    return;
  }
  res.status(500).json({
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: (err as Error).message },
  });
}

/**
 * 在文件锁内：读 → parse → mutate → serialize → 写。
 * `build` 接收变更后的树，产出响应数据（前端无需再 GET 一次）。
 */
async function applyMutation<T>(
  mutate: (tree: Tree) => T
): Promise<{ payload: unknown; tree: Tree }> {
  let payload!: unknown;
  let tree!: Tree;
  await updateMD((current) => {
    tree = parseMarkdown(current);
    payload = mutate(tree);
    return serializeTree(tree);
  });
  // 维度登记在独立文件里（DIMENSIONS.md），不参与上面的序列化 ——
  // 但响应里的树要带上它们，前端拿到就能直接替换本地状态。
  await attachDimensions(tree);
  return { payload, tree };
}

/**
 * 包一层 try/catch，让每个 handler 只写 happy path。
 * 校验也放在 run 内部 —— Express 4 不会捕获 async handler 里的同步抛出。
 *
 * 响应体统一为 `{ ok, data: { <key>: 变更对象 | 省略, tree: 变更后的完整树, source } }`；
 * 前端拿 tree 增量替换本地状态即可，无需再 GET 一次。
 *
 * `source` 是文件刚写完之后的出处（路径 + 修改时间）—— 页面靠它说清
 * "你看到的这一版是什么时候的"，写完就能更新，不用为了刷新时间再发一次请求。
 */
function handle(
  res: Res,
  key: string | null,
  run: () => Promise<{ payload: unknown; tree: Tree }>
): void {
  (async () => run())()
    .then(async ({ payload, tree }) =>
      res.json({
        ok: true,
        data: { ...(key ? { [key]: payload } : {}), tree, source: await sourceInfo() },
      })
    )
    .catch((err) => sendError(res, err));
}

/* ----------------- 路由 ----------------- */

/** PATCH /api/node/:id */
router.patch('/node/:id', (req, res) => {
  handle(res, 'node', () => {
    const body = PatchNodeSchema.parse(req.body);
    return applyMutation((tree) => patchNode(tree, req.params.id, body));
  });
});

/** POST /api/node */
router.post('/node', (req, res) => {
  handle(res, 'node', () => {
    const body = CreateNodeSchema.parse(req.body);
    return applyMutation((tree) => createNode(tree, body));
  });
});

/** DELETE /api/node/:id */
router.delete('/node/:id', (req, res) => {
  handle(res, null, () => applyMutation((tree) => deleteNode(tree, req.params.id)));
});

/** POST /api/node/:id/move */
router.post('/node/:id/move', (req, res) => {
  handle(res, 'node', () => {
    const body = MoveNodeSchema.parse(req.body);
    return applyMutation((tree) => moveNode(tree, req.params.id, body));
  });
});

/** PATCH /api/kr/:nodeId/:krId */
router.patch('/kr/:nodeId/:krId', (req, res) => {
  handle(res, 'kr', () => {
    const body = PatchKRSchema.parse(req.body);
    return applyMutation((tree) =>
      patchKR(tree, req.params.nodeId, req.params.krId, body)
    );
  });
});

/** POST /api/kr/:nodeId */
router.post('/kr/:nodeId', (req, res) => {
  handle(res, 'kr', () => {
    const body = CreateKRSchema.parse(req.body);
    return applyMutation((tree) => createKR(tree, req.params.nodeId, body));
  });
});

/** DELETE /api/kr/:nodeId/:krId */
router.delete('/kr/:nodeId/:krId', (req, res) => {
  handle(res, null, () =>
    applyMutation((tree) => deleteKR(tree, req.params.nodeId, req.params.krId))
  );
});