/**
 * Tree → Markdown 序列化器。
 *
 * 设计原则：未改动的节点按 rawLines 字节级 verbatim 输出；
 * 改动的节点由调用方在调用 serialize 之前替换 rawHeader / rawLines / KR.rawLines。
 *
 * Round-trip 行为：
 * - parse(original) → serialize(tree) → 与 original 字节级相等。
 * - preamble 已包含首个 `---` 与其后的引导空行；
 *   顶层 O 之间的 `---` 与后续空行存在各 root 的 rawTrailer 中。
 * - 文件末尾保证带 `\n`（与 OKR.md 现状一致）。
 */

import type { Tree } from '../../shared/types.ts';
import { renderNodeLines } from './render.ts';

export interface SerializeOptions {
  /** 文件末尾是否补 `\n`，默认 true（OKR.md 现状） */
  trailingNewline?: boolean;
}

export function serializeTree(tree: Tree, options: SerializeOptions = {}): string {
  const { trailingNewline = true } = options;
  const out: string[] = [];

  // preamble 已包含首个 `---` 与其后的引导空行
  out.push(tree.preamble);

  for (let i = 0; i < tree.rootIds.length; i++) {
    serializeNode(tree, tree.rootIds[i], out);
    // root 的 rawTrailer 包含 `---` 与引导空行；最后一个 root 的 rawTrailer 为空
    for (const line of tree.nodes[tree.rootIds[i]].rawTrailer) {
      out.push(line);
    }
  }

  let result = out.join('\n');
  // 末尾的换行**总是**补上，不看 result 现在结不结在 '\n'。
  //
  // 行的模型里，文件最后一个换行符是"看不见的"（split 出来的尾部空元素被
  // parse 摘掉了），所以 join 出来的结果永远少那一个换行 —— 补回去就还原了
  // 原文件。
  //
  // 以前写的是"结尾已经有 \n 就不补"，那在**文件末尾有空行**时会漏掉一个：
  // 文件 "…行\n\n" 的行模型是 ['…行', '']（末尾那个空行是自己的，空行自己的
  // 换行符才是看不见的那个），join 出来是 "…行\n"（看着已经结在 \n 上），
  // 于是不再补 —— 那个空行被悄悄吃掉了，文件末尾多出来的空行在写回时消失。
  if (trailingNewline) {
    result += '\n';
  }
  return result;
}

function serializeNode(tree: Tree, nodeId: string, out: string[]): void {
  const node = tree.nodes[nodeId];

  out.push(node.rawHeader);
  // renderNodeLines 对未改动节点输出与 rawLines 完全相同的行
  for (const line of renderNodeLines(node)) {
    out.push(line);
  }

  for (const childId of node.childIds) {
    serializeNode(tree, childId, out);
  }
}
