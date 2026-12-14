/**
 * 用户故事 CSV 的运行时获取。
 *
 * **为什么在运行时拉，而不是构建时烤进去**：
 * CSV 每天都在变（用户故事系统导出），OKR.md 很少变。把它们绑在一起（树里带一份故事、
 * 构建时烤一份）等于让慢的那份被快的那份拖着走 —— 每更新一次 CSV 就要重新
 * 构建一次站点。
 *
 * 所以：树里只存 `#ABC-xxxx` 这样的标识，CSV 现场拉、查表、显示。
 * 服务器模式下由 /UserStory.csv 提供。
 *
 * 刷新靠**刷新页面**（F5）：CSV 一天才更新一次，自动轮询只是白耗流量；
 * 而且页面打开时的这一次取数走的是条件请求（`cache:'no-cache'`）——
 * 浏览器会带上 If-Modified-Since，服务器说"没变"就不重传这 175KB。
 *
 * **顶栏没有刷新按钮**，也不该有：这份 CSV 是从用户故事系统导出来的，导出要用户故事系统的
 * 权限，当前靠外部脚本导出——
 * 页面既没权限也做不了这件事，硬塞一个按钮只会让人点了没反应。
 */

import { parseUserStories } from '../../shared/userStoryCsv.ts';
import type { UserStory } from '../../shared/types.ts';
import { RUNTIME_BASE } from '../runtimeBase.ts';

/**
 * **CSV 不存在**（HTTP 404）—— 这不是错误，是「这台机器没这个功能」。
 *
 * 用户故事清单是可选的：没上传 CSV 的部署上，它就是不存在。
 * 这种情况**不报错、不提示、不占面板**；只有真的出了岔子
 * （网络挂了、HTTP 500、CSV 解析不出来）才算错误。
 */
export class UserStoriesMissingError extends Error {
  constructor(readonly url: string) {
    super(`没找到 ${url}`);
    this.name = 'UserStoriesMissingError';
  }
}

export interface UserStoriesResult {
  /** 键为 US 标识 */
  stories: Record<string, UserStory>;
  /** CSV 解析出来的问题（列数对不上之类），要让人看见，不能静默丢 */
  errors: string[];
  /**
   * CSV 自己的修改时间（HTTP 头 Last-Modified 的原值）。
   *
   * 服务器发的这个头带着"这份用户故事是哪天的" —— 页面靠它说清楚。
   *
   * 没有这个头就是 null（服务器没带、或者中间有代理把它去掉了）：
   * 页面那就少说一句话，不出错。
   */
  mtime: string | null;
}

/** CSV 的地址：跟 index.html 同目录，所以跟着 BASE_URL 走（挂在子路径下也对） */
export const USER_STORY_CSV_URL = `${RUNTIME_BASE}UserStory.csv`;

export async function fetchUserStories(url = USER_STORY_CSV_URL): Promise<UserStoriesResult> {
  let res: Response;
  try {
    // no-cache：每次都问服务器"我这份还是最新的吗"，服务器回 304 就不重传。
    // 比加时间戳冲掉缓存温和得多。
    res = await fetch(url, { cache: 'no-cache' });
  } catch (err) {
    throw new Error(`取不到 ${url}：${(err as Error).message}`);
  }
  if (res.status === 404) {
    // 没有这个文件 = 没装这个功能，不是故障
    throw new UserStoriesMissingError(url);
  }
  if (!res.ok) {
    throw new Error(`取 ${url} 失败：HTTP ${res.status}`);
  }
  const text = await res.text();
  const { stories, errors } = parseUserStories(text);
  if (Object.keys(stories).length === 0) {
    throw new Error(`${url} 里没解析出用户故事${errors.length ? '：' + errors[0] : ''}`);
  }
  return { stories, errors, mtime: res.headers.get('last-modified') };
}
