/**
 * 一次性回填任务表的 Gitea 变更类型。
 *
 * 用法：`npm run backfill:changes`
 * 只处理 `gitea_change_kinds` 为空的任务；重复跑不会覆盖已有记录。
 */

import { config } from '../server/config.ts';
import { TaskStore } from '../server/tasks/db.ts';
import { backfillGiteaChangeKinds } from '../server/tasks/backfill.ts';

const store = new TaskStore(config.taskDbPath);

try {
  const result = await backfillGiteaChangeKinds(store);
  console.log(`回填完成：${result.updated} 条`);
  if (result.failed.length > 0) {
    console.log(`失败 ${result.failed.length} 条：`);
    for (const item of result.failed) console.log(`  #${item.number}: ${item.message}`);
    process.exitCode = 1;
  }
} finally {
  store.close();
}
