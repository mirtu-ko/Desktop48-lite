/**
 * 官方视频面板（对照主仓库 `components/media/OfficialVideos.vue` + `OfficialVideoCard.vue`）。
 * 公共接口免登录只读，按 ctime 游标分页；点击卡片拉详情取 MP4 地址并打开 video 独立播放窗。
 */

import { Image, Scroll, Text, View, signal, windowSize } from "nsh";
import { Button } from "../../shared/ui/button";
import type { AppStore } from "../../app/store";
import { dockReserve } from "../../shared/lib/layout-view";
import { UI_ICONS } from "../../shared/ui/icons";
import { showToast } from "../../shared/ui/toast";
import { openOfficialVideoFloat } from "../live/LivePage";
import { MediaFilterBar } from "./MediaFilterBar";
import {
  readCachedOfficialVideos,
  readCachedOfficialVideoTypes,
  writeCachedOfficialVideos,
  writeCachedOfficialVideoTypes,
} from "./media-cache";
import {
  OFFICIAL_VIDEO_GROUP_FILTERS,
  OFFICIAL_VIDEO_PAGE_LIMIT,
  formatPlayCount,
  formatVideoDate,
  mergeOfficialVideoTypes,
  officialVideoGroupColor,
  officialVideoGroupLabel,
  officialVideoPage,
  officialVideoSubtitle,
  officialVideoTypeLabel,
  type OfficialVideoLike,
  type OfficialVideoTypeLike,
} from "./official-video";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function chunkItems<T>(items: readonly T[], columns: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += columns) out.push(items.slice(i, i + columns));
  return out;
}

export function OfficialVideosPanel(props: {
  store: AppStore;
  registerRefresh?: (fn: () => void) => void;
}) {
  const items = signal<OfficialVideoLike[]>([]);
  const nextCtime = signal<string>("0");
  const noMore = signal<boolean>(false);
  const loading = signal(false);
  const loadFailed = signal(false);
  const refreshFailed = signal(false);
  const firstLoadPending = signal(true);
  const openingId = signal<number | null>(null);
  const groupFilter = signal("0");
  const typeFilter = signal("0");
  const videoTypes = signal<OfficialVideoTypeLike[]>([]);
  let scrollRef: { scrollTo(options: { x?: number; y?: number; animated?: boolean }): void } | null = null;
  let requestSeq = 0;
  let hasFreshNetworkData = false;

  void readCachedOfficialVideos().then((cached) => {
    if (cached && !hasFreshNetworkData && items().length === 0 && groupFilter() === "0" && typeFilter() === "0") {
      items.set(cached.data.items);
      nextCtime.set(cached.data.next);
      noMore.set(cached.data.next === "0");
      if (loadFailed()) {
        loadFailed.set(false);
        refreshFailed.set(true);
      }
    }
  });
  void readCachedOfficialVideoTypes().then((types) => {
    if (types.length > 0 && videoTypes().length === 0) videoTypes.set(types);
  });

  const metrics = () => {
    const size = windowSize();
    const width = Math.max(0, size.width);
    const height = Math.max(0, size.height);
    const paddingX = clamp(width * 0.01, 12, 32);
    const gap = clamp(width * 0.0115, 12, 16);
    const contentWidth = Math.max(0, width - paddingX * 2);
    const minWidth = Math.max(220, Math.min(280, (contentWidth - gap * 3) / 4));
    const columns = Math.max(1, Math.floor((contentWidth + gap) / (minWidth + gap)));
    return { width, height, paddingX, gap, columns };
  };

  function absorbTypes(incoming: readonly OfficialVideoTypeLike[]) {
    if (incoming.length === 0) return;
    const merged = mergeOfficialVideoTypes(videoTypes(), incoming);
    if (JSON.stringify(merged) === JSON.stringify(videoTypes())) return;
    videoTypes.set(merged);
    writeCachedOfficialVideoTypes(merged);
  }

  async function loadPage(reset: boolean, keepList: boolean) {
    if (loading() && !reset) return;
    const seq = ++requestSeq;
    const groupId = Number(groupFilter()) || 0;
    const typeId = Number(typeFilter()) || 0;
    const ctime = reset ? 0 : (Number(nextCtime()) || 0);
    if (!reset && (noMore() || ctime <= 0)) return;
    loading.set(true);
    loadFailed.set(false);
    if (reset) refreshFailed.set(false);
    try {
      const res = await props.store.albums.fetchOfficialVideos(
        ctime,
        typeId,
        groupId,
        OFFICIAL_VIDEO_PAGE_LIMIT,
      );
      if (seq !== requestSeq) return;
      absorbTypes(res.types);
      const page = officialVideoPage(res.items, OFFICIAL_VIDEO_PAGE_LIMIT);
      const resolvedNext = res.nextCtime && res.nextCtime !== "0" ? res.nextCtime : page.next;
      if (reset) {
        if (groupId === 0 && typeId === 0) hasFreshNetworkData = true;
        items.set(page.items);
        if (groupId === 0 && typeId === 0 && page.items.length > 0) {
          writeCachedOfficialVideos({ next: resolvedNext, items: page.items });
        }
      } else {
        const seen = new Set(items().map((v) => v.videoId));
        const merged = [...items(), ...page.items.filter((v) => !seen.has(v.videoId))];
        items.set(merged);
      }
      nextCtime.set(resolvedNext);
      noMore.set(resolvedNext === "0" || page.items.length === 0);
    } catch {
      if (seq !== requestSeq) return;
      loadFailed.set(true);
      if (reset && keepList && items().length > 0) {
        refreshFailed.set(true);
      } else if (reset && !keepList) {
        items.set([]);
      }
    } finally {
      if (seq === requestSeq) {
        loading.set(false);
        firstLoadPending.set(false);
      }
    }
  }

  function refresh() {
    void loadPage(true, true);
  }

  function pickGroup(key: string) {
    if (groupFilter() === key) return;
    groupFilter.set(key);
    scrollRef?.scrollTo({ y: 0, animated: false });
    void loadPage(true, false);
  }

  function pickType(key: string) {
    if (typeFilter() === key) return;
    typeFilter.set(key);
    scrollRef?.scrollTo({ y: 0, animated: false });
    void loadPage(true, false);
  }

  function resetFilters() {
    if (groupFilter() === "0" && typeFilter() === "0") return;
    groupFilter.set("0");
    typeFilter.set("0");
    scrollRef?.scrollTo({ y: 0, animated: false });
    void loadPage(true, false);
  }

  async function openVideo(video: OfficialVideoLike) {
    if (openingId() !== null) return;
    openingId.set(video.videoId);
    try {
      const detail = await props.store.albums.fetchOfficialVideoDetail(video.videoId);
      if (!detail.videoUrl) {
        showToast("未获取到该视频的播放地址", "warning");
        return;
      }
      const opened = openOfficialVideoFloat(props.store, {
        videoId: String(detail.videoId || video.videoId),
        title: detail.title || video.title,
        videoUrl: detail.videoUrl,
        cover: detail.thumbUrl || video.thumbUrl || "",
        startTimeMs: detail.ctime || video.ctime,
      });
      if (!opened.ok && opened.error) showToast(opened.error, "warning");
    } catch (caught) {
      showToast(`获取视频播放地址失败：${String(caught)}`, "error");
    } finally {
      openingId.set(null);
    }
  }

  props.registerRefresh?.(refresh);
  void loadPage(true, true);

  return (
    <Scroll
      ref={(instance) => { scrollRef = instance; }}
      class="flex-1 min-h-0"
      testID="official-videos-scroll"
      onScroll={(event) => {
        const remaining = event.contentSize.height - (event.offset.y + event.size.height);
        if (remaining < 160 && !loading() && !noMore() && !loadFailed()) {
          void loadPage(false, true);
        }
      }}
    >
      <View
        style={{
          paddingLeft: metrics().paddingX,
          paddingRight: metrics().paddingX,
          paddingTop: 62,
          paddingBottom: 16 + dockReserve(metrics().height),
        }}
      >
        <MediaFilterBar
          testPrefix="official-videos-filter"
          primary={() => ({
            label: "分团",
            allKey: "0",
            value: groupFilter(),
            options: OFFICIAL_VIDEO_GROUP_FILTERS.map((opt) => ({
              key: opt.key,
              label: opt.label,
              color: opt.color || undefined,
            })),
            defaultAccent: "#7467c7",
            maxInline: 7,
          })}
          secondary={() => ({
            label: "类型",
            allKey: "0",
            value: typeFilter(),
            options: videoTypes().map((opt) => ({
              key: String(opt.typeId),
              label: opt.typeName,
            })),
            defaultAccent: "#7467c7",
            maxInline: 6,
          })}
          onSelectPrimary={pickGroup}
          onSelectSecondary={pickType}
          onReset={resetFilters}
        />

        <If when={refreshFailed() && items().length > 0}>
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
            <Button onPress={refresh} style={{ padding: 0, backgroundColor: "transparent" }}>
              <Text style={{ fontSize: 12, fontWeight: 600, color: "#564aa6" }}>重试</Text>
            </Button>
          </View>
        </If>

        <If when={items().length === 0 && (loading() || firstLoadPending())}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80 }}>
            <Text style={{ fontSize: 13, color: "#8e87a3" }}>正在加载官方视频…</Text>
          </View>
        </If>

        <If when={items().length === 0 && !loading() && !firstLoadPending() && loadFailed()}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 10 }}>
            <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>官方视频加载失败</Text>
            <Text style={{ fontSize: 12, color: "#8e87a3" }}>请检查网络连接后重试</Text>
            <Button
              accessibilityLabel="official-videos-retry"
              onPress={refresh}
              class="rounded-full items-center justify-center"
              style={{ height: 34, paddingLeft: 18, paddingRight: 18, backgroundColor: "#7467c7" }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>重新加载</Text>
            </Button>
          </View>
        </If>

        <If when={items().length === 0 && !loading() && !firstLoadPending() && !loadFailed()}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 8 }}>
            <Text style={{ fontSize: 14, color: "#68617c" }}>
              {groupFilter() !== "0" || typeFilter() !== "0"
                ? "当前筛选条件下暂无官方视频，换个分团或类型试试"
                : "暂无官方视频，点击右上角刷新试试"}
            </Text>
          </View>
        </If>

        <If when={items().length > 0}>
          <View testID="official-videos-grid" style={{ flexDirection: "column", gap: metrics().gap }}>
            {chunkItems(items(), metrics().columns).map((row) => (
              <View style={{ flexDirection: "row", gap: metrics().gap }}>
                {row.map((video) => {
                  const typeLabel = officialVideoTypeLabel(video);
                  const groupLabel = officialVideoGroupLabel(video.groupId);
                  const groupColor = officialVideoGroupColor(video.groupId) || "#909399";
                  const date = formatVideoDate(video.ctime);
                  const subtitle = officialVideoSubtitle(video);
                  const busy = openingId() === video.videoId;
                  return (
                    <Button
                      accessibilityLabel={`official-video-${video.videoId}`}
                      onPress={() => { void openVideo(video); }}
                      disabled={busy}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        position: "relative",
                        borderRadius: 14,
                        overflow: "hidden",
                        backgroundColor: "rgba(255,255,255,0.92)",
                        borderWidth: 1,
                        borderColor: "rgba(116,103,199,0.10)",
                        boxShadow: [{ x: 0, y: 4, blur: 14, spread: -4, color: "rgba(55,42,108,0.08)" }],
                        alignItems: "stretch",
                      }}
                    >
                      <View style={{ width: "100%", aspectRatio: 16 / 9, position: "relative", backgroundColor: "#f0edf8", overflow: "hidden" }}>
                        <If when={Boolean(video.thumbUrl)}>
                          <Image src={video.thumbUrl || ""} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        </If>
                        <If when={!video.thumbUrl}>
                          <View class="flex-1 items-center justify-center" style={{ width: "100%", height: "100%" }}>
                            <Image src={UI_ICONS.camera} style={{ width: 26, height: 26, tintColor: "#b4aecb" }} />
                          </View>
                        </If>
                        <If when={typeLabel !== ""}>
                          <View style={{ position: "absolute", left: 8, top: 8, maxWidth: "56%", paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                            <Text style={{ fontSize: 10.5, fontWeight: 600, color: "#ffffff", numberOfLines: 1 }}>{typeLabel}</Text>
                          </View>
                        </If>
                        <If when={groupLabel !== ""}>
                          <View style={{ position: "absolute", right: 8, top: 8, paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: groupColor }}>
                            <Text style={{ fontSize: 10.5, fontWeight: 600, color: "#ffffff", numberOfLines: 1 }}>{groupLabel}</Text>
                          </View>
                        </If>
                        <If when={Number(video.play) > 0}>
                          <View class="flex-row items-center" style={{ position: "absolute", left: 8, bottom: 8, gap: 4, paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                            <Image src={UI_ICONS.play} style={{ width: 10, height: 10, tintColor: "#ffffff" }} />
                            <Text style={{ fontSize: 10.5, color: "#ffffff" }}>{formatPlayCount(video.play)}</Text>
                          </View>
                        </If>
                        <If when={date !== ""}>
                          <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                            <Text style={{ fontSize: 10.5, color: "#ffffff" }}>{date}</Text>
                          </View>
                        </If>
                      </View>
                      <View style={{ padding: 10, gap: 4 }}>
                        <Text style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 19, color: "#1f1b2e", numberOfLines: 1 }}>{video.title}</Text>
                        <If when={subtitle !== ""}>
                          <Text style={{ fontSize: 12, lineHeight: 16, color: "#68617c", numberOfLines: 1 }}>{subtitle}</Text>
                        </If>
                      </View>
                      <If when={busy}>
                        <View class="items-center justify-center" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: "rgba(18,16,28,0.58)" }}>
                          <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>正在打开…</Text>
                        </View>
                      </If>
                    </Button>
                  );
                })}
                {Array.from({ length: Math.max(0, metrics().columns - row.length) }).map(() => (
                  <View style={{ flex: 1, minWidth: 0 }} />
                ))}
              </View>
            ))}
          </View>

          <View class="items-center justify-center" style={{ paddingTop: 16, paddingBottom: 18 }}>
            <If when={loading()}>
              <Text style={{ fontSize: 12, color: "#8e87a3" }}>加载中…</Text>
            </If>
            <If when={!loading() && loadFailed() && !refreshFailed()}>
              <Button onPress={() => { void loadPage(false, true); }} style={{ padding: 0, backgroundColor: "transparent" }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#7467c7" }}>加载更多失败，点击重试</Text>
              </Button>
            </If>
            <If when={!loading() && !loadFailed() && noMore()}>
              <Text style={{ fontSize: 12, color: "#a8a1bc" }}>{`已加载全部 ${items().length} 个视频`}</Text>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
