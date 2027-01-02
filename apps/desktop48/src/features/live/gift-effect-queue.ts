/**
 * 全屏礼物特效与进场特效横幅播放队列（纯逻辑、不碰 DOM；对齐上游 use-gift-effect-queue.ts / LiveEntryEffectBanner.vue）。
 */
import type { PocketGiftEffectAssetDto as PocketGiftEffectAsset } from "desktop48-native";
import type { PocketEntryBanner, PocketGiftEffect, PocketSenderDecorations } from "./live-danmaku";

export interface GiftEffectPlaybackHandle {
  stop: () => void;
}

export interface CreateGiftEffectQueueOptions {
  requestAsset: (effect: PocketGiftEffect) => Promise<PocketGiftEffectAsset | null>;
  startPlayback: (effect: PocketGiftEffect, asset: PocketGiftEffectAsset) => Promise<GiftEffectPlaybackHandle | null>;
  onPlayingChange?: (playing: boolean) => void;
  debug?: (message: string, error?: unknown) => void;
  maxQueue?: number;
}

export function createGiftEffectQueue(options: CreateGiftEffectQueueOptions) {
  const maxQueue = Math.max(1, options.maxQueue ?? 8);
  const queue: PocketGiftEffect[] = [];
  let running = false;
  let disposed = false;
  let generation = 0;
  let currentHandle: GiftEffectPlaybackHandle | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let finishCurrent: (() => void) | null = null;

  function setPlaying(playing: boolean): void {
    options.onPlayingChange?.(playing);
  }

  function stopCurrent(): void {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    const handle = currentHandle;
    currentHandle = null;
    setPlaying(false);
    if (handle) {
      try {
        handle.stop();
      } catch (error) {
        options.debug?.("全屏礼物特效停止失败", error);
      }
    }
  }

  function enqueue(effect: PocketGiftEffect): void {
    if (disposed || !effect?.zipPath) return;
    if (queue.length >= maxQueue) queue.shift();
    queue.push(effect);
    void pump();
  }

  async function pump(): Promise<void> {
    if (running || disposed) return;
    running = true;
    try {
      while (queue.length > 0) {
        if (disposed) break;
        const gen = generation;
        const effect = queue.shift()!;
        if (disposed || gen !== generation) break;
        let asset: PocketGiftEffectAsset | null = null;
        try {
          asset = await options.requestAsset(effect);
        } catch (error) {
          options.debug?.("全屏礼物特效加载失败", error);
        }
        if (!asset || disposed || gen !== generation) continue;
        let handle: GiftEffectPlaybackHandle | null = null;
        try {
          handle = await options.startPlayback(effect, asset);
        } catch (error) {
          options.debug?.("全屏礼物特效播放失败", error);
        }
        if (!handle || disposed || gen !== generation) {
          if (handle) {
            try {
              handle.stop();
            } catch (error) {
              options.debug?.("全屏礼物特效停止失败", error);
            }
          }
          continue;
        }
        currentHandle = handle;
        setPlaying(true);
        const durationMs = Math.max(1000, (asset.playTime || effect.playTime || 5) * 1000);
        await new Promise<void>((resolve) => {
          finishCurrent = resolve;
          if (activeTimer) clearTimeout(activeTimer);
          activeTimer = setTimeout(() => {
            activeTimer = null;
            finishCurrent?.();
          }, durationMs);
        });
        finishCurrent = null;
        stopCurrent();
      }
    } finally {
      running = false;
      if (!disposed && queue.length > 0) void pump();
    }
  }

  function clear(): void {
    generation++;
    queue.length = 0;
    const finish = finishCurrent;
    finishCurrent = null;
    if (finish) finish();
    else stopCurrent();
  }

  function dispose(): void {
    disposed = true;
    generation++;
    queue.length = 0;
    const finish = finishCurrent;
    finishCurrent = null;
    if (finish) finish();
    else stopCurrent();
  }

  return { enqueue, clear, dispose };
}

export interface PocketEntryEffectEvent {
  nick: string;
  text: string;
  level?: number;
  avatar?: string;
  decorations?: PocketSenderDecorations;
  entry: PocketEntryBanner;
}

export interface EntryEffectPlaybackResult {
  /** PAG 素材原始时长（毫秒；0 或未返回按默认 3200ms 处理） */
  durationMs?: number;
  stop: () => void;
}

export interface CreateEntryEffectQueueOptions {
  requestPagUrl: (event: PocketEntryEffectEvent) => Promise<string | null>;
  startPlayback: (event: PocketEntryEffectEvent, pagUrl: string | null) => Promise<EntryEffectPlaybackResult | null>;
  maxQueue?: number;
  defaultDurationMs?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
  exitTransitionMs?: number;
}

export function createEntryEffectQueue(options: CreateEntryEffectQueueOptions) {
  const maxQueue = Math.max(1, options.maxQueue ?? 6);
  const defaultDurationMs = options.defaultDurationMs ?? 3200;
  const minDurationMs = options.minDurationMs ?? 2600;
  const maxDurationMs = options.maxDurationMs ?? 4500;
  const exitTransitionMs = options.exitTransitionMs ?? 280;
  const queue: PocketEntryEffectEvent[] = [];
  let running = false;
  let disposed = false;
  let generation = 0;
  let currentHandle: EntryEffectPlaybackResult | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let finishCurrent: (() => void) | null = null;

  function stopCurrent(): void {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    const handle = currentHandle;
    currentHandle = null;
    if (handle) {
      try {
        handle.stop();
      } catch {}
    }
  }

  function enqueue(event: PocketEntryEffectEvent): void {
    if (disposed) return;
    if (!event.entry?.iosUrl && !event.entry?.androidUrl) return;
    if (queue.length >= maxQueue) queue.shift();
    queue.push(event);
    void pump();
  }

  async function pump(): Promise<void> {
    if (running || disposed) return;
    running = true;
    try {
      while (queue.length > 0) {
        if (disposed) break;
        const gen = generation;
        const event = queue.shift()!;
        if (disposed || gen !== generation) break;
        let pagUrl: string | null = null;
        try {
          pagUrl = await options.requestPagUrl(event);
        } catch {
          pagUrl = null;
        }
        if (disposed || gen !== generation) continue;
        let handle: EntryEffectPlaybackResult | null = null;
        try {
          handle = await options.startPlayback(event, pagUrl);
        } catch {
          handle = null;
        }
        if (!handle || disposed || gen !== generation) {
          if (handle) {
            try { handle.stop(); } catch {}
          }
          continue;
        }
        currentHandle = handle;
        const rawMs = handle.durationMs ?? 0;
        const holdMs = rawMs > 0
          ? Math.min(maxDurationMs, Math.max(minDurationMs, rawMs))
          : defaultDurationMs;
        await new Promise<void>((resolve) => {
          finishCurrent = resolve;
          if (activeTimer) clearTimeout(activeTimer);
          activeTimer = setTimeout(() => {
            activeTimer = null;
            finishCurrent?.();
          }, holdMs + exitTransitionMs);
        });
        finishCurrent = null;
        stopCurrent();
      }
    } finally {
      running = false;
      if (!disposed && queue.length > 0) void pump();
    }
  }

  function clear(): void {
    generation++;
    queue.length = 0;
    const finish = finishCurrent;
    finishCurrent = null;
    if (finish) finish();
    else stopCurrent();
  }

  function dispose(): void {
    disposed = true;
    generation++;
    queue.length = 0;
    const finish = finishCurrent;
    finishCurrent = null;
    if (finish) finish();
    else stopCurrent();
  }

  return { enqueue, clear, dispose };
}
