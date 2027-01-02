/**
 * 聊天气泡皮肤 → 气泡九宫格样式 & URL 归一（纯函数，对齐上游 danmaku-bubble-skin.ts / gift-effect.ts）。
 */
import type { PocketBubbleSkinDto as PocketBubbleSkin } from "desktop48-native";
import { normalizeDanmakuColor } from "./danmaku-decorations";
import { pocketSourceUrl, type PocketEntryBanner, type PocketSenderDecorations } from "./live-danmaku";

export function resolveBubbleSkinUrl(raw: string): string {
  return pocketSourceUrl(raw);
}

export function resolveGiftEffectUrl(zipPath: string): string {
  return pocketSourceUrl(zipPath);
}

export interface DanmakuBubbleSkinStyleOptions {
  /** 整体缩放 CSS border-image-width 与内边距（缺省 1），切片像素不变 */
  insetScale?: number;
  /** 水平内边距相对缩放后 insets 的额外收敛倍率（缺省 1） */
  horizontalPaddingScale?: number;
  /** 水平内边距下限（CSS px；缺省 0） */
  minHorizontalPadding?: number;
  /** 垂直内边距下限（CSS px；缺省 0） */
  minVerticalPadding?: number;
  /** 仅缩放内容内边距（含上下限），不影响九宫格边角尺寸（缺省 1） */
  paddingScale?: number;
}

/**
 * 皮肤 → 气泡容器内联样式；返回 undefined 表示该皮肤不可用（继续用默认玻璃气泡）。
 */
export function buildDanmakuBubbleSkinStyle(
  skin: PocketBubbleSkin | undefined | null,
  options?: DanmakuBubbleSkinStyleOptions,
): Record<string, string> | undefined {
  if (!skin?.image || skin.isDefault) return undefined;
  const base: Record<string, string> = {
    "--dm-skin-text": normalizeDanmakuColor(skin.textColor ?? undefined, "#ffffff"),
    "--dm-skin-nick": normalizeDanmakuColor(skin.nickColor ?? undefined, "#ffffff"),
  };
  const insets = skin.insets ?? null;
  const explicitSlice = skin.slice ?? null;
  const hasExplicitSlice = !!explicitSlice
    && (explicitSlice.top + explicitSlice.right + explicitSlice.bottom + explicitSlice.left) > 0;
  const hasInsets = !!insets && (insets.top + insets.left + insets.bottom + insets.right) > 0;
  if (!hasExplicitSlice && !hasInsets) {
    return {
      ...base,
      backgroundImage: `url("${skin.image}")`,
      backgroundSize: "100% 100%",
      backgroundRepeat: "no-repeat",
      backgroundColor: "transparent",
      boxShadow: "none",
      borderRadius: "0",
    };
  }
  const scale = skin.scale > 0 ? skin.scale : 1;
  const insetScale = options?.insetScale && options.insetScale > 0 ? options.insetScale : 1;
  const horizontalPaddingScale = options?.horizontalPaddingScale && options.horizontalPaddingScale > 0
    ? options.horizontalPaddingScale
    : 1;
  const minHorizontalPadding = options?.minHorizontalPadding && options.minHorizontalPadding > 0
    ? options.minHorizontalPadding
    : 0;
  const minVerticalPadding = options?.minVerticalPadding && options.minVerticalPadding > 0
    ? options.minVerticalPadding
    : 0;
  const paddingScale = options?.paddingScale && options.paddingScale > 0
    ? options.paddingScale
    : 1;

  let sliceTop: number;
  let sliceRight: number;
  let sliceBottom: number;
  let sliceLeft: number;
  let borderTopCss: number;
  let borderRightCss: number;
  let borderBottomCss: number;
  let borderLeftCss: number;
  let padTopCss = insets?.top ?? 0;
  let padRightCss = insets?.right ?? 0;
  let padBottomCss = insets?.bottom ?? 0;
  let padLeftCss = insets?.left ?? 0;

  if (hasExplicitSlice && explicitSlice) {
    sliceTop = Math.max(0, Math.round(explicitSlice.top));
    sliceRight = Math.max(0, Math.round(explicitSlice.right));
    sliceBottom = Math.max(0, Math.round(explicitSlice.bottom));
    sliceLeft = Math.max(0, Math.round(explicitSlice.left));
    borderTopCss = sliceTop / scale;
    borderRightCss = sliceRight / scale;
    borderBottomCss = sliceBottom / scale;
    borderLeftCss = sliceLeft / scale;
  } else {
    sliceTop = Math.round(padTopCss * scale);
    sliceRight = Math.round(padRightCss * scale);
    sliceBottom = Math.round(padBottomCss * scale);
    sliceLeft = Math.round(padLeftCss * scale);
    borderTopCss = padTopCss;
    borderRightCss = padRightCss;
    borderBottomCss = padBottomCss;
    borderLeftCss = padLeftCss;
  }

  if (skin.imageSize && skin.imageSize.width > 2 && skin.imageSize.height > 2) {
    const maxV = skin.imageSize.height - 2;
    const sumV = sliceTop + sliceBottom;
    if (sumV > maxV) {
      const ratio = maxV / sumV;
      sliceTop = Math.floor(sliceTop * ratio);
      sliceBottom = Math.floor(sliceBottom * ratio);
      borderTopCss *= ratio;
      borderBottomCss *= ratio;
      if (!hasExplicitSlice) {
        padTopCss *= ratio;
        padBottomCss *= ratio;
      }
    }
    const maxH = skin.imageSize.width - 2;
    const sumH = sliceLeft + sliceRight;
    if (sumH > maxH) {
      const ratio = maxH / sumH;
      sliceLeft = Math.floor(sliceLeft * ratio);
      sliceRight = Math.floor(sliceRight * ratio);
      borderLeftCss *= ratio;
      borderRightCss *= ratio;
      if (!hasExplicitSlice) {
        padLeftCss *= ratio;
        padRightCss *= ratio;
      }
    }
  }

  const formatPx = (value: number) => `${Math.round(value * 10) / 10}px`;
  const edgeVal = (value: number) => value * insetScale;
  const padXVal = (value: number) => {
    const basePad = edgeVal(value) * paddingScale;
    if (horizontalPaddingScale === 1 && minHorizontalPadding === 0) return basePad;
    const scaled = basePad * horizontalPaddingScale;
    const minPad = minHorizontalPadding * paddingScale;
    if (hasExplicitSlice) return Math.max(scaled, minPad);
    return Math.min(basePad, Math.max(scaled, minPad));
  };
  const padYVal = (value: number) => Math.max(edgeVal(value) * paddingScale, minVerticalPadding * paddingScale);

  const borderWidth = `${formatPx(edgeVal(borderTopCss))} ${formatPx(edgeVal(borderRightCss))} ${formatPx(edgeVal(borderBottomCss))} ${formatPx(edgeVal(borderLeftCss))}`;
  const padding = `${formatPx(padYVal(padTopCss))} ${formatPx(padXVal(padRightCss))} ${formatPx(padYVal(padBottomCss))} ${formatPx(padXVal(padLeftCss))}`;
  return {
    ...base,
    borderStyle: "solid",
    borderColor: "transparent",
    borderWidth: "0px",
    borderImageSource: `url("${skin.image}")`,
    borderImageSlice: `${sliceTop} ${sliceRight} ${sliceBottom} ${sliceLeft} fill`,
    borderImageWidth: borderWidth,
    borderImageRepeat: "stretch",
    padding,
  };
}

/** 气泡皮肤主备 URL：优先 Android .9.png 包，失败回退 iOS 包；进场横幅不套聊天气泡皮肤。 */
export function bubbleSkinUrlsOf(item: {
  entry?: PocketEntryBanner;
  decorations?: PocketSenderDecorations;
}): { primary: string; fallback: string } {
  if (item.entry) return { primary: "", fallback: "" };
  const androidUrl = resolveBubbleSkinUrl(item.decorations?.bubble?.androidUrl || "");
  const iosUrl = resolveBubbleSkinUrl(item.decorations?.bubble?.iosUrl || "");
  if (androidUrl) return { primary: androidUrl, fallback: iosUrl };
  return { primary: iosUrl, fallback: "" };
}

/** 轻量气泡皮肤缓存（按完整 URL 幂等请求 + Android->iOS 失败自动回退）。 */
export function createBubbleSkinStore(
  loader: (url: string) => Promise<PocketBubbleSkin | null>,
  onChange?: () => void,
) {
  const MAX_CACHE = 48;
  const skins = new Map<string, PocketBubbleSkin>();
  const inflight = new Map<string, Promise<void>>();
  const failed = new Set<string>();

  function remember(url: string, skin: PocketBubbleSkin) {
    if (skins.has(url)) skins.delete(url);
    else if (skins.size >= MAX_CACHE) {
      const oldest = skins.keys().next().value;
      if (oldest !== undefined) skins.delete(oldest);
    }
    skins.set(url, skin);
  }

  function ensure(rawUrl: string, fallbackRawUrl = ""): void {
    const url = resolveBubbleSkinUrl(rawUrl);
    const fallbackUrl = resolveBubbleSkinUrl(fallbackRawUrl);
    if (!url) return;
    if (skins.has(url) || inflight.has(url)) return;
    if (failed.has(url)) {
      if (fallbackUrl && fallbackUrl !== url) ensure(fallbackUrl);
      return;
    }
    const task = loader(url)
      .then((skin) => {
        if (skin && (skin.isDefault || skin.image)) {
          remember(url, skin);
          onChange?.();
        } else {
          failed.add(url);
          onChange?.();
          if (fallbackUrl && fallbackUrl !== url) ensure(fallbackUrl);
        }
      })
      .catch(() => {
        failed.add(url);
        onChange?.();
        if (fallbackUrl && fallbackUrl !== url) ensure(fallbackUrl);
      })
      .finally(() => {
        inflight.delete(url);
      });
    inflight.set(url, task);
  }

  function resolveForItem(item: {
    entry?: PocketEntryBanner;
    decorations?: PocketSenderDecorations;
  }): { key: string; skin: PocketBubbleSkin } | null {
    const { primary, fallback } = bubbleSkinUrlsOf(item);
    if (!primary) return null;
    const chosen = failed.has(primary) && fallback ? fallback : primary;
    const skin = skins.get(chosen);
    if (!skin || skin.isDefault || !skin.image) return null;
    return { key: chosen, skin };
  }

  return {
    ensure,
    get: (rawUrl: string) => skins.get(resolveBubbleSkinUrl(rawUrl)) ?? null,
    isFailed: (rawUrl: string) => failed.has(resolveBubbleSkinUrl(rawUrl)),
    resolveForItem,
  };
}
