/**
 * 房间 QChat 气泡皮肤工具与缓存（对照主仓库 `utils/room-bubble-skin.ts` + `stores/room-bubble-skins.ts`）。
 *
 * NSH `<View>` 不支持 CSS `border-image`，因此除输出标准样式映射（供测试/对比）外，
 * 额外提供 `resolveRoomBubbleLayout` 供 `<RoomSkinnedBubble>` 用 9-cell 裁剪拉伸绘制底板。
 */

import { signal } from "nsh";
import type { PocketRoomBubbleSideDto, PocketRoomBubbleSkinDto } from "desktop48-native";
import { buildDanmakuBubbleSkinStyle } from "../live/danmaku-bubble-skin";
import { normalizeDanmakuColor } from "../live/danmaku-decorations";

export type RoomBubbleSkinSide = "left" | "right";

export function getRoomBubbleSide(
  skin: PocketRoomBubbleSkinDto | null | undefined,
  side: RoomBubbleSkinSide,
): PocketRoomBubbleSideDto | undefined {
  if (!skin || skin.isDefault) return undefined;
  return skin[side] ?? skin[side === "left" ? "right" : "left"] ?? undefined;
}

/** 生成兼容 Web CSS 的九宫格气泡样式字典（与上游同语义）。 */
export function buildRoomBubbleSkinStyle(
  skin: PocketRoomBubbleSkinDto | null | undefined,
  side: RoomBubbleSkinSide,
  options?: { fontScale?: number },
): Record<string, string> | undefined {
  const part = getRoomBubbleSide(skin, side);
  if (!part?.image) return undefined;
  const baseStyle = buildDanmakuBubbleSkinStyle(
    {
      image: part.image,
      scale: part.scale,
      textColor: part.textColor,
      nickColor: part.nickColor,
      insets: part.insets,
      slice: part.slice,
      imageSize: part.imageSize,
      minSize: part.minSize,
    },
    {
      minHorizontalPadding: 12,
      minVerticalPadding: 7,
      paddingScale: options?.fontScale && options.fontScale > 0 ? options.fontScale : 1,
    },
  );
  if (!baseStyle) return undefined;
  const style: Record<string, string> = { ...baseStyle };
  const text = style["--dm-skin-text"];
  const nick = style["--dm-skin-nick"];
  delete style["--dm-skin-text"];
  delete style["--dm-skin-nick"];
  if (text) style["--room-skin-text"] = text;
  if (nick) style["--room-skin-nick"] = nick;
  style.backgroundColor = "transparent";
  style.boxShadow = "none";
  style.borderRadius = "0";
  return style;
}

export interface RoomBubbleLayout {
  image: string;
  textColor: string;
  nickColor: string;
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  slice: { top: number; right: number; bottom: number; left: number } | null;
  imageSize: { width: number; height: number } | null;
  scale: number;
}

/** 面向 NSH 原生 `<RoomSkinnedBubble>` 的数值化九宫格布局。 */
export function resolveRoomBubbleLayout(
  skin: PocketRoomBubbleSkinDto | null | undefined,
  side: RoomBubbleSkinSide,
  options?: { fontScale?: number },
): RoomBubbleLayout | null {
  const part = getRoomBubbleSide(skin, side);
  if (!part?.image) return null;
  const scale = part.scale > 0 ? part.scale : 3;
  const fontScale = options?.fontScale && options.fontScale > 0 ? options.fontScale : 1;
  const minH = 12 * fontScale;
  const minV = 7 * fontScale;
  const round1 = (value: number) => Math.round(value * 10) / 10;
  const insets = part.insets;
  return {
    image: part.image,
    textColor: normalizeDanmakuColor(part.textColor || undefined, "#1f1b2e"),
    nickColor: normalizeDanmakuColor(part.nickColor || undefined, "#1f1b2e"),
    paddingTop: round1(Math.max((insets?.top ?? 0) * fontScale, minV)),
    paddingRight: round1(Math.max((insets?.right ?? 0) * fontScale, minH)),
    paddingBottom: round1(Math.max((insets?.bottom ?? 0) * fontScale, minV)),
    paddingLeft: round1(Math.max((insets?.left ?? 0) * fontScale, minH)),
    slice: part.slice && part.imageSize && part.imageSize.width > 2 && part.imageSize.height > 2
      ? {
          top: Math.max(0, Math.round(part.slice.top)),
          right: Math.max(0, Math.round(part.slice.right)),
          bottom: Math.max(0, Math.round(part.slice.bottom)),
          left: Math.max(0, Math.round(part.slice.left)),
        }
      : null,
    imageSize: part.imageSize && part.imageSize.width > 0 && part.imageSize.height > 0
      ? { width: part.imageSize.width, height: part.imageSize.height }
      : null,
    scale,
  };
}

export interface RoomBubbleDecoration {
  key: string;
  image: string;
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
  width?: number;
  height?: number;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** 解析角标（type 1 右上 / 2 左上 / 3 左下 / 4 右下）与 GIF 四角叠加位置和尺寸。 */
export function buildRoomBubbleDecorations(
  skin: PocketRoomBubbleSkinDto | null | undefined,
  side: RoomBubbleSkinSide,
): RoomBubbleDecoration[] {
  const part = getRoomBubbleSide(skin, side);
  if (!part) return [];
  const scale = part.scale > 0 ? part.scale : 3;
  const out: RoomBubbleDecoration[] = [];

  for (const corner of part.corners ?? []) {
    const deco: RoomBubbleDecoration = {
      key: `corner-${corner.type}-${out.length}`,
      image: corner.image,
    };
    switch (corner.type) {
      case 1:
        deco.top = round2(corner.marginTop);
        deco.right = round2(corner.marginEnd);
        break;
      case 2:
        deco.top = round2(corner.marginTop);
        deco.left = round2(corner.marginStart);
        break;
      case 3:
        deco.bottom = round2(corner.marginBottom);
        deco.left = round2(corner.marginStart);
        break;
      case 4:
        deco.bottom = round2(corner.marginBottom);
        deco.right = round2(corner.marginEnd);
        break;
      default:
        continue;
    }
    if (corner.width > 0 && corner.height > 0) {
      deco.width = round2(corner.width);
      deco.height = round2(corner.height);
    } else if (corner.naturalWidth > 0 && corner.naturalHeight > 0) {
      deco.width = round2(corner.naturalWidth / scale);
      deco.height = round2(corner.naturalHeight / scale);
    }
    out.push(deco);
  }

  const gifPositions: ReadonlyArray<{
    key: "topLeft" | "topRight" | "bottomLeft" | "bottomRight";
    h: "left" | "right";
    v: "top" | "bottom";
  }> = [
    { key: "topLeft", h: "left", v: "top" },
    { key: "topRight", h: "right", v: "top" },
    { key: "bottomLeft", h: "left", v: "bottom" },
    { key: "bottomRight", h: "right", v: "bottom" },
  ];
  for (const pos of gifPositions) {
    const image = part.gifCorners?.[pos.key];
    if (!image) continue;
    const margins = part.gifMargins?.[pos.key] ?? [0, 0, 0, 0];
    const deco: RoomBubbleDecoration = {
      key: `gif-${pos.key}`,
      image,
    };
    if (pos.v === "top") deco.top = round2(margins[1] ?? 0);
    else deco.bottom = round2(margins[3] ?? 0);
    if (pos.h === "left") deco.left = round2(margins[0] ?? 0);
    else deco.right = round2(margins[2] ?? 0);
    const gifW = margins.length >= 6 ? (margins[4] ?? 0) : 0;
    const gifH = margins.length >= 6 ? (margins[5] ?? 0) : 0;
    const natural = part.gifCornerSizes?.[pos.key];
    if (gifW > 0 && gifH > 0) {
      deco.width = round2(gifW / scale);
      deco.height = round2(gifH / scale);
    } else if (natural && natural.width > 0 && natural.height > 0) {
      deco.width = round2(natural.width / scale);
      deco.height = round2(natural.height / scale);
    }
    out.push(deco);
  }
  return out;
}

/** 房间气泡皮肤响应式缓存（按 bubbleId 去重、失败不重试、换号清空）。 */
export function createRoomBubbleSkinStore(
  loader: (bubbleId: string) => Promise<PocketRoomBubbleSkinDto | null>,
) {
  const MAX_CACHE = 64;
  const cache = signal<Map<string, PocketRoomBubbleSkinDto>>(new Map());
  const inflight = new Map<string, Promise<void>>();
  const failed = new Set<string>();
  let generation = 0;

  function ensure(bubbleId: string): void {
    const id = bubbleId.trim();
    if (!id || id === "0" || cache().has(id) || failed.has(id) || inflight.has(id)) return;
    const reqGen = generation;
    const task = loader(id)
      .then((skin) => {
        if (reqGen !== generation) return;
        if (!skin || skin.isDefault) {
          failed.add(id);
          return;
        }
        const next = new Map(cache());
        if (next.size >= MAX_CACHE) {
          const oldest = next.keys().next().value;
          if (oldest !== undefined) next.delete(oldest);
        }
        next.set(id, skin);
        cache.set(next);
      })
      .catch(() => {
        if (reqGen === generation) failed.add(id);
      })
      .finally(() => {
        if (reqGen === generation) inflight.delete(id);
      });
    inflight.set(id, task);
  }

  function get(bubbleId: string): PocketRoomBubbleSkinDto | null {
    const id = bubbleId.trim();
    if (!id || id === "0") return null;
    return cache().get(id) ?? null;
  }

  function reset(): void {
    generation += 1;
    inflight.clear();
    failed.clear();
    if (cache().size > 0) cache.set(new Map());
  }

  return { ensure, get, reset };
}
