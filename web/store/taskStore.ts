/**
 * 任务表的前端状态。
 *
 * 跟树 / 用户故事那两份目录**不一样**：那两份是"运行时去拉的只读快照"，
 * 任务表是**要写回本地数据**（优先级 / 难度 / 状态 / 备注都落在 SQLite 里）。
 * 所以这里不做浏览器缓存 —— 缓存一份在本地只会和库里的对不上。
 *
 * 排序 / 过滤不在这里做：那份数据就在内存里，页面自己排一遍比往 store 里
 * 塞一堆派生数组清楚（见 TaskListView.tsx）。
 *
 * **正文不在列表里**：列表只带摘要（`TaskSummary`），issue 正文按需取
 * （`GET /api/tasks/:number`），取回来放在 `bodies` 里缓存 —— 展开一条看
 * 一次就够了，没必要让上千条 issue 的正文跟着列表一起来。
 */

import { create } from 'zustand';
import type { PatchTaskBody, TaskMeta, TaskSummary } from '../../shared/tasks.ts';
import { ApiError } from '../api/client.ts';
import { tasksApi } from '../api/tasks.ts';

/** 后台同步完成后隔多久再取一次（毫秒） */
const SYNC_POLL_MS = 1200;
/** 最多轮询多少次 —— 后台同步卡住时不至于一直转 */
const MAX_SYNC_POLLS = 20;

/**
 * 「正文缓存的这一代」。
 *
 * 同步跑过就 +1：正在飞的取正文请求（拿到的是同步前的正文）回来时发现代数不对，
 * 就不写回缓存 —— 否则旧正文会把新正文盖掉。
 */
let bodyGeneration = 0;

/** 删掉一个键（用于清掉某条任务的正文错误） */
function omitKey<T>(obj: Record<number, T>, key: number): Record<number, T> {
  if (!(key in obj)) return obj;
  const next = { ...obj };
  delete next[key];
  return next;
}

interface TaskState {
  tasks: TaskSummary[];
  meta: TaskMeta | null;
  /** 正在取列表 / 同步 */
  loading: boolean;
  /** 正在改的编号（改的时候把那一行禁掉，免得连点两下发出两个 PATCH） */
  pending: number | null;
  /** 取列表失败的说法（改单条失败不写这儿 —— 那是 toast） */
  error: string | null;
  /** 取过一次了（视图来回切不用重复取，除非手动同步） */
  loaded: boolean;
  /** 已经取回正文的那些（键 = 任务编号；空串 = 确实没有正文） */
  bodies: Record<number, string>;
  /** 正在取正文的那些 */
  bodyLoading: Record<number, boolean>;
  /** 取正文失败的（编号 → 说法） */
  bodyErrors: Record<number, string>;

  /** `refresh` = 无视服务端缓存立刻问 Gitea（页面上的「同步」按钮） */
  load: (refresh?: boolean) => Promise<void>;
  /** 取一条任务的正文（展开详情时调）；已经在缓存里就什么都不做 */
  loadBody: (number: number, force?: boolean) => Promise<void>;
  /** 改一条任务的本地字段；失败抛出去给调用方弹 toast */
  patch: (number: number, body: PatchTaskBody) => Promise<void>;
}

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  meta: null,
  loading: false,
  pending: null,
  error: null,
  loaded: false,
  bodies: {},
  bodyLoading: {},
  bodyErrors: {},

  async load(refresh = false) {
    if (get().loading) return;
    set({ loading: true, error: null });
    try {
      const prevSyncedAt = get().meta?.lastSyncedAt ?? null;
      const { tasks, meta } = await tasksApi.list(refresh);
      // 正文可能随同步变了（同步回来的正文跟库里旧的不一样）：那次同步真跑过了
      // 才把缓存作废 —— 平时取列表（后台同步轮询）不该把已经取到的正文再扔了。
      const synced = meta.lastSyncedAt !== prevSyncedAt;
      if (synced) {
        // 正文变了：缓存作废。**在途的请求也不算数了** —— 它拿到的是同步之前
        // 的正文，写回来就把新的盖掉了，所以把「这一代」标记作废（下面写缓存时
        // 会看这个标记）。
        bodyGeneration += 1;
      }
      set({
        tasks,
        meta,
        loaded: true,
        ...(synced ? { bodies: {}, bodyErrors: {}, bodyLoading: {} } : {}),
      });
      // 服务端在后台同步时：等它跑完自己再来取一次（页面不用手工点同步）。
      // 同步失败时服务端会歇一会儿不再重试（见 server/tasks/sync.ts 的退避），
      // 所以这里不用替它操心「别再问了」—— 只看「此刻还在不在同步」。
      if (meta.syncing) scheduleSyncPoll();
      else {
        syncPollCount = 0;
        if (syncPollTimer) {
          clearTimeout(syncPollTimer);
          syncPollTimer = null;
        }
      }
    } catch (err) {
      // 冷却中（429）：不是「没同步上」，是「刚同步过」—— 别弹成错误，
      // 按钮自己会在冷却期里置灰，这里只需要让页面不空转。
      if (refresh && err instanceof ApiError && err.isSyncCooldown) {
        set({ error: null, loaded: true });
        return;
      }
      set({ error: (err as Error).message, loaded: true });
    } finally {
      set({ loading: false });
    }
  },

  async loadBody(number, force = false) {
    const state = get();
    if (state.bodyLoading[number]) return;
    // 已经取过就不再来一次（正文不会自己变 —— 除非强制）
    if (!force && state.bodies[number] !== undefined) return;
    const generation = bodyGeneration;
    set((s) => ({ bodyLoading: { ...s.bodyLoading, [number]: true } }));
    try {
      const { task } = await tasksApi.get(number);
      // 同步在这期间跑过 → 这一份正文已经过期，不写回（让它重新取）
      if (generation !== bodyGeneration) return;
      set((s) => ({
        bodies: { ...s.bodies, [number]: task.body },
        bodyErrors: omitKey(s.bodyErrors, number),
      }));
    } catch (err) {
      if (generation !== bodyGeneration) return;
      set((s) => ({ bodyErrors: { ...s.bodyErrors, [number]: (err as Error).message } }));
    } finally {
      // 代次变了（中途同步过）：这一次的 loading 标记别动 ——
      // 那期间可能已经有一个新的请求在跑了，清掉它就乱了。
      if (generation === bodyGeneration) {
        set((s) => ({ bodyLoading: { ...s.bodyLoading, [number]: false } }));
      }
    }
  },

  async patch(number, body) {
    set({ pending: number });
    try {
      const { task, meta } = await tasksApi.patch(number, body);
      // 改完返回的是**完整**的一条（含正文）：摘要写回列表，正文进缓存
      const { body: text, ...summary } = task;
      // 服务端这次同步过（上次同步时间变了）→ 本地的正文缓存整体作废。
      // 不看这一眼的话：别的任务的旧正文会一直留在缓存里，展开时看到的是旧的。
      const prevSyncedAt = get().meta?.lastSyncedAt ?? null;
      const synced = meta.lastSyncedAt !== prevSyncedAt;
      if (synced) bodyGeneration += 1;
      set((s) => ({
        tasks: s.tasks.map((t) => (t.number === number ? summary : t)),
        bodies: { ...(synced ? {} : s.bodies), [number]: text },
        // 正文都拿到了，之前那条「没取到」的说法就该作废
        bodyErrors: synced ? {} : omitKey(s.bodyErrors, number),
        bodyLoading: synced ? {} : s.bodyLoading,
        meta,
      }));
      // 服务端那边还在后台同步 → 过一会儿再来取一次
      if (meta.syncing) scheduleSyncPoll();
    } finally {
      set({ pending: null });
    }
  },
}));

/* ---------------- 后台同步的轮询 ---------------- */

let syncPollTimer: ReturnType<typeof setTimeout> | null = null;
let syncPollCount = 0;

/** 后台同步还没跑完：过一会儿自己再取一次列表 */
function scheduleSyncPoll(): void {
  if (syncPollTimer || syncPollCount >= MAX_SYNC_POLLS) return;
  syncPollCount += 1;
  syncPollTimer = setTimeout(() => {
    syncPollTimer = null;
    void useTaskStore.getState().load();
  }, SYNC_POLL_MS);
}
