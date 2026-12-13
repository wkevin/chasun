/**
 * 把一张卡"带进视野" —— 已经在里面就一个像素都不动。
 *
 * 为什么不能像以前那样一律 setCenter(zoom 1)：那样每按一次方向键就把镜头
 * 拽到卡片正中并放大，浏览一棵缩到 0.5x 才能看全的树时，连按几下方向键就
 * 被拉到 1x 盯着单张卡，整棵树的结构感全没了。这里的判据是"露没露头"：
 * 露了才**最小平移**把它挪进来，没露就什么都不做。
 *
 * 搜索跳命中也走这里 —— 跳到别的 tab 的命中时节点多半在视野外，正好被推进来。
 */

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface PaneSize {
  width: number;
  height: number;
}

/** 卡在 flow 坐标里的矩形（左上角 + 尺寸） */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 视野四周留的余量（屏幕像素）。卡片贴着边看着顶心慌。 */
const PAD_PX = 48;

/**
 * 算出"让这张卡进视野"所需的视口；返回 null 表示不用动。
 *
 * 只改 x/y 不改 zoom —— 缩放是用户自己选的，程序没理由替他改。
 */
export function revealViewport(box: Box, vp: Viewport, pane: PaneSize): Viewport | null {
  const z = vp.zoom || 1;
  // 屏幕 (0,0) 与 (width,height) 在 flow 坐标里的位置（viewport transform: translate(x,y) scale(z)）
  const left = (-vp.x - PAD_PX) / z;
  const top = (-vp.y - PAD_PX) / z;
  const right = (pane.width - vp.x + PAD_PX) / z;
  const bottom = (pane.height - vp.y + PAD_PX) / z;

  const x0 = box.x;
  const y0 = box.y;
  const x1 = x0 + box.width;
  const y1 = y0 + box.height;

  if (x0 >= left && x1 <= right && y0 >= top && y1 <= bottom) return null;

  // 卡比视野还大：最小平移会把它推到边外还露着一条，直接居中
  if (x1 - x0 > right - left || y1 - y0 > bottom - top) {
    return {
      x: pane.width / 2 - ((x0 + x1) / 2) * z,
      y: pane.height / 2 - ((y0 + y1) / 2) * z,
      zoom: z,
    };
  }

  // 只挪露出来的那一侧，挪的量正好把它推到余量线上
  const dx = x0 < left ? (left - x0) * z : x1 > right ? (right - x1) * z : 0;
  const dy = y0 < top ? (top - y0) * z : y1 > bottom ? (bottom - y1) * z : 0;
  if (!dx && !dy) return null;
  return { x: vp.x + dx, y: vp.y + dy, zoom: z };
}