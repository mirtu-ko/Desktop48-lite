import { Clipboard, Image, List, Scroll, Storage, Text, View, WebView, computed, createMotion, effect, network, platform, reduceMotion, signal, windowSize, type ScrollRef } from "nsh";
import { Combobox, Input, TitleBar } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { Window, currentWindow, displays, windows } from "nsh/desktop";
import type {
  BilibiliFollowedRoom,
  BilibiliLiveQuality,
  LiveDetail,
  LiveFeed,
  LiveItem,
  LiveResult,
  Recording,
  ShowItem,
} from "desktop48-native";
import type { AppStore } from "../../app/store";
import { buildLivePlayerHtml, buildVodPlayerHtml, playerBaseUrl } from "../../player/island";
import { parsePlaybackBarrage, type PlaybackDanmakuEntry } from "./playback-danmaku";
import { parsePlayerMessage, type LiveAction } from "../../player/protocol";
import { trackEvent, trackPage } from "../../shared/lib/umami";
import { flushPlayDuration, markPlayDurationStarted, openPlayDuration } from "./play-duration";
import {
  type BilibiliRoomHint,
  bilibiliQualityLabel,
  normalizeBilibiliQualities,
  pickBilibiliRoom,
} from "./bilibili-room";
import { bilibiliEnabled, refreshBilibiliAccess } from "./bilibili-access";
import { resolveShowLivePlayback, showLivePreference, tryResolveBilibiliShowStream } from "./bilibili-show";
import { LiveTabBar } from "./LiveTabBar";
import { BilibiliFollowCard } from "./BilibiliFollowCard";
import { FollowedMemberRail } from "./FollowedMemberRail";
import { buildFollowedMemberEntries } from "./followed-members";
import { dockReserve, gridColumnCount } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, scrollPageToTop, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { ToastBanner } from "../../shared/ui/toast";
import { taskFileName } from "../downloads/downloads-view";
import {
  formatPlayNum,
  formatShowShortTime,
  isShowLive,
  showLockedHint,
  showPreviewClickAction,
  showStatusColor,
  showStatusLabel,
} from "../shows/show-view";
import {
  applyLiveFloatEvent,
  buildPlaybackFilterTree,
  describeLiveLoadFailure,
  filterLiveItems,
  computeLiveFloatWindowSize,
  fitLiveFloatBounds,
  hasMoreLivePage,
  isNearLiveListBottom,
  mergeLiveFeed,
  liveFloatBarHeight,
  liveFloatInitialState,
  liveFloatWindowIdFor,
  LIVE_FLOAT_MAX_WINDOWS,
  openLiveFloatWindowCount,
  replayDatePrefix,
  resolveLiveFloatPosition,
  resolveLiveFloatWindowScale,
  type LiveFloatSize,
  type LiveFloatWorkArea,
  followedUserIdSet,
  formatFetchedClock,
  formatLiveRelativeDate,
  formatLiveTimestamp,
  formatOnlineCount,
  liveBadgeColor,
  liveBadgeLabel,
  liveFloatGeometry,
  liveFloatWindowId,
  liveRowFillerCount,
  nextLiveFloatTopmostPreference,
  normalizeLiveFloatTopmost,
  resolveLiveFloatTopmost,
  liveRows,
  formatIdleWait,
  formatWatchDuration,
  isOngoingShow,
  liveDurationLabel,
  liveListFooter,
  liveTeamBadge,
  playbackFilterKey,
  playbackFilterOptions,
  playbackFilterRequest,
  LIVE_IDLE_REFRESH_MS,
  LIVE_ONLINE_POLL_MS,
  ongoingShows,
  previewPlaybacks,
  previewPlaybacksTitle,
  previewShows,
  previewShowsTitle,
  shouldShowOngoingShowsInList,
  type LiveFloatState,
  type LiveFloatTopmost,
  type LiveLoadFailureKind,
  type LiveRecord,
  type PlaybackFilterSelection,
} from "./live-view";
import { UI_ICONS } from "../../shared/ui/icons";
import { FloatingRefreshButton } from "../../shared/ui/refresh-button";
import {
  POCKET_DANMAKU_MAX_LENGTH,
  activeLiveBubbles,
  appendLiveBubble,
  formatLiveMoney,
  isLiveSelfEcho,
  liveBubbleFromMessage,
  normalizeLiveChatMessage,
  computeLiveDanmakuLayout,
  splitDanmakuContent,
  type LiveBubble,
  type LiveDanmakuMessage,
  type LiveDanmakuPlacement,
  type LiveDisableNotice,
  type LiveRankUser,
  type LiveSelfEchoClaim,
} from "./live-danmaku";

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const width = Math.max(1, Math.floor(size));
  const rows: T[][] = [];
  for (let index = 0; index < items.length; index += width) {
    rows.push(items.slice(index, index + width));
  }
  return rows;
}

function LiveDanmakuBubble(props: {
  bubble: LiveBubble;
  index: number;
  fontSize: number;
  compact: boolean;
  plain: boolean;
  failedEmotes?: ReadonlySet<string>;
  onEmoteError?: (key: string) => void;
}) {
  const bubble = props.bubble;
  const fontSize = props.fontSize;
  const author = bubble.nick.trim();
  const lineHeight = Math.round(fontSize * 1.35);
  const segments = splitDanmakuContent(bubble.text, bubble.emots);
  const hasEmote = segments.some((segment) => segment.type === "emote");
  const authorColor = bubble.kind === "gift" ? "#ffd479" : "#9489da";
  const paddingX = props.compact ? Math.round(fontSize * 0.6) : Math.round(fontSize * 0.6);
  const paddingY = props.compact ? 3 : 4;
  const levelFont = Math.max(8, Math.round(fontSize * 0.78));
  return (
    <View
      testID={`live-float-bubble-${props.index}`}
      class="flex-row items-start"
      style={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        gap: Math.round(fontSize * 0.4),
        paddingTop: paddingY,
        paddingBottom: paddingY,
        paddingLeft: props.plain ? 0 : paddingX,
        paddingRight: props.plain ? 0 : paddingX,
        borderRadius: Math.round(fontSize * (props.compact ? 1 : 1.33)),
        backgroundColor: props.plain ? "transparent" : "rgba(18,16,28,0.82)",
        borderWidth: props.plain ? 0 : 1,
        borderColor: props.plain ? "transparent" : "rgba(255,255,255,0.16)",
      }}
    >
      <If when={bubble.level !== undefined && bubble.level > 0}>
        <View
          class="items-center justify-center"
          style={{
            flexShrink: 0,
            alignSelf: "flex-start",
            marginTop: Math.max(0, Math.round(fontSize * 0.09)),
            paddingLeft: Math.max(3, Math.round(fontSize * 0.45)),
            paddingRight: Math.max(3, Math.round(fontSize * 0.45)),
            borderRadius: 999,
            backgroundColor: "rgba(255,212,121,0.16)",
            borderWidth: 1,
            borderColor: "rgba(255,212,121,0.4)",
          }}
        >
          <Text style={{ fontSize: levelFont, fontWeight: 600, lineHeight: levelFont + 3, color: "#ffd479" }}>
            {`Lv.${bubble.level}`}
          </Text>
        </View>
      </If>
      <If when={author !== ""}>
        <Text
          style={{
            flexShrink: 0,
            maxWidth: Math.round(fontSize * 8),
            numberOfLines: 1,
            overflow: "hidden",
            textOverflow: "ellipsis",
            fontSize,
            fontWeight: 500,
            lineHeight,
            color: authorColor,
          }}
        >
          {author}
        </Text>
      </If>
      <If when={!hasEmote}>
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            fontSize,
            fontWeight: 400,
            lineHeight,
            color: "rgba(255,255,255,0.86)",
          }}
        >
          {bubble.text}
        </Text>
      </If>
      <If when={hasEmote}>
        <View
          style={{
            flexShrink: 1,
            minWidth: 0,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 1,
          }}
        >
          {segments.map((segment, index) => {
            if (segment.type === "emote") {
              const key = `${bubble.id}-${index}`;
              if (props.failedEmotes?.has(key)) {
                return (
                  <Text style={{ fontSize, fontWeight: 400, lineHeight, color: "rgba(255,255,255,0.86)" }}>
                    {segment.text}
                  </Text>
                );
              }
              const height = Math.round(fontSize * 1.35);
              const width = Math.max(1, Math.round(height * segment.width / Math.max(1, segment.height)));
              return (
                <Image
                  src={segment.url}
                  style={{ width, height, flexShrink: 0 }}
                  onError={() => props.onEmoteError?.(key)}
                />
              );
            }
            return (
              <Text style={{ fontSize, fontWeight: 400, lineHeight, color: "rgba(255,255,255,0.86)", flexShrink: 1 }}>
                {segment.text}
              </Text>
            );
          })}
        </View>
      </If>
    </View>
  );
}


/** 视频浮窗右上角与原版一致的圆形任务按钮（录制 / 下载）：深色玻璃底 + 主题色图标 + 进行中呼吸光圈。 */
function FloatTaskActionButton(props: {
  tone: "record" | "download";
  icon: typeof UI_ICONS.camera;
  active: boolean;
  disabled?: boolean;
  label: string;
  onPress: () => void;
}) {
  const hovered = signal(false);
  const pulse = createMotion({ initial: { scale: 1, opacity: 0.55 } });
  const blink = createMotion({ initial: { opacity: 1 } });
  const idleColor = props.tone === "record" ? "#ff8fa3" : "#7dd8a4";
  const hoverColor = props.tone === "record" ? "#ff5c7a" : "#34c07c";
  const activeBg = props.tone === "record" ? "#ff5c7a" : "#34c07c";
  const ringColor = props.tone === "record" ? "rgba(255,92,122,0.55)" : "rgba(52,192,124,0.45)";

  effect(() => {
    if (!props.active || reduceMotion()) {
      pulse.stop();
      pulse.reset();
      blink.stop();
      blink.reset();
      return;
    }
    void pulse.play({
      keyframes: { scale: [1, 1.6], opacity: [0.55, 0] },
      duration: 1400,
      iterations: "infinite",
      easing: "easeInOut",
    });
    void blink.play({
      keyframes: { opacity: [1, 0.4, 1] },
      duration: 1400,
      iterations: "infinite",
      easing: "easeInOut",
    });
    return () => {
      pulse.stop();
      blink.stop();
    };
  });

  const iconColor = (): string => {
    if (props.active) return "#ffffff";
    return hovered() && !props.disabled ? hoverColor : idleColor;
  };

  return (
    <View style={{ position: "relative", width: 32, height: 32, flexShrink: 0 }}>
      <If when={props.active && !reduceMotion()}>
        <View
          style={{
            ...pulse.style,
            position: "absolute",
            left: -1,
            right: -1,
            top: -1,
            bottom: -1,
            borderRadius: 999,
            borderWidth: 2,
            borderColor: ringColor,
            pointerEvents: "none",
          }}
        />
      </If>
      <Button
        accessibilityLabel={props.label}
        onPress={props.onPress}
        disabled={props.disabled}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        class="items-center justify-center"
        style={{
          width: 32,
          height: 32,
          padding: 0,
          borderRadius: 999,
          backgroundColor: props.active ? activeBg : "rgba(15,17,26,0.68)",
          backgroundImage: !props.active && hovered() ? "linear-gradient(rgba(255,255,255,0.12), rgba(255,255,255,0.12))" : undefined,
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.16)",
          opacity: props.disabled ? 0.55 : 1,
          transform: hovered() && !props.disabled ? "scale(1.05)" : undefined,
        }}
      >
        <Image
          src={props.icon}
          style={{
            width: 16,
            height: 16,
            tintColor: iconColor(),
            opacity: props.active ? blink.opacity : 1,
          }}
        />
      </Button>
    </View>
  );
}

const FLOAT_PAGE = "/float";

export function LiveFloatPlayer(props: {
  windowId: string;
  url: string;
  kind: "live" | "playback";
  title: string;
  anchor: string;
  avatar: string;
  cover: string;
  liveType: number;
  carouselUrls: string[];
  carouselIntervalMs: number;
  liveId: string;
  store: AppStore;
  defaultWidth: number;
  defaultHeight?: number;
  topmostPreference: () => LiveFloatTopmost;
  /** 默认个人直播连入口袋聊天室；公演等非 Pocket 来源传 false。 */
  pocketChatroom?: boolean;
  /** 开播时间（毫秒时间戳），用于 MiniControls 的 LIVE 状态段与回放弹幕面板。 */
  startTimeMs?: number;
  /** 直播详情携带的在线人数初始值。 */
  onlineNum?: number;
  /** 回放弹幕文件地址（回放详情 msgFilePath 归一化后的绝对 URL）；空串 = 无回放弹幕。 */
  barrageUrl?: string;
  /** 主播 userId（直播禁言/拉黑通知的管理员操作者门控）。 */
  ownerUserId?: string;
  /** 数据源：user=个人直播，open=开放公演，bilibili=B 站关注直播间。 */
  source?: string;
  /** 公演直播的 B 站房间匹配线索（仅 source=open）。 */
  bilibiliHint?: BilibiliRoomHint;
  /** 当前实际播放源：48 官方流或 B 站直播间流（source=open 可能使用 B 站源）。 */
  streamSource?: "pocket" | "bilibili";
  /** 当前 B 站房间号（source=bilibili 固定，source=open 匹配到后）。 */
  bilibiliRoomId?: number;
  /** 当前 B 站流实际画质。 */
  bilibiliQn?: number;
  /** 当前 B 站房间可选画质。 */
  bilibiliQualities?: BilibiliLiveQuality[];
  /** 当前身份可用的最高画质 qn。 */
  bilibiliMaxQn?: number;
}) {
  const win = currentWindow();
  // Windows 的 WebView2 是独立子窗口，NSH 内容不能盖在它上面；把宿主控件改为视频下方的流式面板。
  const flowHostOverlays = platform.os === "windows";
  const runtimeBaseUrl = props.store.live.playerAssetBaseUrl();
  // 独立播放窗在旧版里是独立入口（/float）：主窗当前路径不受影响。
  trackPage(FLOAT_PAGE, undefined, false);
  const playDurationId = openPlayDuration(props.kind);
  const initialPreference = props.topmostPreference();
  const initialPlacementSetting = props.store.settingsSnapshot().find((item) => item.key === "danmakuPlacement")?.value;
  const initialDanmakuPlacement: LiveDanmakuPlacement = initialPlacementSetting === "left" ? "left" : "video";
  const initialChatroomAvailable = props.pocketChatroom !== false && props.store.account().userId !== "";
  const state = signal<LiveFloatState>(liveFloatInitialState(props.kind));
  const liveEnded = signal(false);
  const loadFailureKind = signal<LiveLoadFailureKind | null>(null);
  const liveResult = signal<LiveResult | null>(null);
  const streamSource = signal<"pocket" | "bilibili">(props.streamSource ?? (props.source === "bilibili" ? "bilibili" : "pocket"));
  const bilibiliRoomIdSignal = signal<number | undefined>(props.bilibiliRoomId);
  const bilibiliQnSignal = signal<number | undefined>(props.bilibiliQn);
  const bilibiliQualitiesSignal = signal<BilibiliLiveQuality[]>(props.bilibiliQualities ?? []);
  const bilibiliMaxQnSignal = signal<number | undefined>(props.bilibiliMaxQn);
  const preferredBilibiliQn = signal<number | null>(null);
  const qualitySwitching = signal(false);
  const matchedDanmakuRoom = signal<number | undefined>(undefined);
  const danmakuRoomExhausted = signal(false);
  const activeLiveId = signal(props.liveId);
  let confirmingEnding = false;
  let livePlayTracked = false;
  let liveStallCount = 0;
  let playbackTracked = false;
  let liveEndTracked = false;
  let lastLoadFailureTracked = "";
  let pocketConnectedTracked = false;
  let pocketWarned = false;
  let pocketReceivedCount = 0;
  const failedEndAvatars = signal<Set<string>>(new Set<string>());
  const streamUrl = signal(props.url);
  const playbackBarrage = signal<PlaybackDanmakuEntry[]>([]);
  const playbackBarrageLoaded = signal(false);
  const playbackBarrageFailed = signal(false);
  const webViewLoaded = signal(false);
  const ended = (): boolean => props.kind === "live" ? liveEnded() || state().ended : state().ended;
  const playerFullscreen = signal(false);
  const localTopmost = signal<LiveFloatTopmost>(initialPreference);
  const pinned = signal<boolean>(resolveLiveFloatTopmost(initialPreference, null));
  const toast = signal("");
  const toastIcon = signal("");
  const watchMs = signal(0);
  let awakeActive = false;
  const initialRecording = props.kind === "live" ? props.store.recordings.status(props.liveId) : null;
  const recording = signal<Recording | null>(initialRecording);
  const recordingBusy = signal(false);
  let recordingPoll: number | undefined;
  let lastGlobalPreference = initialPreference;
  let lastTitle = "";
  let lastBarHeight = 0;
  let toastTimer: number | undefined;
  let autoFit = true;
  let fittedAspect: number | null = null;
  let programmaticSize: LiveFloatSize | null = null;
  const initialBounds = win.state()?.bounds.size;
  const initialFrameSize: LiveFloatSize = initialBounds
    ? { width: initialBounds.width, height: initialBounds.height }
    : { width: props.defaultWidth, height: props.defaultHeight ?? Math.round(props.defaultWidth * 1.6) };
  const frameSize = signal<LiveFloatSize>(initialFrameSize);
  let observedSize: LiveFloatSize | null = initialBounds
    ? { width: initialBounds.width, height: initialBounds.height }
    : null;
  let composeFocusTimer: number | undefined;
  let fullscreenReturnMode: "normal" | "maximized" = "normal";
  let barrageInput: { focus(): void } | null = null;
  let webViewRef: { evaluate(script: string): Promise<unknown>; reload(): void } | null = null;
  const webViewMounted = signal(false);

  const windowWidth = (): number => frameSize().width;
  const windowHeight = (): number => frameSize().height;
  const barHeight = (): number => liveFloatBarHeight(windowWidth());
  const barRatio = (): number => Math.max(0, Math.min(1, (barHeight() - 30) / 6));
  const barIconSize = (): number => Math.round(13 + barRatio() * 3);
  const barPinSize = (): number => Math.round(24 + barRatio() * 4);
  const barActionWidth = (): number => Math.round(28 + barRatio() * 20);
  const barAvatarSize = (): number => (barRatio() > 0.5 ? 22 : 20);
  const headerHover = signal("");
  const isHeaderHover = (key: string): boolean => headerHover() === key;
  const releaseHeaderHover = (key: string) => {
    if (headerHover() === key) headerHover.set("");
  };
  const recordingBlocked = (): boolean => recordingBusy() || recording()?.state === "stopping";
  function downloadTask() {
    if (props.kind !== "playback") return null;
    return props.store.tasks.snapshot().find((task) => task.kind === "download" && task.liveId === props.liveId) ?? null;
  }
  function downloadActive(): boolean {
    const task = downloadTask();
    return task !== null && (task.state === "running" || task.state === "stopping");
  }
  const showFloatOverlay = (): boolean => state().error !== "";
  const isFullScreen = (): boolean => win.state()?.mode === "fullScreen";
  const isMaximized = (): boolean => win.state()?.mode === "maximized";
  // 原版 --fp-* 浮层缩放：320px 宽取下限、900px 以上封顶。
  const liveFp = (min: number, max: number): number => {
    const step = Math.max(0, Math.min(1, (windowWidth() - 320) / 580));
    return min + (max - min) * step;
  };
  const liveInset = (): number => liveFp(7, 12);
  const liveCapsuleButton = (): number => liveFp(25, 34);
  const liveCapsulePad = (): number => liveFp(2.5, 5);
  const liveControlGap = (): number => liveFp(8, 12);
  const liveComposeGap = (): number => liveFp(6, 8);
  const liveFontSm = (): number => liveFp(10, 12.5);
  const liveControlClearance = (): number => liveCapsuleButton() + 2 * liveCapsulePad() + liveControlGap();
  const liveComposeClearance = (): number =>
    liveControlClearance() + liveCapsuleButton() + 2 * liveCapsulePad() + liveComposeGap();
  const liveComposeBottom = (): number => liveControlClearance() + liveComposeGap();
  const danmakuPlacement = signal<LiveDanmakuPlacement>(initialDanmakuPlacement);
  const danmakuVisible = signal(true);
  const controlsVisible = signal(true);
  const composeOpen = signal(false);
  const rankVisible = signal(true);
  const videoAspect = signal<number | null>(null);
  const liveDanmakuLayout = () => computeLiveDanmakuLayout({
    windowWidth: windowWidth(),
    windowHeight: windowHeight(),
    barHeight: isFullScreen() ? 0 : barHeight(),
    aspect: videoAspect(),
    placement: danmakuPlacement(),
    composeOpen: composeOpen(),
    inset: liveInset(),
    controlClearance: liveControlClearance(),
    composeClearance: liveComposeClearance(),
    controlsVisible: controlsVisible(),
    compact: windowWidth() < 420,
    fullscreen: isFullScreen(),
  });
  const canFloatDanmaku = (): boolean => liveDanmakuLayout().canFloatLeft;
  const danmakuLayerStyle = () => {
    if (flowHostOverlays) {
      return {
        position: "relative" as const,
        width: "100%" as const,
        height: Math.max(72, Math.round(liveDanmakuLayout().fontSize * 5.2)),
        flexShrink: 0,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 4,
        paddingBottom: 4,
        flexDirection: "column" as const,
        justifyContent: "flex-end" as const,
        alignItems: "flex-start" as const,
        overflow: "hidden" as const,
        gap: Math.max(2, Math.round(liveDanmakuLayout().fontSize * 0.2)),
        pointerEvents: "none" as const,
      };
    }
    const layout = liveDanmakuLayout();
    const base = {
      position: "absolute" as const,
      top: (isFullScreen() ? 0 : barHeight()) + layout.inset,
      bottom: layout.bottom,
      zIndex: 10,
      flexDirection: "column" as const,
      justifyContent: "flex-end" as const,
      alignItems: "flex-start" as const,
      overflow: "hidden" as const,
      gap: Math.max(2, Math.round(layout.fontSize * 0.2)),
      pointerEvents: "none" as const,
    };
    return layout.width === null
      ? { ...base, left: layout.left, right: layout.left }
      : { ...base, left: layout.left, width: layout.width };
  };
  const rankPositionStyle = () => {
    if (flowHostOverlays) {
      return {
        position: "relative" as const,
        width: "100%" as const,
        flexShrink: 0,
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "flex-start" as const,
        gap: 6,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 4,
      };
    }
    const layout = liveDanmakuLayout();
    return {
      position: "absolute" as const,
      left: layout.left,
      top: (isFullScreen() ? 0 : barHeight()) + layout.inset,
      zIndex: 29,
      alignItems: "flex-start" as const,
    };
  };

  const endDurationText = (): string => {
    const liveTime = liveResult()?.liveTime ?? 0;
    return liveTime > 0 ? formatWatchDuration(liveTime) : formatWatchDuration(watchMs());
  };
  const endOnline = (): number => liveResult()?.liveOnline ?? 0;
  const endGift = (): number => (liveResult()?.totalMoney ?? 0) || rankAllMoney();
  const endTopUsers = () => liveResult()?.topUsers.slice(0, 3) ?? [];
  const endName = (): string => liveResult()?.userName || props.anchor || props.title;
  const loadFailureView = () => {
    const kind = loadFailureKind();
    return kind === null ? null : describeLiveLoadFailure(kind);
  };
  const streamSourceLabel = (): string => {
    if (props.source === "bilibili") return "Bilibili";
    if (props.source !== "open") return "";
    return streamSource() === "bilibili" ? "B 站源" : "48 源";
  };
  const streamQualityLabel = (): string => {
    if (streamSource() !== "bilibili" || !bilibiliQnSignal()) return "";
    return bilibiliQualityLabel(bilibiliQnSignal()!, bilibiliQualitiesSignal());
  };
  const danmakuRoomId = (): number | undefined => {
    if (props.source === "bilibili") return bilibiliRoomIdSignal() ?? props.bilibiliRoomId;
    if (props.source === "open") return matchedDanmakuRoom();
    return undefined;
  };
  const liveLoadFailed = (): boolean => props.kind === "live" && loadFailureKind() !== null;
  const endAvatarKey = (userId: string, index: number): string => userId || String(index);
  function markEndAvatarFailed(key: string) {
    if (failedEndAvatars().has(key)) return;
    const next = new Set(failedEndAvatars());
    next.add(key);
    failedEndAvatars.set(next);
  }

  type LiveEndBy = "detail" | "error" | "list" | "push" | "removed";

  /** 一次播放会话只报一条 live:end。 */
  function trackLiveEnded(by: LiveEndBy) {
    if (props.kind !== "live" || liveEndTracked) return;
    liveEndTracked = true;
    trackEvent("live:end", { by, auth: props.store.account().loggedIn ? "in" : "guest" }, FLOAT_PAGE);
  }

  function closeFloatWindow() {
    // 先上报观看时长再关窗：窗口销毁后渲染层不再有机会发事件。
    flushPlayDuration(playDurationId);
    try { win.close(); } catch { /* window already closing */ }
  }

  function trackConnect(source: "bili" | "pocket", result: "ok" | "fail") {
    trackEvent("danmaku:connect", { source, result }, FLOAT_PAGE);
  }

  function showToast(message: string, icon = "") {
    toast.set(message);
    toastIcon.set(icon);
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.set("");
      toastIcon.set("");
      toastTimer = undefined;
    }, 1800);
  }

  function stopRecordingPoll() {
    if (recordingPoll !== undefined) {
      clearInterval(recordingPoll);
      recordingPoll = undefined;
    }
  }

  function pollRecording() {
    stopRecordingPoll();
    const tick = () => {
      try {
        const next = props.store.recordings.status(props.liveId);
        recording.set(next);
        if (!next || !["recording", "stopping"].includes(next.state)) {
          stopRecordingPoll();
          if (next?.state === "failed") {
            showToast(`录制失败：${next.error || "未知错误"}`);
          }
        }
      } catch (caught) {
        stopRecordingPoll();
        showToast(`读取录制状态失败：${String(caught).replace(/^Error:\s*/, "")}`);
      }
    };
    recordingPoll = setInterval(tick, 700);
  }

  function syncAwake(active: boolean) {
    if (awakeActive === active) return;
    awakeActive = active;
    try {
      props.store.live.setPreventSleep(`float-${props.windowId}`, active);
    } catch {
      awakeActive = false;
    }
  }

  // ── 口袋直播聊天室：互动榜 + 弹幕气泡 + 发送 ─────────────────────────
  const RANK_EXPANDED_STORAGE_KEY = "desktop48:live:rank-expanded";
  const chatStatus = signal("idle");
  const chatroomId = signal("");
  const chatConnected = signal(false);
  const chatNotice = signal("");
  const chatProblem = signal("");
  const chatBarred = signal(false);
  const barrageText = signal("");
  const barrageComposing = signal(false);
  const barrageSending = signal(false);
  const bubbleNow = signal(Date.now());
  const bubbles = signal<LiveBubble[]>([]);
  const failedEmoteKeys = signal<Set<string>>(new Set<string>());
  const rankUsers = signal<LiveRankUser[]>([]);
  const failedRankAvatars = signal<Set<string>>(new Set<string>());
  const rankOnline = signal(0);
  const rankAllMoney = signal(0);
  const rankExpanded = signal(false);
  const rankTitleHover = signal(false);
  let chatGeneration = 0;
  let chatPollTimer: number | undefined;
  let chatBubbleTimer: number | undefined;
  let chatNoticeTimer: number | undefined;
  let chatRoomActive = "";
  let chatPolling = false;
  const pendingSelfEcho: Array<LiveSelfEchoClaim & { expiresAt: number }> = [];

  effect(() => {
    void Storage.getItem(RANK_EXPANDED_STORAGE_KEY).then((value) => {
      if (value === "1" || value === "true") rankExpanded.set(true);
    });
  });

  function clearChatTimers() {
    if (chatPollTimer !== undefined) {
      clearInterval(chatPollTimer);
      chatPollTimer = undefined;
    }
    if (chatBubbleTimer !== undefined) {
      clearInterval(chatBubbleTimer);
      chatBubbleTimer = undefined;
    }
    if (chatNoticeTimer !== undefined) {
      clearTimeout(chatNoticeTimer);
      chatNoticeTimer = undefined;
    }
  }

  function disconnectChatRoom() {
    if (chatRoomActive === "") return;
    const room = chatRoomActive;
    chatRoomActive = "";
    try {
      props.store.live.disconnectChatroom(room);
    } catch {
      // 窗口正在关闭或后台已清理时忽略。
    }
  }

  function showChatNotice(message: string) {
    chatNotice.set(message);
    if (chatNoticeTimer !== undefined) clearTimeout(chatNoticeTimer);
    chatNoticeTimer = setTimeout(() => {
      chatNotice.set("");
      chatNoticeTimer = undefined;
    }, 7000);
  }

  function showChatProblem(message: string) {
    chatProblem.set(message);
    if (chatProblem() === "") chatNotice.set("");
  }

  function stopChatSession() {
    chatGeneration += 1;
    clearChatTimers();
    disconnectChatRoom();
    chatPolling = false;
    chatConnected.set(false);
    chatStatus.set("idle");
    pocketConnectedTracked = false;
    pocketWarned = false;
    pocketReceivedCount = 0;
  }

  function chatErrorText(caught: unknown): string {
    return String(caught).replace(/^Error:\s*/, "");
  }

  function myChatUserId(): string {
    return props.store.account().userId || "";
  }

  async function handleDisableNotice(notice: LiveDisableNotice, message: LiveDanmakuMessage) {
    if (notice.op === 3) {
      const me = myChatUserId();
      if (!notice.targetId || !me || notice.targetId !== me) return;
      showToast("你已经被踢出直播间");
      closeFloatWindow();
      return;
    }
    // 管理员操作须是房主本人，其余只认成员操作（缺失按成员放行）。
    if (notice.operatorType === 2) {
      const owner = props.ownerUserId || "";
      if (owner === "" || notice.operatorId !== owner) return;
    } else if (notice.operatorType !== 1) {
      return;
    }
    if (notice.op === 2) {
      showToast("你已被拉黑");
      closeFloatWindow();
      return;
    }
    showToast(message.text || "你已被禁言");
    chatBarred.set(true);
    try {
      const detail = await props.store.live.fetchDetail(props.liveId);
      if (liveEnded()) return;
      if (detail.onlineNum > 0) rankOnline.set(detail.onlineNum);
    } catch {
      // 禁言后重取详情失败静默，不影响当前播放。
    }
  }

  function handleChatMessage(raw: import("desktop48-native").LiveChatMessage, gen: number, now: number) {
    if (gen !== chatGeneration) return;
    const message = normalizeLiveChatMessage(raw, props.liveId);
    if (message === null) return;
    if (message.kind === "rank") {
      if (message.rankUsers !== undefined) {
        if (message.rankUsers.length > 0 || rankUsers().length === 0) {
          rankUsers.set(message.rankUsers.slice(0, 20));
        }
      }
      if (message.liveOnline !== undefined && message.liveOnline > 0) {
        rankOnline.set(message.liveOnline);
      }
      if (message.liveAllMoney !== undefined) {
        rankAllMoney.set(Math.max(0, message.liveAllMoney));
      }
      return;
    }
    if (message.liveEnd) {
      enterLiveEnded("push");
      return;
    }
    if (message.liveRestream) {
      void handleLiveRestream();
      return;
    }
    if (message.disableSpeak !== undefined) {
      void handleDisableNotice(message.disableSpeak, message);
      return;
    }
    // 自己刚发出的弹幕回推：只认 uuid，或正文+本人 userId，防止误吞别人同文弹幕。
    if (message.kind === "barrage") {
      const claimIndex = pendingSelfEcho.findIndex((claim) =>
        claim.expiresAt > now && isLiveSelfEcho(message, claim),
      );
      if (claimIndex >= 0) {
        pendingSelfEcho.splice(claimIndex, 1);
        return;
      }
    }
    const bubble = liveBubbleFromMessage(message, now, raw.uuid);
    if (bubble) {
      pocketReceivedCount += 1;
      bubbles.set(appendLiveBubble(bubbles(), bubble));
    }
  }

  function pollChatRoom(room: string, gen: number) {
    if (gen !== chatGeneration || chatPolling || chatroomId() !== room) return;
    chatPolling = true;
    try {
      const batch = props.store.live.pollChatroom(room);
      if (gen !== chatGeneration || chatroomId() !== room) return;
      chatConnected.set(batch.connected);
      chatStatus.set(batch.status || "idle");
      if (batch.connected && !pocketConnectedTracked) {
        pocketConnectedTracked = true;
        trackConnect("pocket", "ok");
      }
      if ((batch.status === "disconnected" || batch.status === "error")
        && !pocketWarned && pocketReceivedCount === 0) {
        pocketWarned = true;
        trackConnect("pocket", "fail");
      }
      if (batch.notices.length > 0) showChatNotice(batch.notices[batch.notices.length - 1]);
      if (batch.connected) chatProblem.set("");
      else if (batch.status === "disconnected" || batch.status === "error") {
        chatProblem.set("互动消息连接已断开，请重试");
      }
      const now = Date.now();
      for (const raw of batch.messages) handleChatMessage(raw, gen, now);
    } catch (caught) {
      if (gen === chatGeneration) {
        chatConnected.set(false);
        chatStatus.set("error");
        showChatProblem(`互动消息轮询失败：${chatErrorText(caught)}`);
      }
    } finally {
      if (gen === chatGeneration) chatPolling = false;
    }
  }

  function markLiveLoadFailed(kind: LiveLoadFailureKind = "stream") {
    if (props.kind !== "live" || liveEnded()) return;
    let online = true;
    try { online = network().online; } catch { online = true; }
    const resolved: LiveLoadFailureKind = online ? kind : "offline";
    if (loadFailureKind() === resolved) return;
    loadFailureKind.set(resolved);
    if (lastLoadFailureTracked !== resolved) {
      lastLoadFailureTracked = resolved;
      trackEvent("live:load-failed", { by: resolved }, FLOAT_PAGE);
    }
    state.set({
      ...state(),
      status: describeLiveLoadFailure(resolved).title,
      error: "",
      ended: false,
      playing: false,
    });
    syncLevel(localTopmost(), false);
    syncAwake(false);
  }

  /** 重试耗尽（或换流兜底耗尽）后核对直播状态：确认下播才进结束卡，仍在播则交加载失败卡。 */
  async function confirmLiveEndedStatus(): Promise<"ended" | "live"> {
    if (props.source === "open") {
      const feed = await props.store.shows.fetchOpenShows();
      const matched = feed.schedule.find((item) => item.liveId === props.liveId);
      return matched && isShowLive(matched) ? "live" : "ended";
    }
    // B 站关注直播不查 48 全站列表：重试耗尽按加载失败交重试卡（与 archive 一致）。
    if (props.source !== undefined && props.source !== "user") return "live";
    let next = "0";
    for (let page = 0; page < 10; page++) {
      const feed = await props.store.live.fetchFeed(next);
      if (feed.items.some((item) => item.liveId === props.liveId)) return "live";
      if (!feed.next || feed.next === "0" || feed.next === next || feed.items.length === 0) break;
      next = feed.next;
    }
    return "ended";
  }

  async function handleLiveExhausted() {
    if (props.kind !== "live" || liveEnded() || confirmingEnding) return;
    confirmingEnding = true;
    state.set({ ...state(), status: "正在核对直播状态…", error: "", ended: false, playing: false });
    try {
      const status = await confirmLiveEndedStatus();
      if (liveEnded()) return;
      if (status === "ended") enterLiveEnded("list");
      else markLiveLoadFailed("stream");
    } catch {
      if (!liveEnded()) markLiveLoadFailed("stream");
    } finally {
      confirmingEnding = false;
    }
  }

  function applyBilibiliSession(
    session: { url: string; qn?: number | null; qualities?: BilibiliLiveQuality[] | null; availableMaxQn?: number | null },
    roomId: number,
    preferred: number | null = preferredBilibiliQn(),
  ) {
    streamSource.set("bilibili");
    bilibiliRoomIdSignal.set(roomId);
    const actualQn = typeof session.qn === "number" && session.qn > 0 ? session.qn : undefined;
    bilibiliQnSignal.set(actualQn);
    bilibiliQualitiesSignal.set(normalizeBilibiliQualities(session));
    bilibiliMaxQnSignal.set(
      typeof session.availableMaxQn === "number" && session.availableMaxQn > 0 ? session.availableMaxQn : undefined,
    );
    // 请求档位被服务端降级（如匿名请求原画只给超清）时回到「自动」，
    // 否则菜单会把拿不到的档位标成当前选中项，但画面实际仍是降级后的档位。
    preferredBilibiliQn.set(
      preferred !== null && actualQn !== undefined && actualQn < preferred ? null : preferred,
    );
    webViewLoaded.set(false);
    streamUrl.set(session.url);
  }

  async function switchBilibiliQuality(targetQn: number | null) {
    if (qualitySwitching() || streamSource() !== "bilibili") return;
    const roomId = bilibiliRoomIdSignal() ?? props.bilibiliRoomId;
    if (!roomId) {
      showToast("未获取到 B 站直播间号");
      return;
    }
    if (preferredBilibiliQn() === targetQn && bilibiliQnSignal() === targetQn) return;
    if (targetQn !== null && bilibiliMaxQnSignal() !== undefined && targetQn > bilibiliMaxQnSignal()!) return;
    qualitySwitching.set(true);
    const previousLiveId = activeLiveId();
    const nextLiveId = `${props.liveId}-q${targetQn ?? "auto"}-${Date.now().toString(36)}`;
    state.set({ ...state(), status: "正在切换 B 站画质…", error: "", ended: false, playing: false });
    syncAwake(false);
    try {
      const result = await props.store.bilibili.createLiveStream(roomId, nextLiveId, false, targetQn ?? undefined);
      if (liveEnded()) return;
      if (!result.ok || !result.session || !result.session.url) {
        showToast(result.error?.message || "切换画质失败，请稍后重试");
        state.set({ ...state(), status: "正在播放真实直播" });
        return;
      }
      const nextId = result.session.liveId || nextLiveId;
      activeLiveId.set(nextId);
      applyBilibiliSession(result.session, roomId, targetQn);
      if (previousLiveId && previousLiveId !== nextId) {
        props.store.bilibili.stopLiveStream(previousLiveId);
      }
      setTimeout(() => {
        try {
          webViewRef?.reload();
        } catch {
          // WebView 已销毁：下一次重试会重新建立。
        }
      }, 0);
    } catch (caught) {
      showToast(`切换画质失败：${errorText(caught)}`);
    } finally {
      qualitySwitching.set(false);
    }
  }

  async function retryLiveAfterFailure() {
    const kind = loadFailureKind();
    if (props.kind !== "live" || kind === null) return;
    loadFailureKind.set(null);
    lastLoadFailureTracked = "";
    state.set({ ...state(), status: "正在重新连接真实直播…", error: "", ended: false, playing: false });
    try {
      if (props.source === "bilibili") {
        const roomId = bilibiliRoomIdSignal() ?? props.bilibiliRoomId;
        if (!roomId) throw new Error("未获取到 B 站直播间号");
        const previousLiveId = activeLiveId();
        const nextLiveId = `${props.liveId}-r-${Date.now().toString(36)}`;
        const result = await props.store.bilibili.createLiveStream(roomId, nextLiveId, true, preferredBilibiliQn() ?? undefined);
        if (liveEnded()) return;
        if (!result.ok || !result.session || !result.session.url) {
          const code = result.error?.code;
          if (code === "not_live") {
            enterLiveEnded("detail");
            return;
          }
          if (code === "not_found") {
            trackLiveEnded("removed");
            props.store.live.markUnavailable(props.liveId);
            closeFloatWindow();
            return;
          }
          throw new Error(result.error?.message || "未获取到 B 站直播播放地址");
        }
        const nextId = result.session.liveId || nextLiveId;
        activeLiveId.set(nextId);
        applyBilibiliSession(result.session, roomId, preferredBilibiliQn());
        if (previousLiveId && previousLiveId !== nextId) {
          props.store.bilibili.stopLiveStream(previousLiveId);
        }
        setTimeout(() => {
          try { webViewRef?.reload(); } catch { /* not ready */ }
        }, 0);
        return;
      }
      if (props.source === "open" && props.bilibiliHint && showLivePreference(props.store) === "bilibili") {
        const bili = await tryResolveBilibiliShowStream(props.store, props.liveId, props.bilibiliHint, {
          forceRefresh: true,
          forceRooms: true,
          qn: preferredBilibiliQn() ?? undefined,
        });
        if (liveEnded()) return;
        if (bili) {
          streamSource.set("bilibili");
          bilibiliRoomIdSignal.set(bili.bilibiliRoomId);
          bilibiliQnSignal.set(bili.qn);
          bilibiliQualitiesSignal.set(bili.qualities);
          bilibiliMaxQnSignal.set(bili.availableMaxQn);
          webViewLoaded.set(false);
          streamUrl.set(bili.url);
          setTimeout(() => {
            try { webViewRef?.reload(); } catch { /* not ready */ }
          }, 0);
          return;
        }
      }
      let nextUrl = streamUrl();
      if (props.source === "open") {
        const playback = await props.store.shows.prepareOpenShowPlayback(props.liveId);
        if (liveEnded()) return;
        if (playback.localUrl === "") throw new Error("未获取到公演直播流地址");
        streamSource.set("pocket");
        bilibiliQnSignal.set(undefined);
        bilibiliQualitiesSignal.set([]);
        bilibiliMaxQnSignal.set(undefined);
        preferredBilibiliQn.set(null);
        nextUrl = playback.localUrl;
      } else {
        const bundle = await props.store.live.preparePlaybackBundle(props.liveId);
        if (liveEnded()) return;
        if (bundle.detail.review) {
          enterLiveEnded("detail");
          return;
        }
        if (bundle.error !== "" || bundle.playback.localUrl === "" || !bundle.detail.streamUrlAvailable) {
          throw new Error(bundle.error || "未获取到直播播放地址");
        }
        props.store.live.rememberPreparedUrl(props.liveId, bundle.playback.localUrl);
        nextUrl = bundle.playback.localUrl;
      }
      const changed = nextUrl !== streamUrl();
      if (changed) {
        webViewLoaded.set(false);
        streamUrl.set(nextUrl);
      }
      // 等这一帧把新的 HTML / streamUrl 同步进 WebView 后再重载，避免重载到旧流。
      setTimeout(() => {
        try {
          webViewRef?.reload();
        } catch {
          // WebView 已销毁：无需再重载。
        }
      }, 0);
    } catch {
      if (!liveEnded()) markLiveLoadFailed(kind);
    }
  }

  function markEmoteFailed(key: string) {
    if (failedEmoteKeys().has(key)) return;
    const next = new Set(failedEmoteKeys());
    next.add(key);
    failedEmoteKeys.set(next);
  }

  function enterLiveEnded(by: LiveEndBy = "detail") {
    if (props.kind !== "live" || liveEnded()) return;
    trackLiveEnded(by);
    liveEnded.set(true);
    loadFailureKind.set(null);
    liveResult.set(null);
    props.store.live.markUnavailable(props.liveId);
    props.store.bilibili.stopLiveStream(activeLiveId());
    stopChatSession();
    bubbles.set([]);
    failedEmoteKeys.set(new Set<string>());
    rankUsers.set([]);
    rankOnline.set(0);
    rankAllMoney.set(0);
    syncAwake(false);
    state.set({ ...state(), status: "真实直播已结束", error: "", ended: true, playing: false });
    syncLevel(localTopmost(), false);
    if (!props.store.account().loggedIn || props.source === "bilibili") return;
    void props.store.live.fetchResult(props.liveId).then((result) => {
      if (!liveEnded()) return;
      liveResult.set(result);
    }).catch(() => {
      // 未登录 / 接口失败 / 网络异常：停留本地已采集的简版结束卡。
    });
  }

  let restreamAttempt = 0;
  let restreamTimer: number | undefined;
  async function handleLiveRestream() {
    if (props.kind !== "live" || liveEnded() || confirmingEnding || loadFailureKind() !== null) return;
    if (restreamTimer !== undefined) return;
    showChatNotice("直播流正在切换，请稍候…");
    try {
      const bundle = await props.store.live.preparePlaybackBundle(props.liveId);
      if (liveEnded()) return;
      if (bundle.detail.review) {
        enterLiveEnded("detail");
        return;
      }
      if (bundle.error !== "" || bundle.playback.localUrl === "" || !bundle.detail.streamUrlAvailable) {
        throw new Error(bundle.error || "换流准备失败");
      }
      restreamAttempt = 0;
      if (!bundle.streamChanged) return;
      props.store.live.rememberPreparedUrl(props.liveId, bundle.playback.localUrl);
      webViewLoaded.set(false);
      streamUrl.set(bundle.playback.localUrl);
      showChatNotice("直播流已切换");
    } catch (caught) {
      if (liveEnded()) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      if (/回放生成中/.test(message)) {
        enterLiveEnded("detail");
        return;
      }
      if (/已被删除|已下架|不存在/.test(message)) {
        trackLiveEnded("removed");
        props.store.live.markUnavailable(props.liveId);
        closeFloatWindow();
        return;
      }
      restreamAttempt += 1;
      if (restreamAttempt >= 3) {
        restreamAttempt = 0;
        void handleLiveExhausted();
        return;
      }
      const delay = restreamAttempt * 1000;
      restreamTimer = setTimeout(() => {
        restreamTimer = undefined;
        if (!liveEnded()) void handleLiveRestream();
      }, delay);
    }
  }

  // 游客在线人数补拉：未登录拿不到 LIVEUPDATE，90 秒拉一次详情刷新人数。
  effect(() => {
    if (props.kind !== "live" || props.pocketChatroom === false) return;
    if (props.store.account().loggedIn || liveEnded()) return;
    const timer = setInterval(() => {
      if (liveEnded() || props.store.account().loggedIn) return;
      void props.store.live.fetchDetail(props.liveId).then((detail) => {
        if (liveEnded() || props.store.account().loggedIn) return;
        if (detail.onlineNum > 0) rankOnline.set(detail.onlineNum);
      }).catch(() => {
        // 轮询失败静默，等下一轮。
      });
    }, LIVE_ONLINE_POLL_MS);
    return () => clearInterval(timer);
  });

  async function startChatSession() {
    clearChatTimers();
    disconnectChatRoom();
    chatPolling = false;
    const gen = ++chatGeneration;
    chatroomId.set("");
    chatConnected.set(false);
    chatStatus.set("connecting");
    chatNotice.set("");
    chatProblem.set("");
    chatBarred.set(false);
    bubbles.set([]);
    rankUsers.set([]);
    failedRankAvatars.set(new Set<string>());
    rankOnline.set(0);
    rankAllMoney.set(0);
    barrageText.set("");
    pendingSelfEcho.splice(0, pendingSelfEcho.length);
    pocketConnectedTracked = false;
    pocketWarned = false;
    pocketReceivedCount = 0;
    if (props.kind !== "live" || props.pocketChatroom === false) {
      chatStatus.set("idle");
      return;
    }
    try {
      const room = await props.store.live.fetchChatroomId(props.liveId);
      if (gen !== chatGeneration) return;
      if (!room) {
        chatStatus.set("unavailable");
        return;
      }
      chatroomId.set(room);
      chatRoomActive = room;
      await props.store.live.connectChatroom(props.liveId, room);
      if (gen !== chatGeneration) {
        if (chatRoomActive === room) disconnectChatRoom();
        return;
      }
      chatStatus.set("connecting");
      chatPollTimer = setInterval(() => pollChatRoom(room, gen), 400);
      chatBubbleTimer = setInterval(() => bubbleNow.set(Date.now()), 250);
    } catch (caught) {
      if (gen !== chatGeneration) return;
      chatConnected.set(false);
      chatStatus.set("error");
      if (!pocketConnectedTracked && !pocketWarned) {
        pocketWarned = true;
        trackConnect("pocket", "fail");
      }
      showChatProblem(`互动消息连接失败：${chatErrorText(caught)}`);
    }
  }

  async function sendBarrage() {
    if (barrageSending() || barrageComposing()) return;
    const text = barrageText().trim();
    if (!text) return;
    const starName = props.anchor;
    if (text.length > POCKET_DANMAKU_MAX_LENGTH) {
      trackEvent("danmaku:send", { starName, result: "fail", reason: "error" }, FLOAT_PAGE);
      showToast("弹幕不能超过 100 字");
      return;
    }
    const room = chatroomId();
    if (!room || !chatConnected()) {
      trackEvent("danmaku:send", { starName, result: "fail", reason: "not-connected" }, FLOAT_PAGE);
      showToast("互动消息未连接，请稍后再试", "link");
      return;
    }
    if (chatBarred()) {
      trackEvent("danmaku:send", { starName, result: "fail", reason: "error" }, FLOAT_PAGE);
      showToast("你已被禁言，暂时无法发送弹幕", "link");
      return;
    }
    barrageSending.set(true);
    try {
      const result = await props.store.live.sendBarrage(room, props.liveId, text);
      trackEvent("danmaku:send", { starName, result: "ok" }, FLOAT_PAGE);
      if (chatroomId() !== room) return;
      barrageText.set("");
      const me = props.store.account();
      const userId = String(me.userId || "");
      const now = Date.now();
      const uuid = result.uuid || `self-${now}`;
      pendingSelfEcho.push({ uuid, userId, text, expiresAt: now + 10_000 });
      while (pendingSelfEcho.length > 8) pendingSelfEcho.shift();
      const bubble = liveBubbleFromMessage(
        { kind: "barrage", text, nick: me.nickname || "我", userId, uuid, avatar: me.avatar || undefined },
        now,
        uuid,
      );
      if (bubble) bubbles.set(appendLiveBubble(bubbles(), bubble));
    } catch (caught) {
      trackEvent("danmaku:send", { starName, result: "fail", reason: "error" }, FLOAT_PAGE);
      showToast(`弹幕发送失败：${chatErrorText(caught)}`);
    } finally {
      barrageSending.set(false);
    }
  }

  function focusBarrageInput() {
    if (composeFocusTimer !== undefined) clearTimeout(composeFocusTimer);
    composeFocusTimer = setTimeout(() => {
      composeFocusTimer = undefined;
      try {
        barrageInput?.focus();
      } catch {
        // 输入条已收起或窗口正在关闭。
      }
    }, 30);
  }

  function applyLiveAction(action: LiveAction, active: boolean) {
    if (props.kind !== "live") return;
    if (action === "compose") {
      composeOpen.set(active);
      if (active) {
        danmakuVisible.set(true);
        focusBarrageInput();
      }
      return;
    }
    if (action === "danmaku") {
      danmakuVisible.set(active);
      if (!active) composeOpen.set(false);
      return;
    }
    if (action === "float") {
      if (active && !canFloatDanmaku()) return;
      const placement: LiveDanmakuPlacement = active ? "left" : "video";
      danmakuPlacement.set(placement);
      try {
        props.store.setConfig("danmakuPlacement", placement);
      } catch {
        // 保存失败不影响当前浮窗的摆放切换。
      }
      trackEvent("danmaku:placement", { placement }, FLOAT_PAGE);
      return;
    }
    if (action === "rank") {
      rankVisible.set(active);
      return;
    }
    if (action === "controls") {
      controlsVisible.set(active);
      return;
    }
  }

  function pushWindowFullscreenToIsland() {
    if (!webViewRef) return;
    const active = isFullScreen();
    const script = `if (typeof window.__setWindowFullscreen === "function") { window.__setWindowFullscreen(${active}); }`;
    void webViewRef.evaluate(script).catch(() => {
      // WebView 尚未就绪：状态变化时 effect 会再次同步。
    });
  }

  effect(() => {
    if (webViewMounted()) pushWindowFullscreenToIsland();
  });

  function pushLiveOnlineToIsland() {
    const online = rankOnline();
    if (!webViewRef || online <= 0) return;
    const script = `if (typeof window.__setLiveOnline === "function") { window.__setLiveOnline(${Math.floor(online)}); }`;
    void webViewRef.evaluate(script).catch(() => {
      // WebView 尚未就绪：保留初始 onlineNum，下次 LIVEUPDATE 再尝试。
    });
  }

  effect(() => {
    if (webViewMounted() && rankOnline() > 0) pushLiveOnlineToIsland();
  });

  function toggleRankExpanded() {
    const next = !rankExpanded();
    rankExpanded.set(next);
    void Storage.setItem(RANK_EXPANDED_STORAGE_KEY, next ? "1" : "0");
  }

  function rankAvatarKey(user: LiveRankUser, index: number): string {
    return user.userId || String(index);
  }

  function markRankAvatarFailed(key: string) {
    if (failedRankAvatars().has(key)) return;
    const next = new Set(failedRankAvatars());
    next.add(key);
    failedRankAvatars.set(next);
  }

  effect(() => {
    void startChatSession();
    return () => stopChatSession();
  });

  // 只统计真正播放的时间；暂停/重连/结束时清理定时器，恢复播放后继续累计。
  effect(() => {
    if (state().playing !== true) return;
    const timer = setInterval(() => watchMs.set(watchMs() + 1000), 1000);
    return () => clearInterval(timer);
  });

  const recordingActive = (): boolean => {
    const current = recording();
    return current !== null && ["recording", "stopping"].includes(current.state);
  };

  async function beginFloatRecording() {
    if (props.kind !== "live" || props.source === "bilibili" || recordingBusy()) return;
    recordingBusy.set(true);
    try {
      const filename = taskFileName(props.anchor || props.title || "直播", props.startTimeMs ?? Date.now(), "flv", " ");
      trackEvent("task:start", { kind: "record" }, FLOAT_PAGE);
      const next = await props.store.recordings.start(props.liveId, filename);
      recording.set(next);
      showToast("录制开始");
      pollRecording();
    } catch (caught) {
      showToast(`无法开始录制：${String(caught).replace(/^Error:\s*/, "")}`);
    } finally {
      recordingBusy.set(false);
    }
  }

  function endFloatRecording() {
    if (props.kind !== "live" || recordingBusy() || recording()?.state === "stopping") return;
    try {
      trackEvent("task:stop", { kind: "record" }, FLOAT_PAGE);
      const next = props.store.recordings.stop(props.liveId);
      recording.set(next);
      showToast("已结束录制");
      pollRecording();
    } catch (caught) {
      showToast(`停止录制失败：${String(caught).replace(/^Error:\s*/, "")}`);
    }
  }

  function toggleFloatRecording() {
    if (recordingActive()) endFloatRecording();
    else void beginFloatRecording();
  }

  async function toggleFloatDownload() {
    if (props.kind !== "playback") return;
    const current = downloadTask();
    if (current && (current.state === "running" || current.state === "stopping")) {
      if (current.state === "running") {
        try {
          trackEvent("task:stop", { kind: "download" }, FLOAT_PAGE);
          props.store.tasks.stop("download", props.liveId);
          showToast("已请求停止下载");
        } catch (caught) {
          showToast(`停止下载失败：${String(caught).replace(/^Error:\s*/, "")}`);
        }
      }
      return;
    }
    const filename = taskFileName(props.anchor || props.title || "回放", props.startTimeMs ?? Date.now(), "mp4");
    try {
      trackEvent("task:start", { kind: "download" }, FLOAT_PAGE);
      await props.store.tasks.startDownload(props.liveId, props.url, filename);
      showToast("已开始下载回放");
    } catch (caught) {
      showToast(`无法开始下载：${String(caught).replace(/^Error:\s*/, "")}`);
    }
  }

  // 浮窗独立管理自己的录制轮询：不依赖主页面当前选中的直播，窗口关闭即释放定时器。
  effect(() => {
    if (props.kind === "live" && initialRecording && ["recording", "stopping"].includes(initialRecording.state)) {
      pollRecording();
    }
    return () => stopRecordingPoll();
  });

  function syncLevel(preference: LiveFloatTopmost, playing: boolean | null) {
    const next = resolveLiveFloatTopmost(preference, playing);
    if (next === pinned()) return;
    pinned.set(next);
    win.set({ level: next ? "floating" : "normal" });
  }

  // 全局设置保存后同步到已打开的浮窗（原版 apply_preference 行为）；图钉仅改当前窗。
  effect(() => {
    const nextGlobal = props.topmostPreference();
    if (nextGlobal === lastGlobalPreference) return;
    lastGlobalPreference = nextGlobal;
    localTopmost.set(nextGlobal);
    syncLevel(nextGlobal, state().playing);
  });

  // 窗口标题与栏高跟随尺寸曲线；用户手动缩放后不再自动调整比例。
  effect(() => {
    const modeLabel = props.kind === "playback" ? "回放" : "直播";
    const nextTitle = `${modeLabel} · ${props.anchor}: ${props.title}`;
    if (nextTitle === lastTitle) return;
    lastTitle = nextTitle;
    win.set({ title: nextTitle });
  });

  effect(() => {
    const nextHeight = barHeight();
    if (nextHeight === lastBarHeight) return;
    lastBarHeight = nextHeight;
    win.set({ titleBar: { style: "hidden", height: nextHeight, controls: "app" } });
  });

  // 允许用户自由 resize（原版会自动定形但不禁用自由缩放）；首次按真实视频定形由 meta 触发。
  effect(() => {
    win.set({ aspectRatio: null });
  });

  effect(() => {
    const stopBounds = win.on("boundsChange", (event) => {
      const size = { width: event.bounds.size.width, height: event.bounds.size.height };
      frameSize.set(size);
      if (observedSize) {
        const changed = Math.abs(size.width - observedSize.width) > 2 || Math.abs(size.height - observedSize.height) > 2;
        if (changed) {
          const selfProgrammatic = programmaticSize !== null
            && Math.abs(size.width - programmaticSize.width) <= 2
            && Math.abs(size.height - programmaticSize.height) <= 2;
          if (!selfProgrammatic) autoFit = false;
          programmaticSize = null;
        }
      }
      observedSize = size;
    });
    const stopMode = win.on("modeChange", (event) => {
      if (event.mode !== "normal") autoFit = false;
      const bounds = win.state()?.bounds;
      if (bounds) frameSize.set({ width: bounds.size.width, height: bounds.size.height });
    });
    const stopClose = win.on("close", () => {
      flushPlayDuration(playDurationId);
    });
    return () => {
      stopBounds();
      stopMode();
      stopClose();
      flushPlayDuration(playDurationId);
      if (toastTimer !== undefined) clearTimeout(toastTimer);
      if (composeFocusTimer !== undefined) {
        clearTimeout(composeFocusTimer);
        composeFocusTimer = undefined;
      }
      if (restreamTimer !== undefined) {
        clearTimeout(restreamTimer);
        restreamTimer = undefined;
      }
      if (props.kind === "live" && streamSource() === "bilibili") {
        props.store.bilibili.stopLiveStream(activeLiveId());
      }
      webViewRef = null;
      syncAwake(false);
    };
  });

  /** 真实视频宽高比到达后按原版 auto fit 逻辑调整窗口尺寸；用户缩放或最大化后停止。 */
  function fitToVideoAspect(aspect: number): void {
    if (!autoFit) return;
    if (fittedAspect !== null && Math.abs(fittedAspect - aspect) < 0.005) return;
    const currentState = win.state();
    const area = currentState?.display?.visibleBounds;
    if (!currentState || !area) return;
    const workArea: LiveFloatWorkArea = {
      x: area.origin.x,
      y: area.origin.y,
      width: area.size.width,
      height: area.size.height,
    };
    if (!Number.isFinite(aspect) || aspect <= 0) return;
    const next = computeLiveFloatWindowSize(
      aspect,
      workArea,
      resolveLiveFloatWindowScale(props.liveType),
    );
    const nextBounds = fitLiveFloatBounds(workArea, currentState.bounds, next);
    fittedAspect = aspect;
    programmaticSize = next;
    observedSize = { ...next };
    win.setBounds({
      origin: { x: nextBounds.origin.x, y: nextBounds.origin.y },
      size: { width: nextBounds.size.width, height: nextBounds.size.height },
    });
  }

  // 回放弹幕：进入回放浮窗后下载一次弹幕原文并解析；解析结果注入已加载的播放器孤岛。
  effect(() => {
    if (props.kind !== "playback" || (props.barrageUrl ?? "") === "") return;
    let cancelled = false;
    playbackBarrageLoaded.set(false);
    playbackBarrageFailed.set(false);
    void props.store.live.fetchBarrage(props.barrageUrl ?? "").then((raw) => {
      if (cancelled) return;
      playbackBarrage.set(parsePlaybackBarrage(raw));
      playbackBarrageLoaded.set(true);
    }).catch(() => {
      if (cancelled) return;
      playbackBarrage.set([]);
      playbackBarrageFailed.set(true);
      showToast("弹幕加载失败");
    });
    return () => { cancelled = true; };
  });

  effect(() => {
    if (props.kind !== "playback" || (props.barrageUrl ?? "") === "") return;
    if (!webViewLoaded() || !webViewRef) return;
    const payload = {
      available: true,
      entries: playbackBarrage(),
      loaded: playbackBarrageLoaded(),
      failed: playbackBarrageFailed(),
      online: props.onlineNum ?? 0,
      startTimeMs: props.startTimeMs ?? 0,
    };
    const script = `if(typeof window.__setPlaybackDanmaku==="function")window.__setPlaybackDanmaku(${JSON.stringify(payload).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")})`;
    void webViewRef.evaluate(script).catch(() => {
      // WebView 尚未就绪或正在换页：下一次 onLoad 会重新推送。
    });
  });

  // B 站弹幕房间匹配（公演）：直播中/轮播都接受，退避重试覆盖开播瞬间标题未改。
  // 一场只报一条终态；attempt 只在命中/中断时带（跑满恒等于上限）。
  effect(() => {
    if (props.kind !== "live" || props.source !== "open" || !props.bilibiliHint) return;
    if (liveEnded()) return;
    let stopped = false;
    let attempt = 0;
    let timer: number | undefined;
    let started = false;
    let reported = false;
    let lastAttemptErrored = false;
    const delays = [0, 8_000, 16_000, 32_000, 48_000];
    function report(result: "ok" | "none" | "error" | "abort", attemptNo?: number) {
      if (reported) return;
      reported = true;
      trackEvent("danmaku:room", attemptNo === undefined ? { result } : { result, attempt: attemptNo }, FLOAT_PAGE);
    }
    function stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (started) report("abort", attempt);
    }
    const run = async () => {
      timer = undefined;
      if (stopped || liveEnded()) {
        stop();
        return;
      }
      attempt += 1;
      started = true;
      lastAttemptErrored = false;
      try {
        const infos = await props.store.bilibili.roomInfos(attempt > 1);
        if (stopped || liveEnded()) {
          stop();
          return;
        }
        const matched = pickBilibiliRoom(infos, props.bilibiliHint!);
        if (matched !== undefined) {
          matchedDanmakuRoom.set(matched);
          danmakuRoomExhausted.set(false);
          report("ok", attempt);
          stop();
          return;
        }
      } catch {
        lastAttemptErrored = true;
      }
      if (stopped) return;
      if (attempt >= delays.length) {
        danmakuRoomExhausted.set(true);
        report(lastAttemptErrored ? "error" : "none");
        stop();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        if (!stopped) void run();
      }, delays[attempt]);
    };
    void run();
    return () => {
      stop();
    };
  });

  // B 站直播弹幕会话：同一房间多窗口复用连接，按窗口订阅者轮询队列。
  effect(() => {
    const room = danmakuRoomId();
    if (props.kind !== "live" || room === undefined || liveEnded() || loadFailureKind() !== null) return;
    const subscriber = props.windowId;
    let cancelled = false;
    let pollTimer: number | undefined;
    const start = async () => {
      const ok = await props.store.bilibili.danmakuStart(room, subscriber);
      if (cancelled) {
        if (ok) props.store.bilibili.danmakuStop(room, subscriber);
        return;
      }
      if (!ok) {
        trackConnect("bili", "fail");
        showToast("B 站弹幕暂时连不上，不影响直播播放");
        return;
      }
      trackConnect("bili", "ok");
      pollTimer = setInterval(() => {
        if (cancelled) return;
        const batch = props.store.bilibili.danmakuPoll(room, subscriber);
        if (batch.items.length === 0) return;
        const now = Date.now();
        let next = bubbles();
        for (let index = 0; index < batch.items.length; index++) {
          const item = batch.items[index];
          const emots = item.emots && item.emots.length > 0
            ? Object.fromEntries(item.emots.map((emote) => [
              emote.name,
              { url: emote.url, width: emote.width, height: emote.height },
            ]))
            : undefined;
          next = appendLiveBubble(next, {
            id: `bili-${room}-${now}-${index}-${Math.random().toString(36).slice(2)}`,
            kind: "barrage",
            text: item.text,
            nick: item.username,
            userId: item.userId === undefined || item.userId === null ? "" : String(item.userId),
            emots,
            expiresAt: now + 6000,
          });
        }
        bubbles.set(next);
      }, 200);
    };
    void start();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) clearInterval(pollTimer);
      props.store.bilibili.danmakuStop(room, subscriber);
    };
  });

  // 气泡层时钟：没有口袋聊天室时（B 站弹幕 / 公演）也要驱动过期回收。
  effect(() => {
    if (props.kind !== "live" || liveEnded()) return;
    const timer = setInterval(() => bubbleNow.set(Date.now()), 250);
    return () => clearInterval(timer);
  });

  // 公演匹配不到 B 站直播间时在控制条上说明“暂无弹幕”。
  effect(() => {
    if (props.source !== "open" || !props.bilibiliHint) return;
    if (!webViewLoaded() || !webViewRef) return;
    const missing = danmakuRoomExhausted() && matchedDanmakuRoom() === undefined && !liveEnded();
    const script = `if(typeof window.__setDanmakuHint==="function")window.__setDanmakuHint(${JSON.stringify(missing ? "暂无弹幕" : "")},${missing ? "true" : "false"});`;
    void webViewRef.evaluate(script).catch(() => {
      // WebView 尚未就绪：下一次 onLoad 会重新同步。
    });
  });

  // Windows 浮窗把任务按钮画进 WebView，与旋转控件同一行；状态变化时同步高亮、禁用与显隐。
  effect(() => {
    if (!flowHostOverlays || !webViewLoaded() || !webViewRef) return;
    if (props.kind === "playback") {
      const task = downloadTask();
      const active = downloadActive();
      const disabled = task?.state === "stopping";
      const visible = !ended() && !liveLoadFailed();
      const label = active ? "取消下载" : "下载";
      const script = `if(typeof window.__setFloatTask==="function")window.__setFloatTask(${active},${disabled},${visible},${JSON.stringify(label)});`;
      void webViewRef.evaluate(script).catch(() => {});
      return;
    }
    if (props.kind === "live" && props.source !== "bilibili") {
      const active = recordingActive();
      const disabled = recordingBlocked();
      const visible = !ended() && !liveLoadFailed();
      const label = active ? "结束录制" : "录制";
      const script = `if(typeof window.__setFloatTask==="function")window.__setFloatTask(${active},${disabled},${visible},${JSON.stringify(label)});`;
      void webViewRef.evaluate(script).catch(() => {});
    }
  });

  function acceptMessage(raw: string) {
    if (props.kind === "live" && liveEnded()) return;
    const parsed = parsePlayerMessage(raw);
    if (parsed.ok && parsed.message.kind === "live-quality") {
      if (props.kind === "live") void switchBilibiliQuality(parsed.message.qn);
      return;
    }
    if (parsed.ok && parsed.message.kind === "exhausted") {
      if (props.kind === "live") {
        const message = parsed.message.message;
        trackEvent("player:error", {
          type: "live",
          network: /network|timeout|连接|fetch|abort/i.test(message) ? "net" : "other",
          starName: props.anchor,
          liveId: props.liveId,
        }, FLOAT_PAGE);
        void handleLiveExhausted();
      }
      return;
    }
    if (props.kind === "live" && loadFailureKind() !== null) return;
    if (parsed.ok) {
      const message = parsed.message;
      if (message.kind === "float-task") {
        if (message.task === "download" && props.kind === "playback") void toggleFloatDownload();
        else if (message.task === "record" && props.kind === "live") toggleFloatRecording();
        return;
      }
      if (message.kind === "danmaku-mode") {
        trackEvent("danmaku:mode", undefined, FLOAT_PAGE);
        return;
      }
      if (message.kind === "danmaku-placement") {
        trackEvent("danmaku:placement", { placement: message.placement }, FLOAT_PAGE);
        return;
      }
      if (message.kind === "ready" && props.kind === "playback" && !playbackTracked) {
        playbackTracked = true;
        markPlayDurationStarted(playDurationId);
        trackEvent("playback:play", {
          title: props.anchor,
          media: props.liveType !== 1 ? "radio" : "video",
          source: props.source === "open" ? "open" : "user",
        }, FLOAT_PAGE);
      }
      if (message.kind === "playing") {
        if (props.kind === "live" && !livePlayTracked) {
          livePlayTracked = true;
          liveStallCount = 0;
          markPlayDurationStarted(playDurationId);
          trackEvent("live:play", {
            starName: props.anchor,
            media: props.liveType !== 1 ? "radio" : "video",
            source: props.source === "open" ? "open" : props.source === "bilibili" ? "bilibili" : "user",
          }, FLOAT_PAGE);
        }
        if (props.kind === "playback" && !playbackTracked) {
          playbackTracked = true;
          markPlayDurationStarted(playDurationId);
          trackEvent("playback:play", {
            title: props.anchor,
            media: props.liveType !== 1 ? "radio" : "video",
            source: props.source === "open" ? "open" : "user",
          }, FLOAT_PAGE);
        }
      }
      if (message.kind === "reconnecting") {
        if (props.kind === "live") {
          if (/长时间无画面推进/.test(message.message)) {
            trackEvent("live:stall", {
              starName: props.anchor,
              phase: liveStallCount === 0 ? "first" : "after-rebuild",
            }, FLOAT_PAGE);
            liveStallCount += 1;
          } else {
            trackEvent("player:error", {
              type: "live",
              network: /network|timeout|连接|fetch|abort/i.test(message.message) ? "net" : "other",
              starName: props.anchor,
              liveId: props.liveId,
            }, FLOAT_PAGE);
          }
        }
      }
      if (message.kind === "error") {
        if (props.kind === "playback") {
          trackEvent("player:error", { type: "playback", starName: props.anchor, liveId: props.liveId }, FLOAT_PAGE);
        } else {
          trackEvent("player:error", {
            type: "live",
            network: /network|timeout|连接|fetch|abort/i.test(message.message) ? "net" : "other",
            starName: props.anchor,
            liveId: props.liveId,
          }, FLOAT_PAGE);
        }
      }
      if (message.kind === "fullscreen-request") {
        toggleWindowFullscreen();
        return;
      }
      if (message.kind === "fullscreen") {
        playerFullscreen.set(message.active);
        return;
      }
      if (message.kind === "live-action") {
        applyLiveAction(message.action, message.active);
        return;
      }
      if (message.kind === "meta") {
        videoAspect.set(message.aspect);
        fitToVideoAspect(message.aspect);
        return;
      }
    }
    const previous = state();
    const next = applyLiveFloatEvent(previous, parsed, props.kind);
    state.set(next);
    if (next.playing !== previous.playing) syncLevel(localTopmost(), next.playing);
    syncAwake(next.playing === true);
    if (props.kind === "live" && next.ended && !liveEnded()) {
      enterLiveEnded("error");
    }
  }

  function acceptWebViewError(message: string) {
    if (props.kind === "live" && liveEnded()) return;
    if (props.kind === "live") {
      markLiveLoadFailed("stream");
      return;
    }
    state.set({ status: "浮窗播放器错误", error: message, ended: false, playing: false });
    syncLevel(localTopmost(), false);
    syncAwake(false);
  }

  function toggleTopmost() {
    const nextPreference = nextLiveFloatTopmostPreference(pinned());
    localTopmost.set(nextPreference);
    syncLevel(nextPreference, state().playing);
    showToast(
      nextPreference === "always"
        ? "本窗已置顶 · 始终在最前"
        : "本窗已取消置顶 · 播放时也不置顶",
      "pin",
    );
  }

  async function copyPlaybackUrl() {
    const biliRoom = props.source === "bilibili" ? (bilibiliRoomIdSignal() ?? props.bilibiliRoomId) : undefined;
    const url = props.kind === "live"
      ? (props.source === "bilibili"
        ? (liveEnded() || !biliRoom ? "" : `https://live.bilibili.com/${biliRoom}`)
        : streamUrl())
      : props.url;
    if (url === "") return;
    try {
      const result = await Clipboard.writeText(url);
      if (result === "failed") showToast("复制失败，请重试", "link");
      else showToast("播放地址已复制", "link");
    } catch {
      showToast("复制失败，请重试", "link");
    }
  }

  function minimizeWindow() {
    win.minimize();
  }

  function toggleMaximize() {
    if (isMaximized()) win.setMode("normal");
    else win.setMode("maximized");
  }

  function toggleWindowFullscreen() {
    if (isFullScreen()) {
      win.setMode(fullscreenReturnMode);
    } else {
      fullscreenReturnMode = isMaximized() ? "maximized" : "normal";
      win.setMode("fullScreen");
    }
  }

  const kindLabel = (): string => (props.kind === "playback" ? "回放" : "直播");
  const headerButtonStyle = { width: 24, height: 22, borderRadius: 6, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: "transparent" as const };

  return (
    <View class="flex-1" style={{ position: "relative", overflow: "hidden", backgroundColor: "#09090b" }}>
      <If when={!isFullScreen() && !playerFullscreen()}>
        <TitleBar
          class="flex-row items-center"
          style={{
            height: barHeight(),
            gap: barHeight() >= 36 ? 9 : 6,
            paddingLeft: 6,
            paddingRight: 0,
            flexShrink: 0,
            overflow: "hidden",
            backgroundColor: "#f6f3fe",
            backgroundImage: "linear-gradient(90deg, #f6f3fe, #f0edfc)",
            borderBottomWidth: 1,
            borderBottomColor: "rgba(116,103,199,0.14)",
          }}
        >
          <Button
            accessibilityLabel="live-float-topmost-toggle"
            onPress={toggleTopmost}
            onMouseEnter={() => headerHover.set("pin")}
            onMouseLeave={() => releaseHeaderHover("pin")}
            class="items-center justify-center"
            style={{
              width: barPinSize(),
              height: barPinSize(),
              flexShrink: 0,
              borderRadius: 6,
              backgroundColor: pinned()
                ? (isHeaderHover("pin") ? "rgba(116,103,199,0.24)" : "rgba(116,103,199,0.16)")
                : (isHeaderHover("pin") ? "rgba(116,103,199,0.10)" : "transparent"),
            }}
          >
            <Image
              src={UI_ICONS.pin}
              style={{
                width: barIconSize(),
                height: barIconSize(),
                tintColor: pinned() || isHeaderHover("pin") ? "#564aa6" : "#5b5470",
              }}
            />
          </Button>

          <Button
            accessibilityLabel="live-float-kind"
            onPress={() => { void copyPlaybackUrl(); }}
            onMouseEnter={() => headerHover.set("kind")}
            onMouseLeave={() => releaseHeaderHover("kind")}
            class="flex-row items-center justify-center"
            style={{
              flexShrink: 0,
              paddingLeft: barHeight() >= 36 ? 9 : 7,
              paddingRight: barHeight() >= 36 ? 9 : 7,
              paddingTop: 2,
              paddingBottom: 2,
              borderRadius: 999,
              backgroundColor: props.kind === "playback" ? "#7467c7" : (isHeaderHover("kind") ? "#f2566d" : "#f43f5e"),
              backgroundImage: props.kind === "playback" ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
            }}
          >
            <View style={{ width: 22, height: 14, alignItems: "center", justifyContent: "center" }}>
              <If when={isHeaderHover("kind")}>
                <Image src={UI_ICONS.link} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
              </If>
              <If when={!isHeaderHover("kind")}>
                <Text style={{ fontSize: barHeight() >= 36 ? 11 : 10, fontWeight: 600, lineHeight: 14, color: "#ffffff" }}>
                  {props.kind === "playback" ? "回放" : "直播"}
                </Text>
              </If>
            </View>
          </Button>

          <If when={props.avatar !== ""}>
            <Image
              src={props.avatar}
              style={{
                width: barAvatarSize(),
                height: barAvatarSize(),
                flexShrink: 0,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: "rgba(116,103,199,0.18)",
                objectFit: "cover",
              }}
              onError={() => undefined}
            />
          </If>

          <View class="flex-1 min-w-0">
            <Text
              style={{
                fontSize: barHeight() >= 36 ? 13.5 : 12.5,
                fontWeight: 600,
                lineHeight: 18,
                color: "#1a1629",
                overflow: "hidden",
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {props.anchor !== "" ? `${props.anchor}: ${props.title}` : props.title}
            </Text>
          </View>

          <If when={watchMs() >= 1000 && barHeight() >= 34}>
            <Text
              testID="live-float-watch-duration"
              style={{
                flexShrink: 0,
                fontSize: 10.5,
                lineHeight: 14,
                color: "#68617c",
                paddingLeft: 2,
              }}
            >
              {`已观看 ${formatWatchDuration(watchMs())}`}
            </Text>
          </If>

          <View class="flex-row items-center" style={{ height: barHeight(), flexShrink: 0 }}>
            <Button
              accessibilityLabel="float-live-minimize"
              onPress={minimizeWindow}
              onMouseEnter={() => headerHover.set("min")}
              onMouseLeave={() => releaseHeaderHover("min")}
              class="items-center justify-center"
              style={{ width: barActionWidth(), height: barHeight(), borderRadius: 0, backgroundColor: isHeaderHover("min") ? "rgba(116,103,199,0.10)" : "transparent" }}
            >
              <Image src={UI_ICONS.minus} style={{ width: barIconSize(), height: barIconSize(), tintColor: isHeaderHover("min") ? "#564aa6" : "#4b4560" }} />
            </Button>
            <Button
              accessibilityLabel="float-live-maximize"
              onPress={toggleMaximize}
              onMouseEnter={() => headerHover.set("max")}
              onMouseLeave={() => releaseHeaderHover("max")}
              class="items-center justify-center"
              style={{ width: barActionWidth(), height: barHeight(), borderRadius: 0, backgroundColor: isHeaderHover("max") ? "rgba(116,103,199,0.10)" : "transparent" }}
            >
              <Image src={isMaximized() ? UI_ICONS.restore : UI_ICONS.maximize} style={{ width: barIconSize(), height: barIconSize(), tintColor: isHeaderHover("max") ? "#564aa6" : "#4b4560" }} />
            </Button>
            <Button
              accessibilityLabel="float-live-close"
              onPress={closeFloatWindow}
              onMouseEnter={() => headerHover.set("close")}
              onMouseLeave={() => releaseHeaderHover("close")}
              class="items-center justify-center"
              style={{ width: barActionWidth(), height: barHeight(), borderRadius: 0, backgroundColor: isHeaderHover("close") ? "#dc2626" : "transparent" }}
            >
              <Image src={UI_ICONS.close} style={{ width: barIconSize(), height: barIconSize(), tintColor: isHeaderHover("close") ? "#ffffff" : "#4b4560" }} />
            </Button>
          </View>
        </TitleBar>
      </If>
      <If when={!playerFullscreen() && showFloatOverlay()}>
        <View style={flowHostOverlays ? { flexShrink: 0, gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 4, pointerEvents: "none" } : { position: "absolute", top: barHeight() + 8, left: 10, right: 10, zIndex: 14, gap: 6, pointerEvents: "none" }}>
          <If when={state().error !== ""}>
            <View class="rounded-lg" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, backgroundColor: "rgba(58,23,36,0.94)", borderWidth: 1, borderColor: "rgba(253,164,175,0.28)" }}>
              <Text testID="live-float-error" style={{ fontSize: 10.5, lineHeight: 15, color: "#fecdd3" }}>{state().error}</Text>
            </View>
          </If>
        </View>
      </If>
      <If when={!flowHostOverlays && !ended() && !liveLoadFailed()}>
        <View
          class="flex-row items-center"
          style={flowHostOverlays
            ? { flexShrink: 0, width: "100%", flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 4, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 4, pointerEvents: "box-none" }
            : {
              position: "absolute",
              right: 10,
              top: (isFullScreen() ? 0 : barHeight()) + liveInset() + Math.max(0, (liveFp(28, 44.8) - 32) / 2),
              zIndex: 30,
              gap: 4,
              pointerEvents: "box-none",
            }}
        >
          <If when={props.kind === "live" && props.source !== "bilibili"}>
            <FloatTaskActionButton
              tone="record"
              icon={UI_ICONS.camera}
              active={recordingActive()}
              disabled={recordingBlocked()}
              label={recordingActive() ? "结束录制" : "录制"}
              onPress={toggleFloatRecording}
            />
          </If>
          <If when={props.kind === "playback"}>
            <FloatTaskActionButton
              tone="download"
              icon={UI_ICONS.download}
              active={downloadActive()}
              disabled={downloadTask()?.state === "stopping"}
              label={downloadActive() ? "取消下载" : "下载"}
              onPress={() => { void toggleFloatDownload(); }}
            />
          </If>
        </View>
      </If>
      <View class="flex-1 min-h-0">
        <If when={!(props.kind === "live" && (liveEnded() || (flowHostOverlays && (ended() || loadFailureKind() !== null))))}>
          <WebView
            ref={(node) => { webViewRef = node; if (node) webViewMounted.set(true); }}
            html={props.kind === "playback"
              ? buildVodPlayerHtml(
                props.url,
                props.title,
                props.cover,
                props.liveType,
                props.carouselUrls,
                props.carouselIntervalMs,
                false,
                {
                  available: (props.barrageUrl ?? "") !== "",
                  entries: [],
                  loaded: false,
                  failed: false,
                  online: props.onlineNum ?? 0,
                  startTimeMs: props.startTimeMs ?? 0,
                },
                runtimeBaseUrl,
                flowHostOverlays ? "download" : undefined,
              )
              : buildLivePlayerHtml(
                streamUrl(),
                props.title,
                props.cover,
                props.liveType,
                props.carouselUrls,
                props.carouselIntervalMs,
                false,
                {
                  chatroom: initialChatroomAvailable,
                  danmaku: initialChatroomAvailable || props.source === "open" || props.source === "bilibili",
                  startTimeMs: props.startTimeMs ?? 0,
                  onlineNum: props.onlineNum ?? 0,
                  danmakuPlacement: initialDanmakuPlacement,
                  streamSourceLabel: streamSourceLabel(),
                  streamSourceKind: streamSource(),
                  qualityLabel: streamQualityLabel(),
                  qualityOptions: streamSource() === "bilibili" ? bilibiliQualitiesSignal() : [],
                  qualityPreferredQn: preferredBilibiliQn(),
                  qualityMaxQn: bilibiliMaxQnSignal() ?? null,
                },
                runtimeBaseUrl,
                flowHostOverlays && props.source !== "bilibili" ? "record" : undefined,
              )}
            baseUrl={playerBaseUrl(props.kind === "playback" ? "vod" : "live")}
            style={{ width: "100%", height: "100%" }}
            onLoad={() => { webViewLoaded.set(true); }}
            onMessage={(event) => acceptMessage(event.data)}
            onError={(event) => acceptWebViewError(event.message)}
          />
        </If>
      </View>
      <If when={props.kind === "live" && ended() && !playerFullscreen()}>
        <View
          class="items-center justify-center"
          testID="live-float-ended-card"
          style={flowHostOverlays
            ? { flex: 1, minHeight: 0, width: "100%", alignItems: "center", justifyContent: "center", paddingLeft: 18, paddingRight: 18, paddingTop: 18, paddingBottom: 18, backgroundColor: "rgba(12,9,24,0.58)" }
            : { position: "absolute", left: 0, right: 0, top: isFullScreen() ? 0 : barHeight(), bottom: 0, zIndex: 26, paddingLeft: 18, paddingRight: 18, backgroundColor: "rgba(12,9,24,0.58)" }}
        >
          <View
            class="items-center"
            style={{ width: "100%", maxWidth: 320, gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 18, borderRadius: 18, backgroundColor: "rgba(22,18,38,0.92)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)", boxShadow: [{ x: 0, y: 14, blur: 36, spread: -12, color: "rgba(0,0,0,0.72)" }] }}
          >
            <Text style={{ fontSize: 18, fontWeight: 700, lineHeight: 24, color: "#ffffff", textAlign: "center" }}>直播已结束</Text>
            <Text testID="live-float-ended-name" style={{ maxWidth: "100%", fontSize: 14, lineHeight: 20, color: "rgba(255,255,255,0.86)", textAlign: "center", numberOfLines: 2 }}>
              {endName()}
            </Text>
            <View class="flex-row flex-wrap items-center justify-center" style={{ gap: 6 }}>
              <Text testID="live-float-ended-watch" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.10)", fontSize: 13, lineHeight: 18, color: "#ffffff" }}>
                {`时长 ${endDurationText()}`}
              </Text>
              <If when={endOnline() > 0}>
                <Text testID="live-float-ended-online" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.10)", fontSize: 13, lineHeight: 18, color: "#ffffff" }}>
                  {`总观看 ${formatOnlineCount(endOnline())}`}
                </Text>
              </If>
              <If when={endGift() > 0}>
                <Text testID="live-float-ended-gift" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.10)", fontSize: 13, lineHeight: 18, color: "#ffffff" }}>
                  {`礼物 ${formatOnlineCount(endGift())}`}
                </Text>
              </If>
            </View>
            <If when={endTopUsers().length > 0}>
              <View testID="live-float-ended-tops" style={{ width: "100%", maxWidth: 260, marginTop: 2, gap: 4 }}>
                {endTopUsers().map((item, index) => {
                  const key = endAvatarKey(item.user.userId, index);
                  return (
                    <View class="flex-row items-center" style={{ width: "100%", gap: 8 }}>
                      <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: 24, height: 24, flexShrink: 0, backgroundColor: "rgba(255,255,255,0.12)" }}>
                        <If when={item.user.userAvatar !== "" && !failedEndAvatars().has(key)}>
                          <Image src={item.user.userAvatar} onError={() => markEndAvatarFailed(key)} style={{ width: 24, height: 24, objectFit: "cover" }} />
                        </If>
                        <If when={item.user.userAvatar === "" || failedEndAvatars().has(key)}>
                          <Text style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.8)" }}>{(item.user.userName || "神").slice(0, 1)}</Text>
                        </If>
                      </View>
                      <Text style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18, color: "rgba(255,255,255,0.9)", numberOfLines: 1, textAlign: "left" }}>
                        {item.user.userName || "神秘用户"}
                      </Text>
                      <Text style={{ flexShrink: 0, fontSize: 13, fontWeight: 600, lineHeight: 18, color: "#f7ba2a" }}>
                        {formatLiveMoney(item.money)}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </If>
            <Text style={{ fontSize: 11, lineHeight: 16, color: "#8e87a3", textAlign: "center" }}>
              本场直播已结束，浮窗会保持打开
            </Text>
            <Button
              testID="live-float-ended-close"
              accessibilityLabel="live-float-ended-close"
              onPress={closeFloatWindow}
              onMouseEnter={() => headerHover.set("end-close")}
              onMouseLeave={() => releaseHeaderHover("end-close")}
              class="items-center justify-center"
              style={{ marginTop: 4, height: 36, paddingLeft: 22, paddingRight: 22, borderRadius: 999, backgroundColor: isHeaderHover("end-close") ? "#8a7ed6" : "#7467c7" }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>关闭浮窗</Text>
            </Button>
          </View>
        </View>
      </If>
      <If when={props.kind === "live" && loadFailureKind() !== null && !liveEnded() && !playerFullscreen()}>
        <View
          class="items-center justify-center"
          testID="live-float-load-failed"
          style={flowHostOverlays
            ? { flex: 1, minHeight: 0, width: "100%", alignItems: "center", justifyContent: "center", paddingLeft: 18, paddingRight: 18, paddingTop: 18, paddingBottom: 18, backgroundColor: "rgba(12,9,24,0.78)" }
            : { position: "absolute", left: 0, right: 0, top: isFullScreen() ? 0 : barHeight(), bottom: 0, zIndex: 27, paddingLeft: 18, paddingRight: 18, backgroundColor: "rgba(12,9,24,0.78)" }}
        >
          <View
            class="items-center"
            style={{ width: "100%", maxWidth: 300, gap: 9, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 18, borderRadius: 18, backgroundColor: "rgba(22,18,38,0.92)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)", boxShadow: [{ x: 0, y: 14, blur: 36, spread: -12, color: "rgba(0,0,0,0.72)" }] }}
          >
            <Text testID="live-float-load-failed-title" style={{ fontSize: 17, fontWeight: 700, lineHeight: 23, color: "#ffffff", textAlign: "center" }}>
              {loadFailureView()?.title ?? "直播暂时无法加载"}
            </Text>
            <If when={(props.anchor || props.title) !== ""}>
              <Text style={{ maxWidth: "100%", fontSize: 13, lineHeight: 19, color: "rgba(255,255,255,0.82)", textAlign: "center", numberOfLines: 2 }}>
                {props.anchor || props.title}
              </Text>
            </If>
            <Text testID="live-float-load-failed-hint" style={{ fontSize: 12, lineHeight: 19, color: "rgba(255,255,255,0.55)", textAlign: "center" }}>
              {loadFailureView()?.hint ?? ""}
            </Text>
            <Button
              testID="live-float-load-failed-retry"
              accessibilityLabel="live-float-load-failed-retry"
              onPress={() => { void retryLiveAfterFailure(); }}
              onMouseEnter={() => headerHover.set("failed-retry")}
              onMouseLeave={() => releaseHeaderHover("failed-retry")}
              class="items-center justify-center"
              style={{ marginTop: 2, height: 34, paddingLeft: 22, paddingRight: 22, borderRadius: 999, backgroundColor: headerHover() === "failed-retry" ? "#8a7ed6" : "#7467c7" }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>{loadFailureView()?.action ?? "重试"}</Text>
            </Button>
          </View>
        </View>
      </If>
      <If when={props.kind === "live" && !playerFullscreen() && !ended() && !liveLoadFailed() && danmakuVisible() && (chatroomId() !== "" || danmakuRoomId() !== undefined)}>
        <View
          testID="live-float-danmaku-layer"
          style={danmakuLayerStyle()}
        >
          {activeLiveBubbles(bubbles(), bubbleNow()).map((bubble, index) => (
            <LiveDanmakuBubble
              bubble={bubble}
              index={index}
              fontSize={liveDanmakuLayout().fontSize}
              compact={windowWidth() < 420}
              plain={liveDanmakuLayout().floating}
              failedEmotes={failedEmoteKeys()}
              onEmoteError={markEmoteFailed}
            />
          ))}
        </View>
      </If>
      <If when={props.kind === "live" && !playerFullscreen() && !ended() && !liveLoadFailed() && rankVisible() && rankUsers().length > 0}>
        <View style={rankPositionStyle()}>
          <If when={!rankExpanded()}>
            <Button
              testID="live-float-rank-toggle"
              accessibilityLabel="展开互动榜"
              onPress={toggleRankExpanded}
              class="flex-row items-center"
              style={{
                maxWidth: liveFp(232, 288),
                gap: liveFp(4, 6),
                paddingLeft: liveFp(8, 11),
                paddingRight: liveFp(8, 11),
                paddingTop: liveFp(4, 7),
                paddingBottom: liveFp(4, 7),
                borderRadius: liveFp(9, 13),
                backgroundColor: "rgba(0,0,0,0.72)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.10)",
              }}
              hoverStyle={{ backgroundColor: "rgba(0,0,0,0.80)", borderColor: "rgba(247,186,42,0.36)" }}
            >
              <Image
                src={UI_ICONS.dockElections}
                style={{ width: Math.round(liveFp(16, 20)), height: Math.round(liveFp(16, 20)), flexShrink: 0, tintColor: "#f7ba2a" }}
              />
              <View class="flex-row items-center" style={{ flexShrink: 0 }}>
                {rankUsers().slice(0, 3).map((user, index) => (
                  <View
                    class="items-center justify-center rounded-full overflow-hidden"
                    style={{
                      width: Math.round(liveFp(18, 24)),
                      height: Math.round(liveFp(18, 24)),
                      marginLeft: index === 0 ? 0 : -Math.round(liveFp(6, 8)),
                      backgroundColor: "rgba(255,255,255,0.12)",
                      borderWidth: 2,
                      borderColor: "rgba(0,0,0,0.78)",
                    }}
                  >
                    {user.avatar !== "" && !failedRankAvatars().has(rankAvatarKey(user, index))
                      ? <Image src={user.avatar} onError={() => markRankAvatarFailed(rankAvatarKey(user, index))} style={{ width: Math.round(liveFp(18, 24)), height: Math.round(liveFp(18, 24)), objectFit: "cover" }} />
                      : <Text style={{ fontSize: Math.round(liveFontSm()), fontWeight: 600, color: "rgba(255,255,255,0.8)" }}>{(user.userName || "神").slice(0, 1)}</Text>}
                  </View>
                ))}
              </View>
              <If when={rankAllMoney() > 0}>
                <Text
                  testID="live-float-rank-money"
                  style={{ flexShrink: 0, fontSize: Math.round(liveFontSm()), fontWeight: 600, lineHeight: Math.round(liveFontSm() * 1.35), color: "#f7ba2a" }}
                >
                  {formatLiveMoney(rankAllMoney())}
                </Text>
              </If>
            </Button>
          </If>
          <If when={rankExpanded()}>
            <View
              testID="live-float-rank-panel"
              style={{
                minWidth: liveFp(118, 148),
                maxWidth: liveFp(232, 288),
                width: liveFp(196, 248),
                maxHeight: Math.max(140, Math.round(windowHeight() * 0.45)),
                paddingTop: liveFp(7, 12),
                paddingBottom: liveFp(7, 12),
                paddingLeft: liveFp(8, 14),
                paddingRight: liveFp(8, 14),
                borderRadius: liveFp(9, 13),
                backgroundColor: "rgba(0,0,0,0.72)",
              }}
            >
              <Button
                accessibilityLabel="收起互动榜"
                onPress={toggleRankExpanded}
                onMouseEnter={() => rankTitleHover.set(true)}
                onMouseLeave={() => rankTitleHover.set(false)}
                class="flex-row items-center"
                style={{
                  width: "100%",
                  gap: liveFp(3, 7),
                  paddingLeft: 0,
                  paddingRight: 0,
                  paddingTop: 0,
                  paddingBottom: liveFp(5, 8),
                  marginBottom: liveFp(3, 6),
                  borderBottomWidth: 1,
                  borderBottomColor: rankTitleHover() ? "rgba(247,186,42,0.42)" : "rgba(255,255,255,0.14)",
                  backgroundColor: "transparent",
                }}
              >
                <Image
                  src={UI_ICONS.dockElections}
                  style={{ width: Math.round(liveFp(16, 20)), height: Math.round(liveFp(16, 20)), flexShrink: 0, tintColor: "#f7ba2a" }}
                />
                <Text
                  style={{ flexShrink: 0, fontSize: Math.round(liveFp(11, 13.5)), fontWeight: 600, lineHeight: Math.round(liveFp(11, 13.5) * 1.35), color: rankTitleHover() ? "#ffd166" : "#f7ba2a" }}
                >
                  互动榜
                </Text>
                <View class="flex-row items-center" style={{ marginLeft: "auto", flexShrink: 0, gap: liveFp(3, 7) }}>
                  <If when={rankAllMoney() > 0}>
                    <Text style={{ fontSize: Math.round(liveFontSm()), fontWeight: 600, lineHeight: Math.round(liveFontSm() * 1.35), color: "#f7ba2a" }}>
                      {`礼物 ${formatLiveMoney(rankAllMoney())}`}
                    </Text>
                  </If>
                  <Image
                    src={UI_ICONS.arrowDown}
                    style={{ width: Math.round(liveFp(12, 16)), height: Math.round(liveFp(12, 16)), flexShrink: 0, tintColor: rankTitleHover() ? "#ffffff" : "rgba(255,255,255,0.68)", transform: [{ rotate: "180deg" }] }}
                  />
                </View>
              </Button>
              <Scroll
                class="min-h-0"
                style={{
                  width: "100%",
                  maxHeight: Math.max(80, Math.round(windowHeight() * 0.45) - Math.round(liveFp(58, 84))),
                }}
              >
                <View style={{ width: "100%", gap: 0 }}>
                  {rankUsers().slice(0, 10).map((user, index) => (
                    <View
                      testID={`live-float-rank-${index}`}
                      class="flex-row items-center"
                      style={{
                        gap: liveFp(5, 8),
                        paddingTop: liveFp(1.5, 3),
                        paddingBottom: liveFp(1.5, 3),
                      }}
                    >
                      <Text
                        style={{
                          flexShrink: 0,
                          minWidth: Math.round(liveFp(11, 13.5) * 1.35),
                          fontSize: Math.round(liveFp(11, 13.5)),
                          fontWeight: index < 3 ? 600 : 400,
                          lineHeight: Math.round(liveFp(11, 13.5) * 1.4),
                          color: index < 3 ? "#f7ba2a" : "#ffffff",
                          textAlign: "center",
                          opacity: index < 3 ? 1 : 0.7,
                        }}
                      >
                        {index + 1}
                      </Text>
                      <View
                        class="items-center justify-center rounded-full overflow-hidden"
                        style={{
                          width: Math.round(liveFp(18, 24)),
                          height: Math.round(liveFp(18, 24)),
                          flexShrink: 0,
                          backgroundColor: "rgba(255,255,255,0.12)",
                        }}
                      >
                        {user.avatar !== "" && !failedRankAvatars().has(rankAvatarKey(user, index))
                          ? <Image src={user.avatar} onError={() => markRankAvatarFailed(rankAvatarKey(user, index))} style={{ width: Math.round(liveFp(18, 24)), height: Math.round(liveFp(18, 24)), objectFit: "cover" }} />
                          : <Text style={{ fontSize: Math.round(liveFontSm()), fontWeight: 600, color: "rgba(255,255,255,0.8)" }}>{(user.userName || "神").slice(0, 1)}</Text>}
                      </View>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          numberOfLines: 1,
                          overflow: "hidden",
                                        textOverflow: "ellipsis",
                          fontSize: Math.round(liveFp(11, 13.5)),
                          fontWeight: 400,
                          lineHeight: Math.round(liveFp(11, 13.5) * 1.4),
                          color: "#ffffff",
                        }}
                      >
                        {user.userName || "神秘用户"}
                      </Text>
                      <If when={(user.level !== undefined && user.level > 0) || (user.money !== undefined && user.money > 0)}>
                        <View class="flex-row items-center" style={{ flexShrink: 0, gap: liveFp(3, 7) }}>
                          <If when={user.level !== undefined && user.level > 0}>
                            <View class="items-center justify-center" style={{ minWidth: Math.round(liveFontSm() * 3.2), paddingLeft: 5, paddingRight: 5, borderRadius: 999, backgroundColor: "#7467c7", backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)" }}>
                              <Text style={{ fontSize: Math.round(liveFontSm()), fontWeight: 600, lineHeight: Math.round(liveFontSm() * 1.5), color: "#ffffff", textAlign: "center" }}>
                                {`Lv.${user.level}`}
                              </Text>
                            </View>
                          </If>
                          <If when={user.money !== undefined && user.money > 0}>
                            <Text style={{ minWidth: Math.round(liveFontSm() * 3.1), fontSize: Math.round(liveFontSm()), fontWeight: 600, lineHeight: Math.round(liveFontSm() * 1.36), color: "#f7ba2a", textAlign: "right" }}>
                              {formatLiveMoney(user.money ?? 0)}
                            </Text>
                          </If>
                        </View>
                      </If>
                    </View>
                  ))}
                </View>
              </Scroll>
            </View>
          </If>
        </View>
      </If>
      <If when={props.kind === "live" && !playerFullscreen() && !ended() && !liveLoadFailed() && chatroomId() !== ""}>
        <View
          style={flowHostOverlays
            ? { flexShrink: 0, width: "100%", alignItems: "center", gap: 5, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 6, pointerEvents: "box-none" }
            : { position: "absolute", left: 0, right: 0, bottom: liveComposeBottom(), zIndex: 22, alignItems: "center", gap: 5, pointerEvents: "box-none" }}
        >
          <If when={chatProblem() !== "" || chatNotice() !== ""}>
            <View
              testID="live-float-chat-notice"
              class="flex-row items-center"
              style={{
                maxWidth: "90%",
                gap: 6,
                paddingLeft: 10,
                paddingRight: chatProblem() !== "" ? 4 : 10,
                paddingTop: 4,
                paddingBottom: 4,
                borderRadius: 999,
                backgroundColor: "rgba(36,29,56,0.86)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.12)",
                pointerEvents: "auto",
              }}
            >
              <Text style={{ flexShrink: 1, fontSize: 10, lineHeight: 14, color: "#d9d2ec", numberOfLines: 2 }}>
                {chatProblem() !== "" ? chatProblem() : chatNotice()}
              </Text>
              <If when={chatProblem() !== ""}>
                <Button
                  accessibilityLabel="live-float-chat-retry"
                  onPress={() => void startChatSession()}
                  style={{ height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 999, backgroundColor: "rgba(116,103,199,0.55)" }}
                >
                  <Text style={{ fontSize: 10, fontWeight: 600, color: "#ffffff" }}>重试</Text>
                </Button>
              </If>
            </View>
          </If>
          <If when={composeOpen()}>
            <View
              class="flex-row items-center"
              style={{
                width: Math.max(160, Math.min(windowWidth() - 2 * liveInset(), 520)),
                height: Math.round(liveCapsuleButton() + 2 * liveCapsulePad()),
                gap: liveCapsulePad(),
                paddingLeft: liveFp(7, 12),
                paddingRight: liveCapsulePad(),
                borderRadius: 999,
                backgroundColor: "rgba(18,16,28,0.82)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.16)",
                pointerEvents: "auto",
              }}
            >
            <Input
              ref={(node) => { barrageInput = node; }}
              testID="live-float-barrage-input"
              accessibilityLabel="直播弹幕输入"
              value={barrageText()}
              onChange={(event) => barrageText.set(event.value)}
              onCompositionChange={(event) => barrageComposing.set(event.composing)}
              onSubmit={() => void sendBarrage()}
              placeholder={chatConnected() ? "发条弹幕，和大家聊聊" : "互动消息连接中…"}
              maxLength={POCKET_DANMAKU_MAX_LENGTH}
              style={{
                flex: 1,
                minWidth: 0,
                height: Math.round(liveCapsuleButton()),
                paddingLeft: 0,
                paddingRight: 0,
                fontSize: liveFp(11, 13.5),
                color: "#ffffff",
                placeholderColor: "rgba(255,255,255,0.55)",
                backgroundColor: "transparent",
              }}
            />
            <Button
              testID="live-float-barrage-send"
              accessibilityLabel="发送弹幕"
              onPress={() => void sendBarrage()}
              disabled={barrageSending() || barrageText().trim() === ""}
              class="items-center justify-center"
              style={{
                height: Math.round(liveCapsuleButton()),
                paddingLeft: liveFp(9, 14),
                paddingRight: liveFp(9, 14),
                flexShrink: 0,
                borderRadius: 999,
                backgroundColor: "#ec4899",
                opacity: barrageSending() || barrageText().trim() === "" ? 0.45 : 1,
              }}
              hoverStyle={{ backgroundColor: "#f472b6" }}
            >
              <Text style={{ fontSize: liveFontSm(), fontWeight: 600, lineHeight: Math.round(liveFontSm() * 1.35), color: "#ffffff" }}>发送</Text>
            </Button>
            </View>
          </If>
        </View>
      </If>
      <If when={toast() !== ""}>
        <View class="flex-row justify-center" style={flowHostOverlays ? { flexShrink: 0, width: "100%", paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 6, pointerEvents: "none" } : { position: "absolute", left: 0, right: 0, top: barHeight() + 12, zIndex: 40, paddingLeft: 10, paddingRight: 10, pointerEvents: "none" }}>
          <ToastBanner
            text={toast()}
            kind="info"
            icon={toastIcon() === "pin" ? UI_ICONS.pin : toastIcon() === "link" ? UI_ICONS.link : undefined}
          />
        </View>
      </If>
    </View>
  );
}

export interface LiveFloatOpenRequest {
  store: AppStore;
  liveId: string;
  kind: "live" | "playback";
  url: string;
  title: string;
  anchor: string;
  avatar?: string;
  cover?: string;
  liveType?: number;
  liveMode?: number;
  source?: string;
  carouselUrls?: string[];
  carouselIntervalMs?: number;
  startTimeMs?: number;
  onlineNum?: number;
  pocketChatroom?: boolean;
  /** 回放弹幕文件地址；仅在 kind=playback 时使用。 */
  barrageUrl?: string;
  /** 主播 userId；直播禁言/拉黑通知的管理员操作者门控。 */
  ownerUserId?: string;
  /** 公演直播的 B 站房间线索（独立于画面源，用于 B 站弹幕匹配）。 */
  bilibiliHint?: BilibiliRoomHint;
  /** 当前实际播放源：48 官方流 / B 站直播间流。 */
  streamSource?: "pocket" | "bilibili";
  /** 当前 B 站房间号（source=bilibili 固定，source=open 匹配成功时）。 */
  bilibiliRoomId?: number;
  bilibiliQn?: number;
  bilibiliQualities?: BilibiliLiveQuality[];
  bilibiliMaxQn?: number;
}

export interface LiveFloatOpenResult {
  ok: boolean;
  error: string;
}

export interface LiveFloatOpenInput {
  liveId: string;
  kind: "live" | "playback";
  title?: string;
  anchor?: string;
  avatar?: string;
  cover?: string;
  liveType?: number;
  liveMode?: number;
  source?: string;
  startTimeMs?: number;
  onlineNum?: number;
  pocketChatroom?: boolean;
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 从任意页面直接打开直播/回放浮窗，不切换当前主页面。 */
export function openLiveFloatWindow(request: LiveFloatOpenRequest): LiveFloatOpenResult {
  const kind = request.kind;
  const store = request.store;
  const windowId = liveFloatWindowIdFor(request.liveId, kind);
  const alreadyOpen = Window.get(windowId) !== null;
  const openFloatCount = openLiveFloatWindowCount(windows().map((entry) => entry.id), windowId);
  if (!alreadyOpen && openFloatCount >= LIVE_FLOAT_MAX_WINDOWS) {
    return { ok: false, error: `最多同时打开 ${LIVE_FLOAT_MAX_WINDOWS} 个独立播放浮窗，请先关闭一个。` };
  }
  const topmostPreference = (): LiveFloatTopmost => normalizeLiveFloatTopmost(
    store.settingsSnapshot().find((entry) => entry.key === "floatTopmost")?.value,
  );
  const topmost = topmostPreference();
  const initialPinned = resolveLiveFloatTopmost(topmost, null);
  const title = request.title || (kind === "playback" ? "真实回放" : "真实直播");
  const anchor = request.anchor || "主播";
  const avatar = request.avatar || "";
  const cover = request.cover || "";
  const liveType = request.liveType ?? 1;
  const liveMode = request.liveMode ?? 0;
  const carouselUrls = request.carouselUrls ?? [];
  const carouselIntervalMs = request.carouselIntervalMs ?? 5000;
  const kindLabel = kind === "playback" ? "回放" : "直播";

  const mainDisplay = Window.get("main")?.state()?.display
    ?? displays().find((display) => display.primary)
    ?? displays()[0]
    ?? null;
  const workArea = mainDisplay?.visibleBounds;
  const floatWorkArea = workArea
    ? {
      x: workArea.origin.x,
      y: workArea.origin.y,
      width: workArea.size.width,
      height: workArea.size.height,
    }
    : undefined;
  const geometry = liveFloatGeometry(liveType, liveMode, request.source, floatWorkArea);
  const defaultPosition = floatWorkArea
    ? resolveLiveFloatPosition(floatWorkArea, geometry.defaultSize, openFloatCount)
    : "center" as const;
  const initialBarHeight = liveFloatBarHeight(geometry.defaultSize.width);
  try {
    Window.open(
      () => (
        <LiveFloatPlayer
          windowId={windowId}
          url={request.url}
          kind={kind}
          title={title}
          anchor={anchor}
          avatar={avatar}
          cover={cover}
          liveType={liveType}
          carouselUrls={carouselUrls}
          carouselIntervalMs={carouselIntervalMs}
          liveId={request.liveId}
          store={store}
          defaultWidth={geometry.defaultSize.width}
          defaultHeight={geometry.defaultSize.height}
          topmostPreference={topmostPreference}
          pocketChatroom={request.pocketChatroom}
          startTimeMs={request.startTimeMs ?? 0}
          onlineNum={request.onlineNum ?? 0}
          barrageUrl={request.barrageUrl}
          ownerUserId={request.ownerUserId}
          source={request.source}
          bilibiliHint={request.bilibiliHint}
          streamSource={request.streamSource}
          bilibiliRoomId={request.bilibiliRoomId}
          bilibiliQn={request.bilibiliQn}
          bilibiliQualities={request.bilibiliQualities}
          bilibiliMaxQn={request.bilibiliMaxQn}
        />
      ),
      {
        id: windowId,
        title: `Desktop48 · ${title} · 真实${kindLabel}浮窗`,
        defaultSize: geometry.defaultSize,
        minSize: geometry.minSize,
        defaultPosition,
        aspectRatio: null,
        level: initialPinned ? "floating" : "normal",
        titleBar: { style: "hidden", height: initialBarHeight, controls: "app" },
        resizable: true,
        minimizable: true,
        maximizable: true,
      },
    );
    return { ok: true, error: "" };
  } catch (caught) {
    return { ok: false, error: `无法打开独立浮窗：${errorText(caught).replace(/^Error:\s*/, "")}` };
  }
}

/** 打开 B 站关注直播间：先解析 B 站流并登记本地会话，再开独立浮窗。 */
export async function openBilibiliRoomFloat(
  store: AppStore,
  room: BilibiliFollowedRoom,
): Promise<LiveFloatOpenResult> {
  const liveId = `bili-${room.roomId}`;
  // 同一房间的浮窗已存在：聚焦复用，不重建流会话（重建会让旧播放页的 token 失效）。
  const existing = Window.get(liveFloatWindowIdFor(liveId, "live"));
  if (existing) {
    try { existing.focus(); } catch { /* window closing */ }
    return { ok: true, error: "" };
  }
  const openFloatCount = openLiveFloatWindowCount(
    windows().map((entry) => entry.id),
    liveFloatWindowIdFor(liveId, "live"),
  );
  if (openFloatCount >= LIVE_FLOAT_MAX_WINDOWS) {
    return { ok: false, error: `最多同时打开 ${LIVE_FLOAT_MAX_WINDOWS} 个独立播放浮窗，请先关闭一个。` };
  }
  try {
    const result = await store.bilibili.createLiveStream(room.roomId, liveId, false);
    if (!result.ok || !result.session || !result.session.url) {
      return { ok: false, error: result.error?.message || "无法解析 B 站直播流" };
    }
    const opened = openLiveFloatWindow({
      store,
      liveId,
      kind: "live",
      url: result.session.url,
      title: room.title || room.uname || "Bilibili 直播",
      anchor: room.uname || "Bilibili",
      avatar: room.face,
      cover: room.cover || room.face,
      liveType: 1,
      liveMode: 0,
      source: "bilibili",
      streamSource: "bilibili",
      bilibiliRoomId: room.roomId,
      bilibiliQn: result.session.qn ?? undefined,
      bilibiliQualities: normalizeBilibiliQualities(result.session),
      bilibiliMaxQn: result.session.availableMaxQn ?? undefined,
      startTimeMs: Date.now(),
      onlineNum: room.online,
      pocketChatroom: false,
    });
    if (!opened.ok) {
      store.bilibili.stopLiveStream(result.session.liveId || liveId);
    }
    return opened;
  } catch (caught) {
    return { ok: false, error: `无法打开 B 站直播浮窗：${errorText(caught)}` };
  }
}

/** 一次准备详情与播放地址，再直接打开浮窗。 */
export async function openLiveOrPlaybackFloat(
  store: AppStore,
  input: LiveFloatOpenInput,
): Promise<LiveFloatOpenResult> {
  if (!input.liveId) return { ok: false, error: "缺少直播或回放 ID" };
  try {
    if (input.kind === "playback") {
      const bundle = await store.live.prepareReplayBundle(
        input.liveId,
        replayDatePrefix(input.startTimeMs ?? Date.now()),
      );
      if (!bundle.detail.review) return { ok: false, error: "录播回放尚未生成，请稍后重试" };
      if (bundle.error !== "" || bundle.replay.playbackUrl === "") {
        return { ok: false, error: bundle.error || "未获取到录播播放地址" };
      }
      return openLiveFloatWindow({
        store,
        liveId: input.liveId,
        kind: "playback",
        url: bundle.replay.playbackUrl,
        title: bundle.detail.title || input.title || "真实回放",
        anchor: bundle.detail.anchorName || input.anchor || "主播",
        avatar: bundle.detail.avatarUrl || input.avatar || "",
        cover: bundle.detail.coverUrl || input.cover || "",
        liveType: bundle.detail.liveType ?? input.liveType ?? 1,
        liveMode: bundle.detail.liveMode ?? input.liveMode ?? 0,
        source: input.source,
        carouselUrls: bundle.detail.carouselUrls,
        carouselIntervalMs: bundle.detail.carouselIntervalMs,
        startTimeMs: bundle.detail.ctimeMs || input.startTimeMs || 0,
        onlineNum: bundle.detail.onlineNum || input.onlineNum || 0,
        barrageUrl: bundle.detail.barrageUrl,
      });
    }
    let detail;
    let url = "";
    const cachedUrl = store.live.preparedUrl(input.liveId);
    if (cachedUrl && Window.get(liveFloatWindowId(input.liveId)) !== null) {
      detail = await store.live.fetchDetail(input.liveId);
      if (!detail.streamUrlAvailable) {
        return { ok: false, error: "详情未提供受保护流地址（可能尚未开播或已下播）" };
      }
      url = cachedUrl;
    } else {
      const bundle = await store.live.preparePlaybackBundle(input.liveId);
      if (!bundle.detail.streamUrlAvailable) {
        return { ok: false, error: "详情未提供受保护流地址（可能尚未开播或已下播）" };
      }
      if (bundle.error !== "" || bundle.playback.localUrl === "") {
        return { ok: false, error: bundle.error || "本地播放会话准备失败" };
      }
      store.live.rememberPreparedUrl(input.liveId, bundle.playback.localUrl);
      detail = bundle.detail;
      url = bundle.playback.localUrl;
    }
    return openLiveFloatWindow({
      store,
      liveId: input.liveId,
      kind: "live",
      url,
      title: detail.title || input.title || "真实直播",
      anchor: detail.anchorName || input.anchor || "主播",
      avatar: detail.avatarUrl || input.avatar || "",
      cover: detail.coverUrl || input.cover || "",
      liveType: detail.liveType ?? input.liveType ?? 1,
      liveMode: detail.liveMode ?? input.liveMode ?? 0,
      source: input.source,
      carouselUrls: detail.carouselUrls,
      carouselIntervalMs: detail.carouselIntervalMs,
      startTimeMs: detail.ctimeMs || input.startTimeMs || 0,
      onlineNum: detail.onlineNum || input.onlineNum || 0,
      pocketChatroom: input.pocketChatroom,
      ownerUserId: detail.ownerUserId,
    });
  } catch (caught) {
    return { ok: false, error: errorText(caught) };
  }
}

export function LivePage(props: {
  store: AppStore;
  mode: () => "live" | "playback";
  active?: () => boolean;
  onOpenLive: () => void;
  onOpenReplays: () => void;
  onOpenBilibili: () => void;
  onOpenMember: (userId: number) => void;
  onOpenShows: () => void;
  /** 成员详情「看 TA 的回放」预置的成员筛选（每次跳转生效后回调清空）。 */
  memberPreset?: () => number | null;
  onMemberPresetHandled?: () => void;
}) {
  const isPlayback = (): boolean => props.mode() === "playback";
  const pageKey = isPlayback() ? "playbacks" : "live";
  let mainScrollRef: ScrollRef | undefined;
  const feed = signal<LiveFeed | null>(null);
  const loading = signal(false);
  const error = signal("");
  const onlyFollowed = signal(false);
  // 回放页右上角级联筛选（团体 / 队伍 / 成员），与 archive/tauri-v0.2.8 的 selectedFilter 对齐。
  const playbackFilter = signal<PlaybackFilterSelection | null>(null);
  const playbackFilterQuery = signal("");
  /** 快速筛选的旁路：只在成员树里查不到该账号（官方号 / 资料未同步）时使用。 */
  const playbackQuickMemberId = signal<string | null>(null);
  const nextPage = signal("0");
  const noMore = signal(false);
  const loadingMore = signal(false);
  const loadMoreError = signal("");
  const selectedId = signal<string | null>(null);
  const detail = signal<LiveDetail | null>(null);
  const detailLoading = signal(false);
  const detailError = signal("");
  const playbackUrl = signal("");
  const playbackStatus = signal("等待真实流准备…");
  const playbackError = signal("");
  const playbackEnded = signal(false);
  const failedCovers = signal<Set<string>>(new Set<string>());
  const recording = signal<Recording | null>(null);
  const recordingNotice = signal("");
  const recordingBusy = signal(false);
  const floatNotice = signal("");
  const openingFloatKey = signal("");
  const idleClock = signal(Date.now());
  const hoveredLiveId = signal<string | null>(null);
  const hoveredTab = signal<"live" | "replay" | "">("");
  const shows = signal<ShowItem[]>([]);
  const showsLoaded = signal(false);
  const showsLoading = signal(false);
  const idlePlaybacks = signal<LiveRecord[]>([]);
  const idleBilibiliRooms = signal<BilibiliFollowedRoom[]>([]);
  let idleBilibiliSeq = 0;
  let recordingPoll: number | undefined;
  let detailAwake = false;
  let pendingFloatId: string | null = null;
  let liveGeneration = 0;

  const items = (): LiveRecord[] => {
    if (!feed()) return [];
    const unavailable = props.store.live.unavailableIds();
    return unavailable.size === 0 ? feed()!.items : feed()!.items.filter((item) => !unavailable.has(item.liveId));
  };
  const followedIds = (): Set<number> => followedUserIdSet(props.store.membersSnapshot().members);
  const visible = (): LiveRecord[] => filterLiveItems(items(), onlyFollowed() ? "followed" : "all", followedIds());
  const followedLiveCount = (): number =>
    items().filter((item) => followedIds().has(Number(item.userId))).length;
  const hasMorePage = (): boolean => !noMore() && hasMoreLivePage(nextPage());
  const columns = () => gridColumnCount(windowSize().width, 5, 200, 16);
  const rows = () => liveRows(visible(), columns());
  const selected = (): LiveRecord | null =>
    items().find((item) => item.liveId === selectedId()) ?? null;
  // 仅“直播全部列表确实为空”进入原版式待机监控；筛选暂时为空不自动轮询。
  const idleEmpty = (): boolean => !isPlayback() && feed() !== null && items().length === 0;
  const idleElapsed = (): number => Math.max(0, idleClock() - (feed()?.fetchedAtMs ?? idleClock()));
  // 预告只按自然日区分“今日”与“近期”；把每秒的待机时钟折叠成当天零点，
  // 避免 idleClock 每秒触发预告卡片重渲染（图片/节点重建会闪烁）。
  const previewTodayMs = computed(() => {
    const now = new Date(idleClock());
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  });
  const previewShowItems = computed((): ShowItem[] => previewShows(shows(), previewTodayMs()));
  const previewShowTitle = computed((): string => previewShowsTitle(shows(), previewTodayMs()));
  const previewPlaybackItems = (): LiveRecord[] => previewPlaybacks(idlePlaybacks(), followedIds());
  const previewPlaybackTitle = (): string => previewPlaybacksTitle(idlePlaybacks(), followedIds());
  const ongoingShowItems = (): ShowItem[] => ongoingShows(shows());
  const ongoingShowCount = (): number => shows().filter(isOngoingShow).length;
  const showOngoingSection = (): boolean => !isPlayback()
    && visible().length > 0
    && shouldShowOngoingShowsInList(visible().length, onlyFollowed())
    && ongoingShowItems().length > 0;
  const showColumns = (): number => gridColumnCount(windowSize().width, 4, 220, 16);
  const previewPlaybackColumns = (): number => gridColumnCount(windowSize().width, 5, 200, 16);
  // 由真实成员快照派生级联选项；不额外发请求，成员关注/状态变化后自动刷新。
  const playbackFilterTree = () => buildPlaybackFilterTree(props.store.membersSnapshot().members);
  const playbackFilterItems = () =>
    playbackFilterOptions(playbackFilterTree(), playbackFilterQuery()).map((option) => ({
      value: playbackFilterKey(option),
      title: option.pathLabels.join(" / "),
    }));
  const playbackFilterOptionIndex = () =>
    new Map(playbackFilterOptions(playbackFilterTree(), "").map((option) => [playbackFilterKey(option), option]));
  const playbackFilterValue = (): string[] => {
    const current = playbackFilter();
    return current ? [playbackFilterKey(current)] : [];
  };

  const followedEntries = () => {
    const snapshot = props.store.membersSnapshot();
    return buildFollowedMemberEntries(
      snapshot.followedIds ?? [],
      snapshot.members,
      snapshot.officials,
    );
  };
  /** 当前生效的快速筛选成员：级联选到成员层同样算（两处共用一个筛选轴）。 */
  const activePlaybackUserId = (): string | null => {
    const quick = playbackQuickMemberId();
    if (quick) return quick;
    const current = playbackFilter();
    return current?.kind === "member" && current.value !== "" ? current.value : null;
  };
  const playbackFilterRequestForLoad = () => {
    const quick = playbackQuickMemberId();
    if (quick) return { userId: quick, teamId: "0", groupId: "0" };
    return playbackFilterRequest(playbackFilter());
  };
  function findPlaybackFilterSelection(userId: string): PlaybackFilterSelection | null {
    const hit = playbackFilterOptionIndex().get(`member:${userId}`);
    if (!hit || hit.kind !== "member") return null;
    return { kind: "member", value: hit.value, label: hit.label, path: hit.path };
  }

  function syncDetailAwake(active: boolean) {
    if (detailAwake === active) return;
    detailAwake = active;
    try {
      props.store.live.setPreventSleep("detail-player", active);
    } catch {
      detailAwake = false;
    }
  }

  // 离开页面时释放详情播放器持有的防休眠租约；浮窗各自在窗口清理时释放。
  effect(() => () => {
    if (!detailAwake) return;
    detailAwake = false;
    try {
      props.store.live.setPreventSleep("detail-player", false);
    } catch {
      // 页面已经卸载，无法再做清理。
    }
  });

  // 待机时每秒刷新已等待时间，每 120 秒自动检查真实开播；与 KeepAlive 一致，页面隐藏时停止轮询。
  effect(() => {
    if (props.active && !props.active()) return;
    if (!idleEmpty()) return;
    void refreshIdleBilibiliRooms();
    const clockTimer = setInterval(() => idleClock.set(Date.now()), 1000);
    const refreshTimer = setInterval(() => {
      if (!loading()) {
        void refreshLive();
        void refreshIdleBilibiliRooms();
      }
    }, LIVE_IDLE_REFRESH_MS);
    return () => {
      clearInterval(clockTimer);
      clearInterval(refreshTimer);
    };
  });

  effect(() => {
    const scrollerGetter = () => mainScrollRef;
    const refresher = () => { void refreshLive(true); };
    registerPageScroller(pageKey, scrollerGetter);
    registerPageRefresh(pageKey, refresher);
    return () => {
      unregisterPageScroller(pageKey, scrollerGetter);
      unregisterPageRefresh(pageKey, refresher);
    };
  });

  function memberOf(userId: string) {
    const id = Number(userId);
    if (!Number.isFinite(id)) return undefined;
    return props.store.membersSnapshot().members.find((entry) => entry.userId === id);
  }

  function teamBadge(userId: string) {
    return liveTeamBadge(memberOf(userId));
  }

  function markCoverFailed(liveId: string) {
    const next = new Set(failedCovers());
    next.add(liveId);
    failedCovers.set(next);
  }

  async function refreshShows() {
    if (isPlayback() || showsLoading()) return;
    showsLoading.set(true);
    try {
      const next = await props.store.shows.fetchOpenShows();
      shows.set(next.schedule);
      showsLoaded.set(true);
    } catch {
      // 公演预告失败不能阻断或覆盖真实直播列表；原版同样静默处理。
      showsLoaded.set(true);
    } finally {
      showsLoading.set(false);
    }
  }

  async function refreshIdlePlaybacks() {
    try {
      const next = await props.store.live.fetchPlaybacks("0");
      idlePlaybacks.set(next.items);
    } catch {
      // 回放推荐失败不覆盖真实直播列表/错误态。
    }
  }

  async function refreshIdleBilibiliRooms() {
    const seq = ++idleBilibiliSeq;
    // 同步读一次共享状态：让空态 effect 在 Cookie 校验结果翻转后重跑。
    bilibiliEnabled();
    await refreshBilibiliAccess(props.store);
    if (seq !== idleBilibiliSeq) return;
    if (!bilibiliEnabled()) {
      idleBilibiliRooms.set([]);
      return;
    }
    try {
      const rooms = await props.store.bilibili.followedRooms(false);
      if (seq === idleBilibiliSeq) idleBilibiliRooms.set(rooms);
    } catch {
      if (seq === idleBilibiliSeq) idleBilibiliRooms.set([]);
    }
  }

  function refreshLiveFromTop() {
    scrollPageToTop(pageKey);
    void refreshLive(true);
  }

  async function refreshLive(force = false) {
    if (loading() && !force) return;
    const generation = ++liveGeneration;
    loading.set(true);
    error.set("");
    loadMoreError.set("");
    if (!isPlayback()) void refreshShows();
    try {
      const filter = isPlayback() ? playbackFilterRequestForLoad() : undefined;
      const page = isPlayback()
        ? await props.store.live.fetchPlaybacks("0", filter)
        : await props.store.live.fetchFeed("0");
      if (generation !== liveGeneration) return;
      const next = mergeLiveFeed(null, page);
      feed.set(next);
      nextPage.set(next.next);
      noMore.set(!hasMoreLivePage(next.next) || page.items.length === 0);
      loadingMore.set(false);
      // 刷新成功后给失败封面一次重新加载机会，同时清除 hover 残留。
      failedCovers.set(new Set());
      hoveredLiveId.set(null);
      if (!isPlayback() && next.items.length === 0) {
        void refreshIdlePlaybacks();
        void refreshIdleBilibiliRooms();
      }
      if (selectedId() && !next.items.some((item) => item.liveId === selectedId())) {
        stopRecordingPoll();
        syncDetailAwake(false);
        selectedId.set(null);
        detail.set(null);
        detailLoading.set(false);
        detailError.set("");
        playbackUrl.set("");
        playbackError.set("");
        playbackEnded.set(false);
        playbackStatus.set("等待真实流准备…");
        recording.set(null);
        recordingNotice.set("");
        floatNotice.set("");
      }
    } catch (caught) {
      if (generation === liveGeneration) error.set(String(caught));
    } finally {
      if (generation === liveGeneration) loading.set(false);
    }
  }

  async function loadMoreLive() {
    if (loading() || loadingMore() || noMore() || feed() === null) return;
    const cursor = nextPage();
    if (!hasMoreLivePage(cursor)) {
      noMore.set(true);
      return;
    }
    const generation = liveGeneration;
    loadingMore.set(true);
    loadMoreError.set("");
    try {
      const filter = isPlayback() ? playbackFilterRequestForLoad() : undefined;
      const page = isPlayback()
        ? await props.store.live.fetchPlaybacks(cursor, filter)
        : await props.store.live.fetchFeed(cursor);
      if (generation !== liveGeneration) return;
      const current = feed();
      if (current === null) return;
      const merged = mergeLiveFeed(current, page);
      feed.set(merged);
      nextPage.set(merged.next);
      if (!hasMoreLivePage(merged.next) || page.items.length === 0) noMore.set(true);
    } catch (caught) {
      if (generation === liveGeneration) loadMoreError.set(String(caught));
    } finally {
      if (generation === liveGeneration) loadingMore.set(false);
    }
  }

  function onLiveScroll(e: {
    offset: { y: number };
    contentSize: { height: number };
    size: { height: number };
  }) {
    if (isNearLiveListBottom(e)) void loadMoreLive();
  }

  function onLivePlayerMessage(e: { data: string }) {
    let payload: { kind?: string; message?: string; currentTime?: number; duration?: number };
    try {
      payload = JSON.parse(e.data);
    } catch {
      playbackStatus.set("播放器回传了无法解析的消息");
      return;
    }
    const kind = payload.kind || "";
    if (kind === "fullscreen" || kind === "engine" || kind === "meta") return;
    const playbackMode = isPlayback();
    if (kind === "ready") { playbackEnded.set(false); playbackStatus.set(playbackMode ? "真实回放已就绪，正在等待首帧" : "真实直播已就绪，正在等待首帧"); }
    else if (kind === "playing") { playbackEnded.set(false); playbackError.set(""); playbackStatus.set(playbackMode ? "正在播放真实回放（静音自动播放，可在画面控件取消静音）" : "正在播放真实直播（静音自动播放，可在画面控件取消静音）"); syncDetailAwake(true); }
    else if (kind === "reconnecting") {
      playbackError.set("");
      playbackEnded.set(false);
      syncDetailAwake(false);
      playbackStatus.set(`连接中断，正在自动重连（第 ${(payload as { attempt?: number }).attempt || 1} 次）…`);
    }
    else if (kind === "paused") { syncDetailAwake(false); playbackStatus.set(playbackMode ? "真实回放已暂停 · 空格继续，M 静音，F 全屏" : "真实直播已暂停 · 空格继续，M 静音，F 全屏"); }
    else if (kind === "buffering") playbackStatus.set(playbackMode ? "真实回放缓冲中…" : "真实直播缓冲中…");
    else if (kind === "blocked") { syncDetailAwake(false); playbackStatus.set("自动播放被阻止，请点击播放器中的播放按钮"); }
    else if (kind === "ended") { syncDetailAwake(false); playbackEnded.set(true); playbackStatus.set(playbackMode ? "真实回放播放结束" : "真实直播已结束"); }
    else if (kind === "error") {
      syncDetailAwake(false);
      playbackEnded.set(false);
      playbackError.set(payload.message || (playbackMode ? "回放播放器失败" : "mpegts.js 播放失败"));
      playbackStatus.set(playbackMode ? "真实回放播放失败" : "真实直播播放失败");
    } else if (kind === "tick") playbackStatus.set(`${playbackMode ? "正在播放真实回放" : "正在播放真实直播"} · ${(payload.currentTime || 0).toFixed(1)}s`);
  }

  async function selectLive(item: LiveRecord) {
    const id = item.liveId;
    // 重复点击当前已加载的卡片时不重拉详情、不重建会话，避免播放器闪断。
    if (selectedId() === id && (detailLoading() || playbackUrl() !== "")) return;
    // 独立浮窗不随详情切换/关闭而关闭；同一路直播的本地会话地址复用以保留浮窗连接。
    floatNotice.set("");
    syncDetailAwake(false);
    selectedId.set(id);
    detail.set(null);
    detailError.set("");
    playbackUrl.set("");
    playbackStatus.set(isPlayback() ? "正在读取回放详情与录播地址…" : "正在读取真实详情与流地址…");
    playbackError.set("");
    playbackEnded.set(false);
    stopRecordingPoll();
    recording.set(null);
    recordingNotice.set("");
    if (!isPlayback()) {
      try {
        const existing = props.store.recordings.status(id);
        if (existing) {
          recording.set(existing);
          if (existing.state === "recording" || existing.state === "stopping") pollRecording(id);
        }
      } catch { /* no recording map entry yet */ }
    }
    detailLoading.set(true);
    try {
      if (isPlayback()) {
        // 回放同样只请求一次 getLiveOne：详情 + 已校验录播地址一起返回。
        const bundle = await props.store.live.prepareReplayBundle(id, replayDatePrefix(item.ctimeMs));
        if (selectedId() !== id) return;
        detail.set(bundle.detail);
        if (!bundle.detail.review) {
          playbackStatus.set("录播回放尚未生成，请稍后重试");
          return;
        }
        if (bundle.error !== "" || bundle.replay.playbackUrl === "") {
          const message = bundle.error || "未获取到录播播放地址";
          detailError.set(message);
          playbackError.set(message);
          playbackStatus.set("真实回放播放准备失败");
          return;
        }
        playbackUrl.set(bundle.replay.playbackUrl);
        playbackStatus.set("录播地址已就绪，正在加载 HLS / MP4 播放器…");
        return;
      }
      const cachedUrl = props.store.live.preparedUrl(id);
      // 仅在该路浮窗仍打开时复用，保留其会话 token；无浮窗时重新准备以刷新上游地址。
      if (cachedUrl && Window.get(liveFloatWindowId(id)) !== null) {
        const next = await props.store.live.fetchDetail(id);
        if (selectedId() !== id) return;
        detail.set(next);
        if (!next.streamUrlAvailable) {
          playbackStatus.set("详情未提供受保护流地址（可能尚未开播或已下播）");
          return;
        }
        playbackUrl.set(cachedUrl);
        playbackStatus.set("已复用本地 HTTP-FLV 代理，正在连接真实 RTMP 流…");
        return;
      }
      // 打开浮窗前只发一次 getLiveOne：同时拿详情与本地播放会话，避免两次串行网络请求。
      const bundle = await props.store.live.preparePlaybackBundle(id);
      if (selectedId() !== id) return;
      detail.set(bundle.detail);
      if (!bundle.detail.streamUrlAvailable) {
        playbackStatus.set("详情未提供受保护流地址（可能尚未开播或已下播）");
        return;
      }
      if (bundle.error !== "" || bundle.playback.localUrl === "") {
        const message = bundle.error || "本地播放会话准备失败";
        detailError.set(message);
        playbackError.set(message);
        playbackStatus.set("真实直播播放准备失败");
        return;
      }
      props.store.live.rememberPreparedUrl(id, bundle.playback.localUrl);
      playbackUrl.set(bundle.playback.localUrl);
      playbackStatus.set("本地 HTTP-FLV 代理已就绪，正在连接真实 RTMP 流…");
    } catch (caught) {
      if (selectedId() === id) {
        detailError.set(String(caught));
        playbackStatus.set(isPlayback() ? "真实回放播放准备失败" : "真实直播播放准备失败");
        playbackError.set(String(caught));
      }
    } finally {
      if (selectedId() === id) detailLoading.set(false);
    }
  }

  async function playLiveCard(item: LiveRecord) {
    const id = item.liveId;
    if (selectedId() === id && detailLoading()) return;
    floatNotice.set("");
    pendingFloatId = id;
    await selectLive(item);
    if (pendingFloatId !== id) return;
    pendingFloatId = null;
    if (selectedId() !== id) return;
    if (playbackUrl() === "") {
      floatNotice.set(detailError() || playbackError() || playbackStatus() || "无法准备真实播放");
      closeDetail(true);
      return;
    }
    if (!openLiveFloat()) {
      closeDetail(true);
      return;
    }
    closeDetail();
  }

  function openLiveFloat(): boolean {
    const item = selected();
    if (playbackUrl() === "" || item === null) return false;
    floatNotice.set("");
    const kind: "live" | "playback" = isPlayback() ? "playback" : "live";
    const result = openLiveFloatWindow({
      store: props.store,
      liveId: item.liveId,
      kind,
      url: playbackUrl(),
      title: detail()?.title || item.title || (kind === "playback" ? "真实回放" : "真实直播"),
      anchor: detail()?.anchorName || item.anchorName || "主播",
      avatar: detail()?.avatarUrl || item.avatarUrl || "",
      cover: detail()?.coverUrl || item.coverUrl || "",
      liveType: detail()?.liveType ?? item.liveType ?? 1,
      liveMode: detail()?.liveMode ?? item.liveMode ?? 0,
      carouselUrls: detail()?.carouselUrls ?? [],
      carouselIntervalMs: detail()?.carouselIntervalMs ?? 5000,
      startTimeMs: detail()?.ctimeMs ?? item.ctimeMs ?? 0,
      onlineNum: detail()?.onlineNum ?? 0,
      barrageUrl: kind === "playback" ? detail()?.barrageUrl : undefined,
      ownerUserId: kind === "live" ? detail()?.ownerUserId : undefined,
    });
    if (!result.ok) {
      floatNotice.set(result.error);
      return false;
    }
    return true;
  }

  function stopRecordingPoll() {
    if (recordingPoll !== undefined) {
      clearInterval(recordingPoll);
      recordingPoll = undefined;
    }
  }

  function pollRecording(id: string) {
    stopRecordingPoll();
    const tick = () => {
      if (selectedId() !== id) {
        stopRecordingPoll();
        return;
      }
      try {
        const next = props.store.recordings.status(id);
        if (next) recording.set(next);
        if (!next || !["recording", "stopping"].includes(next.state)) stopRecordingPoll();
      } catch {
        stopRecordingPoll();
      }
    };
    recordingPoll = setInterval(tick, 700);
  }

  async function beginRecording() {
    const id = selectedId();
    if (!id || recordingBusy()) return;
    recordingBusy.set(true);
    recordingNotice.set("正在向真实直播建立录制任务…");
    try {
      const current = selected();
      const info = detail();
      const anchor = info?.anchorName || current?.anchorName || "直播";
      const startTime = info?.ctimeMs || current?.ctimeMs || Date.now();
      const filename = taskFileName(anchor, startTime, "flv", " ");
      trackEvent("task:start", { kind: "record" });
      const next = await props.store.recordings.start(id, filename);
      if (selectedId() === id) {
        recording.set(next);
        recordingNotice.set("");
        pollRecording(id);
      }
    } catch (caught) {
      recordingNotice.set(`无法开始录制：${String(caught)}`);
    } finally {
      recordingBusy.set(false);
    }
  }

  function endRecording() {
    const id = selectedId();
    if (!id) return;
    try {
      trackEvent("task:stop", { kind: "record" });
      const next = props.store.recordings.stop(id);
      recording.set(next);
      recordingNotice.set("已请求停止录制，等待写入收尾…");
      pollRecording(id);
    } catch (caught) {
      recordingNotice.set(`停止录制失败：${String(caught)}`);
    }
  }

  function closeDetail(keepNotice = false) {
    stopRecordingPoll();
    syncDetailAwake(false);
    // 只清理当前选中的直播资料；独立浮窗按 liveId 保持运行，生命周期由各自窗口关闭钮控制。
    selectedId.set(null);
    detail.set(null);
    detailLoading.set(false);
    detailError.set("");
    playbackUrl.set("");
    playbackError.set("");
    playbackEnded.set(false);
    playbackStatus.set("等待真实流准备…");
    recording.set(null);
    recordingNotice.set("");
    if (!keepNotice) floatNotice.set("");
  }

  function retryPlayback() {
    const item = selected();
    if (!item || detailLoading()) return;
    // 直播的独立浮窗共享同一本地会话；重新准备会让其 token 失效，必须先关闭浮窗。
    if (!isPlayback() && Window.get(liveFloatWindowId(item.liveId)) !== null) {
      floatNotice.set("独立浮窗仍在使用共享直播会话，请先关闭浮窗再重试播放器。");
      return;
    }
    floatNotice.set("");
    syncDetailAwake(false);
    playbackUrl.set("");
    playbackError.set("");
    playbackEnded.set(false);
    void selectLive(item);
  }

  function retrySelected() {
    const item = selected();
    if (!item || detailLoading()) return;
    // 准备失败时 selectedId 仍在但 playbackUrl 为空，selectLive 会重新拉详情与地址。
    void selectLive(item);
  }

  function toggleOnlyFollowed() {
    onlyFollowed.set(!onlyFollowed());
  }

  function refreshPlaybackForFilterChange() {
    // 筛选轴变化后旧列表不属于当前条件，先清空再从头加载（archive watch(selectedFilter) -> refreshFromTop）。
    feed.set(null);
    error.set("");
    nextPage.set("0");
    noMore.set(false);
    loadMoreError.set("");
    void refreshLive(true);
  }

  function applyPlaybackFilter(next: PlaybackFilterSelection | null) {
    const current = playbackFilter();
    const quickWas = playbackQuickMemberId() !== null;
    playbackFilterQuery.set("");
    if (!quickWas && (current?.kind ?? "") === (next?.kind ?? "") && (current?.value ?? "") === (next?.value ?? "")) return;
    playbackQuickMemberId.set(null);
    playbackFilter.set(next);
    refreshPlaybackForFilterChange();
  }

  function onPlaybackFilterChange(event: { value: string[] }) {
    const key = event.value[0] ?? "";
    if (key === "") {
      applyPlaybackFilter(null);
      return;
    }
    const hit = playbackFilterOptionIndex().get(key);
    if (!hit) return;
    applyPlaybackFilter({ kind: hit.kind, value: hit.value, label: hit.label, path: hit.path });
  }

  /**
   * 点关注头像：同一成员再次点击取消筛选，换人则直接切到新成员。
   * 成员树里查得到的人落到级联筛选；查不到的（官方号 / 资料未同步）走 quickMemberId 旁路。
   */
  function selectPlaybackQuickMember(userId: string) {
    if (activePlaybackUserId() === userId) {
      playbackQuickMemberId.set(null);
      if (playbackFilter() !== null) {
        playbackFilterQuery.set("");
        playbackFilter.set(null);
      }
      refreshPlaybackForFilterChange();
      return;
    }
    const selection = findPlaybackFilterSelection(userId);
    playbackQuickMemberId.set(null);
    if (selection) {
      playbackFilterQuery.set("");
      playbackFilter.set(selection);
      refreshPlaybackForFilterChange();
      return;
    }
    playbackQuickMemberId.set(userId);
    if (playbackFilter() !== null) {
      playbackFilterQuery.set("");
      playbackFilter.set(null);
    }
    refreshPlaybackForFilterChange();
  }

  function applyMemberPreset(): boolean {
    if (!isPlayback()) return false;
    const preset = props.memberPreset?.() ?? null;
    if (!preset || !Number.isFinite(preset) || preset <= 0) return false;
    const selection = findPlaybackFilterSelection(String(preset));
    if (!selection) return false;
    playbackQuickMemberId.set(null);
    playbackFilterQuery.set("");
    const current = playbackFilter();
    if (current?.kind !== selection.kind || current.value !== selection.value) {
      playbackFilter.set(selection);
    }
    props.onMemberPresetHandled?.();
    return true;
  }

  // 成员树更新后重试尚未落地的预置筛选；已应用过的由 App 清空 preset 信号。
  effect(() => {
    if (!isPlayback()) return;
    props.store.membersSnapshot();
    const preset = props.memberPreset?.() ?? null;
    if (!preset || !Number.isFinite(preset) || preset <= 0) return;
    const selection = findPlaybackFilterSelection(String(preset));
    if (!selection) return;
    playbackQuickMemberId.set(null);
    playbackFilterQuery.set("");
    const current = playbackFilter();
    if (current?.kind !== selection.kind || current.value !== selection.value) {
      playbackFilter.set(selection);
      refreshPlaybackForFilterChange();
    }
    props.onMemberPresetHandled?.();
  });

  async function openPreviewShow(show: ShowItem) {
    const action = showPreviewClickAction(show);
    if (action === "none") return;
    if (action === "hint") {
      floatNotice.set(showLockedHint(show));
      return;
    }
    const key = `show:${show.liveId}`;
    if (openingFloatKey() === key) return;
    const existing = Window.get(liveFloatWindowIdFor(show.liveId, "live"));
    if (existing) {
      try { existing.focus(); } catch { /* window closing */ }
      return;
    }
    openingFloatKey.set(key);
    floatNotice.set("");
    try {
      const resolved = await resolveShowLivePlayback(props.store, show);
      if (resolved.playback.localUrl === "") {
        floatNotice.set("未获取到公演直播流地址");
        return;
      }
      const result = openLiveFloatWindow({
        store: props.store,
        liveId: show.liveId,
        kind: "live",
        url: resolved.playback.localUrl,
        title: show.title || show.subTitle || "公演直播",
        anchor: show.teams[0]?.teamName || "公演现场",
        avatar: show.coverUrl,
        cover: show.coverUrl,
        liveType: 1,
        liveMode: 0,
        source: "open",
        startTimeMs: show.startMs,
        pocketChatroom: false,
        bilibiliHint: resolved.hint,
        streamSource: resolved.streamSource,
        bilibiliRoomId: resolved.bilibiliRoomId,
        bilibiliQn: resolved.bilibiliQn,
        bilibiliQualities: resolved.bilibiliQualities,
        bilibiliMaxQn: resolved.bilibiliMaxQn,
      });
      if (!result.ok) {
        if (resolved.streamSource === "bilibili") {
          props.store.bilibili.stopLiveStream(show.liveId);
        }
        floatNotice.set(result.error);
      }
    } catch (caught) {
      floatNotice.set(`无法打开独立浮窗：${errorText(caught)}`);
    } finally {
      if (openingFloatKey() === key) openingFloatKey.set("");
    }
  }

  async function openPreviewPlayback(item: LiveRecord) {
    const key = `playback:${item.liveId}`;
    if (openingFloatKey() === key) return;
    openingFloatKey.set(key);
    floatNotice.set("");
    try {
      const result = await openLiveOrPlaybackFloat(props.store, {
        liveId: item.liveId,
        kind: "playback",
        title: item.title,
        anchor: item.anchorName,
        avatar: item.avatarUrl,
        cover: item.coverUrl,
        liveType: item.liveType,
        liveMode: item.liveMode,
        startTimeMs: item.ctimeMs,
        onlineNum: item.onlineUserNum,
      });
      if (!result.ok) floatNotice.set(`无法打开独立浮窗：${result.error}`);
    } finally {
      if (openingFloatKey() === key) openingFloatKey.set("");
    }
  }

  function showCard(show: ShowItem) {
    const statusColor = showStatusColor(show.status);
    return (
      <Button
        accessibilityLabel={`live-show-card-${show.liveId}`}
        onPress={() => { void openPreviewShow(show); }}
        class="overflow-hidden"
        style={{
          flex: 1,
          minWidth: 0,
          borderRadius: 14,
          backgroundColor: "#ffffff",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }],
        }}
      >
        <View style={{ width: "100%", aspectRatio: 16 / 9, backgroundColor: "#f1edf9", position: "relative", overflow: "hidden" }}>
          <Image src={show.coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} onError={() => undefined} />
          <View class="rounded-full" style={{ position: "absolute", left: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: statusColor }}>
            <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>{showStatusLabel(show.status)}</Text>
          </View>
          <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)" }}>
            <Text style={{ fontSize: 12, lineHeight: 12, color: "#ffffff" }}>{formatShowShortTime(show.startMs)}</Text>
          </View>
        </View>
        <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingTop: 9, paddingBottom: 10 }}>
          <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 20, height: 40, color: "#1f1b2e", overflow: "hidden" }}>{show.title || "未命名公演"}</Text>
          <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 3 }}>
            <Text style={{ flex: 1, fontSize: 12, color: "#8e87a3", overflow: "hidden" }}>{show.subTitle || "公开公演"}</Text>
            <If when={show.status === 4}>
              <Text style={{ fontSize: 11, color: "#8e87a3" }}>{formatPlayNum(show.playNum)}</Text>
            </If>
          </View>
        </View>
      </Button>
    );
  }

  /**
   * 直播 / 回放共用卡片（对应 archive/tauri-v0.2.8 的 LiveItem）：
   * 类型角标始终按 liveType / liveMode 显示直播、录屏或电台；时长、队徽、日期与
   * 关注高亮也沿用原版规则。回放列表与直播页空态回放推荐共用同一套视觉。
   */
  function liveFeedCard(item: LiveRecord, options: { followed?: boolean; preview?: boolean } = {}) {
    const preview = options.preview === true;
    const followed = options.followed === true && !preview;
    const selected = !preview && selectedId() === item.liveId;
    const hovered = hoveredLiveId() === item.liveId;
    const duration = liveDurationLabel(item.duration);
    const memberId = Number(item.userId);
    const canOpenMember = Number.isFinite(memberId) && memberId > 0;
    const team = teamBadge(item.userId);
    const title = item.title || (preview || isPlayback() ? "未设置回放标题" : "未设置直播标题");
    const dateText = preview ? formatLiveRelativeDate(item.ctimeMs) : formatLiveTimestamp(item.ctimeMs);
    const openCard = () => {
      if (preview) void openPreviewPlayback(item);
      else void playLiveCard(item);
    };
    return (
      <View
        onMouseEnter={() => hoveredLiveId.set(item.liveId)}
        onMouseLeave={() => { if (hoveredLiveId() === item.liveId) hoveredLiveId.set(null); }}
        style={{ flex: 1, minWidth: 0, transform: hovered ? "translateY(-3px)" : undefined }}
      >
        <View
          class="overflow-hidden"
          style={{
            borderRadius: 14,
            backgroundColor: "#ffffff",
            backgroundImage: followed ? "linear-gradient(180deg, rgba(255,255,255,0) 35%, rgba(229,160,13,0.07))" : undefined,
            borderWidth: 1,
            borderColor: selected ? "#7467c7" : hovered ? "rgba(116,103,199,0.26)" : followed ? "#e5a00d" : "rgba(116,103,199,0.10)",
            boxShadow: selected || hovered
              ? [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }]
              : followed
                ? [{ x: 0, y: 0, blur: 0, spread: 1, color: "rgba(229,160,13,0.45)" }, { x: 0, y: 4, blur: 16, spread: -6, color: "rgba(229,160,13,0.48)" }]
                : [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }],
          }}
        >
          <Button
            accessibilityLabel={preview ? `live-preview-playback-${item.liveId}` : `live-card-${item.liveId}`}
            onPress={openCard}
            style={{ width: "100%", backgroundColor: "transparent" }}
          >
            <View style={{ width: "100%", aspectRatio: 1, backgroundColor: "#f3f1fa", overflow: "hidden", position: "relative" }}>
              <View style={{ width: "100%", height: "100%", transform: hovered ? "scale(1.05)" : "scale(1)" }}>
                <If when={!failedCovers().has(item.liveId)}>
                  <Image src={item.coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} onError={() => markCoverFailed(item.liveId)} />
                </If>
                <If when={failedCovers().has(item.liveId)}>
                  <View class="flex-1 items-center justify-center" style={{ width: "100%", height: "100%" }}>
                    <Text style={{ fontSize: 28, color: "#b4aecb" }}>▷</Text>
                  </View>
                </If>
              </View>
              <View class="rounded-full" style={{ position: "absolute", top: 8, left: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: liveBadgeColor(item) }}>
                <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>{liveBadgeLabel(item)}</Text>
              </View>
              <If when={followed}>
                <View class="flex-row items-center gap-1 rounded-full" style={{ position: "absolute", top: 8, right: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, backgroundColor: "#e5a00d", backgroundImage: "linear-gradient(135deg, #fcd34d, #e5a00d)", boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(229,160,13,0.75)" }] }}>
                  <Text style={{ fontSize: 11, lineHeight: 11, color: "#ffffff" }}>★</Text><Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 11, color: "#ffffff" }}>已关注</Text>
                </View>
              </If>
              <If when={item.onlineUserNum > 0}>
                <View class="flex-row items-center gap-1" style={{ position: "absolute", left: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)" }}>
                  <Text style={{ fontSize: 10, lineHeight: 13, color: "#ffffff" }}>◉</Text>
                  <Text style={{ fontSize: 12, lineHeight: 13, color: "#ffffff" }}>{formatOnlineCount(item.onlineUserNum)}</Text>
                </View>
              </If>
              <If when={duration !== ""}>
                <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)" }}>
                  <Text style={{ fontSize: 12, lineHeight: 15, color: "#ffffff" }}>{duration}</Text>
                </View>
              </If>
            </View>
            <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingTop: 9 }}>
              <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 21, color: selected || hovered ? "#7467c7" : "#1f1b2e", numberOfLines: 1 }}>{title}</Text>
            </View>
          </Button>
          <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingBottom: 10 }}>
            <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 8 }}>
              <Button
                accessibilityLabel={`live-anchor-${item.liveId}`}
                onPress={() => props.onOpenMember(memberId)}
                disabled={!canOpenMember}
                class="rounded-md"
                style={{ flex: 1, minWidth: 0, alignItems: "flex-start", marginTop: -2, marginBottom: -2, marginLeft: -6, paddingLeft: 6, paddingRight: 4, paddingTop: 2, paddingBottom: 2, backgroundColor: "transparent" }}
              >
                <Text style={{ fontSize: 12, color: "#433d57" }}>{item.anchorName}</Text>
              </Button>
              <If when={team !== null}>
                <View class="rounded-full" style={{ flexShrink: 0, paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, backgroundColor: team!.color, backgroundImage: `linear-gradient(135deg, ${team!.gradientFrom}, ${team!.color})`, boxShadow: [{ x: 0, y: 2, blur: 6, spread: -2, color: team!.shadowColor }] }}>
                  <Text style={{ fontSize: 11, fontWeight: 500, lineHeight: 16.5, color: "#ffffff" }}>{team!.label}</Text>
                </View>
              </If>
            </View>
            <Text style={{ marginTop: 6, fontSize: 12, color: "#8e87a3" }}>{dateText}</Text>
          </View>
        </View>
      </View>
    );
  }

  // Initial real request. There is no mock fallback: an error stays an error.
  applyMemberPreset();
  void refreshLive();

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      <LiveTabBar
        store={props.store}
        active={() => isPlayback() ? "playback" : "live"}
        pageActive={props.active}
        onOpenLive={props.onOpenLive}
        onOpenReplays={props.onOpenReplays}
        onOpenBilibili={props.onOpenBilibili}
        onRefresh={refreshLiveFromTop}
      />

      {/* 右上工具行：回放页把关注成员快速筛选条与筛选器/刷新排成一组贴右 */}
      <View
        class="flex-row items-center"
        style={{ position: "absolute", right: 12, top: 12, zIndex: 6, gap: 10, pointerEvents: "box-none" }}
      >
        <If when={isPlayback() && followedEntries().length > 0}>
          <FollowedMemberRail
            members={followedEntries}
            activeUserId={activePlaybackUserId}
            onSelect={selectPlaybackQuickMember}
          />
        </If>
        <View
          class="flex-row items-center gap-2"
          style={{
            flexShrink: 0,
            padding: 4, paddingLeft: 10, borderRadius: 999,
            backgroundColor: "rgba(255,255,255,0.84)",
            borderWidth: 1, borderColor: "rgba(116,103,199,0.10)",
            backdropFilter: "blur(18px) saturate(165%)",
            boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
          }}
        >
        <If when={feed() !== null}>
          <Text style={{ fontSize: 12, color: "#68617c" }}>{`已加载 ${items().length} 个${isPlayback() ? "回放" : "直播"}`}</Text>
          <Text style={{ fontSize: 12, color: "#b4aecb" }}>·</Text>
          <Button accessibilityLabel="live-only-followed" onPress={toggleOnlyFollowed} class={`rounded-full ${MOTION_SURFACE}`} style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, backgroundColor: onlyFollowed() ? "rgba(229,160,13,0.18)" : "transparent", borderWidth: 1, borderColor: onlyFollowed() ? "rgba(229,160,13,0.42)" : "transparent" }}>
            <Text style={{ fontSize: 12, fontWeight: onlyFollowed() ? 600 : 500, color: onlyFollowed() ? "#8a6208" : "#68617c" }}>{`只看关注 (${followedLiveCount()})`}</Text>
          </Button>
        </If>
        <If when={isPlayback()}>
          <Combobox
            testID="live-playback-filter"
            inputTestID="live-playback-filter-search"
            accessibilityLabel="筛选回放"
            items={playbackFilterItems()}
            value={playbackFilterValue()}
            query={playbackFilterQuery()}
            filterable={false}
            cleanable
            clearButtonAccessibilityLabel="live-playback-filter-clear"
            clearButton={<Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: "#68617c" }} />}
            placeholder="请选择团体/队伍/成员"
            presentation="popover"
            placement="bottom"
            align="end"
            offset={8}
            onQueryChange={(event) => playbackFilterQuery.set(event.query)}
            onOpenChange={() => playbackFilterQuery.set("")}
            onChange={onPlaybackFilterChange}
            prefix={<Image src={UI_ICONS.filter} style={{ width: 12, height: 12, tintColor: playbackFilter() !== null ? "#564aa6" : "#68617c" }} />}
            triggerButton={
              <View style={{ width: 20, height: 24, alignItems: "center", justifyContent: "center" }}>
                <Image src={UI_ICONS.arrowDown} style={{ width: 9, height: 9, tintColor: "#8e87a3" }} />
              </View>
            }
            empty={
              <View class="items-center justify-center" style={{ paddingTop: 28, paddingBottom: 28 }}>
                <Text style={{ fontSize: 12, color: "#8e87a3" }}>没有匹配的团体、队伍或成员</Text>
              </View>
            }
            renderItem={(entry) => {
              const option = playbackFilterOptionIndex().get(entry.value);
              const secondary = option === undefined
                ? ""
                : option.kind === "group"
                  ? "团体"
                  : option.kind === "team"
                    ? option.pathLabels.join(" / ")
                    : option.pathLabels.slice(0, -1).join(" / ");
              return (
                <View class="flex-1 min-w-0" style={{ alignItems: "flex-start", flexDirection: "column" }}>
                  <Text style={{ fontSize: 12.5, fontWeight: 500, color: "#1f1b2e", numberOfLines: 1 }}>{option?.label ?? entry.title}</Text>
                  {secondary !== "" ? <Text style={{ fontSize: 10.5, color: "#8e87a3", numberOfLines: 1 }}>{secondary}</Text> : null}
                </View>
              );
            }}
            class={`rounded-full ${MOTION_SURFACE}`}
            style={{
              width: 228,
              height: 28,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 8,
              paddingRight: 5,
              borderRadius: 999,
              backgroundColor: playbackFilter() !== null ? "rgba(116,103,199,0.14)" : "rgba(116,103,199,0.07)",
              borderWidth: 1,
              borderColor: playbackFilter() !== null ? "rgba(116,103,199,0.32)" : "rgba(116,103,199,0.12)",
            }}
            inputStyle={{ flex: 1, minWidth: 0, height: 26, paddingLeft: 0, paddingRight: 0, fontSize: 12, color: "#1f1b2e", placeholderColor: "#8e87a3", backgroundColor: "transparent" }}
            clearButtonStyle={{ width: 18, height: 18, alignItems: "center", justifyContent: "center", borderRadius: 999 }}
            popupStyle={{ width: 340, maxHeight: 388, padding: 8, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.98)", borderWidth: 1, borderColor: "rgba(116,103,199,0.14)", boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.18)" }] }}
            listStyle={{ maxHeight: 320 }}
            itemStyle={{ paddingLeft: 10, paddingRight: 10, paddingTop: 7, paddingBottom: 7, borderRadius: 12, fontSize: 12.5, color: "#1f1b2e" }}
          />
        </If>
        <FloatingRefreshButton accessibilityLabel="live-refresh" onPress={refreshLiveFromTop} disabled={loading()} loading={loading()} />
        </View>
      </View>

      {/* 空态灵动岛：与左上 tab / 右上 dock 同用浅色磨砂玻璃，页面水平居中 */}
      <If when={feed() !== null && visible().length === 0}>
        <View class="flex-row justify-center" style={{ position: "absolute", left: 0, right: 0, top: 12, zIndex: 5 }}>
          <View class="flex-row items-center gap-3.5" style={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)", backdropFilter: "blur(18px) saturate(165%)", boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }] }}>
            <View class="rounded-full" style={{ width: 8, height: 8, backgroundColor: "#f43f5e", boxShadow: [{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(244,63,94,0.16)" }] }} />
            <View class="gap-0.5">
              <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 18, color: "#1f1b2e" }}>{isPlayback() ? (activePlaybackUserId() !== null ? "该成员暂无回放" : playbackFilter() !== null ? "当前筛选下没有回放" : "暂无回放") : idleEmpty() ? "当前没有成员直播" : "当前筛选下没有直播"}</Text>
              <Text style={{ fontSize: 11, lineHeight: 15, color: "#68617c" }}>{isPlayback() ? "稍后刷新，查看真实录播" : idleEmpty() ? `监控中 · 每 120 秒自动刷新 · 已等待 ${formatIdleWait(idleElapsed())} · 上次检查 ${formatFetchedClock(feed()!.fetchedAtMs)}` : "稍后刷新，查看真实开播"}</Text>
            </View>
          </View>
        </View>
      </If>

      <Scroll
        ref={(node) => { mainScrollRef = node ?? undefined; }}
        class="flex-1 min-h-0"
        testID="live-scroll"
        onScroll={(event) => { reportPageScroll(pageKey, event); onLiveScroll(event); }}
        scrollEventThrottle={160}
      >
        <View class="gap-3" style={{ paddingLeft: 28, paddingRight: 28, paddingTop: 62, paddingBottom: 24 + dockReserve(windowSize().height) }}>
          <If when={error() !== ""}>
            <View class="rounded-2xl flex-row items-center justify-between gap-3" style={{ padding: 14, backgroundColor: "#fff1f5", borderWidth: 1, borderColor: "#fecdd3" }}>
              <View class="flex-1 min-w-0 gap-1">
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#9f1239" }}>{feed() ? "刷新失败，继续显示上次真实结果" : (isPlayback() ? "真实回放列表读取失败" : "真实直播列表读取失败")}</Text>
                <Text style={{ fontSize: 11, color: "#be536d" }}>{error()}</Text>
              </View>
              <Button accessibilityLabel="live-retry" onPress={() => { void refreshLive(); }} disabled={loading()} class="rounded-full" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 6, paddingBottom: 6, backgroundColor: "#f43f5e" }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>重试</Text>
              </Button>
            </View>
          </If>

          <If when={feed() === null && loading()}>
            <View class="items-center justify-center gap-2" style={{ paddingTop: 110, paddingBottom: 110 }}>
              <View class="items-center justify-center rounded-full" style={{ width: 92, height: 92, marginBottom: 8, backgroundColor: "#f1effb" }}>
                <Text style={{ fontSize: 34, color: "#b4aecb" }}>▷</Text>
              </View>
              <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{isPlayback() ? "正在读取真实回放…" : "正在读取真实直播…"}</Text>
              <Text style={{ fontSize: 12, color: "#8e87a3" }}>Rust 后端经共享网络核心请求 Pocket 公共接口</Text>
            </View>
          </If>

          <If when={feed() !== null && visible().length === 0}>
            <If when={idleEmpty() && idleBilibiliRooms().length > 0}>
              <View style={{ gap: 10 }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{`Bilibili 正在直播 · ${idleBilibiliRooms().length} 个`}</Text>
                  <Button accessibilityLabel="live-open-bilibili" onPress={() => props.onOpenBilibili()} class={`rounded-full ${MOTION_SURFACE}`} style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, backgroundColor: "rgba(0,161,214,0.10)" }}>
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#0077a3" }}>查看全部</Text>
                  </Button>
                </View>
                <View testID="live-idle-bilibili" style={{ gap: 12 }}>
                  {chunkItems(idleBilibiliRooms().slice(0, 5), showColumns()).map((row) => (
                    <View class="flex-row items-stretch" style={{ gap: 12 }}>
                      {row.map((room) => (
                        <BilibiliFollowCard
                          room={room}
                          loadImageDataUrl={(url) => props.store.bilibili.imageDataUrl(url)}
                          onOpen={() => {
                            void openBilibiliRoomFloat(props.store, room).then((result) => {
                              if (!result.ok) floatNotice.set(result.error);
                            });
                          }}
                        />
                      ))}
                      {Array.from({ length: liveRowFillerCount(row.length, showColumns()) }).map(() => (
                        <View style={{ flex: 1 }} />
                      ))}
                    </View>
                  ))}
                </View>
              </View>
            </If>
            <If when={idleEmpty() && showsLoaded()}>
              <View style={{ marginTop: 18, gap: 10 }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{previewShowTitle()}</Text>
                  <Button accessibilityLabel="live-open-shows" onPress={() => props.onOpenShows()} class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, backgroundColor: "rgba(116,103,199,0.09)" }}>
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#564aa6" }}>查看全部公演</Text>
                  </Button>
                </View>
                <If when={previewShowItems().length > 0}>
                  <View style={{ gap: 12 }}>
                    {chunkItems(previewShowItems(), showColumns()).map((row) => (
                      <View class="flex-row items-stretch" style={{ gap: 12 }}>
                        {row.map((show) => showCard(show))}
                        {Array.from({ length: liveRowFillerCount(row.length, showColumns()) }).map(() => (
                          <View style={{ flex: 1 }} />
                        ))}
                      </View>
                    ))}
                  </View>
                </If>
                <If when={previewShowItems().length === 0}>
                  <View class="rounded-xl" style={{ padding: 16, backgroundColor: "rgba(255,255,255,0.76)", borderWidth: 1, borderColor: "#ece9f5" }}>
                    <Text style={{ fontSize: 12, color: "#8e87a3" }}>近期也没有公演排期，晚点再来看看吧</Text>
                  </View>
                </If>
              </View>
            </If>

            <If when={idleEmpty() && previewPlaybackItems().length > 0}>
              <View style={{ marginTop: 18, gap: 10 }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{previewPlaybackTitle()}</Text>
                  <Button accessibilityLabel="live-open-playbacks" onPress={() => props.onOpenReplays()} class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, backgroundColor: "rgba(116,103,199,0.09)" }}>
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#564aa6" }}>查看全部回放</Text>
                  </Button>
                </View>
                <View style={{ gap: 12 }}>
                  {chunkItems(previewPlaybackItems(), previewPlaybackColumns()).map((row) => (
                    <View class="flex-row items-stretch" style={{ gap: 12 }}>
                      {row.map((item) => liveFeedCard(item, { preview: true }))}
                      {Array.from({ length: liveRowFillerCount(row.length, previewPlaybackColumns()) }).map(() => (
                        <View style={{ flex: 1 }} />
                      ))}
                    </View>
                  ))}
                </View>
              </View>
            </If>

            <If when={!idleEmpty()}>
              <View class="items-center justify-center gap-2" style={{ paddingTop: 90, paddingBottom: 90 }}>
                <View class="items-center justify-center rounded-full" style={{ width: 92, height: 92, marginBottom: 8, backgroundColor: "#f1effb" }}>
                  <Text style={{ fontSize: 34, color: "#b4aecb" }}>▷</Text>
                </View>
                <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{isPlayback() ? (activePlaybackUserId() !== null ? "该成员暂无回放" : "暂无回放") : "暂时没有可显示的直播"}</Text>
                <Text style={{ fontSize: 12, color: "#8e87a3" }}>{onlyFollowed() ? "关闭「只看关注」查看全部真实内容，或点击右上角刷新。" : playbackFilter() !== null ? "清除右上角筛选，或稍后刷新查看真实录播。" : (isPlayback() ? "稍后刷新，查看真实录播。" : "稍后刷新，查看真实开播。")}</Text>
                <If when={onlyFollowed() && hasMorePage()}>
                  <Button accessibilityLabel="live-load-more" onPress={() => { void loadMoreLive(); }} disabled={loadingMore()} class="rounded-full" style={{ marginTop: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: loadMoreError() !== "" ? "#fff1f2" : "rgba(116,103,199,0.09)", borderWidth: 1, borderColor: loadMoreError() !== "" ? "#fecdd3" : "transparent" }}>
                    <Text style={{ fontSize: 12, color: loadMoreError() !== "" ? "#be123c" : "#564aa6" }}>{loadingMore() ? "正在加载更多…" : loadMoreError() !== "" ? "加载更多失败，点击重试" : "继续加载更多"}</Text>
                  </Button>
                </If>
              </View>
            </If>
          </If>

          <If when={feed() !== null && visible().length > 0}>
            <View style={{ gap: 16 }} testID="live-list">
              {rows().map((row) => (
                <View class="flex-row items-stretch" style={{ gap: 16 }}>
                  {row.items.map((item) => liveFeedCard(item, { followed: followedIds().has(Number(item.userId)) }))}
                  {Array.from({ length: liveRowFillerCount(row.items.length, columns()) }).map(() => (
                    <View style={{ flex: 1 }} />
                  ))}
                </View>
              ))}
            </View>

            <If when={showOngoingSection()}>
              <View style={{ marginTop: 22, gap: 10 }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{`正在公演 · ${ongoingShowCount()} 场`}</Text>
                  <Button accessibilityLabel="live-open-shows" onPress={() => props.onOpenShows()} class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, backgroundColor: "rgba(116,103,199,0.09)" }}>
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#564aa6" }}>查看全部公演</Text>
                  </Button>
                </View>
                <View style={{ gap: 12 }}>
                  {chunkItems(ongoingShowItems(), showColumns()).map((row) => (
                    <View class="flex-row items-stretch" style={{ gap: 12 }}>
                      {row.map((show) => showCard(show))}
                      {Array.from({ length: liveRowFillerCount(row.length, showColumns()) }).map(() => (
                        <View style={{ flex: 1 }} />
                      ))}
                    </View>
                  ))}
                </View>
              </View>
            </If>

            <View class="items-center" style={{ marginTop: 18, paddingBottom: 4 }}>
              <If when={loadingMore()}>
                <Text testID="live-list-footer" style={{ fontSize: 12, color: "#8e87a3" }}>正在加载更多…</Text>
              </If>
              <If when={!loadingMore() && loadMoreError() !== ""}>
                <Button accessibilityLabel="live-load-more" onPress={() => { void loadMoreLive(); }} class="rounded-full" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: "#fff1f2", borderWidth: 1, borderColor: "#fecdd3" }}>
                  <Text testID="live-list-footer" style={{ fontSize: 12, color: "#be123c" }}>加载更多失败，点击重试</Text>
                </Button>
              </If>
              <If when={!loadingMore() && loadMoreError() === "" && hasMorePage()}>
                <Button accessibilityLabel="live-load-more" onPress={() => { void loadMoreLive(); }} class="rounded-full" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: "rgba(116,103,199,0.09)" }}>
                  <Text testID="live-list-footer" style={{ fontSize: 12, color: "#564aa6" }}>继续滚动加载更多</Text>
                </Button>
              </If>
              <If when={!loadingMore() && noMore()}>
                <Text testID="live-list-footer" style={{ fontSize: 12, color: "#8e87a3" }}>{liveListFooter(onlyFollowed(), visible().length, isPlayback())}</Text>
              </If>
            </View>
          </If>
        </View>
      </Scroll>

      <If when={floatNotice() !== ""}>
        <View class="items-center" style={{ position: "absolute", top: 62, left: 0, right: 0, zIndex: 30, pointerEvents: "none" }}>
          <View testID="live-float-open-error" class="rounded-full" style={{ maxWidth: 580, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: "rgba(255,241,242,0.96)", borderWidth: 1, borderColor: "#fecdd3", boxShadow: [{ x: 0, y: 6, blur: 18, spread: 0, color: "rgba(55,42,108,0.12)" }] }}>
            <Text style={{ fontSize: 12, fontWeight: 600, lineHeight: 18, color: "#be123c" }}>{floatNotice()}</Text>
          </View>
        </View>
      </If>
    </View>
  );
}
