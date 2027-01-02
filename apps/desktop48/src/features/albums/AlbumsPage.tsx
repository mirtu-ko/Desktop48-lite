import { Image, Scroll, Text, View, effect, openUrl, signal, windowSize } from "nsh";
import { Input } from "nsh/base";
import { Button } from "../../shared/ui/button";
import type { AlbumCatalog } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import { AlbumDetailModal } from "./AlbumDetailModal";
import type { AlbumPlayerController } from "./album-player";
import {
  albumTagGradient,
  albumTagLabel,
  albumTotalDurationLabel,
  albumYearOptions,
  filterAlbums,
  highlightParts,
  isPlayableSong,
  playableSongCount,
  searchAlbumCatalog,
  type AlbumRecord,
  type AlbumSearchHit,
} from "./album-view";
import { MediaFilterBar } from "./MediaFilterBar";
import { OfficialVideosPanel } from "./OfficialVideosPanel";
import { OfficialSiteVideosPanel } from "./OfficialSiteVideosPanel";
import { readCachedAlbums, writeCachedAlbums } from "./media-cache";
import { resolveMediaConfig, type MediaTabKey } from "./remote-config";
import { UI_ICONS } from "../../shared/ui/icons";
import { FloatingRefreshButton } from "../../shared/ui/refresh-button";
import { MOTION_COLORS, MOTION_SURFACE, MOTION_TRANSFORM } from "../../shared/ui/chrome";
import { VinylLabel } from "../../shared/ui/motion-widgets";
import { clearToast, showToast } from "../../shared/ui/toast";
import { trackEvent } from "../../shared/lib/umami";

interface LinkError {
  code?: string;
  message?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Original fluid(min,max) follows the app-height step (641px..900px), with the 1.4x growth room. */
function fluidByHeight(height: number, min: number, max: number): number {
  const progress = clamp((height - 641) / (900 - 641), 0, 1);
  const value = min + (max - min) * progress;
  return Math.min(min + (max - min) * 1.4, value);
}

const FLOATING_GLASS = {
  position: "absolute" as const,
  zIndex: 7,
  borderRadius: 999,
  backgroundColor: "rgba(255,255,255,0.84)",
  borderWidth: 1,
  borderColor: "rgba(116,103,199,0.10)",
  backdropFilter: "blur(18px) saturate(165%)",
  boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
};

const MEDIA_TABS: ReadonlyArray<{ key: MediaTabKey; label: string }> = [
  { key: "albums", label: "专辑" },
  { key: "videos", label: "官方视频" },
  { key: "site", label: "官网精选" },
];

export function AlbumsPage(props: { store: AppStore; player: AlbumPlayerController }) {
  const catalog = signal<AlbumCatalog | null>(null);
  const loading = signal(false);
  const error = signal("");
  void readCachedAlbums().then((cached) => {
    if (cached && catalog() === null) catalog.set(cached.data);
  });
  const query = signal("");
  const year = signal("all");
  const tag = signal("all");
  const activeTab = signal<MediaTabKey>("albums");
  const videosMounted = signal(false);
  const siteMounted = signal(false);
  const selectedId = signal<string | null>(null);
  const searchOpen = signal(false);
  const composing = signal(false);
  const hoveredSid = signal<string | null>(null);
  const hoveredResult = signal<string | null>(null);

  let scrollRef: { scrollTo(options: { x?: number; y?: number; animated?: boolean }): void } | null = null;
  let refreshVideosFn: (() => void) | null = null;
  let refreshSiteFn: (() => void) | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;

  const mediaConfig = () => resolveMediaConfig(props.store.remoteConfig.snapshot());
  const availableTabs = () => MEDIA_TABS.filter((tab) => mediaConfig().tabs[tab.key]);
  const mediaUnavailable = () => !mediaConfig().visible || availableTabs().length === 0;
  const unavailableReason = () => {
    const cfg = mediaConfig();
    if (cfg.reason) return cfg.reason;
    return cfg.visible ? "影音内容暂时不可用，请稍后再试" : "影音功能已暂时关闭";
  };

  let lastResolvedTab = "";
  effect(() => {
    const tabs = availableTabs();
    if (tabs.length === 0) return;
    const current = activeTab();
    if (!tabs.some((tab) => tab.key === current)) {
      const next = tabs[0].key;
      if (lastResolvedTab !== next) {
        lastResolvedTab = next;
        activeTab.set(next);
      }
      if (next === "videos" && !videosMounted()) videosMounted.set(true);
      if (next === "site" && !siteMounted()) siteMounted.set(true);
    } else {
      lastResolvedTab = current;
    }
  });

  // Defer hover-only re-renders so an immediate press on a card is not lost to an in-flight hover update.
  function hoverAlbum(sid: string | null) {
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = null;
    if (sid === null) {
      hoveredSid.set(null);
      return;
    }
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      hoveredSid.set(sid);
    }, 60);
  }

  effect(() => () => { if (hoverTimer) clearTimeout(hoverTimer); });

  const albums = (): AlbumRecord[] => (catalog() ? catalog()!.albums : []);
  const filtered = (): AlbumRecord[] => filterAlbums(albums(), year(), tag());
  const search = () => searchAlbumCatalog(albums(), query());
  const selectedAlbum = (): AlbumRecord | null => albums().find((album) => album.sid === selectedId()) ?? null;
  const selectedIndex = () => filtered().findIndex((album) => album.sid === selectedId());

  function selectTab(next: MediaTabKey) {
    if (activeTab() === next) {
      if (next === "albums") void refreshAlbums();
      else if (next === "videos") refreshVideosFn?.();
      else refreshSiteFn?.();
      return;
    }
    if (next === "videos" && !videosMounted()) videosMounted.set(true);
    if (next === "site" && !siteMounted()) siteMounted.set(true);
    activeTab.set(next);
  }

  const metrics = () => {
    const size = windowSize();
    const width = Math.max(0, size.width);
    const height = Math.max(0, size.height);
    const paddingX = clamp(width * 0.01, 12, 32);
    const gap = clamp(width * 0.0115, 12, 16);
    const contentWidth = Math.max(0, width - paddingX * 2);
    const minWidth = Math.min(
      265,
      Math.max(clamp(width * 0.172, 215, 240), (contentWidth - 3 * gap) / 4),
    );
    const columns = Math.max(1, Math.floor((contentWidth + gap) / (minWidth + gap)));
    const cover = clamp(width * 0.069, 86, 96);
    const vinyl = clamp(width * 0.059, 74, 82);
    const innerGap = clamp(width * 0.023, 20, 32);
    const inset = clamp(width * 0.0086, 9, 12);
    const cardWidth = Math.max(0, (contentWidth - gap * (columns - 1)) / columns);
    return {
      cardWidth,
      width,
      height,
      paddingX,
      gap,
      columns,
      cover,
      vinyl,
      innerGap,
      inset,
      floatTop: fluidByHeight(height, 10, 12),
      tabbarTop: fluidByHeight(height, 50, 64),
      radiusLg: fluidByHeight(height, 16, 18),
      cardRadius: fluidByHeight(height, 18, 18),
    };
  };

  const rows = () => {
    const list = filtered();
    const columns = metrics().columns;
    const out: AlbumRecord[][] = [];
    for (let index = 0; index < list.length; index += columns) out.push(list.slice(index, index + columns));
    return out;
  };

  const skeletonRows = () => {
    const columns = metrics().columns;
    return Array.from({ length: Math.ceil(8 / columns) }, (_, row) => {
      const count = Math.min(columns, 8 - row * columns);
      return Array.from({ length: count }, (_, index) => row * columns + index);
    });
  };

  async function refreshAlbums() {
    if (loading()) return;
    loading.set(true);
    error.set("");
    try {
      const next = await props.store.albums.fetchCatalog();
      catalog.set(next);
      writeCachedAlbums(next);
    } catch (caught) {
      const message = String(caught);
      error.set(message);
      if (catalog() !== null) showToast(`刷新曲库失败：${message}`, "error");
    } finally {
      loading.set(false);
    }
  }

  function refreshActiveTab() {
    const tab = activeTab();
    if (tab === "videos") {
      refreshVideosFn?.();
      return;
    }
    if (tab === "site") {
      refreshSiteFn?.();
      return;
    }
    void refreshAlbums();
  }

  effect(() => {
    const scrollerGetter = () => scrollRef;
    const refresher = () => { refreshActiveTab(); };
    registerPageScroller("albums", scrollerGetter);
    registerPageRefresh("albums", refresher);
    return () => {
      unregisterPageScroller("albums", scrollerGetter);
      unregisterPageRefresh("albums", refresher);
    };
  });

  function openAlbum(album: AlbumRecord) {
    selectedId.set(album.sid);
    clearToast();
  }

  function closeAlbum() {
    selectedId.set(null);
  }

  function stepAlbum(delta: 1 | -1) {
    const list = filtered();
    const current = selectedIndex();
    const next = current + delta;
    if (next < 0 || next >= list.length) return;
    selectedId.set(list[next].sid);
  }

  function closeSearch() {
    searchOpen.set(false);
    query.set("");
    composing.set(false);
  }

  function toggleSearch() {
    if (searchOpen()) {
      closeSearch();
    } else {
      searchOpen.set(true);
      query.set("");
    }
    scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
  }

  function playHit(hit: AlbumSearchHit) {
    if (!isPlayableSong(hit.song)) return;
    props.player.playFromAlbum(hit.album, hit.song);
  }

  async function openExternal(url: string, label: string) {
    if (!url) return;
    try {
      const result = await openUrl(url);
      if (result.opened) showToast(`已在系统浏览器打开${label}`, "success");
      else showToast(`没有应用可以打开${label}`, "warning");
    } catch (caught) {
      const failure = caught as LinkError | null;
      showToast(`无法打开${label}：${failure?.message || failure?.code || String(caught)}`, "error");
    }
  }

  function randomPlay() {
    if (loading() || albums().length === 0) return;
    props.player.playRandom(albums());
  }

  void refreshAlbums();

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      <If when={mediaUnavailable()}>
        <View testID="media-unavailable" class="flex-1 items-center justify-center" style={{ padding: 24, gap: 10 }}>
          <View class="items-center justify-center rounded-full" style={{ width: 96, height: 96, backgroundColor: "#f1effb" }}>
            <Image src={UI_ICONS.dockFilm} style={{ width: 40, height: 40, tintColor: "#b4aecb" }} />
          </View>
          <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>影音暂不可用</Text>
          <Text style={{ fontSize: 12.5, color: "#68617c", textAlign: "center" }}>{unavailableReason()}</Text>
        </View>
      </If>

      <If when={!mediaUnavailable()}>
      {/* 左上浮动一级 Tab：专辑 / 官方视频 / 官网精选 */}
      <View class="flex-row items-center" style={{ ...FLOATING_GLASS, left: 12, top: 12, padding: 4, gap: 3 }}>
        {availableTabs().map((item) => {
          const active = activeTab() === item.key;
          return (
            <Button
              testID={`media-tab-${item.key}`}
              accessibilityLabel={`media-tab-${item.key}`}
              onPress={() => selectTab(item.key)}
              class={`items-center justify-center rounded-full ${MOTION_COLORS}`}
              style={{
                height: fluidByHeight(windowSize().height, 28, 32),
                paddingLeft: fluidByHeight(windowSize().height, 12, 16),
                paddingRight: fluidByHeight(windowSize().height, 12, 16),
                backgroundColor: active ? "#7467c7" : "transparent",
                backgroundImage: active ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
                boxShadow: active
                  ? [{ x: 0, y: 2, blur: 8, spread: -2, color: "rgba(116,103,199,0.36)" }]
                  : undefined,
              }}
              hoverStyle={active ? undefined : { backgroundColor: "rgba(116,103,199,0.11)" }}
            >
              <Text style={{ fontSize: fluidByHeight(windowSize().height, 12.5, 13.5), fontWeight: active ? 600 : 500, color: active ? "#ffffff" : "#68617c" }}>{item.label}</Text>
            </Button>
          );
        })}
      </View>

      {/* 右上 FloatingRefreshDock：专辑 tab 显示随机/搜索/刷新；视频 tab 仅显示刷新 */}
      <View class="flex-row items-center" style={{ ...FLOATING_GLASS, right: 12, top: 12, padding: 4, gap: 6 }}>
        <If when={activeTab() === "albums"}>
        <Button
          accessibilityLabel="albums-random"
          onPress={randomPlay}
          disabled={loading() || albums().length === 0}
          class={`flex-row items-center justify-center rounded-full ${MOTION_SURFACE}`}
          style={{
            height: fluidByHeight(windowSize().height, 28, 32),
            paddingLeft: 13,
            paddingRight: 13,
            gap: 5,
            backgroundColor: "rgba(116,103,199,0.11)",
            borderWidth: 1,
            borderColor: "rgba(116,103,199,0.28)",
            opacity: loading() || albums().length === 0 ? 0.45 : 1,
          }}
          hoverStyle={{ backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)", borderColor: "transparent" }}
        >
          <Image src={UI_ICONS.shuffle} style={{ width: 14, height: 14, tintColor: "#564aa6" }} />
          <Text style={{ fontSize: 12, fontWeight: 600, color: "#564aa6" }}>随机播放</Text>
        </Button>
        <Button
          accessibilityLabel="albums-toggle-search"
          onPress={toggleSearch}
          disabled={loading() || albums().length === 0}
          class={`flex-row items-center justify-center rounded-full ${MOTION_SURFACE}`}
          style={{
            height: fluidByHeight(windowSize().height, 28, 32),
            paddingLeft: 13,
            paddingRight: 13,
            gap: 5,
            backgroundColor: searchOpen() ? "#7467c7" : "rgba(116,103,199,0.11)",
            backgroundImage: searchOpen() ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
            borderWidth: 1,
            borderColor: searchOpen() ? "transparent" : "rgba(116,103,199,0.28)",
            opacity: loading() || albums().length === 0 ? 0.45 : 1,
          }}
          hoverStyle={{ backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)", borderColor: "transparent" }}
        >
          <Image src={UI_ICONS.search} style={{ width: 14, height: 14, tintColor: searchOpen() ? "#ffffff" : "#564aa6" }} />
          <Text style={{ fontSize: 12, fontWeight: 600, color: searchOpen() ? "#ffffff" : "#564aa6" }}>搜索</Text>
        </Button>
        </If>
        <FloatingRefreshButton
          accessibilityLabel="albums-refresh"
          onPress={refreshActiveTab}
          disabled={activeTab() === "albums" && loading()}
          loading={activeTab() === "albums" && loading()}
        />
      </View>

      <If when={activeTab() === "albums" && searchOpen()}>
        <View
          style={{
            position: "absolute",
            right: 8,
            top: metrics().floatTop + fluidByHeight(metrics().height, 38, 44),
            zIndex: 8,
            width: Math.min(340, metrics().width - 16),
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 6,
            paddingBottom: 6,
            borderRadius: 999,
            backgroundColor: "rgba(255,255,255,0.90)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.85)",
            backdropFilter: "blur(18px) saturate(165%)",
            boxShadow: [{ x: 0, y: 8, blur: 24, spread: 0, color: "rgba(55,42,108,0.12)" }],
          }}
          onKeyDown={(event) => {
            if (event.isComposing || composing()) return;
            const key = (event.key || "").toLowerCase();
            if (key === "escape") {
              closeSearch();
            } else if (key === "enter") {
              const first = search().items.find((hit) => isPlayableSong(hit.song));
              if (first) playHit(first);
            }
          }}
        >
          <Image src={UI_ICONS.search} style={{ width: 14, height: 14, tintColor: "#7467c7", flexShrink: 0 }} />
          <Input
            testID="albums-search"
            accessibilityLabel="搜索单曲"
            value={query()}
            autoFocus
            onChange={(event) => query.set(event.value)}
            onCompositionChange={(event) => composing.set(event.composing)}
            onSubmit={() => {
              if (composing()) return;
              const first = search().items.find((hit) => isPlayableSong(hit.song));
              if (first) playHit(first);
            }}
            placeholder="搜索曲名 / 专辑 / 歌手"
            style={{ flex: 1, minWidth: 0, height: 30, paddingLeft: 0, paddingRight: 0, fontSize: 13, color: "#1f1b2e", backgroundColor: "transparent" }}
          />
          <If when={query() !== ""}>
            <Button
              accessibilityLabel="albums-clear-search"
              onPress={() => query.set("")}
              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
              style={{ width: 22, height: 22, backgroundColor: "rgba(116,103,199,0.11)", flexShrink: 0 }}
            >
              <Image src={UI_ICONS.close} style={{ width: 11, height: 11, tintColor: "#68617c" }} />
            </Button>
          </If>
        </View>
      </If>

      <View style={{ flex: 1, minHeight: 0, display: activeTab() === "albums" ? "flex" : "none", flexDirection: "column" }}>
      <Scroll
        ref={(instance) => { scrollRef = instance; }}
        class="flex-1 min-h-0"
        testID="albums-scroll"
        onScroll={(event) => { reportPageScroll("albums", event); }}
      >
        {/* 搜索打开时替换整页内容，与年份筛选无关，展示全曲库命中 */}
        <If when={searchOpen()}>
          <View style={{ paddingLeft: metrics().paddingX, paddingRight: metrics().paddingX, paddingTop: metrics().tabbarTop, paddingBottom: 8 + dockReserve(metrics().height) }}>
            <View
              testID="albums-search-results"
              style={{
                borderRadius: metrics().radiusLg,
                backgroundColor: "rgba(255,255,255,0.88)",
                borderWidth: 1,
                borderColor: "rgba(255,255,255,0.85)",
                boxShadow: [
                  { x: 0, y: 1, blur: 0, spread: 0, color: "rgba(255,255,255,0.9)" },
                  { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
                ],
                paddingLeft: 10,
                paddingRight: 10,
                paddingTop: 10,
                paddingBottom: 10,
              }}
            >
              <If when={query().trim() === ""}>
                <View class="items-center gap-2" style={{ paddingTop: 64, paddingBottom: 64 }}>
                  <View class="items-center justify-center rounded-full" style={{ width: 72, height: 72, backgroundColor: "#f1effb" }}>
                    <Image src={UI_ICONS.dockAlbums} style={{ width: 34, height: 34, tintColor: "#b4aecb" }} />
                  </View>
                  <Text style={{ fontSize: 14, fontWeight: 500, color: "#68617c" }}>输入曲名、专辑名或歌手名开始搜索</Text>
                </View>
              </If>
              <If when={query().trim() !== "" && search().total === 0}>
                <View class="items-center gap-2" style={{ paddingTop: 64, paddingBottom: 64 }}>
                  <View class="items-center justify-center rounded-full" style={{ width: 72, height: 72, backgroundColor: "#f1effb" }}>
                    <Image src={UI_ICONS.search} style={{ width: 30, height: 30, tintColor: "#b4aecb" }} />
                  </View>
                  <Text style={{ fontSize: 14, fontWeight: 500, color: "#68617c" }}>没有匹配的单曲，试试其他关键词</Text>
                </View>
              </If>
              <If when={query().trim() !== "" && search().total > 0}>
                <View class="flex-row items-baseline" style={{ gap: 10, marginBottom: 12, paddingLeft: 4, paddingRight: 4 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>
                    {`「${query().trim()}」共 ${search().total} 首${search().total > search().items.length ? `（显示前 ${search().items.length} 首）` : ""}`}
                  </Text>
                  <Text style={{ flex: 1, fontSize: 12, color: "#8e87a3", textAlign: "right" }}>曲名 / 专辑 / 歌手</Text>
                </View>
                <View style={{ flexDirection: "column", gap: 6 }}>
                  {search().items.map((hit) => {
                    const broken = !isPlayableSong(hit.song);
                    const active = props.player.current()?.key === hit.key;
                    const nameParts = highlightParts(hit.song.name, query());
                    const titleParts = highlightParts(hit.album.title, query());
                    const singerParts = highlightParts(hit.album.singer, query());
                    const hovered = hoveredResult() === hit.key;
                    const markStyle = { backgroundColor: "rgba(116,103,199,0.22)", borderRadius: 3 };
                    return (
                      <Button
                        accessibilityLabel={`album-search-result-${hit.album.sid}-${hit.song.songId}`}
                        onPress={() => playHit(hit)}
                        disabled={broken}
                        onMouseEnter={() => hoveredResult.set(hit.key)}
                        onMouseLeave={() => hoveredResult.set(null)}
                        class={`flex-row items-center ${MOTION_SURFACE}`}
                        style={{
                          gap: 12,
                          paddingLeft: 12,
                          paddingRight: 12,
                          paddingTop: 8,
                          paddingBottom: 8,
                          borderRadius: 14,
                          backgroundColor: active ? "rgba(116,103,199,0.10)" : hovered ? "rgba(116,103,199,0.08)" : "transparent",
                          opacity: broken ? 0.45 : 1,
                        }}
                      >
                        <Image src={hit.album.coverUrl} style={{ width: 40, height: 40, borderRadius: 14, objectFit: "cover", backgroundColor: "#ece9f6", flexShrink: 0 }} />
                        <View class="flex-1 min-w-0">
                          <View class="flex-row items-center" style={{ gap: 0, overflow: "hidden" }}>
                            {nameParts.map((part) => (
                              <Text style={{ fontSize: 14, fontWeight: 600, lineHeight: 20, color: active ? "#564aa6" : "#1f1b2e", ...(part.hit ? markStyle : {}) }}>{part.text}</Text>
                            ))}
                          </View>
                          <View class="flex-row items-center" style={{ gap: 0, marginTop: 3, overflow: "hidden" }}>
                            {titleParts.map((part) => (
                              <Text style={{ fontSize: 12, lineHeight: 17, color: "#68617c", ...(part.hit ? markStyle : {}) }}>{part.text}</Text>
                            ))}
                            <Text style={{ fontSize: 12, lineHeight: 17, color: "#8e87a3" }}> · </Text>
                            {singerParts.map((part) => (
                              <Text style={{ fontSize: 12, lineHeight: 17, color: "#68617c", ...(part.hit ? markStyle : {}) }}>{part.text}</Text>
                            ))}
                            <Text style={{ fontSize: 12, lineHeight: 17, color: "#8e87a3" }}>{` · ${hit.album.year}`}</Text>
                          </View>
                        </View>
                        <Text style={{ fontSize: 12, color: "#8e87a3", flexShrink: 0, fontVariant: ["tabular-nums"] }}>{hit.song.duration || "--:--"}</Text>
                        <If when={!broken}>
                          <Image src={UI_ICONS.play} style={{ width: 16, height: 16, flexShrink: 0, tintColor: "#7467c7", opacity: hovered ? 1 : 0 }} />
                        </If>
                      </Button>
                    );
                  })}
                </View>
              </If>
            </View>
          </View>
        </If>

        {/* 正常专辑网格 */}
        <If when={!searchOpen()}>
          <View style={{ paddingLeft: metrics().paddingX, paddingRight: metrics().paddingX, paddingTop: 62, paddingBottom: 8 + dockReserve(metrics().height) }}>
            <If when={albums().length > 0}>
              <MediaFilterBar
                testPrefix="albums-filter"
                primary={() => ({
                  label: "年份",
                  allKey: "all",
                  value: year(),
                  options: albumYearOptions(albums()).map((opt) => ({ key: opt.key, label: opt.label })),
                  defaultAccent: "#7467c7",
                  maxInline: 6,
                })}
                secondary={() => ({
                  label: "类型",
                  allKey: "all",
                  value: tag(),
                  options: [
                    { key: "all", label: "全部" },
                    { key: "zj", label: "专辑" },
                    { key: "ep", label: "EP" },
                    { key: "sg", label: "单曲" },
                  ],
                  defaultAccent: "#7467c7",
                  maxInline: 4,
                })}
                onSelectPrimary={(key) => year.set(key)}
                onSelectSecondary={(key) => tag.set(key)}
                onReset={() => {
                  year.set("all");
                  tag.set("all");
                }}
              />
            </If>
            <If when={error() !== "" && catalog() !== null}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 10,
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 8,
                  paddingBottom: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: "rgba(116,103,199,0.28)",
                  backgroundColor: "rgba(116,103,199,0.08)",
                }}
              >
                <Text style={{ fontSize: 12, color: "#564aa6" }}>刷新失败，当前显示上次缓存的内容</Text>
                <Button onPress={() => { void refreshAlbums(); }} style={{ padding: 0, backgroundColor: "transparent" }}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: "#564aa6" }}>重试</Text>
                </Button>
              </View>
            </If>
            {/* 首次读取：8 张专辑骨架 */}
            <If when={catalog() === null && loading()}>
              <View testID="albums-skeleton" style={{ flexDirection: "column", gap: metrics().gap }}>
                {skeletonRows().map((row) => (
                  <View style={{ flexDirection: "row", gap: metrics().gap }}>
                    {row.map(() => (
                      <View
                        class="flex-row items-center"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          padding: metrics().inset,
                          gap: metrics().innerGap,
                          borderRadius: metrics().radiusLg,
                          backgroundColor: "rgba(255,255,255,0.88)",
                          borderWidth: 1,
                          borderColor: "#e3dff0",
                        }}
                      >
                        <View style={{ width: metrics().cover, height: metrics().cover, borderRadius: metrics().radiusLg, backgroundColor: "#ece9f6", flexShrink: 0 }} />
                        <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
                          <View style={{ width: "72%", height: 18, borderRadius: 6, backgroundColor: "#ece9f6" }} />
                          <View style={{ width: "48%", height: 14, borderRadius: 6, backgroundColor: "#f1effb" }} />
                          <View style={{ width: "32%", height: 12, borderRadius: 6, backgroundColor: "#f1effb" }} />
                        </View>
                      </View>
                    ))}
                    {Array.from({ length: Math.max(0, metrics().columns - row.length) }).map(() => (
                      <View style={{ flex: 1, minWidth: 0 }} />
                    ))}
                  </View>
                ))}
              </View>
            </If>

            {/* 错误 / 空态：原版 el-empty 文案；不伪造专辑 */}
            <If when={catalog() === null && !loading() && error() !== ""}>
              <View testID="album-page-error" class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 10 }}>
                <View class="items-center justify-center rounded-full" style={{ width: 120, height: 120, backgroundColor: "#f1effb" }}>
                  <Image src={UI_ICONS.dockAlbums} style={{ width: 48, height: 48, tintColor: "#c7c0d9" }} />
                </View>
                <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>真实曲库读取失败</Text>
                <Text style={{ fontSize: 12, color: "#8e87a3", textAlign: "center", numberOfLines: 2 }}>{error()}</Text>
              </View>
            </If>

            <If when={catalog() !== null}>
              <View
                testID={filtered().length > 0 ? "albums-list" : undefined}
                style={{
                  flexDirection: "column",
                  gap: metrics().gap,
                  opacity: loading() ? 0.58 : 1,
                  filter: loading() ? "saturate(0.75)" : undefined,
                  pointerEvents: loading() ? "none" : "auto",
                }}
              >
                {rows().map((row) => (
                  <View style={{ flexDirection: "row", gap: metrics().gap }}>
                    {row.map((album) => {
                      const hovered = hoveredSid() === album.sid;
                      const { cover, vinyl, inset, innerGap, radiusLg } = metrics();
                      const cardHeight = cover + inset * 2;
                      const quickDisabled = playableSongCount(album) === 0;
                      return (
                        <View
                          class={MOTION_TRANSFORM}
                          style={{ flex: 1, minWidth: 0, height: cardHeight, position: "relative", transform: hovered ? "translateY(-2px)" : undefined }}
                          onMouseEnter={() => hoverAlbum(album.sid)}
                          onMouseLeave={() => hoverAlbum(null)}
                        >
                          <Button
                            accessibilityLabel={`album-card-${album.sid}`}
                            onPress={() => openAlbum(album)}
                            class={`flex-row items-center ${MOTION_SURFACE}`}
                            style={{
                              width: "100%",
                              height: "100%",
                              padding: inset,
                              gap: innerGap,
                              borderRadius: radiusLg,
                              backgroundColor: "rgba(255,255,255,0.88)",
                              borderWidth: 1,
                              borderColor: "rgba(255,255,255,0.85)",
                              backdropFilter: "blur(18px) saturate(165%)",
                              boxShadow: [
                                { x: 0, y: 1, blur: 0, spread: 0, color: "rgba(255,255,255,0.90)" },
                                { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
                              ],
                            }}
                          >
                            {/* 唱片套 + 探出的黑胶：hover 滑出并让盘标转动 */}
                            <View style={{ width: cover, height: cover, position: "relative", flexShrink: 0 }}>
                              <View
                                class={MOTION_TRANSFORM}
                                style={{
                                  position: "absolute",
                                  left: cover * 0.375,
                                  top: 7,
                                  width: vinyl,
                                  height: vinyl,
                                  borderRadius: vinyl / 2,
                                  backgroundColor: "#1c1a24",
                                  borderWidth: 1,
                                  borderColor: "#3b3157",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  transform: hovered ? "translateX(10px)" : undefined,
                                  boxShadow: [{ x: 0, y: 4, blur: 12, spread: 0, color: "rgba(25,18,52,0.24)" }],
                                }}
                              >
                                <View style={{ position: "absolute", left: "8%", top: "8%", right: "8%", bottom: "8%", borderRadius: vinyl / 2, borderWidth: 1, borderColor: "rgba(255,255,255,0.10)" }} />
                                <View style={{ position: "absolute", left: "20%", top: "20%", right: "20%", bottom: "20%", borderRadius: vinyl / 2, borderWidth: 1, borderColor: "rgba(255,255,255,0.08)" }} />
                                <VinylLabel coverUrl={album.coverUrl} diameter={vinyl * 0.38} spinning={() => hovered} />
                              </View>
                              <Image
                                src={album.coverUrl}
                                style={{
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: cover,
                                  height: cover,
                                  borderRadius: fluidByHeight(metrics().height, 16, 18),
                                  objectFit: "cover",
                                  backgroundColor: "#ece9f6",
                                  boxShadow: [
                                    { x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" },
                                    { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.09)" },
                                  ],
                                }}
                              />
                            </View>

                            <View class="flex-1 min-w-0" style={{ paddingRight: 28 }}>
                              <View class="flex-row items-center" style={{ overflow: "hidden" }}>
                                <Text style={{ flex: 1, fontSize: 15, fontWeight: 600, lineHeight: 22, color: hovered ? "#7467c7" : "#1f1b2e", numberOfLines: 1 }}>{album.title}</Text>
                              </View>
                              <View class="flex-row items-center" style={{ gap: 8, marginTop: 7 }}>
                                <View
                                  style={{
                                    paddingLeft: 7,
                                    paddingRight: 7,
                                    paddingTop: 1.5,
                                    paddingBottom: 1.5,
                                    borderRadius: 999,
                                    backgroundImage: albumTagGradient(album.tag),
                                  }}
                                >
                                  <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 15, color: "#ffffff" }}>{albumTagLabel(album.tag)}</Text>
                                </View>
                                <Text style={{ flex: 1, fontSize: 12, lineHeight: 18, color: "#68617c", numberOfLines: 1 }}>{`${album.singer} · ${album.year}`}</Text>
                              </View>
                              <Text style={{ marginTop: 8, fontSize: 12, lineHeight: 18, color: "#8e87a3", numberOfLines: 1 }}>
                                {`${album.songs.length} 首${albumTotalDurationLabel(album) ? ` · ${albumTotalDurationLabel(album)}` : ""}`}
                              </Text>
                            </View>
                          </Button>

                          {/* 悬浮快捷操作列：始终渲染，hover 才滑入；无链接时弱化不动作 */}
                          <View
                            class={MOTION_SURFACE}
                            style={{
                              position: "absolute",
                              left: metrics().cardWidth - inset - 2 - 28,
                              top: 0,
                              height: cardHeight,
                              width: 28,
                              zIndex: 3,
                              flexDirection: "column",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: 6,
                              opacity: hovered ? 1 : 0,
                              transform: hovered ? "translateX(0px)" : "translateX(6px)",
                              pointerEvents: "box-none",
                            }}
                          >
                            <Button
                              accessibilityLabel={`album-quick-play-${album.sid}`}
                              onPress={() => props.player.playWholeAlbum(album, "grid")}
                              disabled={quickDisabled}
                              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                              style={{
                                width: 28,
                                height: 28,
                                backgroundColor: "#7467c7",
                                backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)",
                                boxShadow: [{ x: 0, y: 3, blur: 10, spread: -4, color: "rgba(116,103,199,0.55)" }],
                                opacity: quickDisabled ? 0.4 : 1,
                              }}
                            >
                              <Image src={UI_ICONS.play} style={{ width: 13, height: 13, tintColor: "#ffffff" }} />
                            </Button>
                            <Button
                              accessibilityLabel={`album-quick-concept-${album.sid}`}
                              onPress={() => { void openExternal(album.conceptUrl, "专辑概念"); }}
                              disabled={!album.conceptUrl}
                              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                              style={{
                                width: 28,
                                height: 28,
                                backgroundColor: "rgba(255,255,255,0.88)",
                                borderWidth: 1,
                                borderColor: "rgba(255,255,255,0.85)",
                                backdropFilter: "blur(8px)",
                                boxShadow: [{ x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.10)" }],
                                opacity: album.conceptUrl ? 1 : 0.4,
                              }}
                              hoverStyle={{ backgroundColor: "#ffffff", borderColor: "rgba(116,103,199,0.42)" }}
                            >
                              <Image src={UI_ICONS.link} style={{ width: 13, height: 13, tintColor: "#564aa6" }} />
                            </Button>
                            <Button
                              accessibilityLabel={`album-quick-shop-${album.sid}`}
                              onPress={() => { if (album.shopUrl) trackEvent("album:shop_open", { from: "grid" }); void openExternal(album.shopUrl, "购买专辑"); }}
                              disabled={!album.shopUrl}
                              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                              style={{
                                width: 28,
                                height: 28,
                                backgroundColor: "rgba(255,255,255,0.88)",
                                borderWidth: 1,
                                borderColor: "rgba(255,255,255,0.85)",
                                backdropFilter: "blur(8px)",
                                boxShadow: [{ x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.10)" }],
                                opacity: album.shopUrl ? 1 : 0.4,
                              }}
                              hoverStyle={{ backgroundColor: "#ffffff", borderColor: "rgba(116,103,199,0.42)" }}
                            >
                              <Image src={UI_ICONS.cart} style={{ width: 13, height: 13, tintColor: "#564aa6" }} />
                            </Button>
                          </View>
                        </View>
                      );
                    })}
                    {Array.from({ length: Math.max(0, metrics().columns - row.length) }).map(() => (
                      <View style={{ flex: 1, minWidth: 0 }} />
                    ))}
                  </View>
                ))}
              </View>

              <If when={filtered().length === 0 && !loading()}>
                <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 10 }}>
                  <View class="items-center justify-center rounded-full" style={{ width: 120, height: 120, backgroundColor: "#f1effb" }}>
                    <Image src={UI_ICONS.dockAlbums} style={{ width: 48, height: 48, tintColor: "#c7c0d9" }} />
                  </View>
                  <Text style={{ fontSize: 14, fontWeight: 500, color: "#68617c" }}>暂无专辑数据，点击右上角刷新试试</Text>
                </View>
              </If>

              <If when={!loading() && filtered().length > 0}>
                <View class="items-center justify-center" style={{ paddingTop: 16, paddingBottom: 24 }}>
                  <Text testID="albums-list-end" style={{ fontSize: 12, color: "#a8a1bc", fontVariant: ["tabular-nums"] }}>
                    {`共 ${filtered().length} 张${year() === "all" ? "" : `（${year()} 年）`}`}
                  </Text>
                </View>
              </If>
            </If>

            <If when={error() !== "" && catalog() !== null}>
              <View testID="album-page-error" class="items-center" style={{ paddingTop: 12 }}>
                <Text style={{ fontSize: 11.5, color: "#be536d", numberOfLines: 2 }}>{`刷新曲库失败，保留上次结果：${error()}`}</Text>
              </View>
            </If>
          </View>
        </If>
      </Scroll>
      </View>

      <If when={videosMounted() && mediaConfig().tabs.videos}>
        <View style={{ flex: 1, minHeight: 0, display: activeTab() === "videos" ? "flex" : "none", flexDirection: "column" }}>
          <OfficialVideosPanel store={props.store} registerRefresh={(fn) => { refreshVideosFn = fn; }} />
        </View>
      </If>

      <If when={siteMounted() && mediaConfig().tabs.site}>
        <View style={{ flex: 1, minHeight: 0, display: activeTab() === "site" ? "flex" : "none", flexDirection: "column" }}>
          <OfficialSiteVideosPanel store={props.store} registerRefresh={(fn) => { refreshSiteFn = fn; }} />
        </View>
      </If>

      <If when={selectedAlbum() !== null}>
        <AlbumDetailModal
          album={() => selectedAlbum() as AlbumRecord}
          player={props.player}
          hasPrev={() => selectedIndex() > 0}
          hasNext={() => {
            const index = selectedIndex();
            return index >= 0 && index < filtered().length - 1;
          }}
          onPrev={() => stepAlbum(-1)}
          onNext={() => stepAlbum(1)}
          onClose={closeAlbum}
        />
      </If>
      </If>
    </View>
  );
}
