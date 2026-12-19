/** 房间图片预览的纯模型：数据映射、索引循环、缩放/旋转边界与下载命名元数据。 */

export interface RoomImagePreviewSource {
  id: string;
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
  nick: string;
  msgTimeMs: number;
}

export interface RoomImagePreviewItem {
  id: string;
  url: string;
  width: number;
  height: number;
  nickname: string;
  timestampMs: number;
}

export const ROOM_IMAGE_MIN_ZOOM = 0.2;
export const ROOM_IMAGE_MAX_ZOOM = 7;
export const ROOM_IMAGE_ZOOM_RATE = 1.2;

export function buildRoomImagePreviewItems(messages: readonly RoomImagePreviewSource[]): RoomImagePreviewItem[] {
  return messages
    .filter((message) => message.imageUrl !== "")
    .map((message) => ({
      id: message.id,
      url: message.imageUrl,
      width: message.imageWidth > 0 ? message.imageWidth : 0,
      height: message.imageHeight > 0 ? message.imageHeight : 0,
      nickname: message.nick || "",
      timestampMs: message.msgTimeMs > 0 ? message.msgTimeMs : 0,
    }));
}

export function roomImagePreviewIndex(items: readonly RoomImagePreviewItem[], id: string): number {
  const index = items.findIndex((item) => item.id === id);
  return index >= 0 ? index : 0;
}

export function stepRoomImageIndex(current: number, total: number, step: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const value = Number.isFinite(current) ? Math.trunc(current) : 0;
  return ((value + step) % total + total) % total;
}

export function clampRoomImageZoom(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(ROOM_IMAGE_MAX_ZOOM, Math.max(ROOM_IMAGE_MIN_ZOOM, value));
}

/** 方向 +1 放大一步、-1 缩小一步；90 度打转先归一到 0..359。 */
export function stepRoomImageZoom(current: number, direction: number): number {
  const zoom = clampRoomImageZoom(current);
  return clampRoomImageZoom(direction >= 0 ? zoom * ROOM_IMAGE_ZOOM_RATE : zoom / ROOM_IMAGE_ZOOM_RATE);
}

export function rotateRoomImage(current: number, steps: number): number {
  const safe = Number.isFinite(current) ? Math.round(current) : 0;
  return ((safe + Math.round(steps) * 90) % 360 + 360) % 360;
}

/** 原版 image-download 中非法文件名字符替换规则。 */
export function sanitizeRoomImageFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "_").trim();
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 可读文件名主体（不含扩展名）：`昵称_YYYYMMDD-HHmmss_宽x高`。
 * 无昵称且无有效消息时间时返回空串，由后端退回 URL 原名。
 */
export function roomImageDownloadStem(item: Pick<RoomImagePreviewItem, "nickname" | "timestampMs" | "width" | "height">): string {
  const nickname = sanitizeRoomImageFileName(item.nickname).replace(/\s+/g, " ").slice(0, 24);
  const hasTime = Number.isFinite(item.timestampMs) && item.timestampMs > 0;
  if (nickname === "" && !hasTime) return "";
  const source = hasTime ? new Date(item.timestampMs) : new Date();
  const valid = !Number.isNaN(source.getTime());
  const date = valid ? source : new Date();
  const time = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  const size = item.width > 0 && item.height > 0 ? `_${Math.round(item.width)}x${Math.round(item.height)}` : "";
  return `${nickname ? `${nickname}_` : ""}${time}${size}`;
}

/** 原版 el-image viewer 的缩放步进：适应窗口为 1，滚轮/捏合按指数变化。 */
export function applyRoomImageWheelZoom(current: number, deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampRoomImageZoom(current);
  return clampRoomImageZoom(current * Math.exp(-deltaY * 0.0015));
}

export function applyRoomImagePinchZoom(current: number, delta: number): number {
  if (!Number.isFinite(delta) || delta === 0) return clampRoomImageZoom(current);
  return clampRoomImageZoom(current * Math.exp(delta));
}
