/**
 * 用户故事 CSV 解析（用户故事系统导出）。
 *
 * **为什么不能用 split('\n')**：这份文件实测带 UTF-8 BOM、行尾是 CRLF，
 * 而且有 7 个字段是引号包裹的、里面含逗号，2 处还含**换行**（比如 ABC-1251
 * 把一整段 `ros2 service call` 的输出塞进了描述）。按行切必然把一行劈成两半，
 * 而且劈出来的后半段列数对不上 —— 表现为"少了几条用户故事"，很难查。
 *
 * 所以这里按 RFC 4180 的子集手写一个状态机。不引第三方依赖是跟着本项目的
 * 取舍走（`utils/highlight.ts` 也没引 fuse.js，理由就写在文件头）。
 */

import type { UserStory } from './types.ts';

/** 用户故事系统导出里的列名（只要这几列，34 列里其余对本功能没有意义） */
const COL = {
  id: '标识',
  title: '标题',
  tags: '标签',
  status: '状态',
  assignee: '指派给',
} as const;

/** 标签字段的分隔符：`Pro1.2; 算法`、`L_Hand; 下位机` */
const TAG_SPLIT = /[;；,，]/;

/**
 * 解析成「行 → 字段数组」。处理 BOM、CRLF/LF/CR、引号转义（`""`）、
 * 以及引号里的换行（那是字段内容，不是记录分隔符）。
 */
function parseRows(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];

    if (inQuotes) {
      if (c === '"') {
        // 两个连续的引号 = 一个字面引号
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }

    if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && src[i + 1] === '\n') i++; // CRLF 当一个换行
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  // 收尾：最后一行后面通常还有换行符，没有的话这里补上
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** `张三10000002` → `张三`（账号对界面没用） */
function stripStaffNo(raw: string): string | undefined {
  const v = raw.replace(/\d+$/, '').trim();
  return v === '' ? undefined : v;
}

export interface CsvResult {
  /** 键为 US 标识 */
  stories: Record<string, UserStory>;
  errors: string[];
}

/**
 * 解析用户故事 CSV。
 *
 * 列数对不上的行会被**跳过并记一条 error**，不静默丢 —— 少了几条用户故事
 * 而没人知道，是最难查的一类问题。
 */
export function parseUserStories(text: string): CsvResult {
  const rows = parseRows(text).filter((r) => !(r.length === 1 && r[0].trim() === ''));
  const errors: string[] = [];
  const stories: Record<string, UserStory> = {};
  if (rows.length === 0) {
    return { stories, errors: ['CSV 是空的'] };
  }

  const header = rows[0].map((h) => h.trim());
  const col = {
    id: header.indexOf(COL.id),
    title: header.indexOf(COL.title),
    tags: header.indexOf(COL.tags),
    status: header.indexOf(COL.status),
    assignee: header.indexOf(COL.assignee),
  };
  if (col.id < 0 || col.title < 0) {
    return { stories, errors: [`CSV 缺少必需列「${COL.id}」或「${COL.title}」，实际表头：${header.join('/')}`] };
  }

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.length !== header.length) {
      errors.push(`第 ${i + 1} 行有 ${r.length} 列，表头是 ${header.length} 列，已跳过`);
      continue;
    }
    const id = (r[col.id] ?? '').trim();
    if (!id) continue; // 全空行，忽略（不算错误）
    if (stories[id]) errors.push(`第 ${i + 1} 行标识重复：${id}，后者被忽略`);
    stories[id] = {
      id,
      title: (r[col.title] ?? '').trim(),
      status: col.status >= 0 ? (r[col.status] ?? '').trim() : '',
      assignee: col.assignee >= 0 ? stripStaffNo(r[col.assignee] ?? '') : undefined,
      tags:
        col.tags >= 0
          ? (r[col.tags] ?? '')
              .split(TAG_SPLIT)
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
    };
  }
  return { stories, errors };
}