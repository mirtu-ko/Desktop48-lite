/** Pure view helpers for the real live-list migration slice. */

import type { LiveFeed as LiveFeedDto, LiveItem, ShowItem } from "desktop48-native";
import { mixHexColor, normalizeHexColor, rgbaColor } from "../members/member-view";
import { parsePlayerMessage, type PlayerMessage, type PlayerMessageParse } from "../../player/protocol";

export type LiveFilter = "all" | "video" | "radio" | "screen" | "followed";
export type LiveRecord = LiveItem;
export type LiveFeed = LiveFeedDto;

export interface LiveFilterOption {
  key: LiveFilter;
  label: string;
  count: number;
}

export interface LiveRow {
  key: string;
  items: LiveRecord[];
}

/** 回放页级联筛选：团体 / 队伍 / 成员三层，任一层都可单独选中。 */
export interface PlaybackFilterMemberNode {
  kind: "member";
  value: string;
  label: string;
  userId: number;
  pinyin: string;
  abbr: string;
  status: number;
}

export interface PlaybackFilterTeamNode {
  kind: "team";
  value: string;
  label: string;
  children: PlaybackFilterMemberNode[];
}

export interface PlaybackFilterGroupNode {
  kind: "group";
  value: string;
  label: string;
  children: PlaybackFilterTeamNode[];
}

export type PlaybackFilterNode =
  | PlaybackFilterGroupNode
  | PlaybackFilterTeamNode
  | PlaybackFilterMemberNode;

export interface PlaybackFilterSelection {
  kind: "group" | "team" | "member";
  /** 当前选中节点的值（团体 ID / 队伍 ID / 成员 ID）。 */
  value: string;
  /** 展示在右上角筛选胶囊上的名称。 */
  label: string;
  /** 级联完整路径，用于面板中高亮当前层级。 */
  path: string[];
}

export interface PlaybackFilterRequest {
  userId: string;
  teamId: string;
  groupId: string;
}

export interface PlaybackFilterSearchHit {
  kind: "group" | "team" | "member";
  value: string;
  label: string;
  path: string[];
  pathLabels: string[];
}

function playbackFilterMemberLabel(member: { name?: string }): string {
  return (member.name || "").trim();
}

function playbackFilterText(value: string): string {
  return value.trim().toLowerCase();
}

/** 上游 starInfo / allmembers 的 abbr / pinyin 偶有脏值，沿用原版 `MEMBER_FIXES` 精确覆盖。 */
const PLAYBACK_FILTER_MEMBER_FIXES: Record<number, { abbr?: string; pinyin?: string }> = {
  1544: { abbr: "ljr" },
  6745: { abbr: "ymj" },
  63575: { abbr: "yjy" },
  327563: { abbr: "cnx" },
  399673: { abbr: "zxw" },
  417324: { abbr: "wqn", pinyin: "Wang QianNuo" },
  614734: { abbr: "rw" },
  614736: { abbr: "twr" },
  614750: { abbr: "lyh", pinyin: "Liu YiHan" },
  677403: { abbr: "zx", pinyin: "Zhang Xi" },
  711726: { abbr: "gwr" },
  64422010: { abbr: "xzy" },
  89653513: { abbr: "tsh" },
  135463881: { abbr: "yqy" },
  149356896: { abbr: "sy" },
  149356897: { abbr: "qkm" },
  161808451: { abbr: "zxt" },
  161808452: { abbr: "zxy" },
  167444520: { abbr: "yxg", pinyin: "Yu XiGuo" },
  184156252: { abbr: "lyz", pinyin: "Liang YunZhao" },
  407132: { abbr: "ln" },
  58785983: { abbr: "lty", pinyin: "Lu TingYu" },
};

function playbackFilterLabelMatches(label: string, searchText: string): boolean {
  return playbackFilterText(label).includes(searchText);
}

/** 原版 `memberOptionMatches`：姓名 / 拼音（带空格与连写）/ 缩写任一包含关键词，不匹配昵称。 */
function playbackFilterMemberMatches(member: PlaybackFilterMemberNode, searchText: string): boolean {
  const label = playbackFilterText(member.label);
  const pinyin = member.pinyin.replace(/\s+/g, "").toLowerCase();
  const abbr = member.abbr.replace(/\s+/g, "").toLowerCase();
  const compactQuery = searchText.replace(/\s+/g, "");
  return (label !== "" && label.includes(searchText))
    || (pinyin !== "" && (pinyin.includes(searchText) || (compactQuery !== "" && pinyin.includes(compactQuery))))
    || (abbr !== "" && abbr.includes(searchText));
}

export interface PlaybackFilterMemberInput {
  userId: number;
  name?: string;
  /** 原版级联只展示 realName；保留昵称字段仅为兼容真实快照类型，不参与显示/检索。 */
  stageName?: string;
  pinyin?: string;
  abbr?: string;
  group: string;
  team: string;
  groupId: number;
  teamId: number;
  status: number;
}

/**
 * 由真实成员快照派生级联选项（原版 `memberOption`）。
 * 保持成员原有团体/队伍顺序；同一队伍内按原版规则把在团成员（status=1）排前。
 */
export function buildPlaybackFilterTree(
  members: readonly PlaybackFilterMemberInput[],
): PlaybackFilterGroupNode[] {
  const groups: PlaybackFilterGroupNode[] = [];
  const groupIndex = new Map<string, { node: PlaybackFilterGroupNode; teams: Map<string, PlaybackFilterTeamNode> }>();

  for (const member of members) {
    if (!Number.isFinite(member.userId) || member.userId <= 0) continue;
    const groupLabel = (member.group || "").trim() || "未分组";
    const groupValue = member.groupId > 0 ? String(member.groupId) : "";
    const groupKey = groupValue !== "" ? `id:${groupValue}` : `name:${groupLabel}`;
    let group = groupIndex.get(groupKey);
    if (!group) {
      const node: PlaybackFilterGroupNode = { kind: "group", value: groupValue, label: groupLabel, children: [] };
      group = { node, teams: new Map<string, PlaybackFilterTeamNode>() };
      groupIndex.set(groupKey, group);
      groups.push(node);
    } else if (group.node.value === "" && groupValue !== "") {
      group.node.value = groupValue;
    }

    const teamLabel = (member.team || "").trim() || "未分队";
    const teamValue = member.teamId > 0 ? String(member.teamId) : "";
    const teamKey = teamValue !== "" ? `id:${teamValue}` : `name:${teamLabel}`;
    let team = group.teams.get(teamKey);
    if (!team) {
      team = { kind: "team", value: teamValue, label: teamLabel, children: [] };
      group.teams.set(teamKey, team);
      group.node.children.push(team);
    } else if (team.value === "" && teamValue !== "") {
      team.value = teamValue;
    }

    const fix = PLAYBACK_FILTER_MEMBER_FIXES[member.userId];
    team.children.push({
      kind: "member",
      value: String(member.userId),
      label: playbackFilterMemberLabel(member) || `成员 ${member.userId}`,
      userId: member.userId,
      pinyin: (fix?.pinyin || member.pinyin || "").trim(),
      abbr: (fix?.abbr || member.abbr || "").trim().toLowerCase(),
      status: member.status,
    });
  }

  for (const group of groups) {
    for (const team of group.children) {
      // 稳定排序：在团成员在前，其余保持原相对顺序（原版 sortMembersByStatus）。
      team.children = team.children
        .map((member, index) => ({ member, index }))
        .sort((a, b) =>
          Number(b.member.status === 1) - Number(a.member.status === 1) || a.index - b.index,
        )
        .map((entry) => entry.member);
    }
  }
  return groups;
}

/** 原版右上角筛选器只发送被选中层级的 ID，其余层级保持 `"0"`。 */
export function playbackFilterRequest(selection: PlaybackFilterSelection | null): PlaybackFilterRequest {
  const request: PlaybackFilterRequest = { userId: "0", teamId: "0", groupId: "0" };
  if (!selection || !selection.value.trim()) return request;
  if (selection.kind === "member") request.userId = selection.value;
  else if (selection.kind === "team") request.teamId = selection.value;
  else request.groupId = selection.value;
  return request;
}

/** 原版右上角筛选器只发送被选中层级的 ID，其余层级保持 `"0"`。 */
export function playbackFilterKey(selection: Pick<PlaybackFilterSelection, "kind" | "value">): string {
  return `${selection.kind}:${selection.value}`;
}

/** Combobox 选项：空查询时按树的层级顺序展开，查询时按原版级联搜索口径过滤。 */
export function playbackFilterOptions(
  tree: readonly PlaybackFilterGroupNode[],
  query: string,
): PlaybackFilterSearchHit[] {
  const searchText = playbackFilterText(query);
  const hits: PlaybackFilterSearchHit[] = [];
  const pushGroup = (group: PlaybackFilterGroupNode) => {
    if (group.value === "" || (searchText !== "" && !playbackFilterLabelMatches(group.label, searchText))) return;
    hits.push({
      kind: "group",
      value: group.value,
      label: group.label,
      path: [group.value],
      pathLabels: [group.label],
    });
  };
  const pushTeam = (group: PlaybackFilterGroupNode, team: PlaybackFilterTeamNode) => {
    if (team.value === "" || (searchText !== "" && !playbackFilterLabelMatches(team.label, searchText))) return;
    hits.push({
      kind: "team",
      value: team.value,
      label: team.label,
      path: [group.value, team.value],
      pathLabels: [group.label, team.label],
    });
  };
  for (const group of tree) {
    pushGroup(group);
    for (const team of group.children) {
      pushTeam(group, team);
      for (const member of team.children) {
        if (member.value === "" || (searchText !== "" && !playbackFilterMemberMatches(member, searchText))) continue;
        hits.push({
          kind: "member",
          value: member.value,
          label: member.label,
          path: [group.value, team.value, member.value],
          pathLabels: [group.label, team.label, member.label],
        });
      }
    }
  }
  return hits;
}

/** 级联搜索：按节点名/成员姓名/拼音/缩写匹配，返回带完整路径的扁平行。 */
export function searchPlaybackFilterTree(
  tree: readonly PlaybackFilterGroupNode[],
  query: string,
): PlaybackFilterSearchHit[] {
  if (playbackFilterText(query) === "") return [];
  return playbackFilterOptions(tree, query);
}

export const LIVE_FILTERS: readonly { key: LiveFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "video", label: "视频直播" },
  { key: "radio", label: "电台" },
  { key: "screen", label: "录屏" },
  { key: "followed", label: "已关注" },
];

/** 原版 `.team-badge` 的默认色：成员没有队色时使用，不按团体色兜底。 */
export const LIVE_TEAM_BADGE_FALLBACK = "#71717a";

export interface LiveTeamBadge {
  label: string;
  color: string;
  /** 原版 color-mix(in srgb, var(--tb-color) 74%, #fff)。 */
  gradientFrom: string;
  /** 原版 color-mix(in srgb, var(--tb-color) 50%, transparent)。 */
  shadowColor: string;
}

/**
 * 直播/回放卡队伍徽章：沿用原版 LiveItem 的 `member.teamName / member.teamColor`，
 * 队色来自成员档案（裸 hex 或 #hex），无队色回退 `.team-badge` 默认灰。
 */
export function liveTeamBadge(
  member?: { team?: string | null; teamColor?: string | null } | null,
): LiveTeamBadge | null {
  const label = (member?.team || "").replace(/^TEAM\s+/i, "").trim();
  if (!label) return null;
  const color = normalizeHexColor(member?.teamColor || "", LIVE_TEAM_BADGE_FALLBACK);
  return {
    label,
    color,
    gradientFrom: mixHexColor(color, "#ffffff", 0.74),
    shadowColor: rgbaColor(color, 0.5),
  };
}

export function liveBadgeLabel(item: LiveRecord): string {
  if (item.liveType === 1) return item.liveMode === 1 ? "录屏" : "视频";
  return "电台";
}

export function liveBadgeColor(item: LiveRecord): string {
  if (item.liveType === 1) return item.liveMode === 1 ? "#8846c9" : "#f43f5e";
  return "#10b981";
}

export function formatOnlineCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value < 10000) return String(Math.floor(value));
  const text = (value / 10000).toFixed(1);
  return `${text.endsWith(".0") ? text.slice(0, -2) : text}W`;
}

export function formatLiveClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 原版 LiveItem 正式列表的完整时间戳 `YYYY-MM-DD HH:mm:ss`。 */
export function formatLiveTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 原版 LiveItem `dateMode="relative"`（直播页空态回放推荐）：
 * 今天/昨天/一周内按相对时间展示，更早或落在未来时回退绝对日期。
 */
export function formatLiveRelativeDate(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const current = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diffDays = Math.round((startOfDay(current) - startOfDay(date)) / 86_400_000);
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (diffDays < 0) return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (diffDays === 0) return `今天 ${clock}`;
  if (diffDays === 1) return `昨天 ${clock}`;
  if (diffDays < 7) return `${diffDays} 天前 ${clock}`;
  return date.getFullYear() === current.getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

export function formatFetchedClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 空列表待机时与原版一致，每 120 秒自动检查一次真实开播。 */
export const LIVE_IDLE_REFRESH_MS = 120000;

/** 直播列表非空且页面可见时，与原版 live-status store 一致每 180 秒自动刷新一次开播列表。 */
export const LIVE_STATUS_POLL_MS = 180000;

/** 游客在线人数补拉间隔（原版 useOnlinePoll：未登录拿不到 LIVEUPDATE，90 秒补拉一次详情）。 */
export const LIVE_ONLINE_POLL_MS = 90000;

/** 上游 duration 已是展示字符串（例如 `2:02:05`），只做去空与防换行，不二次格式化。 */
export function liveDurationLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

/** 待机监控已等待时间，供空态灵动岛与等待卡片同时展示。 */
export function formatIdleWait(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 秒";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

export function followedUserIdSet(
  members: readonly { userId: number; followed: boolean }[],
): Set<number> {
  return new Set(members.filter((member) => member.followed).map((member) => member.userId));
}

/** 原版直播页：少于 10 场且不是只看关注时，在列表尾部追加进行中公演。 */
export const LIVE_SHOWS_THRESHOLD = 10;
export const MAX_ONGOING_SHOWS = 4;
export const MAX_PREVIEW_SHOWS = 4;
export const MAX_PREVIEW_PLAYBACKS = 5;

export function isOngoingShow(show: ShowItem): boolean {
  return show.status === 2;
}

export function isTodayShow(show: ShowItem, nowMs: number = Date.now()): boolean {
  const start = new Date(show.startMs);
  const now = new Date(nowMs);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(now.getTime())) return false;
  return start.getFullYear() === now.getFullYear()
    && start.getMonth() === now.getMonth()
    && start.getDate() === now.getDate();
}

function byStartMs(a: ShowItem, b: ShowItem): number {
  const left = Number.isFinite(a.startMs) ? a.startMs : 0;
  const right = Number.isFinite(b.startMs) ? b.startMs : 0;
  return left - right;
}

/** 进行中的公开公演，按开演时间升序保留前 4 场。 */
export function ongoingShows(
  shows: readonly ShowItem[],
  limit: number = MAX_ONGOING_SHOWS,
): ShowItem[] {
  const max = Math.max(0, Math.floor(limit));
  return shows.filter(isOngoingShow).sort(byStartMs).slice(0, max);
}

export function shouldShowOngoingShowsInList(liveCount: number, onlyFollowed: boolean): boolean {
  return liveCount > 0 && liveCount < LIVE_SHOWS_THRESHOLD && !onlyFollowed;
}

/** 空态公演预告：今日排期优先，否则取近期；最多 4 场。 */
export function previewShows(
  shows: readonly ShowItem[],
  nowMs: number = Date.now(),
): ShowItem[] {
  const sorted = [...shows].sort(byStartMs);
  const today = sorted.filter((show) => isTodayShow(show, nowMs));
  return (today.length > 0 ? today : sorted).slice(0, MAX_PREVIEW_SHOWS);
}

export function previewShowsTitle(
  shows: readonly ShowItem[],
  nowMs: number = Date.now(),
): string {
  const todayCount = shows.filter((show) => isTodayShow(show, nowMs)).length;
  return todayCount > 0 ? `今晚公演 · ${todayCount} 场` : "近期公演";
}

/** 空态回放推荐：关注成员优先，其次全站最新，去重后最多 5 条。 */
export function previewPlaybacks(
  playbacks: readonly LiveRecord[],
  followedIds: ReadonlySet<number>,
  limit: number = MAX_PREVIEW_PLAYBACKS,
): LiveRecord[] {
  const seen = new Set<string>();
  const picked: LiveRecord[] = [];
  const max = Math.max(0, Math.floor(limit));
  const consider = (item: LiveRecord) => {
    if (picked.length >= max || seen.has(item.liveId)) return;
    seen.add(item.liveId);
    picked.push(item);
  };
  const sorted = [...playbacks].sort((a, b) => b.ctimeMs - a.ctimeMs);
  sorted.filter((item) => followedIds.has(Number(item.userId))).forEach(consider);
  sorted.forEach(consider);
  return picked;
}

export function previewPlaybacksTitle(
  playbacks: readonly LiveRecord[],
  followedIds: ReadonlySet<number>,
): string {
  return previewPlaybacks(playbacks, followedIds).some((item) => followedIds.has(Number(item.userId)))
    ? "看看回放 · 你关注的成员"
    : "看看回放";
}

/** Whether a cursor returned by the paged real live-list API asks for another page. */
export function hasMoreLivePage(next: string | null | undefined): boolean {
  if (typeof next !== "string") return false;
  const cursor = next.trim();
  return cursor !== "" && cursor !== "0";
}

/** Append one real API page to the currently loaded feed, deduping by liveId. */
export function mergeLiveFeed(
  current: LiveFeed | null,
  page: LiveFeed,
): LiveFeed {
  if (current === null) {
    return {
      ...page,
      items: [...page.items],
      next: page.next.trim() || "0",
    };
  }
  const seen = new Set(current.items.map((item) => item.liveId));
  const appended = page.items.filter((item) => {
    if (seen.has(item.liveId)) return false;
    seen.add(item.liveId);
    return true;
  });
  const next = page.next.trim();
  return {
    items: [...current.items, ...appended],
    videoLiveCount: current.videoLiveCount + page.videoLiveCount,
    screenLiveCount: current.screenLiveCount + page.screenLiveCount,
    radioCount: current.radioCount + page.radioCount,
    onlineTotal: current.onlineTotal + page.onlineTotal,
    fetchedAtMs: current.fetchedAtMs || page.fetchedAtMs,
    next: next || "0",
  };
}

/** Scroll-event payload subset used to trigger loading the next page near the bottom. */
export interface LiveScrollMetrics {
  offset: { y: number };
  contentSize: { height: number };
  size: { height: number };
}

/** True when the viewport is within `threshold` px of the end of the loaded list. */
export function isNearLiveListBottom(
  event: LiveScrollMetrics,
  threshold: number = 240,
): boolean {
  const offset = Number.isFinite(event.offset.y) ? event.offset.y : 0;
  const contentHeight = Number.isFinite(event.contentSize.height)
    ? event.contentSize.height
    : 0;
  const viewportHeight = Number.isFinite(event.size.height) ? event.size.height : 0;
  if (contentHeight <= 0 || viewportHeight <= 0) return false;
  // Short lists are already at the end; allow the caller to fetch one more page
  // so a tall window does not get stuck with only a partly filled viewport.
  if (contentHeight <= viewportHeight) return true;
  return offset + viewportHeight >= contentHeight - Math.max(0, threshold);
}

export function liveListFooter(
  onlyFollowed: boolean,
  followedCount: number,
  isPlayback: boolean = false,
): string {
  const suffix = isPlayback ? "回放" : "直播";
  if (onlyFollowed) {
    const count = Number.isFinite(followedCount) ? Math.max(0, Math.floor(followedCount)) : 0;
    return `已筛选 · 仅显示关注的 ${count} 个${suffix}`;
  }
  return isPlayback ? "没有更多回放了" : "没有更多直播了";
}

/** 浮窗内本场已播放时长（暂停不计），和原版播放分析不同，用于界面提示。 */
export function formatWatchDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "00:00";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function filterLiveItems(
  items: readonly LiveRecord[],
  filter: LiveFilter,
  followedIds: ReadonlySet<number>,
): LiveRecord[] {
  const filtered = items.filter((item) => {
    if (filter === "video") return item.liveType === 1 && item.liveMode !== 1;
    if (filter === "screen") return item.liveType === 1 && item.liveMode === 1;
    if (filter === "radio") return item.liveType === 2;
    if (filter === "followed") return followedIds.has(Number(item.userId));
    return true;
  });
  // 原版先按关注稳定置前，再应用“只看关注”等筛选；保持未关注项原有相对顺序。
  return filtered.sort((a, b) =>
    Number(followedIds.has(Number(b.userId))) - Number(followedIds.has(Number(a.userId))),
  );
}

export function liveFilterOptions(
  items: readonly LiveRecord[],
  followedIds: ReadonlySet<number>,
): LiveFilterOption[] {
  return LIVE_FILTERS.map((entry) => ({
    ...entry,
    count: filterLiveItems(items, entry.key, followedIds).length,
  }));
}

/** Stable three-card rows for the recycling NSH `List`. */
export function liveRows(items: readonly LiveRecord[], columns: number = 3): LiveRow[] {
  const rows: LiveRow[] = [];
  const size = Math.max(1, Math.floor(columns));
  for (let index = 0; index < items.length; index += size) {
    const slice = items.slice(index, index + size);
    rows.push({ key: slice.map((item) => item.liveId).join("|"), items: slice });
  }
  return rows;
}

/** 每行尾部要补的占位卡数量，必须按当前实际列数计算而不是固定 5 列。 */
export function liveRowFillerCount(rowItemCount: number, columns: number): number {
  const size = Math.max(1, Math.floor(columns));
  return Math.max(0, size - Math.max(0, Math.floor(rowItemCount)));
}

/** 每个 liveId 一个稳定窗口 id；重复打开同一路直播时由 `Window.open` 聚焦复用。 */
export const LIVE_FLOAT_WINDOW_PREFIX = "desktop48-live-float-";
export const LIVE_PLAYBACK_FLOAT_WINDOW_PREFIX = "desktop48-replay-float-";
export const LIVE_VIDEO_FLOAT_WINDOW_PREFIX = "desktop48-video-float-";

/** 原版最多同时打开 6 个独立播放窗（直播、回放与官方视频合计）。 */
export const LIVE_FLOAT_MAX_WINDOWS = 6;
export const LIVE_FLOAT_CASCADE_STEP = 28;
export const LIVE_FLOAT_EDGE_MARGIN = 24;
export const LIVE_FLOAT_BAR_HEIGHT = 34;
export const LIVE_FLOAT_BAR_WIDTH_START = 320;
export const LIVE_FLOAT_BAR_WIDTH_END = 1200;
export const LIVE_FLOAT_COMPACT_WIDTH = 420;

export type LiveFloatWindowKind = "live" | "playback" | "video";

export function liveFloatWindowId(liveId: string): string {
  const safe = String(liveId).trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `${LIVE_FLOAT_WINDOW_PREFIX}${safe || "unknown"}`;
}

/** 回放浮窗使用独立前缀，避免同一 liveId 的直播浮窗与回放浮窗互相覆盖。 */
export function replayFloatWindowId(liveId: string): string {
  const safe = String(liveId).trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `${LIVE_PLAYBACK_FLOAT_WINDOW_PREFIX}${safe || "unknown"}`;
}

/** 官方视频浮窗使用独立前缀。 */
export function videoFloatWindowId(videoId: string): string {
  const safe = String(videoId).trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `${LIVE_VIDEO_FLOAT_WINDOW_PREFIX}${safe || "unknown"}`;
}

export function liveFloatWindowIdFor(liveId: string, kind: LiveFloatWindowKind): string {
  if (kind === "playback") return replayFloatWindowId(liveId);
  if (kind === "video") return videoFloatWindowId(liveId);
  return liveFloatWindowId(liveId);
}

export function isLiveFloatWindowId(id: string): boolean {
  return id.startsWith(LIVE_FLOAT_WINDOW_PREFIX)
    || id.startsWith(LIVE_PLAYBACK_FLOAT_WINDOW_PREFIX)
    || id.startsWith(LIVE_VIDEO_FLOAT_WINDOW_PREFIX);
}

/** 当前打开的所有独立播放窗数量；传入 windowId 时排除它本身。 */
export function openLiveFloatWindowCount(ids: readonly string[], exceptId?: string): number {
  return ids.filter((id) => isLiveFloatWindowId(id) && id !== exceptId).length;
}

export interface LiveFloatSize {
  width: number;
  height: number;
}

export interface LiveFloatWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 与主窗口标题栏共用的栏高曲线（对齐 v0.2.11）：窄窗 30px，1200px 宽窗回到 34px。 */
export function liveFloatBarHeight(windowWidth: number): number {
  const progress = Math.min(
    1,
    Math.max(0, (windowWidth - LIVE_FLOAT_BAR_WIDTH_START) / (LIVE_FLOAT_BAR_WIDTH_END - LIVE_FLOAT_BAR_WIDTH_START)),
  );
  return Math.round(30 + (LIVE_FLOAT_BAR_HEIGHT - 30) * progress);
}

/**
 * 新浮窗位置：锚定工作区右上角，后续窗口按 28px 向左下级联，空间用尽后回绕。
 * cascadeIndex 传当前已打开浮窗数（与原版一致）。
 */
export function resolveLiveFloatPosition(
  area: LiveFloatWorkArea,
  size: LiveFloatSize,
  cascadeIndex: number,
): { x: number; y: number } {
  const margin = LIVE_FLOAT_EDGE_MARGIN;
  const baseX = area.x + area.width - size.width - margin;
  const baseY = area.y + margin;
  const room = Math.max(
    0,
    Math.min(area.width - size.width - margin * 2, area.height - size.height - margin * 2),
  );
  const maxSteps = Math.floor(room / LIVE_FLOAT_CASCADE_STEP) + 1;
  const index = Number.isFinite(cascadeIndex) ? Math.max(0, Math.floor(cascadeIndex)) : 0;
  const offset = (index % maxSteps) * LIVE_FLOAT_CASCADE_STEP;
  return {
    x: Math.round(Math.max(area.x, baseX - offset)),
    y: Math.round(Math.min(baseY + offset, Math.max(area.y, area.y + area.height - size.height))),
  };
}

/** 解析播放器上报的视频宽高比；只接受合理范围内的有限正数。 */
export function readLiveFloatAspect(raw: string): number | null {
  const parsed = parsePlayerMessage(raw);
  return parsed.ok && parsed.message.kind === "meta" ? parsed.message.aspect : null;
}

/** 与原版一致的窗口最小尺寸；标题栏与视频区一起参与初始尺寸计算。 */
export const LIVE_FLOAT_MIN_WIDTH = 240;
export const LIVE_FLOAT_MIN_HEIGHT = 160;

const LIVE_FLOAT_INITIAL_MIN_WIDTH_PORTRAIT = 320;
const LIVE_FLOAT_INITIAL_MIN_WIDTH_LANDSCAPE = 680;
const LIVE_FLOAT_COMPACT_WORK_WIDTH = 1280;
const LIVE_FLOAT_COMPACT_WORK_HEIGHT = 800;
const LIVE_FLOAT_REGULAR_WORK_WIDTH = 1920;
const LIVE_FLOAT_REGULAR_WORK_HEIGHT = 1080;
const LIVE_FLOAT_COMPACT_WIDTH_RATIO = 0.53;
const LIVE_FLOAT_REGULAR_WIDTH_RATIO = 0.45;
const LIVE_FLOAT_COMPACT_HEIGHT_RATIO = 0.8;
const LIVE_FLOAT_REGULAR_HEIGHT_RATIO = 0.7;
const LIVE_FLOAT_RADIO_ASPECT = 7 / 10;
const LIVE_FLOAT_RADIO_WINDOW_SCALE = 0.8;
const LIVE_FLOAT_DEFAULT_ASPECT = 9 / 16;
const LIVE_FLOAT_LANDSCAPE_ASPECT = 16 / 9;

function responsiveRatio(
  value: number,
  compactAnchor: number,
  regularAnchor: number,
  compactRatio: number,
  regularRatio: number,
): number {
  const progress = Math.min(1, Math.max(0, (value - compactAnchor) / (regularAnchor - compactAnchor)));
  return compactRatio + (regularRatio - compactRatio) * progress;
}

/** 在比例框内内接最大视频区；先按宽铺开，超高再按高回缩。 */
export function fitLiveFloatAspectInBox(
  aspect: number,
  boxWidth: number,
  boxHeight: number,
): LiveFloatSize {
  let width = boxWidth;
  let height = width / aspect;
  if (height > boxHeight) {
    height = boxHeight;
    width = height * aspect;
  }
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * 原版建窗比例：电台优先 7:10；公演 / B 站来源恒 16:9（首帧即横屏，避免竖屏跳变）；
 * 录屏沿用 16:9，其余个人直播与回放按 9:16 兜底。
 */
export function liveFloatInitialAspect(
  source?: string,
  liveType?: number,
  liveMode: number = 0,
  kind?: LiveFloatWindowKind,
): number {
  if (kind === "video") return LIVE_FLOAT_LANDSCAPE_ASPECT;
  if (liveType === 2) return LIVE_FLOAT_RADIO_ASPECT;
  if (source === "open" || source === "bilibili" || liveMode === 1) return LIVE_FLOAT_LANDSCAPE_ASPECT;
  return LIVE_FLOAT_DEFAULT_ASPECT;
}

/** 电台没有视频轨，按普通播放窗尺寸缩到 80%，避免轮播图窗口空得慌。 */
export function resolveLiveFloatWindowScale(liveType?: number): number {
  return liveType === 2 ? LIVE_FLOAT_RADIO_WINDOW_SCALE : 1;
}

/**
 * 按原版策略计算含标题栏的完整浮窗尺寸。
 * 视频区在响应式比例框内内接；栏高由宽度决定，宽度又受可用高度约束，
 * 因此把算出的宽度回代栏高曲线，迭代到栏高与总高自洽，视频区才真正等于目标比例。
 */
export function computeLiveFloatWindowSize(
  aspect: number,
  workArea: LiveFloatWorkArea,
  videoScale: number = 1,
): LiveFloatSize {
  const minVideoWidth = aspect < 1
    ? LIVE_FLOAT_INITIAL_MIN_WIDTH_PORTRAIT
    : LIVE_FLOAT_INITIAL_MIN_WIDTH_LANDSCAPE;
  const widthRatio = responsiveRatio(
    workArea.width,
    LIVE_FLOAT_COMPACT_WORK_WIDTH,
    LIVE_FLOAT_REGULAR_WORK_WIDTH,
    LIVE_FLOAT_COMPACT_WIDTH_RATIO,
    LIVE_FLOAT_REGULAR_WIDTH_RATIO,
  );
  const heightRatio = responsiveRatio(
    workArea.height,
    LIVE_FLOAT_COMPACT_WORK_HEIGHT,
    LIVE_FLOAT_REGULAR_WORK_HEIGHT,
    LIVE_FLOAT_COMPACT_HEIGHT_RATIO,
    LIVE_FLOAT_REGULAR_HEIGHT_RATIO,
  );

  const layout = (bar: number): LiveFloatSize => {
    const margin = LIVE_FLOAT_EDGE_MARGIN;
    const maxWidth = Math.min(
      Math.max(Math.round(workArea.width * widthRatio), minVideoWidth),
      workArea.width - margin * 2,
    );
    const maxHeight = Math.min(
      Math.max(
        Math.round(workArea.height * heightRatio) - bar,
        Math.round(minVideoWidth / aspect),
      ),
      workArea.height - bar - margin * 2,
    );
    const video = fitLiveFloatAspectInBox(aspect, maxWidth, maxHeight);
    const videoWidth = Math.round(video.width * videoScale);
    const videoHeight = Math.round(video.height * videoScale);
    return {
      width: Math.max(LIVE_FLOAT_MIN_WIDTH, videoWidth),
      height: Math.max(LIVE_FLOAT_MIN_HEIGHT, videoHeight + bar),
    };
  };

  let size = layout(LIVE_FLOAT_BAR_HEIGHT);
  for (let guard = 0; guard < 4; guard += 1) {
    const next = layout(liveFloatBarHeight(size.width));
    if (next.width === size.width && next.height === size.height) break;
    size = next;
  }
  return size;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export interface LiveFloatBounds {
  origin: { x: number; y: number };
  size: LiveFloatSize;
}

/** 重新定形时保持窗口右上角不动，并把整个窗夹回工作区，避免横屏变宽后伸出屏幕。 */
export function fitLiveFloatBounds(
  workArea: LiveFloatWorkArea,
  bounds: LiveFloatBounds,
  next: LiveFloatSize,
): LiveFloatBounds {
  return {
    origin: {
      x: Math.round(clamp(
        bounds.origin.x + bounds.size.width - next.width,
        workArea.x,
        workArea.x + workArea.width - next.width,
      )),
      y: Math.round(clamp(
        bounds.origin.y,
        workArea.y,
        workArea.y + workArea.height - next.height,
      )),
    },
    size: { width: next.width, height: next.height },
  };
}

/** 兼容旧调用点：元数据到达后按目标比例整体重算窗口尺寸（不再只沿用当前外框尺寸）。 */
export function fitLiveFloatSize(
  aspect: number,
  _current: LiveFloatSize,
  area: LiveFloatWorkArea,
  _barHeight: number = LIVE_FLOAT_BAR_HEIGHT,
): LiveFloatSize | null {
  if (!Number.isFinite(aspect) || aspect < 0.25 || aspect > 4) return null;
  return computeLiveFloatWindowSize(aspect, area);
}

export interface LiveFloatGeometry {
  aspectRatio: number;
  defaultSize: LiveFloatSize;
  minSize: LiveFloatSize;
}

/**
 * 独立浮窗初始几何：公演 / B 站来源直接 16:9 横屏，电台 7:10 缩 80%，
 * 其余 9:16；尺寸按工作区代入原版公式，且包含动态标题栏高度。
 */
export function liveFloatGeometry(
  liveType: number,
  liveMode: number = 0,
  source?: string,
  workArea?: LiveFloatWorkArea,
  kind?: LiveFloatWindowKind,
): LiveFloatGeometry {
  const aspectRatio = liveFloatInitialAspect(source, liveType, liveMode, kind);
  const area = workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
  return {
    aspectRatio,
    defaultSize: computeLiveFloatWindowSize(
      aspectRatio,
      area,
      resolveLiveFloatWindowScale(liveType),
    ),
    minSize: { width: LIVE_FLOAT_MIN_WIDTH, height: LIVE_FLOAT_MIN_HEIGHT },
  };
}

export type LiveFloatTopmost = "always" | "playing" | "never";

/** 把配置里的原字符串收敛到支持的三档，非法值默认按 playing 处理。 */
export function normalizeLiveFloatTopmost(value: unknown): LiveFloatTopmost {
  return value === "always" || value === "never" ? value : "playing";
}

/**
 * 当前窗口是否应保持置顶。playing 档在播放器尚未首次上报（null）时
 * 沿用原版建窗策略先置顶，之后严格跟随播放/暂停状态。
 */
export function resolveLiveFloatTopmost(preference: LiveFloatTopmost, playing: boolean | null): boolean {
  if (preference === "always") return true;
  if (preference === "never") return false;
  return playing === null ? true : playing;
}

/** 标题栏图钉只切换当前窗：已置顶则固定不置顶，否则固定置顶，不写回全局偏好。 */
export function nextLiveFloatTopmostPreference(pinned: boolean): "always" | "never" {
  return pinned ? "never" : "always";
}

export interface LiveFloatState {
  status: string;
  error: string;
  ended: boolean;
  /** null 表示播放器尚未上报首次播放/暂停；网页因自动播放被阻止时应为 false。 */
  playing: boolean | null;
}

export function liveFloatInitialState(kind: LiveFloatWindowKind = "live"): LiveFloatState {
  const label = kind === "playback" ? "真实回放" : kind === "video" ? "官方视频" : "真实直播";
  return { status: `正在连接${label}…`, error: "", ended: false, playing: null };
}

/** 把浮窗 WebView 的播放器回传转成标题栏下方可见的状态与错误。 */
export function applyLiveFloatMessage(
  state: LiveFloatState,
  raw: string,
  floatKind: LiveFloatWindowKind = "live",
): LiveFloatState {
  return applyLiveFloatEvent(state, parsePlayerMessage(raw), floatKind);
}

/** 已解析消息的状态归约；`LivePage` 复用它，避免同一消息重复解析。 */
export function applyLiveFloatEvent(
  state: LiveFloatState,
  parsed: PlayerMessageParse,
  floatKind: LiveFloatWindowKind = "live",
): LiveFloatState {
  if (!parsed.ok) {
    return parsed.error === "invalid" ? { ...state, status: "浮窗收到无法解析的播放器消息" } : state;
  }
  const message: PlayerMessage = parsed.message;
  const modeLabel = floatKind === "playback" ? "回放" : floatKind === "video" ? "视频" : "直播";
  switch (message.kind) {
    case "ready":
      return { status: "浮窗播放器已就绪，等待首帧", error: "", ended: false, playing: state.playing };
    case "playing":
      return { status: `正在播放真实${modeLabel}`, error: "", ended: false, playing: true };
    case "paused":
      return { status: "浮窗已暂停播放", error: "", ended: false, playing: false };
    case "reconnecting":
      return { status: `连接中断，正在自动重连（第 ${message.attempt} 次）…`, error: "", ended: false, playing: false };
    case "buffering":
      return { status: `真实${modeLabel}缓冲中…`, error: "", ended: false, playing: state.playing };
    case "blocked":
      return { status: "自动播放被阻止，请点击播放器中的播放按钮", error: "", ended: false, playing: false };
    case "live-quality":
    case "danmaku-mode":
    case "danmaku-placement":
      return state;
    case "exhausted":
      return { status: `真实${modeLabel}加载失败`, error: "", ended: false, playing: false };
    case "ended":
      return { status: `真实${modeLabel}已结束`, error: "", ended: true, playing: false };
    case "error":
      return {
        status: `真实${modeLabel}播放失败`,
        error: message.message || (floatKind === "playback" ? "hls.js 播放失败" : "mpegts.js 播放失败"),
        ended: false,
        playing: false,
      };
    case "tick":
      return { status: `正在播放真实${modeLabel} · ${message.currentTime.toFixed(1)}s`, error: "", ended: false, playing: state.playing };
    default:
      return state;
  }
}

export type LiveLoadFailureKind = "stream" | "detail" | "offline";

export interface LiveLoadFailureView {
  title: string;
  hint: string;
  action: string;
}

const LIVE_LOAD_FAILURE_VIEWS: Record<LiveLoadFailureKind, LiveLoadFailureView> = {
  stream: {
    title: "直播暂时无法加载",
    hint: "主播推流或网络可能暂时异常，稍后可以重试",
    action: "重试",
  },
  detail: {
    title: "直播暂时无法加载",
    hint: "无法获取直播信息，请检查网络后重试",
    action: "重试",
  },
  offline: {
    title: "网络连接已断开",
    hint: "网络恢复后将自动重新连接",
    action: "立即重试",
  },
};

/** 直播加载失败卡文案：对齐原版按失败来源区分标题 / 说明 / 操作。 */
export function describeLiveLoadFailure(kind: LiveLoadFailureKind): LiveLoadFailureView {
  return LIVE_LOAD_FAILURE_VIEWS[kind];
}

export function liveStartTime(feed: LiveFeed | null): string {
  return feed ? formatFetchedClock(feed.fetchedAtMs) : "—";
}

/** 一直播 HLS 日期前缀：`YYYYMD`（月日不补零），与桌面端 streamPathHandle 对齐。 */
export function replayDatePrefix(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  return `${date.getFullYear()}${date.getMonth() + 1}${date.getDate()}`;
}

/** Human state label for a native RTMP → FLV recording. */
export function recordingStateLabel(state: string): string {
  if (state === "recording") return "录制中";
  if (state === "stopping") return "正在收尾…";
  if (state === "stopped") return "已停止并保留文件";
  if (state === "completed") return "直播结束，录制完成";
  if (state === "failed") return "录制失败";
  if (state === "interrupted") return "上次录制中断 · 文件保留";
  return "未开始";
}

export function formatRecordingBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

export function formatRecordingElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "00:00";
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
