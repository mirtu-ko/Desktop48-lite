/** Pure helpers for the real public open-show schedule/replay page. */

import type {
  ShowDetail as ShowDetailDto,
  ShowFeed as ShowFeedDto,
  ShowItem,
  ShowPage as ShowPageDto,
  ShowStream,
} from "desktop48-native";

export type ShowRecord = ShowItem;
export type ShowFeed = ShowFeedDto;
export type ShowPage = ShowPageDto;
export type ShowDetail = ShowDetailDto;
export type ShowStreamRecord = ShowStream;
export type ShowListKind = "schedule" | "history";

/** 原版 Constants.GroupTabs：key 是传给 getOpenLiveList 的 groupId。 */
export const SHOW_GROUP_TABS: readonly { key: string; label: string; color: string }[] = [
  { key: "0", label: "全部", color: "" },
  { key: "10", label: "SNH48", color: "#8FD3F6" },
  { key: "11", label: "BEJ48", color: "#FE2472" },
  { key: "12", label: "GNZ48", color: "#ABCA14" },
  { key: "14", label: "CKG48", color: "#FFBA07" },
  { key: "21", label: "CGT48", color: "#D21217" },
];

export const SHOW_STATUS = { scheduled: 1, live: 2, ended: 4 } as const;

export function isShowLive(show: Pick<ShowRecord, "status">): boolean {
  return show.status === SHOW_STATUS.live;
}

/** 不可点击卡片的原因文案（可点击时为空）：与原版 showLockedHint 一致。 */
export function showLockedHint(
  show: Pick<ShowRecord, "status" | "startMs">,
  now: number = Date.now(),
): string {
  if (isShowLive(show)) return "";
  if (show.status === SHOW_STATUS.ended) return "已结束 · 暂无回放";
  return show.startMs > 0 && show.startMs <= now ? "尚未开始直播 · 请稍候" : "计划中 · 开播后观看";
}

/** 是否当天开演（本地时区自然日）。 */
export function isTodayShow(
  show: Pick<ShowRecord, "startMs">,
  nowMs: number = Date.now(),
): boolean {
  const start = new Date(show.startMs);
  const now = new Date(nowMs);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(now.getTime())) return false;
  return start.getFullYear() === now.getFullYear()
    && start.getMonth() === now.getMonth()
    && start.getDate() === now.getDate();
}

export function sortScheduleShows(items: readonly ShowRecord[]): ShowRecord[] {
  return [...items].sort((left, right) => left.startMs - right.startMs);
}

export function sortHistoryShows(items: readonly ShowRecord[]): ShowRecord[] {
  return [...items].sort((left, right) => right.startMs - left.startMs);
}

export function showPageNoMore(page: Pick<ShowPage, "next" | "items">): boolean {
  return !page.next || page.next === "0" || page.items.length === 0;
}

export interface ShowPageMerge {
  items: ShowRecord[];
  next: string;
  noMore: boolean;
}

/** 分页归一：单页内按原版排序，跨页按 liveId 去重追加，游标取原值（空回退 "0"）。 */
export function mergeShowPage(
  existing: readonly ShowRecord[],
  page: Pick<ShowPage, "items" | "next">,
  kind: ShowListKind,
  replace: boolean = false,
): ShowPageMerge {
  const sorted = kind === "history" ? sortHistoryShows(page.items) : sortScheduleShows(page.items);
  const base = replace ? [] : existing;
  const seen = new Set(base.map((item) => item.liveId));
  const fresh = sorted.filter((item) => !seen.has(item.liveId));
  const next = page.next || "0";
  return { items: [...base, ...fresh], next, noMore: next === "0" || page.items.length === 0 };
}

/** 历史卡片直接开回放浮窗；排期卡片只有进行中可开直播，其余只提示原因。 */
export function showCardAction(
  item: Pick<ShowRecord, "status">,
  list: ShowListKind,
): "live" | "playback" | "hint" {
  if (list === "history") return "playback";
  return isShowLive(item) ? "live" : "hint";
}

/** 直播页待机公演卡点击：待开演静默忽略，进行中直开浮窗，其余提示原因。 */
export function showPreviewClickAction(item: Pick<ShowRecord, "status">): "none" | "live" | "hint" {
  if (item.status === SHOW_STATUS.scheduled) return "none";
  return isShowLive(item) ? "live" : "hint";
}

export function shortTeamName(name: string): string {
  return name.replace("TEAM ", "");
}

/** 原版 Tools.colorVarStyle：API 返回不带 # 的六位色值。 */
export function showTeamColor(value: string): string {
  const raw = value.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw}` : "#7467c7";
}

/** 原版 ShowCard 的 dayjs 格式：MM月DD日 HH:mm。 */
export function formatShowCardTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间待定";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatShowTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间待定";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatShowShortTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间待定";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatPlayNum(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "暂无播放数据";
  if (value < 10000) return String(Math.floor(value));
  const text = (value / 10000).toFixed(1);
  return `${text.endsWith(".0") ? text.slice(0, -2) : text}W 次播放`;
}

export function showStatusLabel(status: number): string {
  if (status === 1) return "待开演";
  if (status === 2) return "进行中";
  if (status === 4) return "已结束 · 可回放";
  return `状态 ${status}`;
}

export function showStatusColor(status: number): string {
  if (status === 2) return "#e11d48";
  if (status === 4) return "#7467c7";
  return "#8e87a3";
}

export function primaryTeamColor(item: ShowRecord): string {
  return showTeamColor(item.teams[0]?.teamColor || "");
}

/**
 * 原版 open 回放选流：优先 streamType 3，其次 2，最后第一条可用的公开 HTTPS 流。
 * 只接受 HTTPS，避免把明文地址交给 UI 播放。
 */
export function preferredReplayStream(detail: ShowDetail | null): ShowStreamRecord | null {
  if (!detail || detail.status !== SHOW_STATUS.ended) return null;
  const streams = detail.replayStreams.filter((stream) => stream.url.startsWith("https://"));
  return streams.find((stream) => stream.streamType === 3)
    ?? streams.find((stream) => stream.streamType === 2)
    ?? streams[0]
    ?? null;
}

export interface ShowGridMetrics {
  columns: number;
  gap: number;
  minWidth: number;
  paddingX: number;
}

/** 对应原版 --space-page-x / --show-gap / --show-min 与 auto-fill 列数。 */
export function showGridMetrics(windowWidth: number): ShowGridMetrics {
  const width = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 1360;
  const paddingX = Math.min(32, Math.max(12, width * 0.01));
  const gap = Math.min(20, Math.max(15, width * 0.0143));
  const content = Math.max(0, width - paddingX * 2);
  const minWidth = Math.min(
    300,
    Math.max(Math.min(260, Math.max(230, width * 0.186)), (content - 3 * gap) / 4),
  );
  const columns = Math.max(1, Math.floor((content + gap) / (minWidth + gap)));
  return { columns, gap, minWidth, paddingX };
}

/** 原版 fluid()：按主窗口高度在 641–900 之间从 0 到 1，超过基准后允许继续长到 1.4。 */
export function showVerticalStep(windowHeight: number): number {
  const height = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 860;
  return Math.min(1.4, Math.max(0, (height - 641) / 259));
}

/** 原版 --card-body-pad：fluid(7,10) fluid(9,12)。 */
export function showCardPadding(windowHeight: number): { vertical: number; horizontal: number } {
  const step = showVerticalStep(windowHeight);
  return { vertical: 7 + 3 * step, horizontal: 9 + 3 * step };
}

/** 原版 --tabbar-offset-top：fluid(50,64)。 */
export function showTabbarOffsetTop(windowHeight: number): number {
  return 50 + 14 * showVerticalStep(windowHeight);
}

/** 原版 --float-top：fluid(10,12)。 */
export function showFloatTop(windowHeight: number): number {
  return 10 + 2 * showVerticalStep(windowHeight);
}
