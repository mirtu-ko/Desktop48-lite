/**
 * 公演直播的 B 站源选择与回退：设置「B 站优先」时先按实时房间标题匹配官方直播间，
 * 解析并登记本地 B 站 HTTP-FLV 会话；匹配不到 / 拉流失败静默回落 48 官方源。
 */
import type { AppStore } from "../../app/store";
import type {
  BilibiliLiveQuality,
  LivePlayback,
  ShowItem,
} from "desktop48-native";
import { type BilibiliRoomHint, normalizeBilibiliQualities, pickBilibiliRoom } from "./bilibili-room";

export interface ShowHintSource {
  liveId?: string;
  title?: string;
  subTitle?: string;
  teams?: readonly { teamName?: string; groupId?: number }[];
}

export function hintOfShow(show: ShowHintSource): BilibiliRoomHint {
  const teams = show.teams ?? [];
  return {
    groupId: teams[0]?.groupId,
    teamNames: teams.map((team) => team.teamName || "").filter(Boolean),
    texts: [show.title || "", show.subTitle || ""].filter(Boolean),
  };
}

/** 官方直播间信息强制刷新最小间隔：重试/恢复时不连续绕过主进程 5 分钟缓存。 */
const BILIBILI_ROOM_FORCE_INTERVAL_MS = 30_000;
let lastBilibiliRoomForceAt = 0;

export interface BilibiliShowResolution {
  ok: true;
  url: string;
  bilibiliRoomId: number;
  qn?: number;
  qualities: BilibiliLiveQuality[];
  availableMaxQn?: number;
}

export async function tryResolveBilibiliShowStream(
  store: AppStore,
  liveId: string,
  hint: BilibiliRoomHint | undefined,
  options: { forceRefresh?: boolean; forceRooms?: boolean; qn?: number } = {},
): Promise<BilibiliShowResolution | null> {
  if (!hint) return null;
  try {
    const now = Date.now();
    const forceRooms = options.forceRooms === true && now - lastBilibiliRoomForceAt >= BILIBILI_ROOM_FORCE_INTERVAL_MS;
    if (forceRooms) lastBilibiliRoomForceAt = now;
    const infos = await store.bilibili.roomInfos(forceRooms);
    const roomId = pickBilibiliRoom(infos, hint, { liveOnly: true });
    if (roomId === undefined) return null;
    const result = await store.bilibili.createLiveStream(
      roomId,
      liveId,
      options.forceRefresh === true,
      options.qn,
    );
    if (!result.ok || !result.session || !result.session.url) return null;
    return {
      ok: true,
      url: result.session.url,
      bilibiliRoomId: roomId,
      qn: result.session.qn ?? undefined,
      qualities: normalizeBilibiliQualities(result.session),
      availableMaxQn: result.session.availableMaxQn ?? undefined,
    };
  } catch {
    return null;
  }
}

export function showLivePreference(store: AppStore): "pocket" | "bilibili" {
  const raw = store.settingsSnapshot().find((entry) => entry.key === "showLiveSource")?.value;
  return raw === "bilibili" ? "bilibili" : "pocket";
}

export interface ResolvedShowLive {
  playback: LivePlayback;
  hint: BilibiliRoomHint;
  streamSource: "pocket" | "bilibili";
  bilibiliRoomId?: number;
  bilibiliQn?: number;
  bilibiliQualities?: BilibiliLiveQuality[];
  bilibiliMaxQn?: number;
}

/**
 * 打开公演直播前解析一次：B 站优先成功则直接用 B 站源；否则使用 48 官方源。
 * 仍返回 hint，供播放窗独立匹配 B 站弹幕（匹配与画面源解耦）。
 */
export async function resolveShowLivePlayback(
  store: AppStore,
  show: ShowItem,
): Promise<ResolvedShowLive> {
  const hint = hintOfShow(show);
  if (showLivePreference(store) === "bilibili") {
    const bili = await tryResolveBilibiliShowStream(store, show.liveId, hint);
    if (bili) {
      return {
        playback: { liveId: show.liveId, localUrl: bili.url },
        hint,
        streamSource: "bilibili",
        bilibiliRoomId: bili.bilibiliRoomId,
        bilibiliQn: bili.qn,
        bilibiliQualities: bili.qualities,
        bilibiliMaxQn: bili.availableMaxQn,
      };
    }
  }
  const playback = await store.shows.prepareOpenShowPlayback(show.liveId);
  return {
    playback,
    hint,
    streamSource: "pocket",
  };
}
