import { Image, Scroll, Text, View, effect, signal, windowSize } from "nsh";
import { Button } from "../../shared/ui/button";
import { Window, displays, windows } from "nsh/desktop";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import type { AppStore } from "../../app/store";
import { UI_ICONS } from "../../shared/ui/icons";
import { FloatingRefreshButton } from "../../shared/ui/refresh-button";
import { clearToast, showToast } from "../../shared/ui/toast";
import {
  SHOW_GROUP_TABS,
  formatShowCardTime,
  isTodayShow,
  mergeShowPage,
  preferredReplayStream,
  showCardAction,
  showCardPadding,
  showFloatTop,
  showGridMetrics,
  showLockedHint,
  showPageNoMore,
  showTabbarOffsetTop,
  showTeamColor,
  showVerticalStep,
  shortTeamName,
  type ShowListKind,
  type ShowRecord,
} from "./show-view";
import {
  LIVE_FLOAT_MAX_WINDOWS,
  liveFloatBarHeight,
  liveFloatGeometry,
  liveFloatWindowIdFor,
  normalizeLiveFloatTopmost,
  openLiveFloatWindowCount,
  resolveLiveFloatPosition,
  resolveLiveFloatTopmost,
  type LiveFloatTopmost,
} from "../live/live-view";
import { LiveFloatPlayer } from "../live/LivePage";
import { resolveShowLivePlayback } from "../live/bilibili-show";
import type { BilibiliRoomHint } from "../live/bilibili-room";
import type { BilibiliLiveQuality } from "desktop48-native";

const SCROLL_BOTTOM_DISTANCE = 10;
const MAX_INFINITE_AUTO_FILL = 20;

interface ScrollMetrics {
  scrollTop: number;
  viewportHeight: number;
  contentHeight: number;
}

const SCROLL_METRICS: ScrollMetrics = { scrollTop: 0, viewportHeight: 0, contentHeight: 0 };

function mixWhite(hex: string, weight: number): string {
  const raw = hex.replace("#", "");
  const channels = [0, 2, 4].map((offset) => Number.parseInt(raw.slice(offset, offset + 2), 16));
  return `#${channels.map((value) => Math.round(value * weight + 255 * (1 - weight)).toString(16).padStart(2, "0")).join("")}`;
}

function withAlpha(hex: string, alpha: number): string {
  const raw = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(raw.slice(offset, offset + 2), 16));
  return `rgba(${r},${g},${b},${alpha})`;
}

function readableInk(hex: string): string {
  const raw = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(raw.slice(offset, offset + 2), 16));
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? "#1f1b2e" : "#ffffff";
}

function delayLayout(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 16));
}

export function ShowsPage(props: { store: AppStore }) {
  const groupId = signal("0");
  const scheduleItems = signal<ShowRecord[]>([]);
  const scheduleNext = signal("0");
  const scheduleNoMore = signal(false);
  const historyItems = signal<ShowRecord[]>([]);
  const historyNext = signal("0");
  const historyNoMore = signal(false);
  const initialLoading = signal(true);
  const loading = signal(false);
  const historyLoading = signal(false);
  const error = signal("");
  const openingId = signal<string | null>(null);

  let requestGeneration = 0;
  let infiniteRunGeneration = -1;
  let lastTabKey = "";
  let lastTabAt = 0;
  let scrollRef: { scrollTo(options: { x?: number; y?: number; animated?: boolean }): void } | null = null;

  const metrics = () => showGridMetrics(windowSize().width);
  const verticalStep = () => showVerticalStep(windowSize().height);
  const disabledLoadMore = (): boolean =>
    loading() || historyLoading() || (scheduleNoMore() && historyNoMore());

  function isNearBottom(): boolean {
    const { scrollTop, viewportHeight, contentHeight } = SCROLL_METRICS;
    if (viewportHeight <= 0 || contentHeight <= 0) return false;
    if (contentHeight <= viewportHeight + 1) return true;
    return scrollTop + viewportHeight >= contentHeight - SCROLL_BOTTOM_DISTANCE - 1;
  }

  function resetLists() {
    scheduleItems.set([]);
    scheduleNext.set("0");
    scheduleNoMore.set(false);
    historyItems.set([]);
    historyNext.set("0");
    historyNoMore.set(false);
    error.set("");
  }

  async function fetchSchedulePage(gen: number): Promise<boolean> {
    loading.set(true);
    try {
      const page = await props.store.shows.fetchOpenShowPage(Number(groupId()), scheduleNext(), false);
      if (gen !== requestGeneration) return false;
      const merged = mergeShowPage(scheduleItems(), page, "schedule", false);
      scheduleItems.set(merged.items);
      scheduleNext.set(merged.next);
      scheduleNoMore.set(merged.noMore || showPageNoMore(page));
      return true;
    } catch (caught) {
      if (gen === requestGeneration) error.set(String(caught).replace(/^Error:\s*/, ""));
      return false;
    } finally {
      if (gen === requestGeneration) loading.set(false);
    }
  }

  async function fetchHistoryPage(gen: number): Promise<boolean> {
    historyLoading.set(true);
    try {
      const page = await props.store.shows.fetchOpenShowPage(Number(groupId()), historyNext(), true);
      if (gen !== requestGeneration) return false;
      const merged = mergeShowPage(historyItems(), page, "history", false);
      historyItems.set(merged.items);
      historyNext.set(merged.next);
      historyNoMore.set(merged.noMore || showPageNoMore(page));
      return true;
    } catch (caught) {
      if (gen === requestGeneration) error.set(String(caught).replace(/^Error:\s*/, ""));
      return false;
    } finally {
      if (gen === requestGeneration) historyLoading.set(false);
    }
  }

  async function loadNextPage(gen: number): Promise<boolean> {
    if (!scheduleNoMore()) {
      const ok = await fetchSchedulePage(gen);
      if (!ok) return false;
      if (!scheduleNoMore()) return true;
    }
    if (!historyNoMore()) return await fetchHistoryPage(gen);
    return true;
  }

  async function onInfiniteScroll(): Promise<void> {
    const gen = requestGeneration;
    if (infiniteRunGeneration === gen) return;
    if (disabledLoadMore() || error() !== "" || !isNearBottom()) return;
    infiniteRunGeneration = gen;
    try {
      let pages = 0;
      while (gen === requestGeneration && pages < MAX_INFINITE_AUTO_FILL) {
        if (disabledLoadMore() || error() !== "" || !isNearBottom()) break;
        const ok = await loadNextPage(gen);
        pages += 1;
        if (!ok || gen !== requestGeneration) break;
        await delayLayout();
        if (gen !== requestGeneration) break;
      }
    } finally {
      if (infiniteRunGeneration === gen) infiniteRunGeneration = -1;
    }
  }

  async function reloadShows() {
    // 切换团体时可以打断正在进行的请求：递增 generation 丢弃旧响应。
    const gen = ++requestGeneration;
    initialLoading.set(true);
    loading.set(false);
    historyLoading.set(false);
    clearToast();
    resetLists();
    try {
      const ok = await fetchSchedulePage(gen);
      if (gen !== requestGeneration || !ok) return;
      scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
      SCROLL_METRICS.scrollTop = 0;
      await delayLayout();
      if (gen !== requestGeneration) return;
      await onInfiniteScroll();
    } finally {
      if (gen === requestGeneration) initialLoading.set(false);
    }
  }

  effect(() => {
    const scrollerGetter = () => scrollRef;
    const refresher = () => { void reloadShows(); };
    registerPageScroller("shows", scrollerGetter);
    registerPageRefresh("shows", refresher);
    return () => {
      unregisterPageScroller("shows", scrollerGetter);
      unregisterPageRefresh("shows", refresher);
    };
  });

  function chooseGroup(key: string) {
    const now = Date.now();
    if (key === groupId()) {
      if (key === lastTabKey && now - lastTabAt <= 350) void reloadShows();
      lastTabKey = key;
      lastTabAt = now;
      return;
    }
    lastTabKey = key;
    lastTabAt = now;
    groupId.set(key);
    clearToast();
    void reloadShows();
  }

  function openShowFloat(options: {
    liveId: string;
    url: string;
    kind: "live" | "playback";
    title: string;
    anchor: string;
    cover: string;
    barrageUrl?: string;
    bilibiliHint?: BilibiliRoomHint;
    streamSource?: "pocket" | "bilibili";
    bilibiliRoomId?: number;
    bilibiliQn?: number;
    bilibiliQualities?: BilibiliLiveQuality[];
    bilibiliMaxQn?: number;
  }): boolean {
    const windowId = liveFloatWindowIdFor(options.liveId, options.kind);
    const alreadyOpen = Window.get(windowId) !== null;
    const openIds = windows().map((entry) => entry.id);
    const openCount = openLiveFloatWindowCount(openIds, windowId);
    if (!alreadyOpen && openCount >= LIVE_FLOAT_MAX_WINDOWS) {
      showToast(`最多同时打开 ${LIVE_FLOAT_MAX_WINDOWS} 个独立播放浮窗，请先关闭一个。`, "warning");
      return false;
    }
    const topmostPreference = (): LiveFloatTopmost => normalizeLiveFloatTopmost(
      props.store.settingsSnapshot().find((entry) => entry.key === "floatTopmost")?.value,
    );
    const topmost = topmostPreference();
    const initialPinned = resolveLiveFloatTopmost(topmost, null);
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
    // 公演入口恒以 source="open" 直接按 16:9 横屏建窗，避免首帧先出现竖屏再跳横屏。
    const geometry = liveFloatGeometry(1, 0, "open", floatWorkArea);
    const defaultPosition = floatWorkArea
      ? resolveLiveFloatPosition(floatWorkArea, geometry.defaultSize, openCount)
      : "center" as const;
    const initialBarHeight = liveFloatBarHeight(geometry.defaultSize.width);
    const kindLabel = options.kind === "playback" ? "回放" : "直播";
    try {
      Window.open(
        () => (
          <LiveFloatPlayer
            windowId={windowId}
            url={options.url}
            kind={options.kind}
            title={options.title}
            anchor={options.anchor}
            avatar={options.cover}
            cover={options.cover}
            liveType={1}
            carouselUrls={[]}
            carouselIntervalMs={5000}
            liveId={options.liveId}
            store={props.store}
            source="open"
            defaultWidth={geometry.defaultSize.width}
            defaultHeight={geometry.defaultSize.height}
            topmostPreference={topmostPreference}
            pocketChatroom={false}
            barrageUrl={options.barrageUrl}
            bilibiliHint={options.bilibiliHint}
            streamSource={options.streamSource}
            bilibiliRoomId={options.bilibiliRoomId}
            bilibiliQn={options.bilibiliQn}
            bilibiliQualities={options.bilibiliQualities}
            bilibiliMaxQn={options.bilibiliMaxQn}
          />
        ),
        {
          id: windowId,
          title: `Desktop48 · ${options.title} · 真实${kindLabel}浮窗`,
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
      return true;
    } catch (caught) {
      showToast(`无法打开独立浮窗：${String(caught).replace(/^Error:\s*/, "")}`, "error");
      return false;
    }
  }

  async function onShowPress(item: ShowRecord, kind: ShowListKind) {
    const action = showCardAction(item, kind);
    if (action === "hint") {
      showToast(showLockedHint(item), "warning");
      return;
    }
    if (openingId() === item.liveId) return;
    openingId.set(item.liveId);
    clearToast();
    const title = item.title || item.subTitle || "公演";
    const anchor = item.teams[0]?.teamName || (action === "playback" ? "公演回放" : "公演现场");
    try {
      if (action === "live") {
        const existing = Window.get(liveFloatWindowIdFor(item.liveId, "live"));
        if (existing) {
          try { existing.focus(); } catch { /* window closing */ }
          return;
        }
        const resolved = await resolveShowLivePlayback(props.store, item);
        const opened = openShowFloat({
          liveId: item.liveId,
          url: resolved.playback.localUrl,
          kind: "live",
          title,
          anchor,
          cover: item.coverUrl,
          bilibiliHint: resolved.hint,
          streamSource: resolved.streamSource,
          bilibiliRoomId: resolved.bilibiliRoomId,
          bilibiliQn: resolved.bilibiliQn,
          bilibiliQualities: resolved.bilibiliQualities,
          bilibiliMaxQn: resolved.bilibiliMaxQn,
        });
        if (!opened && resolved.streamSource === "bilibili") {
          props.store.bilibili.stopLiveStream(item.liveId);
        }
        return;
      }
      let detail;
      try {
        detail = await props.store.shows.fetchOpenShowDetail(item.liveId);
      } catch {
        showToast("获取录播信息失败，请重试", "error");
        return;
      }
      const stream = preferredReplayStream(detail);
      if (!stream) {
        showToast("未获取到公演回放地址", "error");
        return;
      }
      openShowFloat({
        liveId: item.liveId,
        url: stream.url,
        kind: "playback",
        title: detail.title || title,
        anchor,
        cover: detail.coverUrl || item.coverUrl,
        barrageUrl: detail.barrageUrl,
      });
    } catch (caught) {
      showToast(`打开直播浮窗失败：${String(caught).replace(/^Error:\s*/, "")}`, "error");
    } finally {
      openingId.set(null);
    }
  }

  const schedule = (): ShowRecord[] => scheduleItems();
  const todayShows = (): ShowRecord[] => schedule().filter((item) => isTodayShow(item));
  const recentShows = (): ShowRecord[] => schedule().filter((item) => !isTodayShow(item));
  const history = (): ShowRecord[] => historyItems();

  const sectionMarginTop = (): number => 12 + 8 * verticalStep();
  const sectionMarginBottom = (): number => 8 + 4 * verticalStep();
  const sectionAccentHeight = (): number => 13 + 2 * verticalStep();

  function rowsOf(items: readonly ShowRecord[]): ShowRecord[][] {
    const columns = metrics().columns;
    const rows: ShowRecord[][] = [];
    for (let index = 0; index < items.length; index += columns) {
      rows.push(items.slice(index, index + columns));
    }
    return rows;
  }

  function renderSectionTitle(title: string, tone: "live" | "default" | "muted") {
    const accent = tone === "live" ? "#f43f5e" : tone === "muted" ? "#68617c" : "#7467c7";
    return (
      <View class="flex-row items-center" style={{ gap: 8, marginTop: sectionMarginTop(), marginBottom: sectionMarginBottom() }}>
        <View style={{ width: 3, height: sectionAccentHeight(), borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${mixWhite(accent, 0.7)}, ${accent})` }} />
        <Text style={{ fontSize: 14, fontWeight: 600, lineHeight: 20, color: "#1f1b2e" }}>{title}</Text>
        <View style={{ flex: 1, height: 1, marginLeft: 8, backgroundImage: `linear-gradient(90deg, ${withAlpha(accent, 0.26)}, ${withAlpha(accent, 0)})` }} />
      </View>
    );
  }

  function renderCard(item: ShowRecord, kind: ShowListKind) {
    const action = showCardAction(item, kind);
    const hint = action === "hint" ? showLockedHint(item) : "";
    const opening = openingId() === item.liveId;
    const interactive = action !== "hint";
    const pad = showCardPadding(windowSize().height);
    const cardHover = interactive && !opening
      ? {
        transform: "translateY(-3px)",
        borderColor: "rgba(116,103,199,0.26)",
        boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
      }
      : undefined;
    const title = item.title || item.subTitle || "";
    const subtitle = item.title !== "" && item.subTitle !== "" ? item.subTitle : "";
    return (
      <Button
        accessibilityLabel={`show-card-${item.liveId}`}
        onPress={() => { void onShowPress(item, kind); }}
        disabled={opening}
        hoverStyle={cardHover}
        activeStyle={interactive ? { transform: "translateY(0)" } : undefined}
        class="overflow-hidden"
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "column",
          alignItems: "stretch",
          borderRadius: 14,
          backgroundColor: "#ffffff",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }],
        }}
      >
        <View style={{ width: "100%", aspectRatio: 100 / 48, position: "relative", overflow: "hidden", backgroundColor: "#e9e4f7" }}>
          <View
            class="items-center justify-center"
            style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, paddingLeft: 16, paddingRight: 16, backgroundImage: "linear-gradient(135deg, #dcd4f4, #c8bdea)" }}
          >
            <Text style={{ fontSize: 15, fontWeight: 500, lineHeight: 21, color: "#ffffff", textAlign: "center", numberOfLines: 2, textShadow: [{ x: 0, y: 1, blur: 4, color: "rgba(55,42,108,0.22)" }] }}>{title}</Text>
          </View>
          <If when={item.coverUrl !== ""}>
            <Image src={item.coverUrl} style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, width: "100%", height: "100%", objectFit: "cover" }} />
          </If>

          <If when={item.teams.length > 0}>
            <View class="flex-row" style={{ position: "absolute", top: 8, right: 8, zIndex: 2, gap: 4 }}>
              {item.teams.slice(0, 2).map((team) => {
                const color = showTeamColor(team.teamColor);
                return (
                  <View
                    style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, borderRadius: 999, backgroundColor: color, backgroundImage: `linear-gradient(135deg, ${mixWhite(color, 0.74)}, ${color})`, boxShadow: [{ x: 0, y: 2, blur: 6, spread: -2, color: withAlpha(color, 0.5) }] }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: 500, lineHeight: 16, color: "#ffffff" }}>{shortTeamName(team.teamName)}</Text>
                  </View>
                );
              })}
            </View>
          </If>

          <If when={item.status === 2}>
            <View style={{ position: "absolute", left: 8, bottom: 8, zIndex: 2, height: 22, paddingLeft: 7, paddingRight: 7, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: "#fef0f0", borderWidth: 1, borderColor: "#fde2e2" }}>
              <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16, color: "#f56c6c" }}>进行中</Text>
            </View>
          </If>

          <If when={hint !== ""}>
            <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 1, paddingTop: 18, paddingBottom: 6, paddingLeft: 10, paddingRight: 112, backgroundImage: "linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,0.55) 55%, rgba(0,0,0,0.55))", pointerEvents: "none" }}>
              <Text style={{ fontSize: 12, fontWeight: 400, lineHeight: 16.8, color: "#ffffff", numberOfLines: 1 }}>{hint}</Text>
            </View>
          </If>

          <View style={{ position: "absolute", right: 8, bottom: 8, zIndex: 2, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 6, backgroundColor: "rgba(0,0,0,0.70)", backdropFilter: "blur(4px)" }}>
            <Text style={{ fontSize: 12, lineHeight: 12, color: "#ffffff", fontVariant: ["tabular-nums"] }}>{formatShowCardTime(item.startMs)}</Text>
          </View>
        </View>
        <View style={{ paddingTop: pad.vertical, paddingBottom: pad.vertical, paddingLeft: pad.horizontal, paddingRight: pad.horizontal }}>
          <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 20.3, color: "#1f1b2e", numberOfLines: 1 }}>{title}</Text>
          <If when={subtitle !== ""}>
            <Text style={{ fontSize: 12, fontWeight: 400, lineHeight: 17, color: "#68617c", numberOfLines: 1, marginTop: 0 }}>{subtitle}</Text>
          </If>
        </View>
      </Button>
    );
  }

  function renderGrid(items: readonly ShowRecord[], kind: ShowListKind) {
    const m = metrics();
    return (
      <View class="gap-4" style={{ gap: m.gap, paddingBottom: 20 }}>
        {rowsOf(items).map((row) => (
          <View class="flex-row items-stretch" style={{ gap: m.gap }}>
            {row.map((item) => renderCard(item, kind))}
            {Array.from({ length: Math.max(0, m.columns - row.length) }).map(() => <View style={{ flex: 1 }} />)}
          </View>
        ))}
      </View>
    );
  }

  function renderSkeletonGrid() {
    const m = metrics();
    const pad = showCardPadding(windowSize().height);
    return (
      <View class="flex-row items-start" style={{ gap: m.gap }}>
        {Array.from({ length: 3 }).map(() => (
          <View class="overflow-hidden" style={{ flex: 1, minWidth: 0, borderRadius: 14, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#ece9f5" }}>
            <View style={{ width: "100%", aspectRatio: 100 / 48, backgroundColor: "#ece9f6" }} />
            <View style={{ paddingTop: pad.vertical, paddingBottom: pad.vertical, paddingLeft: pad.horizontal, paddingRight: pad.horizontal, gap: 8 }}>
              <View style={{ width: 72, height: 10, borderRadius: 5, backgroundColor: "#ece9f6" }} />
              <View style={{ width: 42, height: 8, borderRadius: 4, backgroundColor: "#f1effb" }} />
            </View>
          </View>
        ))}
        {Array.from({ length: Math.max(0, m.columns - 3) }).map(() => <View style={{ flex: 1 }} />)}
      </View>
    );
  }

  const showsSkeleton = (): boolean =>
    initialLoading() && schedule().length === 0 && history().length === 0;
  const showsEmpty = (): boolean =>
    !initialLoading()
    && !loading()
    && !historyLoading()
    && error() === ""
    && schedule().length === 0
    && history().length === 0;

  const scrollX = (): number => metrics().paddingX;
  const scrollTopOffset = (): number => showTabbarOffsetTop(windowSize().height);
  const refreshTop = (): number => showFloatTop(windowSize().height);

  void reloadShows();

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      {/* 左上 FloatingTabBar：原版 Constants.GroupTabs（全部 / 六团 groupId），无计数。 */}
      <View
        class="flex-row items-center"
        style={{
          position: "absolute",
          left: 12,
          top: refreshTop(),
          zIndex: 6,
          maxWidth: "75%",
          padding: 4,
          gap: 3,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        {SHOW_GROUP_TABS.map((tab) => {
          const active = groupId() === tab.key;
          const color = tab.color;
          const backgroundImage = active
            ? (color ? `linear-gradient(135deg, ${mixWhite(color, 0.78)}, ${color})` : "linear-gradient(135deg, #8a7ed6, #7467c7)")
            : undefined;
          const ink = active ? (color ? readableInk(color) : "#ffffff") : "#68617c";
          const shadowColor = active
            ? (color ? withAlpha(color, 0.46) : "rgba(116,103,199,0.36)")
            : undefined;
          return (
            <Button
              accessibilityLabel={`shows-group-${tab.label}`}
              onPress={() => chooseGroup(tab.key)}
              hoverStyle={active ? undefined : { backgroundColor: "rgba(116,103,199,0.11)" }}
              class="flex-row items-center justify-center rounded-full"
              style={{
                height: 32,
                paddingLeft: 16,
                paddingRight: 16,
                backgroundColor: active ? (color || "#7467c7") : "transparent",
                backgroundImage,
                boxShadow: active ? [{ x: 0, y: 2, blur: 8, spread: -2, color: shadowColor! }] : undefined,
              }}
            >
              <Text style={{ fontSize: 13.5, fontWeight: active ? 600 : 500, lineHeight: 18, color: ink }}>{tab.label}</Text>
            </Button>
          );
        })}
      </View>

      {/* 右上 FloatingRefreshDock：只有刷新圆钮。 */}
      <View
        class="flex-row items-center"
        style={{
          position: "absolute",
          right: 12,
          top: refreshTop(),
          zIndex: 6,
          padding: 4,
          gap: 6,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        <FloatingRefreshButton
          accessibilityLabel="shows-refresh"
          onPress={() => { void reloadShows(); }}
          disabled={loading() || historyLoading()}
          loading={loading() || historyLoading()}
        />
      </View>

      <Scroll
        class="flex-1 min-h-0"
        testID="shows-scroll"
        ref={(instance) => { scrollRef = instance; }}
        onLayout={(event) => { SCROLL_METRICS.viewportHeight = event.bounds.size.height; }}
        scrollEventThrottle={80}
        onScroll={(event) => {
          SCROLL_METRICS.scrollTop = event.offset.y;
          SCROLL_METRICS.viewportHeight = event.size.height;
          SCROLL_METRICS.contentHeight = event.contentSize.height;
          reportPageScroll("shows", event);
          void onInfiniteScroll();
        }}
      >
        <View
          class="gap-0"
          style={{
            paddingLeft: scrollX(),
            paddingRight: scrollX(),
            paddingTop: scrollTopOffset(),
            paddingBottom: 8 + dockReserve(windowSize().height),
          }}
          onLayout={(event) => { SCROLL_METRICS.contentHeight = event.bounds.size.height; }}
        >
          <If when={error() !== ""}>
            <View class="rounded-2xl flex-row items-center justify-between gap-3" style={{ padding: 14, backgroundColor: "#fdf2f8", borderWidth: 1, borderColor: "#f5d0e6" }}>
              <View class="flex-1 min-w-0 gap-1">
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#9d174d" }}>真实公演列表读取失败</Text>
                <Text style={{ fontSize: 11, color: "#be537d" }}>{error()}</Text>
              </View>
              <Button accessibilityLabel="shows-retry" onPress={() => { void reloadShows(); }} disabled={loading() || historyLoading()} class="rounded-full" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 6, paddingBottom: 6, backgroundColor: "#7467c7" }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>重试</Text>
              </Button>
            </View>
          </If>

          <If when={showsSkeleton()}>
            <View testID="shows-skeleton">
              {renderSectionTitle("即将开始", "live")}
              {renderSkeletonGrid()}
              <View style={{ marginTop: 20 }}>
                {renderSectionTitle("最近公演", "default")}
                {renderSkeletonGrid()}
              </View>
            </View>
          </If>

          <If when={!showsSkeleton() && todayShows().length > 0}>
            <View testID="shows-section-today">
              {renderSectionTitle("即将开始", "live")}
              {renderGrid(todayShows(), "schedule")}
            </View>
          </If>

          <If when={!showsSkeleton() && recentShows().length > 0}>
            <View testID="shows-section-recent">
              {renderSectionTitle("最近公演", "default")}
              {renderGrid(recentShows(), "schedule")}
            </View>
          </If>

          <If when={!showsSkeleton() && history().length > 0}>
            <View testID="shows-section-history">
              {renderSectionTitle("历史公演", "muted")}
              {renderGrid(history(), "history")}
            </View>
          </If>

          <If when={showsEmpty()}>
            <View class="items-center" style={{ paddingTop: 80, paddingBottom: 20 }}>
              <View class="items-center justify-center rounded-full" style={{ width: 120, height: 120, backgroundColor: "#f1effb" }}>
                <Text style={{ fontSize: 38, color: "#b4aecb" }}>▦</Text>
              </View>
              <Text style={{ marginTop: 12, fontSize: 13, lineHeight: 19, color: "#68617c" }}>暂无演出信息，换个团体看看吧</Text>
            </View>
          </If>

          <If when={!showsSkeleton() && (schedule().length > 0 || history().length > 0) && scheduleNoMore() && historyNoMore()}>
            <View testID="shows-list-end" class="items-center" style={{ paddingTop: 16, paddingBottom: 24 }}>
              <Text style={{ fontSize: 12, lineHeight: 18, color: "#8e87a3" }}>没有更多公演了</Text>
            </View>
          </If>
        </View>
      </Scroll>

    </View>
  );
}
