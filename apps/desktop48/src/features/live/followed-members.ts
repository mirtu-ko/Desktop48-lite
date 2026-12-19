/** 回放页关注成员快速筛选条：关注名单 → 头像条目与折叠布局（对照旧版 FollowedMemberRail）。 */
import type { MemberRecord, OfficialAccount } from "desktop48-native";
import {
  MEMBER_STATUS_ACTIVE,
  MEMBER_STATUS_HIATUS,
  MEMBER_STATUS_LEFT,
  memberIsHonorary,
  normalizeHexColor,
} from "../members/member-view";

export interface FollowedMemberEntry {
  /** 归一化为字符串：筛选参数与级联路径都按字符串比对 */
  userId: string;
  name: string;
  avatar: string;
  /** 队色（带 # 的 CSS 颜色），空串表示无队色 */
  color: string;
  /** 现役在团：有房间、能出回放的那批；暂休 / 退团 / 荣誉毕业生收进折叠区 */
  active: boolean;
  /** 非现役时的状态文案（暂休 / 退团 / 荣誉毕业生），用于折叠区悬浮说明 */
  statusLabel: string;
}

export interface FollowedRailItem {
  member: FollowedMemberEntry;
  divider: boolean;
}

export interface FollowedRailLayout {
  active: FollowedMemberEntry[];
  rest: FollowedMemberEntry[];
  items: FollowedRailItem[];
  collapsible: boolean;
}

function statusLabelOf(member: MemberRecord): string {
  if (memberIsHonorary(member)) return "荣誉毕业生";
  if (member.status === MEMBER_STATUS_ACTIVE) return "在团";
  if (member.status === MEMBER_STATUS_HIATUS) return "暂休";
  if (member.status === MEMBER_STATUS_LEFT) return "退团";
  return "";
}

function entryFromMember(member: MemberRecord): FollowedMemberEntry {
  const id = String(member.userId);
  const label = statusLabelOf(member);
  return {
    userId: id,
    name: member.name || member.stageName || `口袋用户 ${id}`,
    avatar: member.avatarUrl || "",
    color: member.teamColor.trim() ? normalizeHexColor(member.teamColor) : "",
    active: !memberIsHonorary(member) && member.status === MEMBER_STATUS_ACTIVE,
    statusLabel: label,
  };
}

function entryFromOfficial(official: OfficialAccount): FollowedMemberEntry {
  const id = String(official.userId);
  return {
    userId: id,
    name: official.name || `口袋用户 ${id}`,
    avatar: official.avatarUrl || "",
    color: "",
    active: true,
    statusLabel: "",
  };
}

/**
 * 按本地关注名单的原始顺序派生头像条目；名录里查不到（官方号 / 资料未同步）回退官方号资料，
 * 再按成员树顺序补充仍标记为已关注但未出现在 followedIds 的记录。
 */
export function buildFollowedMemberEntries(
  followedIds: readonly number[],
  members: readonly MemberRecord[],
  officials: readonly OfficialAccount[],
): FollowedMemberEntry[] {
  const byId = new Map<string, FollowedMemberEntry>();
  for (const member of members) {
    if (!member.followed) continue;
    const entry = entryFromMember(member);
    if (!byId.has(entry.userId)) byId.set(entry.userId, entry);
  }
  for (const official of officials) {
    if (!official.followed) continue;
    const entry = entryFromOfficial(official);
    if (!byId.has(entry.userId)) byId.set(entry.userId, entry);
  }
  const entries: FollowedMemberEntry[] = [];
  const seen = new Set<string>();
  for (const id of followedIds) {
    const key = String(id);
    if (seen.has(key)) continue;
    const entry = byId.get(key);
    if (!entry) continue;
    seen.add(key);
    entries.push(entry);
  }
  for (const [id, entry] of byId) {
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push(entry);
  }
  return entries;
}

/** 在役在前、非现役在后；折叠时只留非现役里的当前选中项，并在分组处加细分隔线。 */
export function layoutFollowedRail(
  members: readonly FollowedMemberEntry[],
  activeUserId: string | null,
  expanded: boolean,
): FollowedRailLayout {
  const active = members.filter((member) => member.active);
  const rest = members.filter((member) => !member.active);
  const collapsible = active.length > 0 && rest.length > 0;
  const pinned = rest.filter((member) => member.userId === activeUserId);
  const list = !collapsible || expanded ? [...active, ...rest] : [...active, ...pinned];
  const items = list.map((member, index) => ({
    member,
    divider: index > 0 && !member.active && !!list[index - 1]?.active,
  }));
  return { active, rest, items, collapsible };
}

/** 头像条目只显示头像，姓名与动作说明全靠这句（title 与 aria-label 共用）。 */
export function followedRailLabel(member: FollowedMemberEntry, activeUserId: string | null): string {
  if (member.userId === activeUserId) return `取消筛选：${member.name}`;
  const status = member.statusLabel ? `（${member.statusLabel}）` : "";
  return `只看 ${member.name} 的回放${status}`;
}
