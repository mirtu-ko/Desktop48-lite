import type { LiveChatMessage as NativeLiveChatMessage } from "desktop48-native";

/** 口袋直播聊天室归一后的消息（移植自原版 pocket-chat-message.ts）。 */
export type LiveDanmakuKind = "barrage" | "gift" | "system" | "rank";

export interface LiveRankUser {
  userId: string;
  userName: string;
  avatar: string;
  level?: number;
  money?: number;
}

export interface LiveDisableNotice {
  op: 1 | 2 | 3;
  operatorType: number;
  operatorId: string;
  targetId: string;
}

export interface LiveDanmakuMessage {
  kind: LiveDanmakuKind;
  text: string;
  nick: string;
  userId: string;
  uuid?: string;
  level?: number;
  avatar?: string;
  rankUsers?: LiveRankUser[];
  liveOnline?: number;
  liveAllMoney?: number;
  disableSpeak?: LiveDisableNotice;
  liveEnd?: boolean;
  liveRestream?: boolean;
}

export const POCKET_DANMAKU_MAX_LENGTH = 100;
export const LIVE_BARRAGE_TTL_MS = 5000;
export const LIVE_GIFT_TTL_MS = 6000;
export const LIVE_SYSTEM_TTL_MS = 6000;
export const LIVE_DANMAKU_MAX_VISIBLE = 30;

type JsonObject = Record<string, unknown>;

const BARRAGE_PREFIX = "BARRAGE_";
const BARRAGE_NOTIFY_PREFIX = "BARRAGE_NOTIFY";
const GIFT_PREFIXES = ["PRESENT_", "GIFT_"];
const COHOST_SILENT_TYPES = new Set([
  "MICROPHONE_CONNECTION_AGREE_V2",
  "MICROPHONE_CONNECTION_FINISH_V2",
  "MICROPHONE_CONNECTION_SCORE",
  "MICROPHONE_CONNECTION_SETTLEMENT",
  "MULTI_MIC_PK_AGREE",
  "MULTI_MIC_PK_FINISH",
  "MULTI_MIC_PK_REFUSE",
  "MULTI_MIC_PK_SCORE",
  "MULTI_MIC_PK_START",
  "MULTI_MIC_PK_SUCCESS",
  "MULTI_MIC_PK_TIMEOUT",
  "SETTLEMENT_HOST_EXIT",
  "SETTLEMENT_MEMBER_EXIT",
]);

export function parseJsonObject(value: unknown): JsonObject | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : null;
  } catch {
    return null;
  }
}

function asObject(value: unknown): JsonObject {
  return parseJsonObject(value) ?? {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strLoose(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function toFiniteCount(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const num = typeof value === "number" ? value : Number.parseFloat(String(value));
  return Number.isFinite(num) ? num : undefined;
}

function normalizeAvatar(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  if (raw.includes("http")) return raw;
  return raw.startsWith("/") ? `https://source.48.cn${raw}` : `https://source.48.cn/${raw}`;
}

function parseMessageExtension(msg: JsonObject): JsonObject {
  const candidates: unknown[] = [
    msg.msg_attach_,
    msg.msgAttach,
    msg.attachment,
    typeof msg.attach === "string" ? msg.attach : null,
    msg.custom,
    msg.remoteExtension,
    msg.ext,
    parseJsonObject(msg.attach)?.custom,
  ];
  let extension: JsonObject = {};
  for (const candidate of candidates) {
    const parsed = parseJsonObject(candidate);
    if (parsed) extension = { ...extension, ...parsed };
  }
  const nested =
    parseJsonObject(extension.data) ??
    parseJsonObject(extension.ext) ??
    parseJsonObject(extension.custom);
  if (nested) extension = { ...extension, ...nested };
  return extension;
}

function extractUser(
  msg: JsonObject,
  extension: JsonObject,
): { nick: string; userId: string; level: number; avatar: string } {
  const user = parseJsonObject(extension.user) ?? asObject(extension.user);
  return {
    nick:
      str(user.nickName) ||
      str(user.nickname) ||
      str(user.nick) ||
      str(user.userName) ||
      str(user.name) ||
      str(extension.nickName) ||
      str(extension.nickname) ||
      str(extension.userName) ||
      str(msg.fromNick) ||
      str(msg.nick),
    userId:
      strLoose(user.userId) ||
      strLoose(extension.userId) ||
      strLoose(msg.from),
    level: Number(user.level ?? user.userLevel ?? 0) || 0,
    avatar: normalizeAvatar(
      str(user.userAvatar) ||
        str(user.avatar) ||
        str(user.headerUrl) ||
        str(user.uImg) ||
        str(user.userImg) ||
        str(user.imgUrl) ||
        str(user.headImg) ||
        str(user.avatarUrl) ||
        str(msg.fromAvatar),
    ),
  };
}

function extractDisableNotice(extension: JsonObject): LiveDisableNotice {
  const rawOp = toFiniteCount(extension.opType ?? extension.op_type);
  return {
    op: rawOp === 2 ? 2 : rawOp === 3 ? 3 : 1,
    operatorType: toFiniteCount(extension.operatorType ?? extension.operator_type) ?? 1,
    operatorId: strLoose(extension.operatorId ?? extension.operator_id),
    targetId: strLoose(extension.targetId ?? extension.target_id),
  };
}

export function extractLiveUpdateStats(extension: JsonObject): {
  online?: number;
  allMoney?: number;
} {
  const updateInfo =
    parseJsonObject(extension.liveUpdateInfo) ??
    parseJsonObject(extension.liveUpdate) ??
    {};
  return {
    online: toFiniteCount(updateInfo.online),
    allMoney: toFiniteCount(updateInfo.allMoney),
  };
}

export function extractRankUsers(extension: JsonObject): LiveRankUser[] {
  const updateInfo =
    parseJsonObject(extension.liveUpdateInfo) ??
    parseJsonObject(extension.liveUpdate) ??
    {};
  const topList = Array.isArray(updateInfo.topList) ? updateInfo.topList : [];
  const users: LiveRankUser[] = [];
  for (const rawEntry of topList) {
    const entry = asObject(rawEntry);
    if (Object.keys(entry).length === 0) continue;
    const profile = parseJsonObject(entry.user) ?? asObject(entry.user);
    const userId =
      strLoose(profile.userId) || strLoose(entry.userId);
    const userName =
      strLoose(profile.userName) ||
      strLoose(profile.nickName) ||
      strLoose(profile.nickname) ||
      strLoose(profile.nick) ||
      strLoose(profile.name);
    const avatar = normalizeAvatar(
      str(profile.userAvatar) ||
        str(profile.avatar) ||
        str(profile.headerUrl) ||
        str(profile.uImg) ||
        str(profile.userImg) ||
        str(profile.imgUrl) ||
        str(profile.headImg) ||
        str(profile.avatarUrl),
    );
    const level = Number(profile.level ?? profile.userLevel ?? 0) || 0;
    const money = Number(entry.money ?? 0) || 0;
    if (userName || userId) {
      users.push({
        userId,
        userName,
        avatar,
        level: level || undefined,
        money: money || undefined,
      });
    }
  }
  return users;
}

function extractGift(extension: JsonObject): { name: string; num: number } {
  const giftInfo =
    parseJsonObject(extension.giftInfo) ??
    parseJsonObject(extension.presentInfo) ??
    parseJsonObject(extension.present) ??
    parseJsonObject(extension.gift) ??
    {};
  const gift = parseJsonObject(giftInfo.gift) ?? {};
  const name =
    str(giftInfo.giftName) ||
    str(giftInfo.presentName) ||
    str(giftInfo.name) ||
    str(gift.name) ||
    str(extension.giftName) ||
    str(extension.presentName) ||
    "礼物";
  const num =
    Number(
      giftInfo.giftNum ??
        giftInfo.presentNum ??
        giftInfo.num ??
        giftInfo.count ??
        extension.giftNum ??
        extension.num ??
        extension.count ??
        1,
    ) || 1;
  return { name, num };
}

function stripHtmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBarrageText(msg: JsonObject, extension: JsonObject): string {
  const giftInfo = parseJsonObject(extension.giftInfo) ?? {};
  const attachData =
    parseJsonObject(extension.attachData) ??
    parseJsonObject(giftInfo.attachData) ??
    {};
  return (
    str(extension.text) ||
    str(attachData.text) ||
    str(msg.text) ||
    ""
  );
}

/** 归一一条原生聊天室消息；返回 null 表示过滤丢弃。 */
export function normalizeLiveChatMessage(
  raw: NativeLiveChatMessage,
  liveId?: string,
): LiveDanmakuMessage | null {
  const msg: JsonObject = {
    uuid: raw.uuid,
    kind: raw.kind,
    type: raw.kind,
    attach: raw.attach,
    custom: raw.custom,
    text: raw.text,
    fromNick: raw.fromNick,
    fromAvatar: raw.fromAvatar,
    from: raw.from,
    time: raw.time,
  };
  const extension = parseMessageExtension(msg);
  const messageType = (
    str(extension.messageType) ||
    str(extension.msgType) ||
    str(extension.type)
  ).toUpperCase();

  const expected = liveId ? String(liveId) : "";
  const sourceId = str(extension.sourceId) || str(extension.liveId);
  if (expected && sourceId && sourceId !== expected) return null;

  if (messageType === "INFORM_PULL_STREAM") {
    return { kind: "system", text: "", nick: "", userId: "", liveRestream: true };
  }
  if (COHOST_SILENT_TYPES.has(messageType)) return null;
  if (messageType === "CLOSELIVE") {
    return { kind: "system", text: "直播已结束", nick: "", userId: "", liveEnd: true };
  }
  if (messageType === "DISABLE_SPEAK") {
    const notice = extractDisableNotice(extension);
    const text =
      notice.op === 2
        ? "你已被拉黑"
        : notice.op === 3
          ? "你已经被踢出直播间"
          : "你已被禁言";
    return { kind: "system", text, nick: "", userId: "", disableSpeak: notice };
  }
  if (messageType === "LIVEUPDATE") {
    const rankUsers = extractRankUsers(extension);
    const stats = extractLiveUpdateStats(extension);
    if (
      rankUsers.length === 0 &&
      stats.online === undefined &&
      stats.allMoney === undefined
    ) {
      return null;
    }
    return {
      kind: "rank",
      text: "",
      nick: "",
      userId: "",
      rankUsers,
      liveOnline: stats.online,
      liveAllMoney: stats.allMoney,
    };
  }

  const intoDescribe = str(extension.liveIntoPromptDescribe);
  if (intoDescribe) {
    const intoUser = extractUser(msg, extension);
    return {
      kind: "system",
      text: intoDescribe,
      nick: intoUser.nick,
      userId: intoUser.userId,
      level: intoUser.level || undefined,
      avatar: intoUser.avatar || undefined,
    };
  }

  const user = extractUser(msg, extension);
  const hasGiftPayload = !!(
    extension.giftInfo ||
    extension.presentInfo ||
    extension.present ||
    extension.gift
  );
  const isGift =
    !messageType.startsWith(BARRAGE_PREFIX) &&
    (GIFT_PREFIXES.some((prefix) => messageType.startsWith(prefix)) ||
      hasGiftPayload);
  if (isGift) {
    const gift = extractGift(extension);
    return {
      kind: "gift",
      text: `赠送 ${gift.num} × 「${gift.name}」🎁`,
      nick: user.nick || "用户",
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
    };
  }

  if (messageType.startsWith(BARRAGE_NOTIFY_PREFIX)) {
    const text = stripHtmlText(extractBarrageText(msg, extension));
    if (!text) return null;
    return {
      kind: "system",
      text,
      nick: "",
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
    };
  }

  const isBarrage =
    messageType.startsWith(BARRAGE_PREFIX) ||
    raw.kind === "text" ||
    !messageType;
  if (isBarrage) {
    const text = extractBarrageText(msg, extension);
    if (!text) return null;
    return {
      kind: "barrage",
      text,
      nick: user.nick,
      userId: user.userId,
      uuid: str(raw.uuid) || undefined,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
    };
  }

  const fallbackText = extractBarrageText(msg, extension);
  if (!fallbackText) return null;
  return {
    kind: "system",
    text: fallbackText,
    nick: user.nick,
    userId: user.userId,
    level: user.level || undefined,
    avatar: user.avatar || undefined,
  };
}

export interface LiveSelfEchoClaim {
  uuid: string;
  userId: string;
  text: string;
}

/** 只认「同一 uuid」或「正文相同且双方 userId 相同」，避免误吞别人同文弹幕。 */
export function isLiveSelfEcho(
  message: { text: string; userId?: string; uuid?: string },
  claim: LiveSelfEchoClaim,
): boolean {
  const messageUuid = strLoose(message.uuid);
  if (claim.uuid && messageUuid && claim.uuid === messageUuid) return true;
  if (message.text !== claim.text) return false;
  return !!claim.userId && claim.userId === strLoose(message.userId);
}

export interface LiveDanmakuEmote {
  url: string;
  width: number;
  height: number;
}

export type LiveDanmakuEmoteMap = Record<string, LiveDanmakuEmote>;

/** 一条弹幕最多替换的表情数，超出部分按原文本显示（防刷屏）。 */
export const DANMAKU_EMOTE_LIMIT = 9;

export type DanmakuSegment =
  | { type: "text"; text: string }
  | { type: "emote"; text: string; url: string; width: number; height: number };

/** 按表情表把弹幕文本切成文本 / 表情片段（长名优先，下标扫描）。 */
export function splitDanmakuContent(
  content: string,
  emots?: LiveDanmakuEmoteMap,
  limit: number = DANMAKU_EMOTE_LIMIT,
): DanmakuSegment[] {
  if (!content) return [];
  if (!emots) return [{ type: "text", text: content }];
  const names = Object.keys(emots).sort((a, b) => b.length - a.length);
  if (names.length === 0) return [{ type: "text", text: content }];
  const heads = new Set(names.map((name) => name.charAt(0)));
  const segments: DanmakuSegment[] = [];
  let cursor = 0;
  let index = 0;
  let matched = 0;
  while (index < content.length) {
    const name = matched < limit && heads.has(content.charAt(index))
      ? names.find((candidate) => content.startsWith(candidate, index))
      : undefined;
    const emote = name ? emots[name] : undefined;
    if (name && emote) {
      if (index > cursor) segments.push({ type: "text", text: content.slice(cursor, index) });
      segments.push({ type: "emote", text: name, url: emote.url, width: emote.width, height: emote.height });
      matched += 1;
      index += name.length;
      cursor = index;
      continue;
    }
    index += 1;
  }
  if (cursor < content.length) segments.push({ type: "text", text: content.slice(cursor) });
  return segments;
}

export interface LiveBubble {
  id: string;
  kind: "barrage" | "gift" | "system";
  text: string;
  nick: string;
  userId: string;
  level?: number;
  avatar?: string;
  /** B 站弹幕表情表（占位符 -> 图片）；口袋消息不带。 */
  emots?: LiveDanmakuEmoteMap;
  expiresAt: number;
}

export function liveBubbleFromMessage(
  message: LiveDanmakuMessage,
  now: number,
  fallbackId = "",
): LiveBubble | null {
  if (
    (message.kind !== "barrage" &&
      message.kind !== "gift" &&
      message.kind !== "system") ||
    !message.text
  ) {
    return null;
  }
  const ttl =
    message.kind === "barrage"
      ? LIVE_BARRAGE_TTL_MS
      : message.kind === "gift"
        ? LIVE_GIFT_TTL_MS
        : LIVE_SYSTEM_TTL_MS;
  return {
    id: message.uuid || `${fallbackId}-${now}-${Math.floor(Math.random() * 1e9)}`,
    kind: message.kind,
    text: message.text,
    nick: message.nick,
    userId: message.userId,
    level: message.level,
    avatar: message.avatar,
    expiresAt: now + ttl,
  };
}

export function appendLiveBubble(
  bubbles: readonly LiveBubble[],
  bubble: LiveBubble,
): LiveBubble[] {
  if (bubbles.some((entry) => entry.id === bubble.id)) return bubbles.slice();
  const next = [...bubbles, bubble];
  const cutoff = next.length - 30;
  return cutoff > 0 ? next.slice(cutoff) : next;
}

export function activeLiveBubbles(
  bubbles: readonly LiveBubble[],
  now: number,
  limit = LIVE_DANMAKU_MAX_VISIBLE,
): LiveBubble[] {
  const active = bubbles.filter((bubble) => bubble.expiresAt > now);
  return active.slice(-Math.max(0, limit));
}

export function formatLiveMoney(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  const rounded = Math.floor(value);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export type LiveDanmakuPlacement = "video" | "left";

export const LIVE_DANMAKU_MIN_LEFT_BAR = 60;
export const LIVE_DANMAKU_CONTROL_CLEARANCE = 58;
export const LIVE_DANMAKU_COMPOSE_CLEARANCE = 102;
export const LIVE_DANMAKU_INSET = 10;
export const LIVE_DANMAKU_FONT_RATIO = 0.033;

export interface LiveDanmakuLayout {
  /** 气泡层距画面左缘的像素 inset；left 布局时固定在浮窗内。 */
  left: number;
  /** 已知宽高比时的气泡层可用宽度；null 表示横向铺满剩余窗口。 */
  width: number | null;
  /** 画面内容区距浮窗左缘的像素 inset；用于 left 布局时延伸到窗口左缘。 */
  videoLeft: number;
  videoWidth: number;
  /** 距画面/窗口边缘的内缩量：直播榜与气泡层共用。 */
  inset: number;
  /** 气泡字号：按画面短边等比缩放，限制在原版窗口/紧凑/全屏档位。 */
  fontSize: number;
  canFloatLeft: boolean;
  floating: boolean;
  bottom: number;
}

/**
 * 原版 useDanmakuLayer 的弹幕安全区：只有画面左侧黑边足够宽（>= 60px）时才允许把气泡层
 * 移到左侧黑边；视频态气泡层限定在真实画面矩形内，未知宽高比时保守地退回窗口内。
 */
export function computeLiveDanmakuLayout(options: {
  windowWidth: number;
  windowHeight: number;
  barHeight: number;
  aspect: number | null;
  placement: LiveDanmakuPlacement;
  composeOpen?: boolean;
  inset?: number;
  /** 控制条可见时的底部避让量；缺省用原版窗口上限近似值。 */
  controlClearance?: number;
  composeClearance?: number;
  controlsVisible?: boolean;
  compact?: boolean;
  fullscreen?: boolean;
}): LiveDanmakuLayout {
  const windowWidth = Math.max(0, Number.isFinite(options.windowWidth) ? options.windowWidth : 0);
  const windowHeight = Math.max(0, Number.isFinite(options.windowHeight) ? options.windowHeight : 0);
  const inset = Math.max(0, options.inset ?? LIVE_DANMAKU_INSET);
  const controlClearance = Math.max(0, options.controlClearance ?? LIVE_DANMAKU_CONTROL_CLEARANCE);
  const composeClearance = Math.max(0, options.composeClearance ?? LIVE_DANMAKU_COMPOSE_CLEARANCE);
  const controlsVisible = options.controlsVisible !== false;
  const bottom = options.composeOpen ? composeClearance : controlsVisible ? controlClearance : inset;
  const videoAreaWidth = windowWidth;
  const videoAreaHeight = Math.max(0, windowHeight - Math.max(0, options.barHeight));
  const aspect = options.aspect !== null && Number.isFinite(options.aspect) && options.aspect > 0
    ? options.aspect
    : null;
  const compact = options.compact === true || windowWidth < 420;
  const [minFont, maxFont] = compact ? [10, 14] : options.fullscreen ? [12, 18] : [12, 14];
  const defaultFontSize = Math.min(maxFont, Math.max(minFont, minFont));
  if (aspect === null || videoAreaWidth <= 0 || videoAreaHeight <= 0) {
    return {
      left: inset,
      width: null,
      videoLeft: 0,
      videoWidth: videoAreaWidth,
      inset,
      fontSize: defaultFontSize,
      canFloatLeft: false,
      floating: false,
      bottom,
    };
  }
  const fitWidth = Math.min(videoAreaWidth, videoAreaHeight * aspect);
  const fitHeight = Math.min(videoAreaHeight, fitWidth / aspect);
  const videoLeft = Math.max(0, (videoAreaWidth - fitWidth) / 2);
  const fontSize = Math.min(maxFont, Math.max(minFont, Math.round(Math.min(fitWidth, fitHeight) * LIVE_DANMAKU_FONT_RATIO)));
  const canFloatLeft = videoLeft >= LIVE_DANMAKU_MIN_LEFT_BAR;
  const floating = options.placement === "left" && canFloatLeft;
  if (floating) {
    return {
      left: inset,
      width: Math.max(0, windowWidth - 2 * inset),
      videoLeft,
      videoWidth: fitWidth,
      inset,
      fontSize,
      canFloatLeft,
      floating,
      bottom,
    };
  }
  const left = videoLeft + inset;
  const right = videoLeft + fitWidth - inset;
  return {
    left,
    width: Math.max(0, right - left),
    videoLeft,
    videoWidth: fitWidth,
    inset,
    fontSize,
    canFloatLeft,
    floating,
    bottom,
  };
}
