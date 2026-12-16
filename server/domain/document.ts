/**
 * 「当前这一版文档」= OKR.md 的树 + 独立的维度登记表。
 *
 * 维度（产品、团队、客户……）是正交坐标轴，不是 OKR 的一条层级，所以它们
 * **有自己的文件**（默认 `DIMENSIONS.md`，见 config.dimensionsPath），
 * OKR.md 只放目标树。
 *
 * 兼容：`DIMENSIONS.md` 不存在时，退回读 OKR.md 里的 `# dimensions` 段
 * （老部署不用搬文件就能升级）。两处都有时以独立文件为准。
 *
 * 读 OKR.md 的 ENOENT 被当成空文档：独立分发的用户可能先只用任务表，
 * 没有 OKR.md 不该让 `/api/tree` 变成 500。
 */

import type { Tree } from '../../shared/types.ts';
import { readDimensionsMD, readMD } from '../storage/fileStore.ts';
import {
  parseDimensionsMarkdown,
  parseMarkdown,
  setTreeDimensions,
} from './parser.ts';

/**
 * 给已经 parse 好的树装上当前维度登记表。
 *
 * 写操作（`applyMutation`）在锁内 parse 出树、改完再序列化；维度不参与写回，
 * 但返回给前端的树必须带上它们，所以写完再调这个函数装一次。
 */
export async function attachDimensions(tree: Tree): Promise<Tree> {
  const text = await readDimensionsMD();
  if (text === null) return tree; // 没有独立文件：沿用 OKR.md 内嵌的 `# dimensions`
  return setTreeDimensions(tree, parseDimensionsMarkdown(text));
}

/** 读当前完整文档（OKR 树 + 维度）。 */
export async function readTree(): Promise<Tree> {
  let md: string;
  try {
    md = await readMD();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    md = '';
  }
  return attachDimensions(parseMarkdown(md));
}
