/**
 * 官方视频纯函数（对照主仓库 `utils/official-video.ts`）。
 */

export const OFFICIAL_VIDEO_PAGE_LIMIT = 30;
export const OFFICIAL_VIDEO_TYPES_STORAGE_KEY = "desktop48:official-video:types";

export interface OfficialVideoLike {
  videoId: number;
  title: string;
  subTitle?: string;
  typeId?: number;
  typeName?: string;
  thumbUrl?: string;
  memberId?: number;
  groupId?: string;
  ctime: number;
  play?: number;
}

export interface OfficialVideoTypeLike {
  typeId: number;
  typeName: string;
}

export interface OfficialVideoGroupFilter {
  label: string;
  key: string;
  color: string;
}

const GROUP_LABELS: Record<string, string> = {
  "0": "未分组",
  "10": "SNH48",
  "11": "BEJ48",
  "12": "GNZ48",
  "13": "SHY48",
  "14": "CKG48",
  "21": "CGT48",
};

export const OFFICIAL_VIDEO_GROUP_FILTERS: readonly OfficialVideoGroupFilter[] = [
  { label: "全部", key: "0", color: "" },
  { label: "SNH48", key: "10", color: "#91cced" },
  { label: "BEJ48", key: "11", color: "#ff2471" },
  { label: "GNZ48", key: "12", color: "#99cc33" },
  { label: "SHY48", key: "13", color: "#5b8def" },
  { label: "CKG48", key: "14", color: "#d59a36" },
  { label: "CGT48", key: "21", color: "#e5484d" },
];

function normalizeType(input: unknown): OfficialVideoTypeLike | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as { typeId?: unknown; typeName?: unknown };
  const typeId = Number(raw.typeId);
  if (!Number.isInteger(typeId) || typeId < 0) return null;
  if (typeId === 0) return { typeId: 0, typeName: "全部" };
  const name = typeof raw.typeName === "string" ? raw.typeName.trim() : "";
  return name ? { typeId, typeName: name } : null;
}

export function normalizeOfficialVideoTypes(input: unknown): OfficialVideoTypeLike[] {
  if (!Array.isArray(input)) return [{ typeId: 0, typeName: "全部" }];
  const byId = new Map<number, OfficialVideoTypeLike>();
  for (const item of input) {
    const normalized = normalizeType(item);
    if (normalized && normalized.typeId !== 0 && !byId.has(normalized.typeId)) {
      byId.set(normalized.typeId, normalized);
    }
  }
  return [{ typeId: 0, typeName: "全部" }, ...byId.values()];
}

export function mergeOfficialVideoTypes(
  current: readonly OfficialVideoTypeLike[],
  incoming: unknown,
): OfficialVideoTypeLike[] {
  const byId = new Map<number, OfficialVideoTypeLike>();
  for (const list of [current, normalizeOfficialVideoTypes(incoming)]) {
    for (const item of list) {
      if (item.typeId !== 0) byId.set(item.typeId, item);
    }
  }
  return [{ typeId: 0, typeName: "全部" }, ...byId.values()];
}

export function officialVideoGroupLabel(groupId?: string | number): string {
  const key = String(groupId ?? "").trim();
  return GROUP_LABELS[key] || "";
}

const GROUP_COLORS = new Map(
  OFFICIAL_VIDEO_GROUP_FILTERS
    .filter((option) => option.key !== "0")
    .map((option) => [option.key, option.color]),
);

export function officialVideoGroupColor(groupId?: string | number): string {
  const key = String(groupId ?? "").trim();
  if (key === "0") return "#909399";
  return GROUP_COLORS.get(key) || "";
}

export function officialVideoTypeLabel(video: Pick<OfficialVideoLike, "typeName" | "typeId">): string {
  const name = (video.typeName || "").trim();
  if (name) return name;
  return video.typeId === undefined ? "" : `分类 ${video.typeId}`;
}

export function officialVideoSubtitle(video: Pick<OfficialVideoLike, "title" | "subTitle">): string {
  const title = (video.title || "").trim();
  const subtitle = (video.subTitle || "").trim();
  return subtitle && subtitle !== title ? subtitle : "";
}

function compactNumber(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

export function formatPlayCount(play?: number): string {
  const value = Number(play);
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 100_000_000) return `${compactNumber(value / 100_000_000)}亿`;
  if (value >= 10_000) return `${compactNumber(value / 10_000)}万`;
  return String(Math.floor(value));
}

export function formatVideoDate(ctime?: number): string {
  if (!Number.isFinite(ctime) || (ctime ?? 0) <= 0) return "";
  const date = new Date(ctime as number);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 详情接口的 filePath → 可播放地址（相对路径挂在 mp4.48.cn）。 */
export function resolveOfficialVideoUrl(filePath?: string): string {
  const value = (filePath || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) return `https:${value}`;
  return `https://mp4.48.cn${value.startsWith("/") ? "" : "/"}${value}`;
}

export function officialVideoPage<const T extends Pick<OfficialVideoLike, "ctime">>(
  rows: readonly T[],
  limit: number = OFFICIAL_VIDEO_PAGE_LIMIT,
): { next: string; items: T[] } {
  const items = Array.isArray(rows) ? [...rows] : [];
  const last = items[items.length - 1];
  const canContinue = items.length >= limit && !!last && Number.isFinite(last.ctime) && last.ctime > 0;
  return { next: canContinue ? String(last.ctime) : "0", items };
}
