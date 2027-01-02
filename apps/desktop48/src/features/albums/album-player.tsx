import { AudioPlayer, Image, Scroll, Text, View, createMotion, effect, reduceMotion, signal, windowSize } from "nsh";
import { Slider } from "nsh/base";
import { Button } from "../../shared/ui/button";
import {
  RANDOM_PICK_COUNT,
  albumTrackKey,
  durationSeconds,
  formatPlaybackTime,
  isPlayableSong,
  pickRandomTracks,
  playableAlbumSongs,
  type AlbumRecord,
  type AlbumSongRecord,
  type AlbumTrackRef,
} from "./album-view";
import { UI_ICONS } from "../../shared/ui/icons";
import { MOTION_OPACITY, MOTION_SURFACE } from "../../shared/ui/chrome";
import { EqualizerBars, VinylLabel } from "../../shared/ui/motion-widgets";
import { clearToast, showToast } from "../../shared/ui/toast";
import { trackEvent } from "../../shared/lib/umami";

export type AlbumPlaybackStatus = "idle" | "loading" | "playing" | "paused" | "blocked" | "ended" | "error";
export type AlbumPlaySource = "grid" | "detail" | "random";

export interface AlbumQueueEntry extends AlbumTrackRef {
  id: number;
  url: string;
}

export interface AlbumPlayerController {
  queue: () => AlbumQueueEntry[];
  currentIndex: () => number;
  current: () => AlbumQueueEntry | null;
  status: () => AlbumPlaybackStatus;
  currentTime: () => number;
  duration: () => number;
  volume: () => number;
  muted: () => boolean;
  brokenKeys: () => Set<string>;
  hasPlayableTrack: () => boolean;
  hasPrev: () => boolean;
  hasNext: () => boolean;
  playWholeAlbum: (album: AlbumRecord, from?: AlbumPlaySource) => void;
  queueWholeAlbum: (album: AlbumRecord) => void;
  playFromAlbum: (album: AlbumRecord, song: AlbumSongRecord) => void;
  addSingle: (album: AlbumRecord, song: AlbumSongRecord) => void;
  playRandom: (albums: readonly AlbumRecord[]) => void;
  playIndex: (index: number) => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seekTo: (seconds: number) => void;
  setVolume: (value: number) => void;
  toggleMute: () => void;
  removeAt: (index: number) => void;
  clearAll: () => void;
}

/** The album queue and its one native AudioPlayer. Created once in App so playback survives page switches. */
export function createAlbumPlayer(): AlbumPlayerController {
  const queue = signal<AlbumQueueEntry[]>([]);
  const currentIndex = signal(-1);
  const status = signal<AlbumPlaybackStatus>("idle");
  const currentTime = signal(0);
  const duration = signal(0);
  const volume = signal(0.9);
  const muted = signal(false);
  const brokenKeys = signal<Set<string>>(new Set());

  let audio: AudioPlayer | null = null;
  let stopListeners: (() => void)[] = [];
  let sequence = 0;
  let lastRandomKeys: string[] = [];
  const brokenUrls = new Set<string>();

  function toEntry(track: AlbumTrackRef): AlbumQueueEntry {
    sequence += 1;
    return { ...track, id: sequence, url: track.song.audioUrl };
  }

  function isEntryBroken(entry: AlbumQueueEntry): boolean {
    return !isPlayableSong(entry.song) || brokenKeys().has(entry.key);
  }

  function markBroken(entry: AlbumQueueEntry) {
    const next = new Set(brokenKeys());
    next.add(entry.key);
    brokenKeys.set(next);
    if (entry.url) brokenUrls.add(entry.url);
  }

  function stopAudio() {
    for (const stop of stopListeners) {
      try { stop(); } catch { /* already released */ }
    }
    stopListeners = [];
    if (audio) {
      try { audio.pause(); } catch { /* failed players can still be torn down */ }
      try { audio.dispose(); } catch { /* already released */ }
      audio = null;
    }
  }

  function nextPlayableIndex(from: number, direction: 1 | -1): number {
    const list = queue();
    for (let index = from + direction; index >= 0 && index < list.length; index += direction) {
      if (!isEntryBroken(list[index])) return index;
    }
    return -1;
  }

  function firstPlayableIndex(): number {
    const list = queue();
    for (let index = 0; index < list.length; index += 1) {
      if (!isEntryBroken(list[index])) return index;
    }
    return -1;
  }

  function applyVolume() {
    if (!audio) return;
    try { audio.volume = muted() ? 0 : volume(); } catch { /* native volume is clamped */ }
  }

  function failCurrent(error: unknown, fallback: string) {
    const entry = queue()[currentIndex()];
    const code = (error as { code?: string; message?: string } | null)?.code || "";
    const message = (error as { message?: string } | null)?.message || "";
    if (code === "not-allowed" || code === "NotAllowedError") {
      status.set("blocked");
      showToast("系统阻止了自动播放，请点击播放按钮继续", "warning");
      return;
    }
    if (entry) markBroken(entry);
    const reason = code === "decode"
      ? "音频解码失败"
      : code === "network"
        ? "网络加载失败"
        : code === "not-supported"
          ? "格式不受支持"
          : message || fallback;
    const next = nextPlayableIndex(currentIndex(), 1);
    if (next >= 0) {
      showToast(`${entry ? `「${entry.song.name}」` : "当前曲目"}${reason}，已跳到下一首`, "warning");
      startIndex(next, true);
    } else {
      stopAudio();
      status.set("error");
      showToast(`音频播放失败：${reason}`, "error");
    }
  }

  function startIndex(index: number, quiet = false) {
    const list = queue();
    if (!list.length || index < 0 || index >= list.length) return;
    let target = index;
    if (isEntryBroken(list[target])) {
      const found = nextPlayableIndex(target, 1);
      if (found < 0) {
        stopAudio();
        status.set("error");
        showToast("播放列表中没有可播放的曲目", "error");
        return;
      }
      target = found;
    }
    currentIndex.set(target);
    const entry = list[target];
    stopAudio();
    currentTime.set(0);
    duration.set(durationSeconds(entry.song.duration));
    status.set("loading");
    if (!quiet) clearToast();

    let created: AudioPlayer;
    try {
      created = new AudioPlayer(entry.url, { volume: muted() ? 0 : volume() });
    } catch (error) {
      failCurrent(error, "无法创建音频播放器");
      return;
    }
    audio = created;
    let failed = false;
    const fail = (error: unknown) => {
      if (failed || audio !== created) return;
      failed = true;
      failCurrent(error, "音频播放失败");
    };
    stopListeners.push(
      created.on("load", (event) => {
        if (audio !== created) return;
        if (Number.isFinite(event.duration) && event.duration > 0) duration.set(event.duration);
      }),
      created.on("progress", (progress) => {
        if (audio !== created) return;
        if (Number.isFinite(progress.currentTime)) currentTime.set(Math.max(0, progress.currentTime));
        if (Number.isFinite(progress.duration) && progress.duration > 0) duration.set(progress.duration);
      }),
      created.on("buffer", () => {
        if (audio !== created || status() === "paused") return;
        if (status() !== "blocked") status.set("loading");
      }),
      created.on("end", () => {
        if (audio !== created) return;
        const next = nextPlayableIndex(target, 1);
        if (next >= 0) startIndex(next, true);
        else {
          status.set("ended");
          currentTime.set(duration());
        }
      }),
      created.on("error", (error) => fail(error)),
    );
    try { created.preload(); } catch { /* play() reports the failure */ }
    void created.play().then(() => {
      if (audio !== created || failed) return;
      status.set("playing");
    }).catch((error) => {
      if (audio !== created || failed) return;
      fail(error);
    });
  }

  function playIndex(index: number) {
    const list = queue();
    if (index < 0 || index >= list.length) return;
    if (isEntryBroken(list[index])) {
      showToast("该曲目音源已失效", "error");
      return;
    }
    startIndex(index, false);
  }

  function playWholeAlbum(album: AlbumRecord, from: AlbumPlaySource = "grid") {
    const songs = playableAlbumSongs(album);
    if (songs.length === 0) {
      showToast("这张专辑暂无可播放的音源", "warning");
      return;
    }
    trackEvent("album:play", { from });
    queue.set(songs.map((song) => toEntry({ key: albumTrackKey(album, song), album, song })));
    currentIndex.set(-1);
    clearToast();
    startIndex(0, true);
  }

  function queueWholeAlbum(album: AlbumRecord) {
    const songs = playableAlbumSongs(album);
    const existing = new Set(queue().map((entry) => entry.key));
    const firstAdded = songs.findIndex((song) => !existing.has(albumTrackKey(album, song)));
    if (firstAdded < 0) {
      showToast("这张专辑的曲目已在播放列表中", "info");
      return;
    }
    const added = songs
      .filter((song) => !existing.has(albumTrackKey(album, song)))
      .map((song) => toEntry({ key: albumTrackKey(album, song), album, song }));
    const wasEmpty = queue().length === 0;
    queue.set([...queue(), ...added]);
    if (wasEmpty || currentIndex() < 0) {
      startIndex(firstAdded, true);
    }
    showToast(`已把《${album.title}》加入播放列表`, "success");
  }

  function playFromAlbum(album: AlbumRecord, song: AlbumSongRecord) {
    if (!isPlayableSong(song)) return;
    trackEvent("album:track_play");
    const key = albumTrackKey(album, song);
    const existingIndex = queue().findIndex((entry) => entry.key === key);
    if (existingIndex >= 0) {
      if (brokenKeys().has(key)) return;
      startIndex(existingIndex, false);
      return;
    }
    const entry = toEntry({ key, album, song });
    queue.set([...queue(), entry]);
    startIndex(queue().length - 1, false);
  }

  function addSingle(album: AlbumRecord, song: AlbumSongRecord) {
    if (!isPlayableSong(song)) return;
    const entry = toEntry({ key: albumTrackKey(album, song), album, song });
    const index = queue().length;
    const wasEmpty = index === 0;
    queue.set([...queue(), entry]);
    if (wasEmpty) startIndex(index, true);
    showToast(`已把《${song.name}》加入播放列表`, "success");
  }

  function playRandom(albums: readonly AlbumRecord[]) {
    const tracks = pickRandomTracks(albums, {
      count: RANDOM_PICK_COUNT,
      excludeKeys: lastRandomKeys,
      isBroken: (url) => brokenUrls.has(url),
    });
    if (tracks.length === 0) {
      showToast("曲库暂无可播放的音源", "warning");
      return;
    }
    lastRandomKeys = tracks.map((track) => track.key);
    trackEvent("album:play", { from: "random" });
    queue.set(tracks.map(toEntry));
    currentIndex.set(-1);
    startIndex(0, true);
    showToast(`已从曲库随机挑选 ${tracks.length} 首，正在播放《${tracks[0].song.name}》`, "success");
  }

  function toggle() {
    const list = queue();
    if (!list.length) return;
    if (!audio) {
      startIndex(currentIndex() >= 0 ? currentIndex() : firstPlayableIndex(), false);
      return;
    }
    if (status() === "playing") {
      try { audio.pause(); } catch { /* stale player */ }
      status.set("paused");
      return;
    }
    if (status() === "error" || status() === "ended") {
      startIndex(currentIndex() >= 0 ? currentIndex() : firstPlayableIndex(), false);
      return;
    }
    const playing = audio;
    void playing.play().then(() => {
      if (audio !== playing) return;
      status.set("playing");
    }).catch((error) => {
      if (audio !== playing) return;
      failCurrent(error, "无法继续播放");
    });
  }

  function next() {
    const target = nextPlayableIndex(currentIndex(), 1);
    if (target >= 0) startIndex(target, false);
  }

  function prev() {
    if (audio && currentTime() > 3) {
      try { audio.seek(0); currentTime.set(0); } catch { /* ignore */ }
      return;
    }
    const target = nextPlayableIndex(currentIndex(), -1);
    if (target >= 0) startIndex(target, false);
    else if (audio) {
      try { audio.seek(0); currentTime.set(0); } catch { /* ignore */ }
    }
  }

  function seekTo(seconds: number) {
    const total = duration();
    const max = Number.isFinite(total) && total > 0 ? total : 0;
    const safe = Math.min(max, Math.max(0, Number.isFinite(seconds) ? seconds : 0));
    currentTime.set(safe);
    if (audio) {
      try { audio.seek(safe); } catch { /* ignore */ }
    }
  }

  function setVolume(value: number) {
    const safe = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
    volume.set(safe);
    if (safe > 0 && muted()) muted.set(false);
    applyVolume();
  }

  function toggleMute() {
    muted.set(!muted());
    applyVolume();
  }

  function removeAt(index: number) {
    const list = queue();
    if (index < 0 || index >= list.length) return;
    const originalCurrent = currentIndex();
    const wasCurrent = index === originalCurrent;
    const nextList = list.filter((_, itemIndex) => itemIndex !== index);
    queue.set(nextList);
    if (nextList.length === 0) {
      stopAudio();
      currentIndex.set(-1);
      currentTime.set(0);
      duration.set(0);
      status.set("idle");
      return;
    }
    if (index < originalCurrent) {
      currentIndex.set(originalCurrent - 1);
      return;
    }
    if (wasCurrent) {
      let target = Math.min(index, nextList.length - 1);
      if (isEntryBroken(nextList[target])) {
        let found = target;
        while (found < nextList.length && isEntryBroken(nextList[found])) found += 1;
        if (found >= nextList.length) {
          found = target;
          while (found >= 0 && isEntryBroken(nextList[found])) found -= 1;
        }
        target = found;
      }
      if (target >= 0) {
        const wasPlaying = status() === "playing" || status() === "loading";
        currentIndex.set(target);
        if (wasPlaying) startIndex(target, true);
      } else {
        stopAudio();
        currentIndex.set(-1);
        status.set("idle");
      }
    } else {
      currentIndex.set(originalCurrent - 1);
    }
  }

  function clearAll() {
    stopAudio();
    queue.set([]);
    currentIndex.set(-1);
    currentTime.set(0);
    duration.set(0);
    status.set("idle");
    clearToast();
    lastRandomKeys = [];
  }

  return {
    queue,
    currentIndex,
    current: () => {
      const index = currentIndex();
      return index >= 0 ? queue()[index] ?? null : null;
    },
    status,
    currentTime,
    duration,
    volume,
    muted,
    brokenKeys,
    hasPlayableTrack: () => queue().some((entry) => !isEntryBroken(entry)),
    hasPrev: () => currentIndex() >= 0 && (currentTime() > 3 || nextPlayableIndex(currentIndex(), -1) >= 0),
    hasNext: () => nextPlayableIndex(currentIndex(), 1) >= 0,
    playWholeAlbum,
    queueWholeAlbum,
    playFromAlbum,
    addSingle,
    playRandom,
    playIndex,
    toggle,
    next,
    prev,
    seekTo,
    setVolume,
    toggleMute,
    removeAt,
    clearAll,
  };
}

/** Original FloatAudioBar: bottom-left mini player, collapsible vinyl orb and playlist panel. */
export function AlbumAudioBar(props: { player: AlbumPlayerController }) {
  const player = props.player;
  const listOpen = signal(false);
  const collapsed = signal(false);
  const volumeOpen = signal(false);
  const hoveredBar = signal(false);
  const hoveredRow = signal<number | null>(null);
  const volumeHint = signal("");
  let volumeCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let volumeHintTimer: ReturnType<typeof setTimeout> | null = null;

  effect(() => {
    if (player.queue().length === 0) {
      // 初始状态已是 false；只在确实需要复位时写，避免每次启动都触发 effect 内写信号。
      if (listOpen()) listOpen.set(false);
      if (collapsed()) collapsed.set(false);
      if (volumeOpen()) volumeOpen.set(false);
    }
  });

  effect(() => () => {
    if (volumeCloseTimer) clearTimeout(volumeCloseTimer);
    if (volumeHintTimer) clearTimeout(volumeHintTimer);
  });

  function sliderValue(value: number | number[]): number {
    return typeof value === "number" ? value : value[0] ?? 0;
  }

  function openVolume() {
    if (volumeCloseTimer) clearTimeout(volumeCloseTimer);
    volumeOpen.set(true);
  }

  function scheduleVolumeClose() {
    if (volumeCloseTimer) clearTimeout(volumeCloseTimer);
    volumeCloseTimer = setTimeout(() => volumeOpen.set(false), 220);
  }

  function showVolumeHint(text: string) {
    volumeHint.set(text);
    if (volumeHintTimer) clearTimeout(volumeHintTimer);
    volumeHintTimer = setTimeout(() => volumeHint.set(""), 1100);
  }

  function setVolumePercent(percent: number) {
    const safe = Math.min(100, Math.max(0, Math.round(percent)));
    player.setVolume(safe / 100);
    showVolumeHint(safe === 0 ? "静音" : `音量 ${safe}%`);
  }

  function closeBar() {
    listOpen.set(false);
    collapsed.set(false);
    volumeOpen.set(false);
    player.clearAll();
  }

  const current = () => player.current();
  const barWidth = () => Math.min(316, Math.max(260, windowSize().width - 28));
  const panelWidth = () => Math.min(340, windowSize().width - 28);
  const pulse = createMotion({ initial: { scale: 1, opacity: 0.5 } });

  effect(() => {
    const active = player.status() === "playing" && player.queue().length > 0 && !reduceMotion();
    if (!active) {
      pulse.stop();
      pulse.reset();
      return;
    }
    void pulse.play({
      keyframes: { scale: [1, 1.38], opacity: [0.5, 0] },
      duration: 2200,
      iterations: "infinite",
      easing: "easeInOut",
    });
    return () => {
      pulse.stop();
    };
  });

  return (
    <If when={player.queue().length > 0}>
      <View
        style={{ position: "absolute", left: 14, bottom: 14, zIndex: 90, width: barWidth(), pointerEvents: "box-none" }}
        onMouseEnter={() => { if (!collapsed()) hoveredBar.set(true); }}
        onMouseLeave={() => hoveredBar.set(false)}
      >
        <If when={listOpen()}>
          <View
            testID="album-queue-panel"
            style={{
              position: "absolute",
              left: 0,
              bottom: collapsed() ? 58 : 62,
              width: panelWidth(),
              maxHeight: 360,
              borderRadius: 14,
              backgroundColor: "rgba(255,255,255,0.96)",
              borderWidth: 1,
              borderColor: "#e3dff0",
              boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.14)" }],
              overflow: "hidden",
              pointerEvents: "auto",
            }}
          >
            <View class="flex-row items-center" style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 8, gap: 8, borderBottomWidth: 1, borderBottomColor: "#f0edf8" }}>
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#1f1b2e" }}>播放列表</Text>
              <Text style={{ flex: 1, fontSize: 12, color: "#8e87a3" }}>{`${player.queue().length} 首`}</Text>
            </View>
            <Scroll style={{ maxHeight: 300 }}>
              <View class="gap-0.5" style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 8 }}>
                {player.queue().map((entry, index) => {
                  const active = index === player.currentIndex();
                  const broken = !entry.url || player.brokenKeys().has(entry.key);
                  const hovering = hoveredRow() === entry.id;
                  return (
                    <View
                      class={`flex-row items-center rounded-lg ${MOTION_SURFACE}`}
                      style={{ gap: 10, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, backgroundColor: active ? "rgba(116,103,199,0.11)" : hovering ? "#f6f4fc" : "transparent", opacity: broken ? 0.45 : 1 }}
                      onMouseEnter={() => hoveredRow.set(entry.id)}
                      onMouseLeave={() => hoveredRow.set(null)}
                    >
                      <Button
                        accessibilityLabel={`album-queue-item-${entry.id}`}
                        onPress={() => player.playIndex(index)}
                        disabled={broken}
                        class={`flex-1 min-w-0 flex-row items-center gap-2.5 ${MOTION_SURFACE}`}
                        style={{ padding: 0, backgroundColor: "transparent" }}
                      >
                        <View class="items-center justify-center" style={{ width: 20, flexShrink: 0 }}>
                          <If when={active}>
                            <EqualizerBars playing={() => player.status() === "playing"} width={2} height={12} gap={1} />
                          </If>
                          <If when={!active}>
                            <Text style={{ fontSize: 12, color: "#8e87a3" }}>{index + 1}</Text>
                          </If>
                        </View>
                        <Image src={entry.album.coverUrl} style={{ width: 32, height: 32, borderRadius: 6, objectFit: "cover", backgroundColor: "#ece9f6", flexShrink: 0 }} />
                        <View class="flex-1 min-w-0">
                          <Text style={{ fontSize: 13, fontWeight: active ? 500 : 400, color: active ? "#564aa6" : "#1f1b2e", numberOfLines: 1 }}>{entry.song.name}</Text>
                          <Text style={{ fontSize: 11, color: "#68617c", marginTop: 2, numberOfLines: 1 }}>{`${entry.album.singer} · ${entry.album.title}`}</Text>
                        </View>
                      </Button>
                      <Button
                        accessibilityLabel={`album-queue-remove-${entry.id}`}
                        onPress={() => player.removeAt(index)}
                        class={`items-center justify-center rounded ${MOTION_OPACITY} ${MOTION_SURFACE}`}
                        style={{ width: 22, height: 22, backgroundColor: hovering ? "rgba(239,68,68,0.10)" : "transparent", opacity: hovering ? 1 : 0 }}
                      >
                        <Image src={UI_ICONS.close} style={{ width: 11, height: 11, tintColor: hovering ? "#ef4444" : "#8e87a3" }} />
                      </Button>
                    </View>
                  );
                })}
              </View>
            </Scroll>
          </View>
        </If>

        <If when={collapsed()}>
          <View style={{ position: "relative", alignSelf: "flex-start", width: 48, height: 48 }}>
            <If when={player.status() === "playing" && !reduceMotion()}>
              <View
                style={{
                  ...pulse.style,
                  position: "absolute",
                  left: 0,
                  top: 0,
                  right: 0,
                  bottom: 0,
                  borderRadius: 999,
                  borderWidth: 2,
                  borderColor: "rgba(116,103,199,0.34)",
                  pointerEvents: "none",
                }}
              />
            </If>
            <Button
              accessibilityLabel="album-audio-expand"
              onPress={() => collapsed.set(false)}
              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
              style={{
                width: 48,
                height: 48,
                borderRadius: 24,
                backgroundColor: "rgba(255,255,255,0.96)",
                borderWidth: 1,
                borderColor: player.status() === "playing" ? "rgba(116,103,199,0.50)" : "#e3dff0",
                boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.14)" }],
              }}
            >
              <View style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
                <VinylLabel coverUrl={current()?.album.coverUrl || ""} diameter={36} spinning={() => player.status() === "playing"} borderWidth={1} borderColor="rgba(255,255,255,0.22)" />
              </View>
            </Button>
            <If when={hoveredBar()}>
              <Button
                accessibilityLabel="album-audio-close"
                onPress={closeBar}
                class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                style={{ position: "absolute", top: -4, right: -4, width: 20, height: 20, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e3dff0", boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.08)" }] }}
                hoverStyle={{ backgroundColor: "#ef4444" }}
              >
                <Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: "#68617c" }} />
              </Button>
            </If>
          </View>
        </If>

        <If when={!collapsed()}>
          <View
            testID="album-audio-bar"
            class={`flex-row items-center ${MOTION_SURFACE}`}
            style={{
              position: "relative",
              width: barWidth(),
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 8,
              paddingBottom: 8,
              gap: 8,
              borderRadius: 18,
              backgroundColor: "rgba(255,255,255,0.88)",
              borderWidth: 1,
              borderColor: player.status() === "playing" ? "rgba(116,103,199,0.32)" : "rgba(255,255,255,0.85)",
              backdropFilter: "blur(18px) saturate(165%)",
              boxShadow: [
                { x: 0, y: 1, blur: 0, spread: 0, color: "rgba(255,255,255,0.9)" },
                { x: 0, y: 6, blur: 20, spread: 0, color: player.status() === "playing" ? "rgba(116,103,199,0.24)" : "rgba(55,42,108,0.09)" },
              ],
              pointerEvents: "auto",
            }}
          >
            <If when={hoveredBar()}>
              <Button
                accessibilityLabel="album-audio-close"
                onPress={closeBar}
                class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                style={{ position: "absolute", top: -7, right: -7, zIndex: 3, width: 20, height: 20, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e3dff0", boxShadow: [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.08)" }] }}
                hoverStyle={{ backgroundColor: "#ef4444" }}
              >
                <Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: "#68617c" }} />
              </Button>
            </If>

            {/* 顶部细进度条（原版 bar-progress） */}
            <View style={{ position: "absolute", left: 12, right: 12, top: -7, height: 14, zIndex: 2 }}>
              <Slider
                accessibilityLabel="album-seek"
                value={Math.min(player.duration() > 0 ? player.duration() : 1, Math.max(0, player.currentTime()))}
                min={0}
                max={Math.max(1, player.duration() > 0 ? player.duration() : 1)}
                step={0.5}
                disabled={player.duration() <= 0}
                style={{ width: "100%", height: 14 }}
                trackStyle={{ height: 14, justifyContent: "center" }}
                indicatorStyle={{ height: 2, borderRadius: 999, backgroundColor: "#e3dff0" }}
                rangeStyle={{ height: 2, borderRadius: 999, backgroundColor: "#7467c7" }}
                thumbStyle={{ width: 8, height: 8, borderRadius: 4, backgroundColor: "#8a7ed6", borderWidth: 2, borderColor: "#ffffff" }}
                onChange={(event) => player.seekTo(sliderValue(event.value))}
              />
            </View>

            <View style={{ position: "relative", width: 36, height: 36, flexShrink: 0 }}>
              <If when={player.status() === "playing" && !reduceMotion()}>
                <View
                  style={{
                    ...pulse.style,
                    position: "absolute",
                    left: -1,
                    top: -1,
                    right: -1,
                    bottom: -1,
                    borderRadius: 999,
                    borderWidth: 2,
                    borderColor: "rgba(116,103,199,0.34)",
                    pointerEvents: "none",
                  }}
                />
              </If>
              <Button
                accessibilityLabel="album-audio-collapse"
                onPress={() => collapsed.set(true)}
                class={`items-center justify-center ${MOTION_SURFACE}`}
                style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: "#1c1a24", flexShrink: 0, padding: 0 }}
              >
                <View style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}>
                  <VinylLabel coverUrl={current()?.album.coverUrl || ""} diameter={26} spinning={() => player.status() === "playing"} borderWidth={1} borderColor="rgba(255,255,255,0.20)" />
                </View>
              </Button>
            </View>

            <Button
              accessibilityLabel="album-audio-info"
              onPress={() => listOpen.set(!listOpen())}
              class={`flex-1 min-w-0 ${MOTION_SURFACE}`}
              style={{ paddingLeft: 6, paddingRight: 4, paddingTop: 3, paddingBottom: 3, borderRadius: 10, backgroundColor: "transparent" }}
              hoverStyle={{ backgroundColor: "#f6f4fc" }}
            >
              <View class="flex-row items-center" style={{ gap: 5 }}>
                <If when={player.status() === "playing"}>
                  <EqualizerBars playing={() => player.status() === "playing"} width={2} height={10} gap={1.5} />
                </If>
                <Text style={{ flex: 1, fontSize: 13, fontWeight: 500, color: "#1f1b2e", numberOfLines: 1 }}>{current()?.song.name || "未选择曲目"}</Text>
              </View>
              <View class="flex-row items-center" style={{ gap: 4, marginTop: 2 }}>
                <Text style={{ fontSize: 11, color: "#8e87a3", numberOfLines: 1 }}>
                  {current()
                    ? `${formatPlaybackTime(player.currentTime())} / ${formatPlaybackTime(player.duration())}`
                    : `${current()?.album.singer || ""} · ${current()?.album.title || ""}`}
                </Text>
              </View>
            </Button>

            <View class="flex-row items-center" style={{ gap: 2, flexShrink: 0 }}>
              <Button
                accessibilityLabel="album-audio-prev"
                onPress={() => player.prev()}
                disabled={!player.hasPrev()}
                class={`items-center justify-center rounded-lg ${MOTION_SURFACE}`}
                style={{ width: 26, height: 26, backgroundColor: "transparent" }}
                hoverStyle={{ backgroundColor: "#f6f4fc" }}
              >
                <Image src={UI_ICONS.prev} style={{ width: 14, height: 14, tintColor: player.hasPrev() ? "#564aa6" : "#c6c0d5" }} />
              </Button>
              <Button
                accessibilityLabel="album-audio-toggle"
                onPress={() => player.toggle()}
                disabled={!player.hasPlayableTrack()}
                class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
                style={{ width: 30, height: 30, marginLeft: 2, marginRight: 2, backgroundColor: "#7467c7", backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)", boxShadow: [{ x: 0, y: 3, blur: 10, spread: -4, color: "rgba(116,103,199,0.55)" }] }}
              >
                <Image src={player.status() === "playing" ? UI_ICONS.pauseFilled : UI_ICONS.play} style={{ width: 14, height: 14, tintColor: "#ffffff" }} />
              </Button>
              <Button
                accessibilityLabel="album-audio-next"
                onPress={() => player.next()}
                disabled={!player.hasNext()}
                class={`items-center justify-center rounded-lg ${MOTION_SURFACE}`}
                style={{ width: 26, height: 26, backgroundColor: "transparent" }}
                hoverStyle={{ backgroundColor: "#f6f4fc" }}
              >
                <Image src={UI_ICONS.next} style={{ width: 14, height: 14, tintColor: player.hasNext() ? "#564aa6" : "#c6c0d5" }} />
              </Button>

              <View
                style={{ position: "relative", flexShrink: 0 }}
                onMouseEnter={openVolume}
                onMouseLeave={scheduleVolumeClose}
                onWheel={(event) => {
                  const before = player.muted() ? 0 : player.volume();
                  setVolumePercent(before * 100 + (event.delta.y > 0 ? -5 : 5));
                }}
              >
                <Button
                  accessibilityLabel="album-audio-volume"
                  onPress={() => player.toggleMute()}
                  class={`items-center justify-center rounded-lg ${MOTION_SURFACE}`}
                  style={{ width: 26, height: 26, backgroundColor: volumeOpen() ? "rgba(116,103,199,0.11)" : "transparent" }}
                >
                  <Image src={player.muted() || player.volume() <= 0 ? UI_ICONS.volumeOff : UI_ICONS.volumeOn} style={{ width: 14, height: 14, tintColor: volumeOpen() ? "#564aa6" : "#68617c" }} />
                </Button>
                <If when={volumeOpen()}>
                  <View
                    class="items-center justify-center"
                    style={{ position: "absolute", bottom: 34, left: -1, width: 28, height: 110, paddingTop: 8, paddingBottom: 10, borderRadius: 10, backgroundColor: "rgba(255,255,255,0.96)", borderWidth: 1, borderColor: "#e3dff0", boxShadow: [{ x: 0, y: 6, blur: 18, spread: 0, color: "rgba(55,42,108,0.14)" }], zIndex: 8 }}
                  >
                    <Slider
                      accessibilityLabel="album-volume"
                      axis="vertical"
                      value={player.muted() ? 0 : Math.round(player.volume() * 100)}
                      min={0}
                      max={100}
                      step={1}
                      style={{ width: 18, height: 92 }}
                      trackStyle={{ width: 18, height: 92, alignItems: "center", justifyContent: "center" }}
                      indicatorStyle={{ width: 5, height: 82, borderRadius: 999, backgroundColor: "#e7e0f4" }}
                      rangeStyle={{ backgroundColor: "#7467c7" }}
                      thumbStyle={{ width: 12, height: 12, borderRadius: 6, backgroundColor: "#ffffff", borderWidth: 2, borderColor: "#8a7ed6" }}
                      onChange={(event) => setVolumePercent(sliderValue(event.value))}
                    />
                  </View>
                </If>
                <If when={volumeHint() !== ""}>
                  <View style={{ position: "absolute", left: -12, bottom: 148, paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, borderRadius: 5, backgroundColor: "#171717", pointerEvents: "none", zIndex: 9 }}>
                    <Text style={{ fontSize: 11, color: "#ffffff", numberOfLines: 1 }}>{volumeHint()}</Text>
                  </View>
                </If>
              </View>

              <Button
                accessibilityLabel="album-audio-list"
                onPress={() => listOpen.set(!listOpen())}
                class={`items-center justify-center rounded-lg ${MOTION_SURFACE}`}
                style={{ width: 26, height: 26, backgroundColor: listOpen() ? "rgba(116,103,199,0.11)" : "transparent" }}
                hoverStyle={{ backgroundColor: "#f6f4fc" }}
              >
                <Image src={UI_ICONS.playlist} style={{ width: 14, height: 14, tintColor: listOpen() ? "#564aa6" : "#68617c" }} />
              </Button>
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}
