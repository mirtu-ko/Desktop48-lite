/**
 * 房间聊天背景解析（对照主仓库 `utils/room-background.ts`）。
 *
 * 优先级：当前用户在该房间的设置（userChatConfig.bgImg）→ 房间级设置（roomSetting.roomBg）→ 空串。
 * 当 userChatConfigBgImg 显式为 "default" 时，直接返回空串不回退到 roomBgImg。
 * Android 8 位色值是 #AARRGGBB，4 位色值是 #ARGB，与 CSS 字节序相反，这里统一转换。
 */

import { pocketSourceUrl } from "../live/live-danmaku";

export function resolveRoomBackgroundValue(
  meta: { userChatConfigBgImg?: string; roomBgImg?: string } | null | undefined,
): string {
  const value = (meta?.userChatConfigBgImg || meta?.roomBgImg || "").trim();
  if (!value || value.toLowerCase() === "default") return "";
  return value;
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const IMAGE_PATH_RE = /^(?:https?:\/\/.+|\/(?!\/).+)$/i;

export type RoomBackgroundTone = "light" | "dark";

export type ResolvedRoomBackground =
  | { kind: "color"; color: string; tone: RoomBackgroundTone }
  | { kind: "image"; url: string; tone: "dark" };

interface ParsedColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseHexColor(hex: string): ParsedColor | null {
  if (!HEX_COLOR_RE.test(hex)) return null;
  const body = hex.slice(1);
  if (body.length === 3) {
    const [r, g, b] = body.split("").map((ch) => Number.parseInt(ch + ch, 16));
    return { r, g, b, a: 255 };
  }
  if (body.length === 4) {
    const [a, r, g, b] = body.split("").map((ch) => Number.parseInt(ch + ch, 16));
    return { r, g, b, a };
  }
  if (body.length === 6) {
    return {
      r: Number.parseInt(body.slice(0, 2), 16),
      g: Number.parseInt(body.slice(2, 4), 16),
      b: Number.parseInt(body.slice(4, 6), 16),
      a: 255,
    };
  }
  return {
    a: Number.parseInt(body.slice(0, 2), 16),
    r: Number.parseInt(body.slice(2, 4), 16),
    g: Number.parseInt(body.slice(4, 6), 16),
    b: Number.parseInt(body.slice(6, 8), 16),
  };
}

function formatCssColor({ r, g, b, a }: ParsedColor): string {
  const hex = `#${[r, g, b].map((ch) => ch.toString(16).padStart(2, "0")).join("")}`;
  if (a >= 255) return hex;
  const alpha = Number((a / 255).toFixed(4));
  return `rgba(${r},${g},${b},${alpha})`;
}

function relativeLuminance({ r, g, b }: ParsedColor): number {
  const channel = (value: number) => {
    const srgb = value / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function resolveRoomBackground(raw: string | undefined): ResolvedRoomBackground | null {
  const value = (raw || "").trim();
  if (!value || value.toLowerCase() === "default") return null;
  if (value.startsWith("#")) {
    const parsed = parseHexColor(value);
    if (!parsed || parsed.a === 0) return null;
    return {
      kind: "color",
      color: formatCssColor(parsed),
      tone: relativeLuminance(parsed) < 0.35 ? "dark" : "light",
    };
  }
  if (!IMAGE_PATH_RE.test(value)) return null;
  const url = pocketSourceUrl(value);
  return url ? { kind: "image", url, tone: "dark" } : null;
}

/** 竖图/方图把裁剪焦点上移到 20% 保住人物头部；横图居中。 */
export function roomBackgroundPositionForSize(width: number, height: number): string {
  if (!width || !height) return "center";
  return width / height <= 1.2 ? "center 20%" : "center";
}
