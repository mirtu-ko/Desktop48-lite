import { Image, Scroll, Text, View, openUrl, signal, windowSize, type KeyEvent, type PressEvent } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../../shared/ui/button";
import {
  albumTagGradient,
  albumTagLabel,
  albumTotalDurationLabel,
  albumTrackKey,
  formatReleaseDate,
  playableSongCount,
  type AlbumRecord,
} from "./album-view";
import type { AlbumPlayerController } from "./album-player";
import { UI_ICONS } from "../../shared/ui/icons";
import { MODAL_BACKDROP, MOTION_OPACITY, MOTION_SURFACE } from "../../shared/ui/chrome";
import { EqualizerBars, VinylLabel } from "../../shared/ui/motion-widgets";
import { showToast } from "../../shared/ui/toast";
import { trackEvent } from "../../shared/lib/umami";

interface LinkError {
  code?: string;
  message?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Centered v0.2.7 AlbumDetailCard: two independently scrolling columns inside one fixed-size modal. */
export function AlbumDetailModal(props: {
  album: () => AlbumRecord;
  player: AlbumPlayerController;
  hasPrev: () => boolean;
  hasNext: () => boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const hoveredTrack = signal("");

  const cardWidth = () => Math.min(windowSize().width * 0.92, 980);
  const cardHeight = () => Math.min(windowSize().height * 0.86, 660);
  const leftWidth = () => {
    const width = cardWidth();
    if (width <= 740) return Math.min(220, width);
    return clamp(width * 0.4, 300, 420);
  };
  const coverSize = () => {
    const preferred = Math.min(windowSize().height * 0.86, 660) - 250;
    return clamp(preferred, 160, leftWidth() - 60);
  };
  const panelHeight = () => cardHeight();

  const openedAt = Date.now();

  const handleOverlayPress = (event: PressEvent) => {
    // Ignore the press that opened the dialog while it is still mounting.
    if (Date.now() - openedAt < 260) return;
    const screen = windowSize();
    const width = cardWidth();
    const height = cardHeight();
    const left = (screen.width - width) / 2;
    const top = (screen.height - height) / 2;
    const x = event.pagePosition.x;
    const y = event.pagePosition.y;
    if (x < left || x > left + width || y < top || y > top + height) props.onClose();
  };

  function handleKeyDown(event: KeyEvent) {
    if (event.isComposing) return;
    const key = (event.key || "").toLowerCase();
    if (key === "arrowup") {
      if (props.hasPrev()) props.onPrev();
    } else if (key === "arrowdown") {
      if (props.hasNext()) props.onNext();
    }
  }

  async function openExternal(url: string, label: string) {
    if (!url) return;
    try {
      const result = await openUrl(url);
      if (!result.opened) showToast(`没有应用可以打开${label}`, "warning");
    } catch (error) {
      const failure = error as LinkError | null;
      showToast(`无法打开${label}：${failure?.message || failure?.code || String(error)}`, "error");
    }
  }

  const album = (): AlbumRecord => props.album();
  const playable = () => playableSongCount(album());
  const total = () => album().songs.length;
  const duration = () => albumTotalDurationLabel(album());
  const activeKey = (): string => {
    const current = props.player.current();
    return current ? current.key : "";
  };
  const isPlaying = () => props.player.status() === "playing";
  const brokenKeySet = () => props.player.brokenKeys();
  const hasLinks = () => Boolean(album().conceptUrl || album().shopUrl);

  return (
    <Dialog
      open
      animation="fade"
      testID="album-detail-dialog"
      accessibilityLabel="专辑详情"
      closeOnEscape
      onCancel={props.onClose}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", padding: 0, backgroundColor: "transparent" }}
      backdropStyle={MODAL_BACKDROP}
    >
      <View
        testID="album-detail-overlay"
        onPress={handleOverlayPress}
        style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
      >
        <View
          testID="album-detail-panel"
          class="flex-row overflow-hidden"
          onKeyDown={handleKeyDown}
          style={{
            width: cardWidth(),
            height: panelHeight(),
            position: "relative",
            borderRadius: 18,
            backgroundColor: "#fffdfd",
            borderWidth: 1,
            borderColor: "#e3dff0",
            boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.14)" }],
          }}
        >
          {/* 左栏：模糊封面氛围底 + 封面/黑胶/专辑元信息/外链/播放操作 */}
          <View style={{ width: leftWidth(), height: "100%", flexShrink: 0, position: "relative", overflow: "hidden" }}>
            <Image
              src={album().coverUrl}
              style={{
                position: "absolute",
                left: -40,
                right: -40,
                top: -40,
                bottom: -40,
                width: leftWidth() + 80,
                height: panelHeight() + 80,
                objectFit: "cover",
                opacity: 0.48,
                filter: "blur(46px) saturate(160%)",
              }}
            />
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: 0,
                bottom: 0,
                backgroundImage: "linear-gradient(180deg, rgba(255,255,255,0.12), rgba(253,252,255,0.76))",
              }}
            />

            <Scroll class="flex-1 min-h-0" contentStyle={{ width: "100%", minHeight: panelHeight() }}>
              <View
                style={{
                  width: "100%",
                  height: panelHeight(),
                  paddingLeft: 22,
                  paddingRight: 22,
                  paddingTop: 26,
                  paddingBottom: 22,
                  alignItems: "center",
                  justifyContent: "space-evenly",
                  gap: 10,
                }}
              >
                <View style={{ width: coverSize(), height: coverSize(), position: "relative", flexShrink: 0 }}>
                  {/* 黑胶：右侧探出 20px，盘标用专辑封面图 */}
                  <View
                    style={{
                      position: "absolute",
                      top: "6.5%",
                      right: -20,
                      width: "86%",
                      height: "86%",
                      borderRadius: 999,
                      backgroundColor: "#1c1a24",
                      borderWidth: 1,
                      borderColor: "#3b3157",
                      alignItems: "center",
                      justifyContent: "center",
                      boxShadow: [{ x: 0, y: 8, blur: 20, spread: 0, color: "rgba(25,18,52,0.24)" }],
                    }}
                  >
                    <View style={{ position: "absolute", left: "8%", top: "8%", right: "8%", bottom: "8%", borderRadius: 999, borderWidth: 1, borderColor: "rgba(255,255,255,0.10)" }} />
                    <View style={{ position: "absolute", left: "20%", top: "20%", right: "20%", bottom: "20%", borderRadius: 999, borderWidth: 1, borderColor: "rgba(255,255,255,0.08)" }} />
                    <VinylLabel coverUrl={album().coverUrl} diameter={coverSize() * 0.86 * 0.4} spinning={() => true} borderWidth={2} borderColor="#eee9fb" />
                  </View>
                  <View
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: "100%",
                      height: "100%",
                      zIndex: 1,
                      borderRadius: 18,
                      overflow: "hidden",
                      backgroundColor: "#efeaf9",
                      boxShadow: [
                        { x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.05)" },
                        { x: 0, y: 6, blur: 20, spread: -4, color: "rgba(55,42,108,0.09)" },
                      ],
                    }}
                  >
                    <Image src={album().coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                  </View>
                </View>

                <Text style={{ maxWidth: "100%", marginTop: 2, fontSize: 18, fontWeight: 600, lineHeight: 23.8, color: "#1f1b2e", textAlign: "center", numberOfLines: 2 }}>
                  {album().title}
                </Text>

                <View class="flex-row items-center justify-center" style={{ gap: 7, maxWidth: "100%" }}>
                  <View style={{ paddingLeft: 7, paddingRight: 7, paddingTop: 1.5, paddingBottom: 1.5, borderRadius: 999, backgroundImage: albumTagGradient(album().tag) }}>
                    <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 15, color: "#ffffff" }}>{albumTagLabel(album().tag)}</Text>
                  </View>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: "#68617c", flexShrink: 1, numberOfLines: 1 }}>{album().singer}</Text>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: "#a8a1bc" }}>·</Text>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: "#68617c", flexShrink: 0 }}>{formatReleaseDate(album().releaseMs, album().year)}</Text>
                </View>

                <Text style={{ fontSize: 12, lineHeight: 18, color: "#8e87a3", textAlign: "center", fontVariant: ["tabular-nums"], numberOfLines: 2 }}>
                  {`${playable()} 首可播放${playable() !== total() ? `（共 ${total()} 首）` : ""}${duration() ? ` · ${duration()}` : ""}`}
                </Text>

                <If when={hasLinks()}>
                  <View class="flex-row items-center justify-center" style={{ gap: 20, width: "100%" }}>
                    <If when={album().conceptUrl !== ""}>
                      <Button
                        accessibilityLabel="album-concept-link"
                        onPress={() => { void openExternal(album().conceptUrl, "专辑概念"); }}
                        class={`flex-row items-center justify-center ${MOTION_SURFACE}`}
                        style={{ paddingTop: 2, paddingBottom: 2, paddingLeft: 0, paddingRight: 0, backgroundColor: "transparent", gap: 4 }}
                      >
                        <Image src={UI_ICONS.link} style={{ width: 12, height: 12, tintColor: "#68617c" }} />
                        <Text style={{ fontSize: 12, fontWeight: 500, color: "#433d57" }}>专辑概念</Text>
                      </Button>
                    </If>
                    <If when={album().shopUrl !== ""}>
                      <Button
                        accessibilityLabel="album-shop-link"
                        onPress={() => { if (album().shopUrl) trackEvent("album:shop_open", { from: "detail" }); void openExternal(album().shopUrl, "购买专辑"); }}
                        class={`flex-row items-center justify-center ${MOTION_SURFACE}`}
                        style={{ paddingTop: 2, paddingBottom: 2, paddingLeft: 0, paddingRight: 0, backgroundColor: "transparent", gap: 4 }}
                      >
                        <Image src={UI_ICONS.cart} style={{ width: 12, height: 12, tintColor: "#68617c" }} />
                        <Text style={{ fontSize: 12, fontWeight: 500, color: "#433d57" }}>购买专辑</Text>
                      </Button>
                    </If>
                  </View>
                </If>

                <View class="flex-row items-center" style={{ gap: 10, width: "100%" }}>
                  <Button
                    accessibilityLabel="album-play-all"
                    onPress={() => props.player.playWholeAlbum(album(), "detail")}
                    class={`flex-1 flex-row items-center justify-center ${MOTION_SURFACE}`}
                    style={{
                      height: 32,
                      gap: 6,
                      borderRadius: 10,
                      backgroundColor: "#7467c7",
                      backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)",
                      boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(116,103,199,0.34)" }],
                    }}
                    hoverStyle={{ backgroundImage: "linear-gradient(135deg, #9a8fe0, #7d70d0)" }}
                  >
                    <Image src={UI_ICONS.play} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#ffffff" }}>播放全部</Text>
                  </Button>
                  <Button
                    accessibilityLabel="album-queue-all"
                    onPress={() => props.player.queueWholeAlbum(album())}
                    class={`flex-1 flex-row items-center justify-center ${MOTION_SURFACE}`}
                    style={{
                      height: 32,
                      gap: 6,
                      borderRadius: 10,
                      backgroundColor: "#ffffff",
                      borderWidth: 1,
                      borderColor: "#dcd7ec",
                    }}
                    hoverStyle={{ backgroundColor: "#f6f3fd", borderColor: "rgba(116,103,199,0.42)" }}
                  >
                    <Image src={UI_ICONS.plus} style={{ width: 12, height: 12, tintColor: "#564aa6" }} />
                    <Text style={{ fontSize: 12, fontWeight: 500, color: "#564aa6" }}>加入队列</Text>
                  </Button>
                </View>
              </View>
            </Scroll>

          </View>

          {/* 右栏：曲目列表，独立滚动；+ 仅在 hover 行出现、仅真实存在音源时渲染 */}
          <View style={{ flex: 1, minWidth: 0, height: "100%", backgroundColor: "#fdfcff", position: "relative" }}>
            <View
              class="flex-row items-center"
              style={{
                gap: 8,
                paddingLeft: 22,
                paddingRight: 46,
                paddingTop: 15,
                paddingBottom: 11,
                borderBottomWidth: 1,
                borderBottomColor: "#ece9f5",
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>曲目</Text>
              <Text style={{ fontSize: 12, color: "#8e87a3", fontVariant: ["tabular-nums"] }}>{`${total()} 首`}</Text>
              <If when={props.hasPrev() || props.hasNext()}>
                <Text style={{ marginLeft: "auto", fontSize: 11, color: "#8e87a3" }}>↑ ↓ 切换专辑</Text>
              </If>
            </View>

            <Scroll class="flex-1 min-h-0" contentStyle={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 16, gap: 0 }}>
              {album().songs.map((song, index) => {
                const key = albumTrackKey(album(), song);
                const broken = !song.audioUrl || brokenKeySet().has(key);
                const active = activeKey() === key;
                const hovered = hoveredTrack() === key;
                return (
                  <View
                    class={`flex-row items-center ${MOTION_SURFACE}`}
                    style={{
                      position: "relative",
                      gap: 12,
                      borderRadius: 10,
                      backgroundColor: active ? "rgba(116,103,199,0.09)" : hovered && !broken ? "rgba(116,103,199,0.06)" : "transparent",
                      borderTopWidth: index === 0 ? 0 : 1,
                      borderTopColor: "rgba(236,233,245,0.85)",
                      opacity: broken ? 0.45 : 1,
                    }}
                    onMouseEnter={() => hoveredTrack.set(key)}
                    onMouseLeave={() => hoveredTrack.set("")}
                  >
                    <Button
                      accessibilityLabel={`album-track-${album().sid}-${song.songId}`}
                      onPress={() => props.player.playFromAlbum(album(), song)}
                      disabled={broken}
                      class="flex-1 min-w-0 flex-row items-center"
                      style={{
                        gap: 12,
                        paddingLeft: 10,
                        paddingRight: 56,
                        paddingTop: 11,
                        paddingBottom: 11,
                        backgroundColor: "transparent",
                        borderRadius: 10,
                      }}
                    >
                      <View class="items-center justify-center" style={{ width: 24, flexShrink: 0 }}>
                        <If when={active}>
                          <EqualizerBars playing={() => isPlaying()} width={2} height={13} gap={2} />
                        </If>
                        <If when={!active}>
                          <Text style={{ fontSize: 12, fontWeight: 500, color: "#8e87a3", fontVariant: ["tabular-nums"] }}>{String(index + 1).padStart(2, "0")}</Text>
                        </If>
                      </View>
                      <Text style={{ flex: 1, fontSize: 14, lineHeight: 20, fontWeight: active ? 600 : 400, color: active ? "#564aa6" : "#1f1b2e", numberOfLines: 1 }}>
                        {song.name}
                      </Text>
                    </Button>

                    <If when={song.audioUrl !== ""}>
                      <Button
                        accessibilityLabel={`album-track-add-${album().sid}-${song.songId}`}
                        onPress={() => props.player.addSingle(album(), song)}
                        class={`items-center justify-center ${MOTION_OPACITY} ${MOTION_SURFACE}`}
                        style={{
                          position: "absolute",
                          right: 56,
                          top: (44 - 24) / 2,
                          width: 24,
                          height: 24,
                          borderRadius: 6,
                          backgroundColor: hovered ? "rgba(116,103,199,0.11)" : "transparent",
                          opacity: hovered ? 1 : 0,
                        }}
                        hoverStyle={{ backgroundColor: "rgba(116,103,199,0.16)" }}
                      >
                        <Image src={UI_ICONS.plus} style={{ width: 14, height: 14, tintColor: "#564aa6" }} />
                      </Button>
                    </If>

                    <Text
                      style={{
                        position: "absolute",
                        right: 10,
                        fontSize: 12,
                        color: "#8e87a3",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {song.duration || "--:--"}
                    </Text>
                  </View>
                );
              })}
            </Scroll>
          </View>

          <Button
            accessibilityLabel="album-detail-close"
            onPress={props.onClose}
            class={`items-center justify-center ${MOTION_SURFACE}`}
            style={{
              position: "absolute",
              right: 10,
              top: 10,
              zIndex: 5,
              width: 28,
              height: 28,
              borderRadius: 10,
              backgroundColor: "rgba(116,103,199,0.08)",
              borderWidth: 0,
            }}
            hoverStyle={{ backgroundColor: "#ef4444" }}
          >
            <Image src={UI_ICONS.close} style={{ width: 15, height: 15, tintColor: "#68617c" }} />
          </Button>
        </View>
      </View>
    </Dialog>
  );
}
