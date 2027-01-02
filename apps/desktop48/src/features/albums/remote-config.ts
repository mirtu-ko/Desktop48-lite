/**
 * 远程配置（紧急开关）共享定义：结构、解析与生效判断。
 *
 * fail-open 设计约束：
 * - 拉不到 / 解析失败 / 版本不认识 / 过期 → 一律回退默认配置（全部展示）；
 * - 默认所有入口与 tab 均启用，远端只能显式关闭。
 */

export const REMOTE_CONFIG_REFRESH_MS = 5 * 60 * 1000;
export const REMOTE_CONFIG_MAX_STALE_MS = 24 * 60 * 60 * 1000;
export const REMOTE_CONFIG_VERSION = 1;

export const MEDIA_TAB_KEYS = ["albums", "videos", "site"] as const;
export type MediaTabKey = typeof MEDIA_TAB_KEYS[number];

export interface RemoteMediaEntryConfig {
  visible: boolean;
  reason: string;
  tabs: Record<MediaTabKey, boolean>;
}

export interface RemoteConfig {
  version: number;
  expiresAt?: number | null;
  entries: {
    media: RemoteMediaEntryConfig;
  };
}

export interface RemoteConfigSnapshot {
  config?: RemoteConfig | null;
  fetchedAt: number;
}

export interface EffectiveMediaConfig {
  visible: boolean;
  reason: string;
  tabs: Record<MediaTabKey, boolean>;
}

export const EMPTY_REMOTE_CONFIG_SNAPSHOT: RemoteConfigSnapshot = {
  fetchedAt: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function defaultMediaEntry(): RemoteMediaEntryConfig {
  return {
    visible: true,
    reason: "",
    tabs: { albums: true, videos: true, site: true },
  };
}

export function defaultRemoteConfig(): RemoteConfig {
  return { version: REMOTE_CONFIG_VERSION, entries: { media: defaultMediaEntry() } };
}

function parseExpiresAt(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseMediaEntry(value: unknown): RemoteMediaEntryConfig | null {
  if (value === undefined || value === null) return defaultMediaEntry();
  if (!isRecord(value)) return null;
  const visible = value.visible === undefined ? true : value.visible;
  if (typeof visible !== "boolean") return null;
  let reason = "";
  if (value.reason !== undefined) {
    if (typeof value.reason !== "string") return null;
    reason = value.reason.trim().slice(0, 120);
  }
  const tabs = defaultMediaEntry().tabs;
  if (value.tabs !== undefined) {
    if (!isRecord(value.tabs)) return null;
    for (const key of MEDIA_TAB_KEYS) {
      const flag = value.tabs[key];
      if (flag === undefined) continue;
      if (typeof flag !== "boolean") return null;
      tabs[key] = flag;
    }
  }
  return { visible, reason, tabs };
}

export function parseRemoteConfig(raw: unknown): RemoteConfig | null {
  if (!isRecord(raw) || raw.version !== REMOTE_CONFIG_VERSION) return null;
  const expiresAt = parseExpiresAt(raw.expiresAt);
  if (expiresAt === null) return null;
  let media = defaultMediaEntry();
  if (raw.entries !== undefined && raw.entries !== null) {
    if (!isRecord(raw.entries)) return null;
    const parsed = parseMediaEntry(raw.entries.media);
    if (!parsed) return null;
    media = parsed;
  }
  const config: RemoteConfig = { version: REMOTE_CONFIG_VERSION, entries: { media } };
  if (expiresAt !== undefined) config.expiresAt = expiresAt;
  return config;
}

export function isRemoteConfigExpired(
  config: RemoteConfig,
  fetchedAt: number,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return true;
  if (config.expiresAt !== undefined && config.expiresAt !== null) return now >= config.expiresAt;
  return now - fetchedAt >= REMOTE_CONFIG_MAX_STALE_MS;
}

export function resolveMediaConfig(
  snapshot: RemoteConfigSnapshot | null | undefined,
  now: number = Date.now(),
): EffectiveMediaConfig {
  const config = snapshot?.config;
  const fetchedAt = snapshot?.fetchedAt ?? 0;
  if (!config || isRemoteConfigExpired(config, fetchedAt, now)) {
    return defaultMediaEntry();
  }
  return {
    visible: config.entries.media.visible,
    reason: config.entries.media.reason,
    tabs: { ...config.entries.media.tabs },
  };
}
