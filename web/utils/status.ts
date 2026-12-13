/**
 * 状态标记的中文名。
 *
 * `active` 在 OKR.md 里是标题行末尾的 `（已完成）`，所以界面上照译「已完成」，
 * 不自作主张翻成"进行中"——文档里写的就是已完成。
 *
 * 卡片和详情面板都要显示它，所以放在 utils 里共用一份。
 */
export const STATUS_LABEL: Record<string, string> = {
  paused: '已暂停',
  adjusted: '已调整',
  active: '已完成',
};