import { Clipboard, Image, List, Scroll, Storage, Text, View, WebView, createMotion, effect, reduceMotion, signal, windowSize } from "nsh";
import { Input, TitleBar } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { Window, currentWindow, displays, windows } from "nsh/desktop";
import type {
  LiveDetail,
  LiveFeed,
  LiveItem,
  Recording,
  ShowItem,
} from "desktop48-native";
import type { AppStore } from "../../app/store";
import { buildLivePlayerHtml, buildVodPlayerHtml, playerBaseUrl } from "../../player/island";
import { parsePlayerMessage, type LiveAction } from "../../player/protocol";
import { dockReserve, gridColumnCount } from "../../shared/lib/layout-view";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { ToastBanner } from "../../shared/ui/toast";
import { taskFileName } from "../downloads/downloads-view";
import {
  formatPlayNum,
  formatShowShortTime,
  showLockedHint,
  showPreviewClickAction,
  showStatusColor,
  showStatusLabel,
} from "../shows/show-view";
import {
  applyLiveFloatEvent,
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
  formatLiveClock,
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
  LIVE_IDLE_REFRESH_MS,
  ongoingShows,
  previewPlaybacks,
  previewPlaybacksTitle,
  previewShows,
  previewShowsTitle,
  shouldShowOngoingShowsInList,
  type LiveFloatState,
  type LiveFloatTopmost,
  type LiveRecord,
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

function LiveDanmakuBubble(props: { bubble: LiveBubble; index: number; fontSize: number; compact: boolean; plain: boolean }) {
  const bubble = props.bubble;
  const fontSize = props.fontSize;
  const author = bubble.nick.trim();
  const lineHeight = Math.round(fontSize * 1.35);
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
  /** 开播时间（毫秒时间戳），用于 MiniControls 的 LIVE 状态段。 */
  startTimeMs?: number;
  /** 直播详情携带的在线人数初始值。 */
  onlineNum?: number;
}) {
  const win = currentWindow();
  const initialPreference = props.topmostPreference();
  const initialPlacementSetting = props.store.snapshot().settings.find((item) => item.key === "danmakuPlacement")?.value;
  const initialDanmakuPlacement: LiveDanmakuPlacement = initialPlacementSetting === "left" ? "left" : "video";
  const initialChatroomAvailable = props.pocketChatroom !== false && props.store.account().userId !== "";
  const state = signal<LiveFloatState>(liveFloatInitialState(props.kind));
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
  let webViewRef: { evaluate(script: string): Promise<unknown> } | null = null;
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
    const layout = liveDanmakuLayout();
    return {
      position: "absolute" as const,
      left: layout.left,
      top: (isFullScreen() ? 0 : barHeight()) + layout.inset,
      zIndex: 29,
      alignItems: "flex-start" as const,
    };
  };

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
  }

  function chatErrorText(caught: unknown): string {
    return String(caught).replace(/^Error:\s*/, "");
  }

  function myChatUserId(): string {
    return props.store.account().userId || "";
  }

  function handleDisableNotice(notice: LiveDisableNotice, message: LiveDanmakuMessage) {
    const me = myChatUserId();
    const applies = notice.targetId === "" || notice.targetId === me;
    if (!applies) return;
    chatBarred.set(true);
    showChatNotice(message.text || "你已被禁言");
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
      showChatNotice("直播已结束");
      return;
    }
    if (message.liveRestream) {
      showChatNotice("直播流正在切换，请稍候…");
      return;
    }
    if (message.disableSpeak !== undefined) {
      handleDisableNotice(message.disableSpeak, message);
      if (message.text) {
        const noticeBubble = liveBubbleFromMessage(message, now, raw.uuid);
        if (noticeBubble) bubbles.set(appendLiveBubble(bubbles(), noticeBubble));
      }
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
    if (bubble) bubbles.set(appendLiveBubble(bubbles(), bubble));
  }

  function pollChatRoom(room: string, gen: number) {
    if (gen !== chatGeneration || chatPolling || chatroomId() !== room) return;
    chatPolling = true;
    try {
      const batch = props.store.live.pollChatroom(room);
      if (gen !== chatGeneration || chatroomId() !== room) return;
      chatConnected.set(batch.connected);
      chatStatus.set(batch.status || "idle");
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
      showChatProblem(`互动消息连接失败：${chatErrorText(caught)}`);
    }
  }

  async function sendBarrage() {
    if (barrageSending() || barrageComposing()) return;
    const text = barrageText().trim();
    if (!text) return;
    if (text.length > POCKET_DANMAKU_MAX_LENGTH) {
      showToast("弹幕不能超过 100 字");
      return;
    }
    const room = chatroomId();
    if (!room || !chatConnected()) {
      showToast("互动消息未连接，请稍后再试", "link");
      return;
    }
    if (chatBarred()) {
      showToast("你已被禁言，暂时无法发送弹幕", "link");
      return;
    }
    barrageSending.set(true);
    try {
      const result = await props.store.live.sendBarrage(room, props.liveId, text);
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
    if (props.kind !== "live" || recordingBusy()) return;
    recordingBusy.set(true);
    try {
      const filename = taskFileName(props.anchor || props.title || "直播", props.startTimeMs ?? Date.now(), "flv", " ");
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
    return () => {
      stopBounds();
      stopMode();
      if (toastTimer !== undefined) clearTimeout(toastTimer);
      if (composeFocusTimer !== undefined) {
        clearTimeout(composeFocusTimer);
        composeFocusTimer = undefined;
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

  function acceptMessage(raw: string) {
    const parsed = parsePlayerMessage(raw);
    if (parsed.ok) {
      if (parsed.message.kind === "fullscreen-request") {
        toggleWindowFullscreen();
        return;
      }
      if (parsed.message.kind === "fullscreen") {
        playerFullscreen.set(parsed.message.active);
        return;
      }
      if (parsed.message.kind === "live-action") {
        applyLiveAction(parsed.message.action, parsed.message.active);
        return;
      }
      if (parsed.message.kind === "meta") {
        videoAspect.set(parsed.message.aspect);
        fitToVideoAspect(parsed.message.aspect);
        return;
      }
    }
    const previous = state();
    const next = applyLiveFloatEvent(previous, parsed, props.kind);
    state.set(next);
    if (next.playing !== previous.playing) syncLevel(localTopmost(), next.playing);
    syncAwake(next.playing === true);
  }

  function acceptWebViewError(message: string) {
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
    if (props.url === "") return;
    try {
      const result = await Clipboard.writeText(props.url);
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
              onPress={() => win.close()}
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
        <View style={{ position: "absolute", top: barHeight() + 8, left: 10, right: 10, zIndex: 14, gap: 6, pointerEvents: "none" }}>
          <If when={state().error !== ""}>
            <View class="rounded-lg" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, backgroundColor: "rgba(58,23,36,0.94)", borderWidth: 1, borderColor: "rgba(253,164,175,0.28)" }}>
              <Text testID="live-float-error" style={{ fontSize: 10.5, lineHeight: 15, color: "#fecdd3" }}>{state().error}</Text>
            </View>
          </If>
        </View>
      </If>
      <View class="flex-1 min-h-0">
        <WebView
          ref={(node) => { webViewRef = node; if (node) webViewMounted.set(true); }}
          html={props.kind === "playback"
            ? buildVodPlayerHtml(props.url, props.title, props.cover, props.liveType, props.carouselUrls, props.carouselIntervalMs, false)
            : buildLivePlayerHtml(
              props.url,
              props.title,
              props.cover,
              props.liveType,
              props.carouselUrls,
              props.carouselIntervalMs,
              false,
              {
                chatroom: initialChatroomAvailable,
                startTimeMs: props.startTimeMs ?? 0,
                onlineNum: props.onlineNum ?? 0,
                danmakuPlacement: initialDanmakuPlacement,
              },
            )}
          baseUrl={playerBaseUrl(props.kind === "playback" ? "vod" : "live")}
          style={{ width: "100%", height: "100%" }}
          onMessage={(event) => acceptMessage(event.data)}
          onError={(event) => acceptWebViewError(event.message)}
        />
      </View>
      <If when={!state().ended}>
        <View
          class="flex-row items-center"
          style={{
            position: "absolute",
            right: 10,
            top: (isFullScreen() ? 0 : barHeight()) + liveInset() + Math.max(0, (liveFp(28, 44.8) - 32) / 2),
            zIndex: 30,
            gap: 4,
            pointerEvents: "box-none",
          }}
        >
          <If when={props.kind === "live"}>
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
      <If when={props.kind === "live" && state().ended && !playerFullscreen()}>
        <View
          class="items-center justify-center"
          testID="live-float-ended-card"
          style={{ position: "absolute", left: 0, right: 0, top: isFullScreen() ? 0 : barHeight(), bottom: 0, zIndex: 26, paddingLeft: 18, paddingRight: 18, backgroundColor: "rgba(12,9,24,0.58)" }}
        >
          <View
            class="items-center"
            style={{ width: "100%", maxWidth: 320, gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 18, borderRadius: 18, backgroundColor: "rgba(22,18,38,0.92)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)", boxShadow: [{ x: 0, y: 14, blur: 36, spread: -12, color: "rgba(0,0,0,0.72)" }] }}
          >
            <Text style={{ fontSize: 10.5, fontWeight: 600, letterSpacing: 1.4, color: "#b9aeea" }}>LIVE ENDED</Text>
            <Text style={{ fontSize: 17, fontWeight: 700, lineHeight: 23, color: "#ffffff", textAlign: "center", numberOfLines: 2 }}>
              {props.title}
            </Text>
            <If when={props.anchor !== ""}>
              <Text style={{ fontSize: 12, lineHeight: 17, color: "#c8c1df" }}>{props.anchor}</Text>
            </If>
            <Text testID="live-float-ended-watch" style={{ fontSize: 11.5, lineHeight: 16, color: "#c8c1df" }}>
              {`已观看 ${formatWatchDuration(watchMs())}`}
            </Text>
            <Text style={{ fontSize: 11, lineHeight: 16, color: "#8e87a3", textAlign: "center" }}>
              本场直播已结束，浮窗会保持打开
            </Text>
            <Button
              testID="live-float-ended-close"
              accessibilityLabel="live-float-ended-close"
              onPress={() => win.close()}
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
      <If when={props.kind === "live" && !playerFullscreen() && !state().ended && danmakuVisible() && chatroomId() !== ""}>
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
            />
          ))}
        </View>
      </If>
      <If when={props.kind === "live" && !playerFullscreen() && !state().ended && rankVisible() && rankUsers().length > 0}>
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
      <If when={props.kind === "live" && !playerFullscreen() && !state().ended && chatroomId() !== ""}>
        <View
          style={{ position: "absolute", left: 0, right: 0, bottom: liveComposeBottom(), zIndex: 22, alignItems: "center", gap: 5, pointerEvents: "box-none" }}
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
        <View class="flex-row justify-center" style={{ position: "absolute", left: 0, right: 0, top: barHeight() + 12, zIndex: 40, paddingLeft: 10, paddingRight: 10, pointerEvents: "none" }}>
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
    store.snapshot().settings.find((entry) => entry.key === "floatTopmost")?.value,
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
    });
  } catch (caught) {
    return { ok: false, error: errorText(caught) };
  }
}

export function LivePage(props: {
  store: AppStore;
  mode: () => "live" | "playback";
  onOpenLive: () => void;
  onOpenReplays: () => void;
  onOpenMember: (userId: number) => void;
  onOpenShows: () => void;
}) {
  const isPlayback = (): boolean => props.mode() === "playback";
  const feed = signal<LiveFeed | null>(null);
  const loading = signal(false);
  const error = signal("");
  const onlyFollowed = signal(false);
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
  let recordingPoll: number | undefined;
  let detailAwake = false;
  let pendingFloatId: string | null = null;
  let liveGeneration = 0;

  const items = (): LiveRecord[] => (feed() ? feed()!.items : []);
  const followedIds = (): Set<number> => followedUserIdSet(props.store.snapshot().members);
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
  const previewShowItems = (): ShowItem[] => previewShows(shows(), idleClock());
  const previewShowTitle = (): string => previewShowsTitle(shows(), idleClock());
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

  // 待机时每秒刷新已等待时间，每 120 秒自动检查真实开播；effect 清理在离开直播页/有直播后停止。
  effect(() => {
    if (!idleEmpty()) return;
    idleClock.set(Date.now());
    const clockTimer = setInterval(() => idleClock.set(Date.now()), 1000);
    const refreshTimer = setInterval(() => {
      if (!loading()) void refreshLive();
    }, LIVE_IDLE_REFRESH_MS);
    return () => {
      clearInterval(clockTimer);
      clearInterval(refreshTimer);
    };
  });

  function memberOf(userId: string) {
    const id = Number(userId);
    if (!Number.isFinite(id)) return undefined;
    return props.store.snapshot().members.find((entry) => entry.userId === id);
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

  async function refreshLive() {
    if (loading()) return;
    const generation = ++liveGeneration;
    loading.set(true);
    error.set("");
    loadMoreError.set("");
    if (!isPlayback()) void refreshShows();
    try {
      const page = isPlayback()
        ? await props.store.live.fetchPlaybacks("0")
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
      if (!isPlayback() && next.items.length === 0) void refreshIdlePlaybacks();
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
      const page = isPlayback()
        ? await props.store.live.fetchPlaybacks(cursor)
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

  async function openPreviewShow(show: ShowItem) {
    const action = showPreviewClickAction(show);
    if (action === "none") return;
    if (action === "hint") {
      floatNotice.set(showLockedHint(show));
      return;
    }
    const key = `show:${show.liveId}`;
    if (openingFloatKey() === key) return;
    openingFloatKey.set(key);
    floatNotice.set("");
    try {
      const playback = await props.store.shows.prepareOpenShowPlayback(show.liveId);
      if (playback.localUrl === "") {
        floatNotice.set("未获取到公演直播流地址");
        return;
      }
      const result = openLiveFloatWindow({
        store: props.store,
        liveId: show.liveId,
        kind: "live",
        url: playback.localUrl,
        title: show.title || show.subTitle || "公演直播",
        anchor: show.teams[0]?.teamName || "公演现场",
        avatar: show.coverUrl,
        cover: show.coverUrl,
        liveType: 1,
        liveMode: 0,
        source: "open",
        startTimeMs: show.startMs,
        pocketChatroom: false,
      });
      if (!result.ok) floatNotice.set(result.error);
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

  function playbackPreviewCard(item: LiveRecord) {
    return (
      <Button
        accessibilityLabel={`live-preview-playback-${item.liveId}`}
        onPress={() => { void openPreviewPlayback(item); }}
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
        <View style={{ width: "100%", aspectRatio: 1, backgroundColor: "#f3f1fa", position: "relative", overflow: "hidden" }}>
          <Image src={item.coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} onError={() => undefined} />
          <View class="rounded-full" style={{ position: "absolute", top: 8, left: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: "#7467c7" }}>
            <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>回放</Text>
          </View>
        </View>
        <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingTop: 9, paddingBottom: 10 }}>
          <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 21, color: "#1f1b2e", numberOfLines: 1 }}>{item.title || "未设置回放标题"}</Text>
          <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 3 }}>
            <Text style={{ flex: 1, fontSize: 12, color: "#68617c", overflow: "hidden" }}>{item.anchorName}</Text>
            <Text style={{ fontSize: 11, color: "#8e87a3" }}>{formatLiveClock(item.ctimeMs)}</Text>
          </View>
        </View>
      </Button>
    );
  }

  // Initial real request. There is no mock fallback: an error stays an error.
  void refreshLive();

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      {/* 左上 floating tabs: live / replays */}
      <View
        class="flex-row items-center"
        style={{
          position: "absolute", left: 12, top: 12, zIndex: 6,
          gap: 3, padding: 4, borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1, borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        <Button
          accessibilityLabel="live-tab-live"
          onPress={() => { if (isPlayback()) props.onOpenLive(); }}
          onMouseEnter={() => hoveredTab.set("live")}
          onMouseLeave={() => { if (hoveredTab() === "live") hoveredTab.set(""); }}
          class="flex-row items-center justify-center"
          style={{
            height: 32,
            gap: 6,
            paddingLeft: 15,
            paddingRight: 15,
            borderRadius: 999,
            backgroundColor: !isPlayback()
              ? "#7467c7"
              : hoveredTab() === "live" ? "rgba(116,103,199,0.11)" : "transparent",
            backgroundImage: !isPlayback() ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
            boxShadow: !isPlayback() ? [{ x: 0, y: 2, blur: 8, spread: -2, color: "rgba(116,103,199,0.36)" }] : undefined,
          }}
        >
          <Image src={UI_ICONS.dockLive} style={{ width: 14, height: 14, tintColor: !isPlayback() ? "#ffffff" : hoveredTab() === "live" ? "#564aa6" : "#68617c" }} />
          <Text style={{ fontSize: 13.5, fontWeight: !isPlayback() ? 600 : 500, lineHeight: 18, color: !isPlayback() ? "#ffffff" : hoveredTab() === "live" ? "#564aa6" : "#68617c" }}>直播</Text>
        </Button>
        <Button
          accessibilityLabel="live-tab-replay"
          onPress={() => { if (!isPlayback()) props.onOpenReplays(); }}
          onMouseEnter={() => hoveredTab.set("replay")}
          onMouseLeave={() => { if (hoveredTab() === "replay") hoveredTab.set(""); }}
          class="flex-row items-center justify-center"
          style={{
            height: 32,
            gap: 6,
            paddingLeft: 15,
            paddingRight: 15,
            borderRadius: 999,
            backgroundColor: isPlayback()
              ? "#7467c7"
              : hoveredTab() === "replay" ? "rgba(116,103,199,0.11)" : "transparent",
            backgroundImage: isPlayback() ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
            boxShadow: isPlayback() ? [{ x: 0, y: 2, blur: 8, spread: -2, color: "rgba(116,103,199,0.36)" }] : undefined,
          }}
        >
          <Image src={UI_ICONS.dockFilm} style={{ width: 14, height: 14, tintColor: isPlayback() ? "#ffffff" : hoveredTab() === "replay" ? "#564aa6" : "#68617c" }} />
          <Text style={{ fontSize: 13.5, fontWeight: isPlayback() ? 600 : 500, lineHeight: 18, color: isPlayback() ? "#ffffff" : hoveredTab() === "replay" ? "#564aa6" : "#68617c" }}>回放</Text>
        </Button>
      </View>

      {/* 右上 floating refresh capsule */}
      <View
        class="flex-row items-center gap-2"
        style={{
          position: "absolute", right: 12, top: 12, zIndex: 6,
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
        <FloatingRefreshButton accessibilityLabel="live-refresh" onPress={() => { void refreshLive(); }} disabled={loading()} loading={loading()} />
      </View>

      {/* 空态灵动岛：与左上 tab / 右上 dock 同用浅色磨砂玻璃，页面水平居中 */}
      <If when={feed() !== null && visible().length === 0}>
        <View class="flex-row justify-center" style={{ position: "absolute", left: 0, right: 0, top: 12, zIndex: 5 }}>
          <View class="flex-row items-center gap-3.5" style={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)", backdropFilter: "blur(18px) saturate(165%)", boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }] }}>
            <View class="rounded-full" style={{ width: 8, height: 8, backgroundColor: "#f43f5e", boxShadow: [{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(244,63,94,0.16)" }] }} />
            <View class="gap-0.5">
              <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 18, color: "#1f1b2e" }}>{isPlayback() ? "当前筛选下没有回放" : idleEmpty() ? "当前没有成员直播" : "当前筛选下没有直播"}</Text>
              <Text style={{ fontSize: 11, lineHeight: 15, color: "#68617c" }}>{isPlayback() ? "稍后刷新，查看真实录播" : idleEmpty() ? `监控中 · 每 120 秒自动刷新 · 已等待 ${formatIdleWait(idleElapsed())} · 上次检查 ${formatFetchedClock(feed()!.fetchedAtMs)}` : "稍后刷新，查看真实开播"}</Text>
            </View>
          </View>
        </View>
      </If>

      <Scroll class="flex-1 min-h-0" testID="live-scroll" onScroll={onLiveScroll} scrollEventThrottle={160}>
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
                      {row.map((item) => playbackPreviewCard(item))}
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
                <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{isPlayback() ? "暂无回放" : "暂时没有可显示的直播"}</Text>
                <Text style={{ fontSize: 12, color: "#8e87a3" }}>{onlyFollowed() ? "关闭「只看关注」查看全部真实内容，或点击右上角刷新。" : (isPlayback() ? "稍后刷新，查看真实录播。" : "稍后刷新，查看真实开播。")}</Text>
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
                  {row.items.map((item) => {
                    const followed = followedIds().has(Number(item.userId));
                    const selected = selectedId() === item.liveId;
                    const hovered = hoveredLiveId() === item.liveId;
                    const duration = liveDurationLabel(item.duration);
                    const memberId = Number(item.userId);
                    const canOpenMember = Number.isFinite(memberId) && memberId > 0;
                    const team = teamBadge(item.userId);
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
                            borderWidth: 1,
                            borderColor: selected ? "#7467c7" : hovered ? "rgba(116,103,199,0.42)" : followed ? "#e5a00d" : "rgba(116,103,199,0.10)",
                            boxShadow: selected || hovered
                              ? [{ x: 0, y: 8, blur: 20, spread: 0, color: "rgba(55,42,108,0.16)" }]
                              : followed
                                ? [{ x: 0, y: 0, blur: 0, spread: 1, color: "rgba(229,160,13,0.45)" }, { x: 0, y: 4, blur: 16, spread: -6, color: "rgba(229,160,13,0.48)" }]
                                : [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }],
                          }}
                        >
                          <Button
                            accessibilityLabel={`live-card-${item.liveId}`}
                            onPress={() => { void playLiveCard(item); }}
                            style={{ width: "100%", backgroundColor: "transparent" }}
                          >
                            <View style={{ width: "100%", aspectRatio: 1, backgroundColor: "#f3f1fa", overflow: "hidden", position: "relative" }}>
                              <If when={!failedCovers().has(item.liveId)}>
                                <Image src={item.coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} onError={() => markCoverFailed(item.liveId)} />
                              </If>
                              <If when={failedCovers().has(item.liveId)}>
                                <View class="flex-1 items-center justify-center" style={{ width: "100%", height: "100%" }}>
                                  <Text style={{ fontSize: 28, color: "#b4aecb" }}>▷</Text>
                                </View>
                              </If>
                              <View class="rounded-full" style={{ position: "absolute", top: 8, left: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: isPlayback() ? "#7467c7" : liveBadgeColor(item) }}>
                                <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16, color: "#ffffff" }}>{isPlayback() ? "回放" : liveBadgeLabel(item)}</Text>
                              </View>
                              <If when={followed}>
                                <View class="flex-row items-center gap-1 rounded-full" style={{ position: "absolute", top: 8, right: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, backgroundColor: "#e5a00d", backgroundImage: "linear-gradient(135deg, #fcd34d, #e5a00d)", boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(229,160,13,0.75)" }] }}>
                                  <Text style={{ fontSize: 11, lineHeight: 11, color: "#ffffff" }}>★</Text><Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 11, color: "#ffffff" }}>已关注</Text>
                                </View>
                              </If>
                              <If when={!isPlayback() && item.onlineUserNum > 0}>
                                <View class="flex-row items-center gap-1" style={{ position: "absolute", left: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)" }}>
                                  <Text style={{ fontSize: 9, lineHeight: 13, color: "#ffffff" }}>◉</Text>
                                  <Text style={{ fontSize: 12, lineHeight: 13, color: "#ffffff" }}>{formatOnlineCount(item.onlineUserNum)}</Text>
                                </View>
                              </If>
                              <If when={!isPlayback() && duration !== ""}>
                                <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)" }}>
                                  <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 14, color: "#ffffff" }}>{duration}</Text>
                                </View>
                              </If>
                            </View>
                            <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingTop: 9 }}>
                              <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 21, color: selected || hovered ? "#7467c7" : "#1f1b2e", numberOfLines: 1 }}>{item.title || "未设置直播标题"}</Text>
                            </View>
                          </Button>
                          <View style={{ width: "100%", paddingLeft: 11, paddingRight: 11, paddingBottom: 10, backgroundColor: "#ffffff", backgroundImage: followed ? "linear-gradient(180deg, rgba(255,255,255,0) 40%, rgba(229,160,13,0.07))" : undefined }}>
                            <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 8 }}>
                              <Button
                                accessibilityLabel={`live-anchor-${item.liveId}`}
                                onPress={() => props.onOpenMember(memberId)}
                                disabled={!canOpenMember}
                                class="rounded-md"
                                style={{ flex: 1, alignItems: "flex-start", paddingTop: 1, paddingBottom: 1, paddingRight: 4, backgroundColor: "transparent" }}
                              >
                                <Text style={{ fontSize: 12, color: "#433d57" }}>{item.anchorName}</Text>
                              </Button>
                              <If when={team !== null}>
                                <View class="rounded-full" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, backgroundColor: team!.color, backgroundImage: `linear-gradient(135deg, ${team!.gradientFrom}, ${team!.color})`, boxShadow: [{ x: 0, y: 2, blur: 6, spread: -2, color: team!.shadowColor }] }}>
                                  <Text style={{ fontSize: 11, fontWeight: 500, lineHeight: 16.5, color: "#ffffff" }}>{team!.label}</Text>
                                </View>
                              </If>
                            </View>
                            <Text style={{ marginTop: 6, fontSize: 12, color: "#8e87a3" }}>{`${formatLiveClock(item.ctimeMs)} 开播`}</Text>
                          </View>
                        </View>
                      </View>
                    );
                  })}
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
