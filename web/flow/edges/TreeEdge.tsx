/**
 * 树形连线：父卡片底边 → 竖直下行到"汇流线" → 横向走到子卡片正上方 → 竖直落入子卡片顶边。
 *
 * 为什么要自己写：React Flow 内置的 step / smoothstep，每条边各自算自己的
 * 中点 y，所以一个父节点扇出到多个子节点时，每条边的拐弯高度都不一样，
 * 看上去是一团乱麻。这里把拐弯高度改成 **父节点底边下方固定的一段距离**，
 * 于是同一个父节点的所有子边共用同一条横向汇流线 —— 拐弯点自然对齐。
 *
 *   父卡片                    子卡片
 *     █                ┌───────┐
 *     █ ──┐            │       │
 *     █   └────────────┤   A   │   ← 三条子边的横段全部落在同一条 y 上
 *     █ ──┐            │       │
 *     █   └────────────┼───────┤
 *     █ ──┐            │       │
 *     █   └────────────┤   B   │
 *     █ ──┐            │       │
 *     █   └────────────┤   C   │
 *     █                └───────┘
 */

import { BaseEdge, type EdgeProps } from 'reactflow';

/** 汇流线距父卡片底边的距离。所有子边共用 → 拐弯点对齐。 */
const TRUNK_GAP = 28;
/** 直角处的圆角半径 */
const CORNER_R = 8;

/**
 * 折线 → 带圆角的 SVG path。
 *
 * 相邻点重合时（父子同 x，中间横段长度 0）自动退化成一条直线，
 * 不会画出多余的小圆角。
 */
function roundedOrthogonal(
  input: readonly (readonly [number, number])[],
  r: number
): string {
  // 去掉零长度段，避免退化圆角
  const pts: [number, number][] = [];
  for (const p of input) {
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push([p[0], p[1]]);
  }
  if (pts.length < 2) return '';

  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1];
    const [cx, cy] = pts[i];
    const [nx, ny] = pts[i + 1];

    const v1x = px - cx, v1y = py - cy;
    const v2x = nx - cx, v2y = ny - cy;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);

    // 某一段退化（长度 0）时退化成直角，不画圆角
    if (l1 < 1 || l2 < 1) {
      d += `L${cx},${cy}`;
      continue;
    }

    const rr = Math.min(r, l1 / 2, l2 / 2);
    const a1x = cx + (v1x / l1) * rr, a1y = cy + (v1y / l1) * rr;
    const a2x = cx + (v2x / l2) * rr, a2y = cy + (v2y / l2) * rr;
    d += `L${a1x},${a1y}Q${cx},${cy} ${a2x},${a2y}`;
  }
  const last = pts[pts.length - 1];
  d += `L${last[0]},${last[1]}`;
  return d;
}

export function TreeEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  style,
  markerEnd,
}: EdgeProps) {
  // 汇流线固定在父卡片底边下方 TRUNK_GAP 处；万一父子挨得太近就退到中点，
  // 免得横段跑到子卡片下面去。sourceY 对同一个父节点的所有子边都相同，
  // 所以 trunkY 也相同 —— 这就是对齐的关键。
  const trunkY = sourceY + Math.min(TRUNK_GAP, Math.max(0, (targetY - sourceY) / 2));
  const path = roundedOrthogonal(
    [
      [sourceX, sourceY],
      [sourceX, trunkY],
      [targetX, trunkY],
      [targetX, targetY],
    ],
    CORNER_R
  );

  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      // 线色不在这里写死：深色模式下写死的浅灰线是一根看不见的线。
      // 交给 CSS（.react-flow__edge-path），选中那条靠 .is-picked 加粗换色。
      style={style}
    />
  );
}