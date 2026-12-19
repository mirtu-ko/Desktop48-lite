import { AudioPlayer, Image, List, Scroll, Text, Video, View, computed, effect, signal, windowSize, type ScrollEvent, type ScrollRef } from "nsh";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import type { AppStore } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { MOTION_SURFACE, SPIN_LOOP } from "../../shared/ui/chrome";
import { UI_ICONS } from "../../shared/ui/icons";
import { RoomsSectionSwitch } from "../rooms/RoomsSectionSwitch";
import { FanpaiComposer } from "../rooms/FanpaiComposer";
import {
  advanceMessageCursors,
  conversationTimeLabel,
  formatRelativeDate,
  isOutgoingMessage,
  mergeMessagePage,
  pocketSourceUrl,
  sortConversationHistory,
  toConversationPage,
  toDirectMessagePage,
  type PocketConversation,
  type PocketDirectMessage,
} from "./messages-view";

const C = {
  pink: "#ec4899",
  pinkDeep: "#be185d",
  pinkInk: "#9d174d",
  pinkSoft: "rgba(236,72,153,0.14)",
  text: "#1f1b2e",
  regular: "#433d57",
  secondary: "#68617c",
  placeholder: "#9a94ab",
  border: "#e8e3f4",
  borderSoft: "rgba(232,227,244,0.9)",
  fill: "#f5f3fb",
  fillLight: "#faf8fd",
  bg: "#ffffff",
  danger: "#be123c",
  dangerBg: "#fff1f2",
  dangerBorder: "#fecdd3",
} as const;

const CARD_STYLE = {
  backgroundColor: "rgba(255,255,255,0.8)",
  borderWidth: 1,
  borderColor: C.borderSoft,
  borderRadius: 18,
  backdropFilter: "blur(18px) saturate(150%)",
  boxShadow: [
    { x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" },
    { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
  ],
};

function errorText(caught: unknown): string {
  if (caught instanceof Error) return caught.message.trim();
  return String(caught ?? "").replace(/^Error:\s*/, "").trim();
}

function pocketAuthErrorMessage(caught: unknown): string {
  let message = errorText(caught);
  message = message
    .replace(/^Error invoking remote method '[^']*':\s*Error:\s*/, "")
    .replace(/^Error:\s*/, "")
    .trim();
  if (!message) return "操作失败，请稍后重试";
  if (message.includes("今日已领取") || message.includes("今日已签到")) return "今日已领取，明天再来";
  return message;
}

function initialOf(name: string): string {
  const chars = Array.from((name || "").trim());
  return chars[0] ? chars[0].toUpperCase() : "?";
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// ===== 语音互斥（模块级单例，对照旧版 utils/voice-solo.ts） =====
let activeVoicePause: (() => void) | null = null;

function MessageVoiceBar(props: {
  id: string;
  src: string;
  initialDuration: number;
  active: () => boolean;
}) {
  const playing = signal(false);
  const current = signal(0);
  const duration = signal(props.initialDuration > 0 ? props.initialDuration : 0);
  const failed = signal(false);
  let player: AudioPlayer | null = null;

  function pause() {
    if (activeVoicePause === pause) activeVoicePause = null;
    if (player) {
      try {
        player.pause();
      } catch {
        // 已释放 / 尚未加载时 pause 可忽略
      }
    }
    if (playing()) playing.set(false);
  }

  function ensurePlayer(): AudioPlayer {
    if (player) return player;
    const created = new AudioPlayer(props.src);
    created.on("load", (event) => {
      if (player !== created) return;
      if (Number.isFinite(event.duration) && event.duration > 0) duration.set(event.duration);
    });
    created.on("progress", (progress) => {
      if (player !== created) return;
      if (Number.isFinite(progress.currentTime)) current.set(Math.max(0, progress.currentTime));
      if (Number.isFinite(progress.duration) && progress.duration > 0) duration.set(progress.duration);
    });
    created.on("end", () => {
      if (player !== created) return;
      if (activeVoicePause === pause) activeVoicePause = null;
      playing.set(false);
      current.set(0);
    });
    created.on("error", () => {
      if (player !== created) return;
      failed.set(true);
      pause();
    });
    player = created;
    return created;
  }

  function toggle() {
    if (playing()) {
      pause();
      return;
    }
    if (failed() || !props.src) return;
    if (activeVoicePause && activeVoicePause !== pause) activeVoicePause();
    activeVoicePause = pause;
    try {
      const created = ensurePlayer();
      if (created.state === "ended") created.seek(0);
      void created
        .play()
        .then(() => {
          if (player === created && activeVoicePause === pause) playing.set(true);
        })
        .catch(() => {
          if (activeVoicePause === pause) activeVoicePause = null;
          playing.set(false);
          failed.set(true);
        });
    } catch {
      if (activeVoicePause === pause) activeVoicePause = null;
      failed.set(true);
    }
  }

  // 换源 / 卸载：先停手并释放旧播放器。
  effect(() => {
    const src = props.src;
    const initial = props.initialDuration > 0 ? props.initialDuration : 0;
    void src;
    current.set(0);
    duration.set(initial);
    failed.set(false);
    return () => {
      pause();
      if (player) {
        try {
          player.dispose();
        } catch {
          // 已释放
        }
        player = null;
      }
    };
  });

  effect(() => {
    if (!props.active()) pause();
  });

  const timeText = () => {
    const total = duration();
    const currentValue = playing() || current() > 0 ? current() : total;
    return formatDuration(currentValue);
  };
  const ratioText = () => {
    const total = duration();
    if (total <= 0) return "0%" as `${number}%`;
    return `${Math.round(Math.min(1, Math.max(0, current() / total)) * 100)}%` as `${number}%`;
  };

  return (
    <View>
      <If when={!failed()}>
        <View
          class="flex-row items-center"
          style={{
            gap: 8,
            minWidth: 168,
            paddingLeft: 10,
            paddingRight: 10,
            paddingTop: 5,
            paddingBottom: 5,
            borderRadius: 10,
            backgroundColor: C.pinkSoft,
          }}
        >
          <Button
            testID={`message-voice-toggle-${props.id}`}
            accessibilityLabel={`message-voice-toggle-${props.id}`}
            onPress={toggle}
            class="items-center justify-center rounded-full"
            style={{ width: 24, height: 24, flexShrink: 0, backgroundColor: C.pink }}
          >
            <If when={playing()}>
              <Image src={UI_ICONS.pauseFilled} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
            </If>
            <If when={!playing()}>
              <Image src={UI_ICONS.play} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
            </If>
          </Button>
          <Button
            testID={`message-voice-track-${props.id}`}
            accessibilityLabel={`message-voice-track-${props.id}`}
            onPress={toggle}
            class="flex-1"
            style={{
              position: "relative",
              height: 4,
              minWidth: 64,
              borderRadius: 2,
              backgroundColor: "rgba(236,72,153,0.18)",
            }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                bottom: 0,
                width: ratioText(),
                borderRadius: 2,
                backgroundColor: C.pink,
              }}
            />
          </Button>
          <Text style={{ flexShrink: 0, minWidth: 30, textAlign: "right", fontSize: 11, color: C.secondary }}>
            {timeText()}
          </Text>
        </View>
      </If>
      <If when={failed()}>
        <Text style={{ fontSize: 12, color: C.placeholder }}>[语音加载失败]</Text>
      </If>
    </View>
  );
}

function MessageVideo(props: {
  id: string;
  src: string;
  poster: string;
  active: () => boolean;
}) {
  const playing = signal(false);
  const failed = signal(false);

  effect(() => {
    const src = props.src;
    const poster = props.poster;
    void src;
    void poster;
    playing.set(false);
    failed.set(false);
    return () => playing.set(false);
  });

  effect(() => {
    if (!props.active()) playing.set(false);
  });

  return (
    <View
      style={{
        position: "relative",
        width: 280,
        maxWidth: "100%",
        height: 158,
        borderRadius: 10,
        overflow: "hidden",
        backgroundColor: "#000000",
      }}
    >
      <If when={!failed()}>
        <Video
          src={props.src}
          poster={props.poster || undefined}
          paused={!playing()}
          onEnd={() => playing.set(false)}
          onError={() => {
            failed.set(true);
            playing.set(false);
          }}
          style={{ width: 280, height: 158, borderRadius: 10, backgroundColor: "#000000" }}
        />
        <Button
          testID={`message-video-${props.id}`}
          accessibilityLabel={`message-video-${props.id}`}
          onPress={() => playing.set(!playing())}
          class="items-center justify-center"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            borderRadius: 10,
            backgroundColor: playing() ? "transparent" : "rgba(0,0,0,0.22)",
          }}
        >
          <If when={!playing()}>
            <View
              class="items-center justify-center"
              style={{
                width: 42,
                height: 42,
                borderRadius: 999,
                backgroundColor: "rgba(0,0,0,0.42)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.5)",
              }}
            >
              <Image src={UI_ICONS.play} style={{ width: 16, height: 16, tintColor: "#ffffff" }} />
            </View>
          </If>
        </Button>
      </If>
      <If when={failed()}>
        <View class="items-center justify-center" style={{ width: 280, height: 158 }}>
          <Text style={{ fontSize: 12, color: C.placeholder }}>[视频加载失败]</Text>
        </View>
      </If>
    </View>
  );
}

export function MessagesPage(props: {
  store: AppStore;
  active: () => boolean;
  onOpenRooms: () => void;
  onOpenAccount: () => void;
}) {
  const account = () => props.store.account();
  const selected = signal<PocketConversation | null>(null);
  const composerOpen = signal(false);

  // ===== 会话列表分页 =====
  const conversationItems = signal<PocketConversation[]>([]);
  const conversationCursor = signal(0);
  const conversationLoading = signal(false);
  const conversationError = signal("");
  const conversationSeen = new Set<number>();
  let conversationRevision = 0;
  let conversationRequestedCursor = 0;

  // ===== 聊天记录分页 =====
  const historyItems = signal<PocketDirectMessage[]>([]);
  const historyCursor = signal(0);
  const historyLoading = signal(false);
  const historyError = signal("");
  const historySeen = new Set<number>();
  let historyRevision = 0;
  let historyRequestedCursor = 0;

  const failedAvatars = signal<Set<string>>(new Set<string>());
  const failedImages = signal<Set<string>>(new Set<string>());
  const imageSizes = signal<Map<string, { width: number; height: number }>>(new Map());
  let conversationRef: ScrollRef | undefined;
  let historyRef: ScrollRef | undefined;
  let historyScrollTop = 0;
  let historyContentHeight = 0;
  let pendingAnchor: { height: number; top: number } | null = null;

  function markAvatarFailed(url: string) {
    if (!url || failedAvatars().has(url)) return;
    const next = new Set(failedAvatars());
    next.add(url);
    failedAvatars.set(next);
  }

  function markImageFailed(key: string) {
    if (failedImages().has(key)) return;
    const next = new Set(failedImages());
    next.add(key);
    failedImages.set(next);
  }

  function cancelConversationsPending() {
    conversationRevision++;
    conversationLoading.set(false);
  }

  function resetConversations() {
    cancelConversationsPending();
    conversationItems.set([]);
    conversationCursor.set(0);
    conversationError.set("");
    conversationRequestedCursor = 0;
    conversationSeen.clear();
  }

  function cancelHistoryPending() {
    historyRevision++;
    historyLoading.set(false);
  }

  function resetHistory() {
    cancelHistoryPending();
    historyItems.set([]);
    historyCursor.set(0);
    historyError.set("");
    historyRequestedCursor = 0;
    historySeen.clear();
    pendingAnchor = null;
  }

  function selectConversation(next: PocketConversation | null) {
    resetHistory();
    selected.set(next);
  }

  async function loadConversations(from = 0): Promise<boolean> {
    if (conversationLoading()) return false;
    const request = conversationRevision;
    conversationRequestedCursor = from;
    conversationLoading.set(true);
    conversationError.set("");
    try {
      const page = await props.store.messages.fetchConversations(from);
      if (request !== conversationRevision) return false;
      const items = toConversationPage(page.items as unknown[]);
      const next = mergeMessagePage(conversationItems(), items, from);
      conversationItems.set(next);
      const cursor = advanceMessageCursors(conversationSeen, from, items.length, page.lastTime);
      conversationCursor.set(cursor);
      if (from === 0) {
        props.store.messages.setUnread(next.some((item) => item.unreadCount > 0));
      } else if (items.some((item) => item.unreadCount > 0)) {
        props.store.messages.setUnread(true);
      }
      // 刷新后选中项可能带上新的未读数 / 预览，跟随更新但不重拉历史（除非来了新未读）。
      const current = selected();
      if (current) {
        const updated = next.find((row) => row.id === current.id);
        if (updated) openConversation(updated);
      }
      return true;
    } catch (caught) {
      if (request === conversationRevision) conversationError.set(pocketAuthErrorMessage(caught));
      return false;
    } finally {
      if (request === conversationRevision) conversationLoading.set(false);
    }
  }

  async function loadHistory(from = 0): Promise<boolean> {
    if (historyLoading()) return false;
    const targetUserId = selected()?.targetUserId ?? "";
    if (!targetUserId) {
      historyError.set("当前无法读取此会话的聊天记录");
      return false;
    }
    const request = historyRevision;
    historyRequestedCursor = from;
    historyLoading.set(true);
    historyError.set("");
    try {
      const page = await props.store.messages.fetchMessages(targetUserId, from);
      if (request !== historyRevision) return false;
      const items = toDirectMessagePage(page.items as unknown[]);
      const next = mergeMessagePage(historyItems(), items, from);
      historyItems.set(next);
      const cursor = advanceMessageCursors(historySeen, from, items.length, page.lastTime);
      historyCursor.set(cursor);
      return true;
    } catch (caught) {
      if (request === historyRevision) historyError.set(pocketAuthErrorMessage(caught));
      return false;
    } finally {
      if (request === historyRevision) historyLoading.set(false);
    }
  }

  function scrollHistoryToBottomSoon(conversationId: string) {
    setTimeout(() => {
      if (selected()?.id !== conversationId) return;
      try {
        historyRef?.scrollToEnd({ animated: false });
      } catch {
        // 列表已卸载或尚无内容
      }
    }, 50);
  }

  /**
   * 拉取聊天记录并把滚动位置定住：首屏 / 刷新滚到底；加载更早时按内容高度增量平移视口，
   * 让原本读的那条消息停在原位。
   */
  async function loadHistoryAt(from: number, older: boolean): Promise<boolean> {
    const conversation = selected();
    if (!conversation) return false;
    const anchor = older ? { height: historyContentHeight, top: historyScrollTop } : null;
    const applied = await loadHistory(from);
    if (!applied) return false;
    if (
      selected()?.id !== conversation.id ||
      selected()?.targetUserId !== conversation.targetUserId
    ) {
      return applied;
    }
    if (older && anchor) {
      pendingAnchor = anchor;
      setTimeout(() => {
        if (pendingAnchor === anchor) pendingAnchor = null;
      }, 1200);
    } else if (!older) {
      scrollHistoryToBottomSoon(conversation.id);
    }
    return applied;
  }

  function handleHistoryContentLayout(event: { bounds: { size: { height: number } } }) {
    const nextHeight = event.bounds.size.height;
    historyContentHeight = nextHeight;
    if (pendingAnchor) {
      const anchor = pendingAnchor;
      pendingAnchor = null;
      const target = Math.max(0, anchor.top + (nextHeight - anchor.height));
      setTimeout(() => {
        try {
          historyRef?.scrollTo({ y: target, animated: false });
        } catch {
          // 已切换会话
        }
      }, 0);
    }
  }

  function clearConversationUnread(id: string) {
    const rows = conversationItems();
    if (!rows.some((row) => row.id === id && row.unreadCount > 0)) return;
    const next = rows.map((row) => (row.id === id ? { ...row, unreadCount: 0 } : row));
    conversationItems.set(next);
    const current = selected();
    if (current?.id === id && current.unreadCount > 0) selected.set({ ...current, unreadCount: 0 });
    props.store.messages.setUnread(next.some((row) => row.unreadCount > 0));
  }

  function clearUnreadAfterLoad(conversation: PocketConversation, load: () => Promise<boolean>) {
    void load().then((applied) => {
      if (applied && selected()?.id === conversation.id) clearConversationUnread(conversation.id);
    });
  }

  function openConversation(conversation: PocketConversation) {
    const current = selected();
    if (current && conversation.id === current.id && conversation.targetUserId === current.targetUserId) {
      selected.set(conversation);
      if (conversation.targetUserId && conversation.unreadCount > 0) {
        clearUnreadAfterLoad(conversation, () => loadHistoryAt(0, false));
      }
      return;
    }
    composerOpen.set(false);
    selectConversation(conversation);
    if (conversation.targetUserId) {
      clearUnreadAfterLoad(conversation, () => loadHistoryAt(0, false));
    }
  }

  function refreshConversations() {
    if (!account().loggedIn) return;
    void loadConversations(0);
  }

  function refreshHistory() {
    if (!selected()?.targetUserId) return;
    void loadHistoryAt(0, false);
  }

  function retryHistory() {
    const older = historyItems().length > 0;
    void loadHistoryAt(older ? historyRequestedCursor : 0, older);
  }

  function onFanpaiSent() {
    if (selected()?.targetUserId) void loadHistoryAt(0, false);
    void loadConversations(0);
  }

  // ===== 账号 / 页面激活生命周期 =====
  function accountKeyOf(acct: ReturnType<typeof account>): string {
    return `${acct.loggedIn ? 1 : 0}|${acct.userId}|${acct.savedAtMs}|${acct.accountId}`;
  }
  let lastAccountKey = "";
  let lastPageActive = false;

  effect(() => {
    const acct = account();
    const active = props.active();
    const key = accountKeyOf(acct);
    if (key !== lastAccountKey) {
      const hadAccount = lastAccountKey !== "";
      lastAccountKey = key;
      lastPageActive = active;
      composerOpen.set(false);
      resetConversations();
      resetHistory();
      selected.set(null);
      pendingAnchor = null;
      if (hadAccount) {
        try {
          conversationRef?.scrollTo({ y: 0, animated: false });
          historyRef?.scrollTo({ y: 0, animated: false });
        } catch {
          // 列表尚未挂载
        }
      }
      if (active) {
        if (acct.loggedIn) {
          void loadConversations(0);
          void props.store.messages.refreshUnread();
        } else {
          void props.store.messages.refreshUnread();
        }
      }
      return;
    }
    if (active === lastPageActive) return;
    lastPageActive = active;
    if (!active) {
      cancelConversationsPending();
      return;
    }
    if (acct.loggedIn) void loadConversations(0);
    void props.store.messages.refreshUnread();
  });

  // 页面刷新入口（Cmd/Ctrl+R 与 Dock 双击）与回顶滚动注册。
  effect(() => {
    const scrollerGetter = () => historyRef;
    const refresher = () => {
      if (!account().loggedIn) return;
      refreshConversations();
      refreshHistory();
    };
    registerPageScroller("messages", scrollerGetter);
    registerPageRefresh("messages", refresher);
    return () => {
      unregisterPageScroller("messages", scrollerGetter);
      unregisterPageRefresh("messages", refresher);
      cancelConversationsPending();
      resetHistory();
    };
  });

  function handleHistoryScroll(event: ScrollEvent) {
    historyScrollTop = event.offset.y;
    reportPageScroll("messages", event);
  }

  const sideWidth = (): number => {
    const width = windowSize().width;
    if (width <= 620) return Math.min(190, Math.max(138, Math.round(width * 0.31)));
    return Math.min(300, Math.max(240, Math.round(width * 0.3)));
  };
  const bubbleMaxWidth = (): number => {
    const width = windowSize().width;
    return Math.min(560, Math.max(180, Math.round((width - sideWidth() - 96) * 0.82)));
  };

  function imageBox(key: string): { width: number; height: number } {
    const natural = imageSizes().get(key);
    if (!natural || natural.width <= 0 || natural.height <= 0) return { width: 200, height: 130 };
    const scale = Math.min(260 / natural.width, 240 / natural.height, 1);
    return {
      width: Math.max(1, Math.round(natural.width * scale)),
      height: Math.max(1, Math.round(natural.height * scale)),
    };
  }

  const messagesChronological = computed(() => sortConversationHistory(historyItems()));

  /** 虚拟列表行会被回收：所有随消息变化的读取都封装成闭包，供 JSX 绑定在换项时重算。 */
  function renderDirectMessage(message: () => PocketDirectMessage) {
    const outgoing = () => isOutgoingMessage(message(), String(account().userId || ""));
    const metaTime = () => formatRelativeDate(message().timestamp) ?? "";
    const imageUrl = () => pocketSourceUrl(message().image);
    const imageKey = () => message().id;
    const box = () => imageBox(imageKey());
    const imageFailed = () => failedImages().has(imageKey());
    return (
      <View
        testID={`message-row-${message().id}`}
        class="flex-col"
        style={{
          alignItems: outgoing() ? "flex-end" : "flex-start",
          gap: 4,
        }}
      >
        <View class="flex-row items-baseline" style={{ gap: 8 }}>
          <Text style={{ fontSize: 11, color: C.secondary }}>
            {outgoing() ? "我" : message().senderName || selected()?.name || "未知会话"}
          </Text>
          <If when={metaTime() !== ""}>
            <Text style={{ fontSize: 11, color: C.secondary }}>{metaTime()}</Text>
          </If>
        </View>
        <View
          style={{
            maxWidth: bubbleMaxWidth(),
            overflow: "hidden",
            paddingLeft: message().image !== "" || message().audio || message().video ? 0 : 12,
            paddingRight: message().image !== "" || message().audio || message().video ? 0 : 12,
            paddingTop: message().image !== "" || message().audio || message().video ? 0 : 8,
            paddingBottom: message().image !== "" || message().audio || message().video ? 0 : 8,
            borderRadius: 12,
            backgroundColor: outgoing()
              ? "rgba(236,72,153,0.15)"
              : C.fill,
          }}
        >
          <If when={message().text !== ""}>
            <Text
              style={{
                fontSize: 13,
                lineHeight: 21,
                color: C.regular,
              }}
            >
              {message().text}
            </Text>
          </If>
          <If when={message().image !== ""}>
            <If when={!imageFailed()}>
              <Image
                testID={`message-image-${message().id}`}
                src={imageUrl()}
                onLoad={(event) => {
                  const key = imageKey();
                  const next = new Map(imageSizes());
                  next.set(key, {
                    width: event.size.width,
                    height: event.size.height,
                  });
                  imageSizes.set(next);
                }}
                onError={() => markImageFailed(imageKey())}
                style={{
                  display: "block",
                  width: box().width,
                  height: box().height,
                  borderRadius: 8,
                  backgroundColor: C.fill,
                  objectFit: "contain",
                }}
              />
            </If>
            <If when={imageFailed()}>
              <View
                class="items-center justify-center"
                style={{ width: 180, height: 110, borderRadius: 8, backgroundColor: C.fill }}
              >
                <Text style={{ fontSize: 12, color: C.placeholder }}>[图片加载失败]</Text>
              </View>
            </If>
          </If>
          <If when={!!message().audio}>
            <MessageVoiceBar
              id={message().id}
              src={message().audio?.url ?? ""}
              initialDuration={message().audio?.duration ?? 0}
              active={props.active}
            />
          </If>
          <If when={!!message().video}>
            <MessageVideo
              id={message().id}
              src={message().video?.url ?? ""}
              poster={message().video?.poster ?? ""}
              active={props.active}
            />
          </If>
        </View>
      </View>
    );
  }

  return (
    <View
      testID="messages-page"
      class="flex-1 min-h-0"
      style={{ position: "relative", overflow: "hidden" }}
    >
      <View
        class="flex-1 min-h-0 flex-row"
        style={{
          gap: 14,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 14,
          paddingBottom: dockReserve(windowSize().height),
        }}
      >
        <If when={!account().loggedIn}>
          <View class="flex-1 items-center justify-center">
            <View
              testID="messages-gate"
              class="items-center rounded-2xl"
              style={{
                width: 540,
                paddingLeft: 38,
                paddingRight: 38,
                paddingTop: 36,
                paddingBottom: 34,
                gap: 14,
                backgroundColor: "rgba(255,255,255,0.9)",
                borderWidth: 1,
                borderColor: C.border,
                boxShadow: [{ x: 0, y: 12, blur: 32, spread: 0, color: "rgba(55,42,108,0.08)" }],
              }}
            >
              <View
                class="items-center justify-center rounded-full"
                style={{
                  width: 76,
                  height: 76,
                  borderRadius: 999,
                  backgroundColor: "rgba(236,72,153,0.12)",
                  borderWidth: 1,
                  borderColor: "rgba(236,72,153,0.22)",
                }}
              >
                <Image src={UI_ICONS.chatLine} style={{ width: 30, height: 30, tintColor: C.pink }} />
              </View>
              <Text style={{ fontSize: 19, fontWeight: 700, color: C.text }}>登录后查看消息</Text>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary, textAlign: "center" }}>
                消息页展示口袋48账号的私信会话，登录后可读文字、图片、语音、视频与翻牌问答。
              </Text>
              <View class="flex-row items-center" style={{ gap: 8, marginTop: 2 }}>
                {[
                  { icon: UI_ICONS.chatLine, label: "私信会话" },
                  { icon: UI_ICONS.dockShows, label: "语音消息" },
                  { icon: UI_ICONS.camera, label: "视频与翻牌" },
                ].map((point) => (
                  <View
                    class="flex-row items-center"
                    style={{
                      gap: 5,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 5,
                      paddingBottom: 5,
                      borderRadius: 999,
                      backgroundColor: C.fill,
                    }}
                  >
                    <Image src={point.icon} style={{ width: 12, height: 12, tintColor: C.pinkDeep }} />
                    <Text style={{ fontSize: 11, fontWeight: 500, color: C.secondary }}>{point.label}</Text>
                  </View>
                ))}
              </View>
              <Button
                testID="messages-open-account"
                accessibilityLabel="messages-open-account"
                onPress={props.onOpenAccount}
                class={`rounded-full items-center justify-center ${MOTION_SURFACE}`}
                style={{
                  marginTop: 4,
                  paddingLeft: 24,
                  paddingRight: 24,
                  paddingTop: 10,
                  paddingBottom: 10,
                  backgroundImage: "linear-gradient(135deg, #f472b6, #ec4899)",
                  boxShadow: [{ x: 0, y: 8, blur: 18, spread: -4, color: "rgba(236,72,153,0.45)" }],
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>去设置页登录</Text>
              </Button>
            </View>
          </View>
        </If>

        <If when={account().loggedIn}>
          {/* 左栏：会话列表 */}
          <View
            testID="messages-sidebar"
            class="flex-col min-h-0"
            style={{ width: sideWidth(), flexShrink: 0, ...CARD_STYLE }}
          >
            <View
              class="flex-row items-center"
              style={{ flexShrink: 0, gap: 10, paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 10 }}
            >
              <View
                class="items-center justify-center"
                style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: C.pinkSoft }}
              >
                <Image src={UI_ICONS.chatLine} style={{ width: 18, height: 18, tintColor: C.pink }} />
              </View>
              <View class="flex-1 min-w-0">
                <Text style={{ fontSize: 15, fontWeight: 600, lineHeight: 20, color: C.text }}>消息</Text>
                <Text style={{ fontSize: 11, lineHeight: 15, color: C.secondary, marginTop: 1 }}>
                  {`${conversationItems().length} 个会话`}
                </Text>
              </View>
              <Button
                testID="messages-refresh-sessions"
                accessibilityLabel="刷新会话列表"
                onPress={refreshConversations}
                disabled={conversationLoading()}
                class="items-center justify-center rounded-full"
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  backgroundColor: C.fill,
                  borderWidth: 1,
                  borderColor: C.border,
                }}
              >
                <If when={conversationLoading()}>
                  <Text style={{ fontSize: 12, fontWeight: 700, color: C.secondary }}>…</Text>
                </If>
                <If when={!conversationLoading()}>
                  <Image src={UI_ICONS.refresh} style={{ width: 13, height: 13, tintColor: C.secondary }} />
                </If>
              </Button>
            </View>

            <RoomsSectionSwitch
              store={props.store}
              active="messages"
              onOpenRooms={props.onOpenRooms}
              onOpenMessages={() => {}}
            />

            <Scroll
              ref={(node) => {
                conversationRef = node ?? undefined;
              }}
              class="flex-1 min-h-0"
              contentStyle={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 8 }}
            >
              {conversationItems().map((session) => {
                const active = selected()?.id === session.id;
                const avatarUrl = pocketSourceUrl(session.avatar);
                const showAvatar = avatarUrl !== "" && !failedAvatars().has(avatarUrl);
                const timeText = conversationTimeLabel(session.timestamp);
                return (
                  <Button
                    testID={`conversation-${session.id}`}
                    accessibilityLabel={`conversation-${session.id}`}
                    onPress={() => openConversation(session)}
                    hoverStyle={{ backgroundColor: C.fillLight }}
                    class={`flex-row items-center ${MOTION_SURFACE}`}
                    style={{
                      boxSizing: "border-box",
                      gap: 10,
                      width: "100%",
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 8,
                      paddingBottom: 8,
                      borderRadius: 10,
                      backgroundColor: active ? C.pinkSoft : "transparent",
                    }}
                  >
                    <View
                      class="items-center justify-center rounded-full overflow-hidden"
                      style={{
                        position: "relative",
                        width: 34,
                        height: 34,
                        flexShrink: 0,
                        backgroundImage: "linear-gradient(135deg, #f9a8d4, #ec4899)",
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>
                        {initialOf(session.name)}
                      </Text>
                      <If when={showAvatar}>
                        <Image
                          src={avatarUrl}
                          onError={() => markAvatarFailed(avatarUrl)}
                          style={{
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: 34,
                            height: 34,
                            borderRadius: 999,
                            objectFit: "cover",
                          }}
                        />
                      </If>
                    </View>
                    <View class="flex-1 min-w-0" style={{ gap: 3 }}>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          lineHeight: 18,
                          color: active ? C.pinkDeep : C.text,
                          numberOfLines: 1,
                        }}
                      >
                        {session.name}
                      </Text>
                      <If when={session.preview !== ""}>
                        <Text style={{ fontSize: 11, lineHeight: 15, color: C.secondary, numberOfLines: 1 }}>
                          {session.preview}
                        </Text>
                      </If>
                    </View>
                    <View class="items-end" style={{ flexShrink: 0, gap: 3 }}>
                      <If when={timeText !== ""}>
                        <Text style={{ fontSize: 11, lineHeight: 15, color: C.secondary }}>{timeText}</Text>
                      </If>
                      <If when={session.unreadCount > 0}>
                        <View
                          testID={`conversation-unread-${session.id}`}
                          accessibilityLabel={`${session.unreadCount} 条未读`}
                          class="items-center justify-center"
                          style={{
                            minWidth: 16,
                            height: 16,
                            paddingLeft: 4,
                            paddingRight: 4,
                            borderRadius: 999,
                            backgroundColor: "#ef4444",
                          }}
                        >
                          <Text style={{ fontSize: 9, fontWeight: 700, lineHeight: 11, color: "#ffffff" }}>
                            {session.unreadCount > 99 ? "99+" : String(session.unreadCount)}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </Button>
                );
              })}

              <If when={conversationLoading()}>
                <View testID="messages-sessions-loading" class="flex-row items-center justify-center" style={{ paddingTop: 12, paddingBottom: 12, gap: 8 }}>
                  <View class={SPIN_LOOP} style={{ width: 14, height: 14, borderRadius: 999, borderWidth: 2, borderColor: "#f7d4e5", borderTopColor: C.pink }} />
                  <Text style={{ fontSize: 12, color: C.secondary }}>正在加载会话…</Text>
                </View>
              </If>
              <If when={!conversationLoading() && conversationError() !== ""}>
                <View testID="messages-sessions-error" class="items-center" style={{ paddingTop: 10, paddingBottom: 10, gap: 8 }}>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: C.danger, textAlign: "center" }}>
                    {conversationError()}
                  </Text>
                  <Button
                    testID="messages-sessions-retry"
                    accessibilityLabel="messages-sessions-retry"
                    onPress={() => { void loadConversations(conversationRequestedCursor); }}
                    class="rounded-full"
                    style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: C.fill }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: 600, color: C.regular }}>重试</Text>
                  </Button>
                </View>
              </If>
              <If
                when={
                  !conversationLoading() &&
                  conversationError() === "" &&
                  conversationItems().length === 0
                }
              >
                <View class="items-center justify-center" style={{ paddingTop: 14, paddingBottom: 14 }}>
                  <Text style={{ fontSize: 12, color: C.placeholder }}>暂无会话</Text>
                </View>
              </If>
              <If
                when={
                  !conversationLoading() &&
                  conversationError() === "" &&
                  conversationItems().length > 0 &&
                  conversationCursor() !== 0
                }
              >
                <View class="items-center" style={{ paddingTop: 10, paddingBottom: 8 }}>
                  <Button
                    testID="messages-load-more-sessions"
                    accessibilityLabel="messages-load-more-sessions"
                    onPress={() => { void loadConversations(conversationCursor()); }}
                    class="rounded-full"
                    style={{
                      paddingLeft: 14,
                      paddingRight: 14,
                      paddingTop: 5,
                      paddingBottom: 5,
                      backgroundColor: C.fill,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: 500, color: C.regular }}>加载更多会话</Text>
                  </Button>
                </View>
              </If>
            </Scroll>
          </View>

          {/* 右栏：聊天记录 */}
          <View
            testID="messages-main"
            class="flex-1 min-w-0 min-h-0 flex-col overflow-hidden"
            style={CARD_STYLE}
          >
            <If when={selected() !== null}>
              <View
                class="flex-row items-center"
                style={{
                  flexShrink: 0,
                  gap: 10,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                  borderBottomWidth: 1,
                  borderBottomColor: C.border,
                }}
              >
                <View
                  class="items-center justify-center rounded-full overflow-hidden"
                  style={{
                    position: "relative",
                    width: 42,
                    height: 42,
                    flexShrink: 0,
                    backgroundImage: "linear-gradient(135deg, #f9a8d4, #ec4899)",
                  }}
                >
                  <Text style={{ fontSize: 16, fontWeight: 600, color: "#ffffff" }}>
                    {initialOf(selected()!.name)}
                  </Text>
                  <If
                    when={
                      pocketSourceUrl(selected()!.avatar) !== "" &&
                      !failedAvatars().has(pocketSourceUrl(selected()!.avatar))
                    }
                  >
                    <Image
                      src={pocketSourceUrl(selected()!.avatar)}
                      onError={() => markAvatarFailed(pocketSourceUrl(selected()!.avatar))}
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 42,
                        height: 42,
                        borderRadius: 999,
                        objectFit: "cover",
                      }}
                    />
                  </If>
                </View>
                <View class="flex-1 min-w-0">
                  <Text style={{ fontSize: 15, fontWeight: 600, color: C.text, numberOfLines: 1 }}>
                    {selected()!.name}
                  </Text>
                  <Text style={{ marginTop: 2, fontSize: 12, color: C.secondary, numberOfLines: 1 }}>
                    成员消息
                  </Text>
                </View>
                <If when={selected()!.targetUserId !== ""}>
                  <Button
                    testID="messages-open-fanpai"
                    accessibilityLabel="发翻牌"
                    onPress={() => composerOpen.set(true)}
                    class={`flex-row items-center justify-center ${MOTION_SURFACE}`}
                    style={{
                      flexShrink: 0,
                      gap: 5,
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 5,
                      paddingBottom: 5,
                      borderRadius: 999,
                      backgroundColor: C.pinkSoft,
                      borderWidth: 1,
                      borderColor: "rgba(236,72,153,0.3)",
                    }}
                  >
                    <Image src={UI_ICONS.chatLine} style={{ width: 12, height: 12, tintColor: C.pinkDeep }} />
                    <Text style={{ fontSize: 12, fontWeight: 500, color: C.pinkDeep }}>发翻牌</Text>
                  </Button>
                  <Button
                    testID="messages-refresh-history"
                    accessibilityLabel="刷新聊天记录"
                    onPress={refreshHistory}
                    disabled={historyLoading()}
                    class="items-center justify-center rounded-full"
                    style={{
                      width: 28,
                      height: 28,
                      flexShrink: 0,
                      borderRadius: 999,
                      backgroundColor: C.fill,
                      borderWidth: 1,
                      borderColor: C.border,
                    }}
                  >
                    <If when={historyLoading()}>
                      <Text style={{ fontSize: 12, fontWeight: 700, color: C.secondary }}>…</Text>
                    </If>
                    <If when={!historyLoading()}>
                      <Image src={UI_ICONS.refresh} style={{ width: 13, height: 13, tintColor: C.secondary }} />
                    </If>
                  </Button>
                </If>
              </View>

              <Scroll
                ref={(node) => {
                  historyRef = node ?? undefined;
                }}
                testID="messages-history"
                class="flex-1 min-h-0"
                scrollEventThrottle={60}
                onScroll={handleHistoryScroll}
              >
                <View
                  class="flex-col"
                  onLayout={handleHistoryContentLayout}
                  style={{ flex: 1, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12 }}
                >
                  <If when={selected()!.targetUserId === ""}>
                    <View class="items-center justify-center" style={{ paddingTop: 26, paddingBottom: 26 }}>
                      <Text style={{ fontSize: 13, color: C.secondary }}>当前无法读取此会话的聊天记录</Text>
                    </View>
                  </If>

                  <If when={selected()!.targetUserId !== "" && historyLoading()}>
                    <View
                      testID="messages-history-loading"
                      class="flex-row items-center justify-center"
                      style={{ paddingTop: 12, paddingBottom: 12, gap: 8 }}
                    >
                      <View
                        class={SPIN_LOOP}
                        style={{ width: 14, height: 14, borderRadius: 999, borderWidth: 2, borderColor: "#f7d4e5", borderTopColor: C.pink }}
                      />
                      <Text style={{ fontSize: 12, color: C.secondary }}>正在加载消息…</Text>
                    </View>
                  </If>

                  <If
                    when={
                      selected()!.targetUserId !== "" &&
                      !historyLoading() &&
                      historyError() !== ""
                    }
                  >
                    <View
                      testID="messages-history-error"
                      class="items-center"
                      style={{ paddingTop: 10, paddingBottom: 10, gap: 8 }}
                    >
                      <Text style={{ fontSize: 12, lineHeight: 18, color: C.danger, textAlign: "center" }}>
                        {historyError()}
                      </Text>
                      <Button
                        testID="messages-history-retry"
                        accessibilityLabel="messages-history-retry"
                        onPress={retryHistory}
                        class="rounded-full"
                        style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 5, paddingBottom: 5, backgroundColor: C.fill }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: 600, color: C.regular }}>重试</Text>
                      </Button>
                    </View>
                  </If>

                  <If
                    when={
                      selected()!.targetUserId !== "" &&
                      !historyLoading() &&
                      historyError() === "" &&
                      historyCursor() !== 0
                    }
                  >
                    <View class="items-center" style={{ paddingTop: 4, paddingBottom: 10 }}>
                      <Button
                        testID="messages-load-more"
                        accessibilityLabel="messages-load-more"
                        onPress={() => { void loadHistoryAt(historyCursor(), true); }}
                        class="rounded-full"
                        style={{
                          paddingLeft: 14,
                          paddingRight: 14,
                          paddingTop: 5,
                          paddingBottom: 5,
                          backgroundColor: C.fill,
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: 500, color: C.regular }}>加载更早消息</Text>
                      </Button>
                    </View>
                  </If>

                  <If
                    when={
                      selected()!.targetUserId !== "" &&
                      !historyLoading() &&
                      historyError() === "" &&
                      historyCursor() === 0 &&
                      historyItems().length === 0
                    }
                  >
                    <View
                      testID="messages-history-empty"
                      class="items-center justify-center"
                      style={{ paddingTop: 28, paddingBottom: 28, gap: 8 }}
                    >
                      <Image src={UI_ICONS.chatLine} style={{ width: 28, height: 28, tintColor: C.placeholder }} />
                      <Text style={{ fontSize: 13, color: C.placeholder }}>暂无聊天记录</Text>
                    </View>
                  </If>

                  <If when={historyItems().length > 0}>
                    <List
                      each={messagesChronological()}
                      keyExtractor={(message) => message.id}
                      estimatedItemSize={74}
                      viewport="parent"
                      contentStyle={{ gap: 16, paddingTop: 4, paddingBottom: 12 }}
                      style={{ width: "100%" }}
                    >
                      {(message) => renderDirectMessage(message)}
                    </List>
                  </If>
                </View>
              </Scroll>
            </If>

            <If when={selected() === null}>
              <View
                testID="messages-empty"
                class="flex-1 items-center justify-center"
                style={{ padding: 30, gap: 8 }}
              >
                <Image src={UI_ICONS.chatLine} style={{ width: 30, height: 30, tintColor: C.placeholder }} />
                <Text style={{ fontSize: 13, color: C.secondary }}>
                  {conversationItems().length > 0 ? "从左侧选择会话" : "聊天记录"}
                </Text>
              </View>
            </If>
          </View>

          {/* 发翻牌弹窗：只在选中会话带 targetUserId（成员 / 官方号）时可开 */}
          <If when={composerOpen() && selected() !== null && selected()!.targetUserId !== ""}>
            <FanpaiComposer
              store={props.store}
              memberId={() => selected()?.targetUserId ?? ""}
              memberName={() => selected()?.name ?? ""}
              onClose={() => composerOpen.set(false)}
              onSent={onFanpaiSent}
            />
          </If>
        </If>
      </View>
    </View>
  );
}
