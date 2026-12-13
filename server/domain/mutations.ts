/**
 * 树变更（纯函数，就地修改传入的 Tree）。
 *
 * 调用方（路由）负责：parse → mutate → serialize → 写入文件。
 *
 * 不变量：
 * - `span` 是"骨架行 + 结构化单元"的唯一真相来源；
 *   任何对 node.rawLines 的插删都必须同步维护所有单元的 span。
 * - 未被触碰的节点，其 span 与 rawLines 不变，序列化结果逐字节不变。
 */

import type {
  Tree,
  TreeNode,
  KR,
  KRChild,
  ChildInput,
  Description,
  Level,
  Status,
} from '../../shared/types.ts';
import {
  renderHeader,
  renderKRLines,
  renderDescriptionLines,
  nextPrefix,
  nextBullet,
} from './render.ts';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/* ----------------- 骨架行维护 ----------------- */

type Unit = KR | Description;

function unitsOf(node: TreeNode): Unit[] {
  return [...node.descriptions, ...node.krs];
}

/** 在 pos 处插入行，并把其后所有单元的 span 后移 */
function insertLines(node: TreeNode, pos: number, lines: string[]): void {
  if (lines.length === 0) return;
  node.rawLines.splice(pos, 0, ...lines);
  for (const u of unitsOf(node)) {
    if (u.span[0] >= pos) {
      u.span[0] += lines.length;
      u.span[1] += lines.length;
    }
  }
}

/** 移除 [start, end) 区间，并把它之后所有单元的 span 前移 */
function removeLines(node: TreeNode, start: number, end: number): void {
  const count = end - start;
  if (count <= 0) return;
  node.rawLines.splice(start, count);
  for (const u of unitsOf(node)) {
    if (u.span[0] >= end) {
      u.span[0] -= count;
      u.span[1] -= count;
    }
  }
}

/**
 * 用新行覆盖某个单元自身的行区间。
 *
 * `unit.rawLines` 一并换成新内容：渲染时结构化单元是 verbatim 输出 rawLines 的，
 * 不同步就等于改了没落盘。
 */
function replaceUnitLines(node: TreeNode, unit: Unit, lines: string[]): void {
  const [s, e] = unit.span;
  const delta = lines.length - (e - s);
  node.rawLines.splice(s, e - s, ...lines);
  if (delta !== 0) {
    for (const u of unitsOf(node)) {
      if (u === unit) continue;
      if (u.span[0] >= e) {
        u.span[0] += delta;
        u.span[1] += delta;
      }
    }
  }
  unit.span = [s, s + lines.length];
  unit.rawLines = [...lines];
}

/* ----------------- 查询辅助 ----------------- */

export function getNode(tree: Tree, id: string): TreeNode {
  const node = tree.nodes[id];
  if (!node) throw new ValidationError(`节点不存在: ${id}`);
  return node;
}

/**
 * 按当前结构重排全部 id（节点 `o_<路径>`、KR `kr_<序号>`）。
 *
 * 必须在任何**结构性**变更（增删节点 / 移动 / 增删 KR）之后调用：
 * 否则"节点搬走后留下的空位"会被后来新建的节点复用，造成 map key 冲突。
 * 本函数只改 id 字段与 map 键，不动其它内容，调用方持有的对象引用依然有效。
 */
export function reassignIds(tree: Tree): void {
  const next: Record<string, TreeNode> = {};

  const walk = (node: TreeNode, parentId: string | null, path: string) => {
    node.id = path;
    node.parentId = parentId;
    node.krs.forEach((kr, i) => {
      kr.id = `kr_${i}`;
    });
    node.childIds = node.childIds.map((cid, i) => {
      const child = tree.nodes[cid];
      walk(child, path, `${path}_${i}`);
      return child.id;
    });
    next[path] = node;
  };

  tree.rootIds = tree.rootIds.map((rid, i) => {
    const root = tree.nodes[rid];
    walk(root, null, `o_${i}`);
    return root.id;
  });

  tree.nodes = next;
}

function findKR(node: TreeNode, krId: string): KR {
  const kr = node.krs.find((k) => k.id === krId);
  if (!kr) throw new ValidationError(`KR 不存在: ${krId}`);
  return kr;
}

/** 新描述段/新 KR 的插入点：紧跟最后一个同类单元之后 */
function insertPosAfterUnits(node: TreeNode, units: Unit[]): number {
  if (units.length === 0) return node.rawLines.length;
  return Math.max(...units.map((u) => u.span[1]));
}

/** 重新把某个 O 的 KR 编号整理为 1..n（保留各自列表标记与前缀样式） */
function reindexKRs(node: TreeNode): void {
  node.krs.forEach((kr, i) => {
    const index = i + 1;
    if (kr.index === index) return;
    kr.index = index;
    kr.prefix = nextPrefix(kr.prefix, index);
    kr.bullet = nextBullet(kr.bullet, index);
    replaceUnitLines(node, kr, renderKRLines(kr));
  });
}

/** 新 KR 的编号：沿用 max+1，避免触碰既有行 */
function nextKRIndex(node: TreeNode): number {
  const max = node.krs.reduce((m, k) => Math.max(m, k.index), 0);
  return max + 1;
}

/* ----------------- 节点级变更 ----------------- */

export function patchNode(
  tree: Tree,
  id: string,
  body: { title?: string; status?: Status | null; descriptions?: { label: string; text: string }[] }
): TreeNode {
  const node = getNode(tree, id);

  if (body.title !== undefined) {
    node.title = body.title;
  }
  if (body.status !== undefined) {
    node.status = body.status;
  }

  if (body.descriptions !== undefined) {
    for (const d of [...node.descriptions]) {
      removeLines(node, d.span[0], d.span[1]);
    }
    node.descriptions = [];
    // 描述段位于 KR 之前：插到第一个 KR 之前；无 KR 则追加到末尾
    const pos = node.krs.length > 0 ? node.krs[0].span[0] : node.rawLines.length;
    const lines: string[] = [];
    const created: Description[] = [];
    for (const d of body.descriptions) {
      const dLines = renderDescriptionLines(d.text);
      created.push({
        label: d.label,
        raw: d.text,
        rawLines: dLines,
        span: [0, 0],
      });
      lines.push(...dLines, '');
    }
    insertLines(node, pos, lines);
    // 插入后 span 已按 offset 校正，这里直接赋实际区间
    let cursor = pos;
    node.descriptions = created.map((d) => {
      d.span = [cursor, cursor + d.rawLines.length];
      cursor += d.rawLines.length + 1; // +1 为分隔空行
      return d;
    });
  }

  node.rawHeader = renderHeader(node);
  return node;
}

export function deleteNode(tree: Tree, id: string): void {
  const node = getNode(tree, id);

  // 级联收集整棵子树
  const doomed: string[] = [];
  const collect = (nid: string) => {
    doomed.push(nid);
    for (const c of tree.nodes[nid].childIds) collect(c);
  };
  collect(id);

  const isRoot = node.parentId === null;
  if (isRoot) {
    const idx = tree.rootIds.indexOf(id);
    if (idx >= 0) tree.rootIds.splice(idx, 1);
  } else {
    const parent = tree.nodes[node.parentId!];
    const idx = parent.childIds.indexOf(id);
    if (idx >= 0) parent.childIds.splice(idx, 1);
  }

  for (const nid of doomed) delete tree.nodes[nid];

  // 删掉顶层 O 后，新的最后一个 root 不应再带 `---` 尾巴
  const lastRootId = tree.rootIds[tree.rootIds.length - 1];
  if (lastRootId && tree.nodes[lastRootId].rawTrailer.length > 0) {
    tree.nodes[lastRootId].rawTrailer = [];
  }

  reassignIds(tree);
}

export function createNode(
  tree: Tree,
  body: { parentId: string; level: 2 | 3; title: string; status?: Status | null }
): TreeNode {
  const parent = getNode(tree, body.parentId);
  const level = body.level as Level;
  if (level !== parent.level + 1) {
    throw new ValidationError(
      `层级不合法：父节点是第 ${parent.level} 层，不能挂第 ${level} 层`
    );
  }

  const displayId = `${parent.displayId}-${nextChildIndex(tree, parent)}`;
  const id = `${parent.id}_${parent.childIds.length}`;
  const node: TreeNode = {
    id,
    displayId,
    aliases: [],
    parentId: parent.id,
    level,
    title: body.title,
    status: body.status ?? null,
    descriptions: [],
    krs: [],
    childIds: [],
    rawHeader: '',
    // `#` 的个数跟着文档走：新文件正文从 `#` 起，老文件从 `##` 起（tree.headerBase）
    headerHashes: '#'.repeat(Math.max(1, tree.headerBase + level - 1)),
    // L2/L3 沿用全文的加粗壳，L1 顶格
    headerWrap: level >= 2 ? tree.headerWrap : '',
    rawLines: [''],
    rawTrailer: [],
  };
  node.rawHeader = renderHeader(node);

  // 保证父节点以空行结尾，让新标题与上文隔开
  const last = parent.rawLines[parent.rawLines.length - 1];
  if (parent.rawLines.length === 0) parent.rawLines.push('');
  else if (last !== '') insertLines(parent, parent.rawLines.length, ['']);

  tree.nodes[id] = node;
  parent.childIds.push(id);
  reassignIds(tree);
  return node;
}

/** 父节点下一个可用的子序号：已有子节点尾部编号的 max + 1 */
function nextChildIndex(tree: Tree, parent: TreeNode): number {
  return (
    parent.childIds.reduce((m, cid) => {
      const seg = tree.nodes[cid]?.displayId.match(/-(\d+)$/);
      return Math.max(m, seg ? parseInt(seg[1], 10) : 0);
    }, 0) + 1
  );
}

/* ----------------- 层级变更 ----------------- */

export function moveNode(
  tree: Tree,
  id: string,
  body: { newParentId: string; position?: 'first' | 'last'; renumber?: boolean }
): TreeNode {
  const node = getNode(tree, id);
  const newParent = getNode(tree, body.newParentId);

  if (node.parentId === null) {
    throw new ValidationError('顶层 O 不能作为拖拽移动的源节点');
  }
  if (node.id === newParent.id) {
    throw new ValidationError('不能把节点移动到自身之下');
  }
  // 先查子孙再查层级：子孙一定是更深层，顺序反了会给出误导性的报错
  if (isDescendant(tree, node.id, newParent.id)) {
    throw new ValidationError('不能把节点移动到自己的子孙节点之下');
  }
  if (newParent.level !== node.level - 1) {
    throw new ValidationError(
      `目标父节点必须是第 ${node.level - 1} 层（当前目标为第 ${newParent.level} 层）`
    );
  }

  const oldParent = tree.nodes[node.parentId];
  const oldIdx = oldParent.childIds.indexOf(node.id);
  if (oldIdx >= 0) oldParent.childIds.splice(oldIdx, 1);

  const insertAt = body.position === 'first' ? 0 : newParent.childIds.length;
  newParent.childIds.splice(insertAt, 0, node.id);
  node.parentId = newParent.id;

  // 目标父节点需要以空行结尾
  const last = newParent.rawLines[newParent.rawLines.length - 1];
  if (newParent.rawLines.length === 0) newParent.rawLines.push('');
  else if (last !== '') insertLines(newParent, newParent.rawLines.length, ['']);

  if (body.renumber) {
    // 新编号 = 新父节点编号 + 在新兄弟序列中的位置
    renumberSubtree(tree, node, `${newParent.displayId}-${insertAt + 1}`);
  }
  reassignIds(tree);
  return node;
}

/** 按新父节点编号重写整棵子树的 displayId，旧值进 aliases */
export function renumberSubtree(tree: Tree, node: TreeNode, newBase: string): void {
  const visit = (n: TreeNode, base: string) => {
    if (n.displayId !== base) {
      if (!n.aliases.includes(n.displayId)) n.aliases.push(n.displayId);
      n.displayId = base;
      n.rawHeader = renderHeader(n);
    }
    n.childIds.forEach((cid, i) => visit(tree.nodes[cid], `${base}-${i + 1}`));
  };
  visit(node, newBase);
}

function isDescendant(tree: Tree, ancestorId: string, maybeChildId: string): boolean {
  let cur: string | null = maybeChildId;
  while (cur) {
    if (cur === ancestorId) return true;
    cur = tree.nodes[cur]?.parentId ?? null;
  }
  return false;
}

/* ----------------- KR 级变更 ----------------- */

export function patchKR(
  tree: Tree,
  nodeId: string,
  krId: string,
  body: { text?: string; owner?: string | null; children?: ChildInput[] }
): KR {
  const node = getNode(tree, nodeId);
  const kr = findKR(node, krId);

  if (body.text !== undefined) kr.text = body.text;
  if (body.owner !== undefined) kr.owner = body.owner ? body.owner : undefined;
  if (body.children !== undefined) {
    // 第一层的子项本来就缩在 kr.childIndent 上；这一层没有子项可参照时，
    // 新来的按默认步长往下缩一格。
    kr.children = buildChildren(body.children, kr.children, kr.childIndent, CHILD_STEP);
    // childIndent 的约定是「首个子项的缩进」—— 重建后跟着更新
    kr.childIndent = kr.children[0]?.indent ?? kr.childIndent;
  }

  replaceUnitLines(node, kr, renderKRLines(kr));
  return kr;
}

/**
 * 两层之间的缩进步长：量不出来就用两空格。
 *
 * 量的是**原文**里父项到子项的缩进差（`- PHand` 顶格、它的规格缩进三格，
 * 步长就是三格）—— 新加的子项按这个步长缩进去，跟周围的排版是同一套。
 */
const CHILD_STEP = '  ';

function stepOf(old: KRChild[] | undefined, parentIndent: string): string {
  const first = old?.[0];
  if (!first || !first.indent.startsWith(parentIndent)) return CHILD_STEP;
  const step = first.indent.slice(parentIndent.length);
  return step.length > 0 ? step : CHILD_STEP;
}

/**
 * 用请求体里的子项树重建 KR 的子项。
 *
 * 列表标记和缩进沿用**原文**里同一个位置的那个子项；新加出来的：
 *   - **同级** → 跟它的兄弟一样缩进（兄弟是顶格 `- `，它也得是顶格；
 *     缩进比兄弟深一格，下一次解析就变成别人的子项了）
 *   - **更深一层** → 父项缩进 + 原文的步长
 *
 * 这样「只改一个字」不会把整块的排版改样。
 *
 * 整体替换语义：请求体给的就是全部子项（层级由嵌套表达）。
 * 少给一层 = 那一层没了（界面上能删，删了就该没了）。
 */
function buildChildren(
  inputs: ChildInput[],
  old: KRChild[] | undefined,
  parentIndent: string,
  step: string
): KRChild[] {
  const lastBullet = old?.[old.length - 1]?.bullet ?? '-';
  // 这一层还没有过子项时，新来的子项按「父项缩进 + 步长」推
  const freshIndent = old?.length ? old[old.length - 1].indent : parentIndent + step;
  return inputs.map((input, i) => {
    const prev = old?.[i];
    const indent = prev?.indent ?? freshIndent;
    const bullet = prev?.bullet ?? lastBullet;
    return {
      text: input.text,
      bullet,
      raw: '',
      indent,
      children: input.children?.length
        ? buildChildren(input.children, prev?.children, indent, stepOf(prev?.children, indent))
        : undefined,
    };
  });
}

/**
 * 新 KR 用哪种写法：跟着这个 O 已有的最后一条走（`1.` 跟 `1.`、`- __KR1__` 跟
 * `- __KR1__`），O 还没有 KR 时按新文档默认用有序列表。
 */
function krStyleOf(node: TreeNode, index: number): {
  bullet: string;
  prefix: string;
  childIndent: string;
} {
  const last = node.krs[node.krs.length - 1];
  if (!last) return { bullet: `${index}.`, prefix: '', childIndent: '  ' };
  return {
    bullet: nextBullet(last.bullet, index),
    prefix: nextPrefix(last.prefix, index),
    childIndent: last.childIndent,
  };
}

export function createKR(
  tree: Tree,
  nodeId: string,
  body: { text: string; owner?: string }
): KR {
  const node = getNode(tree, nodeId);
  const index = nextKRIndex(node);
  const style = krStyleOf(node, index);
  const kr: KR = {
    id: `kr_${node.krs.length}`,
    index,
    text: body.text,
    owner: body.owner || undefined,
    children: [],
    raw: '',
    rawLines: [],
    span: [0, 0],
    indent: '',
    bullet: style.bullet,
    prefix: style.prefix,
    childIndent: style.childIndent,
    ownerSep: ' ——',
    linkRaw: '',
  };

  // 有 KR 则追加到最后一个 KR 之后（含其子项）；
  // 无 KR 则追加到最后一个描述段之后，或 rawLines 末尾
  const anchors: Unit[] = [...node.krs, ...node.descriptions];
  const pos = insertPosAfterUnits(node, anchors);
  const lines = renderKRLines(kr);
  insertLines(node, pos, lines);
  kr.span = [pos, pos + lines.length];
  kr.rawLines = lines;
  kr.raw = lines[0];

  node.krs.push(kr);
  reassignIds(tree);
  return kr;
}

export function deleteKR(tree: Tree, nodeId: string, krId: string): void {
  const node = getNode(tree, nodeId);
  const kr = findKR(node, krId);
  removeLines(node, kr.span[0], kr.span[1]);
  node.krs = node.krs.filter((k) => k.id !== krId);
  reindexKRs(node);
  reassignIds(tree);
}