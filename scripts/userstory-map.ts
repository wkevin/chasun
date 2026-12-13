/**
 * 用户故事关联的离线检查。
 *
 *   npm run map:check   查一遍：文档里写了哪些标识、CSV 里有没有、有没有没挂上的
 *
 * 关联本身**只存在于 OKR.md 的 KR 行里**（`… —— @张三 #ABC-1292`），
 * 没有别的映射文件了 —— 那样改 KR 正文、插删目标都不会让关联跑偏。
 * 这个脚本只是把"文档里的关联"与"CSV 里的故事"对一遍，看有没有对不上的。
 *
 * KR 行尾的另一种标记（`#1`，指向 Gitea issue）也在这儿报一下 —— 它指向
 * Gitea，不在 CSV 里，所以不算"坏标识"，只是列出来让人知道有哪些。
 */

import fs from 'node:fs';
import { config } from '../server/config.ts';
import { parseMarkdown } from '../server/domain/parser.ts';
import { parseUserStories } from '../shared/userStoryCsv.ts';
import { parseUsIds, parseIssueNumbers } from '../shared/links.ts';

const tree = parseMarkdown(fs.readFileSync(config.mdPath, 'utf-8'));

if (!fs.existsSync(config.usCsvPath)) {
  console.error(`找不到 ${config.usCsvPath}`);
  process.exit(1);
}
const { stories, errors } = parseUserStories(fs.readFileSync(config.usCsvPath, 'utf-8'));
for (const e of errors) console.log(`  CSV：${e}`);

/** 文档里引用的所有标识 → 挂在哪些 KR 上 */
const used = new Map<string, string[]>();
/** 文档里引用的所有 issue 编号 → 挂在哪些 KR 上 */
const usedIssues = new Map<number, string[]>();
for (const node of Object.values(tree.nodes)) {
  for (const kr of node.krs) {
    for (const id of parseUsIds(kr.linkRaw)) {
      const list = used.get(id) ?? [];
      list.push(`${node.displayId}-KR${kr.index}`);
      used.set(id, list);
    }
    for (const no of parseIssueNumbers(kr.linkRaw)) {
      const list = usedIssues.get(no) ?? [];
      list.push(`${node.displayId}-KR${kr.index}`);
      usedIssues.set(no, list);
    }
  }
}

const unknownIds = [...used.keys()].filter((id) => !stories[id]);
const unlinked = Object.values(stories).filter((s) => !used.has(s.id));

console.log(`\n用户故事 ${Object.keys(stories).length} 条：已关联 ${used.size}，未关联 ${unlinked.length}`);
console.log(`文档里引用了 ${used.size} 个标识，分布在 ${new Set([...used.values()].map((v) => v[0])).size} 条 KR 上`);

if (usedIssues.size > 0) {
  console.log(`\nGitea issue ${usedIssues.size} 个：`);
  for (const [no, krs] of [...usedIssues].sort((a, b) => a[0] - b[0])) {
    console.log(`  #${no}  ← ${krs.join(' ')}`);
  }
}

if (unknownIds.length > 0) {
  console.log(`\n⚠ 文档里引用了 ${unknownIds.length} 个 CSV 里没有的标识：`);
  for (const id of unknownIds) console.log(`  ${id}  ← ${used.get(id)!.join(' ')}`);
}

if (unlinked.length > 0) {
  console.log(`\n未关联（${unlinked.length} 条）：`);
  for (const s of unlinked) console.log(`  ${s.id}  ${s.title.slice(0, 46)}`);
}

// CSV 里没有的标识是硬错误（链接指不到东西）；未关联不是（本来就该有一部分没挂）
process.exit(unknownIds.length > 0 ? 1 : 0);
