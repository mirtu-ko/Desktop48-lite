/**
 * 影音页各数据源的本地最后成功快照（stale-while-revalidate）。
 *
 * 接口失败时保留上次成功的数据并提示「当前显示上次缓存的内容」；解析时逐项校验，坏数据一律丢弃。
 */

import { Storage } from "nsh";
import type { AlbumCatalog } from "./album-view";
import type { OfficialSiteVideoGroupData, OfficialSiteVideoItem } from "./official-site-video";
import { OFFICIAL_SITE_VIDEO_GROUPS } from "./official-site-video";
import type { OfficialVideoLike, OfficialVideoTypeLike } from "./official-video";
import { normalizeOfficialVideoTypes, OFFICIAL_VIDEO_TYPES_STORAGE_KEY } from "./official-video";

export const ALBUMS_CACHE_STORAGE_KEY = "desktop48:media:albums-cache:v1";
export const OFFICIAL_VIDEOS_CACHE_STORAGE_KEY = "desktop48:media:official-videos-cache:v1";
export const OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY = "desktop48:media:official-site-videos-cache:v1";

export interface CachedMedia<T> {
  data: T;
  savedAt: number;
}

export interface CachedOfficialVideoPage {
  next: string;
  items: OfficialVideoLike[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function safeRead(key: string): Promise<string | null> {
  try {
    return await Storage.getItem(key);
  } catch {
    return null;
  }
}

function safeWrite(key: string, value: string): void {
  try {
    void Storage.setItem(key, value).catch(() => {
      // 无存储环境或配额不足时静默跳过缓存写入。
    });
  } catch {
    // 同步异常同样静默跳过。
  }
}

function parseEnvelope(raw: string | null): { savedAt: number; data: unknown } | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const savedAt = Number(parsed.savedAt);
    if (!Number.isFinite(savedAt) || savedAt <= 0) return null;
    return { savedAt, data: parsed.data };
  } catch {
    return null;
  }
}

function isValidAlbumCatalog(value: unknown): value is AlbumCatalog {
  if (!isRecord(value) || !Array.isArray(value.albums)) return false;
  return value.albums.length > 0 && value.albums.every((album) =>
    isRecord(album)
    && typeof album.sid === "string" && album.sid !== ""
    && typeof album.title === "string"
    && Array.isArray(album.songs),
  );
}

export function parseCachedAlbums(raw: string | null): CachedMedia<AlbumCatalog> | null {
  const envelope = parseEnvelope(raw);
  if (!envelope || !isValidAlbumCatalog(envelope.data)) return null;
  return { savedAt: envelope.savedAt, data: envelope.data };
}

export async function readCachedAlbums(): Promise<CachedMedia<AlbumCatalog> | null> {
  return parseCachedAlbums(await safeRead(ALBUMS_CACHE_STORAGE_KEY));
}

export function writeCachedAlbums(catalog: AlbumCatalog): void {
  if (catalog.albums.length === 0) return;
  safeWrite(ALBUMS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: catalog }));
}

function isOfficialVideo(value: unknown): value is OfficialVideoLike {
  if (!isRecord(value)) return false;
  return typeof value.videoId === "number"
    && Number.isFinite(value.videoId)
    && typeof value.ctime === "number"
    && Number.isFinite(value.ctime)
    && typeof value.title === "string";
}

export function parseCachedOfficialVideos(raw: string | null): CachedMedia<CachedOfficialVideoPage> | null {
  const envelope = parseEnvelope(raw);
  if (!envelope || !isRecord(envelope.data)) return null;
  const { next, items } = envelope.data;
  if (typeof next !== "string" || !Array.isArray(items)) return null;
  const validItems = items.filter(isOfficialVideo);
  if (validItems.length === 0) return null;
  return { savedAt: envelope.savedAt, data: { next, items: validItems } };
}

export async function readCachedOfficialVideos(): Promise<CachedMedia<CachedOfficialVideoPage> | null> {
  return parseCachedOfficialVideos(await safeRead(OFFICIAL_VIDEOS_CACHE_STORAGE_KEY));
}

export function writeCachedOfficialVideos(page: CachedOfficialVideoPage): void {
  if (page.items.length === 0) return;
  safeWrite(OFFICIAL_VIDEOS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: page }));
}

export async function readCachedOfficialVideoTypes(): Promise<OfficialVideoTypeLike[]> {
  const raw = await safeRead(OFFICIAL_VIDEO_TYPES_STORAGE_KEY);
  if (!raw) return normalizeOfficialVideoTypes([]);
  try {
    return normalizeOfficialVideoTypes(JSON.parse(raw));
  } catch {
    return normalizeOfficialVideoTypes([]);
  }
}

export function writeCachedOfficialVideoTypes(types: readonly OfficialVideoTypeLike[]): void {
  safeWrite(OFFICIAL_VIDEO_TYPES_STORAGE_KEY, JSON.stringify(types));
}

function isOfficialSiteVideo(value: unknown): value is OfficialSiteVideoItem {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" && value.id !== ""
    && typeof value.title === "string"
    && typeof value.image === "string"
    && typeof value.href === "string" && /^https?:\/\//i.test(value.href)
    && typeof value.groupKey === "string"
    && typeof value.gid === "number" && Number.isFinite(value.gid)
    && typeof value.addTime === "number" && Number.isFinite(value.addTime)
    && typeof value.catname === "string"
    && typeof value.categoryKey === "string";
}

export function parseCachedOfficialSiteVideos(
  raw: string | null,
): CachedMedia<Record<string, OfficialSiteVideoGroupData>> | null {
  const envelope = parseEnvelope(raw);
  if (!envelope || !isRecord(envelope.data)) return null;
  const groups: Record<string, OfficialSiteVideoGroupData> = {};
  for (const group of OFFICIAL_SITE_VIDEO_GROUPS) {
    const entry = envelope.data[group.key];
    if (!isRecord(entry) || !Array.isArray(entry.items)) continue;
    const valid = entry.items.filter(isOfficialSiteVideo);
    if (valid.length > 0) {
      groups[group.key] = { gid: group.gid, groupKey: group.key, items: valid };
    }
  }
  if (Object.keys(groups).length === 0) return null;
  return { savedAt: envelope.savedAt, data: groups };
}

export async function readCachedOfficialSiteVideos(): Promise<CachedMedia<Record<string, OfficialSiteVideoGroupData>> | null> {
  return parseCachedOfficialSiteVideos(await safeRead(OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY));
}

export function writeCachedOfficialSiteVideos(groups: Record<string, OfficialSiteVideoGroupData>): void {
  if (Object.keys(groups).length === 0) return;
  safeWrite(OFFICIAL_SITE_VIDEOS_CACHE_STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), data: groups }));
}
