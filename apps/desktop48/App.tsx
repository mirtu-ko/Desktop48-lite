import { Image, Notifications, appInfo, computed, effect, keymap, mount, platform, signal, Text, untracked, View } from "nsh";
import { TitleBar } from "nsh/base";
import { Button } from "./src/shared/ui/button";
import { Application, Tray, Window, currentWindow, displays, isAvailable as desktopAvailable, type WindowRef } from "nsh/desktop";
import { Desktop48Backend } from "desktop48-native";
import { createAppStore } from "./src/app/store";
import { LivePage, openLiveOrPlaybackFloat } from "./src/features/live/LivePage";
import { BilibiliLivePage } from "./src/features/live/BilibiliLivePage";
import { MemberLibrary } from "./src/features/members/MemberLibrary";
import { MemberProfileOverlay } from "./src/features/members/MemberProfileOverlay";
import { SettingsPage } from "./src/features/settings/SettingsPage";
import { ShowsPage } from "./src/features/shows/ShowsPage";
import { AlbumsPage } from "./src/features/albums/AlbumsPage";
import { AlbumAudioBar, createAlbumPlayer } from "./src/features/albums/album-player";
import { ElectionsPage } from "./src/features/elections/ElectionsPage";
import { RoomsLoginGate, RoomsPage } from "./src/features/rooms/RoomsPage";
import { MessagesPage } from "./src/features/messages/MessagesPage";
import { AccountPage } from "./src/features/account/AccountPage";
import { UI_ICONS } from "./src/shared/ui/icons";
import appIcon from "./src/assets/icon.png";
import { ToastHost, showToast } from "./src/shared/ui/toast";
import { DownloadsCard, DownloadsEntry } from "./src/features/downloads/downloads";
import { dockUnreadText, unreadTotal } from "./src/features/rooms/rooms-view";
import { MOTION_COLORS, MOTION_SURFACE } from "./src/shared/ui/chrome";
import { BackTopButton } from "./src/shared/ui/back-top-button";
import { refreshPage, scrollPageToTop } from "./src/shared/lib/page-control";
import { boundsToArea, fitWindowToWorkArea, initialMainGeometry, primaryWorkArea } from "./src/shared/lib/window-geometry";
import { trackEvent, trackPage } from "./src/shared/lib/umami";
import { REMOTE_CONFIG_REFRESH_MS, resolveMediaConfig } from "./src/features/albums/remote-config";

export type PageId = "live" | "playbacks" | "bilibili" | "members" | "settings" | "shows" | "albums" | "elections" | "account" | "room" | "messages";

/** 主页面 → 旧版 hash 路由路径（埋点 pageview 与事件 URL 共用）。 */
export function pageAnalyticsPath(id: PageId): string {
  switch (id) {
    case "live": return "/lives";
    case "playbacks": return "/lives/playbacks";
    case "bilibili": return "/lives/bilibili";
    case "shows": return "/shows";
    case "albums": return "/albums";
    case "members": return "/members";
    case "elections": return "/elections";
    case "room": return "/rooms";
    case "messages": return "/rooms/messages";
    case "settings": return "/setting";
    case "account": return "/account";
  }
}

let mainWindow: WindowRef | undefined;
let trayReady = false;

function shouldHideMainWindowOnClose(): boolean {
  return platform.os === "macos" || trayReady;
}

/** 隐藏主窗口到系统托盘 / Dock：后台未读检测、QChat 推送与开播提醒继续运行。 */
function hideMainWindow(): void {
  const win = Window.get("main") ?? mainWindow;
  win?.hide();
}

function showMainWindow(): void {
  const win = Window.get("main") ?? mainWindow;
  if (!win) return;
  if (win.state()?.minimized) win.restore();
  win.show();
  win.focus();
}

function setupSystemTray(): void {
  if (!desktopAvailable) return;
  try {
    Tray.set({
      icon: appIcon,
      tooltip: "Desktop48 Native",
      onClick: () => showMainWindow(),
      menu: [
        { label: "显示主窗口", onSelect: () => showMainWindow() },
        { type: "separator" },
        { label: "退出应用", onSelect: () => Application.quit() },
      ],
    });
    Application.setQuitMode("explicit");
    trayReady = true;
  } catch {
    trayReady = false;
  }
}

interface DockEntry {
  id: PageId;
  label: string;
  icon: typeof UI_ICONS.dockLive;
  color: string;
}

/** Original Desktop48 dock order: 直播 / 房间 / 公演 / 影音 / 成员 / 总选 / 设置. */
const DOCK_ITEMS: readonly DockEntry[] = [
  { id: "live", label: "直播", icon: UI_ICONS.dockLive, color: "#f43f5e" },
  { id: "room", label: "房间", icon: UI_ICONS.dockRoom, color: "#06b6d4" },
  { id: "shows", label: "公演", icon: UI_ICONS.dockShows, color: "#a855f7" },
  { id: "albums", label: "影音", icon: UI_ICONS.dockFilm, color: "#7467c7" },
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
  if (page === "playbacks" || page === "bilibili") return "live";
  if (page === "account") return "settings";
  if (page === "messages") return "room";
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
  function close() {
    if (shouldHideMainWindowOnClose()) {
      hideMainWindow();
      return;
    }
    win?.close();
  }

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
          height: 34,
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

  let lastTitlePressAt = 0;
  function handleTitlePress(event: { clickCount?: number }) {
    const now = Date.now();
    const clickCount = event.clickCount ?? 1;
    if (clickCount >= 2 || (lastTitlePressAt > 0 && now - lastTitlePressAt <= 350)) {
      lastTitlePressAt = 0;
      toggleMaximize();
      return;
    }
    lastTitlePressAt = now;
  }

  return (
    <View testID="app-titlebar" onPress={handleTitlePress} style={{ width: "100%" }}>
    <TitleBar
      class="flex-row items-center justify-between"
      style={{
        height: 34,
        zIndex: 2,
        backgroundColor: "#f6f3fe",
        backgroundImage: "linear-gradient(90deg, #f6f3fe, #f0edfc)",
        borderBottomWidth: 1,
        borderBottomColor: "rgba(116,103,199,0.12)",
      }}
    >
      <View class="flex-row items-center gap-2.5" style={{ height: 34, paddingLeft: 14 }}>
        <Image src={appIcon} style={{ width: 18, height: 18, borderRadius: 5, objectFit: "contain" }} />
        <Text style={{ fontSize: 13, fontWeight: 600, lineHeight: 18, color: "#1f1b2e" }}>Desktop48 Native</Text>
      </View>
      <View class="flex-row items-center" style={{ height: 34 }}>
        <ActionButton label="titlebar-minimize" icon={UI_ICONS.minus} onPress={minimize} />
        <ActionButton label="titlebar-maximize" icon={isMaximized() ? UI_ICONS.restore : UI_ICONS.maximize} onPress={toggleMaximize} />
        <ActionButton label="titlebar-close" icon={UI_ICONS.close} onPress={close} close />
      </View>
    </TitleBar>
    </View>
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

function AppDock(props: {
  items: () => readonly DockEntry[];
  page: () => PageId;
  onSelect: (id: PageId) => void;
  onRevisit: (id: PageId) => void;
  unreadTotal: () => number;
}) {
  const active = () => dockActive(props.page());
  let lastDockPressId: PageId | "" = "";
  let lastDockPressAt = 0;
  let lastPressWasActive = false;
  function handleDockPress(item: DockEntry) {
    const now = Date.now();
    const current = active();
    if (current === item.id) {
      if (lastPressWasActive && lastDockPressId === item.id && now - lastDockPressAt <= 350) {
        lastDockPressId = "";
        lastDockPressAt = 0;
        lastPressWasActive = false;
        props.onRevisit(item.id);
        return;
      }
      lastDockPressId = item.id;
      lastDockPressAt = now;
      lastPressWasActive = true;
      props.onSelect(item.id);
      return;
    }
    lastDockPressId = item.id;
    lastDockPressAt = now;
    lastPressWasActive = false;
    props.onSelect(item.id);
  }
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
        {props.items().map((item) => (
          <DockButton
            item={item}
            selected={active() === item.id}
            badge={item.id === "room" ? props.unreadTotal() : 0}
            onPress={() => handleDockPress(item)}
          />
        ))}
      </View>
    </View>
  );
}

function App() {
  const page = signal<PageId>("live");
  // 对齐原版 KeepAlive：所有主页面首次进入后保持挂载，切走只隐藏（display:none），
  // 再切回不重置搜索 / 筛选 / 滚动 / 已选房间与消息流，也不重复首灌。
  const visited = signal<Partial<Record<PageId, boolean>>>({ live: true });
  const lastLivePage = signal<PageId>("live");
  const taskCenterOpen = signal(false);
  function navigate(id: PageId) {
    const previous = page();
    if (!visited()[id]) visited.set({ ...visited(), [id]: true });
    if (id === "live" || id === "playbacks" || id === "bilibili") lastLivePage.set(id);
    if (id !== previous) trackPage(pageAnalyticsPath(id), pageAnalyticsPath(previous));
    page.set(id);
  }
  /** Dock / Cmd+1..7：子页复用父菜单高亮（回放/Bilibili 属于直播），从其他页返回时恢复上次直播子页。 */
  function selectDock(id: PageId) {
    if (id === "settings" && page() === "account") {
      navigate("settings");
      return;
    }
    if (id === "room" && page() === "messages") {
      navigate("room");
      return;
    }
    if (dockActive(page()) === id) return;
    navigate(id === "live" ? lastLivePage() : id);
  }
  /** Dock 当前项双击：回顶；当前在直播菜单内时一并刷新当前子页（直播 / 回放 / Bilibili）。 */
  function revisitDock(id: PageId) {
    const key = page();
    scrollPageToTop(key);
    if (id === "live") refreshPage(key);
  }
  const pageLayerStyle = (id: PageId) => ({
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    display: page() === id ? "flex" as const : "none" as const,
    flexDirection: "column" as const,
  });
  const memberOverlayId = signal<number | null>(null);
  const roomMemberTarget = signal<number | null>(null);
  const roomMemberKindTarget = signal<"room" | "small" | null>(null);
  const playbackMemberTarget = signal<number | null>(null);
  const backend = new Desktop48Backend();
  const store = createAppStore(backend);
  const albumPlayer = createAlbumPlayer();
  const visibleDockItems = computed<readonly DockEntry[]>(() => {
    const mediaVisible = resolveMediaConfig(store.remoteConfig.snapshot()).visible;
    return mediaVisible ? DOCK_ITEMS : DOCK_ITEMS.filter((item) => item.id !== "albums");
  });

  // 应用级快捷键（Cmd/Ctrl+1..N 切 Dock、Cmd/Ctrl+R 刷新当前页、Cmd/Ctrl+, 设置、Home 回顶；调试构建 Cmd/Ctrl+Shift+T 复制 Token）。
  effect(() => {
    const items = visibleDockItems();
    const unbinds: Array<() => void> = [];
    const bindCommand = (combo: string, handler: () => void) => {
      const options = { when: "notEditing" as const };
      unbinds.push(keymap.bind(`mod+${combo}`, handler, options));
      if (platform.os === "macos") unbinds.push(keymap.bind(`ctrl+${combo}`, handler, options));
    };
    items.forEach((item, index) => {
      if (index < 9) bindCommand(String(index + 1), () => selectDock(item.id));
    });
    bindCommand("r", () => {
      const key = page();
      scrollPageToTop(key);
      refreshPage(key);
    });
    bindCommand(",", () => selectDock("settings"));
    unbinds.push(keymap.bind("home", () => scrollPageToTop(page()), { when: "notEditing" }));
    if (store.dev.isDebug()) {
      const copyToken = () => {
        const res = store.dev.copyPocketToken();
        if (res.ok) showToast("已复制当前口袋48 Token", "success");
        else showToast(res.reason || "复制调试 Token 失败", "warning");
      };
      unbinds.push(keymap.bind("mod+shift+t", copyToken, { when: "always" }));
    }
    return () => {
      for (const unbind of unbinds) unbind();
    };
  });

  // 主窗口未读角标同步到系统（macOS Dock / Windows 任务栏 / Linux 角标；CS 只接受非负整数）。
  let lastSystemBadge = -1;
  effect(() => {
    const total = Math.max(0, Math.floor(unreadTotal(store.unread.snapshot())));
    if (total === lastSystemBadge) return;
    lastSystemBadge = total;
    void Notifications.setBadge(total).catch(() => {
      // 终端 / 无签名包 / 未授予通知能力时系统角标不可用，忽略。
    });
  });

  // 显示器插拔 / 分辨率 / 缩放变化后，仅在越界时把主窗收回可见区（不覆盖用户手动尺寸）。
  effect(() => {
    const list = displays();
    if (list.length === 0) return;
    const win = Window.get("main");
    if (!win) return;
    untracked(() => {
      const st = win.state();
      if (!st || st.mode !== "normal" || st.minimized) return;
      const display = st.display as unknown as {
        visibleBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
      } | null;
      const area = display?.visibleBounds ? boundsToArea(display.visibleBounds) : primaryWorkArea(list);
      const current = boundsToArea(st.bounds);
      const next = fitWindowToWorkArea(current, area);
      if (
        Math.abs(next.x - current.x) > 0.5
        || Math.abs(next.y - current.y) > 0.5
        || Math.abs(next.width - current.width) > 0.5
        || Math.abs(next.height - current.height) > 0.5
      ) {
        win.setBounds({
          origin: { x: next.x, y: next.y },
          size: { width: next.width, height: next.height },
        });
      }
    });
  });

  // 首次启动 pageview 与 app:start（带应用版本：UA 只能解析出 OS）。
  effect(() => {
    trackPage(pageAnalyticsPath("live"));
    trackEvent("app:start", { version: appInfo().version || "" });
  });

  // 启动时静默同步一次口袋关注（未登录自动跳过），让成员库 / 房间页看到账号侧关注。
  if (store.account().loggedIn) void store.follows.syncIfStale(5 * 60 * 1000);

  // 应用级未读轮询：页面没开、窗口在后台时也照常积累未读。
  const unreadTimer = setInterval(() => { void store.unread.tick(); }, 60000);
  // 远程紧急开关配置刷新（启动后异步拉一次，之后每 5 分钟刷新；ephemeral 测试目录跳过外网请求）。
  const remoteConfigTimer = setInterval(() => { void store.remoteConfig.refreshRemote(); }, REMOTE_CONFIG_REFRESH_MS);
  void store.remoteConfig.refreshRemote();
  // 后台房间消息推送与个人开播提醒（主窗口隐藏到托盘后继续运行）。
  let alertsTicking = false;
  const alertsTimer = setInterval(() => {
    if (alertsTicking || !store.account().loggedIn) return;
    alertsTicking = true;
    const win = Window.get("main") ?? mainWindow;
    const st = win?.state();
    const mainFocused = Boolean(st?.visible && !st?.minimized && st?.focused);
    void store.alerts
      .tick(mainFocused)
      .then(async (res) => {
        if (!res.notices || res.notices.length === 0) return;
        for (const notice of res.notices) {
          try {
            const perm = await Notifications.permission();
            if (perm === "default") await Notifications.requestPermission();
            await Notifications.show({
              id: notice.id,
              title: notice.title,
              body: notice.body,
            });
          } catch {
            // 系统通知权限未授予或无签名终端环境时忽略
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        alertsTicking = false;
      });
  }, 2000);
  // 系统通知点击路由：唤起主窗并跳转到目标大/小房间，或直接打开新开播成员的直播浮窗。
  effect(() => {
    try {
      return Notifications.on("press", (press) => {
        showMainWindow();
        void store.alerts
          .resolveClick(press.id)
          .then(async (route) => {
            if (!route) return;
            if (route.routeKind === "room" && route.userId > 0) {
              openRoom(route.userId, route.roomKind === "small" ? "small" : "room");
              return;
            }
            if (route.routeKind === "live" && route.liveId) {
              const opened = await openLiveOrPlaybackFloat(store, {
                liveId: route.liveId,
                kind: "live",
                title: route.title || undefined,
                anchor: route.nickname || undefined,
                startTimeMs: route.startTime || undefined,
                liveType: route.liveType || undefined,
              });
              if (!opened.ok && opened.error) showToast(opened.error, "warning");
            }
          })
          .catch(() => {});
      });
    } catch {
      return undefined;
    }
  });
  // 任务中心与播放器录制/下载按钮共用任务快照；仅在有运行中任务时轮询进度。
  store.tasks.refresh();
  const hasActiveMediaTasks = computed(() => store.tasks.snapshot().some((task) => task.state === "running" || task.state === "stopping" || task.state === "recording"));
  effect(() => {
    if (!hasActiveMediaTasks()) return;
    const timer = setInterval(() => { store.tasks.refresh(); }, 700);
    return () => clearInterval(timer);
  });
  effect(() => () => {
    clearInterval(unreadTimer);
    clearInterval(alertsTimer);
    clearInterval(remoteConfigTimer);
  });
  void store.unread.tick();

  function openMember(userId: number) {
    if (!Number.isFinite(userId) || userId <= 0) return;
    const member = store.membersSnapshot().members.find((entry) => entry.userId === userId);
    if (member) {
      const from = page() === "room" ? "room" : page() === "playbacks" ? "playback" : "live";
      trackEvent("member:detail_open", { starName: member.name || member.stageName || "", from });
    }
    memberOverlayId.set(userId);
  }

  function openRoom(userId: number, roomKind: "room" | "small" = "room") {
    if (!Number.isFinite(userId) || userId <= 0) return;
    memberOverlayId.set(null);
    roomMemberKindTarget.set(roomKind);
    roomMemberTarget.set(userId);
    navigate("room");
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
          <If when={visited().live}>
            <View style={pageLayerStyle("live")}>
              <LivePage store={store} mode={() => "live"} active={() => page() === "live"} onOpenLive={() => navigate("live")} onOpenReplays={() => navigate("playbacks")} onOpenBilibili={() => navigate("bilibili")} onOpenMember={openMember} onOpenShows={() => navigate("shows")} />
            </View>
          </If>
          <If when={visited().playbacks}>
            <View style={pageLayerStyle("playbacks")}>
              <LivePage
              store={store}
              mode={() => "playback"}
              active={() => page() === "playbacks"}
              onOpenLive={() => navigate("live")}
              onOpenReplays={() => navigate("playbacks")}
              onOpenBilibili={() => navigate("bilibili")}
              onOpenMember={openMember}
              onOpenShows={() => navigate("shows")}
              memberPreset={playbackMemberTarget}
              onMemberPresetHandled={() => playbackMemberTarget.set(null)}
            />
            </View>
          </If>
          <If when={visited().bilibili}>
            <View style={pageLayerStyle("bilibili")}>
              <BilibiliLivePage
                store={store}
                active={() => page() === "bilibili"}
                onOpenLive={() => navigate("live")}
                onOpenReplays={() => navigate("playbacks")}
                onOpenBilibili={() => navigate("bilibili")}
                onOpenMember={openMember}
              />
            </View>
          </If>
          <If when={visited().members}>
            <View style={pageLayerStyle("members")}>
              <MemberLibrary
                store={store}
                onOpenPlaybacks={(userId) => {
                  if (userId && Number.isFinite(userId) && userId > 0) playbackMemberTarget.set(userId);
                  navigate("playbacks");
                }}
                onOpenRoom={openRoom}
              />
            </View>
          </If>
          <If when={visited().settings}>
            <View style={pageLayerStyle("settings")}>
              <SettingsPage store={store} onOpenAccount={() => navigate("account")} onOpenMembers={() => navigate("members")} />
            </View>
          </If>
          <If when={visited().shows}>
            <View style={pageLayerStyle("shows")}>
              <ShowsPage store={store} />
            </View>
          </If>
          <If when={visited().albums}>
            <View style={pageLayerStyle("albums")}>
              <AlbumsPage store={store} player={albumPlayer} />
            </View>
          </If>
          <If when={visited().elections}>
            <View style={pageLayerStyle("elections")}>
              <ElectionsPage />
            </View>
          </If>
          <If when={visited().account}>
            <View style={pageLayerStyle("account")}>
              <AccountPage store={store} onBack={() => navigate("settings")} />
            </View>
          </If>
          <If when={visited().room}>
            <View style={pageLayerStyle("room")}>
              <If
                when={store.account().loggedIn}
                else={<RoomsLoginGate onOpenAccount={() => navigate("account")} />}
              >
                {/* 以账号会话为 key：退出时卸载门禁，换号 / 重新登录时重建整个房间页。 */}
                <Each of={[store.accountSessionKey()]} key={(session) => session}>
                  {() => (
                    <RoomsPage
                      store={store}
                      onOpenAccount={() => navigate("account")}
                      active={() => page() === "room"}
                      onOpenMessages={() => navigate("messages")}
                      onOpenMember={openMember}
                      temporaryMember={roomMemberTarget}
                      temporaryRoomKind={roomMemberKindTarget}
                      onTemporaryMemberHandled={() => {
                        roomMemberTarget.set(null);
                        roomMemberKindTarget.set(null);
                      }}
                    />
                  )}
                </Each>
              </If>
            </View>
          </If>
          <If when={visited().messages}>
            <View style={pageLayerStyle("messages")}>
              <MessagesPage
                store={store}
                active={() => page() === "messages"}
                onOpenRooms={() => navigate("room")}
                onOpenAccount={() => navigate("account")}
              />
            </View>
          </If>
        </View>
        <AlbumAudioBar player={albumPlayer} />
        <BackTopButton page={() => page()} />
        <AppDock items={() => visibleDockItems()} page={page} onSelect={selectDock} onRevisit={revisitDock} unreadTotal={() => unreadTotal(store.unread.snapshot())} />
        <If when={memberOverlayId() !== null}>
          <MemberProfileOverlay
            store={store}
            userId={memberOverlayId}
            onClose={() => memberOverlayId.set(null)}
            onOpenPlaybacks={(userId) => {
              memberOverlayId.set(null);
              if (userId && Number.isFinite(userId) && userId > 0) playbackMemberTarget.set(userId);
              navigate("playbacks");
            }}
            onOpenRoom={openRoom}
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

function AppRoot() {
  setupSystemTray();
  // 监听器与托盘挂在窗口外层：即使窗口隐藏或第二实例唤起，仍能恢复主窗口。
  effect(() => {
    const offReopen = Application.on("reopen", showMainWindow);
    const offSecond = Application.on("secondInstance", () => showMainWindow());
    const offQuitReq = Application.on("quitRequest", () => Application.quit());
    return () => {
      offReopen();
      offSecond();
      offQuitReq();
      trayReady = false;
      try {
        Tray.set(null);
      } catch {
        // 清理托盘失败可忽略
      }
    };
  });

  const geometry = initialMainGeometry(displays());
  return (
    <Window
      id="main"
      title="Desktop48 Native"
      defaultSize={{ width: geometry.size.width, height: geometry.size.height }}
      defaultPosition={geometry.position}
      minSize={{ width: geometry.size.minWidth, height: geometry.size.minHeight }}
      defaultMode="normal"
      titleBar={{ style: "hidden", height: 34, controls: "app" }}
      closeOnPress={!shouldHideMainWindowOnClose()}
      onClosePress={shouldHideMainWindowOnClose() ? hideMainWindow : undefined}
      ref={(node) => { mainWindow = node; }}
    >
      <App />
    </Window>
  );
}

mount(AppRoot);
