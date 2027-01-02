/**
 * 直播 / 回放共用的常驻弹幕流引擎与展开检索面板纯逻辑（对齐上游 use-danmaku-overlay.ts / use-danmaku-expanded-window.ts）。
 */
import {
  splitDanmakuContent,
  type DanmakuSegment,
  type LiveDanmakuEmoteMap,
  type PocketEntryBanner,
  type PocketSenderDecorations,
} from "./live-danmaku";

export type DanmakuAuthorTone = "gift" | "system";

export interface DanmakuOverlayEntry {
  seconds: number;
  content: string;
  username: string;
  emots?: LiveDanmakuEmoteMap;
}

export interface DanmakuOverlayItem {
  id: number;
  content: string;
  username: string;
  tone?: DanmakuAuthorTone;
  level?: number;
  isSelf?: boolean;
  seconds?: number;
  receivedAt?: number;
  avatar?: string;
  entry?: PocketEntryBanner;
  decorations?: PocketSenderDecorations;
  segments: DanmakuSegment[];
}

export interface ExpandedDanmakuEntry {
  id?: number;
  content: string;
  username: string;
  seconds?: number;
  receivedAt?: number;
  tone?: DanmakuAuthorTone;
  level?: number;
  isSelf?: boolean;
  avatar?: string;
  entry?: PocketEntryBanner;
  decorations?: PocketSenderDecorations;
}

/** 弹幕贴底时的常规保留条数（直播与录播共用） */
export const LIVE_DANMAKU_MAX_ITEMS = 200;
/** 用户上翻回看历史期间暂缓常规裁剪，仅以此硬上限防止极端洪峰失控 */
export const LIVE_DANMAKU_HARD_MAX_ITEMS = 500;
/** 直播展开历史/检索面板的独立有界缓冲上限 */
export const LIVE_DANMAKU_HISTORY_MAX_ITEMS = 3000;
/** 离开底部后无操作自动回底的延迟（毫秒） */
export const LIVE_DANMAKU_AUTO_RETURN_MS = 10_000;
/** 打开面板时锚点行的闪烁时长（毫秒） */
export const DANMAKU_CURRENT_FLASH_MS = 1200;

/** 二分查找第一条 seconds >= target 的弹幕下标 */
export function findBarrageIndex(entries: ReadonlyArray<{ seconds: number }>, target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (entries[mid].seconds < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

function findAfterBarrageIndex(entries: ReadonlyArray<{ seconds: number }>, target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (entries[mid].seconds <= target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** 单行估高：上下内边距 10px + 每行约 18px；超过约一行宽度的文本按每 20 字折一行（封顶八行） */
export function estimateDanmakuRowHeight(item: { content: string; username: string }): number {
  const chars = item.content.length + Math.min(item.username.length, 10);
  const lines = chars <= 20 ? 1 : Math.min(8, 1 + Math.ceil((chars - 20) / 20));
  return lines * 18 + 10;
}

/** 已播出的最后一条下标（还没播到第一条时为 0；空表为 -1） */
export function resolveDanmakuAnchorIndex(entries: ReadonlyArray<{ seconds?: number }>, atTime: number): number {
  if (entries.length === 0) return -1;
  const timed = entries as ReadonlyArray<{ seconds: number }>;
  return Math.min(entries.length - 1, Math.max(0, findBarrageIndex(timed, atTime) - 1));
}

/** 录播进度分隔线所锚定的已播末条下标（搜索态 / 首尾无对比时返回 -1） */
export function computeVodProgressAnchorIndex(
  entries: ReadonlyArray<{ seconds: number }>,
  atTime: number,
  keyword = "",
): number {
  if (keyword.trim() !== "" || entries.length === 0) return -1;
  const firstAfter = findBarrageIndex(entries, atTime);
  return firstAfter > 0 && firstAfter < entries.length ? firstAfter - 1 : -1;
}

/** 展开面板关键词过滤（内容或用户名，忽略大小写与首尾空白） */
export function filterExpandedDanmakuEntries<T extends { content: string; username: string }>(
  entries: readonly T[],
  keyword: string,
): T[] {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return [...entries];
  return entries.filter((item) =>
    item.content.toLowerCase().includes(kw) || item.username.toLowerCase().includes(kw),
  );
}

/** 录播常驻弹幕流状态机（正序排列，[0] 最旧，末尾最新） */
export function createVodDanmakuOverlay(options: {
  getEntries: () => readonly DanmakuOverlayEntry[];
  canTrim?: () => boolean;
}) {
  const canTrim = options.canTrim ?? (() => true);
  let items: DanmakuOverlayItem[] = [];
  let cursor = 0;
  let nextId = 0;

  function collectRecent(
    entries: readonly DanmakuOverlayEntry[],
    from: number,
    end: number,
    limit: number,
  ): DanmakuOverlayItem[] {
    const collected: DanmakuOverlayEntry[] = [];
    for (let i = end - 1; i >= from && collected.length < limit; i--) {
      const entry = entries[i];
      if (entry.content) collected.push(entry);
    }
    collected.reverse();
    return collected.map((entry) => ({
      id: nextId++,
      content: entry.content,
      username: entry.username,
      seconds: entry.seconds,
      segments: splitDanmakuContent(entry.content, entry.emots),
    }));
  }

  function trim(): DanmakuOverlayItem[] {
    if (items.length > LIVE_DANMAKU_MAX_ITEMS) {
      items = items.slice(-LIVE_DANMAKU_MAX_ITEMS);
    }
    return items;
  }

  function advanceTo(time: number): DanmakuOverlayItem[] {
    const list = options.getEntries();
    if (cursor > list.length) cursor = list.length;
    if (cursor >= list.length || list[cursor].seconds > time) {
      if (canTrim()) trim();
      return items;
    }
    const end = findAfterBarrageIndex(list, time);
    if (end <= cursor) {
      if (canTrim()) trim();
      return items;
    }
    const limit = canTrim() ? LIVE_DANMAKU_MAX_ITEMS : LIVE_DANMAKU_HARD_MAX_ITEMS;
    const spawned = collectRecent(list, cursor, end, limit);
    cursor = end;
    if (spawned.length === 0) {
      if (canTrim()) trim();
      return items;
    }
    const next = [...items, ...spawned];
    items = next.length > limit ? next.slice(-limit) : next;
    return items;
  }

  function seekTo(time: number): DanmakuOverlayItem[] {
    const list = options.getEntries();
    const end = findAfterBarrageIndex(list, time);
    cursor = end;
    items = end > 0 ? collectRecent(list, 0, end, LIVE_DANMAKU_MAX_ITEMS) : [];
    return items;
  }

  function reset(): void {
    items = [];
    cursor = 0;
  }

  return {
    getItems: () => items,
    advanceTo,
    seekTo,
    trim,
    reset,
  };
}

export interface LiveDanmakuPushMeta {
  emots?: LiveDanmakuEmoteMap;
  tone?: DanmakuAuthorTone;
  level?: number;
  isSelf?: boolean;
  avatar?: string;
  entry?: PocketEntryBanner;
  decorations?: PocketSenderDecorations;
  receivedAt?: number;
}

/** 直播常驻弹幕流状态机（200/500 条显示流 + 3000 条本场历史检索缓冲） */
export function createLiveDanmakuOverlay(options: {
  canTrim?: () => boolean;
} = {}) {
  const MAX_PENDING = 300;
  const canTrim = options.canTrim ?? (() => true);
  let items: DanmakuOverlayItem[] = [];
  let history: DanmakuOverlayItem[] = [];
  let pending: Array<{
    content: string;
    username: string;
    showAt: number;
    meta?: LiveDanmakuPushMeta;
    segments: DanmakuSegment[];
  }> = [];
  let nextId = 0;

  function push(content: string, username: string, showAt: number, meta?: LiveDanmakuPushMeta): void {
    if (!content) return;
    pending.push({
      content,
      username,
      showAt,
      meta,
      segments: splitDanmakuContent(content, meta?.emots),
    });
    if (pending.length > MAX_PENDING) pending.shift();
  }

  function tick(time: number, nowMs = Date.now()): DanmakuOverlayItem[] {
    const spawned: DanmakuOverlayItem[] = [];
    if (pending.length > 0) {
      const due: typeof pending = [];
      const waiting: typeof pending = [];
      for (const item of pending) {
        (item.showAt <= time ? due : waiting).push(item);
      }
      pending = waiting;
      if (due.length > 0) {
        for (const item of due) {
          spawned.push({
            id: nextId++,
            content: item.content,
            username: item.username,
            tone: item.meta?.tone,
            level: item.meta?.level,
            isSelf: item.meta?.isSelf,
            receivedAt: item.meta?.receivedAt ?? nowMs,
            avatar: item.meta?.avatar,
            entry: item.meta?.entry,
            decorations: item.meta?.decorations,
            segments: item.segments,
          });
        }
        const limit = canTrim() ? LIVE_DANMAKU_MAX_ITEMS : LIVE_DANMAKU_HARD_MAX_ITEMS;
        const next = [...items, ...spawned];
        items = next.length > limit ? next.slice(-limit) : next;
        const nextHistory = [...history, ...spawned];
        history = nextHistory.length > LIVE_DANMAKU_HISTORY_MAX_ITEMS
          ? nextHistory.slice(-LIVE_DANMAKU_HISTORY_MAX_ITEMS)
          : nextHistory;
        return spawned;
      }
    }
    if (canTrim() && items.length > LIVE_DANMAKU_MAX_ITEMS) {
      items = items.slice(-LIVE_DANMAKU_MAX_ITEMS);
    }
    return spawned;
  }

  function pushImmediate(content: string, username: string, meta?: LiveDanmakuPushMeta): DanmakuOverlayItem | null {
    if (!content) return null;
    push(content, username, 0, meta);
    const spawned = tick(0, meta?.receivedAt ?? Date.now());
    return spawned[spawned.length - 1] ?? null;
  }

  function trim(): DanmakuOverlayItem[] {
    if (items.length > LIVE_DANMAKU_MAX_ITEMS) {
      items = items.slice(-LIVE_DANMAKU_MAX_ITEMS);
    }
    return items;
  }

  function reset(): void {
    pending = [];
    items = [];
    history = [];
  }

  return {
    getItems: () => items,
    getHistory: () => history,
    push,
    pushImmediate,
    tick,
    trim,
    reset,
  };
}
