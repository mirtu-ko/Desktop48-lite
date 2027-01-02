/**
 * 官网精选视频面板（对照主仓库 `components/media/OfficialSiteVideos.vue` + `OfficialSiteVideoCard.vue`）。
 * 并行拉取五个团体 JSONP，点击卡片经 `openUrl` 在系统浏览器打开外部播放页。
 */

import { Image, Scroll, Text, View, openUrl, signal, windowSize } from "nsh";
import { Button } from "../../shared/ui/button";
import type { AppStore } from "../../app/store";
import { dockReserve } from "../../shared/lib/layout-view";
import { UI_ICONS } from "../../shared/ui/icons";
import { showToast } from "../../shared/ui/toast";
import { MediaFilterBar } from "./MediaFilterBar";
import {
  readCachedOfficialSiteVideos,
  writeCachedOfficialSiteVideos,
} from "./media-cache";
import {
  OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS,
  OFFICIAL_SITE_VIDEO_GROUP_FILTERS,
  OFFICIAL_SITE_VIDEO_GROUPS,
  formatOfficialSiteVideoDate,
  officialSiteVideoCategoryLabel,
  officialSiteVideoGroupColor,
  officialSiteVideoGroupLabel,
  officialSiteVideoPlatform,
  sortOfficialSiteVideos,
  type OfficialSiteVideoGroupData,
  type OfficialSiteVideoItem,
} from "./official-site-video";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function chunkItems<T>(items: readonly T[], columns: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += columns) out.push(items.slice(i, i + columns));
  return out;
}

export function OfficialSiteVideosPanel(props: {
  store: AppStore;
  registerRefresh?: (fn: () => void) => void;
}) {
  const groupData = signal<Record<string, OfficialSiteVideoGroupData>>({});
  const loading = signal(false);
  const hasLoaded = signal(false);
  const loadFailed = signal(false);
  const failedGroups = signal<string[]>([]);
  const groupFilter = signal("all");
  const categoryFilter = signal("all");
  let scrollRef: { scrollTo(options: { x?: number; y?: number; animated?: boolean }): void } | null = null;
  let hasFreshNetworkData = false;

  void readCachedOfficialSiteVideos().then((cached) => {
    if (cached && !hasFreshNetworkData && Object.keys(groupData()).length === 0) {
      groupData.set(cached.data);
      if (loadFailed()) loadFailed.set(false);
    }
  });

  const allItems = (): OfficialSiteVideoItem[] =>
    Object.values(groupData()).flatMap((group) => group.items);

  const filteredItems = (): OfficialSiteVideoItem[] =>
    sortOfficialSiteVideos(
      allItems().filter((item) =>
        (groupFilter() === "all" || item.groupKey === groupFilter())
        && (categoryFilter() === "all" || item.categoryKey === categoryFilter()),
      ),
    );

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

  async function loadAll() {
    if (loading()) return;
    loading.set(true);
    loadFailed.set(false);
    failedGroups.set([]);
    try {
      const results = await Promise.allSettled(
        OFFICIAL_SITE_VIDEO_GROUPS.map((group) => props.store.albums.fetchOfficialSiteVideos(group.gid)),
      );
      const previous = groupData();
      const next: Record<string, OfficialSiteVideoGroupData> = {};
      const failed: string[] = [];
      let succeeded = 0;
      results.forEach((result, index) => {
        const group = OFFICIAL_SITE_VIDEO_GROUPS[index];
        if (result.status === "fulfilled") {
          next[group.key] = result.value;
          succeeded += 1;
          return;
        }
        failed.push(group.label);
        if (previous[group.key]) next[group.key] = previous[group.key];
      });
      groupData.set(next);
      failedGroups.set(failed);
      loadFailed.set(Object.keys(next).length === 0);
      if (succeeded > 0) {
        hasFreshNetworkData = true;
        writeCachedOfficialSiteVideos(next);
      }
    } catch {
      if (allItems().length === 0) loadFailed.set(true);
    } finally {
      loading.set(false);
      hasLoaded.set(true);
    }
  }

  async function openExternalVideo(video: OfficialSiteVideoItem) {
    if (!/^https?:\/\//i.test(video.href)) return;
    try {
      const res = await openUrl(video.href);
      if (!res.opened) showToast("没有应用可以打开该外部链接", "warning");
    } catch (caught) {
      showToast(`无法打开外部链接：${String(caught)}`, "error");
    }
  }

  const failureText = () => {
    const failed = failedGroups();
    if (failed.length === OFFICIAL_SITE_VIDEO_GROUPS.length && allItems().length > 0) {
      return "刷新失败，当前显示上次缓存的内容";
    }
    return `${failed.join("、")} 加载失败`;
  };

  props.registerRefresh?.(() => { void loadAll(); });
  void loadAll();

  return (
    <Scroll
      ref={(instance) => { scrollRef = instance; }}
      class="flex-1 min-h-0"
      testID="official-site-videos-scroll"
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
          testPrefix="site-videos-filter"
          primary={() => ({
            label: "分团",
            allKey: "all",
            value: groupFilter(),
            options: OFFICIAL_SITE_VIDEO_GROUP_FILTERS.map((opt) => ({
              key: opt.key,
              label: opt.label,
              color: opt.color || undefined,
            })),
            defaultAccent: "#7467c7",
            maxInline: 6,
          })}
          secondary={() => ({
            label: "栏目",
            allKey: "all",
            value: categoryFilter(),
            options: OFFICIAL_SITE_VIDEO_CATEGORY_FILTERS.map((opt) => ({
              key: opt.key,
              label: opt.label,
            })),
            defaultAccent: "#7467c7",
            maxInline: 4,
          })}
          onSelectPrimary={(key) => {
            if (groupFilter() === key) return;
            groupFilter.set(key);
            scrollRef?.scrollTo({ y: 0, animated: false });
          }}
          onSelectSecondary={(key) => {
            if (categoryFilter() === key) return;
            categoryFilter.set(key);
            scrollRef?.scrollTo({ y: 0, animated: false });
          }}
          onReset={() => {
            groupFilter.set("all");
            categoryFilter.set("all");
            scrollRef?.scrollTo({ y: 0, animated: false });
          }}
        />

        <If when={failedGroups().length > 0 && allItems().length > 0}>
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
              borderColor: "rgba(213,154,54,0.34)",
              backgroundColor: "rgba(213,154,54,0.10)",
            }}
          >
            <Text style={{ fontSize: 12, color: "#8a6208" }}>{failureText()}</Text>
            <Button onPress={() => { void loadAll(); }} style={{ padding: 0, backgroundColor: "transparent" }}>
              <Text style={{ fontSize: 12, fontWeight: 600, color: "#8a6208" }}>重试</Text>
            </Button>
          </View>
        </If>

        <If when={allItems().length === 0 && (loading() || !hasLoaded()) && !loadFailed()}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80 }}>
            <Text style={{ fontSize: 13, color: "#8e87a3" }}>正在加载官网精选…</Text>
          </View>
        </If>

        <If when={loadFailed() && allItems().length === 0}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80, gap: 10 }}>
            <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>官网视频加载失败</Text>
            <Text style={{ fontSize: 12, color: "#8e87a3" }}>请检查网络连接后重试</Text>
            <Button
              accessibilityLabel="site-videos-retry"
              onPress={() => { void loadAll(); }}
              class="rounded-full items-center justify-center"
              style={{ height: 34, paddingLeft: 18, paddingRight: 18, backgroundColor: "#7467c7" }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>重新加载</Text>
            </Button>
          </View>
        </If>

        <If when={hasLoaded() && !loadFailed() && filteredItems().length === 0}>
          <View class="items-center justify-center" style={{ paddingTop: 80, paddingBottom: 80 }}>
            <Text style={{ fontSize: 14, color: "#68617c" }}>
              {groupFilter() !== "all" || categoryFilter() !== "all"
                ? "当前筛选条件下暂无官网视频，换个分团或栏目试试"
                : "暂无官网视频，点击右上角刷新试试"}
            </Text>
          </View>
        </If>

        <If when={filteredItems().length > 0}>
          <View
            testID="official-site-videos-grid"
            style={{
              flexDirection: "column",
              gap: metrics().gap,
              opacity: loading() ? 0.6 : 1,
            }}
          >
            {chunkItems(filteredItems(), metrics().columns).map((row) => (
              <View style={{ flexDirection: "row", gap: metrics().gap }}>
                {row.map((video) => {
                  const groupLabel = officialSiteVideoGroupLabel(video.groupKey);
                  const groupColor = officialSiteVideoGroupColor(video.groupKey) || "#909399";
                  const categoryLabel = officialSiteVideoCategoryLabel(video.categoryKey, video.catname);
                  const platformLabel = officialSiteVideoPlatform(video.href);
                  const date = formatOfficialSiteVideoDate(video.addTime);
                  return (
                    <Button
                      accessibilityLabel={`site-video-${video.gid}-${video.id}`}
                      onPress={() => { void openExternalVideo(video); }}
                      style={{
                        flex: 1,
                        minWidth: 0,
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
                        <If when={Boolean(video.image)}>
                          <Image src={video.image} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        </If>
                        <If when={!video.image}>
                          <View class="flex-1 items-center justify-center" style={{ width: "100%", height: "100%" }}>
                            <Image src={UI_ICONS.camera} style={{ width: 26, height: 26, tintColor: "#b4aecb" }} />
                          </View>
                        </If>
                        <If when={categoryLabel !== ""}>
                          <View style={{ position: "absolute", left: 8, top: 8, paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                            <Text style={{ fontSize: 10.5, fontWeight: 600, color: "#ffffff" }}>{categoryLabel}</Text>
                          </View>
                        </If>
                        <If when={groupLabel !== ""}>
                          <View style={{ position: "absolute", right: 8, top: 8, paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: groupColor }}>
                            <Text style={{ fontSize: 10.5, fontWeight: 600, color: "#ffffff" }}>{groupLabel}</Text>
                          </View>
                        </If>
                        <View class="flex-row items-center" style={{ position: "absolute", left: 8, bottom: 8, gap: 4, paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                          <Image src={UI_ICONS.link} style={{ width: 10, height: 10, tintColor: "#ffffff" }} />
                          <Text style={{ fontSize: 10.5, color: "#ffffff" }}>{platformLabel}</Text>
                        </View>
                        <If when={date !== ""}>
                          <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 6, backgroundColor: "rgba(18,16,28,0.70)" }}>
                            <Text style={{ fontSize: 10.5, color: "#ffffff" }}>{date}</Text>
                          </View>
                        </If>
                      </View>
                      <View style={{ padding: 10 }}>
                        <Text style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 19, color: "#1f1b2e", numberOfLines: 2 }}>{video.title}</Text>
                      </View>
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
            <Text style={{ fontSize: 12, color: "#a8a1bc" }}>{`共 ${filteredItems().length} 个官网视频 · 点击卡片在浏览器播放`}</Text>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
