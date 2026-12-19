/** Pure helpers for the real public album catalog and audio player island. */

import type { Album, AlbumCatalog as AlbumCatalogDto, AlbumSong } from "desktop48-native";

export type AlbumRecord = Album;
export type AlbumSongRecord = AlbumSong;
export type AlbumCatalog = AlbumCatalogDto;

export const RANDOM_PICK_COUNT = 15;

export interface AlbumSearchHit {
  album: AlbumRecord;
  song: AlbumSongRecord;
  key: string;
  /** true when the match came from the song title instead of album/singer metadata. */
  nameHit: boolean;
}

export interface AlbumSearchResult {
  items: AlbumSearchHit[];
  total: number;
}

export interface AlbumFilterOption {
  key: string;
  label: string;
  count: number;
}

export interface HighlightPart {
  text: string;
  hit: boolean;
}

export function albumTagLabel(tag: string): string {
  if (tag === "ep") return "EP";
  if (tag === "zj") return "专辑";
  if (tag === "sg") return "单曲";
  return tag ? tag.toUpperCase() : "";
}

export function albumTagColor(tag: string): string {
  if (tag === "ep") return "#f43f5e";
  if (tag === "zj") return "#7467c7";
  if (tag === "sg") return "#10b981";
  return "#64748b";
}

export function albumTagGradient(tag: string): string {
  if (tag === "ep") return "linear-gradient(135deg, #fb7185, #f43f5e)";
  if (tag === "zj") return "linear-gradient(135deg, #8a7ed6, #7467c7)";
  if (tag === "sg") return "linear-gradient(135deg, #34d399, #10b981)";
  return "linear-gradient(135deg, #94a3b8, #64748b)";
}

export function formatReleaseDate(ms: number, fallbackYear: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return fallbackYear || "未知";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatAlbumFetched(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function isPlayableSong(song: AlbumSongRecord): boolean {
  return Boolean(song.audioUrl);
}

export function playableSongCount(album: AlbumRecord): number {
  return album.songs.filter(isPlayableSong).length;
}

/** All tracks with audio filtered by year/tag; album list itself ignores keyword. */
export function filterAlbums(albums: readonly AlbumRecord[], year: string, tag: string): AlbumRecord[] {
  return albums.filter((album) => {
    if (year !== "all" && album.year !== year) return false;
    if (tag !== "all" && album.tag !== tag) return false;
    return true;
  });
}

export function albumYearOptions(albums: readonly AlbumRecord[]): AlbumFilterOption[] {
  const counts = new Map<string, number>();
  for (const album of albums) {
    if (album.year) counts.set(album.year, (counts.get(album.year) || 0) + 1);
  }
  const years = [...counts.keys()].sort((left, right) => Number(right) - Number(left));
  return [
    { key: "all", label: "全部", count: albums.length },
    ...years.map((year) => ({ key: year, label: year, count: counts.get(year) || 0 })),
  ];
}

export function albumTagOptions(albums: readonly AlbumRecord[]): AlbumFilterOption[] {
  return [
    { key: "all", label: "全部类型", count: albums.length },
    { key: "ep", label: "EP", count: albums.filter((album) => album.tag === "ep").length },
    { key: "zj", label: "专辑", count: albums.filter((album) => album.tag === "zj").length },
    { key: "sg", label: "单曲", count: albums.filter((album) => album.tag === "sg").length },
  ];
}

/** Split text into plain/highlighted parts for the original-style search hit marking. */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const term = query.trim().toLowerCase();
  if (!term || !text) return text ? [{ text, hit: false }] : [];
  const source = text.toLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const found = source.indexOf(term, cursor);
    if (found < 0) {
      parts.push({ text: text.slice(cursor), hit: false });
      break;
    }
    if (found > cursor) parts.push({ text: text.slice(cursor, found), hit: false });
    parts.push({ text: text.slice(found, found + term.length), hit: true });
    cursor = found + term.length;
  }
  return parts;
}

/**
 * Whole-catalog search matching v0.2.7: title hits first, then album title/singer hits.
 * Empty-audio tracks remain in the result so the page can show them disabled.
 */
export function searchAlbumCatalog(
  albums: readonly AlbumRecord[],
  query: string,
  limit: number = 300,
): AlbumSearchResult {
  const term = query.trim().toLowerCase();
  if (!term) return { items: [], total: 0 };
  const nameHits: AlbumSearchHit[] = [];
  const metaHits: AlbumSearchHit[] = [];
  for (const album of albums) {
    const meta = `${album.title} ${album.singer}`.toLowerCase();
    for (const song of album.songs) {
      const key = albumTrackKey(album, song);
      if (song.name.toLowerCase().includes(term)) {
        nameHits.push({ album, song, key, nameHit: true });
      } else if (meta.includes(term)) {
        metaHits.push({ album, song, key, nameHit: false });
      }
    }
  }
  const all = [...nameHits, ...metaHits];
  const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 300));
  return { items: all.slice(0, safeLimit), total: all.length };
}

/** Backwards-compatible array wrapper around searchAlbumCatalog. */
export function searchAlbumSongs(
  albums: readonly AlbumRecord[],
  query: string,
  limit: number = 300,
): AlbumSearchHit[] {
  return searchAlbumCatalog(albums, query, limit).items;
}

export interface AlbumTrackRef {
  key: string;
  album: AlbumRecord;
  song: AlbumSongRecord;
}

export function albumTrackKey(album: AlbumRecord, song: AlbumSongRecord): string {
  return `${album.sid}:${song.songId}`;
}

/** Parse the catalog's "m:ss" duration; invalid/empty values become 0 like the original. */
export function durationSeconds(duration: string): number {
  const raw = (duration || "").trim();
  if (!raw) return 0;
  const parts = raw.split(":");
  if (parts.length !== 2) return 0;
  const minutes = Number(parts[0]);
  const seconds = Number(parts[1]);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return 0;
  return Math.max(0, minutes * 60 + seconds);
}

export function albumTotalSeconds(album: AlbumRecord): number {
  return album.songs.reduce((total, song) => total + durationSeconds(song.duration), 0);
}

export function formatPlaybackTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const rest = safe % 60;
  const tail = `${String(minutes).padStart(hours > 0 ? 2 : 1, "0")}:${String(rest).padStart(2, "0")}`;
  return hours > 0 ? `${hours}:${tail}` : tail;
}

/** Empty string when no track has a parseable duration, matching totalTime(album). */
export function albumTotalDurationLabel(album: AlbumRecord): string {
  const total = albumTotalSeconds(album);
  return total > 0 ? formatPlaybackTime(total) : "";
}

export function playableAlbumSongs(album: AlbumRecord): AlbumSongRecord[] {
  return album.songs.filter(isPlayableSong);
}

function shuffled<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const raw = Number(rand());
    const fraction = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    const swap = Math.floor(fraction * (index + 1));
    const current = out[index];
    out[index] = out[swap];
    out[swap] = current;
  }
  return out;
}

export interface PickRandomOptions {
  count?: number;
  excludeKeys?: Iterable<string>;
  isBroken?: (url: string) => boolean;
  random?: () => number;
}

/**
 * Pick whole-catalog tracks like the original:
 * unique by audio URL, skip broken URLs, prefer tracks outside the previous batch.
 */
export function pickRandomTracks(
  albums: readonly AlbumRecord[],
  limitOrOptions: number | PickRandomOptions = RANDOM_PICK_COUNT,
  avoidKeys: readonly string[] = [],
  rand: () => number = Math.random,
): AlbumTrackRef[] {
  const options: PickRandomOptions = typeof limitOrOptions === "number"
    ? { count: limitOrOptions, excludeKeys: avoidKeys, random: rand }
    : limitOrOptions;
  const count = Math.max(0, Math.floor(options.count ?? RANDOM_PICK_COUNT));
  if (count === 0) return [];
  const random = options.random || Math.random;
  const avoided = new Set(options.excludeKeys || []);
  const seenUrls = new Set<string>();
  const candidates: AlbumTrackRef[] = [];
  for (const album of albums) {
    for (const song of album.songs) {
      if (!isPlayableSong(song) || options.isBroken?.(song.audioUrl) || seenUrls.has(song.audioUrl)) continue;
      seenUrls.add(song.audioUrl);
      candidates.push({ key: albumTrackKey(album, song), album, song });
    }
  }
  const fresh = candidates.filter((item) => !avoided.has(item.key));
  const recent = candidates.filter((item) => avoided.has(item.key));
  const picked = shuffled(fresh, random);
  if (picked.length < count) picked.push(...shuffled(recent, random));
  return picked.slice(0, count);
}
