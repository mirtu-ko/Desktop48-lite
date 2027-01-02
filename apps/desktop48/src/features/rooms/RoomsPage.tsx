import { AudioPlayer, Clipboard, Image, List, Notifications, Scroll, Text, Video, View, computed, createMotion, effect, lifecycle, openUrl, reduceMotion, signal, windowSize, type JSX, type ScrollEvent, type ScrollRef } from "nsh";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageRefresh, unregisterPageRefresh } from "../../shared/lib/page-control";
import { DatePicker, Input } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { UI_ICONS } from "../../shared/ui/icons";
import type {
  LiveItem,
  RoomAlbumDownloadProgress,
  RoomAlbumDownloadSource,
  RoomAlertPrefs,
  RoomGate,
  RoomMessage,
  RoomOverview,
  RoomPermission,
  RoomQuestion,
  RoomRealtimeBatch,
  RoomServerDetail,
  Snapshot,
} from "desktop48-native";
import type { AppStore } from "../../app/store";
import { memberTeamAccent } from "../members/member-view";
import { MODAL_BACKDROP, MOTION_SURFACE } from "../../shared/ui/chrome";
import { showToast } from "../../shared/ui/toast";
import { hasMoreLivePage } from "../live/live-view";
import { openLiveOrPlaybackFloat, type LiveFloatOpenInput } from "../live/LivePage";
import { RoomImageViewer } from "./RoomImageViewer";
import { RoomsSectionSwitch } from "./RoomsSectionSwitch";
import { FanpaiComposer } from "./FanpaiComposer";
import { GiftPanel } from "../live/GiftPanel";
import { shouldTrackRoomEnter } from "./room-enter-tracker";
import { resolveRoomBackground, resolveRoomBackgroundValue, roomBackgroundPositionForSize } from "./room-background";
import {
  buildRoomBubbleDecorations,
  createRoomBubbleSkinStore,
  resolveRoomBubbleLayout,
  type RoomBubbleDecoration,
  type RoomBubbleLayout,
} from "./room-bubble-skin";
import { countBucket, trackEvent } from "../../shared/lib/umami";
import {
  buildRoomImagePreviewItems,
  roomImageDownloadStem,
  roomImagePreviewIndex,
  type RoomImagePreviewItem,
} from "./room-image-preview";
import {
  arrivalIdsAfter,
  buildRoomTabs,
  canDeleteRoomMessage,
  canReplyToRoomMessage,
  classifyRoomDateError,
  dateToNextTime,
  hasRoomMessageOnDay,
  isRoomDateQueryable,
  mergeRoomMessagePages,
  nextRoomPageCursor,
  resolveRoomArchiveStart,
  resolveRoomDateChannel,
  roomAlbumDownloadSummary,
  roomAlertSummary,
  roomDateFullTime,
  roomLocalDateString,
  ROOM_ARCHIVE_START,
  type RoomDateChannelLike,
  isPocketFollowSource,
  isRoomPlaceholderText,
  liveCardBadge,
  liveShareTitle,
  webShareTitle,
  readRoomDraft,
  roomClockTime,
  roomCompactClock,
  roomCopyPrimary,
  roomDraftKey,
  roomFollowSource,
  showRoomLocalBadge,
  roomMessageFontLabel,
  roomMemberDisplayName as memberDisplayName,
  roomPreviewFromRawContent,
  roomPreviewText,
  ROOM_FONT_TIERS,
  ROOM_LONG_TEXT_LIMIT,
  roomRoleLabel,
  roomShortDateTime,
  roomTextPreview,
  roomTimeline,
  type RoomTimelineRow,
  roomVideoBox,
  roomQuoteTone,
  ROOM_MESSAGE_POLL_MS,
  shouldAutoMarkSeen,
  shouldSkipRoomPoll,
  isRoomClosed,
  pickClosureHints,
  resolveRoomClosure,
  roomHistoryAnchoredOffset,
  shouldRearmRoomHistory,
  shouldTriggerRoomHistoryLoad,
  smallRoomGateHint,
  smallRoomGateNotice,
  smallRoomRequiresAnswer,
  shouldResortRoomUnread,
  sortRoomEntries,
  unreadBadgeText,
  unreadChannelCountOf,
  unreadCountOf,
  unreadDividerIndex,
  unreadRoomOf,
  unreadShownText,
  writeRoomDraft,
  type RoomClosureChannel,
  type RoomClosureVerdict,
  type RoomDraft,
  type RoomFollowSource,
  type RoomQuoteTone,
  type RoomReplyTarget,
  type RoomSortKey,
} from "./rooms-view";

const C = {
  brand: "#7467c7",
  brandDark: "#6255b5",
  brandSecondary: "#ec4899",
  brandInk: "#564aa6",
  brandLight: "#f1effb",
  cyan: "#06b6d4",
  cyanInk: "#0e7490",
  cyanDeep: "#0a6373",
  guest: "#ff7691",
  guestInk: "#a3475a",
  lives: "#f43f5e",
  gold: "#e5a00d",
  goldInk: "#8a6208",
  warning: "#d59a36",
  warningInk: "#7c5a18",
  warningBg: "#fff6e7",
  warningLight: "#fdf3e1",
  danger: "#f43f5e",
  dangerInk: "#be123c",
  dangerBg: "#fff1f2",
  dangerBorder: "#fecdd3",
  text: "#1f1b2e",
  regular: "#433d57",
  secondary: "#68617c",
  muted: "#8e87a3",
  placeholder: "#9a94ab",
  border: "#e8e3f4",
  borderStrong: "#dcd6ec",
  fill: "#f5f3fb",
  fillLight: "#faf8fd",
  bg: "#ffffff",
  replyInk: "#5b556d",
} as const;

const MSG_FILE_LIMIT = 800;
const SEND_COOLDOWN_MS = 1500;
const HISTORY_MISS_LIMIT = 2;
const ARRIVE_FLASH_MS = 1200;
const SMALL_IMAGE_MIN_SIDE = 240;

const QUOTE_TONES: Record<RoomQuoteTone, { accent: string; ink: string }> = {
  host: { accent: "rgba(6,182,212,0.55)", ink: C.cyanDeep },
  member: { accent: "rgba(255,118,145,0.55)", ink: C.guestInk },
  gift: { accent: "rgba(213,154,54,0.7)", ink: C.goldInk },
  fan: { accent: "rgba(116,103,199,0.5)", ink: C.brand },
};

const LIVE_BADGE_COLORS: Record<string, string> = {
  live: C.lives,
  radio: "#5da864",
  screen: C.warning,
  playback: "#909399",
};

type ChatStatus = "idle" | "loading" | "ready" | "error";
type ViewMode = "room" | "small";
type Scope = "homeowner" | "all";
type MenuTarget =
  | { kind: "message"; message: RoomMessage }
  | { kind: "room"; userId: number; nickname: string };
type ConfirmKind = "connect" | "disconnect" | "unfollow-pocket";
type UnreadAnchor = {
  userId: number;
  target: ViewMode;
  msgIdServer: string;
  msgTime: number;
  count: number;
};

function errorText(caught: unknown): string {
  return String(caught ?? "").replace(/^Error:\s*/, "");
}

function initialOf(name: string): string {
  return Array.from((name || "").trim())[0] || "口";
}

const ROOM_LIVE_SHADE =
  "radial-gradient(85% 55% at 50% 96%, rgba(244,63,94,0.34) 0%, rgba(244,63,94,0) 78%), linear-gradient(to bottom, rgba(244,63,94,0) 48%, rgba(244,63,94,0.16) 62%, rgba(244,63,94,0.42) 82%, rgba(244,63,94,0.72) 100%)";
const ROOM_EQ_SHADE =
  "linear-gradient(to top, #fff7f9 0%, #ffe9ee 65%, #ffd8e1 100%)";
const ROOM_EQ_KEYFRAMES: { offset: number; value: number }[] = [
  { offset: 0, value: 0.3 },
  { offset: 0.18, value: 0.9 },
  { offset: 0.38, value: 0.48 },
  { offset: 0.62, value: 1 },
  { offset: 0.82, value: 0.55 },
  { offset: 1, value: 0.3 },
];
const ROOM_EQ_BARS = [
  { duration: 1020, rest: 0.5 },
  { duration: 1340, rest: 0.8 },
  { duration: 1160, rest: 0.62 },
] as const;

/** 开播头像：外沿呼吸光环、外扩柔光、底部玫红晕染与三根跃动光柱。 */
function RoomLiveAvatarEffects() {
  const ring = createMotion({ initial: { opacity: 0.85 } });
  const glow = createMotion({ initial: { scale: 0.9, opacity: 0.9 } });
  const bars = ROOM_EQ_BARS.map((entry) => createMotion({ initial: { scaleY: entry.rest } }));

  effect(() => {
    if (reduceMotion()) {
      ring.stop();
      ring.opacity.set(1);
      glow.stop();
      glow.scale.set(0.9);
      glow.opacity.set(0);
      bars.forEach((bar, index) => {
        bar.stop();
        bar.scaleY.set(ROOM_EQ_BARS[index].rest);
      });
      return;
    }
    void ring.play({
      keyframes: { opacity: [0.85, 1, 0.85] },
      duration: 2400,
      easing: "easeInOut",
      iterations: "infinite",
    });
    void glow.play({
      keyframes: { scale: [0.9, 1.25, 0.9], opacity: [0.9, 0.15, 0.9] },
      duration: 2400,
      easing: "easeInOut",
      iterations: "infinite",
    });
    bars.forEach((bar, index) => {
      void bar.play({
        keyframes: { scaleY: ROOM_EQ_KEYFRAMES },
        duration: ROOM_EQ_BARS[index].duration,
        easing: "easeInOut",
        iterations: "infinite",
      });
    });
    return () => {
      ring.stop();
      glow.stop();
      bars.forEach((bar) => bar.stop());
    };
  });

  return (
    <>
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: 42,
          height: 42,
          borderRadius: 999,
          backgroundImage: ROOM_LIVE_SHADE,
          pointerEvents: "none",
        }}
      />
      <View
        style={{
          position: "absolute",
          left: -6,
          top: -6,
          width: 54,
          height: 54,
          borderRadius: 999,
          boxShadow: "0 0 6px 2px rgba(244,63,94,0.5)",
          pointerEvents: "none",
          opacity: glow.opacity,
          transform: glow.transform,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: -4,
          top: -4,
          width: 50,
          height: 50,
          borderRadius: 999,
          borderWidth: 2,
          borderColor: C.lives,
          pointerEvents: "none",
          opacity: ring.opacity,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 13.5,
          bottom: 3,
          width: 15,
          height: 14,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: 3,
          pointerEvents: "none",
        }}
      >
        {bars.map((bar) => (
          <View
            style={{
              width: 3,
              height: 14,
              borderRadius: 2,
              backgroundImage: ROOM_EQ_SHADE,
              boxShadow: "0 0 3px 0 rgba(244,63,94,0.55)",
              transformOrigin: "bottom",
              transform: bar.transform,
            }}
          />
        ))}
      </View>
    </>
  );
}

function shortTeamName(name: string): string {
  const trimmed = (name || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/^Team\s+/i, "").trim() || trimmed;
}

/** 房间左列条目：成员与官方号统一成同一展示形状（官方号无队伍 / 资料字段）。 */
type RoomEntry = {
  userId: number;
  name: string;
  stageName: string;
  avatarUrl: string;
  team: string;
  teamColor: string;
  group: string;
  groupId: number;
  birthday: string;
  constellation: string;
  joinTime: string;
  followed: boolean;
  blocked: boolean;
  official: boolean;
  temporary?: boolean;
};

function roomEntryFromMember(member: Snapshot["members"][number]): RoomEntry {
  return {
    userId: member.userId,
    name: member.name,
    stageName: member.stageName,
    avatarUrl: member.avatarUrl,
    team: member.team,
    teamColor: member.teamColor,
    group: member.group,
    groupId: member.groupId,
    birthday: member.birthday,
    constellation: member.constellation,
    joinTime: member.joinTime,
    followed: member.followed,
    blocked: member.blocked,
    official: false,
  };
}

function roomEntryFromOfficial(official: Snapshot["officials"][number]): RoomEntry {
  return {
    userId: official.userId,
    name: official.name,
    stageName: "",
    avatarUrl: official.avatarUrl,
    team: "",
    teamColor: "",
    group: "",
    groupId: 0,
    birthday: "",
    constellation: "",
    joinTime: "",
    followed: official.followed,
    blocked: official.blocked,
    official: true,
  };
}

/** 临时房间条目：成员存在则复用资料；仅活当前会话，关闭/提升关注后移除临时标记。 */
function roomEntryFromTemporary(member: Snapshot["members"][number] | undefined, userId: number): RoomEntry {
  if (member) return { ...roomEntryFromMember(member), temporary: true };
  return {
    userId,
    name: `口袋用户 ${userId}`,
    stageName: "",
    avatarUrl: "",
    team: "",
    teamColor: "",
    group: "",
    groupId: 0,
    birthday: "",
    constellation: "",
    joinTime: "",
    followed: false,
    blocked: false,
    official: false,
    temporary: true,
  };
}

/** 右栏消息图占位：封宽 240、封高 280，缺尺寸回退 220×160。 */
function roomImageBox(message: RoomMessage): { width: number; height: number } {
  const sourceWidth = message.imageWidth > 0 ? message.imageWidth : 220;
  const sourceHeight = message.imageHeight > 0 ? message.imageHeight : 160;
  let width = Math.min(240, sourceWidth);
  let height = Math.round((width * sourceHeight) / sourceWidth);
  if (height > 280) {
    height = 280;
    width = Math.round((height * sourceWidth) / sourceHeight);
  }
  return { width: Math.max(60, width), height: Math.max(40, height) };
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function parseCursor(value: string): number {
  const parsed = Number.parseInt((value || "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function sortById(messages: readonly RoomMessage[], ascending = true): RoomMessage[] {
  return messages.slice().sort((left, right) => ascending ? left.msgTimeMs - right.msgTimeMs : right.msgTimeMs - left.msgTimeMs);
}

function dedupeMessages(messages: readonly RoomMessage[]): RoomMessage[] {
  const seen = new Set<string>();
  const result: RoomMessage[] = [];
  for (const message of messages) {
    if (!message.id || seen.has(message.id)) continue;
    seen.add(message.id);
    result.push(message);
  }
  return result;
}

/** 房间视频消息：默认停在封面/首帧，用户点击后才加载播放；同一时刻只允许一条视频播放。 */
function RoomVideo(props: {
  id: string;
  src: string;
  poster: string;
  width: number;
  height: number;
  borderRadius: number;
  playing: boolean;
  failed: boolean;
  onToggle: () => void;
  onEnd: () => void;
  onFail: () => void;
}) {
  return (
    <View style={{ position: "relative", width: props.width, height: props.height, borderRadius: props.borderRadius, overflow: "hidden", backgroundColor: "#000000" }}>
      <If when={!props.failed}>
        <Video
          src={props.src}
          poster={props.poster || undefined}
          paused={!props.playing}
          onEnd={props.onEnd}
          onError={props.onFail}
          style={{ width: props.width, height: props.height, borderRadius: props.borderRadius, backgroundColor: "#000000" }}
        />
        <Button
          accessibilityLabel={`room-video-${props.id}`}
          onPress={props.onToggle}
          class="items-center justify-center"
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, borderRadius: props.borderRadius, backgroundColor: props.playing ? "transparent" : "rgba(0,0,0,0.22)" }}
        >
          <If when={!props.playing}>
            <View class="items-center justify-center rounded-full" style={{ width: 46, height: 46, borderRadius: 999, backgroundColor: "rgba(0,0,0,0.42)", borderWidth: 1, borderColor: "rgba(255,255,255,0.5)" }}>
              <Image src={UI_ICONS.play} style={{ width: 18, height: 18, tintColor: "#ffffff" }} />
            </View>
          </If>
        </Button>
      </If>
      <If when={props.failed}>
        <View class="items-center justify-center" style={{ width: props.width, height: props.height, backgroundColor: "#111111" }}>
          <Text style={{ fontSize: 12, color: C.placeholder }}>视频加载失败</Text>
        </View>
      </If>
    </View>
  );
}

/** 房间聊天区背景色调色板：默认 / 浅色背景 / 深色背景。 */
interface RoomTonePalette {
  nick: string;
  memberInk: string;
  time: string;
  text: string;
  regular: string;
  secondary: string;
  placeholder: string;
  fill: string;
  fillLight: string;
  border: string;
  voiceBg: string;
  voiceTrack: string;
}

const ROOM_TONES: Record<"default" | "light" | "dark", RoomTonePalette> = {
  default: {
    nick: C.brand,
    memberInk: C.cyan,
    time: C.placeholder,
    text: C.text,
    regular: C.regular,
    secondary: C.secondary,
    placeholder: C.placeholder,
    fill: C.fill,
    fillLight: C.fillLight,
    border: C.border,
    voiceBg: "rgba(6,182,212,0.10)",
    voiceTrack: "rgba(6,182,212,0.18)",
  },
  light: {
    nick: C.brand,
    memberInk: "#0e7490",
    time: "#7c7591",
    text: "#1f1b2e",
    regular: "#3d3750",
    secondary: "#5c5570",
    placeholder: "#7c7591",
    fill: "rgba(255,255,255,0.84)",
    fillLight: "rgba(255,255,255,0.74)",
    border: "rgba(31,27,46,0.16)",
    voiceBg: "rgba(6,182,212,0.14)",
    voiceTrack: "rgba(6,182,212,0.22)",
  },
  dark: {
    nick: "#e4dfff",
    memberInk: "#ffffff",
    time: "rgba(245,243,252,0.78)",
    text: "#f5f3fc",
    regular: "rgba(245,243,252,0.90)",
    secondary: "rgba(245,243,252,0.78)",
    placeholder: "rgba(245,243,252,0.64)",
    fill: "rgba(18,20,28,0.66)",
    fillLight: "rgba(18,20,28,0.52)",
    border: "rgba(255,255,255,0.18)",
    voiceBg: "rgba(18,20,28,0.78)",
    voiceTrack: "rgba(255,255,255,0.34)",
  },
};

/**
 * NSH 原生 9-patch 气泡皮肤渲染器：
 * 实测宽高就绪后用 4 角不拉伸 + 4 边单轴拉伸 + 中心双轴拉伸绘制底板（避免拉伸变形），
 * 外层 `overflow: "visible"` 承载角标与 GIF 四角叠加图。
 */
function RoomSkinnedBubble(props: {
  layout: RoomBubbleLayout;
  decorations: RoomBubbleDecoration[];
  children?: JSX.Element;
}) {
  const box = signal<{ width: number; height: number }>({ width: 0, height: 0 });
  const cellView = (
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    imgW: number,
    imgH: number,
    image: string,
  ) => {
    if (dw <= 0 || dh <= 0 || sw <= 0 || sh <= 0) return null;
    const scaleX = dw / sw;
    const scaleY = dh / sh;
    return (
      <View
        style={{
          position: "absolute",
          left: dx,
          top: dy,
          width: dw,
          height: dh,
          overflow: "hidden",
          pointerEvents: "none",
        }}
      >
        <Image
          src={image}
          style={{
            position: "absolute",
            left: -sx * scaleX,
            top: -sy * scaleY,
            width: imgW * scaleX,
            height: imgH * scaleY,
            objectFit: "fill",
            pointerEvents: "none",
          }}
        />
      </View>
    );
  };

  const cells = () => {
    const { width, height } = box();
    const { image, slice, imageSize, scale } = props.layout;
    if (width <= 0 || height <= 0 || !slice || !imageSize) return null;
    const imgW = imageSize.width;
    const imgH = imageSize.height;
    const sL = slice.left;
    const sR = slice.right;
    const sT = slice.top;
    const sB = slice.bottom;
    const sMW = Math.max(0, imgW - sL - sR);
    const sMH = Math.max(0, imgH - sT - sB);
    let dL = sL / scale;
    let dR = sR / scale;
    let dT = sT / scale;
    let dB = sB / scale;
    if (dL + dR > width) {
      const k = width / (dL + dR);
      dL *= k;
      dR *= k;
    }
    if (dT + dB > height) {
      const k = height / (dT + dB);
      dT *= k;
      dB *= k;
    }
    const dMW = Math.max(0, width - dL - dR);
    const dMH = Math.max(0, height - dT - dB);
    return [
      cellView(0, 0, dL, dT, 0, 0, sL, sT, imgW, imgH, image),
      cellView(dL, 0, dMW, dT, sL, 0, sMW, sT, imgW, imgH, image),
      cellView(dL + dMW, 0, dR, dT, sL + sMW, 0, sR, sT, imgW, imgH, image),
      cellView(0, dT, dL, dMH, 0, sT, sL, sMH, imgW, imgH, image),
      cellView(dL, dT, dMW, dMH, sL, sT, sMW, sMH, imgW, imgH, image),
      cellView(dL + dMW, dT, dR, dMH, sL + sMW, sT, sR, sMH, imgW, imgH, image),
      cellView(0, dT + dMH, dL, dB, 0, sT + sMH, sL, sB, imgW, imgH, image),
      cellView(dL, dT + dMH, dMW, dB, sL, sT + sMH, sMW, sB, imgW, imgH, image),
      cellView(dL + dMW, dT + dMH, dR, dB, sL + sMW, sT + sMH, sR, sB, imgW, imgH, image),
    ];
  };

  return (
    <View
      onLayout={(event: { bounds: { size: { width: number; height: number } } }) => {
        const w = Math.round(event.bounds.size.width * 10) / 10;
        const h = Math.round(event.bounds.size.height * 10) / 10;
        if (w !== box().width || h !== box().height) box.set({ width: w, height: h });
      }}
      style={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        position: "relative",
        overflow: "visible",
        paddingTop: props.layout.paddingTop,
        paddingRight: props.layout.paddingRight,
        paddingBottom: props.layout.paddingBottom,
        paddingLeft: props.layout.paddingLeft,
      }}
    >
      <If when={box().width > 0 && box().height > 0 && props.layout.slice !== null && props.layout.imageSize !== null}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none" }}>
          {cells()}
        </View>
      </If>
      <If when={box().width <= 0 || box().height <= 0 || props.layout.slice === null || props.layout.imageSize === null}>
        <Image
          src={props.layout.image}
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, width: "100%", height: "100%", objectFit: "fill", pointerEvents: "none" }}
        />
      </If>
      {props.decorations.map((deco) => (
        <Image
          src={deco.image}
          style={{
            position: "absolute",
            ...(deco.top !== undefined ? { top: deco.top } : {}),
            ...(deco.right !== undefined ? { right: deco.right } : {}),
            ...(deco.bottom !== undefined ? { bottom: deco.bottom } : {}),
            ...(deco.left !== undefined ? { left: deco.left } : {}),
            ...(deco.width !== undefined ? { width: deco.width } : {}),
            ...(deco.height !== undefined ? { height: deco.height } : {}),
            objectFit: "contain",
            pointerEvents: "none",
            zIndex: 0,
          }}
        />
      ))}
      <View style={{ position: "relative", zIndex: 1 }}>
        {props.children}
      </View>
    </View>
  );
}

/** 单条消息卡片：头像/昵称/身份/引用/翻牌/媒体/直播卡/礼物/长文折叠/装扮。 */
function MessageCard(props: {
  message: RoomMessage;
  divider: string;
  compact: boolean;
  unreadDividerText: string;
  showUnreadDivider: boolean;
  canDelete?: boolean;
  onDelete?: () => void;
  ownerId: number;
  fontPx: number;
  expanded: boolean;
  quoteTone: RoomQuoteTone;
  arriving: boolean;
  failedAvatars: Set<string>;
  failedMedia: Set<string>;
  playingAudioId: string | null;
  audioState: string;
  audioProgress: number;
  audioError: string;
  playingVideoId: string | null;
  liveOnAir: boolean | null;
  showAvatarFrames?: boolean;
  bubbleSkinLayout?: RoomBubbleLayout | null;
  bubbleDecorations?: RoomBubbleDecoration[];
  tone?: RoomTonePalette;
  onAvatarFail: (key: string) => void;
  onMediaFail: (key: string) => void;
  onToggleExpand: () => void;
  onCopy: () => void;
  onReply: () => void;
  onContextMenu: (event: { pagePosition: { x: number; y: number } }) => void;
  onImagePress: () => void;
  onToggleAudio: () => void;
  onToggleVideo: () => void;
  onVideoEnd: () => void;
  onOpenLive: () => void;
  onOpenShare: () => void;
  onRowLayout?: (y: number) => void;
}) {
  const hovered = signal(false);
  const message = () => props.message;
  const fontPx = () => props.fontPx;
  const fontSm = () => Math.max(11, fontPx() - 1);
  const fontXs = () => Math.max(10, fontPx() - 2.5);
  const font2xs = () => Math.max(9.5, fontPx() - 3.5);
  const role = () => roomRoleLabel(message(), props.ownerId);
  const isOwner = () => role() === "房主";
  const isGuestMember = () => message().isMember && !isOwner();
  const accent = () => isGuestMember() ? C.guest : C.cyan;
  const hasQuote = () => message().kind !== "flip"
    && (message().replyToName !== "" || message().replyToText !== "" || message().replyToMessageId !== "");
  const replyLike = () => message().isMember && hasQuote();
  const palette = () => props.tone ?? ROOM_TONES.default;
  const nickColor = () => message().isMember
    ? (replyLike() ? palette().memberInk : (props.tone === ROOM_TONES.dark ? "#ffffff" : accent()))
    : message().kind === "gift" ? C.goldInk : palette().nick;
  const avatarFrameUrl = () => {
    if (!props.showAvatarFrames || !message().avatarFrame) return "";
    if (props.failedAvatars.has(`frame:${message().avatarFrame}`)) return "";
    return message().avatarFrame;
  };
  const skinLayout = () => (!isImage() && !isAudio() && !isVideo() && !isLive() && !isShare() && message().kind !== "flip" && message().kind !== "reply" && message().kind !== "gift")
    ? (props.bubbleSkinLayout ?? null)
    : null;
  const copyTarget = () => roomCopyPrimary(message());
  const canDelete = () => props.canDelete === true && props.onDelete !== undefined;
  const quoteColors = () => QUOTE_TONES[props.quoteTone];
  const isImage = () => message().kind === "image" && message().imageUrl !== "";
  const isAudio = () => message().audioUrl !== "";
  const isVideo = () => message().videoUrl !== "";
  const isLive = () => message().kind === "live";
  const isShare = () => message().kind === "share";
  const isSystem = () => message().kind === "system";
  const longText = () => Array.from(message().text).length > ROOM_LONG_TEXT_LIMIT;
  const audioTotal = () => Math.max(0, message().audioDurationMs / 1000);
  const audioPlaying = () => props.playingAudioId === message().id && props.audioState === "playing";
  const audioRatio = () => {
    if (props.playingAudioId !== message().id || audioTotal() <= 0) return 0;
    return Math.min(1, Math.max(0, props.audioProgress / audioTotal()));
  };
  const audioFailed = () => props.playingAudioId === message().id && props.audioError !== "";
  const audioTimeText = () => {
    const total = audioTotal();
    const current = props.playingAudioId === message().id ? props.audioProgress : 0;
    return formatDuration(props.playingAudioId === message().id && current > 0 ? current : total);
  };
  const videoPlaying = () => props.playingVideoId === message().id;
  const videoFailed = () => props.failedMedia.has(`video:${message().id}`);
  const bubbleBackground = () => {
    if (message().isMember) {
      if (replyLike()) return "#faf8fd";
      return isGuestMember() ? "rgba(255,118,145,0.14)" : "rgba(6,182,212,0.14)";
    }
    if (message().kind === "gift") return "rgba(213,154,54,0.14)";
    return C.fill;
  };
  const bubbleColor = () => {
    if (message().isMember) return replyLike() ? C.replyInk : C.text;
    if (message().kind === "gift") return C.goldInk;
    return "#4b465c";
  };
  const bubbleBorderColor = () => {
    if (!message().isMember || replyLike()) return undefined;
    return isGuestMember() ? "rgba(255,118,145,0.4)" : "rgba(6,182,212,0.4)";
  };
  const liveBadge = () => liveCardBadge(message(), props.liveOnAir);
  const videoBox = () => roomVideoBox(message());
  const imageBox = () => roomImageBox(message());

  return (
    <View
      testID={`room-message-${message().id}`}
      onLayout={(event: { bounds: { origin: { y: number } } }) => props.onRowLayout?.(event.bounds.origin.y)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onContextMenu={props.onContextMenu}
      style={{ paddingTop: props.compact ? 4 : 5, paddingBottom: props.compact ? 4 : 5, paddingLeft: 2, paddingRight: 2, borderRadius: 8, backgroundColor: props.arriving ? "rgba(6,182,212,0.12)" : undefined }}
    >
      <If when={props.divider !== ""}>
        <View class="flex-row justify-center" style={{ paddingTop: 8, paddingBottom: 4 }}>
          <Text style={{ fontSize: fontXs(), color: C.placeholder, lineHeight: fontXs() + 6 }}>{props.divider}</Text>
        </View>
      </If>
      <If when={props.showUnreadDivider}>
        <View testID="room-unread-divider" class="flex-row items-center" style={{ gap: 8, paddingTop: 12, paddingBottom: 6, marginLeft: 2, marginRight: 2 }}>
          <View style={{ flex: 1, height: 1, backgroundColor: "rgba(116,103,199,0.28)" }} />
          <Text style={{ fontSize: fontXs(), color: C.brand, lineHeight: fontXs() + 4 }}>{props.unreadDividerText}</Text>
          <View style={{ flex: 1, height: 1, backgroundColor: "rgba(116,103,199,0.28)" }} />
        </View>
      </If>
      <If when={isSystem()}>
        <View class="flex-row justify-center" style={{ paddingTop: 1, paddingBottom: 1 }}>
          <View style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "#f8f7fc" }}>
            <Text style={{ fontSize: fontXs(), color: C.placeholder, lineHeight: fontXs() + 6 }}>{message().text}</Text>
          </View>
        </View>
      </If>
      <If when={!isSystem()}>
        <View class="flex-row items-start" style={{ gap: 9 }}>
          <If when={props.compact}>
            <View class="items-center justify-center" style={{ width: 34, flexShrink: 0, paddingTop: 7 }}>
              <Text style={{ fontSize: font2xs(), color: C.placeholder, opacity: hovered() ? 1 : 0 }}>{roomCompactClock(message().msgTimeMs)}</Text>
            </View>
          </If>
          <If when={!props.compact}>
            <View style={{ position: "relative", width: 34, height: 34, marginTop: 2, flexShrink: 0 }}>
              <View class="items-center justify-center rounded-full overflow-hidden" style={{ position: "relative", width: 34, height: 34, backgroundImage: "linear-gradient(135deg, #67d9ea, #06b6d4)" }}>
                <Text style={{ fontSize: 14, fontWeight: 600, color: "#ffffff" }}>{initialOf(message().nick)}</Text>
                <If when={message().avatar !== "" && !props.failedAvatars.has(message().avatar)}>
                  <Image src={message().avatar} onError={() => props.onAvatarFail(message().avatar)} style={{ position: "absolute", left: 0, top: 0, width: 34, height: 34, borderRadius: 999, objectFit: "cover" }} />
                </If>
              </View>
              <If when={avatarFrameUrl() !== ""}>
                <Image
                  src={avatarFrameUrl()}
                  onError={() => props.onAvatarFail(`frame:${avatarFrameUrl()}`)}
                  style={{ position: "absolute", left: -5.4, top: -5.4, width: 44.8, height: 44.8, objectFit: "contain", pointerEvents: "none" }}
                />
              </If>
            </View>
          </If>

          <View class="flex-1 min-w-0">
            <If when={!props.compact}>
              <View class="flex-row items-center" style={{ position: "relative", gap: 6, marginBottom: 3 }}>
                <Text style={{ fontSize: fontSm(), fontWeight: 600, color: nickColor(), maxWidth: "50%", numberOfLines: 1 }}>{message().nick || "用户"}</Text>
                <If when={message().isMember}>
                  <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: accent() }}>
                    <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 15, color: "#ffffff" }}>{isOwner() ? "房主" : "成员"}</Text>
                  </View>
                </If>
                <If when={!message().isMember && message().level > 0}>
                  <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: C.warningBg, borderWidth: 1, borderColor: "#f3dca6" }}>
                    <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 14, color: C.warning }}>{`Lv${message().level}`}</Text>
                  </View>
                </If>
                <Text style={{ marginLeft: "auto", fontSize: font2xs(), color: palette().time, opacity: hovered() && (copyTarget() !== null || canDelete()) ? 0 : 1 }}>{roomClockTime(message().msgTimeMs)}</Text>
                <If when={copyTarget() !== null}>
                  <Button
                    accessibilityLabel={`room-copy-${message().id}`}
                    onPress={props.onCopy}
                    class={`items-center justify-center ${MOTION_SURFACE}`}
                    style={{ position: "absolute", right: canDelete() ? 24 : 0, top: -1, width: 20, height: 18, borderRadius: 4, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, opacity: hovered() ? 1 : 0, pointerEvents: hovered() ? "auto" : "none" }}
                  >
                    <Image src={UI_ICONS.copy} style={{ width: 11, height: 11, tintColor: C.secondary }} />
                  </Button>
                </If>
                <If when={canDelete()}>
                  <Button
                    accessibilityLabel={`room-delete-${message().id}`}
                    onPress={() => props.onDelete?.()}
                    class={`items-center justify-center ${MOTION_SURFACE}`}
                    style={{ position: "absolute", right: 0, top: -1, width: 20, height: 18, borderRadius: 4, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, opacity: hovered() ? 1 : 0, pointerEvents: hovered() ? "auto" : "none" }}
                  >
                    <Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: C.danger }} />
                  </Button>
                </If>
              </View>
            </If>

            <If when={hasQuote()}>
              <View
                class="flex-row items-baseline"
                style={{ alignSelf: "flex-start", gap: 6, maxWidth: "100%", marginBottom: 4, paddingLeft: 10, paddingRight: 10, paddingTop: 3, paddingBottom: 3, borderLeftWidth: 2, borderLeftColor: quoteColors().accent, borderRadius: 4, backgroundColor: "#faf9fd", borderTopRightRadius: 6, borderBottomRightRadius: 6 }}
              >
                <Text style={{ flexShrink: 0, maxWidth: "40%", fontSize: fontSm(), fontWeight: 600, color: quoteColors().ink, numberOfLines: 1 }}>{message().replyToName || "用户"}</Text>
                <Text style={{ fontSize: fontSm(), color: C.secondary, numberOfLines: 1 }}>{message().replyToText || "引用了一条消息"}</Text>
              </View>
            </If>

            <If when={message().kind === "flip"}>
              <View style={{ alignSelf: "flex-start", maxWidth: "100%", overflow: "hidden", borderRadius: 14, backgroundColor: "#faf9fd", borderWidth: 1, borderColor: "rgba(6,182,212,0.24)", borderTopLeftRadius: 6 }}>
                <View style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, gap: 6 }}>
                  <If when={message().audioUrl !== ""}>
                    <Button accessibilityLabel={`room-audio-${message().id}`} onPress={props.onToggleAudio} class={`flex-row items-center ${MOTION_SURFACE}`} style={{ gap: 8, minWidth: 168, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 10, backgroundColor: "rgba(6,182,212,0.10)" }}>
                      <View class="items-center justify-center rounded-full" style={{ width: 24, height: 24, backgroundColor: C.cyan }}>
                        <Image src={UI_ICONS.play} style={{ width: 11, height: 11, tintColor: "#ffffff" }} />
                      </View>
                      <View style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: "rgba(6,182,212,0.18)" }}>
                        <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${Math.round(audioRatio() * 100)}%` as `${number}%`, borderRadius: 2, backgroundColor: C.cyan }} />
                      </View>
                      <Text style={{ fontSize: 11, color: C.secondary }}>{audioTimeText()}</Text>
                    </Button>
                  </If>
                  <If when={message().videoUrl !== ""}>
                    <RoomVideo id={message().id} src={message().videoUrl} poster={message().videoPoster} width={videoBox().width} height={videoBox().height} borderRadius={10} playing={videoPlaying()} failed={videoFailed()} onToggle={props.onToggleVideo} onEnd={props.onVideoEnd} onFail={() => props.onMediaFail(`video:${message().id}`)} />
                  </If>
                  <If when={!isAudio() && !isVideo()}>
                    <Text style={{ fontSize: fontPx(), color: C.text, lineHeight: Math.round(fontPx() * 1.6) }}>{message().text}</Text>
                  </If>
                </View>
                <If when={message().replyToText !== "" || message().replyToName !== ""}>
                  <View class="flex-row items-start" style={{ gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, backgroundColor: C.fill, borderTopWidth: 1, borderTopColor: "rgba(6,182,212,0.3)" }}>
                    <View style={{ marginTop: 3, paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: "rgba(6,182,212,0.14)" }}>
                      <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 15, color: C.cyan }}>{message().replyToName || "提问"}</Text>
                    </View>
                    <Text style={{ flex: 1, fontSize: fontPx(), color: C.secondary, lineHeight: Math.round(fontPx() * 1.6) }}>{message().replyToText}</Text>
                  </View>
                </If>
              </View>
            </If>

            <If when={message().kind !== "flip" && skinLayout() !== null}>
              <RoomSkinnedBubble layout={skinLayout()!} decorations={props.bubbleDecorations ?? []}>
                <View style={{ maxWidth: 760 }}>
                  <Text style={{ fontSize: fontPx(), color: skinLayout()!.textColor, lineHeight: Math.round(fontPx() * 1.6) }}>{roomTextPreview(message().text, props.expanded)}</Text>
                  <If when={longText()}>
                    <Button accessibilityLabel={`room-expand-${message().id}`} onPress={props.onToggleExpand} style={{ alignSelf: "flex-start", paddingLeft: 0, paddingRight: 0, paddingTop: 3, paddingBottom: 0, backgroundColor: "transparent" }}>
                      <Text style={{ fontSize: fontSm(), color: skinLayout()!.textColor }}>{props.expanded ? "收起" : "展开全文"}</Text>
                    </Button>
                  </If>
                </View>
              </RoomSkinnedBubble>
            </If>

            <If when={message().kind !== "flip" && skinLayout() === null}>
              <View
                style={{
                  alignSelf: "flex-start",
                  maxWidth: "100%",
                  paddingLeft: isImage() || isAudio() || isVideo() || isLive() || isShare() ? 0 : 12,
                  paddingRight: isImage() || isAudio() || isVideo() || isLive() || isShare() ? 0 : 12,
                  paddingTop: isImage() || isAudio() || isVideo() || isLive() || isShare() ? 0 : 7,
                  paddingBottom: isImage() || isAudio() || isVideo() || isLive() || isShare() ? 0 : 7,
                  borderRadius: 14,
                  borderTopLeftRadius: 6,
                  backgroundColor: isImage() || isAudio() || isVideo() || isLive() || isShare() ? undefined : bubbleBackground(),
                  borderWidth: bubbleBorderColor() ? 1 : 0,
                  borderColor: bubbleBorderColor(),
                }}
              >
                <If when={isImage()}>
                  <Button accessibilityLabel={`room-image-${message().id}`} onPress={props.onImagePress} style={{ padding: 0, borderRadius: 14, borderWidth: 0, backgroundColor: "transparent", cursor: "zoom-in" }}>
                    <If when={!props.failedMedia.has(message().id)}>
                      <Image src={message().imageUrl} onError={() => props.onMediaFail(message().id)} style={{ width: imageBox().width, height: imageBox().height, borderRadius: 14, backgroundColor: C.fill, objectFit: "cover" }} />
                    </If>
                    <If when={props.failedMedia.has(message().id)}>
                      <Text style={{ fontSize: 12, color: C.placeholder }}>图片加载失败</Text>
                    </If>
                  </Button>
                </If>

                <If when={isAudio()}>
                  <View style={{ gap: 4 }}>
                    <Button
                      accessibilityLabel={`room-audio-${message().id}`}
                      onPress={props.onToggleAudio}
                      class={`flex-row items-center ${MOTION_SURFACE}`}
                      style={{ gap: 8, minWidth: 168, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 10, backgroundColor: "rgba(6,182,212,0.10)" }}
                    >
                      <View class="items-center justify-center rounded-full" style={{ width: 24, height: 24, backgroundColor: C.cyan }}>
                        <If when={audioPlaying()}>
                          <Text style={{ fontSize: 11, fontWeight: 700, color: "#ffffff" }}>Ⅱ</Text>
                        </If>
                        <If when={!audioPlaying()}>
                          <Image src={UI_ICONS.play} style={{ width: 11, height: 11, tintColor: "#ffffff" }} />
                        </If>
                      </View>
                      <View style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: "rgba(6,182,212,0.18)" }}>
                        <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${Math.round(audioRatio() * 100)}%` as `${number}%`, borderRadius: 2, backgroundColor: C.cyan }} />
                      </View>
                      <Text style={{ fontSize: 11, color: C.secondary }}>{audioTimeText()}</Text>
                    </Button>
                    <If when={audioFailed()}>
                      <Text style={{ fontSize: 11, color: C.dangerInk }}>{props.audioError}</Text>
                    </If>
                    <If when={!isRoomPlaceholderText(message().text)}>
                      <Text style={{ fontSize: fontPx(), color: C.regular, lineHeight: Math.round(fontPx() * 1.6) }}>{message().text}</Text>
                    </If>
                  </View>
                </If>

                <If when={isVideo()}>
                  <RoomVideo id={message().id} src={message().videoUrl} poster={message().videoPoster} width={videoBox().width} height={videoBox().height} borderRadius={14} playing={videoPlaying()} failed={videoFailed()} onToggle={props.onToggleVideo} onEnd={props.onVideoEnd} onFail={() => props.onMediaFail(`video:${message().id}`)} />
                </If>

                <If when={isLive()}>
                  <Button
                    accessibilityLabel={`room-live-${message().id}`}
                    onPress={props.onOpenLive}
                    disabled={message().liveId === ""}
                    class={`overflow-hidden ${MOTION_SURFACE}`}
                    style={{ width: 272, padding: 0, borderRadius: 14, backgroundColor: C.fill, borderTopLeftRadius: 6 }}
                  >
                    <View style={{ width: 272, height: 363, borderRadius: 14, overflow: "hidden", backgroundColor: "#f5f3fb" }}>
                      <If when={message().liveCover !== "" && !props.failedMedia.has(`live:${message().id}`)}>
                        <Image src={message().liveCover} onError={() => props.onMediaFail(`live:${message().id}`)} style={{ width: 272, height: 363, objectFit: "cover" }} />
                      </If>
                      <If when={message().liveCover === "" || props.failedMedia.has(`live:${message().id}`)}>
                        <View class="items-center justify-center" style={{ width: 272, height: 363, backgroundColor: C.lives }}>
                          <Image src={UI_ICONS.camera} style={{ width: 30, height: 30, tintColor: "#ffffff" }} />
                        </View>
                      </If>
                      <View class="items-center justify-center" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.22)" }}>
                        <View class="items-center justify-center rounded-full" style={{ width: 46, height: 46, borderRadius: 999, backgroundColor: "rgba(0,0,0,0.42)", borderWidth: 1, borderColor: "rgba(255,255,255,0.5)" }}>
                          <Image src={UI_ICONS.play} style={{ width: 18, height: 18, tintColor: "#ffffff" }} />
                        </View>
                      </View>
                      <View style={{ position: "absolute", left: 6, top: 6, paddingLeft: 7, paddingRight: 7, paddingTop: 1, paddingBottom: 1, borderRadius: 6, backgroundColor: LIVE_BADGE_COLORS[liveBadge().type] || C.lives }}>
                        <Text style={{ fontSize: fontXs(), fontWeight: 600, lineHeight: 17, color: "#ffffff" }}>{liveBadge().text}</Text>
                      </View>
                    </View>
                    <View style={{ width: 272, gap: 5, paddingLeft: 6, paddingRight: 6, paddingTop: 10, paddingBottom: 5 }}>
                      <Text style={{ fontSize: fontPx(), lineHeight: Math.round(fontPx() * 1.5), color: C.text, numberOfLines: 2 }}>{liveShareTitle(message().text) || "快来看看吧"}</Text>
                      <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                        <Text style={{ fontSize: fontXs(), color: C.placeholder }}>{message().liveStartTime > 0 ? roomShortDateTime(message().liveStartTime) : ""}</Text>
                        <If when={message().liveId !== ""}>
                          <View class="flex-row items-center" style={{ gap: 2 }}>
                            <Text style={{ fontSize: fontXs(), color: C.secondary }}>{liveBadge().type === "playback" ? "观看回放" : "进入直播"}</Text>
                            <Image src={UI_ICONS.arrowRight} style={{ width: 11, height: 11, tintColor: C.secondary }} />
                          </View>
                        </If>
                      </View>
                    </View>
                  </Button>
                </If>

                <If when={isShare()}>
                  <Button
                    accessibilityLabel={`room-share-${message().id}`}
                    onPress={props.onOpenShare}
                    disabled={message().shareUrl === ""}
                    class={`overflow-hidden ${MOTION_SURFACE}`}
                    style={{ width: 272, padding: 0, borderRadius: 12, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, alignItems: "stretch" }}
                  >
                    <View class="flex-row items-center" style={{ gap: 10, paddingLeft: 12, paddingRight: 10, paddingTop: 10, paddingBottom: 10 }}>
                      <View class="flex-1 min-w-0" style={{ gap: 4 }}>
                        <Text style={{ fontSize: fontPx(), fontWeight: 600, lineHeight: Math.round(fontPx() * 1.45), color: message().shareUrl !== "" ? C.brandInk : C.text, numberOfLines: 2 }}>
                          {webShareTitle(message().text) || message().shareDesc || "网页分享"}
                        </Text>
                        <If when={message().shareDesc !== "" && webShareTitle(message().text) !== ""}>
                          <Text style={{ fontSize: fontSm(), color: C.secondary, numberOfLines: 1 }}>{message().shareDesc}</Text>
                        </If>
                        <View class="flex-row items-center" style={{ gap: 4, marginTop: 2 }}>
                          <Image src={UI_ICONS.link} style={{ width: 10, height: 10, tintColor: C.placeholder }} />
                          <Text style={{ fontSize: fontXs(), color: C.placeholder }}>网页分享</Text>
                          <If when={message().shareUrl !== ""}>
                            <Text style={{ fontSize: fontXs(), color: C.secondary, marginLeft: "auto" }}>打开网页</Text>
                          </If>
                        </View>
                      </View>
                      <View class="items-center justify-center overflow-hidden" style={{ width: 64, height: 64, borderRadius: 8, backgroundColor: C.fill, flexShrink: 0 }}>
                        <If when={message().shareCover !== "" && !props.failedMedia.has(`share:${message().id}`)}>
                          <Image src={message().shareCover} onError={() => props.onMediaFail(`share:${message().id}`)} style={{ width: 64, height: 64, objectFit: "cover" }} />
                        </If>
                        <If when={message().shareCover === "" || props.failedMedia.has(`share:${message().id}`)}>
                          <Image src={UI_ICONS.link} style={{ width: 22, height: 22, tintColor: C.placeholder }} />
                        </If>
                      </View>
                    </View>
                  </Button>
                </If>

                <If when={!isImage() && !isAudio() && !isVideo() && !isLive() && !isShare()}>
                  <View style={{ maxWidth: 760 }}>
                    <Text style={{ fontSize: fontPx(), color: bubbleColor(), lineHeight: Math.round(fontPx() * 1.6) }}>{roomTextPreview(message().text, props.expanded)}</Text>
                    <If when={longText()}>
                      <Button accessibilityLabel={`room-expand-${message().id}`} onPress={props.onToggleExpand} style={{ alignSelf: "flex-start", paddingLeft: 0, paddingRight: 0, paddingTop: 3, paddingBottom: 0, backgroundColor: "transparent" }}>
                        <Text style={{ fontSize: fontSm(), color: C.cyanDeep }}>{props.expanded ? "收起" : "展开全文"}</Text>
                      </Button>
                    </If>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

/** 未登录门禁。由 App 在房间页会话边界外渲染，登录后整个 RoomsPage 才会挂载。 */
export function RoomsLoginGate(props: { onOpenAccount: () => void }) {
  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      <View class="flex-1 min-h-0 flex-row" style={{ gap: 14, paddingLeft: 14, paddingRight: 14, paddingTop: 14, paddingBottom: dockReserve(windowSize().height) }}>
        <View class="flex-1 items-center justify-center">
          <View testID="rooms-login-gate" class="items-center rounded-2xl" style={{ width: 540, paddingLeft: 38, paddingRight: 38, paddingTop: 36, paddingBottom: 34, gap: 14, backgroundColor: "rgba(255,255,255,0.9)", borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 12, blur: 32, spread: 0, color: "rgba(55,42,108,0.08)" }] }}>
            <View class="items-center justify-center rounded-full" style={{ width: 76, height: 76, borderRadius: 999, backgroundColor: "rgba(6,182,212,0.12)", borderWidth: 1, borderColor: "rgba(6,182,212,0.22)" }}>
              <Image src={UI_ICONS.dockRoom} style={{ width: 30, height: 30, tintColor: C.cyan }} />
            </View>
            <Text style={{ fontSize: 19, fontWeight: 700, color: C.text }}>登录后查看关注房间</Text>
            <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary, textAlign: "center" }}>
              房间列表来自口袋48账号的关注成员，登录后可查看 TA 们房间里的消息（文字 / 图片 / 语音 / 回复等）。
            </Text>
            <View class="flex-row items-center" style={{ gap: 8, marginTop: 2 }}>
              {[{ icon: UI_ICONS.starFilled, label: "关注同步" }, { icon: UI_ICONS.dockRoom, label: "房间消息" }, { icon: UI_ICONS.camera, label: "直播回放" }].map((point) => (
                <View class="flex-row items-center" style={{ gap: 5, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 999, backgroundColor: C.fill }}>
                  <Image src={point.icon} style={{ width: 12, height: 12, tintColor: C.cyanInk }} />
                  <Text style={{ fontSize: 11, fontWeight: 500, color: C.secondary }}>{point.label}</Text>
                </View>
              ))}
            </View>
            <Button
              testID="room-open-account"
              accessibilityLabel="room-open-account"
              onPress={props.onOpenAccount}
              class={`rounded-full items-center justify-center ${MOTION_SURFACE}`}
              style={{ marginTop: 4, paddingLeft: 24, paddingRight: 24, paddingTop: 10, paddingBottom: 10, backgroundImage: "linear-gradient(135deg, #2fcfe6, #06b6d4)", boxShadow: [{ x: 0, y: 8, blur: 18, spread: -4, color: "rgba(6,182,212,0.45)" }] }}
            >
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>去设置页登录</Text>
            </Button>
          </View>
        </View>
      </View>
    </View>
  );
}

export function RoomsPage(props: {
  store: AppStore;
  onOpenAccount: () => void;
  active: () => boolean;
  onOpenMessages: () => void;
  onOpenMember?: (userId: number) => void;
  temporaryMember?: () => number | null;
  temporaryRoomKind?: () => "room" | "small" | null;
  onTemporaryMemberHandled?: () => void;
}) {
  const account = () => props.store.account();
  /** 发翻牌弹窗开关（入口在资料卡，仅口袋已关注的非官方成员可见） */
  const fanpaiOpen = signal(false);
  /** 关注来源：口袋账号关注 ∪ 本机关注，屏蔽优先。 */
  const followSourceOf = (member: RoomEntry): RoomFollowSource | undefined =>
    roomFollowSource(member.followed, props.store.follows.pocketIds().has(member.userId), member.blocked);
  const followed = (): RoomEntry[] => {
    const snapshot = props.store.membersSnapshot();
    const entries: RoomEntry[] = [
      ...snapshot.members.map(roomEntryFromMember),
      ...snapshot.officials.map(roomEntryFromOfficial),
    ];
    return entries.filter((member) => followSourceOf(member) !== undefined);
  };
  const settingValue = (key: string): string => props.store.settingsSnapshot().find((entry) => entry.key === key)?.value || "";
  const bodyFontSize = (): number => (settingValue("messageFontSize") === "compact" ? 12 : settingValue("messageFontSize") === "large" ? 15 : 13);
  const displayPrefs = () => props.store.roomMessageDisplay();
  const roomBubbleSkins = createRoomBubbleSkinStore((bubbleId) => props.store.rooms.fetchBubbleSkin(bubbleId));
  const bgImageState = signal<"loading" | "loaded" | "error">("loading");
  const bgImagePosition = signal("center");
  const unreadBatch = () => props.store.unread.snapshot();

  // ===== 左列：关注房间 =====
  const loadingRooms = signal(false);
  const liveRefreshing = signal(false);
  const loadError = signal("");
  const roomMemberIds = signal<Set<string>>(new Set<string>());
  const memberServerIds = signal<Map<number, string>>(new Map());
  const memberChannelIds = signal<Map<number, string>>(new Map());
  const mapLoaded = signal(false);
  const knownChannels = new Map<number, string>();
  const closureOverrides = signal<Map<number, "open" | "closed">>(new Map());
  const closureVerdicts = signal<Map<string, RoomClosureVerdict>>(new Map());
  const closureChecked = new Set<string>();
  const closureChecking = new Set<string>();
  const previewOverride = signal<Map<number, { text: string; time: number }>>(new Map());
  const liveMap = signal<Map<number, LiveItem>>(new Map());
  const liveLoaded = signal(false);
  let lastLiveFetchedAt = 0;
  /** 左列稳定顺序：读掉未读不立即重排，等下一次自然排序。 */
  const roomOrder = signal<number[] | null>(null);
  let sortedUnreadIds = new Set<number>();
  let sortedUnreadLatest = new Map<number, number>();
  /** serverId → 房间服务器图标；到达后覆盖成员 / 官方头像。 */
  const serverIcons = signal<Map<string, string>>(new Map());

  // ===== 选中房间与频道 =====
  const selectedUserId = signal(0);
  const overview = signal<RoomOverview | null>(null);
  const serverDetail = signal<RoomServerDetail | null>(null);
  const serverDetailLoading = signal(false);
  let serverDetailCache = new Map<string, RoomServerDetail>();
  let serverDetailRequest = "";
  const viewMode = signal<ViewMode>("room");
  const scope = signal<Scope>("homeowner");
  const scopeReloading = signal(false);
  const smallChannelId = signal("");
  const smallQuestion = signal<RoomQuestion | null>(null);
  const smallQuestionLoading = signal(false);
  const smallGate = signal<RoomGate | null>(null);
  const smallClosed = signal(false);
  const smallGateCleared = signal(false);
  const smallAccessDenied = signal("");
  const smallAnswer = signal("");
  const smallSubmitting = signal(false);
  const smallAnswerError = signal("");
  let smallGateToken = 0;
  let smallGatePromise: Promise<void> | null = null;
  const roomPermission = signal<RoomPermission | null>(null);
  const roomClosed = signal(false);
  const smallPreviewMode = signal(false);
  const alertsMenuOpen = signal(false);
  const changingAlert = signal<"room" | "small" | "live" | null>(null);
  const previewEnabled = (): boolean =>
    props.store.settingsSnapshot().find((entry) => entry.key === "smallRoomQChatPreview")?.value === "1";
  const showRoomMessages = (): boolean => !smallLocked() || smallPreviewMode();
  const giftOpen = signal(false);
  const giftAccount = (): string => {
    const current = account();
    return `${current.loggedIn ? 1 : 0}|${current.userId}|${current.savedAtMs}`;
  };
  let permissionChannel = "";

  // ===== 消息流 =====
  const messages = signal<RoomMessage[]>([]);
  const chatStatus = signal<ChatStatus>("idle");
  const chatStatusText = signal("");
  const loadingMore = signal(false);
  const historyExhausted = signal(false);
  const chatEpoch = signal(0);
  const atBottom = signal(true);
  const newCount = signal(0);
  const unreadAnchor = signal<UnreadAnchor | null>(null);
  let historyCursor = 0;
  let historyMissStreak = 0;
  let historyLoadArmed = true;
  let lastHistoryLoadFinishedAt = 0;
  let selectRequestId = 0;
  let lastScrollTop = -1;
  let entryMarkDepth = 0;
  let markingRead = false;
  let listRef: ScrollRef | undefined;
  let scrollToEndTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScrollOffset = 0;
  let lastContentHeight = 0;
  let lastViewportHeight = 0;
  let pendingHistoryAnchor: { offsetY: number; contentHeight: number; requestId: number; userId: number; channel: string; scopeValue: Scope } | null = null;

  // ===== 精华 / 消息字号 / 展开 =====
  const essenceMessages = signal<RoomMessage[]>([]);
  const essenceLoading = signal(false);
  const essenceExhausted = signal(false);
  const essenceOpen = signal(false);
  let essenceCursor = 0;
  const fontMenuOpen = signal(false);
  const expandedMessages = signal<Set<string>>(new Set<string>());
  const arrangingIds = signal<Set<string>>(new Set<string>());
  let arrivingTimer: ReturnType<typeof setTimeout> | undefined;
  const failedAvatars = signal<Set<string>>(new Set<string>());
  const failedMedia = signal<Set<string>>(new Set<string>());

  // ===== 语音 / 图片预览 =====
  const playingAudioId = signal<string | null>(null);
  const audioState = signal("idle");
  const audioProgress = signal(0);
  const audioError = signal("");
  let audioPlayer: AudioPlayer | undefined;
  const playingVideoId = signal<string | null>(null);
  const preview = signal<{ items: RoomImagePreviewItem[]; index: number; from: "room" | "album" | "essence" | "date"; starName: string } | null>(null);
  const imageDownloading = signal(false);
  const hideSmall = signal(false);

  // ===== 输入条 =====
  const sendText = signal("");
  const replyTarget = signal<RoomReplyTarget | null>(null);
  const sendBusy = signal(false);
  const sendCooldownLeft = signal(0);
  const composing = signal(false);
  let cooldownTimer: ReturnType<typeof setInterval> | undefined;
  const qchatOptIn = signal(true);
  const markAllBusy = signal(false);
  const qchatConnected = signal(false);
  const qchatStatus = signal("off");
  const qchatHint = signal("");
  const qchatConnectingSlow = signal(false);
  const qchatRetryBusy = signal(false);
  let qchatSlowTimer: ReturnType<typeof setTimeout> | undefined;
  let qchatChannel: { serverId: string; channelId: string } | null = null;
  let realtimeTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let lastMessagePollAt = 0;
  let lastMessagePollChannel = "";

  // ===== 成员关注：口袋账号（双写）与本机 =====
  const pocketFollowBusy = signal(false);
  const localFollowBusy = signal(false);
  /** 右栏按钮悬停态：NSH 的 hoverStyle 只管容器本身，子文本颜色靠这个信号切换。 */
  const railHover = signal("");
  function leaveRailHover(key: string) {
    if (railHover() === key) railHover.set("");
  }

  // ===== 弹层：确认 / 菜单 / 临时房间 / 删除 / 相册批量 / 按日期历史 =====
  const confirmDialog = signal<ConfirmKind | null>(null);
  const menu = signal<{ x: number; y: number; target: MenuTarget } | null>(null);
  const temporaryRoom = signal<RoomEntry | null>(null);
  const temporaryChannel = signal<{ serverId: string; channelId: string } | null>(null);
  const deleteTarget = signal<RoomMessage | null>(null);
  const deletedMessageIds = new Set<string>();
  const deletedClientIds = new Set<string>();
  const albumConfirmOpen = signal(false);
  const albumFilterSmall = signal(true);
  const albumDownloading = signal(false);
  const albumProgress = signal<RoomAlbumDownloadProgress | null>(null);
  const dateDialogOpen = signal(false);
  const dateValue = signal(roomLocalDateString(Date.now()));
  const dateMessages = signal<RoomMessage[]>([]);
  const dateLoading = signal(false);
  const dateLoadingMore = signal(false);
  const dateExhausted = signal(false);
  const dateError = signal("");
  const dateEmpty = signal(false);
  const dateMissedDay = signal(false);
  const dateFallbackDate = signal("");
  const dateChannel = signal<RoomDateChannelLike | null>(null);
  const dateScope = signal<Scope>("homeowner");
  const dateArchiveStart = signal(ROOM_ARCHIVE_START);
  const dateArchiveFromJoin = signal(false);
  const dateHasQueried = signal(false);
  const unreadJumped = signal(false);
  const unreadDividerY = signal(0);
  let dateCursor = 0;
  let dateRequestId = 0;
  let dateListRef: ScrollRef | undefined;
  let dateContentHeight = 0;
  let dateScrollOffset = 0;
  let datePendingAnchor: { offsetY: number; contentHeight: number } | null = null;
  let albumPollTimer: ReturnType<typeof setInterval> | undefined;
  let lastTemporarySignature = "";

  function stopAudio() {
    if (audioPlayer) {
      try { audioPlayer.dispose(); } catch {}
      audioPlayer = undefined;
    }
    playingAudioId.set(null);
    audioState.set("idle");
    audioProgress.set(0);
    audioError.set("");
  }

  function stopVideo() {
    playingVideoId.set(null);
  }

  // ===== 左列排序与预览 =====
  const isPinned = (userId: number): boolean => props.store.rooms.pins.snapshot().includes(userId);
  const liveFor = (userId: number): LiveItem | null => liveMap().get(userId) ?? null;
  const visibleRooms = (): RoomEntry[] => {
    const ids = roomMemberIds();
    const rooms = followed().filter((member) => ids.has(String(member.userId)));
    const temp = temporaryRoom();
    if (temp && !rooms.some((member) => member.userId === temp.userId)) return [temp, ...rooms];
    return rooms;
  };
  const hiddenRoomCount = (): number => {
    if (!mapLoaded()) return 0;
    const ids = roomMemberIds();
    const shown = followed().filter((member) => ids.has(String(member.userId))).length;
    return Math.max(0, followed().length - shown);
  };
  const liveCount = (): number => visibleRooms().filter((member) => liveFor(member.userId) !== null).length;

  /** 原版 pickClosureHints：由未读快照的关闭频道与当前房间频道核对关闭线索。 */
  const closureHints = (): Map<number, RoomClosureChannel> => {
    const channels = memberChannelIds();
    const servers = memberServerIds();
    const rooms: { userId: number; serverId: string; channelId: string }[] = [];
    for (const member of visibleRooms()) {
      if (member.official || member.temporary) continue;
      const channelId = channels.get(member.userId) || knownChannels.get(member.userId) || "";
      const serverId = servers.get(member.userId) || "";
      if (!channelId || !serverId) continue;
      rooms.push({ userId: member.userId, serverId, channelId });
    }
    const batch = unreadBatch();
    const closed = (batch.closedChannels || []).map((item) => ({
      channelId: item.channelId,
      serverId: item.serverId,
    }));
    return pickClosureHints(closed, rooms);
  };

  /** 原版 closureOf：override > 复核结论/线索。 */
  const closureOf = (userId: number): RoomClosureChannel | null | undefined => {
    const member = visibleRooms().find((item) => item.userId === userId);
    if (!member || member.official || member.temporary) return undefined;
    const archive = closureHints().get(userId) ?? null;
    const channelId = memberChannelIds().get(userId) || knownChannels.get(userId) || "";
    const verdict = channelId ? closureVerdicts().get(channelId) : undefined;
    return resolveRoomClosure({
      archive,
      verdict,
      override: closureOverrides().get(userId),
    });
  };
  const isRoomClosedFor = (userId: number): boolean => closureOf(userId) !== undefined;

  /** 仅对带关闭线索且未复核的房间调 room/info；网络错误按 failed 回落线索。 */
  async function verifyClosureHints() {
    const hints = closureHints();
    if (hints.size === 0) return;
    const channels = memberChannelIds();
    const rooms = new Map(visibleRooms().map((member) => [member.userId, member] as const));
    const pending: { userId: number; channelId: string }[] = [];
    for (const userId of hints.keys()) {
      const member = rooms.get(userId);
      if (!member || member.official) continue;
      const channelId = channels.get(userId) || knownChannels.get(userId) || "";
      if (!channelId) continue;
      if (closureOverrides().get(userId) === "open") continue;
      if (closureVerdicts().has(channelId) || closureChecked.has(channelId) || closureChecking.has(channelId)) continue;
      pending.push({ userId, channelId });
    }
    if (pending.length === 0) return;
    let settled = false;
    for (const item of pending) {
      if (closureChecking.has(item.channelId)) continue;
      closureChecking.add(item.channelId);
      let verdict: RoomClosureVerdict = "failed";
      try {
        const inspected = await props.store.rooms.inspectChannel(item.channelId, false);
        if (inspected.status === "ok") {
          verdict = inspected.closed ? "closed" : "open";
        } else {
          const msg = inspected.status === "gated" ? (inspected.gate?.message || "") : inspected.message;
          verdict = msg.includes("关闭") ? "closed" : "failed";
        }
      } catch (caught) {
        verdict = errorText(caught).includes("关闭") ? "closed" : "failed";
      } finally {
        closureChecking.delete(item.channelId);
        closureChecked.add(item.channelId);
      }
      const next = new Map(closureVerdicts());
      next.set(item.channelId, verdict);
      closureVerdicts.set(next);
      settled = true;
    }
    if (settled && mapLoaded()) reorderRoomList();
  }

  const roomSortKey = (member: RoomEntry): RoomSortKey => {
    const roomUnread = unreadRoomOf(unreadBatch(), member.userId);
    return {
      // 临时房间按真实标记参与排序（临时优先）；关闭态按原版线索 + room/info 复核后沉底。
      temporary: member.temporary === true,
      pinned: isPinned(member.userId),
      closed: isRoomClosedFor(member.userId),
      live: liveFor(member.userId) !== null,
      unread: unreadCountOf(unreadBatch(), member.userId) > 0,
      latestTime: roomUnread?.latestTime ?? 0,
      nickname: memberDisplayName(member),
    };
  };
  const sortedRooms = (): RoomEntry[] => sortRoomEntries(visibleRooms(), roomSortKey);
  const currentUnreadSortState = (): { ids: Set<number>; latest: Map<number, number> } => {
    const ids = new Set<number>();
    const latest = new Map<number, number>();
    const batch = unreadBatch();
    for (const member of visibleRooms()) {
      if (unreadCountOf(batch, member.userId) <= 0) continue;
      ids.add(member.userId);
      latest.set(member.userId, unreadRoomOf(batch, member.userId)?.latestTime ?? 0);
    }
    return { ids, latest };
  };
  /** 自然排序唯一入口：重算顺序并把当前未读水位记为已排序基线。 */
  function reorderRoomList() {
    const nextOrder = sortedRooms().map((member) => member.userId);
    roomOrder.set(nextOrder);
    const unread = currentUnreadSortState();
    sortedUnreadIds = unread.ids;
    sortedUnreadLatest = unread.latest;
  }
  /** 展示顺序读取稳定顺序；未收录的新房间用当前排序键追加，避免旧顺序吞掉新关注。 */
  const orderedRooms = (): RoomEntry[] => {
    const rooms = visibleRooms();
    const order = roomOrder();
    if (order === null) return sortedRooms();
    const byId = new Map(rooms.map((member) => [member.userId, member] as const));
    const out: RoomEntry[] = [];
    for (const userId of order) {
      const member = byId.get(userId);
      if (member) {
        out.push(member);
        byId.delete(userId);
      }
    }
    if (byId.size > 0) out.push(...sortRoomEntries(Array.from(byId.values()), roomSortKey));
    return out;
  };
  const unreadFor = (userId: number): number => unreadCountOf(unreadBatch(), userId);
  const previewOfMessage = (message: RoomMessage): string => {
    const text = message.text || "";
    if (message.kind === "reply" && message.replyToName !== "") {
      return `[回复 ${message.replyToName}] ${text || message.replyToText || ""}`;
    }
    if (message.kind === "flip" && message.replyToText !== "") {
      return `[提问 ${message.replyToText}]${!isRoomPlaceholderText(text) ? ` ${text}` : ""}`;
    }
    if (message.kind === "system" || message.kind === "vote") return text;
    return isRoomPlaceholderText(text) && text === "" ? "" : text;
  };
  const notePreview = (message: RoomMessage) => {
    const userId = selectedUserId();
    if (!userId || viewMode() !== "room") return;
    const time = message.msgTimeMs || Date.now();
    const current = previewOverride().get(userId);
    if (current && current.time > time) return;
    const next = new Map(previewOverride());
    next.set(userId, { text: previewOfMessage(message), time });
    previewOverride.set(next);
  };
  const roomPreviewFor = (member: RoomEntry): string => {
    const roomUnread = unreadRoomOf(unreadBatch(), member.userId);
    const channelId = roomUnread?.channelId || knownChannels.get(member.userId) || "";
    let entry = channelId
      ? unreadBatch().previews.find((item) => item.channelId === channelId)
      : undefined;
    if (!entry) {
      const serverId = memberServerIds().get(member.userId) || "";
      if (serverId) {
        entry = unreadBatch()
          .previews
          .filter((item) => item.serverId === serverId)
          .sort((left, right) => right.msgTime - left.msgTime)[0];
      }
    }
    const override = previewOverride().get(member.userId);
    if (override && (!entry || override.time >= entry.msgTime)) {
      return roomPreviewText(override.text, 40);
    }
    if (!entry) return "";
    return roomPreviewText(roomPreviewFromRawContent(entry.msgContent), 40);
  };

  const activeMember = (): RoomEntry | null => visibleRooms().find((member) => member.userId === selectedUserId()) ?? null;
  const roomChannelId = (): string => overview()?.channels[0]?.channelId || "";
  const smallActive = (): boolean => viewMode() === "small" && smallChannelId() !== "";
  const activeChannelId = (): string => smallActive() ? smallChannelId() : roomChannelId();
  const activeServerId = (): string => overview()?.serverId || "";
  const readTarget = (): ViewMode => smallActive() ? "small" : "room";

  const channelMeta = (channelId: string): { name: string; icon: string } => {
    const detail = serverDetail();
    const found = detail?.channels.find((channel) => channel.channelId === channelId);
    if (found) return { name: found.channelName || "", icon: found.icon || "" };
    if (channelId === roomChannelId()) {
      const overviewChannel = overview()?.channels.find((channel) => channel.channelId === channelId);
      return { name: overviewChannel?.channelName || "", icon: "" };
    }
    return { name: "", icon: "" };
  };
  const roomChannelName = (): string => channelMeta(roomChannelId()).name;
  const smallChannelName = (): string => channelMeta(smallChannelId()).name || "小房间";
  const roomChannelIcon = (): string => channelMeta(roomChannelId()).icon;
  const smallChannelIcon = (): string => channelMeta(smallChannelId()).icon;
  const headerSubtitle = (): string => {
    const live = liveFor(selectedUserId());
    if (live?.title) return live.title;
    const serverName = serverDetail()?.serverName || overview()?.serverName || "";
    const channelName = smallActive() ? smallChannelName() : roomChannelName();
    if (serverName && channelName) return `${serverName} · ${channelName}`;
    return serverName || channelName || "房间留言";
  };

  const smallRequiresAnswer = (): boolean => smallRoomRequiresAnswer({
    hasChannel: smallChannelId() !== "",
    hasQuestion: smallQuestion() !== null,
    unlocked: props.store.rooms.isUnlocked(smallChannelId(), smallQuestion()?.questionId),
  });
  const smallGateNotice = (): RoomGate | null => {
    if (smallClosed()) return null;
    if (smallAccessDenied() !== "") {
      return { kind: "unknown", status: 403, message: smallAccessDenied() };
    }
    const gate = smallGate();
    if (gate && gate.kind === "unknown" && gate.message !== "") return gate;
    return smallRoomGateNotice(gate);
  };
  const smallLocked = (): boolean => smallActive() && !smallClosed() && (smallRequiresAnswer() || smallGateNotice() !== null);
  const smallTabLocked = (): boolean =>
    !smallClosed()
    && (smallRequiresAnswer() || (smallGateNotice() !== null && smallGateNotice()!.kind !== "unknown"));
  const smallGateHintText = (): string => {
    const notice = smallGateNotice();
    if (notice?.kind === "unknown") {
      return "暂时无法确认入房权限，条件满足后重新进入或重试即可查看";
    }
    return smallRoomGateHint(notice);
  };
  const smallRoomPreview = (): { text: string; starName: string; msgTime: number } | null => {
    const channel = smallChannelId();
    if (!channel) return null;
    const entry = unreadBatch().previews.find((item) => item.channelId === channel);
    if (!entry) return null;
    const text = roomPreviewText(roomPreviewFromRawContent(entry.msgContent), 80);
    if (!text) return null;
    return { text, starName: entry.starName || "", msgTime: entry.msgTime || 0 };
  };
  const smallAlertsAvailable = (): boolean =>
    smallChannelId() !== ""
    && !smallClosed()
    && smallGateCleared()
    && !smallRequiresAnswer()
    && smallGateNotice() === null
    && !smallQuestionLoading()
    && !smallPreviewMode();
  const selectedAlerts = (): RoomAlertPrefs => {
    const userId = selectedUserId();
    if (!userId) return { room: false, live: false };
    return props.store.unread.alertsFor(userId);
  };
  const selectedAlertCount = (): number => {
    const prefs = selectedAlerts();
    return Number(Boolean(prefs.room)) + Number(Boolean(prefs.small)) + Number(Boolean(prefs.live));
  };

  const currentUnread = (): number => unreadChannelCountOf(unreadBatch(), selectedUserId(), readTarget());

  // ===== 未读分割线与已读 =====
  const activeUnreadAnchor = (): UnreadAnchor | null => {
    const anchor = unreadAnchor();
    if (!anchor) return null;
    if (anchor.userId !== selectedUserId() || anchor.target !== viewMode()) return null;
    return anchor;
  };
  const unreadIndex = (): number => unreadDividerIndex(messages(), activeUnreadAnchor());
  const unreadBeforeId = (): string => {
    const index = unreadIndex();
    return index >= 0 ? messages()[index]?.id || "" : "";
  };
  const unreadRegionCount = (): number => {
    const index = unreadIndex();
    return index >= 0 ? messages().length - index : 0;
  };
  const unreadDividerText = (): string => {
    const anchor = activeUnreadAnchor();
    if (!anchor) return "";
    const shown = unreadShownText({ region: unreadRegionCount(), snapshot: anchor.count, beyond: false });
    return `以下是 ${shown} 条新消息`;
  };
  const unreadDividerVisible = (): boolean => {
    const top = unreadDividerY();
    return top >= lastScrollOffset - 24 && top <= lastScrollOffset + (lastViewportHeight || 0) + 24;
  };
  const unreadPillVisible = (): boolean => atBottom()
    && activeUnreadAnchor() !== null
    && unreadIndex() >= 0
    && !unreadJumped()
    && !smallLocked()
    && !unreadDividerVisible();
  const unreadPillLabel = (): string => {
    const anchor = activeUnreadAnchor();
    if (!anchor) return "";
    const shown = unreadShownText({ region: unreadRegionCount(), snapshot: anchor.count, beyond: false });
    return `${shown} 条未读`;
  };

  async function markReadCapturing(userId: number, target: ViewMode, count: number): Promise<boolean> {
    if (selectedUserId() !== userId || viewMode() !== target) return false;
    const previous = await props.store.unread.markRead(userId, target);
    if (selectedUserId() !== userId || viewMode() !== target) return false;
    if (count <= 0 || !previous) {
      unreadAnchor.set(null);
      return false;
    }
    unreadAnchor.set({
      userId,
      target,
      msgIdServer: previous.msgIdServer || "",
      msgTime: previous.msgTime,
      count,
    });
    return true;
  }

  /** 贴底浏览即已读：清当前频道未读，不覆盖未读分割线锚点。 */
  async function markSeenSilent() {
    const userId = selectedUserId();
    if (!userId || markingRead || entryMarkDepth > 0) return;
    if (!account().loggedIn || !props.active() || !atBottom() || messages().length === 0) return;
    if (chatStatus() !== "ready" || smallLocked() || roomClosed()) return;
    markingRead = true;
    try {
      await props.store.unread.markRead(userId, viewMode());
    } finally {
      markingRead = false;
    }
  }

  async function autoMarkSeen() {
    const userId = selectedUserId();
    if (!userId || markingRead || !account().loggedIn || !props.active()) return;
    const seen = shouldAutoMarkSeen({
      unread: currentUnread(),
      atBottom: atBottom(),
      pageVisible: lifecycle() === "active",
      hasMessages: messages().length > 0,
      entryBusy: loadingMore() || markingRead || entryMarkDepth > 0 || chatStatus() !== "ready",
    });
    if (!seen) return;
    markingRead = true;
    try {
      await props.store.unread.markRead(userId, viewMode());
    } finally {
      markingRead = false;
    }
  }

  function scrollToBottom(animated = false) {
    if (!listRef) return;
    try {
      if (animated) listRef.scrollToEnd({ animated: true });
      else listRef.scrollToEnd({ animated: false });
    } catch {
      // 列表尚未挂载时忽略；下一次内容到达会再滚一次。
    }
  }

  function scrollToBottomSoon(animated = false) {
    if (scrollToEndTimer !== undefined) clearTimeout(scrollToEndTimer);
    scrollToEndTimer = setTimeout(() => {
      scrollToEndTimer = undefined;
      scrollToBottom(animated);
    }, 60);
  }

  function resetHistoryScrollAnchor() {
    pendingHistoryAnchor = null;
    lastScrollOffset = 0;
    lastContentHeight = 0;
  }

  function handleMessageContentLayout(event: { bounds: { size: { height: number } } }) {
    const nextHeight = event.bounds.size.height;
    const pending = pendingHistoryAnchor;
    if (pending) {
      const valid = pending.requestId === selectRequestId
        && selectedUserId() === pending.userId
        && activeChannelId() === pending.channel
        && scope() === pending.scopeValue;
      if (!valid) {
        pendingHistoryAnchor = null;
      } else {
        const target = roomHistoryAnchoredOffset(pending.offsetY, pending.contentHeight, nextHeight);
        if (target !== null) {
          pendingHistoryAnchor = null;
          try {
            listRef?.scrollTo({ y: target, animated: false });
          } catch {
            // 列表尚未就绪时交给后续滚动事件恢复。
          }
          lastScrollTop = target;
          lastScrollOffset = target;
          lastContentHeight = nextHeight;
          return;
        }
      }
    }
    lastContentHeight = nextHeight;
  }

  // ===== 草稿 =====
  const accountKey = (): string => account().userId || account().mobileMasked || account().nickname || "pocket";
  const draftKeyFor = (channel: string): string => roomDraftKey(accountKey(), channel);
  function saveCurrentDraft() {
    const channel = activeChannelId();
    if (!channel) return;
    writeRoomDraft(props.store.rooms.drafts, draftKeyFor(channel), { text: sendText(), reply: replyTarget() });
  }
  function restoreDraft(channel: string) {
    const draft: RoomDraft = readRoomDraft(props.store.rooms.drafts, draftKeyFor(channel));
    sendText.set(draft.text);
    replyTarget.set(draft.reply);
  }
  function changeInput(value: string) {
    sendText.set(value);
    saveCurrentDraft();
  }

  // ===== 频道资料 / 权限 =====
  async function ensureServerDetail(serverId: string) {
    if (!serverId) return;
    const cached = serverDetailCache.get(serverId);
    if (cached) {
      serverDetail.set(cached);
      serverDetailLoading.set(false);
      return;
    }
    if (serverDetailRequest === serverId && serverDetailLoading()) return;
    serverDetailRequest = serverId;
    serverDetailLoading.set(true);
    try {
      const detail = await props.store.rooms.fetchServerDetail(serverId);
      serverDetailCache.set(serverId, detail);
      if (overview()?.serverId === serverId && selectedUserId() !== 0) serverDetail.set(detail);
    } catch {
      // 频道资料是附加信息，拉取失败不打断房间。
    } finally {
      if (overview()?.serverId === serverId) serverDetailLoading.set(false);
    }
  }

  async function loadPermissions(channel: string, userId: number) {
    if (!channel) return;
    permissionChannel = channel;
    try {
      const inspected = await props.store.rooms.inspectChannel(channel, false);
      if (permissionChannel !== channel || selectedUserId() !== userId || activeChannelId() !== channel) return;
      const official = activeMember()?.official === true;
      if (inspected.status === "ok") {
        const perm = inspected.permission ?? null;
        roomPermission.set(perm);
        const closed = !official && inspected.closed;
        roomClosed.set(closed);
        if (channel === smallChannelId()) {
          smallClosed.set(closed);
          smallGateCleared.set(!closed);
        } else if (channel === roomChannelId() && perm?.hasMsgBoardKnown) {
          const overrides = new Map(closureOverrides());
          overrides.set(userId, closed ? "closed" : "open");
          closureOverrides.set(overrides);
          if (mapLoaded()) reorderRoomList();
        }
      } else {
        roomPermission.set(null);
        const message = inspected.status === "gated" ? (inspected.gate?.message || "") : inspected.message;
        const closed = !official && isRoomClosed(null, message);
        roomClosed.set(closed);
        if (channel === smallChannelId()) {
          smallClosed.set(closed);
          if (closed) smallGateCleared.set(false);
        } else if (closed && channel === roomChannelId() && mapLoaded()) {
          const overrides = new Map(closureOverrides());
          overrides.set(userId, "closed");
          closureOverrides.set(overrides);
          reorderRoomList();
        }
      }
    } catch (caught) {
      if (permissionChannel === channel && selectedUserId() === userId && activeChannelId() === channel) {
        roomPermission.set(null);
        const closed = !(activeMember()?.official) && errorText(caught).includes("关闭");
        roomClosed.set(closed);
        if (channel === smallChannelId()) {
          smallClosed.set(closed);
          if (closed) smallGateCleared.set(false);
        } else if (closed && channel === roomChannelId() && mapLoaded()) {
          const overrides = new Map(closureOverrides());
          overrides.set(userId, "closed");
          closureOverrides.set(overrides);
          reorderRoomList();
        }
      }
    }
  }

  // ===== 小房间门禁 =====
  async function loadSmallGate(channel: string, userId: number, force = false): Promise<void> {
    if (!channel) {
      smallQuestion.set(null);
      smallGate.set(null);
      smallClosed.set(false);
      smallGateCleared.set(false);
      smallAccessDenied.set("");
      smallQuestionLoading.set(false);
      return;
    }
    const token = ++smallGateToken;
    smallQuestionLoading.set(true);
    try {
      const inspected = await props.store.rooms.inspectChannel(channel, force);
      if (token !== smallGateToken || selectedUserId() !== userId || smallChannelId() !== channel) return;
      const official = activeMember()?.official === true;
      if (inspected.status === "ok") {
        smallGate.set(null);
        smallQuestion.set(null);
        smallAccessDenied.set("");
        const closed = !official && inspected.closed;
        smallClosed.set(closed);
        smallGateCleared.set(!closed);
      } else if (inspected.status === "missing") {
        smallGate.set({ kind: "unknown", status: 0, message: inspected.message || "频道不存在" });
        smallQuestion.set(null);
        smallClosed.set(false);
        smallGateCleared.set(false);
      } else {
        const gate = inspected.gate ?? { kind: "unknown", status: 0, message: inspected.message || "需要入房权限" };
        if (gate.kind === "question") {
          if (inspected.question?.questionId) {
            smallGate.set(gate);
            smallQuestion.set(inspected.question);
          } else {
            smallGate.set({ kind: "unknown", status: 0, message: "未取到暗号问题" });
            smallQuestion.set(null);
          }
          smallClosed.set(false);
          smallGateCleared.set(false);
        } else {
          smallGate.set(gate);
          smallQuestion.set(null);
          smallClosed.set(!official && isRoomClosed(null, gate.message || ""));
          smallGateCleared.set(false);
        }
      }
    } catch (caught) {
      if (token !== smallGateToken || selectedUserId() !== userId || smallChannelId() !== channel) return;
      smallGate.set({ kind: "unknown", status: 0, message: errorText(caught) || "暂时无法确认小房间权限" });
      smallQuestion.set(null);
      smallClosed.set(false);
      smallGateCleared.set(false);
    } finally {
      if (token === smallGateToken && selectedUserId() === userId && smallChannelId() === channel) {
        smallQuestionLoading.set(false);
      }
    }
  }

  async function ensureSmallChannel(userId: number, force = false) {
    let small: { serverId: string; channelId: string } | null = null;
    try {
      small = await props.store.unread.refreshSmallChannel(userId, force);
    } catch {
      small = null;
    }
    if (selectedUserId() !== userId) return;
    const nextChannel = small?.channelId || "";
    if (nextChannel === smallChannelId()) return;
    smallChannelId.set(nextChannel);
    smallQuestion.set(null);
    smallGate.set(null);
    smallClosed.set(false);
    smallGateCleared.set(false);
    smallAccessDenied.set("");
    smallAnswer.set("");
    smallAnswerError.set("");
    smallGatePromise = null;
    if (nextChannel) smallGatePromise = loadSmallGate(nextChannel, userId, force);
    if (!nextChannel && viewMode() === "small") {
      viewMode.set("room");
      await openActiveChannel("room", scope(), 0);
    }
  }

  function changeSmallAnswer(value: string) {
    smallAnswer.set(value);
    if (smallAnswerError() !== "") smallAnswerError.set("");
  }

  async function submitSmallAnswer() {
    const answer = smallAnswer().trim();
    const channel = smallChannelId();
    const userId = selectedUserId();
    const questionId = smallQuestion()?.questionId || "";
    if (!channel || !userId || smallSubmitting() || answer === "") return;
    smallSubmitting.set(true);
    smallAnswerError.set("");
    let reported = false;
    const report = (ok: boolean) => {
      if (reported) return;
      reported = true;
      trackEvent("room:unlock_small", { result: ok ? "ok" : "fail" });
    };
    try {
      const result = await props.store.rooms.checkAnswer(channel, questionId, answer);
      report(result.ok);
      if (selectedUserId() !== userId || smallChannelId() !== channel) return;
      if (!result.ok) {
        smallAnswerError.set(result.message || "暗号不正确");
        return;
      }
      let confirmed = await props.store.rooms.inspectChannel(channel, true);
      if (confirmed.status === "gated") {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (selectedUserId() !== userId || smallChannelId() !== channel) return;
        confirmed = await props.store.rooms.inspectChannel(channel, true);
      }
      if (selectedUserId() !== userId || smallChannelId() !== channel) return;
      if (confirmed.status === "missing") {
        smallGate.set({ kind: "unknown", status: 0, message: confirmed.message || "频道不存在" });
        smallQuestion.set(null);
        smallGateCleared.set(false);
        return;
      }
      if (confirmed.status === "gated" && confirmed.gate && confirmed.gate.kind !== "question") {
        smallGate.set(confirmed.gate);
        smallQuestion.set(null);
        smallGateCleared.set(false);
        return;
      }
      props.store.rooms.unlock(channel, questionId);
      smallAnswer.set("");
      smallGate.set(null);
      smallQuestion.set(null);
      smallAccessDenied.set("");
      const closed = confirmed.status === "ok" && !(activeMember()?.official) && confirmed.closed;
      smallClosed.set(closed);
      smallGateCleared.set(!closed);
      if (viewMode() !== "small" || activeChannelId() !== channel) return;
      await reloadAfterUnlock(userId);
    } catch (caught) {
      report(false);
      smallAnswerError.set(errorText(caught));
    } finally {
      smallSubmitting.set(false);
    }
  }

  function handleSmallAccessDenied(channel: string, userId: number, caught: unknown): boolean {
    const text = errorText(caught);
    if (viewMode() !== "small" || smallChannelId() !== channel) return false;
    if (!/暂无权限访问该频道|暂无权限|无权限|没有权限/.test(text)) return false;
    props.store.rooms.forgetUnlock(channel);
    smallAccessDenied.set(text || "暂无权限访问该频道");
    smallGateCleared.set(false);
    messages.set([]);
    chatStatus.set("ready");
    chatStatusText.set("");
    void loadSmallGate(channel, userId, true);
    return true;
  }

  async function toggleRoomAlert(kind: "room" | "small" | "live") {
    const userId = selectedUserId();
    if (!userId || changingAlert() !== null) return;
    const current = selectedAlerts();
    const nextEnabled = !Boolean(current[kind]);
    if (kind === "small" && nextEnabled && !smallAlertsAvailable()) {
      showToast("请先解锁并确认可进入该成员的小房间", "warning");
      return;
    }
    changingAlert.set(kind);
    try {
      if (nextEnabled) {
        try {
          const perm = await Notifications.permission();
          if (perm === "default") {
            const granted = await Notifications.requestPermission();
            if (granted === "denied") {
              showToast("系统通知权限未开启，可在系统设置中打开通知权限", "warning");
            }
          } else if (perm === "denied") {
            showToast("系统通知权限已关闭，请前往系统设置开启", "warning");
          }
        } catch {}
      }
      const next: RoomAlertPrefs = {
        room: Boolean(current.room),
        small: Boolean(current.small),
        live: Boolean(current.live),
        [kind]: nextEnabled,
      };
      await props.store.unread.setAlerts(userId, next);
      trackEvent("room:alert_toggle", { kind, value: nextEnabled ? "on" : "off" });
    } catch (caught) {
      showToast(`通知设置更新失败：${errorText(caught)}`, "error");
    } finally {
      changingAlert.set(null);
    }
  }

  async function sendTestRoomAlert() {
    const member = headerMember();
    const userId = selectedUserId();
    if (!member || !userId) return;
    try {
      const kind = viewMode() === "small" && smallAlertsAvailable() ? "small" : "room";
      const notice = props.store.alerts.sendTest(userId, kind, memberDisplayName(member));
      const perm = await Notifications.permission();
      if (perm === "default") await Notifications.requestPermission();
      await Notifications.show({
        id: notice.id,
        title: notice.title,
        body: notice.body,
      });
      showToast("已发送测试通知", "success");
    } catch (caught) {
      showToast(`发送测试通知失败：${errorText(caught)}`, "error");
    }
  }

  // ===== 消息拉取与合并 =====
  function mergeIncoming(incoming: readonly RoomMessage[], mode: "replace" | "prepend" | "append"): number {
    const filtered = incoming.filter((message) => !deletedMessageIds.has(message.id)
      && !(message.msgIdClient !== "" && deletedClientIds.has(message.msgIdClient)));
    const fresh = dedupeMessages(sortById(filtered, true));
    if (mode === "replace") {
      messages.set(fresh);
      chatEpoch.set(chatEpoch() + 1);
      if (fresh.length > 0) notePreview(fresh[fresh.length - 1]);
      return fresh.length;
    }
    const existing = messages();
    const ids = new Set(existing.map((message) => message.id));
    const added = fresh.filter((message) => !ids.has(message.id));
    if (added.length === 0) return 0;
    if (mode === "prepend") {
      messages.set([...added, ...existing]);
    } else {
      const merged = [...existing, ...added].sort((left, right) => left.msgTimeMs - right.msgTimeMs);
      messages.set(merged.length > MSG_FILE_LIMIT ? merged.slice(merged.length - MSG_FILE_LIMIT) : merged);
      notePreview(added[added.length - 1]);
    }
    return added.length;
  }

  function flashArrivals(ids: string[]) {
    if (ids.length === 0) return;
    const next = new Set(arrangingIds());
    for (const id of ids) next.add(id);
    arrangingIds.set(next);
    if (arrivingTimer !== undefined) clearTimeout(arrivingTimer);
    arrivingTimer = setTimeout(() => {
      arrangingIds.set(new Set<string>());
      arrivingTimer = undefined;
    }, ARRIVE_FLASH_MS);
  }

  async function fetchFirstPage(channel: string, scopeValue: Scope, requestId: number): Promise<boolean> {
    const room = overview();
    const userId = selectedUserId();
    if (!room || !channel) return false;
    const page = await props.store.rooms.fetchMessages(channel, room.serverId, scopeValue, 0);
    if (requestId !== selectRequestId || selectedUserId() !== userId || activeChannelId() !== channel) return false;
    // 只看房主时剔除混入的官方系统账号（袋王 63）发言；与旧版口径一致。
    const list = scopeValue === "homeowner" ? page.messages.filter((message) => message.userId !== "63") : page.messages;
    mergeIncoming(list, "replace");
    historyCursor = parseCursor(page.nextTime);
    historyMissStreak = 0;
    historyLoadArmed = true;
    lastHistoryLoadFinishedAt = 0;
    historyExhausted.set(false);
    return true;
  }

  async function openSmallPreview(userId: number, channel: string, scopeValue: Scope): Promise<void> {
    const room = overview();
    if (!room || selectedUserId() !== userId) return;
    const requestId = selectRequestId;
    smallPreviewMode.set(true);
    chatStatus.set("loading");
    chatStatusText.set("");
    try {
      const connected = await connectRealtime(room.serverId, channel, true);
      if (requestId !== selectRequestId || selectedUserId() !== userId || smallChannelId() !== channel) return;
      if (!connected) {
        chatStatus.set("error");
        chatStatusText.set(qchatHint() || "只读预览连接失败");
        return;
      }
      const ownerId = String(userId);
      const ownId = String(account().userId || "");
      const keep = (message: RoomMessage): boolean =>
        scopeValue === "all" || message.userId === ownerId || message.userId === ownId;
      const collected: RoomMessage[] = [];
      const seen = new Set<string>();
      let endTime = 0;
      const maxPages = scopeValue === "homeowner" ? 4 : 1;
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const page = await props.store.rooms.fetchQChatHistory(room.serverId, channel, 0, endTime, "", 100, false);
        if (requestId !== selectRequestId || selectedUserId() !== userId || smallChannelId() !== channel) return;
        for (const message of page.messages) {
          if (!keep(message) || seen.has(message.id)) continue;
          seen.add(message.id);
          collected.push(message);
        }
        if (!page.hasMore || page.nextTime <= 0) break;
        endTime = page.nextTime;
        if (scopeValue === "homeowner" && collected.length >= 12) break;
      }
      if (requestId !== selectRequestId || selectedUserId() !== userId || smallChannelId() !== channel) return;
      mergeIncoming(collected, "replace");
      chatStatus.set("ready");
      chatStatusText.set("");
    } catch (caught) {
      if (requestId !== selectRequestId || selectedUserId() !== userId) return;
      chatStatus.set("error");
      chatStatusText.set(errorText(caught) || "只读预览加载失败");
    }
  }

  async function openChannel(mode: ViewMode, channel: string, scopeValue: Scope, hadUnread: number) {
    const userId = selectedUserId();
    const room = overview();
    if (!userId || !room || !channel) return;
    if (mode === "small" && smallGatePromise) await smallGatePromise;
    if (selectedUserId() !== userId) return;
    viewMode.set(mode);
    scope.set(scopeValue);
    scopeReloading.set(false);
    smallPreviewMode.set(false);
    alertsMenuOpen.set(false);
    messages.set([]);
    historyCursor = 0;
    historyMissStreak = 0;
    historyLoadArmed = true;
    lastHistoryLoadFinishedAt = 0;
    historyExhausted.set(false);
    loadingMore.set(false);
    resetHistoryScrollAnchor();
    newCount.set(0);
    atBottom.set(true);
    lastScrollTop = -1;
    unreadJumped.set(false);
    unreadDividerY.set(0);
    expandedMessages.set(new Set<string>());
    arrangingIds.set(new Set<string>());
    essenceMessages.set([]);
    essenceCursor = 0;
    essenceExhausted.set(false);
    essenceOpen.set(false);
    stopAudio();
    stopVideo();
    roomPermission.set(null);
    roomClosed.set(mode === "small" ? smallClosed() : false);
    restoreDraft(channel);
    lastMessagePollAt = 0;
    lastMessagePollChannel = "";
    const requestId = ++selectRequestId;
    if (mode === "small" && smallClosed()) {
      void ensureServerDetail(room.serverId);
      chatStatus.set("ready");
      chatStatusText.set("");
      await markReadCapturing(userId, mode, hadUnread);
      return;
    }
    if (smallLocked()) {
      if (mode === "small" && previewEnabled() && !roomClosed()) {
        await openSmallPreview(userId, channel, scopeValue);
        return;
      }
      chatStatus.set("ready");
      chatStatusText.set("");
      await markReadCapturing(userId, mode, hadUnread);
      return;
    }
    chatStatus.set("loading");
    chatStatusText.set("");
    // 首屏消息请求必须先发：出口闸门按域名限流（5/s、burst 5），先发详情/权限/精华/小房间
    // 会让消息排在它们后面，切页时多等好几拍。辅助信息与首屏并行但不抢消息的优先位。
    try {
      const firstPage = fetchFirstPage(channel, scopeValue, requestId);
      void ensureServerDetail(room.serverId);
      void loadPermissions(channel, userId);
      void fetchEssence(channel, room.serverId, true);
      if (mode === "room") void ensureSmallChannel(userId, false);
      await firstPage;
      if (requestId !== selectRequestId || selectedUserId() !== userId || viewMode() !== mode) return;
      chatStatus.set("ready");
      startListDeferred();
      if (qchatOptIn()) await connectRealtimeForActive();
      const hasContent = messages().length > 0;
      if (!hasContent) {
        await markReadCapturing(userId, mode, 0);
      } else {
        await markReadCapturing(userId, mode, hadUnread);
        if (hadUnread > 0) scrollToBottomSoon();
      }
    } catch (caught) {
      if (requestId !== selectRequestId || selectedUserId() !== userId) return;
      if (handleSmallAccessDenied(channel, userId, caught)) {
        unreadAnchor.set(null);
        return;
      }
      chatStatus.set("error");
      chatStatusText.set(errorText(caught) || "房间消息加载失败");
      unreadAnchor.set(null);
    }
  }

  async function openActiveChannel(mode: ViewMode, scopeValue: Scope, hadUnread: number) {
    const channel = mode === "small" ? smallChannelId() : roomChannelId();
    if (!channel) return;
    await openChannel(mode, channel, scopeValue, hadUnread);
  }

  /** 清空当前房间的连接、消息与面板状态（切换房间 / 取关移出时共用）。 */
  function teardownActiveRoom() {
    saveCurrentDraft();
    stopAudio();
    stopVideo();
    stopRealtimeTimer();
    resetQChatSlowTimer("off");
    props.store.unread.setViewing(null);
    if (qchatOptIn()) props.store.rooms.disconnectRealtime();
    qchatConnected.set(false);
    qchatHint.set("");
    qchatChannel = null;
    overview.set(null);
    serverDetail.set(null);
    serverDetailLoading.set(false);
    viewMode.set("room");
    scope.set("homeowner");
    scopeReloading.set(false);
    smallPreviewMode.set(false);
    smallChannelId.set("");
    smallGateToken += 1;
    smallGatePromise = null;
    smallQuestion.set(null);
    smallGate.set(null);
    smallClosed.set(false);
    smallGateCleared.set(false);
    smallAccessDenied.set("");
    smallQuestionLoading.set(false);
    smallAnswer.set("");
    smallAnswerError.set("");
    roomPermission.set(null);
    roomClosed.set(false);
    permissionChannel = "";
    messages.set([]);
    chatStatusText.set("");
    historyLoadArmed = true;
    lastHistoryLoadFinishedAt = 0;
    historyExhausted.set(false);
    loadingMore.set(false);
    resetHistoryScrollAnchor();
    newCount.set(0);
    atBottom.set(true);
    lastScrollTop = -1;
    unreadAnchor.set(null);
    expandedMessages.set(new Set<string>());
    essenceMessages.set([]);
    essenceOpen.set(false);
    fontMenuOpen.set(false);
    alertsMenuOpen.set(false);
    menu.set(null);
    deleteTarget.set(null);
    albumConfirmOpen.set(false);
    dateDialogOpen.set(false);
    dateRequestId += 1;
    unreadJumped.set(false);
    unreadDividerY.set(0);
  }

  /** 成员已不在关注并集里时清空选中，右栏一并收起；临时房间与已提升的临时条目保留。 */
  function clearSelectionIfUnfollowed() {
    const selected = selectedUserId();
    if (selected === 0) return;
    const stillFollowed = followed().some((member) => member.userId === selected);
    const temp = temporaryRoom();
    if (temp && !temp.temporary && temp.userId === selected && !stillFollowed) {
      temporaryRoom.set(null);
      temporaryChannel.set(null);
      props.onTemporaryMemberHandled?.();
    }
    if (stillFollowed) return;
    if (temporaryRoom()?.temporary === true && temporaryRoom()?.userId === selected) return;
    teardownActiveRoom();
    selectedUserId.set(0);
    chatStatus.set("idle");
    qchatStatus.set("idle");
    resetQChatSlowTimer("idle");
  }

  async function enterRoomFromList(userId: number, starName: string) {
    if (shouldTrackRoomEnter(userId, starName)) trackEvent("rooms:enter", { starName });
    await selectMember(userId);
  }

  async function selectMember(userId: number, initialMode: ViewMode = "room") {
    if (userId === selectedUserId() && chatStatus() === "ready") {
      if (initialMode === "small" && viewMode() !== "small") {
        await ensureSmallChannel(userId, false);
        if (selectedUserId() === userId && smallChannelId() !== "") {
          await setViewMode("small");
        }
        return;
      }
      void ensureSmallChannel(userId, false);
      return;
    }
    teardownActiveRoom();
    qchatStatus.set("connecting");
    resetQChatSlowTimer("connecting");
    selectedUserId.set(userId);
    chatStatus.set("loading");
    try {
      // 房间频道已在落盘/内存映射里时直接进房（与原版 channelCache 命中一致），
      // 不再先 await 一次 overview 往返；serverName/频道名由并行的 server/detail 补齐。
      const tempChannel = temporaryRoom()?.userId === userId ? temporaryChannel() : null;
      const cachedChannel = tempChannel?.channelId || knownChannels.get(userId) || memberChannelIds().get(userId) || "";
      const cachedServer = tempChannel?.serverId || memberServerIds().get(userId) || "";
      let big = "";
      if (cachedChannel && cachedServer) {
        big = cachedChannel;
        overview.set({
          userId,
          serverId: cachedServer,
          serverName: "",
          serverIcon: "",
          channels: [{ channelId: cachedChannel, channelName: "", lastMessage: "", lastSender: "" }],
        });
      } else {
        const next = await props.store.rooms.fetchOverview(userId);
        if (selectedUserId() !== userId) return;
        overview.set(next);
        big = next.channels[0]?.channelId || "";
        if (big) {
          knownChannels.set(userId, big);
          const nextChannels = new Map(memberChannelIds());
          if (nextChannels.get(userId) !== big) {
            nextChannels.set(userId, big);
            memberChannelIds.set(nextChannels);
          }
        }
      }
      if (!big) {
        chatStatus.set("error");
        chatStatusText.set("未解析到该成员的房间频道");
        return;
      }
      const official = visibleRooms().find((member) => member.userId === userId)?.official === true;
      const initialScope: Scope = official ? "all" : "homeowner";
      let targetMode: ViewMode = "room";
      let targetChannel = big;
      if (initialMode === "small" && !official) {
        await ensureSmallChannel(userId, false);
        if (selectedUserId() !== userId) return;
        if (smallChannelId() !== "") {
          targetMode = "small";
          targetChannel = smallChannelId();
        }
      }
      const hadUnread = unreadChannelCountOf(unreadBatch(), userId, targetMode);
      entryMarkDepth += 1;
      try {
        await openChannel(targetMode, targetChannel, initialScope, hadUnread);
      } finally {
        entryMarkDepth = Math.max(0, entryMarkDepth - 1);
      }
    } catch (caught) {
      if (selectedUserId() !== userId) return;
      chatStatus.set("error");
      chatStatusText.set(errorText(caught) || "未解析到该成员的房间频道");
    }
  }

  /** 打开临时房间：仅登录后经 server jump 探测频道，不写关注/落盘，只活当前会话。 */
  async function openTemporaryRoom(userId: number, initialMode: ViewMode = "room") {
    if (!Number.isFinite(userId) || userId <= 0) {
      props.onTemporaryMemberHandled?.();
      return;
    }
    if (!account().loggedIn) {
      props.onTemporaryMemberHandled?.();
      return;
    }
    if (followed().some((member) => member.userId === userId)) {
      temporaryRoom.set(null);
      temporaryChannel.set(null);
      await selectMember(userId, initialMode);
      props.onTemporaryMemberHandled?.();
      return;
    }
    try {
      const channel = await props.store.rooms.fetchChannel(userId);
      if (!channel || !channel.channelId || !channel.serverId) {
        showToast("未查询到该成员的大房间", "warning");
        return;
      }
      const member = props.store.membersSnapshot().members.find((entry) => entry.userId === userId);
      temporaryRoom.set(roomEntryFromTemporary(member, userId));
      temporaryChannel.set({ serverId: channel.serverId, channelId: channel.channelId });
      knownChannels.set(userId, channel.channelId);
      const nextChannels = new Map(memberChannelIds());
      nextChannels.set(userId, channel.channelId);
      memberChannelIds.set(nextChannels);
      const nextServers = new Map(memberServerIds());
      nextServers.set(userId, channel.serverId);
      memberServerIds.set(nextServers);
      await selectMember(userId, initialMode);
    } catch (caught) {
      showToast(errorText(caught) || "未能打开该成员的大房间", "warning");
    } finally {
      props.onTemporaryMemberHandled?.();
    }
  }

  function closeTemporaryRoom() {
    const temp = temporaryRoom();
    if (!temp) return;
    const wasSelected = selectedUserId() === temp.userId;
    temporaryRoom.set(null);
    temporaryChannel.set(null);
    props.onTemporaryMemberHandled?.();
    if (wasSelected) {
      teardownActiveRoom();
      selectedUserId.set(0);
      chatStatus.set("idle");
      qchatStatus.set("idle");
    }
  }

  /** 临时房间被关注后转为正式房间（原版 promoteTemporaryRoom）：清临时标记，不打断当前会话。 */
  function promoteTemporaryRoom(userId: number) {
    const current = temporaryRoom();
    if (!current || current.userId !== userId) return;
    const fresh = props.store.membersSnapshot().members.find((member) => member.userId === userId);
    temporaryRoom.set(fresh ? { ...roomEntryFromMember(fresh), temporary: false } : { ...current, temporary: false, followed: true });
    reorderRoomList();
    props.onTemporaryMemberHandled?.();
  }

  async function setViewMode(mode: ViewMode) {
    if (mode === viewMode() || !selectedUserId()) return;
    const userId = selectedUserId();
    const hadUnread = unreadChannelCountOf(unreadBatch(), userId, mode === "small" ? "small" : "room");
    unreadAnchor.set(null);
    fontMenuOpen.set(false);
    entryMarkDepth += 1;
    try {
      await openActiveChannel(mode, scope(), hadUnread);
    } finally {
      entryMarkDepth = Math.max(0, entryMarkDepth - 1);
    }
  }

  async function setScope(next: Scope) {
    if (next === scope() || !selectedUserId() || chatStatus() !== "ready" || smallLocked()) return;
    unreadAnchor.set(null);
    scope.set(next);
    scopeReloading.set(true);
    historyCursor = 0;
    historyMissStreak = 0;
    historyLoadArmed = true;
    lastHistoryLoadFinishedAt = 0;
    historyExhausted.set(false);
    resetHistoryScrollAnchor();
    atBottom.set(true);
    newCount.set(0);
    lastScrollTop = -1;
    unreadJumped.set(false);
    unreadDividerY.set(0);
    const channel = activeChannelId();
    const userId = selectedUserId();
    const requestId = ++selectRequestId;
    chatStatus.set("loading");
    chatStatusText.set("");
    try {
      await fetchFirstPage(channel, next, requestId);
      if (requestId !== selectRequestId || selectedUserId() !== userId) return;
      scopeReloading.set(false);
      chatStatus.set("ready");
      scrollToBottomSoon();
      void markSeenSilent();
    } catch (caught) {
      if (requestId !== selectRequestId || selectedUserId() !== userId) return;
      scopeReloading.set(false);
      if (handleSmallAccessDenied(channel, userId, caught)) return;
      messages.set([]);
      chatStatus.set("error");
      chatStatusText.set(errorText(caught) || "房间消息加载失败");
    }
  }

  async function loadMoreHistory(showEndToast = true) {
    if (!historyLoadArmed || loadingMore() || historyExhausted() || smallLocked() || chatStatus() !== "ready") return;
    historyLoadArmed = false;
    const channel = activeChannelId();
    const room = overview();
    const userId = selectedUserId();
    if (!channel || !room || !userId) return;
    const requestId = selectRequestId;
    const scopeValue = scope();
    const held = messages();
    const anchorOffsetY = lastScrollOffset;
    const anchorContentHeight = lastContentHeight;
    const earliest = held.reduce((min, message) => message.msgTimeMs > 0 && (min === 0 || message.msgTimeMs < min) ? message.msgTimeMs : min, 0);
    const cursor = historyCursor > 0 ? historyCursor : earliest;
    loadingMore.set(true);
    try {
      const page = await props.store.rooms.fetchMessages(channel, room.serverId, scopeValue, cursor);
      if (requestId !== selectRequestId || selectedUserId() !== userId || activeChannelId() !== channel || scope() !== scopeValue) return;
      const list = scopeValue === "homeowner" ? page.messages.filter((message) => message.userId !== "63") : page.messages;
      const fresh = mergeIncoming(list, "prepend");
      if (fresh > 0 && anchorContentHeight > 0) {
        pendingHistoryAnchor = { offsetY: anchorOffsetY, contentHeight: anchorContentHeight, requestId, userId, channel, scopeValue };
      }
      const returned = parseCursor(page.nextTime);
      const advanced = returned > 0 && returned < cursor;
      historyCursor = advanced ? returned : 0;
      if (fresh > 0 || advanced) {
        historyMissStreak = 0;
      } else {
        historyMissStreak += 1;
        if (historyMissStreak >= HISTORY_MISS_LIMIT) historyExhausted.set(true);
      }
      if (historyExhausted() && showEndToast) showToast("没有更早的消息了");
    } catch (caught) {
      if (requestId === selectRequestId) {
        if (!handleSmallAccessDenied(channel, userId, caught)) {
          chatStatusText.set(errorText(caught));
        }
      }
    } finally {
      lastHistoryLoadFinishedAt = Date.now();
      loadingMore.set(false);
    }
  }

  async function reloadAfterUnlock(userId: number) {
    smallPreviewMode.set(false);
    const channel = smallChannelId();
    const room = overview();
    if (!channel || !room || selectedUserId() !== userId) return;
    if (smallClosed()) {
      messages.set([]);
      roomClosed.set(true);
      chatStatus.set("ready");
      chatStatusText.set("");
      return;
    }
    const requestId = ++selectRequestId;
    messages.set([]);
    historyCursor = 0;
    historyLoadArmed = true;
    lastHistoryLoadFinishedAt = 0;
    historyExhausted.set(false);
    resetHistoryScrollAnchor();
    chatStatus.set("loading");
    chatStatusText.set("");
    void loadPermissions(channel, userId);
    void fetchEssence(channel, room.serverId, true);
    try {
      await fetchFirstPage(channel, scope(), requestId);
      if (requestId !== selectRequestId || selectedUserId() !== userId) return;
      chatStatus.set("ready");
      if (qchatOptIn()) await connectRealtimeForActive();
      scrollToBottomSoon();
      void markSeenSilent();
    } catch (caught) {
      if (requestId !== selectRequestId) return;
      if (handleSmallAccessDenied(channel, userId, caught)) return;
      chatStatus.set("error");
      chatStatusText.set(errorText(caught) || "房间消息加载失败");
    }
  }

  // ===== 轮询 / 滚动 =====
  function qchatCoversActive(): boolean {
    const channel = currentChannel();
    return !!channel && !!qchatChannel && qchatChannel.serverId === channel.serverId && qchatChannel.channelId === channel.channelId && qchatConnected() && qchatStatus() === "connected";
  }

  function currentChannel(): { serverId: string; channelId: string } | null {
    const serverId = activeServerId();
    const channelId = activeChannelId();
    if (!serverId || !channelId) return null;
    return { serverId, channelId };
  }

  async function pollLatest(force = false) {
    if (polling) return;
    if (!props.active()) return;
    const userId = selectedUserId();
    const room = overview();
    const channel = activeChannelId();
    if (!userId || !room || !channel || !account().loggedIn) return;
    if (chatStatus() !== "ready" || smallLocked() || roomClosed()) return;
    const key = `${room.serverId}:${channel}`;
    if (key !== lastMessagePollChannel) {
      lastMessagePollChannel = key;
      lastMessagePollAt = 0;
    }
    if (shouldSkipRoomPoll({ force, qchatCovered: qchatCoversActive(), sinceLastPollMs: Date.now() - lastMessagePollAt })) return;
    lastMessagePollAt = Date.now();
    polling = true;
    const scopeValue = scope();
    const requestId = selectRequestId;
    try {
      const page = await props.store.rooms.fetchMessages(channel, room.serverId, scopeValue, 0);
      if (requestId !== selectRequestId || selectedUserId() !== userId || activeChannelId() !== channel || scope() !== scopeValue) return;
      const list = scopeValue === "homeowner" ? page.messages.filter((message) => message.userId !== "63") : page.messages;
      const prevTail = messages().length ? messages()[messages().length - 1].id : null;
      const fresh = mergeIncoming(list, "append");
      if (fresh <= 0) return;
      if (!atBottom()) {
        newCount.set(newCount() + fresh);
        return;
      }
      newCount.set(0);
      const arrivals = arrivalIdsAfter(prevTail, messages(), { replaced: false, atBottom: true });
      if (arrivals.length) flashArrivals(arrivals);
      scrollToBottomSoon();
      void markSeenSilent();
    } catch (caught) {
      if (lastMessagePollChannel === key) lastMessagePollAt = 0;
      handleSmallAccessDenied(channel, userId, caught);
    } finally {
      polling = false;
    }
  }

  function handleMessageScroll(event: ScrollEvent) {
    lastScrollOffset = event.offset.y;
    lastContentHeight = event.contentSize.height;
    lastViewportHeight = event.size.height;
    const distance = event.contentSize.height - event.offset.y - event.size.height;
    const nearBottom = distance <= 48;
    const previousTop = lastScrollTop;
    lastScrollTop = event.offset.y;
    if (!nearBottom) unreadJumped.set(true);
    if (!nearBottom && previousTop >= 0 && event.offset.y < previousTop - 1) {
      atBottom.set(false);
    } else if (nearBottom) {
      const wasAtBottom = atBottom();
      atBottom.set(true);
      newCount.set(0);
      if (!wasAtBottom) void autoMarkSeen();
    }
    if (atBottom()) newCount.set(0);
    if (shouldRearmRoomHistory(event.offset.y)) historyLoadArmed = true;
    if (shouldTriggerRoomHistoryLoad({
      offsetY: event.offset.y,
      armed: historyLoadArmed,
      loading: loadingMore(),
      exhausted: historyExhausted(),
      ready: chatStatus() === "ready",
      locked: smallLocked(),
      now: Date.now(),
      lastLoadFinishedAt: lastHistoryLoadFinishedAt,
    })) {
      void loadMoreHistory();
    }
  }

  // ===== 精华消息 =====
  async function fetchEssence(channel: string, serverId: string, replace: boolean) {
    const userId = selectedUserId();
    if (!channel || !serverId) return;
    if (!replace && (essenceLoading() || essenceExhausted() || essenceCursor <= 0)) return;
    const requestId = selectRequestId;
    const cursor = replace ? 0 : essenceCursor;
    if (replace) {
      essenceMessages.set([]);
      essenceCursor = 0;
      essenceExhausted.set(false);
    }
    essenceLoading.set(true);
    try {
      const page = await props.store.rooms.fetchMessages(channel, serverId, "essence", cursor);
      if (requestId !== selectRequestId || selectedUserId() !== userId || activeChannelId() !== channel) return;
      const incoming = dedupeMessages(sortById(page.messages, false));
      const existing = replace ? [] : essenceMessages();
      const ids = new Set(existing.map((message) => message.id));
      const fresh = incoming.filter((message) => !ids.has(message.id));
      const merged = replace ? incoming : [...existing, ...fresh].sort((left, right) => right.msgTimeMs - left.msgTimeMs);
      essenceMessages.set(merged);
      const returned = parseCursor(page.nextTime);
      if (replace) {
        essenceCursor = returned;
        essenceExhausted.set(returned === 0 || incoming.length === 0);
      } else if (returned > 0 && returned < cursor) {
        essenceCursor = returned;
      } else {
        essenceCursor = 0;
        essenceExhausted.set(true);
      }
    } catch {
      if (replace && requestId === selectRequestId) {
        essenceMessages.set([]);
        essenceExhausted.set(true);
      }
    } finally {
      if (requestId === selectRequestId) essenceLoading.set(false);
    }
  }

  // ===== QChat 连接 =====
  function stopRealtimeTimer() {
    if (realtimeTimer !== undefined) {
      clearInterval(realtimeTimer);
      realtimeTimer = undefined;
    }
  }

  function startRealtimeTimer() {
    stopRealtimeTimer();
    realtimeTimer = setInterval(() => { pollRealtime(); }, 500);
  }

  function activeQChatChannel(): { serverId: string; channelId: string } | null {
    const room = overview();
    const channel = activeChannelId();
    if (!room || !channel) return null;
    return { serverId: room.serverId, channelId: channel };
  }

  function resetQChatSlowTimer(status: string) {
    if (qchatSlowTimer !== undefined) {
      clearTimeout(qchatSlowTimer);
      qchatSlowTimer = undefined;
    }
    if (qchatConnectingSlow()) qchatConnectingSlow.set(false);
    if (status === "connecting") {
      qchatSlowTimer = setTimeout(() => {
        qchatSlowTimer = undefined;
        if (qchatStatus() === "connecting") qchatConnectingSlow.set(true);
      }, 8000);
    }
  }

  async function connectRealtime(serverId: string, channelId: string, readOnly = false, forceReconnect = false): Promise<boolean> {
    qchatConnected.set(false);
    qchatStatus.set("connecting");
    resetQChatSlowTimer("connecting");
    qchatHint.set("正在获取云信实时凭据并建立 QChat 连接…");
    try {
      const status = await props.store.rooms.connectRealtime(serverId, channelId, readOnly, forceReconnect);
      qchatConnected.set(status.connected);
      qchatStatus.set(status.status);
      resetQChatSlowTimer(status.status);
      qchatHint.set(status.message);
      qchatChannel = { serverId, channelId };
      startRealtimeTimer();
      return status.connected;
    } catch (caught) {
      qchatConnected.set(false);
      qchatStatus.set("error");
      resetQChatSlowTimer("error");
      qchatHint.set(errorText(caught));
      qchatChannel = null;
      stopRealtimeTimer();
      return false;
    }
  }

  async function connectRealtimeForActive() {
    const channel = activeQChatChannel();
    if (!channel || (smallLocked() && !smallPreviewMode())) return;
    await connectRealtime(channel.serverId, channel.channelId, smallPreviewMode());
  }

  async function retryQChatConnection() {
    if (qchatRetryBusy()) return;
    const channel = activeQChatChannel();
    if (!channel || (smallLocked() && !smallPreviewMode())) return;
    qchatRetryBusy.set(true);
    try {
      if (!qchatOptIn()) qchatOptIn.set(true);
      await connectRealtime(channel.serverId, channel.channelId, smallPreviewMode(), true);
    } finally {
      qchatRetryBusy.set(false);
    }
  }

  function applyRealtimeBatch(batch: RoomRealtimeBatch) {
    if (smallPreviewMode()) return;
    const prevStatus = qchatStatus();
    qchatConnected.set(batch.connected);
    qchatStatus.set(batch.status);
    if (batch.status !== prevStatus) resetQChatSlowTimer(batch.status);
    if (batch.message !== "" || batch.status === "off") qchatHint.set(batch.message);
    if (batch.messages.length === 0) return;
    if (chatStatus() !== "ready") return;
    const ownerId = String(selectedUserId());
    const ownId = String(account().userId || "");
    const visible = batch.messages.filter((message) => scope() === "all" || message.userId === ownerId || message.userId === ownId);
    if (visible.length === 0) return;
    const prevTail = messages().length ? messages()[messages().length - 1].id : null;
    const fresh = mergeIncoming(visible, "append");
    if (fresh <= 0) return;
    if (!atBottom()) {
      newCount.set(newCount() + fresh);
      return;
    }
    newCount.set(0);
    const arrivals = arrivalIdsAfter(prevTail, messages(), { replaced: false, atBottom: true });
    if (arrivals.length) flashArrivals(arrivals);
    scrollToBottomSoon();
    void markSeenSilent();
  }

  function pollRealtime() {
    if (!props.active()) {
      stopRealtimeTimer();
      return;
    }
    applyRealtimeBatch(props.store.rooms.pollRealtime());
  }

  // ===== 成员关注：口袋账号（双写）与本机 =====
  const profilePocketFollowed = (): boolean => {
    const member = profileMember();
    return member !== null && props.store.follows.pocketIds().has(member.userId);
  };
  const profileLocalFollowed = (): boolean => profileMember()?.followed === true;
  const pocketFollowState = () => {
    const member = profileMember();
    return props.store.follows.status(member?.userId);
  };
  const pocketFollowUnavailable = (): boolean => pocketFollowState() === "重试同步";
  const followBusy = (): boolean => pocketFollowBusy() || localFollowBusy();
  const pocketFollowSyncing = (): boolean => pocketFollowState() === "同步中";
  // 原版规则：同步中禁用；同步失败时按钮保留可点，点击只重试同步而不是改变关注态。
  const pocketFollowDisabled = (): boolean => followBusy() || pocketFollowSyncing();

  /** 口袋关注按钮：关注态品牌渐变 + hover 加深，取关态浅红描边 + hover 实红白字。 */
  function pocketFollowButtonStyle() {
    const base = { paddingLeft: 14, paddingRight: 14, paddingTop: 4, paddingBottom: 4, borderRadius: 999 };
    if (profilePocketFollowed()) {
      return { ...base, backgroundColor: C.dangerBg, borderWidth: 1, borderColor: C.dangerBorder };
    }
    if (pocketFollowDisabled()) {
      return { ...base, backgroundColor: "#b9b2df" };
    }
    return {
      ...base,
      backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)",
      boxShadow: [{ x: 0, y: 2, blur: 6, spread: -2, color: "rgba(116,103,199,0.24)" }],
    };
  }

  function pocketFollowHoverStyle() {
    if (pocketFollowDisabled()) return undefined;
    if (profilePocketFollowed()) {
      return { backgroundColor: C.danger, borderColor: C.danger };
    }
    return {
      backgroundImage: "linear-gradient(135deg, #7d70cf, #6255b5)",
      boxShadow: [{ x: 0, y: 4, blur: 10, spread: -3, color: "rgba(116,103,199,0.32)" }],
    };
  }

  const localFollowHovered = (): boolean => railHover() === "local" && !followBusy();
  const pocketFollowHovered = (): boolean => railHover() === "pocket" && !pocketFollowDisabled();

  /** 同步失败时点击资料卡口袋按钮：只重新同步镜像与本地合并，不改变关注态。 */
  async function retryPocketFollowSync() {
    if (followBusy()) return;
    pocketFollowBusy.set(true);
    try {
      await props.store.follows.sync();
      showToast("口袋关注已重新同步", "success");
    } catch {
      showToast("口袋关注同步失败，请稍后重试", "error");
    } finally {
      pocketFollowBusy.set(false);
    }
  }

  /** starName 由调用方传：取关会清空选中项，事后查不到名字。 */
  function trackRoomFollow(action: "follow" | "unfollow", target: "pocket" | "local", starName: string) {
    trackEvent("member:follow", { action, from: "room", target, starName });
  }

  /** 口袋关注 / 取关：写账号；关注时并进本机名单，取关时本机关注保留。 */
  async function togglePocketFollow(willFollow: boolean) {
    const member = profileMember();
    if (!member || followBusy()) return;
    if (pocketFollowState() === "同步中") {
      showToast("口袋关注同步中，请稍候", "info");
      return;
    }
    if (pocketFollowState() === "重试同步") {
      await retryPocketFollowSync();
      return;
    }
    const userId = member.userId;
    const starName = memberDisplayName(member);
    // 本地状态在 await 前截下：回包期间可能已切房或本地状态已变。
    const keepLocal = member.followed;
    pocketFollowBusy.set(true);
    try {
      if (willFollow) {
        const result = await props.store.follows.followPocket(userId);
        if (!result.ok) {
          showToast("口袋关注失败，请稍后重试", "error");
          return;
        }
        showToast(
          result.localSaved ? "已关注（口袋账号 + 本机）" : "已关注口袋账号，本机记录同步失败",
          result.localSaved ? "success" : "info",
        );
        trackRoomFollow("follow", "pocket", starName);
        promoteTemporaryRoom(userId);
      } else {
        const result = await props.store.follows.unfollowPocket(userId);
        if (!result.ok) {
          showToast("口袋取关失败，请稍后重试", "error");
          return;
        }
        showToast(keepLocal ? "已取消口袋关注，本地关注保留" : "已取消关注，房间已移出列表", "success");
        trackRoomFollow("unfollow", "pocket", starName);
      }
      clearSelectionIfUnfollowed();
    } finally {
      pocketFollowBusy.set(false);
    }
  }

  function onPressPocketFollow() {
    const member = profileMember();
    if (!member || followBusy() || pocketFollowState() === "同步中") return;
    if (pocketFollowState() === "重试同步") {
      void retryPocketFollowSync();
      return;
    }
    if (profilePocketFollowed()) {
      confirmDialog.set("unfollow-pocket");
      return;
    }
    void togglePocketFollow(true);
  }

  /** 本机关注只写本机名单，不动口袋账号。 */
  function toggleLocalFollow() {
    const member = profileMember();
    if (!member || followBusy()) return;
    const inPocket = profilePocketFollowed();
    const wasFollowed = member.followed;
    const starName = memberDisplayName(member);
    localFollowBusy.set(true);
    try {
      const result = props.store.setLocalFollow(member.userId, !wasFollowed);
      if (!result.ok) {
        showToast(wasFollowed ? "本地取关失败，请稍后重试" : "本地关注失败，请稍后重试", "error");
        return;
      }
      showToast(
        wasFollowed
          ? (inPocket ? "已移出本机关注，仍保留口袋关注" : "已移出本机，房间不再显示")
          : "已在本机关注该成员",
        "success",
      );
      trackRoomFollow(wasFollowed ? "unfollow" : "follow", "local", starName);
      if (!wasFollowed) promoteTemporaryRoom(member.userId);
      clearSelectionIfUnfollowed();
    } finally {
      localFollowBusy.set(false);
    }
  }

  async function confirmConnect() {
    confirmDialog.set(null);
    if (!qchatOptIn()) qchatOptIn.set(true);
    await connectRealtimeForActive();
  }

  async function confirmDisconnect() {
    confirmDialog.set(null);
    stopRealtimeTimer();
    resetQChatSlowTimer("disconnected");
    props.store.rooms.disconnectRealtime();
    qchatOptIn.set(false);
    qchatConnected.set(false);
    qchatStatus.set("disconnected");
    qchatHint.set("");
    qchatChannel = null;
    showToast("已断开房间连接", "success");
  }

  // ===== 发送 =====
  let speakBlockToastAt = 0;
  /**
   * 发言阻断原因（房间级不可发言的唯一判定口）：
   * unfollowed = 该成员不在口袋账号关注里（只有本地名单或临时房间），服务端不接受发言；
   * muted = 房主开了房间级禁言（room/info 的 sendText === false）。
   * null = 可发言，剩下的只看连接与冷却。
   */
  const speakBlock = (): "unfollowed" | "muted" | null => {
    if (!composerVisible()) return null;
    // 口袋关注拉取失败时所有房间来源都退化成 local，此时不拦（否则整页误禁言），交给服务端拒。
    const member = profileMember();
    const source = member ? followSourceOf(member) : undefined;
    if (props.store.follows.pocketError() === "" && source !== "pocket" && source !== "both") return "unfollowed";
    return roomPermission() && !roomPermission()!.sendText ? "muted" : null;
  };
  const speakBlocked = (): boolean => speakBlock() !== null;
  /** 阻断态点输入框 / 敲 Enter：只解释原因，绝不发起 QChat 建连（建连会顶掉手机端）。 */
  function noticeSpeakBlock() {
    const block = speakBlock();
    if (!block) return;
    if (Date.now() - speakBlockToastAt < 3000) return;
    speakBlockToastAt = Date.now();
    // 被墙的用户到不了 room:send；与 toast 共用节流，一次被拦下的意图算一条。
    trackEvent("room:send_blocked", { reason: block });
    showToast(block === "unfollowed"
      ? "该成员未在口袋账号关注，关注后才能发言"
      : "房主已开启全员禁言，暂时不能发言");
  }
  const composerVisible = (): boolean =>
    account().loggedIn
    && selectedUserId() !== 0
    && !smallLocked()
    && !roomClosed()
    && (chatStatus() === "ready" || scopeReloading());
  const canSendGift = (): boolean => composerVisible() && roomPermission()?.sendGift === true && activeChannelId() !== "" && !qchatPreviewMode();
  const qchatPreviewMode = (): boolean => false;
  const canSendNow = (): boolean => composerVisible() && !speakBlocked() && !sendBusy() && sendCooldownLeft() === 0 && qchatOptIn() && qchatConnected() && qchatStatus() === "connected";
  const showQChatRetry = (): boolean =>
    composerVisible()
    && !speakBlocked()
    && qchatOptIn()
    && !qchatPreviewMode()
    && (qchatStatus() === "disconnected"
      || qchatStatus() === "error"
      || qchatStatus() === "reconnecting"
      || (qchatStatus() === "connecting" && qchatConnectingSlow()));

  function composerPlaceholder(): string {
    if (!composerVisible()) return "";
    if (speakBlock() === "unfollowed") return "请关注后发言";
    if (speakBlocked()) return "暂时不能发言";
    if (sendBusy()) return "正在发送…";
    if (sendCooldownLeft() > 0) return `发送冷却中（${Math.ceil(sendCooldownLeft() / 1000)}s）…`;
    if (!qchatOptIn()) return "点击此处连接房间后发言";
    if (qchatStatus() === "connecting") return qchatConnectingSlow() ? "连接较慢，可点右侧重试…" : "正在连接房间…";
    if (qchatStatus() === "reconnecting") return qchatHint() || "连接断开，正在重连…";
    if (qchatStatus() !== "connected" || !qchatConnected()) return qchatHint() || "房间未连接，暂不能发言";
    return "说点什么…";
  }

  function sendButtonLabel(): string {
    if (sendBusy()) return "发送中";
    if (sendCooldownLeft() > 0) return `${Math.ceil(sendCooldownLeft() / 1000)}s`;
    return "发送";
  }

  function startSendCooldown() {
    clearSendCooldown();
    const cdMs = Math.max(SEND_COOLDOWN_MS, (roomPermission()?.cdTime ?? 0) * 1000);
    const until = Date.now() + cdMs;
    sendCooldownLeft.set(cdMs);
    cooldownTimer = setInterval(() => {
      const left = until - Date.now();
      if (left <= 0) {
        clearSendCooldown();
        return;
      }
      sendCooldownLeft.set(left);
    }, 200);
  }

  function clearSendCooldown() {
    if (cooldownTimer !== undefined) {
      clearInterval(cooldownTimer);
      cooldownTimer = undefined;
    }
    sendCooldownLeft.set(0);
  }

  function onComposerPress() {
    if (speakBlocked()) {
      noticeSpeakBlock();
      return;
    }
    if (!composerVisible() || sendBusy()) return;
    if (!qchatOptIn()) {
      confirmDialog.set("connect");
      return;
    }
    if (qchatStatus() !== "connected" || !qchatConnected()) {
      showToast(qchatHint() || "房间正在连接，请稍候");
    }
  }

  async function sendMessage(via: "enter" | "button") {
    if (!composerVisible()) return;
    if (speakBlocked()) {
      noticeSpeakBlock();
      return;
    }
    if (sendBusy() || sendCooldownLeft() > 0) return;
    if (!canSendNow()) {
      if (!qchatOptIn()) confirmDialog.set("connect");
      else if (qchatStatus() !== "connected" || !qchatConnected()) showToast(qchatHint() || "房间正在连接，请稍候");
      return;
    }
    const text = sendText().trim();
    if (!text) return;
    const room = overview();
    const channel = activeChannelId();
    if (!room || !channel) return;
    const reply = replyTarget();
    // 回复态必须在发送前取材：发送成功会清空 replyTarget，await 之后再读永远是 no。
    const hasReply = reply ? "yes" : "no";
    sendBusy.set(true);
    try {
      const result = await props.store.rooms.sendMessage(
        room.serverId,
        channel,
        text,
        reply
          ? {
              msgIdClient: reply.msgIdClient,
              senderName: reply.senderName,
              text: reply.text,
              giftName: reply.giftName,
              giftCount: reply.giftCount,
            }
          : null,
      );
      trackEvent("room:send", { result: "ok", via, hasReply });
      if (channel === activeChannelId() && room.serverId === activeServerId()) {
        mergeIncoming([result.message], "append");
        sendText.set("");
        replyTarget.set(null);
        writeRoomDraft(props.store.rooms.drafts, draftKeyFor(channel), { text: "", reply: null });
        startSendCooldown();
        scrollToBottomSoon();
        void markSeenSilent();
      }
    } catch (caught) {
      trackEvent("room:send", { result: "fail", via, hasReply });
      showToast(errorText(caught) || "发送失败", "error");
    } finally {
      sendBusy.set(false);
    }
  }

  function startReply(message: RoomMessage) {
    if (!canReplyToRoomMessage(message)) return;
    replyTarget.set({
      msgIdClient: message.msgIdClient,
      senderName: message.nick || "用户",
      text: message.text,
      giftName: message.kind === "gift" ? message.giftName : "",
      giftCount: message.kind === "gift" ? Math.max(1, message.giftCount || 1) : 0,
    });
    saveCurrentDraft();
  }

  function cancelReply() {
    replyTarget.set(null);
    saveCurrentDraft();
  }

  // ===== 语音 =====
  async function toggleAudio(message: RoomMessage) {
    if (!message.audioUrl) return;
    if (playingAudioId() === message.id && audioPlayer) {
      if (audioPlayer.state === "playing") {
        audioPlayer.pause();
        audioState.set("paused");
      } else if (audioPlayer.state === "paused" || audioPlayer.state === "ended") {
        if (audioPlayer.state === "ended") audioPlayer.seek(0);
        try {
          await audioPlayer.play();
          audioState.set("playing");
        } catch (caught) {
          audioError.set(errorText(caught));
        }
      }
      return;
    }
    stopAudio();
    stopVideo();
    try {
      const player = new AudioPlayer(message.audioUrl);
      audioPlayer = player;
      playingAudioId.set(message.id);
      audioState.set("loading");
      player.on("progress", (progress) => {
        if (audioPlayer !== player) return;
        audioProgress.set(progress.currentTime);
        audioState.set(player.state);
      });
      player.on("end", () => {
        if (audioPlayer !== player) return;
        audioState.set("ended");
        audioProgress.set(0);
      });
      player.on("error", (error) => {
        if (audioPlayer !== player) return;
        audioError.set(error.message || error.code || "语音播放失败");
        audioState.set("paused");
      });
      await player.play();
      if (audioPlayer === player) audioState.set(player.state);
    } catch (caught) {
      audioError.set(errorText(caught));
      audioState.set("paused");
    }
  }

  function toggleVideo(message: RoomMessage) {
    if (!message.videoUrl) return;
    if (playingVideoId() === message.id) {
      playingVideoId.set(null);
      return;
    }
    stopAudio();
    playingVideoId.set(message.id);
  }

  function endVideo(message: RoomMessage) {
    if (playingVideoId() === message.id) playingVideoId.set(null);
  }

  // ===== 复制 / 图片 / 直播 =====
  async function runCopy(key: string, message: RoomMessage) {
    const target = (() => {
      if (key === "text") return message.text;
      if (key === "image") return message.imageUrl;
      if (key === "audio") return message.audioUrl;
      if (key === "video") return message.videoUrl;
      if (key === "share") return message.shareUrl;
      return "";
    })();
    if (!target) return;
    const label = key === "text" ? "复制文字" : key === "image" ? "复制图片链接" : key === "audio" ? "复制语音链接" : key === "share" ? "复制网页链接" : "复制视频链接";
    const result = await Clipboard.writeText(target);
    if (result === "failed") showToast(`${label}失败`, "error");
    else showToast(`已${label}`, "success");
  }

  function copyPrimary(message: RoomMessage) {
    const target = roomCopyPrimary(message);
    if (target) void runCopy(target.key, message);
  }

  function openImagePreview(message: RoomMessage) {
    const items = buildRoomImagePreviewItems(messages());
    preview.set({ items, index: roomImagePreviewIndex(items, message.id), from: "room", starName: "" });
    trackEvent("image:view", { from: "room", starName: "" });
  }

  async function downloadPreviewImage(item: RoomImagePreviewItem) {
    if (imageDownloading()) return;
    const source = preview();
    const from = source?.from ?? "room";
    const starName = source?.starName ?? "";
    imageDownloading.set(true);
    try {
      const saved = await props.store.rooms.downloadImage(item.url, roomImageDownloadStem(item));
      trackEvent("image:save", { from, starName, result: "ok" });
      showToast(`已下载到下载目录：${saved.fileName}`, "success");
    } catch {
      trackEvent("image:save", { from, starName, result: "fail" });
      showToast("图片下载失败，可能该图片所在域名未开放跨域读取", "error");
    } finally {
      imageDownloading.set(false);
    }
  }

  // ===== 按日期查看历史（只读，不影响已读水位/贴底/轮询） =====
  function closeDateDialog() {
    dateDialogOpen.set(false);
    dateRequestId += 1;
  }

  function scrollDateToBottomSoon() {
    setTimeout(() => {
      if (!dateDialogOpen()) return;
      try { dateListRef?.scrollToEnd({ animated: false }); } catch {}
    }, 60);
  }

  function handleDateListLayout(event: { bounds: { size: { height: number } } }) {
    dateContentHeight = event.bounds.size.height;
    if (!datePendingAnchor) return;
    const anchor = datePendingAnchor;
    datePendingAnchor = null;
    const target = roomHistoryAnchoredOffset(anchor.offsetY, anchor.contentHeight, dateContentHeight);
    if (target !== null) {
      setTimeout(() => {
        if (!dateDialogOpen()) return;
        try { dateListRef?.scrollTo({ y: target, animated: false }); } catch {}
      }, 0);
    }
  }

  function handleDateScroll(event: ScrollEvent) {
    dateScrollOffset = event.offset.y;
    dateContentHeight = event.contentSize.height;
    if (event.offset.y <= 60 && !dateLoading() && !dateLoadingMore() && !dateExhausted() && dateCursor > 0) {
      void loadMoreDate();
    }
  }

  async function jumpDate(date: string | null | undefined) {
    const channel = dateChannel();
    if (!channel) return;
    const now = Date.now();
    if (!isRoomDateQueryable(date, now, dateArchiveStart())) {
      showToast(`只能查询 ${dateArchiveStart()} 至今天的历史消息`, "warning");
      return;
    }
    const text = roomLocalDateString(date);
    const nextTime = dateToNextTime(date, now);
    if (!text || nextTime <= 0) return;
    dateValue.set(text);
    const requestId = ++dateRequestId;
    const scopeValue = dateScope();
    dateLoading.set(true);
    dateLoadingMore.set(false);
    dateError.set("");
    dateEmpty.set(false);
    dateMissedDay.set(false);
    dateFallbackDate.set("");
    dateHasQueried.set(true);
    datePendingAnchor = null;
    dateCursor = 0;
    try {
      const page = await props.store.rooms.fetchMessages(
        channel.channelId,
        channel.serverId,
        scopeValue === "homeowner" ? "homeowner" : "all",
        nextTime,
      );
      if (requestId !== dateRequestId) return;
      const list = scopeValue === "homeowner"
        ? page.messages.filter((message) => message.userId !== "63")
        : page.messages;
      const merged = mergeRoomMessagePages<RoomMessage>([], list);
      dateMessages.set(merged);
      dateCursor = nextRoomPageCursor(nextTime, parseCursor(page.nextTime));
      dateExhausted.set(list.length === 0 || dateCursor === 0);
      const missed = list.length > 0 && !hasRoomMessageOnDay(merged, date);
      dateMissedDay.set(missed);
      if (missed && merged.length > 0) {
        dateFallbackDate.set(roomLocalDateString(merged[merged.length - 1].msgTimeMs));
      }
    } catch (caught) {
      if (requestId !== dateRequestId) return;
      const classified = classifyRoomDateError(caught);
      if (classified.empty) {
        dateMessages.set([]);
        dateCursor = 0;
        dateExhausted.set(true);
        dateEmpty.set(true);
        dateError.set("");
      } else {
        dateError.set(classified.message);
      }
    } finally {
      if (requestId === dateRequestId) {
        dateLoading.set(false);
        if (dateMessages().length > 0) scrollDateToBottomSoon();
      }
    }
  }

  async function loadMoreDate() {
    if (dateLoading() || dateLoadingMore() || dateExhausted() || dateCursor <= 0) return;
    const channel = dateChannel();
    if (!channel) return;
    const requestId = dateRequestId;
    const scopeValue = dateScope();
    const requested = dateCursor;
    const anchorOffset = dateScrollOffset;
    const anchorHeight = dateContentHeight;
    dateLoadingMore.set(true);
    dateError.set("");
    try {
      const page = await props.store.rooms.fetchMessages(
        channel.channelId,
        channel.serverId,
        scopeValue === "homeowner" ? "homeowner" : "all",
        requested,
      );
      if (requestId !== dateRequestId) return;
      const list = scopeValue === "homeowner"
        ? page.messages.filter((message) => message.userId !== "63")
        : page.messages;
      const existing = dateMessages();
      const merged = mergeRoomMessagePages(existing, list);
      dateMessages.set(merged);
      if (merged.length > existing.length && anchorHeight > 0) {
        datePendingAnchor = { offsetY: anchorOffset, contentHeight: anchorHeight };
      }
      dateCursor = nextRoomPageCursor(requested, parseCursor(page.nextTime));
      if (list.length === 0 || dateCursor === 0) dateExhausted.set(true);
    } catch (caught) {
      if (requestId !== dateRequestId) return;
      const classified = classifyRoomDateError(caught);
      if (classified.empty) {
        dateExhausted.set(true);
      } else {
        dateError.set(classified.message);
      }
    } finally {
      if (requestId === dateRequestId) dateLoadingMore.set(false);
    }
  }

  function openDateDialog() {
    const userId = selectedUserId();
    if (!userId) return;
    const closed = viewMode() === "small" ? smallClosed() : (roomClosed() || isRoomClosedFor(userId));
    const archive = viewMode() === "small" ? null : (closureOf(userId) ?? null);
    const serverId = activeServerId();
    const channel = resolveRoomDateChannel({
      closed,
      archive: archive ? { channelId: archive.channelId, serverId: archive.serverId } : null,
      viewMode: viewMode(),
      small: smallChannelId() ? { channelId: smallChannelId(), serverId } : null,
      room: roomChannelId() ? { channelId: roomChannelId(), serverId } : null,
    });
    if (!channel) {
      showToast(closed ? "该房间没有可查看的历史频道" : "暂未解析到可查看的房间频道", "warning");
      return;
    }
    const join = activeMember()?.joinTime || "";
    const now = Date.now();
    const start = resolveRoomArchiveStart(join, now);
    const fromJoin = join.trim() !== "" && start === roomLocalDateString(join);
    dateChannel.set(channel);
    dateScope.set(scope());
    dateArchiveStart.set(start);
    dateArchiveFromJoin.set(fromJoin);
    dateDialogOpen.set(true);
    trackEvent("room:date_open");
    dateValue.set(roomLocalDateString(now));
    dateMessages.set([]);
    dateCursor = 0;
    dateHasQueried.set(false);
    dateLoading.set(false);
    dateLoadingMore.set(false);
    dateExhausted.set(false);
    dateError.set("");
    dateEmpty.set(false);
    dateMissedDay.set(false);
    dateFallbackDate.set("");
    datePendingAnchor = null;
    void jumpDate(roomLocalDateString(now));
  }

  // ===== 删除自己发送的消息 =====
  function canDelete(message: RoomMessage): boolean {
    return canDeleteRoomMessage(message, String(account().userId || ""));
  }

  function askDeleteMessage(message: RoomMessage) {
    if (!canDelete(message)) return;
    menu.set(null);
    deleteTarget.set(message);
  }

  async function confirmDeleteMessage() {
    const message = deleteTarget();
    if (!message) return;
    deleteTarget.set(null);
    const channelId = activeChannelId();
    if (!channelId) {
      showToast("当前频道不可用，无法删除消息", "error");
      return;
    }
    try {
      await props.store.rooms.deleteMessage(channelId, message.msgIdClient, message.msgTimeMs);
      deletedMessageIds.add(message.id);
      if (message.msgIdClient) deletedClientIds.add(message.msgIdClient);
      messages.set(messages().filter((item) => item.id !== message.id));
      essenceMessages.set(essenceMessages().filter((item) => item.id !== message.id));
      showToast("消息已删除", "success");
    } catch (caught) {
      showToast(errorText(caught) || "删除失败", "error");
    }
  }

  // ===== 相册批量下载 =====
  function stopAlbumPoll() {
    if (albumPollTimer !== undefined) {
      clearInterval(albumPollTimer);
      albumPollTimer = undefined;
    }
  }

  function openAlbumDownloadConfirm() {
    if (albumPhotos().length === 0 || albumDownloading()) return;
    albumFilterSmall.set(true);
    albumConfirmOpen.set(true);
  }

  async function confirmAlbumDownload() {
    if (albumDownloading()) return;
    const photos = albumPhotos().slice();
    albumConfirmOpen.set(false);
    if (photos.length === 0) return;
    const filterSmall = albumFilterSmall();
    const sources: RoomAlbumDownloadSource[] = photos.map((message) => ({
      url: message.imageUrl,
      width: message.imageWidth,
      height: message.imageHeight,
      msgTime: message.msgTimeMs,
      nickname: message.nick,
      stem: roomImageDownloadStem({
        nickname: message.nick,
        timestampMs: message.msgTimeMs,
        width: message.imageWidth,
        height: message.imageHeight,
      }),
    }));
    albumDownloading.set(true);
    albumProgress.set({ processed: 0, total: photos.length, downloaded: 0, skipped: 0, failed: 0 });
    stopAlbumPoll();
    albumPollTimer = setInterval(() => {
      void (async () => {
        try {
          const latest = await Promise.resolve(props.store.rooms.albumProgress());
          if (albumDownloading()) albumProgress.set(latest);
        } catch {}
      })();
    }, 250);
    try {
      const result = await props.store.rooms.albumDownload(sources, filterSmall);
      if (result.canceled) return;
      // 批量保存是相册最重的动作，只记本次范围与成功规模，不记房间或成员。
      trackEvent("image:album_save", {
        count: countBucket(photos.length),
        saved: countBucket(result.downloaded),
      });
      const summary = roomAlbumDownloadSummary(result);
      showToast(summary.text, summary.tone);
    } catch {
      showToast("相册下载失败，请稍后重试", "error");
    } finally {
      stopAlbumPoll();
      albumDownloading.set(false);
    }
  }

  function jumpToUnreadDivider() {
    if (activeUnreadAnchor() === null) return;
    unreadJumped.set(true);
    const viewport = lastViewportHeight > 0 ? lastViewportHeight : Math.max(220, windowSize().height - 260);
    const target = Math.max(0, unreadDividerY() - Math.round(viewport * 0.25));
    atBottom.set(false);
    listRef?.scrollTo({ y: target, animated: true });
  }

  function toggleMessageExpanded(id: string) {
    const next = new Set(expandedMessages());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expandedMessages.set(next);
  }

  function markAvatarFailed(key: string) {
    const next = new Set(failedAvatars());
    next.add(key);
    failedAvatars.set(next);
  }

  function markMediaFailed(key: string) {
    const next = new Set(failedMedia());
    next.add(key);
    failedMedia.set(next);
  }

  const openingLiveKeys = new Set<string>();

  async function launchLiveFloat(key: string, input: LiveFloatOpenInput) {
    if (openingLiveKeys.has(key)) return;
    openingLiveKeys.add(key);
    try {
      const result = await openLiveOrPlaybackFloat(props.store, input);
      if (!result.ok) showToast(`无法打开播放窗：${result.error}`, "error");
    } catch (caught) {
      showToast(`无法打开播放窗：${caught instanceof Error ? caught.message : String(caught)}`, "error");
    } finally {
      openingLiveKeys.delete(key);
    }
  }

  function openLiveMessage(message: RoomMessage) {
    if (!message.liveId) return;
    const onAir = liveLoaded() ? Array.from(liveMap().values()).some((item) => item.liveId === message.liveId) : null;
    const playback = message.liveIsPlayback || onAir === false;
    void launchLiveFloat(`message:${playback ? "playback" : "live"}:${message.liveId}`, {
      liveId: message.liveId,
      kind: playback ? "playback" : "live",
      title: message.liveTitle || liveShareTitle(message.text) || (playback ? "回放" : "直播分享"),
      anchor: message.nick,
      avatar: message.avatar,
      cover: message.liveCover,
      liveType: message.liveType || 1,
      liveMode: message.liveMode || 0,
      startTimeMs: message.liveStartTime || Date.now(),
    });
  }

  async function markAllRoomsRead() {
    if (markAllBusy()) return;
    const unread = unreadBatch().rooms.filter((room) => room.count > 0).length;
    if (unread === 0) return;
    markAllBusy.set(true);
    try {
      const result = await props.store.unread.markAllRead();
      props.store.unread.refresh();
      showToast(`已将 ${result.rooms} 个房间标为已读`, "success");
    } catch (caught) {
      showToast(`一键已读失败：${errorText(caught)}`, "error");
    } finally {
      markAllBusy.set(false);
    }
  }

  function openShareMessage(message: RoomMessage) {
    const url = (message.shareUrl || "").trim();
    if (!/^https?:\/\//i.test(url)) return;
    void openUrl(url).catch(() => showToast("打开网页失败", "error"));
  }

  function openProfileLive(live: LiveItem) {
    void launchLiveFloat(`profile-live:${live.liveId}`, {
      liveId: live.liveId,
      kind: "live",
      title: live.title || "直播中",
      anchor: live.anchorName,
      avatar: live.avatarUrl,
      cover: live.coverUrl,
      liveType: live.liveType,
      liveMode: live.liveMode,
      startTimeMs: live.ctimeMs,
      onlineNum: live.onlineUserNum,
    });
  }

  // ===== 右键菜单 =====
  const roomMessageMenuItems = (message: RoomMessage) => {
    const items: { key: string; label: string; danger?: boolean }[] = [];
    if (canReplyToRoomMessage(message)) items.push({ key: "reply", label: "回复" });
    for (const target of roomCopyTargetsForMenu(message)) items.push({ key: target.key, label: target.label });
    if (canDelete(message)) items.push({ key: "delete", label: "删除", danger: true });
    return items;
  };

  function roomCopyTargetsForMenu(message: RoomMessage): { key: string; label: string }[] {
    const result: { key: string; label: string }[] = [];
    const primary = roomCopyPrimary(message);
    if (!primary) return result;
    result.push({ key: primary.key, label: primary.label });
    if (primary.key === "text") {
      if (message.imageUrl) result.push({ key: "image", label: "复制图片链接" });
      if (message.audioUrl) result.push({ key: "audio", label: "复制语音链接" });
      if (message.videoUrl) result.push({ key: "video", label: "复制视频链接" });
    }
    return result;
  }

  const roomMenuItems = (userId: number) => {
    const items: { key: string; label: string }[] = [
      { key: isPinned(userId) ? "unpin" : "pin", label: isPinned(userId) ? "取消置顶" : "置顶" },
    ];
    const big = unreadChannelCountOf(unreadBatch(), userId, "room");
    const small = unreadChannelCountOf(unreadBatch(), userId, "small");
    if (big > 0) items.push({ key: "read-room", label: "大房间标为已读" });
    if (small > 0) items.push({ key: "read-small", label: "小房间标为已读" });
    return items;
  };

  function menuItems(): { key: string; label: string; danger?: boolean }[] {
    const current = menu();
    if (!current) return [];
    return current.target.kind === "message" ? roomMessageMenuItems(current.target.message) : roomMenuItems(current.target.userId);
  }

  function openMenu(x: number, y: number, target: MenuTarget) {
    const maxX = Math.max(8, windowSize().width - 160);
    const maxY = Math.max(8, windowSize().height - 180);
    menu.set({ x: Math.min(Math.max(8, x), maxX), y: Math.min(Math.max(8, y), maxY), target });
  }

  function openMessageMenu(event: { pagePosition: { x: number; y: number } }, message: RoomMessage) {
    openMenu(event.pagePosition.x, event.pagePosition.y, { kind: "message", message });
  }

  function openRoomMenu(event: { pagePosition: { x: number; y: number } }, userId: number, nickname: string) {
    openMenu(event.pagePosition.x, event.pagePosition.y, { kind: "room", userId, nickname });
  }

  async function togglePin(userId: number, from: "menu" | "header") {
    const action = isPinned(userId) ? "unpin" : "pin";
    const entry = displayRooms().find((member) => member.userId === userId);
    const starName = entry ? memberDisplayName(entry) : "";
    await props.store.rooms.pins.toggle(userId);
    trackEvent("room:pin", { action, from, starName });
    reorderRoomList();
  }

  function onMenuPick(key: string) {
    const current = menu();
    menu.set(null);
    if (!current) return;
    if (current.target.kind === "room") {
      const { userId } = current.target;
      if (key === "pin" || key === "unpin") {
        void togglePin(userId, "menu");
        return;
      }
      void props.store.unread.markRead(userId, key === "read-small" ? "small" : "room");
      return;
    }
    const message = current.target.message;
    if (key === "delete") {
      askDeleteMessage(message);
      return;
    }
    if (key === "reply") {
      startReply(message);
      return;
    }
    void runCopy(key, message);
  }

  // ===== 左列加载 =====
  async function refreshLiveMap() {
    liveRefreshing.set(true);
    try {
      // 与原版 live-status store 一致：全站直播分页拉全量（最多 10 页）再按 userId 匹配，
      // 不能只看第一页，否则后面页的在播成员在左列既不标 LIVE 也不参与直播优先排序。
      const next = new Map<number, LiveItem>();
      const seenLiveIds = new Set<string>();
      let cursor = "0";
      for (let page = 0; page < 10; page++) {
        const feed = await props.store.live.fetchFeed(cursor);
        for (const item of feed.items) {
          const liveId = String(item.liveId);
          if (seenLiveIds.has(liveId)) continue;
          seenLiveIds.add(liveId);
          const userId = Number(item.userId);
          if (Number.isFinite(userId) && userId > 0 && !next.has(userId)) next.set(userId, item);
        }
        if (!hasMoreLivePage(feed.next) || feed.items.length === 0) break;
        cursor = feed.next;
      }
      liveMap.set(next);
      liveLoaded.set(true);
      lastLiveFetchedAt = Date.now();
      reorderRoomList();
    } catch {
      // 直播状态失败不影响房间列表。
    } finally {
      liveRefreshing.set(false);
    }
  }

  /** 后台补齐房间服务器图标：失败保留成员 / 官方头像兜底，不阻塞首屏。 */
  async function refreshRoomIcons(entries: { serverId: string }[]) {
    const ids: string[] = [];
    for (const entry of entries) {
      const serverId = (entry.serverId || "").trim();
      if (serverId && !ids.includes(serverId)) ids.push(serverId);
    }
    if (ids.length === 0) return;
    try {
      const icons = await props.store.rooms.fetchServerIcons(ids);
      const current = serverIcons();
      const next = new Map(current);
      let changed = false;
      for (const item of icons) {
        if (!item.icon || next.get(item.serverId) === item.icon) continue;
        next.set(item.serverId, item.icon);
        changed = true;
      }
      if (changed) serverIcons.set(next);
    } catch {
      // 图标补全失败不影响列表：保留成员 / 官方头像兜底。
    }
  }

  let deferredEntries: { serverId: string }[] = [];
  let listDeferredStarted = false;

  /** 首屏消息就绪后再补房间图标与直播状态，避免与消息首包争抢同域限流。 */
  function startListDeferred() {
    if (listDeferredStarted) return;
    listDeferredStarted = true;
    if (deferredEntries.length > 0) void refreshRoomIcons(deferredEntries);
    void refreshLiveMap();
  }

  /** 套用一份 userId → serverId 映射（落盘缓存或网络回包共用）。 */
  function applyRoomMap(entries: { userId: string | number; serverId: string; channelId?: string }[]) {
    const ids = new Set(entries.map((entry) => String(entry.userId)));
    const servers = new Map<number, string>();
    const channels = new Map(memberChannelIds());
    for (const entry of entries) {
      const id = Number(entry.userId);
      if (!Number.isFinite(id) || id <= 0) continue;
      servers.set(id, entry.serverId);
      const channelId = (entry.channelId || "").trim();
      if (channelId) {
        channels.set(id, channelId);
        knownChannels.set(id, channelId);
      }
    }
    roomMemberIds.set(ids);
    memberServerIds.set(servers);
    memberChannelIds.set(channels);
    deferredEntries = entries;
    hydrateCachedIcons(entries);
  }

  /** 同步种内存缓存里的服务器图标：页面切回时左列头像首帧就绪，不出现成员头像→服务器图标的翻转。 */
  function hydrateCachedIcons(entries: { userId: string | number; serverId: string }[]) {
    const ids: string[] = [];
    for (const entry of entries) {
      const serverId = (entry.serverId || "").trim();
      if (serverId && !ids.includes(serverId)) ids.push(serverId);
    }
    if (ids.length === 0) return;
    const cached = props.store.rooms.fetchCachedServerIcons(ids);
    if (cached.length === 0) return;
    const next = new Map(serverIcons());
    let changed = false;
    for (const item of cached) {
      if (item.icon && next.get(item.serverId) !== item.icon) {
        next.set(item.serverId, item.icon);
        changed = true;
      }
    }
    if (changed) serverIcons.set(next);
  }

  async function loadRooms() {
    if (loadingRooms()) return;
    if (!account().loggedIn) {
      loadError.set("");
      return;
    }
    loadingRooms.set(true);
    loadError.set("");
    listDeferredStarted = false;
    try {
      // 关注镜像后台刷新：本地名单先渲染，镜像回来后再补来源标记，不拦列表首屏。
      const pocketReady = props.store.follows.refreshPocket();
      const pickFirst = (): RoomEntry | undefined => {
        const ids = roomMemberIds();
        return sortRoomEntries(
          followed().filter((member) => ids.has(String(member.userId))),
          roomSortKey,
        )[0];
      };
      /** 选中首选房间；没有可选项时先补后台数据，并在镜像就绪后补选。 */
      const bootstrap = async () => {
        const first = pickFirst();
        if (first && selectedUserId() === 0) {
          await selectMember(first.userId);
          return;
        }
        startListDeferred();
        if (selectedUserId() === 0) {
          void pocketReady.then(() => {
            if (selectedUserId() !== 0) return;
            const late = pickFirst();
            if (late) void selectMember(late.userId);
          });
        }
      };
      // 落盘频道缓存先行：列表零网络渲染，选中与后台数据立刻开跑。
      const cached = props.store.rooms.fetchCachedMap();
      if (cached.length > 0) {
        applyRoomMap(cached);
        mapLoaded.set(true);
        loadingRooms.set(false);
        reorderRoomList();
        await bootstrap();
      }
      // 网络映射随后校正列表（新增关注 / 关闭的房间）；已有选中时不重复走选中流程。
      const entries = await props.store.rooms.fetchMap();
      applyRoomMap(entries);
      mapLoaded.set(true);
      loadingRooms.set(false);
      reorderRoomList();
      await bootstrap();
    } catch (caught) {
      loadingRooms.set(false);
      loadError.set(errorText(caught) || "读取关注房间失败");
    }
  }

  function startPollTimer() {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = setInterval(() => { void pollLatest(); }, ROOM_MESSAGE_POLL_MS);
  }

  function startLiveTimer() {
    if (liveTimer !== undefined) clearInterval(liveTimer);
    liveTimer = setInterval(() => {
      if (props.active() && account().loggedIn) void refreshLiveMap();
    }, 120000);
  }

  // 对齐原版 KeepAlive 的 onActivated/onDeactivated：页面隐藏时保持已选房间与消息流，
  // 切回只做轻量刷新（立即轮询当前房间、按 120s 新鲜度补直播状态、恢复 QChat 轮询），
  // 不重建列表也不重拉频道映射 / 首屏消息。
  let roomPageActive = props.active();
  effect(() => {
    const active = props.active();
    if (active === roomPageActive) return;
    roomPageActive = active;
    if (!active || !account().loggedIn) return;
    if (chatStatus() === "ready") void pollLatest(true);
    if (qchatOptIn() && qchatChannel) startRealtimeTimer();
    if (lastLiveFetchedAt === 0 || Date.now() - lastLiveFetchedAt > 120000) void refreshLiveMap();
  });

  // 消息页红点：切到房间页 / 登录态变化 / 换号时轻量拉一次消息盒子首页。
  let lastMessagesActive = false;
  let lastMessagesAccountKey = "";
  effect(() => {
    const active = props.active();
    const acct = account();
    const key = `${acct.loggedIn ? 1 : 0}|${acct.userId}|${acct.savedAtMs}`;
    if (active === lastMessagesActive && key === lastMessagesAccountKey) return;
    lastMessagesActive = active;
    lastMessagesAccountKey = key;
    if (active && acct.loggedIn) void props.store.messages.refreshUnread();
    else if (!acct.loggedIn) props.store.messages.setUnread(false);
  });

  // 离开房间页：停止定时器与连接，避免旧页面继续请求/占用在线态。
  effect(() => () => {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (liveTimer !== undefined) clearInterval(liveTimer);
    if (realtimeTimer !== undefined) clearInterval(realtimeTimer);
    if (arrivingTimer !== undefined) clearTimeout(arrivingTimer);
    if (scrollToEndTimer !== undefined) clearTimeout(scrollToEndTimer);
    if (qchatSlowTimer !== undefined) clearTimeout(qchatSlowTimer);
    props.store.unread.setViewing(null);
    clearSendCooldown();
    stopAudio();
    stopVideo();
    if (qchatOptIn()) props.store.rooms.disconnectRealtime();
  });

  // 同步当前前台正打开的频道至通知中心：前台聚焦该频道时静默缓冲，失焦/切房后再合并补投。
  let lastViewingSig = "";
  effect(() => {
    const loggedIn = account().loggedIn;
    const pageActive = props.active();
    const visible = lifecycle() === "active";
    const userId = selectedUserId();
    const mode = viewMode();
    const ready = chatStatus() === "ready" || scopeReloading();
    const locked = mode === "small" ? (smallLocked() || smallPreviewMode() || smallClosed()) : roomClosed();
    const canView = loggedIn && pageActive && visible && ready && !locked && userId > 0;
    const sig = canView ? `${userId}:${mode}` : "";
    if (sig === lastViewingSig) return;
    lastViewingSig = sig;
    if (canView) props.store.unread.setViewing(userId, mode);
    else props.store.unread.setViewing(null);
  });

  // 未读角标回流时，贴底阅读自动补标。
  effect(() => {
    const count = currentUnread();
    if (count <= 0) return;
    if (!props.active() || !atBottom() || messages().length === 0 || chatStatus() !== "ready" || smallLocked()) return;
    void autoMarkSeen();
  });

  // 字号变化后重新贴底（正文高度变了，原位置可能悬空）。
  effect(() => {
    bodyFontSize();
    if (atBottom() && messages().length > 0) scrollToBottomSoon();
  });

  // 置顶变化立即重排（对齐原版 watch(pinnedIds)）：显式操作要当场看到结果。
  let lastPinKey = "";
  effect(() => {
    const key = props.store.rooms.pins.snapshot().join(",");
    if (key === lastPinKey) return;
    lastPinKey = key;
    if (mapLoaded()) reorderRoomList();
  });

  // 关注成员变化 / 新房间映射回来时纳入排序。
  let lastVisibleRoomKey = "";
  effect(() => {
    const rooms = visibleRooms();
    const key = rooms.map((member) => member.userId).join(",");
    if (key === lastVisibleRoomKey) return;
    lastVisibleRoomKey = key;
    if (mapLoaded()) reorderRoomList();
  });

  // 关闭线索 / 当前频道变化：重新排序并复核带线索的房间（只复核一次）。
  let lastClosureSignature = "";
  effect(() => {
    if (!mapLoaded()) return;
    const hints = closureHints();
    const channels = memberChannelIds();
    const key = Array.from(hints.keys())
      .sort((left, right) => left - right)
      .map((userId) => `${userId}:${channels.get(userId) || ""}:${hints.get(userId)?.channelId || ""}`)
      .join("|");
    if (key === lastClosureSignature) return;
    lastClosureSignature = key;
    reorderRoomList();
    void verifyClosureHints();
  });

  // 未读变化：只在出现新未读或最新未读时间前移时重排；读掉未读不把刚点的房间抽走。
  effect(() => {
    if (!mapLoaded()) return;
    const batch = unreadBatch();
    const ids = new Set<number>();
    const latest = new Map<number, number>();
    for (const member of visibleRooms()) {
      if (unreadCountOf(batch, member.userId) <= 0) continue;
      ids.add(member.userId);
      latest.set(member.userId, unreadRoomOf(batch, member.userId)?.latestTime ?? 0);
    }
    if (shouldResortRoomUnread(sortedUnreadIds, ids, sortedUnreadLatest, latest)) {
      reorderRoomList();
    } else {
      sortedUnreadIds = ids;
      sortedUnreadLatest = latest;
    }
  });

  let lastGiftScopeKey = "";
  effect(() => {
    const key = `${giftAccount()}|${activeChannelId()}`;
    if (key === lastGiftScopeKey) return;
    lastGiftScopeKey = key;
    if (giftOpen()) giftOpen.set(false);
  });

  // 模拟原版 /rooms?member=<userId>&room=small 路由：App 层写入一次性目标，进入房间页后消费。
  effect(() => {
    const target = props.temporaryMember?.() ?? 0;
    const targetKind = props.temporaryRoomKind?.() === "small" ? "small" : "room";
    if (!target) {
      lastTemporarySignature = "";
      return;
    }
    const sig = `${target}:${targetKind}`;
    if (!props.active() || lastTemporarySignature === sig) return;
    lastTemporarySignature = sig;
    void openTemporaryRoom(target, targetKind);
  });

  void props.store.rooms.pins.load();
  if (account().loggedIn) {
    void loadRooms();
    startPollTimer();
    startLiveTimer();
  }

  const quoteMap = (): { byClient: Map<string, RoomMessage>; byServer: Map<string, RoomMessage> } => {
    const byClient = new Map<string, RoomMessage>();
    const byServer = new Map<string, RoomMessage>();
    for (const message of messages()) {
      if (message.msgIdClient) byClient.set(message.msgIdClient, message);
      if (message.msgIdServer) byServer.set(message.msgIdServer, message);
    }
    return { byClient, byServer };
  };
  const quoteToneFor = (message: RoomMessage, maps: { byClient: Map<string, RoomMessage>; byServer: Map<string, RoomMessage> }): RoomQuoteTone => {
    const id = message.replyToMessageId || "";
    const target = id ? maps.byClient.get(id) ?? maps.byServer.get(id) ?? null : null;
    return roomQuoteTone(message, target, selectedUserId());
  };

  const displayRooms = (): RoomEntry[] => orderedRooms();
  const asideWidth = (): number => Math.min(264, Math.max(200, Math.round(windowSize().width * 0.1886)));
  const sideWidth = (): number => Math.min(300, Math.max(240, Math.round(windowSize().width * 0.30)));
  const mainPaneWidth = (): number => Math.max(0, windowSize().width - sideWidth() - 42);
  const headCompactIcons = (): boolean => mainPaneWidth() <= 700;
  const headUltraNarrow = (): boolean => mainPaneWidth() <= 620;
  const activeBackground = () => {
    if (!displayPrefs().roomMessageShowBackground) return null;
    const raw = resolveRoomBackgroundValue(roomPermission());
    return resolveRoomBackground(raw);
  };
  let lastBgUrl = "";
  effect(() => {
    const bg = activeBackground();
    const url = bg?.kind === "image" ? bg.url : "";
    if (url === lastBgUrl) return;
    lastBgUrl = url;
    bgImageState.set("loading");
    bgImagePosition.set("center");
  });
  const activeToneKey = (): "default" | "light" | "dark" => {
    const bg = activeBackground();
    if (!bg) return "default";
    if (bg.kind === "image") return bgImageState() === "loaded" ? bg.tone : "default";
    return bg.tone;
  };
  const activePalette = (): RoomTonePalette => ROOM_TONES[activeToneKey()];
  const asideVisible = (): boolean => windowSize().width > 960;
  const albumPhotos = (): RoomMessage[] => messages().filter((message) => message.imageUrl !== "");
  const isSmallPhoto = (message: RoomMessage): boolean => {
    if (message.imageWidth <= 0 || message.imageHeight <= 0) return false;
    return Math.min(message.imageWidth, message.imageHeight) < SMALL_IMAGE_MIN_SIDE;
  };
  const visibleAlbumPhotos = (): RoomMessage[] => hideSmall() ? albumPhotos().filter((message) => !isSmallPhoto(message)) : albumPhotos();
  const albumCountText = (): string => {
    const all = albumPhotos().length;
    const visible = visibleAlbumPhotos().length;
    return hideSmall() && visible !== all ? `${visible}/${all}` : String(all);
  };
  // 卡片内宽 = 侧栏 - 左描边 1 - Scroll 内边距 24 - 卡片内边距 28 - 卡片描边 2，
  // 再扣三列之间的两个 6px 间距；留 3px 余量，窗口略窄时也只缩格子不换行。
  const albumCell = (): number => Math.max(36, Math.floor((asideWidth() - 70) / 3));
  const headerMember = (): RoomEntry | null => activeMember();
  const profileMember = (): RoomEntry | null => activeMember();
  /** 头像：服务器图标优先，未命中回退成员 / 官方头像。 */
  const roomAvatarFor = (member: RoomEntry): string => {
    const serverId = memberServerIds().get(member.userId)
      || (member.userId === selectedUserId() ? overview()?.serverId || "" : "");
    const icon = serverId ? serverIcons().get(serverId) || "" : "";
    return icon || member.avatarUrl;
  };
  const profileAccent = (): string => {
    const member = profileMember();
    if (!member) return C.brand;
    if (member.official) return C.brand;
    return memberTeamAccent(member);
  };
  const profileFacts = (): { label: string; value: string }[] => {
    const member = profileMember();
    if (!member) return [];
    const facts: { label: string; value: string }[] = [];
    if (member.birthday) facts.push({ label: "生日", value: member.birthday });
    if (member.constellation) facts.push({ label: "星座", value: member.constellation });
    if (member.group) facts.push({ label: "团体", value: member.group });
    if (member.joinTime) facts.push({ label: "入团", value: member.joinTime });
    return facts;
  };
  const selectedRoomLive = (): LiveItem | null => liveFor(selectedUserId());
  const tabs = (): ReturnType<typeof buildRoomTabs> => buildRoomTabs({
    roomName: roomChannelName(),
    roomIcon: roomChannelIcon(),
    bigUnread: unreadChannelCountOf(unreadBatch(), selectedUserId(), "room"),
    roomClosed: isRoomClosedFor(selectedUserId()),
    small: smallChannelId() !== ""
      ? {
          name: smallChannelName(),
          icon: smallChannelIcon(),
          unread: unreadChannelCountOf(unreadBatch(), selectedUserId(), "small"),
          locked: smallTabLocked(),
          closed: smallClosed(),
        }
      : null,
  });
  const essenceNewest = (): RoomMessage | null => essenceMessages()[0] ?? null;
  const essenceBarText = (): string => {
    const newest = essenceNewest();
    if (!newest) return "";
    return newest.text || "[消息]";
  };
  const statusText = (): string => {
    if (scopeReloading()) return "";
    if (chatStatus() === "loading") return "正在加载房间消息…";
    if (chatStatus() === "error") return chatStatusText() || "房间消息加载失败";
    return "";
  };
  const rows = () => roomTimeline(messages(), new Date(), unreadBeforeId());
  const timelineQuoteMaps = computed(() => quoteMap());
  const liveIdsOnAir = computed(() => new Set(Array.from(liveMap().values()).map((item) => item.liveId)));

  /**
   * 虚拟列表的每一行只绑定一次；item 会被回收给别的消息，所以所有读取都留在绑定里，
   * 不能在行函数体里提前解构成普通对象。
   */
  function renderTimelineRow(row: () => RoomTimelineRow<RoomMessage>) {
    const msg = () => row().message;
    const fontScale = () => bodyFontSize() / 13;
    const skinEligible = () => {
      const m = msg();
      return displayPrefs().roomMessageShowBubbleSkins
        && m.bubbleId !== ""
        && !m.imageUrl && !m.audioUrl && !m.videoUrl
        && m.kind !== "live" && m.kind !== "share" && m.kind !== "gift"
        && m.kind !== "flip" && m.kind !== "reply";
    };
    const bubbleSkin = () => {
      if (!skinEligible()) return null;
      const id = msg().bubbleId;
      roomBubbleSkins.ensure(id);
      return roomBubbleSkins.get(id);
    };
    return (
      <MessageCard
        message={msg()}
        divider={row().divider}
        compact={row().compact}
        unreadDividerText={unreadDividerText()}
        showUnreadDivider={unreadBeforeId() !== "" && msg().id === unreadBeforeId()}
        ownerId={selectedUserId()}
        fontPx={bodyFontSize()}
        expanded={expandedMessages().has(msg().id)}
        quoteTone={quoteToneFor(msg(), timelineQuoteMaps())}
        arriving={arrangingIds().has(msg().id)}
        failedAvatars={failedAvatars()}
        failedMedia={failedMedia()}
        playingAudioId={playingAudioId()}
        audioState={audioState()}
        audioProgress={audioProgress()}
        audioError={audioError()}
        playingVideoId={playingVideoId()}
        liveOnAir={liveLoaded() ? liveIdsOnAir().has(msg().liveId) : null}
        showAvatarFrames={displayPrefs().roomMessageShowAvatarFrames}
        bubbleSkinLayout={resolveRoomBubbleLayout(bubbleSkin(), "left", { fontScale: fontScale() })}
        bubbleDecorations={buildRoomBubbleDecorations(bubbleSkin(), "left")}
        tone={activePalette()}
        onAvatarFail={markAvatarFailed}
        onMediaFail={markMediaFailed}
        onToggleExpand={() => toggleMessageExpanded(msg().id)}
        onCopy={() => copyPrimary(msg())}
        onReply={() => startReply(msg())}
        onContextMenu={(event) => openMessageMenu(event, msg())}
        onImagePress={() => openImagePreview(msg())}
        onToggleAudio={() => { void toggleAudio(msg()); }}
        onToggleVideo={() => toggleVideo(msg())}
        onVideoEnd={() => endVideo(msg())}
        onOpenLive={() => openLiveMessage(msg())}
        onOpenShare={() => openShareMessage(msg())}
        canDelete={canDelete(msg())}
        onDelete={() => askDeleteMessage(msg())}
        onRowLayout={unreadBeforeId() !== "" && msg().id === unreadBeforeId() ? (y) => unreadDividerY.set(y) : undefined}
      />
    );
  }

  effect(() => {
    const refresher = () => {
      void loadRooms();
      if (account().loggedIn) void refreshLiveMap();
    };
    registerPageRefresh("room", refresher);
    return () => unregisterPageRefresh("room", refresher);
  });

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      <View class="flex-1 min-h-0 flex-row" style={{ gap: 14, paddingLeft: 14, paddingRight: 14, paddingTop: 14, paddingBottom: dockReserve(windowSize().height) }}>
        <If when={account().loggedIn}>
          {/* 左栏：关注成员房间 */}
          <View class="flex-col min-h-0" style={{ width: sideWidth(), flexShrink: 0, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.8)", borderWidth: 1, borderColor: "rgba(232,227,244,0.9)", backdropFilter: "blur(18px) saturate(150%)", boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }, { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" }] }}>
            <View class="flex-row items-center" style={{ gap: 10, paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 10 }}>
              <View class="items-center justify-center" style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: "rgba(6,182,212,0.14)" }}>
                <Image src={UI_ICONS.dockRoom} style={{ width: 18, height: 18, tintColor: C.cyan }} />
              </View>
              <View class="flex-1 min-w-0">
                <Text style={{ fontSize: 15, fontWeight: 600, lineHeight: 20, color: C.text }}>关注房间</Text>
                <Text style={{ fontSize: 11, lineHeight: 15, color: C.secondary, marginTop: 1 }}>{`${visibleRooms().length} 个房间${liveCount() ? ` · ${liveCount()} 直播` : ""}`}</Text>
              </View>
              <Button accessibilityLabel="room-mark-all-read" disabled={markAllBusy()} onPress={() => { void markAllRoomsRead(); }} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.border }}>
                <If when={markAllBusy()}>
                  <Text style={{ fontSize: 12, fontWeight: 700, color: C.secondary }}>…</Text>
                </If>
                <If when={!markAllBusy()}>
                  <Image src={UI_ICONS.check} style={{ width: 13, height: 13, tintColor: C.secondary }} />
                </If>
              </Button>
              <Button accessibilityLabel="room-refresh" onPress={() => { void loadRooms(); }} disabled={!account().loggedIn || loadingRooms() || liveRefreshing()} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.border }}>
                <If when={loadingRooms() || liveRefreshing()}>
                  <Text style={{ fontSize: 12, fontWeight: 700, color: C.secondary }}>…</Text>
                </If>
                <If when={!loadingRooms() && !liveRefreshing()}>
                  <Image src={UI_ICONS.refresh} style={{ width: 13, height: 13, tintColor: C.secondary }} />
                </If>
              </Button>
            </View>

            <RoomsSectionSwitch
              store={props.store}
              active="rooms"
              onOpenRooms={() => {}}
              onOpenMessages={props.onOpenMessages}
            />

            <If when={props.store.follows.pocketError() !== ""}>
              <Text style={{ marginLeft: 14, marginRight: 14, marginBottom: 8, fontSize: 11, lineHeight: 16, color: C.warningInk }}>口袋关注获取失败，暂时仅显示本地关注；可在资料卡点击「重试同步」</Text>
            </If>

            <If when={loadError() !== ""}>
              <View class="items-center" style={{ marginLeft: 14, marginRight: 14, marginBottom: 10, paddingLeft: 12, paddingRight: 12, paddingTop: 16, paddingBottom: 16, gap: 10, borderRadius: 12, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 12, lineHeight: 18, color: C.secondary, textAlign: "center" }}>{loadError()}</Text>
                <Button accessibilityLabel="room-list-retry" onPress={() => { void loadRooms(); }} class="rounded-full" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border }}>
                  <Text style={{ fontSize: 11, fontWeight: 600, color: C.secondary }}>重试</Text>
                </Button>
              </View>
            </If>

            <If when={loadError() === "" && displayRooms().length > 0}>
              <Scroll class="flex-1 min-h-0" contentStyle={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 12 }}>
                {displayRooms().map((member) => {
                  const memberName = memberDisplayName(member);
                  const avatarUrl = roomAvatarFor(member);
                  const active = member.userId === selectedUserId();
                  const unread = unreadFor(member.userId);
                  const previewText = roomPreviewFor(member);
                  const live = liveFor(member.userId);
                  const pinned = isPinned(member.userId);
                  const team = shortTeamName(member.team);
                  const teamAccent = memberTeamAccent(member);
                  const source = followSourceOf(member);
                  const pocketFollowed = isPocketFollowSource(source);
                  const localOnly = showRoomLocalBadge(source, props.store.follows.pocketLoaded());
                  const closed = isRoomClosedFor(member.userId);
                  return (
                    <View style={{ position: "relative" }}>
                    <Button
                      accessibilityLabel={`room-member-${member.userId}`}
                      onPress={() => { void enterRoomFromList(member.userId, memberName); }}
                      onContextMenu={(event) => openRoomMenu(event, member.userId, memberName)}
                      class="flex-row items-center"
                      hoverStyle={{ backgroundColor: C.fill }}
                      style={{ gap: 10, paddingLeft: 8, paddingRight: member.temporary ? 28 : 8, paddingTop: 8, paddingBottom: 8, borderRadius: 12, backgroundColor: active ? "rgba(6,182,212,0.14)" : "transparent" }}
                    >
                      <View class="items-center justify-center" style={{ position: "relative", width: 42, height: 42, flexShrink: 0 }}>
                        <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: 42, height: 42, backgroundImage: "linear-gradient(135deg, #67d9ea, #06b6d4)" }}>
                          <Text style={{ fontSize: 16, fontWeight: 600, color: "#ffffff" }}>{initialOf(memberName)}</Text>
                          <If when={avatarUrl !== "" && !failedAvatars().has(avatarUrl)}>
                            <Image src={avatarUrl} onError={() => markAvatarFailed(avatarUrl)} style={{ position: "absolute", left: 0, top: 0, width: 42, height: 42, borderRadius: 999, objectFit: "cover" }} />
                          </If>
                        </View>
                        <If when={live !== null}>
                          <RoomLiveAvatarEffects />
                        </If>
                        <If when={unread > 0}>
                          <View testID={`room-unread-${member.userId}`} class="items-center justify-center rounded-full" style={{ position: "absolute", right: -3, top: -3, minWidth: 18, height: 18, paddingLeft: 4, paddingRight: 4, borderRadius: 999, backgroundColor: "#ef4444", borderWidth: 2, borderColor: C.bg }}>
                            <Text style={{ fontSize: 10, fontWeight: 700, lineHeight: 12, color: "#ffffff" }}>{unreadBadgeText(unread)}</Text>
                          </View>
                        </If>
                      </View>
                      <View class="flex-1 min-w-0">
                        <View class="flex-row items-center" style={{ gap: 6 }}>
                          <Text style={{ flexShrink: 1, fontSize: 13, fontWeight: active ? 600 : 400, color: active ? C.cyanInk : C.text, numberOfLines: 1 }}>{memberName}</Text>
                          <If when={pinned}>
                            <Image src={UI_ICONS.pin} style={{ width: 12, height: 12, tintColor: C.cyan }} />
                          </If>
                          <If when={!member.official && !member.temporary && roomAlertSummary(props.store.unread.alertsFor(member.userId)) !== ""}>
                            <Image accessibilityLabel={`room-alert-badge-${member.userId}`} src={UI_ICONS.bellFilled} style={{ width: 12, height: 12, tintColor: C.cyan }} />
                          </If>
                          <If when={localOnly}>
                            <View style={{ paddingLeft: 5, paddingRight: 5, borderRadius: 8, backgroundColor: "rgba(104,97,124,0.12)" }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: C.secondary }}>本地</Text>
                            </View>
                          </If>
                          <If when={closed}>
                            <View accessibilityLabel={`room-closed-${member.userId}`} style={{ paddingLeft: 5, paddingRight: 5, borderRadius: 8, backgroundColor: "rgba(104,97,124,0.12)" }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: C.secondary }}>已关闭</Text>
                            </View>
                          </If>
                          <If when={member.temporary === true}>
                            <View accessibilityLabel={`room-temp-badge-${member.userId}`} style={{ paddingLeft: 5, paddingRight: 5, borderRadius: 8, backgroundColor: "rgba(6,182,212,0.14)" }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: C.cyanInk }}>临时</Text>
                            </View>
                          </If>
                        </View>
                        <If when={previewText !== ""}>
                          <Text style={{ marginTop: 2, fontSize: 11, lineHeight: 15, color: C.placeholder, numberOfLines: 1 }}>{previewText}</Text>
                        </If>
                      </View>
                      <If when={!member.temporary && (pocketFollowed || team !== "")}>
                        <View class="items-center justify-end" style={{ width: 38, flexShrink: 0, gap: 2 }}>
                          <If when={pocketFollowed}>
                            <Image src={UI_ICONS.starFilled} style={{ width: 11, height: 11, tintColor: C.gold }} />
                          </If>
                          <If when={team !== ""}>
                            <View style={{ maxWidth: 38, paddingLeft: 6, paddingRight: 6, borderRadius: 8, backgroundColor: "rgba(116,103,199,0.12)" }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: teamAccent, numberOfLines: 1 }}>{team}</Text>
                            </View>
                          </If>
                        </View>
                      </If>
                    </Button>
                    <If when={member.temporary === true}>
                      <Button accessibilityLabel={`room-temp-close-${member.userId}`} onPress={closeTemporaryRoom} class="items-center justify-center rounded-full" style={{ position: "absolute", right: 4, top: 18, width: 22, height: 22, backgroundColor: C.fill }}>
                        <Image src={UI_ICONS.close} style={{ width: 11, height: 11, tintColor: C.secondary }} />
                      </Button>
                    </If>
                    </View>
                  );
                })}
                <If when={hiddenRoomCount() > 0}>
                  <Text style={{ marginTop: 8, marginLeft: 8, marginRight: 8, marginBottom: 2, fontSize: 11, lineHeight: 16, color: C.placeholder, textAlign: "center" }}>{`已隐藏 ${hiddenRoomCount()} 个未开通 / 已关闭房间`}</Text>
                </If>
              </Scroll>
            </If>

            <If when={loadError() === "" && displayRooms().length === 0 && (loadingRooms() || liveRefreshing() || !mapLoaded())}>
              <View class="flex-1 items-center justify-center" style={{ padding: 24, gap: 8 }}>
                <Image src={UI_ICONS.refresh} style={{ width: 22, height: 22, tintColor: C.placeholder }} />
                <Text style={{ fontSize: 12, color: C.placeholder }}>正在获取关注房间…</Text>
              </View>
            </If>

            <If when={loadError() === "" && displayRooms().length === 0 && mapLoaded() && !loadingRooms()}>
              <View class="flex-1 items-center justify-center" style={{ padding: 24, gap: 8 }}>
                <Image src={UI_ICONS.starFilled} style={{ width: 30, height: 30, tintColor: C.placeholder }} />
                <If when={hiddenRoomCount() > 0}>
                  <Text style={{ fontSize: 13, color: C.secondary, textAlign: "center" }}>关注的成员暂未开通房间</Text>
                  <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder, textAlign: "center" }}>{`已过滤 ${hiddenRoomCount()} 个未开通 / 已关闭的房间`}</Text>
                </If>
                <If when={hiddenRoomCount() === 0}>
                  <Text style={{ fontSize: 13, color: C.secondary, textAlign: "center" }}>还没有关注任何成员</Text>
                  <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder, textAlign: "center" }}>在成员页点「关注」，或到设置页同步口袋关注</Text>
                </If>
              </View>
            </If>
          </View>

          {/* 右栏：房间消息 */}
          <View class="flex-1 min-w-0 min-h-0 flex-col overflow-hidden" style={{ borderRadius: 18, backgroundColor: "rgba(255,255,255,0.8)", borderWidth: 1, borderColor: "rgba(232,227,244,0.9)", backdropFilter: "blur(18px) saturate(150%)", boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }, { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" }] }}>
            <If when={selectedUserId() !== 0 && overview() !== null}>
                <If when={alertsMenuOpen()}>
                  <View onPress={() => alertsMenuOpen.set(false)} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 35 }} />
                </If>
                <View class="flex-row items-center" style={{ gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: C.border, position: "relative", zIndex: alertsMenuOpen() ? 40 : undefined }}>
                <View class="items-center justify-center rounded-full overflow-hidden" style={{ position: "relative", width: 42, height: 42, flexShrink: 0, backgroundImage: "linear-gradient(135deg, #67d9ea, #06b6d4)" }}>
                  <Text style={{ fontSize: 17, fontWeight: 600, color: "#ffffff" }}>{initialOf(headerMember() ? memberDisplayName(headerMember()!) : "")}</Text>
                  <If when={!!headerMember() && roomAvatarFor(headerMember()!) !== "" && !failedAvatars().has(roomAvatarFor(headerMember()!))}>
                    <Image src={roomAvatarFor(headerMember()!)} onError={() => markAvatarFailed(roomAvatarFor(headerMember()!))} style={{ position: "absolute", left: 0, top: 0, width: 42, height: 42, borderRadius: 999, objectFit: "cover" }} />
                  </If>
                </View>
                <View class="flex-1 min-w-0">
                  <View class="flex-row items-center" style={{ gap: 8 }}>
                    <Text style={{ fontSize: 15, fontWeight: 600, color: C.text, numberOfLines: 1 }}>{headerMember() ? memberDisplayName(headerMember()!) : "真实房间"}</Text>
                    <If when={!!headerMember() && !headUltraNarrow() && shortTeamName(headerMember()!.team) !== ""}>
                      <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 8, backgroundColor: "rgba(116,103,199,0.12)", flexShrink: 0 }}>
                        <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: headerMember() ? memberTeamAccent(headerMember()!) : C.brand }}>{headerMember() ? shortTeamName(headerMember()!.team) : ""}</Text>
                      </View>
                    </If>
                    <If when={roomClosed()}>
                      <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 8, backgroundColor: "rgba(104,97,124,0.12)", flexShrink: 0 }}>
                        <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: C.secondary }}>已关闭</Text>
                      </View>
                    </If>
                    <If when={selectedRoomLive() !== null}>
                      <View style={{ paddingLeft: 7, paddingRight: 7, borderRadius: 999, backgroundColor: C.lives, flexShrink: 0 }}>
                        <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 17, color: "#ffffff" }}>直播中</Text>
                      </View>
                    </If>
                    <If when={temporaryRoom()?.temporary === true && temporaryRoom()?.userId === selectedUserId()}>
                      <View accessibilityLabel="room-temp-tag" style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 8, backgroundColor: "rgba(6,182,212,0.14)", flexShrink: 0 }}>
                        <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: C.cyanInk }}>临时</Text>
                      </View>
                    </If>
                  </View>
                  <If when={!headUltraNarrow()}>
                    <Text style={{ marginTop: 2, fontSize: 12, color: C.secondary, numberOfLines: 1 }}>{headerSubtitle()}</Text>
                  </If>
                </View>

                <Scroll horizontal style={{ flexShrink: 1, minWidth: 0, maxWidth: headCompactIcons() ? 220 : 340 }}>
                <View class="flex-row items-center" style={{ padding: 3, gap: 2, borderRadius: 999, backgroundColor: C.fill, flexShrink: 0 }}>
                  {tabs().map((tab) => {
                    const tabActive = viewMode() === tab.mode;
                    const iconFailed = failedMedia().has(`tab:${tab.icon}`);
                    return (
                      <Button
                        accessibilityLabel={`room-tab-${tab.mode}`}
                        role="tab"
                        onPress={() => { void setViewMode(tab.mode); }}
                        class="flex-row items-center"
                        style={{ gap: 4, flexShrink: 0, paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: "transparent", backgroundImage: tabActive ? "linear-gradient(135deg, #38c3dc, #06b6d4)" : undefined, boxShadow: tabActive ? [{ x: 0, y: 3, blur: 10, spread: -4, color: "rgba(6,182,212,0.6)" }] : undefined }}
                      >
                        <If when={tab.icon !== "" && !iconFailed}>
                          <Image src={tab.icon} onError={() => markMediaFailed(`tab:${tab.icon}`)} style={{ width: 14, height: 14, borderRadius: 4, objectFit: "cover", flexShrink: 0 }} />
                        </If>
                        <If when={tab.icon === "" || iconFailed}>
                          <Image src={UI_ICONS.dockRoom} style={{ width: 13, height: 13, tintColor: tabActive ? "#ffffff" : C.cyan, opacity: 0.85, flexShrink: 0 }} />
                        </If>
                        <If when={tab.locked}>
                          <Image src={UI_ICONS.lock} style={{ width: 12, height: 12, tintColor: tabActive ? "#ffffff" : C.warning, flexShrink: 0 }} />
                        </If>
                        <Text style={{ fontSize: 12, fontWeight: tabActive ? 600 : 400, color: tabActive ? "#ffffff" : (tab.closed ? C.placeholder : C.secondary), opacity: !tabActive && tab.closed ? 0.72 : 1, numberOfLines: 1 }}>{tab.name}</Text>
                        <If when={tab.closed === true}>
                          <View style={{ paddingLeft: 4, paddingRight: 4, borderRadius: 6, backgroundColor: tabActive ? "rgba(255,255,255,0.22)" : "rgba(104,97,124,0.12)", flexShrink: 0 }}>
                            <Text style={{ fontSize: 9, fontWeight: 600, lineHeight: 13, color: tabActive ? "#ffffff" : C.secondary }}>已关</Text>
                          </View>
                        </If>
                        <If when={tab.unread > 0}>
                          <View class="items-center justify-center" style={{ minWidth: 16, height: 16, paddingLeft: 4, paddingRight: 4, borderRadius: 999, backgroundColor: "#ef4444", flexShrink: 0 }}>
                            <Text style={{ fontSize: 9, fontWeight: 700, lineHeight: 11, color: "#ffffff" }}>{unreadBadgeText(tab.unread)}</Text>
                          </View>
                        </If>
                      </Button>
                    );
                  })}
                </View>
                </Scroll>

                <If when={headerMember() !== null && !headerMember()!.official && temporaryRoom()?.temporary !== true}>
                  <View style={{ position: "relative", flexShrink: 0 }}>
                    <Button
                      accessibilityLabel="room-alerts-toggle"
                      onPress={() => alertsMenuOpen.set(!alertsMenuOpen())}
                      class="flex-row items-center justify-center"
                      style={{ gap: headCompactIcons() ? 0 : 5, minWidth: headCompactIcons() ? 30 : 68, paddingLeft: headCompactIcons() ? 7 : 10, paddingRight: headCompactIcons() ? 7 : 10, paddingTop: 4, paddingBottom: 4, borderRadius: 8, backgroundColor: selectedAlertCount() > 0 ? "rgba(6,182,212,0.14)" : C.fill, borderWidth: 1, borderColor: selectedAlertCount() > 0 ? "rgba(6,182,212,0.3)" : C.border }}
                    >
                      <Image src={selectedAlertCount() > 0 ? UI_ICONS.bellFilled : UI_ICONS.bell} style={{ width: 13, height: 13, tintColor: selectedAlertCount() > 0 ? C.cyan : C.secondary }} />
                      <If when={!headCompactIcons()}>
                        <Text style={{ fontSize: 12, lineHeight: 18, color: selectedAlertCount() > 0 ? C.cyanInk : C.regular }}>
                          {selectedAlertCount() > 0 ? `通知 ${selectedAlertCount()}` : "通知"}
                        </Text>
                      </If>
                    </Button>
                    <If when={alertsMenuOpen()}>
                      <View
                        testID="room-alerts-popover"
                        style={{ position: "absolute", right: 0, top: 34, width: 248, zIndex: 45, padding: 10, gap: 6, borderRadius: 12, backgroundColor: "#ffffff", borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 10, blur: 28, spread: 0, color: "rgba(55,42,108,0.16)" }] }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: 600, color: C.secondary, paddingLeft: 4, paddingBottom: 2 }}>新消息与开播系统通知</Text>
                        <Button
                          accessibilityLabel="room-alert-toggle-room"
                          disabled={changingAlert() !== null}
                          onPress={() => { void toggleRoomAlert("room"); }}
                          class="flex-row items-center justify-between"
                          hoverStyle={{ backgroundColor: C.fillLight }}
                          style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 7, paddingBottom: 7, borderRadius: 8, backgroundColor: selectedAlerts().room ? "rgba(6,182,212,0.08)" : "transparent" }}
                        >
                          <View class="flex-1 min-w-0">
                            <Text style={{ fontSize: 12.5, fontWeight: 500, color: C.text }}>大房间消息通知</Text>
                            <Text style={{ fontSize: 10.5, color: C.placeholder }}>成员本人在大房间发言时提醒</Text>
                          </View>
                          <View style={{ width: 32, height: 18, borderRadius: 999, padding: 2, backgroundColor: selectedAlerts().room ? C.cyan : C.borderStrong, alignItems: selectedAlerts().room ? "flex-end" : "flex-start", justifyContent: "center" }}>
                            <View style={{ width: 14, height: 14, borderRadius: 999, backgroundColor: "#ffffff" }} />
                          </View>
                        </Button>
                        <If when={smallChannelId() !== ""}>
                          <Button
                            accessibilityLabel="room-alert-toggle-small"
                            disabled={changingAlert() !== null || (!smallAlertsAvailable() && !selectedAlerts().small)}
                            onPress={() => { void toggleRoomAlert("small"); }}
                            class="flex-row items-center justify-between"
                            hoverStyle={{ backgroundColor: C.fillLight }}
                            style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 7, paddingBottom: 7, borderRadius: 8, opacity: !smallAlertsAvailable() && !selectedAlerts().small ? 0.56 : 1, backgroundColor: selectedAlerts().small ? "rgba(6,182,212,0.08)" : "transparent" }}
                          >
                            <View class="flex-1 min-w-0">
                              <Text style={{ fontSize: 12.5, fontWeight: 500, color: C.text }}>小房间消息通知</Text>
                              <Text style={{ fontSize: 10.5, color: C.placeholder }}>
                                {smallAlertsAvailable() || selectedAlerts().small ? "成员本人在小房间发言时提醒" : "解锁并可进入小房间后可开启"}
                              </Text>
                            </View>
                            <View style={{ width: 32, height: 18, borderRadius: 999, padding: 2, backgroundColor: selectedAlerts().small ? C.cyan : C.borderStrong, alignItems: selectedAlerts().small ? "flex-end" : "flex-start", justifyContent: "center" }}>
                              <View style={{ width: 14, height: 14, borderRadius: 999, backgroundColor: "#ffffff" }} />
                            </View>
                          </Button>
                        </If>
                        <Button
                          accessibilityLabel="room-alert-toggle-live"
                          disabled={changingAlert() !== null}
                          onPress={() => { void toggleRoomAlert("live"); }}
                          class="flex-row items-center justify-between"
                          hoverStyle={{ backgroundColor: C.fillLight }}
                          style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 7, paddingBottom: 7, borderRadius: 8, backgroundColor: selectedAlerts().live ? "rgba(244,63,94,0.08)" : "transparent" }}
                        >
                          <View class="flex-1 min-w-0">
                            <Text style={{ fontSize: 12.5, fontWeight: 500, color: C.text }}>个人开播通知</Text>
                            <Text style={{ fontSize: 10.5, color: C.placeholder }}>检测到成员开启个人直播时提醒</Text>
                          </View>
                          <View style={{ width: 32, height: 18, borderRadius: 999, padding: 2, backgroundColor: selectedAlerts().live ? C.lives : C.borderStrong, alignItems: selectedAlerts().live ? "flex-end" : "flex-start", justifyContent: "center" }}>
                            <View style={{ width: 14, height: 14, borderRadius: 999, backgroundColor: "#ffffff" }} />
                          </View>
                        </Button>
                        <If when={props.store.dev.isDebug()}>
                          <View style={{ height: 1, backgroundColor: C.border, marginTop: 2, marginBottom: 2 }} />
                          <Button
                            accessibilityLabel="room-alert-send-test"
                            onPress={() => { void sendTestRoomAlert(); }}
                            class="flex-row items-center justify-center"
                            hoverStyle={{ backgroundColor: C.fill }}
                            style={{ paddingTop: 6, paddingBottom: 6, borderRadius: 8, backgroundColor: C.fillLight }}
                          >
                            <Text style={{ fontSize: 11.5, fontWeight: 500, color: C.brand }}>发送测试通知</Text>
                          </Button>
                        </If>
                      </View>
                    </If>
                  </View>
                </If>

                <Button
                  accessibilityLabel="room-pin-toggle"
                  onPress={() => { void togglePin(selectedUserId(), "header"); }}
                  class="flex-row items-center justify-center"
                  style={{ gap: headCompactIcons() ? 0 : 5, minWidth: headCompactIcons() ? 30 : 74, flexShrink: 0, paddingLeft: headCompactIcons() ? 7 : 10, paddingRight: headCompactIcons() ? 7 : 10, paddingTop: 4, paddingBottom: 4, borderRadius: 8, backgroundColor: isPinned(selectedUserId()) ? "rgba(6,182,212,0.14)" : C.fill, borderWidth: 1, borderColor: isPinned(selectedUserId()) ? "rgba(6,182,212,0.3)" : C.border }}
                >
                  <Image src={UI_ICONS.pin} style={{ width: 13, height: 13, tintColor: isPinned(selectedUserId()) ? C.cyan : C.secondary }} />
                  <If when={!headCompactIcons()}>
                    <Text style={{ fontSize: 12, lineHeight: 18, color: isPinned(selectedUserId()) ? C.cyanInk : C.regular }}>{isPinned(selectedUserId()) ? "已置顶" : "置顶"}</Text>
                  </If>
                </Button>

                <If when={temporaryRoom()?.temporary === true && temporaryRoom()?.userId === selectedUserId()}>
                  <Button accessibilityLabel="room-temp-close" onPress={closeTemporaryRoom} class="flex-row items-center justify-center" style={{ gap: 4, flexShrink: 0, paddingLeft: 9, paddingRight: 9, paddingTop: 4, paddingBottom: 4, borderRadius: 8, backgroundColor: C.fill, borderWidth: 1, borderColor: C.border }}>
                    <Image src={UI_ICONS.close} style={{ width: 11, height: 11, tintColor: C.secondary }} />
                    <Text style={{ fontSize: 12, lineHeight: 18, color: C.secondary }}>关闭</Text>
                  </Button>
                </If>
              </View>

              <View class="flex-1 min-h-0 flex-row">
                {/* 聊天列（支持实色 / 图片房间背景与深浅色调自适应） */}
                <View class="flex-1 min-w-0 flex-col" style={{ position: "relative", overflow: "hidden" }}>
                  <If when={activeBackground()?.kind === "color"}>
                    <View
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: (() => {
                          const bg = activeBackground();
                          return bg && bg.kind === "color" ? bg.color : undefined;
                        })(),
                        pointerEvents: "none",
                      }}
                    />
                    <View
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: activeToneKey() === "dark" ? "rgba(6,7,12,0.18)" : "rgba(255,255,255,0.16)",
                        pointerEvents: "none",
                      }}
                    />
                  </If>
                  <If when={activeBackground()?.kind === "image" && bgImageState() !== "error"}>
                    <View
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                        opacity: bgImageState() === "loaded" ? 1 : 0,
                        pointerEvents: "none",
                      }}
                    >
                      <Image
                        src={(() => {
                          const bg = activeBackground();
                          return bg && bg.kind === "image" ? bg.url : "";
                        })()}
                        onLoad={(event) => {
                          const w = event.size?.width ?? 0;
                          const h = event.size?.height ?? 0;
                          bgImagePosition.set(roomBackgroundPositionForSize(w, h));
                          bgImageState.set("loaded");
                        }}
                        onError={() => bgImageState.set("error")}
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                          objectPosition: bgImagePosition(),
                          pointerEvents: "none",
                        }}
                      />
                      <View
                        style={{
                          position: "absolute",
                          left: 0,
                          top: 0,
                          right: 0,
                          bottom: 0,
                          backgroundImage: "linear-gradient(180deg, rgba(6,7,12,0.28) 0%, rgba(6,7,12,0.10) 22%, rgba(6,7,12,0.08) 58%, rgba(6,7,12,0.34) 100%)",
                          pointerEvents: "none",
                        }}
                      />
                    </View>
                  </If>
                  <If when={fontMenuOpen()}>
                    <View onPress={() => fontMenuOpen.set(false)} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 18 }} />
                  </If>
                  <If when={!smallLocked()}>
                    <View class="flex-row items-center" style={{ flexShrink: 0, gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 8, position: "relative", zIndex: fontMenuOpen() ? 25 : undefined }}>
                      <If when={essenceNewest() !== null}>
                        <Button
                          accessibilityLabel="room-essence-open"
                          onPress={() => essenceOpen.set(true)}
                          class="flex-row items-center"
                          style={{ flexShrink: 1, minWidth: 0, maxWidth: "62%", marginRight: "auto", gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: "rgba(229,160,13,0.14)" }}
                        >
                          <View class="flex-row items-center" style={{ gap: 3, flexShrink: 0 }}>
                            <Image src={UI_ICONS.starFilled} style={{ width: 11, height: 11, tintColor: C.goldInk }} />
                            <Text style={{ fontSize: 12, fontWeight: 600, color: C.goldInk }}>精华</Text>
                          </View>
                          <Text style={{ fontSize: 12, color: C.secondary, numberOfLines: 1 }}>{`${essenceNewest()!.nick}：`}</Text>
                          <Text style={{ fontSize: 12, color: C.regular, numberOfLines: 1 }}>{essenceBarText()}</Text>
                          <If when={essenceMessages().length > 1}>
                            <View style={{ paddingLeft: 5, paddingRight: 5, borderRadius: 4, backgroundColor: "rgba(255,255,255,0.7)" }}>
                              <Text style={{ fontSize: 11, color: C.secondary }}>{essenceMessages().length}</Text>
                            </View>
                          </If>
                        </Button>
                      </If>

                      <View style={{ marginLeft: essenceNewest() === null ? "auto" : 0, flexShrink: 0, position: "relative" }}>
                        <Button
                          accessibilityLabel="room-font-size"
                          onPress={() => fontMenuOpen.set(!fontMenuOpen())}
                          class="flex-row items-center"
                          style={{ gap: 5, paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: C.fill }}
                        >
                          <Text style={{ fontSize: 12, fontWeight: 600, lineHeight: 14, color: C.secondary }}>Aa</Text>
                          <Text style={{ fontSize: 12, color: C.secondary }}>{roomMessageFontLabel(settingValue("messageFontSize"))}</Text>
                        </Button>
                        <If when={fontMenuOpen()}>
                          <View style={{ position: "absolute", right: 0, top: 32, width: 168, zIndex: 30, padding: 6, gap: 2, borderRadius: 10, backgroundColor: "#ffffff", borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 8, blur: 22, spread: 0, color: "rgba(55,42,108,0.14)" }] }}>
                            {ROOM_FONT_TIERS.map((tier) => {
                              const activeTier = settingValue("messageFontSize") === tier.value || (settingValue("messageFontSize") === "" && tier.value === "normal");
                              return (
                                <Button
                                  accessibilityLabel={`room-font-${tier.value}`}
                                  onPress={() => {
                                    const previous = settingValue("messageFontSize") || "normal";
                                    if (previous !== tier.value) {
                                      const result = props.store.setConfig("messageFontSize", tier.value);
                                      trackEvent("setting:change", { key: "messageFontSize", value: tier.value, result: result.ok ? "ok" : "fail" });
                                    }
                                    fontMenuOpen.set(false);
                                  }}
                                  class="flex-row items-center"
                                  style={{ gap: 8, width: 154, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: activeTier ? "rgba(6,182,212,0.12)" : "transparent" }}
                                >
                                  <View style={{ width: 26, flexShrink: 0 }}>
                                    <Text style={{ fontSize: tier.px, fontWeight: 600, lineHeight: tier.px + 3, color: activeTier ? C.cyanInk : C.regular }}>Aa</Text>
                                  </View>
                                  <Text style={{ flex: 1, fontSize: 11, color: activeTier ? C.cyanInk : C.regular }}>{tier.label}</Text>
                                  <Text style={{ fontSize: 11, color: C.secondary }}>{`${tier.px}px`}</Text>
                                </Button>
                              );
                            })}
                          </View>
                        </If>
                      </View>

                      <Button
                        accessibilityLabel="room-date-open"
                        onPress={openDateDialog}
                        class="flex-row items-center"
                        style={{ flexShrink: 0, gap: 4, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: C.fill }}
                      >
                        <Image src={UI_ICONS.document} style={{ width: 12, height: 12, tintColor: C.secondary }} />
                        <Text style={{ fontSize: 12, color: C.secondary }}>按日期</Text>
                      </Button>

                      <View class="flex-row items-center" style={{ flexShrink: 0, gap: 2, padding: 3, borderRadius: 999, backgroundColor: C.fill }}>
                        {(["homeowner", "all"] as Scope[]).map((value) => {
                          const activeScope = scope() === value;
                          return (
                            <Button
                              accessibilityLabel={`room-scope-${value}`}
                              role="tab"
                              onPress={() => { void setScope(value); }}
                              class="items-center justify-center"
                              style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: activeScope ? "#ffffff" : "transparent", boxShadow: activeScope ? [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.10)" }] : undefined }}
                            >
                              <Text style={{ fontSize: 12, fontWeight: activeScope ? 600 : 400, color: activeScope ? C.text : C.secondary }}>{value === "homeowner" ? "只看房主" : "全部消息"}</Text>
                            </Button>
                          );
                        })}
                      </View>
                    </View>
                  </If>

                  {/* 小房间锁定层 */}
                  <If when={smallLocked() && !smallPreviewMode()}>
                    <View class="flex-1 items-center justify-center" style={{ padding: 24 }}>
                      <View class="items-center" style={{ width: 340, paddingLeft: 22, paddingRight: 22, paddingTop: 26, paddingBottom: 22, gap: 12, borderRadius: 18, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 8, blur: 28, spread: 0, color: "rgba(0,0,0,0.06)" }] }}>
                        <View class="items-center justify-center rounded-full" style={{ width: 38, height: 38, backgroundColor: C.warningLight }}>
                          <Image src={UI_ICONS.lock} style={{ width: 18, height: 18, tintColor: C.warning }} />
                        </View>
                        <If when={smallGateNotice() !== null}>
                          <Text testID="small-gate-title" style={{ width: "100%", fontSize: 14, fontWeight: 600, color: C.text, textAlign: "center" }}>{`「${smallChannelName() || "小房间"}」需要权限`}</Text>
                          <If when={smallRoomPreview() !== null}>
                            <View testID="small-room-preview" style={{ width: "100%", paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, gap: 2, borderRadius: 8, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.border }}>
                              <View class="flex-row items-center justify-between" style={{ gap: 6 }}>
                                <Text style={{ fontSize: 10.5, fontWeight: 600, color: C.secondary }}>最新消息</Text>
                                <If when={smallRoomPreview()!.msgTime > 0}>
                                  <Text style={{ fontSize: 10.5, color: C.placeholder }}>{roomShortDateTime(smallRoomPreview()!.msgTime)}</Text>
                                </If>
                              </View>
                              <Text style={{ fontSize: 12, lineHeight: 18, color: C.regular, numberOfLines: 2 }}>
                                {smallRoomPreview()!.starName ? `${smallRoomPreview()!.starName}：${smallRoomPreview()!.text}` : smallRoomPreview()!.text}
                              </Text>
                            </View>
                          </If>
                          <If when={smallGateNotice()!.message !== ""}>
                            <View testID="small-gate-message" style={{ width: "100%", paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 9, borderLeftWidth: 3, borderLeftColor: C.warning, borderRadius: 6, backgroundColor: C.fill }}>
                              <Text style={{ fontSize: 13, lineHeight: 21, color: C.text }}>{smallGateNotice()!.message}</Text>
                            </View>
                          </If>
                          <Text testID="small-gate-hint" style={{ fontSize: 11, lineHeight: 17, color: C.placeholder, textAlign: "center" }}>{smallGateHintText()}</Text>
                        </If>
                        <If when={smallGateNotice() === null}>
                          <Text testID="small-question-title" style={{ width: "100%", fontSize: 14, fontWeight: 600, color: C.text, textAlign: "center" }}>{`「${smallChannelName() || "小房间"}」需要暗号`}</Text>
                          <If when={smallRoomPreview() !== null}>
                            <View testID="small-room-preview" style={{ width: "100%", paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, gap: 2, borderRadius: 8, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.border }}>
                              <View class="flex-row items-center justify-between" style={{ gap: 6 }}>
                                <Text style={{ fontSize: 10.5, fontWeight: 600, color: C.secondary }}>最新消息</Text>
                                <If when={smallRoomPreview()!.msgTime > 0}>
                                  <Text style={{ fontSize: 10.5, color: C.placeholder }}>{roomShortDateTime(smallRoomPreview()!.msgTime)}</Text>
                                </If>
                              </View>
                              <Text style={{ fontSize: 12, lineHeight: 18, color: C.regular, numberOfLines: 2 }}>
                                {smallRoomPreview()!.starName ? `${smallRoomPreview()!.starName}：${smallRoomPreview()!.text}` : smallRoomPreview()!.text}
                              </Text>
                            </View>
                          </If>
                          <If when={!!smallQuestion()?.question}>
                            <View testID="small-question-text" style={{ width: "100%", paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 9, borderLeftWidth: 3, borderLeftColor: "#f3dca6", borderRadius: 6, backgroundColor: C.fill }}>
                              <Text style={{ fontSize: 13, lineHeight: 21, color: C.text }}>{smallQuestion()?.question || ""}</Text>
                            </View>
                          </If>
                          <If when={smallQuestion() === null && smallQuestionLoading()}>
                            <Text style={{ fontSize: 11, color: C.placeholder }}>正在获取暗号问题…</Text>
                          </If>
                          <If when={smallQuestion() === null && !smallQuestionLoading()}>
                            <Text testID="small-question-missing" style={{ fontSize: 11, color: C.placeholder }}>未取到暗号问题，可直接输入暗号</Text>
                          </If>
                          <View class="flex-row items-center" style={{ width: "100%", gap: 8 }}>
                            <View class="flex-1 min-w-0 rounded-xl overflow-hidden" style={{ height: 36, backgroundColor: C.bg, borderWidth: 1, borderColor: C.borderStrong }}>
                              <Input
                                testID="small-answer-input"
                                accessibilityLabel="small-answer-input"
                                value={smallAnswer()}
                                readonly={smallSubmitting()}
                                onChange={(event) => changeSmallAnswer(event.value)}
                                onSubmit={() => { void submitSmallAnswer(); }}
                                placeholder="输入暗号"
                                style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: C.text }}
                              />
                            </View>
                            <Button accessibilityLabel="small-answer-submit" onPress={() => { void submitSmallAnswer(); }} disabled={smallSubmitting() || smallAnswer().trim() === ""} class="items-center justify-center" style={{ height: 36, paddingLeft: 16, paddingRight: 16, borderRadius: 8, backgroundImage: smallSubmitting() || smallAnswer().trim() === "" ? undefined : "linear-gradient(135deg, #8a7ed6, #7467c7)", backgroundColor: smallSubmitting() || smallAnswer().trim() === "" ? C.fill : C.brand }}>
                              <Text style={{ fontSize: 12, fontWeight: 600, color: smallSubmitting() || smallAnswer().trim() === "" ? C.placeholder : "#ffffff" }}>{smallSubmitting() ? "校验中…" : "进入"}</Text>
                            </Button>
                          </View>
                          <If when={smallAnswerError() !== ""}>
                            <Text testID="small-answer-error" style={{ fontSize: 12, color: C.danger, textAlign: "center" }}>{smallAnswerError()}</Text>
                          </If>
                        </If>
                      </View>
                    </View>
                  </If>

                  {/* 消息列表 / 空态 */}
                  <If when={showRoomMessages() && messages().length > 0}>
                    <Scroll
                      ref={(node) => { listRef = node ?? undefined; }}
                      class="flex-1 min-h-0"
                      testID="room-message-list"
                      onScroll={handleMessageScroll}
                      scrollEventThrottle={60}
                    >
                      <View
                        style={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}
                        onLayout={handleMessageContentLayout}
                      >
                      <View class="flex-row items-center justify-center" style={{ height: 28 }}>
                        <If when={loadingMore()}>
                          <Text style={{ fontSize: 11, color: C.placeholder }}>正在加载更早的消息…</Text>
                        </If>
                        <If when={!loadingMore() && historyExhausted()}>
                          <Text style={{ fontSize: 11, color: C.placeholder }}>没有更早的消息了</Text>
                        </If>
                      </View>
                      <List
                        each={rows()}
                        keyExtractor={(row) => row.message.id}
                        estimatedItemSize={Math.max(64, Math.round(bodyFontSize() * 5.2))}
                        viewport="parent"
                        style={{ width: "100%" }}
                      >
                        {(row) => renderTimelineRow(row)}
                      </List>
                      </View>
                    </Scroll>
                  </If>

                  <If when={showRoomMessages() && messages().length === 0}>
                    <View class="flex-1 items-center justify-center" style={{ padding: 28, gap: 8 }}>
                      <Image src={UI_ICONS.dockRoom} style={{ width: 30, height: 30, tintColor: C.placeholder }} />
                      <If when={chatStatus() === "loading"}>
                        <Text style={{ fontSize: 13, color: C.placeholder }}>正在加载房间消息…</Text>
                      </If>
                      <If when={chatStatus() !== "loading" && chatStatus() === "error"}>
                        <Text style={{ fontSize: 13, color: C.secondary, textAlign: "center" }}>{chatStatusText() || "房间消息加载失败"}</Text>
                        <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder }}>点击左侧房间可重试</Text>
                      </If>
                      <If when={chatStatus() !== "loading" && chatStatus() !== "error" && roomClosed()}>
                        <Text style={{ fontSize: 13, color: C.secondary }}>该房间已关闭</Text>
                        <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder }}>房间关闭后不再有新消息</Text>
                      </If>
                      <If when={chatStatus() !== "loading" && chatStatus() !== "error" && !roomClosed()}>
                        <Text style={{ fontSize: 13, color: C.secondary }}>暂无消息</Text>
                        <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder }}>成员在房间里发送的文字、图片、语音与回复会显示在这里</Text>
                      </If>
                    </View>
                  </If>

                  <If when={smallLocked() && smallPreviewMode()}>
                    <View testID="small-preview-gate" class="rounded-xl" style={{ flexShrink: 0, marginLeft: 16, marginRight: 16, marginTop: 8, marginBottom: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 9, gap: 7, backgroundColor: "#fffaf0", borderWidth: 1, borderColor: "#f3dca6" }}>
                      <Text style={{ fontSize: 12, fontWeight: 600, color: "#7c5a18" }}>
                        {smallGateNotice() !== null ? "只读预览 · 入房权限未满足" : "只读预览 · 入房暗号未通过"}
                      </Text>
                      <If when={smallGateNotice() !== null && smallGateNotice()!.message !== ""}>
                        <Text style={{ fontSize: 11.5, lineHeight: 17, color: "#7c5a18" }}>{smallGateNotice()!.message}</Text>
                      </If>
                      <If when={smallGateNotice() === null}>
                        <If when={!!smallQuestion()?.question}>
                          <Text style={{ fontSize: 12, lineHeight: 18, color: "#5b556d" }}>{smallQuestion()?.question || ""}</Text>
                        </If>
                        <View class="flex-row items-center" style={{ gap: 6 }}>
                          <View class="flex-1 min-w-0 rounded-lg overflow-hidden" style={{ height: 32, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e8e3f4" }}>
                            <Input
                              testID="small-preview-answer"
                              accessibilityLabel="small-preview-answer"
                              value={smallAnswer()}
                              readonly={smallSubmitting()}
                              onChange={(event) => changeSmallAnswer(event.value)}
                              onSubmit={() => { void submitSmallAnswer(); }}
                              placeholder="输入暗号解锁"
                              style={{ flex: 1, height: 30, paddingLeft: 10, paddingRight: 10, fontSize: 12, color: "#1f1b2e" }}
                            />
                          </View>
                          <Button accessibilityLabel="small-preview-answer-submit" disabled={smallSubmitting() || smallAnswer().trim() === ""} onPress={() => { void submitSmallAnswer(); }} class="items-center justify-center rounded-lg" style={{ height: 32, paddingLeft: 14, paddingRight: 14, backgroundColor: smallSubmitting() || smallAnswer().trim() === "" ? "#f5f3fb" : "#7467c7" }}>
                            <Text style={{ fontSize: 12, fontWeight: 600, color: smallSubmitting() || smallAnswer().trim() === "" ? "#9a94ab" : "#ffffff" }}>{smallSubmitting() ? "校验中…" : "进入"}</Text>
                          </Button>
                        </View>
                        <If when={smallAnswerError() !== ""}>
                          <Text style={{ fontSize: 11, color: "#f43f5e" }}>{smallAnswerError()}</Text>
                        </If>
                      </If>
                    </View>
                  </If>

                  <If when={statusText() !== "" && messages().length > 0 && showRoomMessages()}>
                    <View style={{ flexShrink: 0, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, borderTopWidth: 1, borderTopColor: C.border }}>
                      <Text style={{ fontSize: 11, color: C.secondary }}>{statusText()}</Text>
                    </View>
                  </If>

                  {/* 悬浮：未读分割线跳转胶囊 */}
                  <If when={unreadPillVisible()}>
                    <Button
                      accessibilityLabel="room-unread-jump"
                      onPress={jumpToUnreadDivider}
                      class="flex-row items-center justify-center"
                      style={{ position: "absolute", right: 16, bottom: 84, zIndex: 4, gap: 4, paddingLeft: 13, paddingRight: 13, paddingTop: 6, paddingBottom: 6, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #38c3dc, #06b6d4)", boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(6,182,212,0.34)" }] }}
                    >
                      <Image src={UI_ICONS.arrowUp} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                      <Text style={{ fontSize: 12, fontWeight: 500, color: "#ffffff" }}>{unreadPillLabel()}</Text>
                    </Button>
                  </If>

                  {/* 悬浮：上翻时来了新消息 */}
                  <If when={newCount() > 0 && !atBottom() && !smallLocked()}>
                    <Button
                      accessibilityLabel="room-new-message-float"
                      onPress={() => { atBottom.set(true); newCount.set(0); scrollToBottom(true); void markSeenSilent(); }}
                      class="flex-row items-center justify-center"
                      style={{ position: "absolute", right: 16, bottom: 84, zIndex: 4, gap: 4, paddingLeft: 13, paddingRight: 13, paddingTop: 6, paddingBottom: 6, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)", boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(116,103,199,0.34)" }] }}
                    >
                      <Image src={UI_ICONS.arrowDown} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                      <Text style={{ fontSize: 12, fontWeight: 500, color: "#ffffff" }}>{`${newCount()} 条新消息`}</Text>
                    </Button>
                  </If>

                  <If when={giftOpen() && canSendGift()}>
                    <View style={{ position: "absolute", right: 14, bottom: 62, zIndex: 60 }}>
                      <GiftPanel
                        store={props.store}
                        kind="room"
                        channelId={activeChannelId()}
                        account={giftAccount()}
                        memberName={headerMember() ? memberDisplayName(headerMember()!) : ""}
                        canSend={canSendGift()}
                        onClose={() => giftOpen.set(false)}
                      />
                    </View>
                  </If>

                  {/* 输入条 */}
                  <If when={composerVisible()}>
                    <View style={{ flexShrink: 0, paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10, borderTopWidth: 1, borderTopColor: C.border }}>
                      <If when={replyTarget() !== null}>
                        <View testID="room-reply-preview" class="flex-row items-center" style={{ gap: 6, marginBottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: 6, backgroundColor: replyTarget()!.giftName !== "" ? C.warningBg : "#f8f7fc", borderLeftWidth: 2, borderLeftColor: replyTarget()!.giftName !== "" ? C.warning : "rgba(116,103,199,0.5)" }}>
                          <Text style={{ flexShrink: 0, fontSize: 12, fontWeight: 600, color: replyTarget()!.giftName !== "" ? C.goldInk : C.brand }}>{`回复 ${replyTarget()!.senderName}`}</Text>
                          <Text style={{ flex: 1, fontSize: 12, color: C.secondary, numberOfLines: 1 }}>{replyTarget()!.text || "消息"}</Text>
                          <Button accessibilityLabel="room-reply-cancel" onPress={cancelReply} disabled={sendBusy()} class={`items-center justify-center ${MOTION_SURFACE}`} style={{ padding: 2, borderRadius: 4, backgroundColor: "transparent" }}>
                            <Image src={UI_ICONS.close} style={{ width: 12, height: 12, tintColor: C.secondary }} />
                          </Button>
                        </View>
                      </If>
                      <View class="flex-row items-center" style={{ gap: 8 }}>
                        <If when={canSendGift()}>
                          <Button
                            testID="room-gift-toggle"
                            accessibilityLabel={giftOpen() ? "收起礼物" : "送礼物"}
                            onPress={() => giftOpen.set(!giftOpen())}
                            class="items-center justify-center"
                            style={{ width: 36, height: 36, flexShrink: 0, borderRadius: 999, backgroundColor: giftOpen() ? "rgba(229,160,13,0.24)" : "rgba(229,160,13,0.12)", borderWidth: 1, borderColor: "rgba(190,133,15,0.28)" }}
                          >
                            <Image src={UI_ICONS.dockElections} style={{ width: 16, height: 16, tintColor: "#8a6208" }} />
                          </Button>
                        </If>
                        <View class="flex-1 min-w-0 rounded-full overflow-hidden" style={{ height: 38, backgroundColor: speakBlocked() ? C.warningBg : C.bg, borderWidth: 1, borderColor: speakBlocked() ? "#f3dca6" : C.borderStrong }}>
                          <If when={canSendNow()}>
                            <Input
                              testID="room-input"
                              accessibilityLabel="room-input"
                              value={sendText()}
                              readonly={sendBusy()}
                              onChange={(event) => changeInput(event.value)}
                              onCompositionChange={(event) => composing.set(event.composing)}
                              onSubmit={() => { if (!composing()) void sendMessage("enter"); }}
                              placeholder={composerPlaceholder()}
                              maxLength={500}
                              style={{ flex: 1, height: 36, paddingLeft: 14, paddingRight: 14, fontSize: 13, color: C.text }}
                            />
                          </If>
                          <If when={!canSendNow()}>
                            <Button
                              testID="room-composer-placeholder"
                              accessibilityLabel="room-composer-placeholder"
                              onPress={onComposerPress}
                              disabled={sendBusy()}
                              class={`flex-row items-center ${MOTION_SURFACE}`}
                              style={{ flex: 1, height: 36, paddingLeft: 14, paddingRight: 14, backgroundColor: "transparent" }}
                            >
                              <If when={speakBlocked()}>
                                <Image src={UI_ICONS.lock} style={{ width: 12, height: 12, tintColor: C.warningInk, marginRight: 6 }} />
                              </If>
                              <Text style={{ flex: 1, fontSize: 13, color: speakBlocked() ? C.warningInk : C.placeholder, numberOfLines: 1 }}>{composerPlaceholder()}</Text>
                            </Button>
                          </If>
                        </View>
                        <If when={showQChatRetry()}>
                          <Button
                            accessibilityLabel="room-qchat-retry"
                            disabled={qchatRetryBusy()}
                            onPress={() => { void retryQChatConnection(); }}
                            class="items-center justify-center rounded-full"
                            hoverStyle={{ backgroundColor: C.fill }}
                            style={{ width: 34, height: 34, flexShrink: 0, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.border }}
                          >
                            <If when={qchatRetryBusy()}>
                              <Text style={{ fontSize: 12, fontWeight: 700, color: C.secondary }}>…</Text>
                            </If>
                            <If when={!qchatRetryBusy()}>
                              <Image src={UI_ICONS.refresh} style={{ width: 13, height: 13, tintColor: C.secondary }} />
                            </If>
                          </Button>
                        </If>
                        <Button
                          accessibilityLabel="room-send-message"
                          onPress={() => { void sendMessage("button"); }}
                          disabled={!composerVisible() || speakBlocked() || sendBusy()}
                          class="items-center justify-center"
                          style={{ minWidth: 64, flexShrink: 0, paddingLeft: 16, paddingRight: 16, height: 36, borderRadius: 999, backgroundColor: canSendNow() && sendText().trim() !== "" ? C.brand : (canSendNow() ? "rgba(116,103,199,0.72)" : C.fill) }}
                        >
                          <Text style={{ fontSize: 12, fontWeight: 600, color: canSendNow() ? "#ffffff" : C.placeholder }}>{sendButtonLabel()}</Text>
                        </Button>
                      </View>
                    </View>
                  </If>
                </View>

                {/* 右侧信息栏：频道卡 / 成员资料 / 相册 */}
                <If when={asideVisible() && selectedUserId() !== 0}>
                  <Scroll class="flex-none" style={{ width: asideWidth(), minHeight: 0, borderLeftWidth: 1, borderLeftColor: C.border }} contentStyle={{ padding: 12, gap: 12 }}>
                    <If when={serverDetail() !== null || serverDetailLoading()}>
                      <If when={serverDetail() !== null}>
                        <View style={{ borderRadius: 18, padding: 4, overflow: "hidden", backgroundColor: "rgba(6,182,212,0.14)", borderWidth: 1, borderColor: "rgba(255,255,255,0.3)" }}>
                          <View style={{ position: "relative", height: Math.round((asideWidth() - 40) * 9 / 16), borderRadius: 14, overflow: "hidden", backgroundColor: "#e9eef5" }}>
                            <If when={serverDetail()!.serverBgWallImg !== "" && !failedMedia().has("server-cover")}>
                              <Image src={serverDetail()!.serverBgWallImg} onError={() => markMediaFailed("server-cover")} style={{ width: asideWidth() - 40, height: Math.round((asideWidth() - 40) * 9 / 16), objectFit: "cover" }} />
                            </If>
                            <View class="items-center justify-center" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.18)" }} />
                            <View style={{ position: "absolute", left: 0, right: 0, top: 0, paddingLeft: 11, paddingRight: 11, paddingTop: 10, gap: 5 }}>
                              <Text style={{ fontSize: 16, fontWeight: 700, lineHeight: 21, color: "#ffffff", numberOfLines: 1 }}>{serverDetail()!.serverName || "当前频道"}</Text>
                              <If when={serverDetail()!.fansNum !== "" || (serverDetail()!.serverOwner !== "63" && serverDetail()!.guardNum !== "")}>
                                <View class="flex-row items-center" style={{ gap: 8 }}>
                                  <If when={serverDetail()!.fansNum !== ""}>
                                    <View class="flex-row items-center" style={{ gap: 3 }}>
                                      <Image src={UI_ICONS.dockMembers} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                                      <Text style={{ fontSize: 11, color: "rgba(255,255,255,0.92)" }}>{serverDetail()!.fansNum}</Text>
                                    </View>
                                  </If>
                                  <If when={serverDetail()!.serverOwner !== "63" && serverDetail()!.guardNum !== ""}>
                                    <View class="flex-row items-center" style={{ gap: 3 }}>
                                      <Image src={UI_ICONS.dockElections} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                                      <Text style={{ fontSize: 11, color: "rgba(255,255,255,0.92)" }}>{serverDetail()!.guardNum}</Text>
                                    </View>
                                  </If>
                                </View>
                              </If>
                            </View>
                          </View>
                          <If when={serverDetail()!.visitorFollowDays !== "" || (serverDetail()!.serverOwner !== "63" && serverDetail()!.visitorCardMonthDays !== "")}>
                            <View class="flex-row items-center flex-wrap" style={{ gap: 10, marginTop: 4, paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8, borderRadius: 10, backgroundColor: "rgba(255,255,255,0.55)" }}>
                              <If when={serverDetail()!.visitorFollowDays !== ""}>
                                <Text style={{ fontSize: 11, fontWeight: 600, color: C.cyanInk }}>{`关注 ${serverDetail()!.visitorFollowDays} 天`}</Text>
                              </If>
                              <If when={serverDetail()!.serverOwner !== "63" && serverDetail()!.visitorCardMonthDays !== ""}>
                                <Text style={{ fontSize: 11, fontWeight: 600, color: "#a06a24" }}>{`连续守护 ${serverDetail()!.visitorCardMonthDays} 天`}</Text>
                              </If>
                            </View>
                          </If>
                        </View>
                      </If>
                      <If when={serverDetail() === null && serverDetailLoading()}>
                        <View style={{ borderRadius: 18, padding: 4, backgroundColor: "rgba(6,182,212,0.10)", borderWidth: 1, borderColor: C.border, gap: 4 }}>
                          <View style={{ height: Math.round((asideWidth() - 40) * 9 / 16), borderRadius: 14, backgroundColor: C.fill }} />
                          <View class="flex-row items-center" style={{ gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 9, paddingBottom: 9 }}>
                            <View style={{ width: "46%", height: 18, borderRadius: 999, backgroundColor: C.fill }} />
                            <View style={{ width: "36%", height: 18, borderRadius: 999, backgroundColor: C.fill }} />
                          </View>
                        </View>
                      </If>
                    </If>

                    <If when={profileMember() !== null}>
                      <View style={{ position: "relative", borderRadius: 18, padding: 14, overflow: "hidden", borderWidth: 1, borderColor: C.border, backgroundColor: C.bg, backgroundImage: `linear-gradient(180deg, ${profileAccent()}22 0%, #ffffff 64px)` }}>
                        <View style={{ position: "absolute", left: 0, right: 0, top: 0, height: 3, backgroundColor: profileAccent(), opacity: 0.85 }} />
                        <View class="flex-row items-center justify-between" style={{ minHeight: 24, gap: 6 }}>
                          <If when={profileMember()!.official}>
                            <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 20, color: C.text }}>官方账号</Text>
                          </If>
                          <If when={!profileMember()!.official && props.onOpenMember !== undefined}>
                            <Button
                              accessibilityLabel="room-open-member"
                              onPress={() => { if (props.onOpenMember && profileMember()) props.onOpenMember(profileMember()!.userId); }}
                              onMouseEnter={() => railHover.set("member-open")}
                              onMouseLeave={() => leaveRailHover("member-open")}
                              hoverStyle={{ backgroundColor: "rgba(6,182,212,0.10)" }}
                              class="flex-row items-center"
                              style={{ gap: 2, paddingLeft: 4, paddingRight: 4, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "transparent" }}
                            >
                              <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 20, color: railHover() === "member-open" ? C.cyanDeep : C.text }}>成员资料</Text>
                              <Image src={UI_ICONS.arrowRight} style={{ width: 11, height: 11, tintColor: C.cyanDeep, marginLeft: railHover() === "member-open" ? 2 : 0 }} />
                            </Button>
                          </If>
                          <If when={!profileMember()!.official && props.onOpenMember === undefined}>
                            <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 20, color: C.text }}>成员资料</Text>
                          </If>
                          <If when={!profileMember()!.official && profilePocketFollowed()}>
                            <Button
                              testID="room-profile-fanpai"
                              accessibilityLabel={`向 ${profileMember() ? memberDisplayName(profileMember()!) : ""} 发翻牌提问`}
                              onPress={() => fanpaiOpen.set(true)}
                              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                              style={{ width: 24, height: 24, borderRadius: 999, backgroundColor: "rgba(6,182,212,0.10)", flexShrink: 0 }}
                            >
                              <Image src={UI_ICONS.chatLine} style={{ width: 13, height: 13, tintColor: C.cyanDeep }} />
                            </Button>
                          </If>
                        </View>
                        <If when={profileFacts().length > 0}>
                          <View class="flex-row flex-wrap" style={{ marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: C.border, gap: 4 }}>
                            {profileFacts().map((fact) => (
                              <View class="flex-row items-center" style={{ width: "48%", gap: 6 }}>
                                <Text style={{ flexShrink: 0, fontSize: 12, lineHeight: 18, color: C.secondary }}>{fact.label}</Text>
                                <Text style={{ flex: 1, fontSize: 12, fontWeight: 500, lineHeight: 18, color: C.regular, numberOfLines: 1 }}>{fact.value}</Text>
                              </View>
                            ))}
                          </View>
                        </If>
                        <View style={{ marginTop: 8, paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8, gap: 4, borderRadius: 8, backgroundColor: `${profileAccent()}14`, borderWidth: 1, borderColor: `${profileAccent()}3d` }}>
                          <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                            <View class="flex-row items-center" style={{ gap: 6 }}>
                              <Image src={profilePocketFollowed() ? UI_ICONS.starFilled : UI_ICONS.star} style={{ width: 12, height: 12, tintColor: profilePocketFollowed() ? C.gold : C.secondary }} />
                              <Text style={{ fontSize: 12, fontWeight: 500, color: C.secondary }}>口袋关注</Text>
                            </View>
                            <Button
                              accessibilityLabel="room-pocket-follow"
                              onPress={onPressPocketFollow}
                              disabled={pocketFollowDisabled()}
                              onMouseEnter={() => { if (!pocketFollowDisabled()) railHover.set("pocket"); }}
                              onMouseLeave={() => leaveRailHover("pocket")}
                              hoverStyle={pocketFollowHoverStyle()}
                              class="rounded-full items-center justify-center"
                              style={pocketFollowButtonStyle()}
                            >
                              <Text style={{ fontSize: 12, fontWeight: 600, color: profilePocketFollowed() ? (pocketFollowHovered() ? "#ffffff" : C.dangerInk) : "#ffffff" }}>{pocketFollowBusy() || pocketFollowSyncing() ? "同步中…" : pocketFollowUnavailable() ? "重试同步" : profilePocketFollowed() ? "取关" : "关注"}</Text>
                            </Button>
                          </View>
                          <If when={pocketFollowUnavailable()}>
                            <Text style={{ fontSize: 12, lineHeight: 18, color: C.secondary }}>口袋关注状态尚未同步，点击「重试同步」重新获取</Text>
                          </If>
                          <If when={!pocketFollowUnavailable()}>
                            <View class="flex-row items-center" style={{ gap: 4 }}>
                              <Text style={{ fontSize: 12, lineHeight: 18, color: C.secondary }}>{profileLocalFollowed() ? (profilePocketFollowed() ? "本地已关注" : "仅在本地关注") : "本地未关注"}</Text>
                              <Text style={{ fontSize: 12, lineHeight: 18, color: C.placeholder }}>·</Text>
                              <Button
                                accessibilityLabel="room-local-follow"
                                onPress={toggleLocalFollow}
                                disabled={followBusy()}
                                onMouseEnter={() => { if (!followBusy()) railHover.set("local"); }}
                                onMouseLeave={() => leaveRailHover("local")}
                                hoverStyle={{ backgroundColor: "transparent" }}
                                style={{ paddingLeft: 2, paddingRight: 2, paddingTop: 0, paddingBottom: 0, backgroundColor: "transparent" }}
                              >
                                <Text style={{ fontSize: 12, lineHeight: 18, fontWeight: localFollowHovered() ? 600 : 400, textDecorationLine: "underline", textUnderlineOffset: 2, color: followBusy() ? C.placeholder : profileLocalFollowed() ? (localFollowHovered() ? C.brandSecondary : C.dangerInk) : (localFollowHovered() ? C.brandDark : C.brand) }}>{profileLocalFollowed() ? "移出关注" : "加入关注"}</Text>
                              </Button>
                            </View>
                          </If>
                        </View>
                      </View>
                    </If>

                    <If when={selectedRoomLive() !== null}>
                      <Button
                        accessibilityLabel="room-profile-live"
                        onPress={() => { if (selectedRoomLive()) openProfileLive(selectedRoomLive()!); }}
                        onMouseEnter={() => railHover.set("live")}
                        onMouseLeave={() => leaveRailHover("live")}
                        hoverStyle={{ backgroundColor: C.fill }}
                        class="flex-row items-center"
                        style={{ gap: 10, width: "100%", padding: 8, borderRadius: 8, backgroundColor: C.fillLight }}
                      >
                        <View style={{ width: 72, height: 40, borderRadius: 6, overflow: "hidden", backgroundColor: C.fill, flexShrink: 0 }}>
                          <If when={selectedRoomLive()!.coverUrl !== "" && !failedMedia().has("profile-live")}>
                            <Image src={selectedRoomLive()!.coverUrl} onError={() => markMediaFailed("profile-live")} style={{ width: 72, height: 40, objectFit: "cover" }} />
                          </If>
                          <If when={selectedRoomLive()!.coverUrl === "" || failedMedia().has("profile-live")}>
                            <View class="items-center justify-center" style={{ width: 72, height: 40, backgroundImage: "linear-gradient(135deg, #fb7891, #f43f5e)" }}>
                              <Text style={{ fontSize: 11, fontWeight: 700, color: "#ffffff" }}>LIVE</Text>
                            </View>
                          </If>
                        </View>
                        <View class="flex-1 min-w-0" style={{ alignItems: "flex-start", gap: 2 }}>
                          <View style={{ paddingLeft: 5, paddingRight: 5, borderRadius: 4, backgroundColor: C.lives }}>
                            <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 15, color: "#ffffff" }}>直播中</Text>
                          </View>
                          <Text style={{ maxWidth: "100%", fontSize: 12, lineHeight: 17, color: C.text, numberOfLines: 1 }}>{selectedRoomLive()!.title || "直播中"}</Text>
                          <If when={selectedRoomLive()!.ctimeMs > 0}>
                            <Text style={{ fontSize: 11, color: C.placeholder }}>{`${roomShortDateTime(selectedRoomLive()!.ctimeMs)} 开播`}</Text>
                          </If>
                        </View>
                        <Text style={{ flexShrink: 0, fontSize: 12, color: railHover() === "live" ? "#862233" : "#a1293e" }}>进入</Text>
                      </Button>
                    </If>

                    <View style={{ borderRadius: 18, padding: 14, borderWidth: 1, borderColor: C.border, backgroundColor: C.bg }}>
                      <View class="flex-row items-center" style={{ gap: 6 }}>
                        <Text style={{ fontSize: 13, fontWeight: 600, color: C.text }}>相册</Text>
                        <If when={albumPhotos().length > 0}>
                          <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 8, backgroundColor: C.fill }}>
                            <Text style={{ fontSize: 11, lineHeight: 16, color: C.secondary }}>{albumCountText()}</Text>
                          </View>
                        </If>
                        <View class="flex-row items-center" style={{ marginLeft: "auto", gap: 4 }}>
                          <Button
                            accessibilityLabel="room-album-download"
                            onPress={openAlbumDownloadConfirm}
                            disabled={albumPhotos().length === 0 || albumDownloading()}
                            onMouseEnter={() => { if (albumPhotos().length > 0 && !albumDownloading()) railHover.set("album-download"); }}
                            onMouseLeave={() => leaveRailHover("album-download")}
                            hoverStyle={{ backgroundColor: albumPhotos().length > 0 && !albumDownloading() ? "rgba(6,182,212,0.10)" : "transparent" }}
                            class="flex-row items-center"
                            style={{ gap: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "transparent" }}
                          >
                            <If when={albumDownloading()}>
                              <Text style={{ fontSize: 12, color: C.cyanInk }}>{`${albumProgress()?.processed ?? 0}/${albumProgress()?.total ?? albumPhotos().length}`}</Text>
                            </If>
                            <If when={!albumDownloading()}>
                              <Image src={UI_ICONS.download} style={{ width: 12, height: 12, tintColor: albumPhotos().length > 0 ? (railHover() === "album-download" ? C.cyan : C.secondary) : C.placeholder }} />
                              <Text style={{ fontSize: 12, color: albumPhotos().length > 0 ? (railHover() === "album-download" ? C.cyan : C.secondary) : C.placeholder }}>下载</Text>
                            </If>
                          </Button>
                          <Button
                            accessibilityLabel="room-album-filter"
                            onPress={() => hideSmall.set(!hideSmall())}
                            disabled={albumPhotos().length === 0}
                            onMouseEnter={() => { if (albumPhotos().length > 0) railHover.set("album-filter"); }}
                            onMouseLeave={() => leaveRailHover("album-filter")}
                            hoverStyle={{ backgroundColor: hideSmall() ? "rgba(116,103,199,0.18)" : C.fillLight }}
                            class="flex-row items-center"
                            style={{ gap: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: hideSmall() ? "rgba(116,103,199,0.12)" : "transparent" }}
                          >
                            <Image src={UI_ICONS.filter} style={{ width: 12, height: 12, tintColor: hideSmall() || railHover() === "album-filter" ? C.brand : C.secondary }} />
                            <Text style={{ fontSize: 12, color: hideSmall() || railHover() === "album-filter" ? C.brand : C.secondary }}>小图</Text>
                          </Button>
                        </View>
                      </View>
                      <If when={visibleAlbumPhotos().length > 0}>
                        <View class="flex-row flex-wrap" style={{ marginTop: 10, gap: 6 }}>
                          {visibleAlbumPhotos().map((message, index) => (
                            <Button
                              accessibilityLabel={`room-album-photo-${message.id}`}
                              onPress={() => {
                                const photos = visibleAlbumPhotos();
                                const items = buildRoomImagePreviewItems(photos);
                                const owner = profileMember() ? memberDisplayName(profileMember()!) : "";
                                preview.set({ items, index: photos[index] ? roomImagePreviewIndex(items, photos[index].id) : 0, from: "album", starName: owner });
                                trackEvent("image:view", { from: "album", starName: owner });
                              }}
                              style={{ width: albumCell(), height: albumCell(), padding: 0, borderRadius: 6, overflow: "hidden", backgroundColor: C.fill }}
                            >
                              <Image src={message.imageUrl} style={{ width: albumCell(), height: albumCell(), objectFit: "cover" }} />
                            </Button>
                          ))}
                        </View>
                      </If>
                      <If when={visibleAlbumPhotos().length === 0 && albumPhotos().length > 0}>
                        <Text style={{ marginTop: 10, fontSize: 12, color: C.placeholder }}>{`${albumPhotos().length - visibleAlbumPhotos().length} 张小图已隐藏，点击「小图」恢复显示`}</Text>
                      </If>
                      <If when={albumPhotos().length === 0}>
                        <Text style={{ marginTop: 10, fontSize: 12, color: C.placeholder }}>已加载的消息里还没有图片</Text>
                      </If>
                    </View>
                  </Scroll>
                </If>
              </View>
            </If>

            <If when={selectedUserId() === 0 || overview() === null}>
              <View class="flex-1 items-center justify-center" style={{ padding: 30, gap: 8 }}>
                <Image src={UI_ICONS.dockRoom} style={{ width: 34, height: 34, tintColor: C.placeholder }} />
                <If when={chatStatus() === "error" && chatStatusText() !== ""}>
                  <Text style={{ fontSize: 13, color: C.secondary, textAlign: "center" }}>{chatStatusText()}</Text>
                  <Text style={{ fontSize: 11, color: C.placeholder }}>点击左侧房间可重试</Text>
                </If>
                <If when={!(chatStatus() === "error" && chatStatusText() !== "")}>
                  <Text style={{ fontSize: 13, color: C.secondary }}>从左侧选择一位关注的成员</Text>
                  <Text style={{ fontSize: 11, lineHeight: 17, color: C.placeholder }}>查看 TA 的房间，浏览成员们发送的消息</Text>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>

      {/* 图片预览 */}
      <If when={preview() !== null}>
        <RoomImageViewer
          items={() => preview()?.items ?? []}
          index={() => preview()?.index ?? 0}
          downloading={imageDownloading}
          onIndex={(index) => {
            const current = preview();
            if (current) preview.set({ ...current, index });
          }}
          onClose={() => preview.set(null)}
          onDownload={(item) => {
            void downloadPreviewImage(item);
          }}
        />
      </If>

      {/* 精华消息弹层 */}
      <If when={essenceOpen()}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 450, alignItems: "center", justifyContent: "center", ...MODAL_BACKDROP }}>
          <View class="overflow-hidden" style={{ width: Math.min(520, windowSize().width - 80), height: Math.min(640, windowSize().height - 160), borderRadius: 18, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 18, blur: 50, spread: 0, color: "rgba(15,12,30,0.24)" }] }}>
            <View class="flex-row items-center" style={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: C.border }}>
              <Text style={{ fontSize: 15, fontWeight: 600, color: C.text }}>精华消息</Text>
              <Text style={{ fontSize: 12, color: C.secondary }}>{`${essenceMessages().length} 条`}</Text>
              <Text style={{ fontSize: 11, color: C.placeholder }}>房间置顶 · 按时间倒序</Text>
              <Button accessibilityLabel="room-essence-close" onPress={() => essenceOpen.set(false)} class="items-center justify-center rounded-full" style={{ marginLeft: "auto", width: 28, height: 28, backgroundColor: C.fill }}>
                <Image src={UI_ICONS.close} style={{ width: 13, height: 13, tintColor: C.secondary }} />
              </Button>
            </View>
            <Scroll class="flex-1 min-h-0" contentStyle={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 12 }}>
              <If when={essenceMessages().length > 0}>
                {essenceMessages().map((message) => {
                  const role = roomRoleLabel(message, selectedUserId());
                  const nickColor = role === "房主" ? C.cyanInk : role === "成员" ? C.guestInk : C.brand;
                  return (
                  <View class="flex-row items-start" style={{ gap: 10, paddingLeft: 10, paddingRight: 10, paddingTop: 10, paddingBottom: 10, borderRadius: 10 }}>
                    <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: 36, height: 36, flexShrink: 0, backgroundImage: "linear-gradient(135deg, #67d9ea, #06b6d4)" }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>{initialOf(message.nick)}</Text>
                      <If when={message.avatar !== "" && !failedAvatars().has(message.avatar)}>
                        <Image src={message.avatar} onError={() => markAvatarFailed(message.avatar)} style={{ width: 36, height: 36, borderRadius: 999, objectFit: "cover" }} />
                      </If>
                    </View>
                    <View class="flex-1 min-w-0" style={{ gap: 3 }}>
                      <View class="flex-row items-center" style={{ gap: 6 }}>
                        <Text style={{ fontSize: 12.5, fontWeight: 600, color: nickColor, numberOfLines: 1 }}>{message.nick}</Text>
                        <If when={role !== null}>
                          <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: role === "房主" ? C.cyan : C.guest }}>
                            <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>{role}</Text>
                          </View>
                        </If>
                        <Text style={{ marginLeft: "auto", fontSize: 11, color: C.placeholder }}>{roomShortDateTime(message.msgTimeMs)}</Text>
                      </View>
                      <If when={!isRoomPlaceholderText(message.text)}>
                        <Text style={{ fontSize: 13, lineHeight: 20, color: C.regular }}>{message.text}</Text>
                      </If>
                      <If when={message.imageUrl !== ""}>
                        <Button accessibilityLabel={`room-essence-image-${message.id}`} onPress={() => {
                            const photos = essenceMessages().filter((item) => item.imageUrl !== "");
                            const items = buildRoomImagePreviewItems(photos);
                            const owner = profileMember() ? memberDisplayName(profileMember()!) : "";
                            preview.set({ items, index: roomImagePreviewIndex(items, message.id), from: "essence", starName: owner });
                            trackEvent("image:view", { from: "essence", starName: owner });
                          }} style={{ alignSelf: "flex-start", padding: 0, borderRadius: 8, overflow: "hidden", marginTop: 5 }}>
                          <Image src={message.imageUrl} style={{ width: Math.min(300, roomImageBox(message).width), height: Math.min(260, roomImageBox(message).height), borderRadius: 8, objectFit: "cover", backgroundColor: C.fill }} />
                        </Button>
                      </If>
                    </View>
                  </View>
                  );
                })}
              </If>
              <If when={essenceMessages().length === 0}>
                <View class="items-center justify-center" style={{ paddingTop: 50, paddingBottom: 40, gap: 8 }}>
                  <Image src={UI_ICONS.starFilled} style={{ width: 26, height: 26, tintColor: C.gold }} />
                  <Text style={{ fontSize: 13, color: C.secondary }}>{essenceLoading() ? "正在加载精华消息…" : "这个房间还没有精华消息"}</Text>
                  <Text style={{ fontSize: 11, color: C.placeholder }}>房主或管理员设为精华的消息会出现在这里</Text>
                </View>
              </If>
            </Scroll>
            <If when={essenceMessages().length > 0}>
              <View class="flex-row items-center justify-center" style={{ padding: 10, borderTopWidth: 1, borderTopColor: C.border }}>
                <If when={!essenceExhausted()}>
                  <Button accessibilityLabel="room-essence-more" onPress={() => { if (selectedUserId() && overview()) void fetchEssence(activeChannelId(), activeServerId(), false); }} disabled={essenceLoading()} class="rounded-full" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 5, paddingBottom: 5, backgroundColor: C.fill }}>
                    <Text style={{ fontSize: 12, color: C.regular }}>{essenceLoading() ? "加载中…" : "加载更早的精华"}</Text>
                  </Button>
                </If>
                <If when={essenceExhausted()}>
                  <Text style={{ fontSize: 11, color: C.placeholder }}>没有更多了</Text>
                </If>
              </View>
            </If>
          </View>
        </View>
      </If>

      {/* 删除自己发送的消息确认 */}
      <If when={deleteTarget() !== null}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 530, alignItems: "center", justifyContent: "center", ...MODAL_BACKDROP }}>
          <View style={{ width: 360, paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, gap: 12, borderRadius: 16, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 18, blur: 48, spread: 0, color: "rgba(15,12,30,0.24)" }] }}>
            <Text style={{ fontSize: 16, fontWeight: 600, color: C.text }}>删除消息</Text>
            <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>删除后所有人都看不到这条消息，确定删除吗？</Text>
            <View class="flex-row items-center justify-end" style={{ gap: 10, marginTop: 2 }}>
              <Button accessibilityLabel="room-delete-cancel" onPress={() => deleteTarget.set(null)} class="rounded-full" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: C.regular }}>取消</Text>
              </Button>
              <Button accessibilityLabel="room-delete-confirm" onPress={() => { void confirmDeleteMessage(); }} class="rounded-full" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.danger }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>删除</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      {/* 相册批量下载确认 */}
      <If when={albumConfirmOpen()}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 530, alignItems: "center", justifyContent: "center", ...MODAL_BACKDROP }}>
          <View style={{ width: 380, paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, gap: 12, borderRadius: 16, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 18, blur: 48, spread: 0, color: "rgba(15,12,30,0.24)" }] }}>
            <Text style={{ fontSize: 16, fontWeight: 600, color: C.text }}>下载相册图片</Text>
            <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>{`将下载当前已加载的 ${albumPhotos().length} 张图片。`}</Text>
            <Button accessibilityLabel="room-album-filter-small" onPress={() => albumFilterSmall.set(!albumFilterSmall())} class="flex-row items-center" style={{ gap: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: "transparent" }}>
              <View class="items-center justify-center" style={{ width: 16, height: 16, borderRadius: 4, borderWidth: 1, borderColor: albumFilterSmall() ? C.brand : C.borderStrong, backgroundColor: albumFilterSmall() ? C.brand : C.bg }}>
                <If when={albumFilterSmall()}>
                  <Image src={UI_ICONS.check} style={{ width: 10, height: 10, tintColor: "#ffffff" }} />
                </If>
              </View>
              <Text style={{ fontSize: 12.5, color: C.regular }}>过滤小图片（短边小于 240px）</Text>
            </Button>
            <View class="flex-row items-center justify-end" style={{ gap: 10, marginTop: 2 }}>
              <Button accessibilityLabel="room-album-cancel" onPress={() => albumConfirmOpen.set(false)} class="rounded-full" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: C.regular }}>取消</Text>
              </Button>
              <Button accessibilityLabel="room-album-confirm" onPress={() => { void confirmAlbumDownload(); }} class="rounded-full" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.brand }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>下载</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      {/* 按日期查看历史 */}
      <If when={dateDialogOpen()}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 530, alignItems: "center", justifyContent: "center", ...MODAL_BACKDROP }}>
          <View class="overflow-hidden flex-col" style={{ width: Math.min(560, windowSize().width - 80), height: Math.min(660, windowSize().height - 120), borderRadius: 18, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 18, blur: 50, spread: 0, color: "rgba(15,12,30,0.24)" }] }}>
            <View class="flex-row items-center" style={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: C.border }}>
              <Text style={{ fontSize: 15, fontWeight: 600, color: C.text }}>按日期查看</Text>
              <Text style={{ fontSize: 12, color: C.secondary, numberOfLines: 1 }}>{headerMember() ? memberDisplayName(headerMember()!) : ""}</Text>
              <Text style={{ fontSize: 11, color: C.placeholder }}>只读 · 时间正序 · 不影响已读</Text>
              <Button accessibilityLabel="room-date-close" onPress={closeDateDialog} class="items-center justify-center rounded-full" style={{ marginLeft: "auto", width: 28, height: 28, backgroundColor: C.fill }}>
                <Image src={UI_ICONS.close} style={{ width: 13, height: 13, tintColor: C.secondary }} />
              </Button>
            </View>
            <View class="flex-row items-center flex-wrap" style={{ gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: C.border }}>
              <DatePicker
                value={dateValue()}
                disabledMatcher={{ before: dateArchiveStart(), after: roomLocalDateString(Date.now()) }}
                onChange={(event) => {
                  if (typeof event.value === "string" && event.value !== "") {
                    dateValue.set(event.value);
                    void jumpDate(event.value);
                  }
                }}
                placement="bottom"
                align="start"
                offset={6}
                accessibilityLabel="room-date-picker"
                trigger={(
                  <View class="flex-row items-center" style={{ gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 8, backgroundColor: C.fill, borderWidth: 1, borderColor: C.border }}>
                    <Image src={UI_ICONS.document} style={{ width: 12, height: 12, tintColor: C.secondary }} />
                    <Text style={{ fontSize: 12, fontWeight: 600, color: C.text }}>{dateValue()}</Text>
                    <Image src={UI_ICONS.arrowDown} style={{ width: 10, height: 10, tintColor: C.secondary }} />
                  </View>
                )}
              />
              <View style={{ paddingLeft: 7, paddingRight: 7, paddingTop: 3, paddingBottom: 3, borderRadius: 999, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 11, color: C.secondary }}>{`可查 ${dateArchiveStart()} 起`}</Text>
              </View>
              <View style={{ paddingLeft: 7, paddingRight: 7, paddingTop: 3, paddingBottom: 3, borderRadius: 999, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 11, color: C.secondary }}>{dateArchiveFromJoin() ? "入团日" : "更早已归档"}</Text>
              </View>
              <View style={{ paddingLeft: 7, paddingRight: 7, paddingTop: 3, paddingBottom: 3, borderRadius: 999, backgroundColor: "rgba(6,182,212,0.12)" }}>
                <Text style={{ fontSize: 11, color: C.cyanInk }}>{dateScope() === "homeowner" ? "只看房主" : "全部消息"}</Text>
              </View>
              <Text style={{ marginLeft: "auto", fontSize: 11, color: C.placeholder }}>{`${dateMessages().length} 条`}</Text>
              <Button accessibilityLabel="room-date-refresh" onPress={() => { void jumpDate(dateValue()); }} disabled={dateLoading()} class="items-center justify-center rounded-full" style={{ width: 26, height: 26, backgroundColor: C.fill }}>
                <Image src={UI_ICONS.refresh} style={{ width: 12, height: 12, tintColor: C.secondary }} />
              </Button>
            </View>

            <If when={dateLoading()}>
              <View class="flex-1 items-center justify-center" style={{ padding: 24 }}>
                <Text style={{ fontSize: 13, color: C.placeholder }}>正在加载该日期附近的消息…</Text>
              </View>
            </If>
            <If when={!dateLoading() && dateError() !== ""}>
              <View class="flex-1 items-center justify-center" style={{ padding: 24, gap: 10 }}>
                <Text style={{ fontSize: 13, lineHeight: 20, color: C.dangerInk, textAlign: "center" }}>{dateError()}</Text>
                <Button accessibilityLabel="room-date-retry" onPress={() => { void jumpDate(dateValue()); }} class="rounded-full" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 6, paddingBottom: 6, backgroundColor: C.fill }}>
                  <Text style={{ fontSize: 12, color: C.regular }}>重试</Text>
                </Button>
              </View>
            </If>
            <If when={!dateLoading() && dateError() === "" && dateMessages().length === 0}>
              <View class="flex-1 items-center justify-center" style={{ padding: 24, gap: 8 }}>
                <Image src={UI_ICONS.document} style={{ width: 28, height: 28, tintColor: C.placeholder }} />
                <Text style={{ fontSize: 13, color: C.secondary }}>{dateHasQueried() ? "这一天前后没有消息" : "选择日期查看历史消息"}</Text>
                <Text style={{ fontSize: 11, color: C.placeholder }}>{`可查询 ${dateArchiveStart()} 至今天`}</Text>
              </View>
            </If>
            <If when={!dateLoading() && dateError() === "" && dateMessages().length > 0}>
              <Scroll
                ref={(node) => { dateListRef = node ?? undefined; }}
                class="flex-1 min-h-0"
                testID="room-date-list"
                onScroll={handleDateScroll}
                scrollEventThrottle={60}
              >
                <View style={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 12 }} onLayout={handleDateListLayout}>
                  <If when={dateMissedDay() && dateFallbackDate() !== ""}>
                    <View style={{ marginTop: 10, paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8, borderRadius: 8, backgroundColor: C.warningBg, borderWidth: 1, borderColor: "#f3dca6" }}>
                      <Text style={{ fontSize: 12, lineHeight: 18, color: C.warningInk }}>{`这一天没有消息，以下是之前最近的一页（${dateFallbackDate()}）`}</Text>
                    </View>
                  </If>
                  {dateMessages().map((message) => {
                    const role = roomRoleLabel(message, selectedUserId());
                    const nickColor = role === "房主" ? C.cyanInk : role === "成员" ? C.guestInk : C.brand;
                    return (
                    <View testID={`room-date-message-${message.id}`} class="flex-row items-start" style={{ gap: 9, paddingTop: 9, paddingBottom: 9, borderBottomWidth: 1, borderBottomColor: C.border }}>
                      <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: 34, height: 34, flexShrink: 0, backgroundImage: "linear-gradient(135deg, #67d9ea, #06b6d4)" }}>
                        <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>{initialOf(message.nick)}</Text>
                        <If when={message.avatar !== "" && !failedAvatars().has(message.avatar)}>
                          <Image src={message.avatar} onError={() => markAvatarFailed(message.avatar)} style={{ width: 34, height: 34, borderRadius: 999, objectFit: "cover" }} />
                        </If>
                      </View>
                      <View class="flex-1 min-w-0" style={{ gap: 4 }}>
                        <View class="flex-row items-center" style={{ gap: 6 }}>
                          <Text style={{ flexShrink: 1, fontSize: 12.5, fontWeight: 600, color: nickColor, numberOfLines: 1 }}>{message.nick}</Text>
                          <If when={role !== null}>
                            <View style={{ paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: role === "房主" ? C.cyan : C.guest }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>{role}</Text>
                            </View>
                          </If>
                          <Text style={{ marginLeft: "auto", flexShrink: 0, fontSize: 11, color: C.placeholder }}>{roomDateFullTime(message.msgTimeMs)}</Text>
                        </View>
                        <If when={message.imageUrl !== ""}>
                          <Button
                            accessibilityLabel={`room-date-image-${message.id}`}
                            onPress={() => {
                              const photos = dateMessages().filter((item) => item.imageUrl !== "");
                              const items = buildRoomImagePreviewItems(photos);
                              const owner = profileMember() ? memberDisplayName(profileMember()!) : "";
                              preview.set({ items, index: roomImagePreviewIndex(items, message.id), from: "date", starName: owner });
                              trackEvent("image:view", { from: "date", starName: owner });
                            }}
                            style={{ alignSelf: "flex-start", padding: 0, borderRadius: 8, overflow: "hidden", marginTop: 2 }}
                          >
                            <Image src={message.imageUrl} style={{ width: Math.min(260, roomImageBox(message).width), height: Math.min(200, roomImageBox(message).height), borderRadius: 8, objectFit: "cover", backgroundColor: C.fill }} />
                          </Button>
                        </If>
                        <If when={message.text !== ""}>
                          <Text style={{ fontSize: 13, lineHeight: 20, color: C.regular }}>{message.text}</Text>
                        </If>
                        <If when={message.imageUrl === "" && message.text === ""}>
                          <Text style={{ fontSize: 12, color: C.placeholder }}>[消息]</Text>
                        </If>
                      </View>
                    </View>
                    );
                  })}
                  <View class="flex-row items-center justify-center" style={{ paddingTop: 10, paddingBottom: 6 }}>
                    <If when={dateLoadingMore()}>
                      <Text style={{ fontSize: 11, color: C.placeholder }}>正在加载更早的消息…</Text>
                    </If>
                    <If when={!dateLoadingMore() && !dateExhausted()}>
                      <Button accessibilityLabel="room-date-more" onPress={() => { void loadMoreDate(); }} class="rounded-full" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 5, paddingBottom: 5, backgroundColor: C.fill }}>
                        <Text style={{ fontSize: 12, color: C.regular }}>加载更早</Text>
                      </Button>
                    </If>
                    <If when={!dateLoadingMore() && dateExhausted()}>
                      <Text style={{ fontSize: 11, color: C.placeholder }}>没有更早了</Text>
                    </If>
                  </View>
                </View>
              </Scroll>
            </If>
          </View>
        </View>
      </If>

      {/* 连接 / 断开确认 */}
      <If when={confirmDialog() !== null}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 500, alignItems: "center", justifyContent: "center", ...MODAL_BACKDROP }}>
          <View style={{ width: 360, paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, gap: 12, borderRadius: 16, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 18, blur: 48, spread: 0, color: "rgba(15,12,30,0.24)" }] }}>
            <Text style={{ fontSize: 16, fontWeight: 600, color: C.text }}>{confirmDialog() === "connect" ? "连接房间" : confirmDialog() === "disconnect" ? "断开房间连接" : "取消口袋关注"}</Text>
            <If when={confirmDialog() === "connect"}>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>发言需要以当前账号连接云信 IM。</Text>
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 13, lineHeight: 21, color: C.regular }}>• 同一账号只允许一台设备在线, 同时连接会顶掉手机端口袋48</Text>
                <Text style={{ fontSize: 13, lineHeight: 21, color: C.regular }}>• 推荐杀掉手机app再连接, 不用时及时断开连接</Text>
              </View>
            </If>
            <If when={confirmDialog() === "disconnect"}>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>断开连接后回到只看模式，手机等其他设备不再被顶下线；房间消息仍通过 HTTP 轮询。</Text>
            </If>
            <If when={confirmDialog() === "unfollow-pocket"}>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>{`确定在口袋账号取消关注「${profileMember() ? memberDisplayName(profileMember()!) : ""}」吗？该操作会同步到你的口袋账号。`}</Text>
            </If>
            <View class="flex-row items-center justify-end" style={{ gap: 10, marginTop: 2 }}>
              <Button accessibilityLabel="room-confirm-cancel" onPress={() => confirmDialog.set(null)} class="rounded-full" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.fill }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: C.regular }}>{confirmDialog() === "unfollow-pocket" ? "再想想" : "取消"}</Text>
              </Button>
              <Button
                accessibilityLabel="room-confirm-ok"
                onPress={() => {
                  const kind = confirmDialog();
                  if (kind === "connect") void confirmConnect();
                  else if (kind === "disconnect") void confirmDisconnect();
                  else if (kind === "unfollow-pocket") {
                    confirmDialog.set(null);
                    void togglePocketFollow(false);
                  }
                }}
                class="rounded-full"
                style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: confirmDialog() === "connect" ? C.brand : C.danger }}
              >
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>{confirmDialog() === "connect" ? "连接并发言" : confirmDialog() === "disconnect" ? "断开" : "取消关注"}</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      {/* 发翻牌：入口在资料卡（仅口袋已关注的非官方成员），校验与提交都在核心兜底 */}
      <If when={fanpaiOpen() && profileMember() !== null && !profileMember()!.official}>
        <FanpaiComposer
          store={props.store}
          memberId={() => String(profileMember()?.userId ?? "")}
          memberName={() => (profileMember() ? memberDisplayName(profileMember()!) : "")}
          onClose={() => fanpaiOpen.set(false)}
          onSent={() => { void loadRooms(); }}
        />
      </If>

      {/* 右键菜单 */}
      <If when={menu() !== null}>
        <View onPress={() => menu.set(null)} onContextMenu={() => menu.set(null)} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 520 }} />
        <View style={{ position: "absolute", left: menu()!.x, top: menu()!.y, zIndex: 540, width: 150, padding: 4, gap: 1, borderRadius: 10, backgroundColor: C.bg, borderWidth: 1, borderColor: C.border, boxShadow: [{ x: 0, y: 8, blur: 24, spread: 0, color: "rgba(15,12,30,0.16)" }] }}>
          {menuItems().map((item) => (
            <Button
              accessibilityLabel={`room-menu-${item.key}`}
              onPress={() => onMenuPick(item.key)}
              class="flex-row items-center"
              hoverStyle={{ backgroundColor: C.fillLight }}
              style={{ gap: 8, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, borderRadius: 6 }}
            >
              <Text style={{ fontSize: 12, color: item.danger ? C.dangerInk : C.regular }}>{item.label}</Text>
            </Button>
          ))}
        </View>
      </If>

    </View>
  );
}
