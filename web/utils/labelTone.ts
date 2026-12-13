/**
 * Gitea 类型标签的色相 class。
 *
 * 只给登记过的几个（大小写不敏感）上色，其余返回空串、保持中性底 ——
 * 标签是别人自己建的，颜色跟着名字走，不认识的别乱猜。
 *
 * 表格里的 `.task-label` 和筛选条里的 `.task-filter-chip` 共用这一份，
 * 免得两处各写一套、改颜色时漏一处。
 */
export function labelTone(label: string): string {
  switch (label.trim().toLowerCase()) {
    case 'bug':
      return 'label-bug';
    case 'info':
      return 'label-info';
    case 'req':
      return 'label-req';
    case 'notes':
      return 'label-notes';
    case 'supt':
      return 'label-supt';
    default:
      return '';
  }
}
