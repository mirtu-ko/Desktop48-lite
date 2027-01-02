/** Pure view-model helpers for the first real NSH migration slice. */

import type { MemberRecord as MemberRecordDto, Snapshot } from "desktop48-native";

/** Shared typed record generated from the Rust `nshm` exports. */
export type MemberRecord = MemberRecordDto;
/** Shared typed snapshot returned by `Desktop48Backend.snapshot()`. */
export type MemberSnapshot = Snapshot;

export interface MemberGroup {
  key: string;
  label: string;
  count: number;
}

export interface FilterOption {
  key: string;
  label: string;
  count: number;
}

export const ALL_MEMBERS_FILTER = "all";
export const FOLLOWED_FILTER = "followed";
export const GROUP_FILTER_PREFIX = "group:";

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "zh-CN");
}

export function groupLabel(group: string): string {
  return group.trim() || "未分组";
}

export function memberGroups(members: readonly MemberRecord[]): MemberGroup[] {
  const counts = new Map<string, number>();
  for (const member of members) {
    const label = groupLabel(member.group);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ key: `${GROUP_FILTER_PREFIX}${label}`, label, count }))
    .sort((a, b) => b.count - a.count || compareText(a.label, b.label));
}

export function memberFilterOptions(members: readonly MemberRecord[]): FilterOption[] {
  const followed = members.filter((member) => member.followed).length;
  return [
    { key: ALL_MEMBERS_FILTER, label: "全部", count: members.length },
    { key: FOLLOWED_FILTER, label: "关注", count: followed },
    ...memberGroups(members).map((group) => ({ key: group.key, label: group.label, count: group.count })),
  ];
}

function searchableText(member: MemberRecord): string {
  const pinyin = member.pinyin.toLowerCase();
  return `${member.name} ${member.stageName} ${pinyin} ${pinyin.replace(/\s+/g, "")} ${member.group} ${member.team} ${member.sid} ${member.userId}`.toLowerCase();
}

/** Group/follow filter plus whitespace-separated AND terms over name, nickname, pinyin, group and team. */
export function filterMembers(
  members: readonly MemberRecord[],
  filter: string,
  query: string,
): MemberRecord[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return members.filter((member) => {
    if (filter === FOLLOWED_FILTER && !member.followed) return false;
    if (filter.startsWith(GROUP_FILTER_PREFIX) && groupLabel(member.group) !== filter.slice(GROUP_FILTER_PREFIX.length)) return false;
    if (terms.length === 0) return true;
    const haystack = searchableText(member);
    return terms.every((term) => haystack.includes(term));
  });
}

export function formatBirthday(raw: string): string {
  const parsed = parseBirthdayDate(raw);
  if (parsed) return `${parsed.month} 月 ${parsed.day} 日`;
  return raw.trim() || "—";
}

/** 原版宽松生日解析：年份可选，支持 - / . 年月日 与紧凑 MMDD。 */
export function parseBirthdayDate(value: string | undefined): { month: number; day: number; year: number } | null {
  const raw = (value || "").trim();
  if (!raw) return null;
  const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const make = (month: number, day: number, year: number) => {
    if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return null;
    return { month, day, year };
  };
  const full = raw.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (full) return make(Number(full[2]), Number(full[3]), Number(full[1]));
  const monthDay = raw.match(/^(\d{1,2})\D+(\d{1,2})\D*$/);
  if (monthDay) return make(Number(monthDay[1]), Number(monthDay[2]), 0);
  const compact = raw.match(/^(\d{2})(\d{2})$/);
  if (compact) return make(Number(compact[1]), Number(compact[2]), 0);
  return null;
}

/** 原版 pinyinLine：全小写/全大写拼音补词首大写，已带驼峰保留；无有效拼音返回空串。 */
export function formatMemberPinyin(raw: string | undefined): string {
  const value = (raw || "").replace(/\s+/g, " ").trim();
  if (!/[a-z]/i.test(value)) return "";
  if (value === value.toLowerCase() || value === value.toUpperCase()) {
    return value.toLowerCase().split(" ").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  }
  return value;
}

/** 成员卡片第二行（原版 MemberCard）：格式化后的姓名拼音。 */
export function memberPinyinLine(member: Pick<MemberRecord, "pinyin">): string {
  return formatMemberPinyin(member.pinyin);
}

export function memberInitial(member: MemberRecord): string {
  return Array.from(member.name.trim())[0] || "?";
}

/** 成员微博主页地址；无 wbUid 时为空串（不展示入口）。 */
export function memberWeiboUrl(member: Pick<MemberRecord, "wbUid">): string {
  const uid = (member.wbUid || "").trim();
  return uid ? `https://weibo.com/u/${uid}` : "";
}

/** 微博入口文案：优先显示 wbName，缺失时回退 wbUid。 */
export function memberWeiboLabel(member: Pick<MemberRecord, "wbUid" | "wbName">): string {
  return (member.wbName || "").trim() || (member.wbUid || "").trim();
}

export function groupColor(group: string): string {
  switch (groupLabel(group)) {
    case "SNH48": return "#2f7f8f";
    case "GNZ48": return "#be6b52";
    case "BEJ48": return "#a75ca2";
    case "CKG48": return "#5b74c4";
    case "CGT48": return "#2e9074";
    case "SHY48": return "#b4773f";
    default: return "#7a8a82";
  }
}

/** Follow button copy follows the original rule: blocked overrides the followed look. */
export function memberFollowActionLabel(member: Pick<MemberRecord, "followed" | "blocked">): string {
  if (member.blocked) return "已屏蔽 · 点击解除屏蔽并关注";
  return member.followed ? "★ 已关注 · 点击取消" : "☆ 关注此成员";
}

/** Block button copy; blocking never cancels an existing follow. */
export function memberBlockActionLabel(member: Pick<MemberRecord, "blocked">): string {
  return member.blocked ? "取消屏蔽（保留当前关注）" : "屏蔽此成员（不取消关注）";
}

/** Original member list sort keys: join date, election rank, real-name pinyin. */
export type MemberSortKey = "default" | "rank" | "name";
export const MEMBER_SORT_OPTIONS: { key: MemberSortKey; label: string; hint: string }[] = [
  { key: "default", label: "默认", hint: "按入团时间先后" },
  { key: "rank", label: "排名", hint: "有总选排名的成员优先，按名次升序" },
  { key: "name", label: "姓名", hint: "按姓名拼音排序" },
];

/** Parse `2016-09-15`, `2016年9月15日`, `2016.9.5` or `20160915` without dropping separators. */
export function joinTimeKey(value: string | undefined): number {
  const raw = (value || "").trim();
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (compact) return Number(compact[1]) * 10000 + Number(compact[2]) * 100 + Number(compact[3]);
  const separated = /(\d{4})\D+(\d{1,2})\D+(\d{1,2})/.exec(raw);
  if (separated) return Number(separated[1]) * 10000 + Number(separated[2]) * 100 + Number(separated[3]);
  const yearOnly = /(\d{4})/.exec(raw);
  return yearOnly ? Number(yearOnly[1]) * 10000 : Number.MAX_SAFE_INTEGER;
}

function memberSidKey(member: MemberRecord): number {
  const sid = Number(member.sid);
  return Number.isFinite(sid) && sid > 0 ? sid : Number.MAX_SAFE_INTEGER;
}

export function sortMembers(members: readonly MemberRecord[], sortKey: MemberSortKey): MemberRecord[] {
  if (sortKey === "default") {
    return [...members].sort((a, b) => {
      const time = joinTimeKey(a.joinTime) - joinTimeKey(b.joinTime);
      if (time !== 0) return time;
      const sid = memberSidKey(a) - memberSidKey(b);
      return sid !== 0 ? sid : a.userId - b.userId;
    });
  }
  if (sortKey === "rank") {
    const rank = (member: MemberRecord) => Number(member.ranking) || 0;
    return [...members].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra && rb ? ra - rb : rb - ra;
    });
  }
  return [...members].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

/** Official-field source badge shown on the member detail card. */
export function memberSourceLabel(member: Pick<MemberRecord, "officialMatched">): string {
  return member.officialMatched ? "口袋 + 官网资料" : "仅口袋资料";
}

/** Turn the official `experience` field's `<br>` separators into readable lines. */
export function memberExperienceText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim() || "—";
}

/** Days from today's local calendar date to a member's next `MM-DD` birthday. */
export function memberDaysUntilBirthday(birthday: string, now: Date = new Date()): number | null {
  const parsed = parseBirthdayDate(birthday);
  if (!parsed) return null;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const targetFor = (year: number) => new Date(year, parsed.month - 1, parsed.day);
  let target = targetFor(start.getFullYear());
  if (target.getTime() < start.getTime()) target = targetFor(start.getFullYear() + 1);
  return Math.round((target.getTime() - start.getTime()) / 86_400_000);
}

/** Human-readable birthday countdown for the detail stat card. */
export function formatBirthdayCountdown(birthday: string, now: Date = new Date()): string {
  const days = memberDaysUntilBirthday(birthday, now);
  if (days === null) return "—";
  if (days === 0) return "今天";
  if (days === 1) return "明天";
  return `还有 ${days} 天`;
}

// ===== 原版成员页：分团/成员库/数据看板 tabs、队伍分区与生日墙 =====

export const MEMBER_TAB_LIBRARY = "library";
export const MEMBER_TAB_STATS = "stats";
export const MEMBER_STATUS_ACTIVE = 1;
export const MEMBER_STATUS_HIATUS = 2;
export const MEMBER_STATUS_LEFT = 3;

export interface MemberTab {
  key: string;
  label: string;
  color: string;
  logo: string;
}

const GROUP_LOGO_SNH = "https://www.snh48.com/images/index/about-logo-snh.png";
const MEMBER_GROUP_META: Record<string, { label: string; color: string; logo: string }> = {
  "10": { label: "SNH48", color: "#8FD3F6", logo: GROUP_LOGO_SNH },
  "12": { label: "GNZ48", color: "#ABCA14", logo: "https://www.snh48.com/images/index/about-logo-gnz.png" },
  "11": { label: "BEJ48", color: "#FE2472", logo: "https://www.snh48.com/images/index/about-logo-bej.png" },
  "14": { label: "CKG48", color: "#FFBA07", logo: "https://www.snh48.com/images/index/about-logo-ckg.png" },
  "21": { label: "CGT48", color: "#D21217", logo: "https://www.snh48.com/images/index/about-logo-cgt.png" },
  "13": { label: "SHY48", color: "#b4773f", logo: GROUP_LOGO_SNH },
  "70": { label: "IDFT", color: "#7467c7", logo: GROUP_LOGO_SNH },
};

/** 原版成员页 tab：SNH48/GNZ48/BEJ48/CKG48/CGT48 + 成员库 + 数据看板。 */
export const MEMBER_TABS: MemberTab[] = [
  ...["10", "12", "11", "14", "21"].map((key) => ({ key, ...MEMBER_GROUP_META[key] })),
  { key: MEMBER_TAB_LIBRARY, label: "成员库", color: "#ec4899", logo: GROUP_LOGO_SNH },
  { key: MEMBER_TAB_STATS, label: "数据看板", color: "#7467c7", logo: GROUP_LOGO_SNH },
];

export interface MemberStatsScope {
  key: string;
  label: string;
  color: string;
}

/** 原版看板范围：全库('0') + 五个分团（groupId 与页面 tab 一致）。 */
export const MEMBER_STATS_SCOPES: MemberStatsScope[] = [
  { key: "0", label: "全部", color: "" },
  ...["10", "12", "11", "14", "21"].map((key) => ({ key, label: MEMBER_GROUP_META[key].label, color: MEMBER_GROUP_META[key].color })),
];

export const MEMBER_EXCLUDED_GROUP_IDS = new Set([20, 22, 80, 81]);
const MEMBER_EXCLUDED_GROUP_NAMES = new Set(["丝芭影视", "error404girls", "燃烧吧团魂", "团魂", "新星闪耀计划"]);

/** 原版 member-exclude：不纳入衍生团体（id 或归一名称任一命中）。 */
export function isExcludedMember(member: Pick<MemberRecord, "groupId" | "group">): boolean {
  if (MEMBER_EXCLUDED_GROUP_IDS.has(member.groupId)) return true;
  return MEMBER_EXCLUDED_GROUP_NAMES.has((member.group || "").replace(/\s+/g, "").toLowerCase());
}

export function excludeMembers(members: readonly MemberRecord[]): MemberRecord[] {
  return members.filter((member) => !isExcludedMember(member));
}

/** 原版 fluid()：按主窗口高度在 641–900 间线性 0..1，最高允许长到 1.4。 */
export function memberFluidStep(windowHeight: number): number {
  const height = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 860;
  return Math.min(1.4, Math.max(0, (height - 641) / 259));
}

export function memberToolbarTop(windowHeight: number): number {
  return 50 + 14 * memberFluidStep(windowHeight);
}

export function memberTopReserve(windowHeight: number): number {
  const step = memberFluidStep(windowHeight);
  return memberToolbarTop(windowHeight) + (30 + 4 * step) + (8 + 2 * step);
}

export function memberFloatTop(windowHeight: number): number {
  return 10 + 2 * memberFluidStep(windowHeight);
}

export function memberSearchPlaceHolder(): string {
  return "搜索姓名 / 昵称 / 拼音缩写";
}

export function memberMatchesNormalized(member: MemberRecord, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = searchableText(member);
  const nameParts = `${member.name} ${member.stageName} ${member.pinyin}`.toLowerCase();
  return terms.every((term) => haystack.includes(term) || nameParts.replace(/\s+/g, "").includes(term.replace(/\s+/g, "")));
}

export function normalizeHexColor(value: string, fallback = "#7467c7"): string {
  const raw = (value || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(raw)) return `#${raw.split("").map((part) => part + part).join("").toUpperCase()}`;
  return fallback;
}

function rgbChannels(hex: string): [number, number, number] {
  const normalized = normalizeHexColor(hex);
  return [0, 2, 4].map((offset) => Number.parseInt(normalized.slice(1 + offset, 3 + offset), 16)) as [number, number, number];
}

export function rgbaColor(hex: string, alpha: number): string {
  const [r, g, b] = rgbChannels(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 以 base 为主体重混入 target；weight 是 base 的占比（0..1）。 */
export function mixHexColor(base: string, target: string, weight: number): string {
  const from = rgbChannels(base);
  const to = rgbChannels(target);
  const mix = from.map((value, index) => Math.round(value * weight + to[index] * (1 - weight)));
  return `#${mix.map((value) => Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0")).join("")}`;
}

export function readableInk(hex: string): string {
  const [r, g, b] = rgbChannels(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? "#1f1b2e" : "#ffffff";
}

export function memberGroupKey(member: Pick<MemberRecord, "groupId" | "group">): string {
  if (member.groupId > 0) return String(member.groupId);
  const label = groupLabel(member.group);
  return Object.keys(MEMBER_GROUP_META).find((key) => MEMBER_GROUP_META[key].label === label) ?? "";
}

export function memberGroupAccent(member: Pick<MemberRecord, "groupId" | "group">): string {
  const key = memberGroupKey(member);
  return MEMBER_GROUP_META[key]?.color ?? groupColor(member.group);
}

export function memberGroupLogo(member: Pick<MemberRecord, "groupId" | "group">): string {
  const key = memberGroupKey(member);
  return MEMBER_GROUP_META[key]?.logo ?? GROUP_LOGO_SNH;
}

export function memberTeamAccent(member: Pick<MemberRecord, "teamColor" | "groupId" | "group">): string {
  if (member.teamColor.trim()) return normalizeHexColor(member.teamColor, memberGroupAccent(member));
  return memberGroupAccent(member);
}

export function memberMatchesTab(member: Pick<MemberRecord, "groupId" | "group">, tabKey: string): boolean {
  if (tabKey === MEMBER_TAB_LIBRARY) return true;
  if (tabKey === MEMBER_TAB_STATS) return false;
  return memberGroupKey(member) === tabKey;
}

export function memberTabCounts(members: readonly MemberRecord[], tabKey: string): { active: number; inactive: number; total: number } {
  let active = 0;
  let inactive = 0;
  for (const member of members) {
    if (tabKey === MEMBER_TAB_STATS) continue;
    if (!memberMatchesTab(member, tabKey)) continue;
    if (member.status === MEMBER_STATUS_ACTIVE) active += 1;
    else inactive += 1;
  }
  return { active, inactive, total: active + inactive };
}

export function memberMatchesQuery(member: MemberRecord, query: string): boolean {
  return memberMatchesNormalized(member, query);
}

export interface MemberSectionData {
  key: string;
  title: string;
  team: string;
  group: string;
  accent: string;
  logo: string;
  badge: string;
  muted: boolean;
  members: MemberRecord[];
}

/** 原版成员分区：分团 tab 仅在团成员按队伍分组；成员库按团体+队伍分组并追加暂休/退团。 */
export function buildMemberSections(
  members: readonly MemberRecord[],
  tabKey: string,
  query: string,
  sortKey: MemberSortKey,
): MemberSectionData[] {
  if (tabKey === MEMBER_TAB_STATS) return [];
  const hasQuery = query.trim() !== "";
  // 搜索态忽略当前分团 tab，按成员库口径全库检索（含暂休/退团分区）。
  const library = tabKey === MEMBER_TAB_LIBRARY || hasQuery;
  const scope = members.filter((member) => (library || memberMatchesTab(member, tabKey)) && memberMatchesQuery(member, query));
  const activeMembers = scope.filter((member) => member.status === MEMBER_STATUS_ACTIVE);
  const buckets = new Map<string, MemberRecord[]>();
  for (const member of activeMembers) {
    const group = groupLabel(member.group);
    const team = member.team.trim() || "未分队";
    const key = `${group}\u0000${team}`;
    const list = buckets.get(key) || [];
    list.push(member);
    buckets.set(key, list);
  }

  const sections: MemberSectionData[] = [];
  for (const [key, list] of buckets) {
    const [group, team] = key.split("\u0000");
    const first = list[0];
    const accentSource = list.find((member) => member.teamColor.trim() !== "") ?? first;
    sections.push({
      key: `team-${key.replace("\u0000", "-")}`,
      title: library ? `${group} · ${team}` : team,
      team,
      group,
      accent: memberTeamAccent(accentSource),
      logo: memberGroupLogo(first),
      badge: list.find((member) => member.teamBadge.trim() !== "")?.teamBadge.trim() || "",
      muted: false,
      members: sortMembers(list, sortKey),
    });
  }

  if (library) {
    for (const [status, title] of [[MEMBER_STATUS_HIATUS, "暂休"], [MEMBER_STATUS_LEFT, "退团"]] as const) {
      const list = scope.filter((member) => member.status === status);
      if (list.length === 0) continue;
      sections.push({
        key: `muted-${status}`,
        title,
        team: title,
        group: "",
        accent: "#94a3b8",
        logo: GROUP_LOGO_SNH,
        badge: list.find((member) => member.teamBadge.trim() !== "")?.teamBadge.trim() || "",
        muted: true,
        members: sortMembers(list, sortKey),
      });
    }
  }
  return sections;
}

export function memberCountText(tabKey: string, active: number, inactive: number, hasQuery: boolean): string {
  const total = active + inactive;
  if (hasQuery) return `命中 ${total} 人`;
  if (tabKey === MEMBER_TAB_LIBRARY) return `在团 ${active} 人 · 离团 ${inactive} 人`;
  return `在团 ${active} 人`;
}

export interface MemberBirthdayEntry {
  member: MemberRecord;
  month: number;
  day: number;
  offset: number;
}

function birthdayParts(raw: string): { month: number; day: number } | null {
  const parsed = parseBirthdayDate(raw);
  return parsed ? { month: parsed.month, day: parsed.day } : null;
}

/** 当前 tab 范围内本月寿星，按日期升序；offset 相对今天（今天=0）。 */
export function monthBirthdayEntries(members: readonly MemberRecord[], now: Date = new Date()): MemberBirthdayEntry[] {
  const month = now.getMonth() + 1;
  const today = now.getDate();
  const entries: MemberBirthdayEntry[] = [];
  for (const member of members) {
    const parts = birthdayParts(member.birthday);
    if (!parts || parts.month !== month) continue;
    entries.push({ member, month: parts.month, day: parts.day, offset: parts.day - today });
  }
  return entries.sort((a, b) => a.day - b.day || a.member.name.localeCompare(b.member.name, "zh-CN"));
}

export function birthdayTodayEntries(entries: readonly MemberBirthdayEntry[]): MemberBirthdayEntry[] {
  return entries.filter((entry) => entry.offset === 0);
}

export function birthdayNextEntry(entries: readonly MemberBirthdayEntry[]): MemberBirthdayEntry | null {
  return entries.find((entry) => entry.offset > 0) ?? null;
}

export function birthdayEntryCountdown(offset: number): string {
  if (offset === 0) return "今天";
  if (offset === 1) return "明天";
  return offset > 1 ? `还有 ${offset} 天` : "已过";
}

export interface MemberSearchSegment {
  text: string;
  hit: boolean;
}

/** 将姓名/昵称按搜索词切分，供卡片高亮命中片段。 */
export function memberSearchSegments(text: string, query: string): MemberSearchSegment[] {
  const terms = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (terms.length === 0 || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const hits: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    let index = lower.indexOf(term);
    while (index >= 0) {
      hits.push({ start: index, end: index + term.length });
      index = lower.indexOf(term, index + 1);
    }
  }
  if (hits.length === 0) return [{ text, hit: false }];
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const hit of hits) {
    const last = merged[merged.length - 1];
    if (last && hit.start <= last.end) last.end = Math.max(last.end, hit.end);
    else merged.push({ ...hit });
  }
  const segments: MemberSearchSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) segments.push({ text: text.slice(cursor, range.start), hit: false });
    segments.push({ text: text.slice(range.start, range.end), hit: true });
    cursor = range.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false });
  return segments;
}

export type MemberStatsStatus = "all" | "active";
export const MEMBER_STATS_STATUS_OPTIONS: { key: MemberStatsStatus; label: string; title: string }[] = [
  { key: "all", label: "全部", title: "含在团 / 暂休 / 退团" },
  { key: "active", label: "在团", title: "只看现役在团成员（不含荣誉毕业生 / 明星殿堂）" },
];

export function memberIsHonorary(member: Pick<MemberRecord, "team">): boolean {
  const team = (member.team || "").trim();
  return team === "荣誉毕业生" || team === "明星殿堂";
}

export function filterStatsMembers(
  members: readonly MemberRecord[],
  scope: string,
  status: MemberStatsStatus,
): MemberRecord[] {
  return members.filter((member) => {
    if (scope !== "" && scope !== "all" && scope !== "0") {
      if (memberGroupKey(member) !== scope && groupLabel(member.group) !== scope) return false;
    }
    if (status === "active") return member.status === MEMBER_STATUS_ACTIVE && !memberIsHonorary(member);
    return true;
  });
}

export interface MemberStatsOverview {
  total: number;
  active: number;
  honorary: number;
  hiatus: number;
  left: number;
  teams: number;
  ranked: number;
  averageHeight: string;
  heightCount: number;
}

export function memberStatsOverview(members: readonly MemberRecord[]): MemberStatsOverview {
  let active = 0;
  let honorary = 0;
  let hiatus = 0;
  let left = 0;
  let ranked = 0;
  const teams = new Set<string>();
  let heightSum = 0;
  let heightCount = 0;
  for (const member of members) {
    if (member.status === MEMBER_STATUS_HIATUS) hiatus += 1;
    else if (member.status === MEMBER_STATUS_LEFT) left += 1;
    else if (member.status === MEMBER_STATUS_ACTIVE) {
      if (memberIsHonorary(member)) honorary += 1;
      else {
        active += 1;
        const group = groupLabel(member.group);
        const team = member.team.trim();
        if (team) teams.add(`${group}/${team}`);
      }
    }
    if ((Number(member.ranking) || 0) > 0) ranked += 1;
    const height = Number.parseFloat(member.height);
    if (Number.isFinite(height) && height >= 100 && height <= 250) {
      heightSum += height;
      heightCount += 1;
    }
  }
  return {
    total: members.length,
    active,
    honorary,
    hiatus,
    left,
    teams: teams.size,
    ranked,
    averageHeight: heightCount > 0 ? String(Math.round(heightSum / heightCount)) : "—",
    heightCount,
  };
}

export function memberBirthMonthDistribution(members: readonly MemberRecord[]): MemberDistributionItem[] {
  const counts = new Map<number, number>();
  for (const member of members) {
    const parsed = parseBirthdayDate(member.birthday);
    if (parsed) counts.set(parsed.month, (counts.get(parsed.month) || 0) + 1);
  }
  return Array.from({ length: 12 }, (_, index) => ({ label: `${index + 1} 月`, count: counts.get(index + 1) || 0 }));
}

export function memberHeightRanking(
  members: readonly MemberRecord[],
  limit = 5,
): { tallest: { member: MemberRecord; height: number }[]; shortest: { member: MemberRecord; height: number }[]; average: number; counted: number } {
  const entries = members
    .map((member) => ({ member, height: Number.parseFloat(member.height) }))
    .filter((item) => Number.isFinite(item.height) && item.height >= 100 && item.height <= 250);
  const byName = (a: { member: MemberRecord }, b: { member: MemberRecord }) => a.member.name.localeCompare(b.member.name, "zh-Hans-CN");
  const tallest = [...entries].sort((a, b) => b.height - a.height || byName(a, b)).slice(0, limit);
  const shortest = [...entries].sort((a, b) => a.height - b.height || byName(a, b)).slice(0, limit);
  const average = entries.length ? Math.round(entries.reduce((sum, item) => sum + item.height, 0) / entries.length) : 0;
  return { tallest, shortest, average, counted: entries.length };
}

export interface MemberDistributionItem {
  label: string;
  count: number;
}

export function memberDistribution(
  members: readonly MemberRecord[],
  pick: (member: MemberRecord) => string,
  limit = 12,
): MemberDistributionItem[] {
  const counts = new Map<string, number>();
  for (const member of members) {
    const label = pick(member).trim() || "未填写";
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"))
    .slice(0, limit);
}

/** Split free-form specialty / hobbies strings into compact display tags. */
export function memberTags(value: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of (value || "").split(/[、,，;；\n/|]+/)) {
    const tag = part.replace(/\s+/g, " ").trim();
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  return tags;
}
