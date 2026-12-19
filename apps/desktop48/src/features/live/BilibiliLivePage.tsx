import { Scroll, Text, View, effect, signal, windowSize, type ScrollRef } from "nsh";
import type { BilibiliFollowedRoom } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { dockReserve, gridColumnCount } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, resetPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import { FloatingRefreshButton } from "../../shared/ui/refresh-button";
import { BilibiliFollowCard } from "./BilibiliFollowCard";
import { bilibiliEnabled, refreshBilibiliAccess } from "./bilibili-access";
import { LiveTabBar } from "./LiveTabBar";
import { openBilibiliRoomFloat } from "./LivePage";
import { countBucket, trackEvent } from "../../shared/lib/umami";

const SECTION_SKELETON_ROWS = 6;

function errorText(caught: unknown): string {
  return String(caught instanceof Error ? caught.message : caught)
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "")
    .replace(/^BilibiliFollowListError:\s*/, "")
    .trim();
}

/** 失败原因只上报低基数分类，不把接口原始文案带进埋点。 */
function followFailReason(message: string): string {
  if (message.includes("Cookie")) return "cookie";
  if (message.includes("风控")) return "risk";
  if (message.includes("网络") || message.includes("HTTP")) return "network";
  return "api";
}

export function BilibiliLivePage(props: {
  store: AppStore;
  active?: () => boolean;
  onOpenLive: () => void;
  onOpenReplays: () => void;
  onOpenBilibili: () => void;
  onOpenMember?: (userId: number) => void;
}) {
  const rooms = signal<BilibiliFollowedRoom[]>([]);
  const loading = signal(false);
  const loaded = signal(false);
  const error = signal("");
  const notice = signal("");
  let loadSeq = 0;
  let lastActive = false;
  let mainScrollRef: ScrollRef | undefined;

  async function loadRooms(force = false) {
    const seq = ++loadSeq;
    loading.set(true);
    error.set("");
    loaded.set(false);
    try {
      const list = await props.store.bilibili.followedRooms(force);
      if (seq !== loadSeq) return;
      rooms.set(list);
      loaded.set(true);
      trackEvent("bilibili:follow_load", { result: "ok", count: countBucket(list.length) });
    } catch (caught) {
      if (seq !== loadSeq) return;
      rooms.set([]);
      loaded.set(true);
      const message = errorText(caught) || "获取 B 站关注直播失败";
      error.set(message);
      trackEvent("bilibili:follow_load", { result: "fail", reason: followFailReason(message) });
      if (message.includes("Cookie")) {
        void refreshBilibiliAccess(props.store).then(() => {
          if (!bilibiliEnabled()) props.onOpenLive();
        });
      }
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  }

  async function enter() {
    await refreshBilibiliAccess(props.store);
    if (!bilibiliEnabled()) {
      props.onOpenLive();
      return;
    }
    mainScrollRef?.scrollTo({ x: 0, y: 0, animated: false });
    resetPageScroll("bilibili");
    trackEvent("bilibili:tab_open");
    void loadRooms(false);
  }

  effect(() => {
    const active = props.active ? props.active() : true;
    if (active === lastActive) return;
    lastActive = active;
    if (!active) return;
    void enter();
  });

  function refresh() {
    if (!bilibiliEnabled()) {
      void refreshBilibiliAccess(props.store, true).then(() => {
        if (!bilibiliEnabled()) props.onOpenLive();
      });
      return;
    }
    void loadRooms(true);
  }

  effect(() => {
    const scrollerGetter = () => mainScrollRef;
    registerPageScroller("bilibili", scrollerGetter);
    registerPageRefresh("bilibili", refresh);
    return () => {
      unregisterPageScroller("bilibili", scrollerGetter);
      unregisterPageRefresh("bilibili", refresh);
    };
  });

  async function openRoom(room: BilibiliFollowedRoom) {
    trackEvent("bilibili:follow_open");
    notice.set("");
    const result = await openBilibiliRoomFloat(props.store, room);
    if (!result.ok) notice.set(result.error);
  }

  const columns = () => gridColumnCount(windowSize().width, 3, 280, 16);
  const rows = () => {
    const list = rooms();
    const width = Math.max(1, columns());
    const out: BilibiliFollowedRoom[][] = [];
    for (let index = 0; index < list.length; index += width) out.push(list.slice(index, index + width));
    return out;
  };

  function skeleton() {
    return (
      <View testID="bilibili-skeleton" style={{ gap: 16 }}>
        {Array.from({ length: Math.ceil(SECTION_SKELETON_ROWS / Math.max(1, columns())) }).map(() => (
          <View class="flex-row" style={{ gap: 16 }}>
            {Array.from({ length: columns() }).map(() => (
              <View style={{ flex: 1, height: 168, borderRadius: 14, backgroundColor: "rgba(116,103,199,0.08)" }} />
            ))}
          </View>
        ))}
      </View>
    );
  }

  return (
    <View testID="bilibili-page" class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      <LiveTabBar
        store={props.store}
        active={() => "bilibili"}
        pageActive={props.active}
        onOpenLive={props.onOpenLive}
        onOpenReplays={props.onOpenReplays}
        onOpenBilibili={props.onOpenBilibili}
        onRefresh={refresh}
      />
      <Scroll
        ref={(node) => { mainScrollRef = node ?? undefined; }}
        testID="bilibili-scroll"
        class="flex-1 min-h-0"
        onScroll={(event) => { reportPageScroll("bilibili", event); }}
        contentStyle={{
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 62,
          paddingBottom: 28 + dockReserve(windowSize().height),
          gap: 16,
        }}
      >
        <If when={rooms().length > 0}>
          <Text style={{ fontSize: 17, fontWeight: 600, lineHeight: 24, color: "#1f1b2e" }}>正在直播</Text>
          <View testID="bilibili-list" style={{ gap: 16 }}>
            {rows().map((row) => (
              <View class="flex-row items-stretch" style={{ gap: 16 }}>
                {row.map((room) => (
                  <BilibiliFollowCard
                    room={room}
                    onOpen={() => { void openRoom(room); }}
                    loadImageDataUrl={(url) => props.store.bilibili.imageDataUrl(url)}
                  />
                ))}
                {Array.from({ length: Math.max(0, columns() - row.length) }).map(() => (
                  <View style={{ flex: 1 }} />
                ))}
              </View>
            ))}
          </View>
        </If>
        <If when={rooms().length === 0 && error() !== ""}>
          <View testID="bilibili-error" class="items-center justify-center" style={{ paddingTop: 64, paddingBottom: 64, gap: 10 }}>
            <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>B 站关注直播加载失败</Text>
            <Text testID="bilibili-error-message" style={{ fontSize: 13, lineHeight: 19, color: "#68617c", textAlign: "center" }}>
              {error()}
            </Text>
            <View class="flex-row" style={{ gap: 10, marginTop: 4 }}>
              <Button
                testID="bilibili-retry"
                accessibilityLabel="bilibili-retry"
                onPress={() => { void loadRooms(true); }}
                style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "#7467c7" }}
              >
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>重试</Text>
              </Button>
            </View>
          </View>
        </If>
        <If when={rooms().length === 0 && error() === "" && loaded()}>
          <View testID="bilibili-empty" class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 8 }}>
            <View class="items-center justify-center rounded-full" style={{ width: 84, height: 84, backgroundColor: "rgba(0,161,214,0.10)" }}>
              <Text style={{ fontSize: 30, fontWeight: 700, color: "#00a1d6" }}>B</Text>
            </View>
            <Text style={{ fontSize: 14, color: "#68617c" }}>关注的直播间暂时都没有开播</Text>
          </View>
        </If>
        <If when={rooms().length === 0 && error() === "" && !loaded()}>{skeleton()}</If>
      </Scroll>
      <View
        class="flex-row items-center gap-2"
        style={{
          position: "absolute",
          right: 12,
          top: 12,
          zIndex: 6,
          padding: 4,
          paddingLeft: 10,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        <If when={rooms().length > 0}>
          <Text style={{ fontSize: 12, color: "#68617c" }}>{`已加载 ${rooms().length} 个 B 站直播`}</Text>
        </If>
        <FloatingRefreshButton
          testID="bilibili-refresh"
          accessibilityLabel="bilibili-refresh"
          onPress={refresh}
          disabled={loading()}
          loading={loading()}
        />
      </View>
      <If when={notice() !== ""}>
        <View class="items-center" style={{ position: "absolute", top: 62, left: 0, right: 0, zIndex: 30, pointerEvents: "none" }}>
          <View testID="bilibili-open-error" class="rounded-full" style={{ maxWidth: 560, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: "rgba(255,241,242,0.96)", borderWidth: 1, borderColor: "#fecdd3" }}>
            <Text style={{ fontSize: 12, fontWeight: 600, lineHeight: 18, color: "#be123c" }}>{notice()}</Text>
          </View>
        </View>
      </If>
    </View>
  );
}
