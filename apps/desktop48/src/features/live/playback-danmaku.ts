/**
 * 回放弹幕（历史弹幕）纯逻辑：解析主进程下载的 LRC 风格文本、时间格式与按播放进度取窗。
 *
 * 原文格式与旧版 `Tools.lyricsParse` 一致：`[HH:MM:SS]用户名\t内容`（也兼容 `[MM:SS.xx]`）。
 * 叠加显示窗口 6 秒、最多 30 条与旧版 `usePlaybackDanmaku` 的 `PLAYBACK_DISPLAY_SECONDS` /
 * `MAX_ITEMS` 对齐。
 */

export interface PlaybackDanmakuEntry {
  seconds: number;
  content: string;
  username: string;
}

/** 单条回放弹幕在画面上的展示时长（秒）。 */
export const PLAYBACK_DANMAKU_DISPLAY_SECONDS = 6;
/** 同时挂在画面上的气泡上限。 */
export const PLAYBACK_DANMAKU_MAX_VISIBLE = 30;

/** 解析 `[time]user\tcontent` 的时间段：支持 H:M:S、M:S（小数秒）与纯秒数。 */
export function parsePlaybackBarrageTime(text: string): number {
  const raw = text.trim();
  if (raw === "") return Number.NaN;
  const parts = raw.split(":");
  if (parts.length === 3) {
    const hours = Number(parts[0]);
    const minutes = Number(parts[1]);
    const seconds = Number(parts[2]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return Number.NaN;
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (parts.length === 2) {
    const minutes = Number(parts[0]);
    const seconds = Number(parts[1]);
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return Number.NaN;
    return minutes * 60 + seconds;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number.NaN;
}

/** 解析回放弹幕原文；空内容、坏时间与无 `]` 的行丢弃，结果按时间升序稳定排序。 */
export function parsePlaybackBarrage(raw: string): PlaybackDanmakuEntry[] {
  if (typeof raw !== "string" || raw === "") return [];
  const entries: PlaybackDanmakuEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("[")) continue;
    const close = line.indexOf("]");
    if (close <= 1) continue;
    const seconds = parsePlaybackBarrageTime(line.slice(1, close));
    if (!Number.isFinite(seconds) || seconds < 0) continue;
    const rest = line.slice(close + 1);
    const tab = rest.indexOf("\t");
    const username = (tab >= 0 ? rest.slice(0, tab) : rest).trim();
    const content = (tab >= 0 ? rest.slice(tab + 1) : "").trim();
    if (content === "") continue;
    entries.push({ seconds, content, username });
  }
  entries.sort((a, b) => a.seconds - b.seconds);
  return entries;
}

/** 取当前播放时刻仍在展示窗口内的弹幕：最新在前（与旧版叠加层数组顺序一致）。 */
export function activePlaybackDanmaku(
  entries: readonly PlaybackDanmakuEntry[],
  time: number,
  displaySeconds: number = PLAYBACK_DANMAKU_DISPLAY_SECONDS,
  limit: number = PLAYBACK_DANMAKU_MAX_VISIBLE,
): PlaybackDanmakuEntry[] {
  if (!Number.isFinite(time)) return [];
  const min = time - displaySeconds;
  const result: PlaybackDanmakuEntry[] = [];
  for (let index = entries.length - 1; index >= 0 && result.length < limit; index--) {
    const entry = entries[index];
    if (entry.seconds > time) continue;
    if (entry.seconds < min) break;
    result.push(entry);
  }
  return result;
}

/** “全部弹幕”面板搜索：内容或用户名包含关键词（忽略大小写与首尾空白）。 */
export function filterPlaybackDanmaku(
  entries: readonly PlaybackDanmakuEntry[],
  keyword: string,
): PlaybackDanmakuEntry[] {
  const query = keyword.trim().toLowerCase();
  if (query === "") return [...entries];
  return entries.filter((entry) =>
    entry.content.toLowerCase().includes(query) || entry.username.toLowerCase().includes(query),
  );
}

/** 面板头部的开播时间：与旧版 `dayjs(startTime).format('YYYY-MM-DD HH:mm')` 同口径。 */
export function formatPlaybackDanmakuDate(startTimeMs: number): string {
  if (!Number.isFinite(startTimeMs) || startTimeMs <= 0) return "";
  const date = new Date(startTimeMs);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
