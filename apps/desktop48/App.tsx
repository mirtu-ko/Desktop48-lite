import { Image, effect, mount, signal, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { Button } from "./src/shared/ui/button";
import { Window, currentWindow, type WindowRef } from "nsh/desktop";
import { Desktop48Backend } from "desktop48-native";
import { createAppStore } from "./src/app/store";
import { LivePage } from "./src/features/live/LivePage";
import { MemberLibrary } from "./src/features/members/MemberLibrary";
import { MemberProfileOverlay } from "./src/features/members/MemberProfileOverlay";
import { SettingsPage } from "./src/features/settings/SettingsPage";
import { ShowsPage } from "./src/features/shows/ShowsPage";
import { AlbumsPage } from "./src/features/albums/AlbumsPage";
import { AlbumAudioBar, createAlbumPlayer } from "./src/features/albums/album-player";
import { ElectionsPage } from "./src/features/elections/ElectionsPage";
import { RoomsPage } from "./src/features/rooms/RoomsPage";
import { AccountPage } from "./src/features/account/AccountPage";
import { UI_ICONS } from "./src/shared/ui/icons";
import appIcon from "./src/assets/icon.png";
import { ToastHost } from "./src/shared/ui/toast";
import { DownloadsCard, DownloadsEntry } from "./src/features/downloads/downloads";
import { dockUnreadText, unreadTotal } from "./src/features/rooms/rooms-view";
import { MOTION_COLORS, MOTION_SURFACE } from "./src/shared/ui/chrome";

export type PageId = "live" | "playbacks" | "members" | "settings" | "shows" | "albums" | "elections" | "account" | "room";

let mainWindow: WindowRef | undefined;

interface DockEntry {
  id: PageId;
  label: string;
  icon: typeof UI_ICONS.dockLive;
  color: string;
}

/** Original Desktop48 dock order: 直播 / 房间 / 公演 / 专辑 / 成员 / 总选 / 设置. */
const DOCK_ITEMS: readonly DockEntry[] = [
  { id: "live", label: "直播", icon: UI_ICONS.dockLive, color: "#f43f5e" },
  { id: "room", label: "房间", icon: UI_ICONS.dockRoom, color: "#06b6d4" },
  { id: "shows", label: "公演", icon: UI_ICONS.dockShows, color: "#a855f7" },
  { id: "albums", label: "专辑", icon: UI_ICONS.dockAlbums, color: "#7467c7" },
  { id: "members", label: "成员", icon: UI_ICONS.dockMembers, color: "#ec4899" },
  { id: "elections", label: "总选", icon: UI_ICONS.dockElections, color: "#ef4444" },
  { id: "settings", label: "设置", icon: UI_ICONS.dockSettings, color: "#64748b" },
];

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function mixHex(base: string, target: string, baseRatio: number): string {
  const a = parseHex(base);
  const b = parseHex(target);
  return `#${a.map((channel, index) => Math.round(channel * baseRatio + b[index] * (1 - baseRatio)).toString(16).padStart(2, "0")).join("")}`;
}

function rgbaHex(hex: string, alpha: number): string {
  const [red, green, blue] = parseHex(hex);
  return `rgba(${red},${green},${blue},${alpha})`;
}

function dockActive(page: PageId): PageId {
  if (page === "playbacks") return "live";
  if (page === "account") return "settings";
  return page;
}

function AppTitleBar() {
  const win = currentWindow() ?? mainWindow;
  const isMaximized = signal(win?.state()?.mode === "maximized");

  effect(() => {
    if (!win) return;
    return win.on("modeChange", (event) => {
      isMaximized.set(event.mode === "maximized");
    });
  });

  function minimize() { win?.minimize(); }
  function toggleMaximize() {
    if (!win) return;
    win.setMode(isMaximized() ? "normal" : "maximized");
  }
  function close() { win?.close(); }

  function ActionButton(props: {
    label: string;
    icon: typeof UI_ICONS.minus;
    onPress: () => void;
    close?: boolean;
  }) {
    const hovered = signal(false);
    return (
      <Button
        accessibilityLabel={props.label}
        onPress={props.onPress}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        class={`items-center justify-center ${MOTION_COLORS}`}
        style={{
          width: 44,
          height: 36,
          borderRadius: 0,
          backgroundColor: "transparent",
        }}
        hoverStyle={{
          backgroundColor: props.close ? "#dc2626" : "rgba(23,23,23,0.06)",
        }}
      >
        <Image
          src={props.icon}
          style={{
            width: 15,
            height: 15,
            tintColor: hovered() ? (props.close ? "#ffffff" : "#1f1b2e") : "#68617c",
          }}
        />
      </Button>
    );
  }

  return (
    <TitleBar
      class="flex-row items-center justify-between"
      style={{
        height: 36,
        zIndex: 2,
        backgroundColor: "#f6f3fe",
        backgroundImage: "linear-gradient(90deg, #f6f3fe, #f0edfc)",
        borderBottomWidth: 1,
        borderBottomColor: "rgba(116,103,199,0.12)",
      }}
    >
      <View class="flex-row items-center gap-2.5" style={{ height: 36, paddingLeft: 14 }}>
        <Image src={appIcon} style={{ width: 18, height: 18, borderRadius: 5, objectFit: "contain" }} />
        <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 18, color: "#1f1b2e" }}>Desktop48 lite</Text>
      </View>
      <View class="flex-row items-center" style={{ height: 36 }}>
        <ActionButton label="titlebar-minimize" icon={UI_ICONS.minus} onPress={minimize} />
        <ActionButton label="titlebar-maximize" icon={isMaximized() ? UI_ICONS.restore : UI_ICONS.maximize} onPress={toggleMaximize} />
        <ActionButton label="titlebar-close" icon={UI_ICONS.close} onPress={close} close />
      </View>
    </TitleBar>
  );
}

function DockButton(props: { item: DockEntry; selected: boolean; badge?: number; onPress: () => void }) {
  const hovered = signal(false);
  const iconColor = (): string => props.selected ? "#ffffff" : hovered() ? props.item.color : mixHex(props.item.color, "#68617c", 0.58);
  const labelColor = (): string => props.selected ? "#ffffff" : hovered() ? mixHex(props.item.color, "#1f1b2e", 0.78) : "#68617c";
  const background = (): string => props.selected ? "transparent" : hovered() ? rgbaHex(props.item.color, 0.10) : "transparent";
  const gradient = (): string | undefined => props.selected
    ? `linear-gradient(135deg, ${mixHex(props.item.color, "#ffffff", 0.76)}, ${props.item.color})`
    : undefined;

  return (
    <Button
      accessibilityLabel={`nav-${props.item.id}`}
      onPress={props.onPress}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      activeStyle={{ transform: "scale(0.96)" }}
      class={`items-center justify-center ${MOTION_SURFACE}`}
      hoverStyle={props.selected ? undefined : { backgroundColor: rgbaHex(props.item.color, 0.10) }}
      style={{
        width: 54,
        position: "relative",
        flexDirection: "column",
        gap: 2,
        paddingTop: 4,
        paddingBottom: 4,
        paddingLeft: 4,
        paddingRight: 4,
        borderRadius: 999,
        backgroundColor: background(),
        backgroundImage: gradient(),
        boxShadow: props.selected ? [{ x: 0, y: 3, blur: 10, spread: -3, color: rgbaHex(props.item.color, 0.52) }] : undefined,
      }}
    >
      <View class="items-center justify-center" style={{ width: 22, height: 20 }}>
        <Image src={props.item.icon} style={{ width: 17, height: 17, tintColor: iconColor() }} />
      </View>
      <If when={(props.badge ?? 0) > 0}>
        <View testID="dock-unread-badge" class="items-center justify-center" style={{ position: "absolute", top: 0, left: 32, minWidth: 15, height: 15, paddingLeft: 3, paddingRight: 3, borderRadius: 999, backgroundColor: "#ef4444" }}>
          <Text style={{ fontSize: 9, fontWeight: 700, lineHeight: 11, color: "#ffffff" }}>{dockUnreadText(props.badge ?? 0)}</Text>
        </View>
      </If>
      <Text style={{ fontSize: 11, fontWeight: props.selected ? 600 : 500, lineHeight: 13, color: labelColor() }}>{props.item.label}</Text>
    </Button>
  );
}

function AppDock(props: { page: () => PageId; setPage: (id: PageId) => void; unreadTotal: () => number }) {
  const active = () => dockActive(props.page());
  return (
    <View
      class="flex-row items-center justify-center"
      style={{ position: "absolute", left: 0, right: 0, bottom: 12, zIndex: 100, pointerEvents: "box-none" }}
    >
      <View
        accessibilityLabel="app-dock"
        class="flex-row items-center"
        style={{
          gap: 6,
          paddingLeft: 7,
          paddingRight: 7,
          paddingTop: 4,
          paddingBottom: 4,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [
            { x: 0, y: 0, blur: 0, spread: 1, color: "rgba(116,103,199,0.10)" },
            { x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" },
          ],
        }}
      >
        {DOCK_ITEMS.map((item) => (
          <DockButton
            item={item}
            selected={active() === item.id}
            badge={item.id === "room" ? props.unreadTotal() : 0}
            onPress={() => props.setPage(item.id)}
          />
        ))}
      </View>
    </View>
  );
}

function App() {
  const page = signal<PageId>("live");
  // 对齐原版 KeepAlive：房间页首次进入后保持挂载，切走只隐藏（display:none），
  // 再切回不重置已选房间 / 消息流 / 频道资料，也不重复首灌（onActivated 只轻量刷新）。
  const roomVisited = signal<boolean>(false);
  const taskCenterOpen = signal(false);
  function navigate(id: PageId) {
    if (id === "room") roomVisited.set(true);
    page.set(id);
  }
  const memberOverlayId = signal<number | null>(null);
  const backend = new Desktop48Backend();
  const store = createAppStore(backend);
  const albumPlayer = createAlbumPlayer();

  // 启动时静默同步一次口袋关注（未登录自动跳过），让成员库 / 房间页看到账号侧关注。
  if (store.account().loggedIn) void store.follows.syncIfStale(5 * 60 * 1000);

  // 应用级未读轮询：页面没开、窗口在后台时也照常积累未读。
  const unreadTimer = setInterval(() => { void store.unread.tick(); }, 60000);
  // 任务中心与播放器录制/下载按钮共用任务快照，低频轮询刷新进行中进度。
  store.tasks.refresh();
  const tasksTimer = setInterval(() => { store.tasks.refresh(); }, 700);
  effect(() => () => {
    clearInterval(unreadTimer);
    clearInterval(tasksTimer);
  });
  void store.unread.tick();

  function openMember(userId: number) {
    if (!Number.isFinite(userId) || userId <= 0) return;
    memberOverlayId.set(userId);
  }

  return (
    <View
      class="flex-1 min-h-0 flex-col"
      style={{
        position: "relative",
        backgroundColor: "#f6f4fc",
        backgroundImage: "linear-gradient(180deg, #faf8fe 0%, #f4f1fb 100%)",
      }}
    >
      <View class="rounded-full" style={{ position: "absolute", left: -120, top: -120, width: 640, height: 360, backgroundColor: "rgba(116,103,199,0.085)", filter: "blur(70px)", pointerEvents: "none" }} />
      <View class="rounded-full" style={{ position: "absolute", right: -120, top: -110, width: 560, height: 340, backgroundColor: "rgba(236,72,153,0.065)", filter: "blur(70px)", pointerEvents: "none" }} />
      <AppTitleBar />
      <View class="flex-1 min-h-0" style={{ position: "relative", zIndex: 1 }}>
        <View class="flex-1 min-h-0">
          <If when={page() === "live"}><LivePage store={store} mode={() => "live"} onOpenLive={() => navigate("live")} onOpenReplays={() => navigate("playbacks")} onOpenMember={openMember} onOpenShows={() => navigate("shows")} /></If>
          <If when={page() === "playbacks"}><LivePage store={store} mode={() => "playback"} onOpenLive={() => navigate("live")} onOpenReplays={() => navigate("playbacks")} onOpenMember={openMember} onOpenShows={() => navigate("shows")} /></If>
          <If when={page() === "members"}><MemberLibrary store={store} onOpenPlaybacks={() => navigate("playbacks")} /></If>
          <If when={page() === "settings"}><SettingsPage store={store} onOpenAccount={() => navigate("account")} onOpenMembers={() => navigate("members")} /></If>
          <If when={page() === "shows"}><ShowsPage store={store} /></If>
          <If when={page() === "albums"}><AlbumsPage store={store} player={albumPlayer} /></If>
          <If when={page() === "elections"}><ElectionsPage /></If>
          <If when={page() === "account"}><AccountPage store={store} onBack={() => navigate("settings")} /></If>
          <If when={roomVisited()}>
            <View style={{ flex: 1, minHeight: 0, display: page() === "room" ? "flex" : "none", flexDirection: "column" }}>
              <RoomsPage store={store} onOpenAccount={() => navigate("account")} active={() => page() === "room"} onOpenMember={openMember} />
            </View>
          </If>
        </View>
        <AlbumAudioBar player={albumPlayer} />
        <AppDock page={page} setPage={navigate} unreadTotal={() => unreadTotal(store.unread.snapshot())} />
        <If when={memberOverlayId() !== null}>
          <MemberProfileOverlay
            store={store}
            userId={memberOverlayId}
            onClose={() => memberOverlayId.set(null)}
            onOpenPlaybacks={() => {
              memberOverlayId.set(null);
              navigate("playbacks");
            }}
          />
        </If>
      </View>
      <DownloadsEntry store={store} onOpen={() => taskCenterOpen.set(true)} />
      <If when={taskCenterOpen()}>
        <DownloadsCard store={store} onClose={() => taskCenterOpen.set(false)} />
      </If>
      <ToastHost />
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="Desktop48 lite"
    defaultSize={{ width: 1360, height: 860 }}
    minSize={{ width: 1140, height: 740 }}
    defaultMode="normal"
    titleBar={{ style: "hidden", height: 36, controls: "app" }}
    ref={(node) => { mainWindow = node; }}
  >
    <App />
  </Window>
));
