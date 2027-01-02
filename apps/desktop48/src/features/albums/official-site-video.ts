/**
 * SNH48 官网精选视频纯函数（对照主仓库 `utils/official-site-video.ts`）。
 */

import { formatVideoDate } from "./official-video";

export interface OfficialSiteVideoGroup {
  gid: number;
  key: string;
  label: string;
  color: string;
}

export const OFFICIAL_SITE_VIDEO_GROUPS: readonly OfficialSiteVideoGroup[] = [
  { gid: 1, key: "snh", label: "SNH48", color: "#91cced" },
  { gid: 2, key: "bej", label: "BEJ48", color: "#ff2471" },
  { gid: 3, key: "gnz", label: "GNZ48", color: "#99cc33" },
  { gid: 5, key: "ckg", label: "CKG48", color: "#d59a36" },
  { gid: 6, key: "cgt", label: "CGT48", color: "#e5484d" },
];

export interface OfficialSiteVideoGroupFilter {
  key: string;
  label: string;
  color: string;
  gid?: number;
}

export const OFFICIAL_SITE_VIDEO_GROUP_FILTERS: readonly OfficialSiteVideoGroupFilter[] = [
  { key: "all", label: "全部", color: "" },
  ...OFFICIAL_SITE_VIDEO_GROUPS.map((group) => ({ ...group })),
];

export const OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS = [
  { key: "all", label: "全部" },
  { key: "mv", label: "官方MV" },
  { key: "more", label: "其他" },
] as const;

export interface OfficialSiteVideoItem {
  id: string;
  title: string;
  image: string;
  href: string;
  groupKey: string;
  gid: number;
  addTime: number;
  catname: string;
  categoryKey: string;
}

export interface OfficialSiteVideoGroupData {
  gid: number;
  groupKey: string;
  items: OfficialSiteVideoItem[];
}

export function resolveOfficialSiteImage(image?: string): string {
  const value = (image || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) return `https:${value}`;
  return `https://www.snh48.com${value.startsWith("/") ? "" : "/"}${value}`;
}

export function officialSiteVideoCategoryKey(catid: unknown, catname?: string): string {
  const raw = typeof catid === "string" ? catid.trim().toLowerCase() : "";
  if (raw === "mv") return "mv";
  if (raw.endsWith("_more")) return "more";
  if (raw) return raw;
  if (catname === "官方MV") return "mv";
  if (catname === "更多视频") return "more";
  return "other";
}

export function officialSiteVideoCategoryLabel(categoryKey: string, fallback?: string): string {
  if (categoryKey === "mv") return "官方MV";
  if (categoryKey === "more") return "其他";
  return (fallback || "").trim();
}

function numericId(id: string): number {
  const value = Number(id);
  return Number.isFinite(value) ? value : 0;
}

export function compareOfficialSiteVideos(a: OfficialSiteVideoItem, b: OfficialSiteVideoItem): number {
  if (b.addTime !== a.addTime) return b.addTime - a.addTime;
  return numericId(b.id) - numericId(a.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function sortOfficialSiteVideos(items: readonly OfficialSiteVideoItem[]): OfficialSiteVideoItem[] {
  return [...items].sort(compareOfficialSiteVideos);
}

export function officialSiteVideoPlatform(href: string): string {
  try {
    const host = new URL(href).hostname.toLowerCase();
    if (host === "bilibili.com" || host.endsWith(".bilibili.com")) return "哔哩哔哩";
    if (host === "v.qq.com" || host.endsWith(".v.qq.com") || host === "qq.com") return "腾讯视频";
    if (host === "t.cn" || host.endsWith(".t.cn")) return "微博";
    return "外部链接";
  } catch {
    return "外部链接";
  }
}

export function formatOfficialSiteVideoDate(addTime: number): string {
  return Number.isFinite(addTime) && addTime > 0 ? formatVideoDate(addTime * 1000) : "";
}

export function officialSiteVideoGroupLabel(groupKey?: string): string {
  return OFFICIAL_SITE_VIDEO_GROUPS.find((group) => group.key === groupKey)?.label || "";
}

export function officialSiteVideoGroupColor(groupKey?: string): string {
  const key = String(groupKey ?? "").trim().toLowerCase();
  return OFFICIAL_SITE_VIDEO_GROUPS.find((group) => group.key === key)?.color || "";
}
