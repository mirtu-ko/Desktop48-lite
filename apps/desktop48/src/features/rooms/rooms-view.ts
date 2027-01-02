/** Pure helpers shared by the real room preview and its model tests. */

import { zhNicknameSortKey } from "../../shared/lib/pinyin-order";

export interface RoomMessageLike {
  id: string;
  msgTimeMs: number;
}

/** Every message kind that can join a compact run from the same sender. */
const ROOM_COMPACT_KINDS = new Set(["text", "image", "audio", "video"]);
export const ROOM_TIME_GAP_MS = 5 * 60 * 1000;
export const ROOM_COMPACT_GAP_MS = 2 * 60 * 1000;

export interface RoomTimelineMessageLike extends RoomMessageLike {
  kind: string;
  userId: string;
  nick: string;
  isMember: boolean;
}

export interface RoomTimelineRow<T extends RoomTimelineMessageLike> {
  message: T;
  divider: string;
  compact: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dayKeyOf(date: Date): number {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function roomDayLabel(date: Date, now: Date): string {
  const key = dayKeyOf(date);
  const today = dayKeyOf(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === today) return "今天";
  if (key === dayKeyOf(yesterday)) return "昨天";
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * Add time dividers and same-sender compact markers to messages in display order
 * (oldest first). Mirrors the original room timeline: a new day shows a date pill,
 * gaps over five minutes show HH:mm, and consecutive ordinary messages from the
 * same sender within two minutes hide the repeated avatar/name row.
 */
export function roomTimeline<T extends RoomTimelineMessageLike>(
  chronological: readonly T[],
  now: Date = new Date(),
  unreadBeforeId = "",
): RoomTimelineRow<T>[] {
  const rows: RoomTimelineRow<T>[] = [];
  let previousTime = 0;
  let previousDay = 0;
  for (let index = 0; index < chronological.length; index += 1) {
    const message = chronological[index];
    let divider = "";
    let compact = false;
    if (Number.isFinite(message.msgTimeMs) && message.msgTimeMs > 0) {
      const date = new Date(message.msgTimeMs);
      if (!Number.isNaN(date.getTime())) {
        const day = dayKeyOf(date);
        if (previousTime === 0 || day !== previousDay) {
          divider = roomDayLabel(date, now);
        } else if (message.msgTimeMs - previousTime > ROOM_TIME_GAP_MS) {
          divider = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
        }
        previousTime = message.msgTimeMs;
        previousDay = day;
      }
    }
    if (divider === "" && index > 0 && message.id !== unreadBeforeId) {
      const previous = chronological[index - 1];
      const gap = message.msgTimeMs - previous.msgTimeMs;
      const sameSender =
        message.userId !== "" && previous.userId !== ""
          ? message.userId === previous.userId
          : message.nick !== "" && message.nick === previous.nick;
      compact =
        ROOM_COMPACT_KINDS.has(message.kind) &&
        ROOM_COMPACT_KINDS.has(previous.kind) &&
        message.isMember === previous.isMember &&
        sameSender &&
        gap >= 0 &&
        gap <= ROOM_COMPACT_GAP_MS;
    }
    rows.push({ message, divider, compact });
  }
  return rows;
}

export const ROOM_LONG_TEXT_LIMIT = 180;

/** Collapse very long text messages until the reader expands them. */
export function roomTextPreview(text: string, expanded: boolean, limit = ROOM_LONG_TEXT_LIMIT): string {
  if (expanded) return text;
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit).join("")}…`;
}

/** Plain text worth putting on the system clipboard, or empty for media cards. */
export function roomCopyText(message: { kind: string; text: string }): string {
  return message.kind === "text" ? message.text.trim() : "";
}

/** Role pill copy: the room owner, another member, or nothing for visitors. */
export function roomRoleLabel(
  message: { isMember: boolean; userId?: string },
  ownerUserId?: string | number,
): string {
  if (!message.isMember) return "";
  const owner = ownerUserId === undefined ? "" : String(ownerUserId);
  return owner !== "" && message.userId === owner ? "房主" : "成员";
}

/** Merge newly polled QChat messages into the visible list, newest first, by id. */
export function mergeRealtimeMessages<T extends RoomMessageLike>(
  existing: readonly T[],
  incoming: readonly T[],
): { messages: T[]; fresh: number } {
  const ids = new Set(existing.map((message) => message.id));
  const fresh: T[] = [];
  for (const message of incoming) {
    if (!message.id || ids.has(message.id)) continue;
    ids.add(message.id);
    fresh.push(message);
  }
  if (fresh.length === 0) return { messages: [...existing], fresh: 0 };
  return {
    messages: [...fresh, ...existing].sort((a, b) => b.msgTimeMs - a.msgTimeMs),
    fresh: fresh.length,
  };
}

/** Resolve the saved `messageFontSize` value to room body text pixels. */
export function roomMessageFontSize(value: string | undefined): number {
  if (value === "compact") return 12;
  if (value === "large") return 15;
  return 13;
}

export type RoomSendGuard = {
  loggedIn: boolean;
  realtimeConnected: boolean;
  sending: boolean;
  text: string;
};

/** Return a user-facing reason the send button is unavailable, or "" when it can send. */
export function roomSendDisabledReason(state: RoomSendGuard): string {
  if (!state.loggedIn) return "请先登录 Pocket 账号";
  if (!state.realtimeConnected) return "先开启上方 QChat 实时连接，再手动发送";
  if (state.sending) return "正在发送，请稍候";
  if (state.text.trim() === "") return "请输入消息内容";
  return "";
}

/** A quoted message captured by the composer for the next explicit reply. */
export type RoomReplyTarget = {
  msgIdClient: string;
  senderName: string;
  text: string;
  giftName: string;
  giftCount: number;
};

export type RoomDraft = {
  text: string;
  reply: RoomReplyTarget | null;
};

export type RoomReplyMessageLike = {
  id: string;
  msgIdClient: string;
  kind: string;
  text: string;
  nick: string;
  giftName?: string;
  giftCount?: number;
};

const REPLY_PLACEHOLDERS = new Set([
  "[图片消息]",
  "[语音消息]",
  "[视频消息]",
  "[回复消息]",
  "[语音回复消息]",
  "[翻牌回复]",
  "[直播分享]",
  "[礼物]",
  "[投票]",
  "[禁言通知]",
  "[房间聊天已关闭]",
  "[未识别的表情]",
  "[新消息]",
]);

/** 是否归一化生成的占位文案（不是用户原文，不参与复制 / 引用）。 */
export function isRoomPlaceholderText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "" || REPLY_PLACEHOLDERS.has(trimmed);
}

/** Build a reply target only when the message can be quoted safely by id. */
export function roomReplyTargetFromMessage(message: RoomReplyMessageLike): RoomReplyTarget | null {
  const msgIdClient = message.msgIdClient.trim();
  if (msgIdClient === "") return null;
  if (!["text", "reply", "gift"].includes(message.kind)) return null;
  const text = message.text.trim();
  if (text === "" || REPLY_PLACEHOLDERS.has(text)) return null;
  const isGift = message.kind === "gift";
  return {
    msgIdClient,
    senderName: message.nick.trim() || "用户",
    text,
    giftName: isGift ? (message.giftName || "").trim() : "",
    giftCount: isGift ? Math.max(1, Math.floor(message.giftCount || 1)) : 0,
  };
}

export function canReplyToRoomMessage(message: RoomReplyMessageLike): boolean {
  return roomReplyTargetFromMessage(message) !== null;
}

/** Short single-line quote preview for the composer strip. */
export function roomReplyExcerpt(text: string, maxChars = 42): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : chars.join("");
}

export function roomDraftKey(accountKey: string, channelId: string): string {
  return `${accountKey.trim()}\n${channelId.trim()}`;
}

export function readRoomDraft(drafts: ReadonlyMap<string, RoomDraft>, key: string): RoomDraft {
  const draft = drafts.get(key);
  return { text: draft?.text ?? "", reply: draft?.reply ?? null };
}

export function writeRoomDraft(drafts: Map<string, RoomDraft>, key: string, draft: RoomDraft): void {
  if (draft.text === "" && draft.reply === null) {
    drafts.delete(key);
    return;
  }
  drafts.set(key, { text: draft.text, reply: draft.reply });
}

/** 未读角标封顶条数（与后端一页消息条数一致）。 */
export const ROOM_UNREAD_LIMIT = 50;

/** 未读数字文案：触顶即「至少这么多」，收敛为 50+。 */
export function unreadBadgeText(count: number): string {
  return count >= ROOM_UNREAD_LIMIT ? `${ROOM_UNREAD_LIMIT}+` : String(Math.max(0, count));
}

/** Dock 房间角标：超过 99 显示 99+。 */
export function dockUnreadText(count: number): string {
  return count > 99 ? "99+" : String(Math.max(0, count));
}

/** 全部房间未读总数。 */
export function unreadTotal(batch: { rooms: readonly { count: number }[] }): number {
  return batch.rooms.reduce((sum, room) => sum + Math.max(0, room.count), 0);
}

/** 某成员主房间未读数；没有未读返回 0。 */
export function unreadCountOf(
  batch: { rooms: readonly { userId: string; count: number }[] },
  userId: number,
): number {
  return batch.rooms.find((room) => room.userId === String(userId))?.count ?? 0;
}

/** 某成员大房间或小房间各自的未读数。 */
export function unreadChannelCountOf(
  batch: { rooms: readonly { userId: string; bigCount: number; smallCount: number }[] },
  userId: number,
  target: "room" | "small",
): number {
  const room = batch.rooms.find((entry) => entry.userId === String(userId));
  if (!room) return 0;
  return target === "small" ? room.smallCount : room.bigCount;
}

/** 某成员主房间未读条目（含频道 id 与最新时间）。 */
export function unreadRoomOf(
  batch: {
    rooms: readonly {
      userId: string;
      channelId: string;
      count: number;
      bigCount: number;
      smallCount: number;
      latestTime: number;
    }[];
  },
  userId: number,
) {
  return batch.rooms.find((room) => room.userId === String(userId));
}

/** 频道最新一条消息预览。 */
export function roomPreviewOf<T extends { channelId: string }>(
  previews: readonly T[],
  channelId: string,
): T | undefined {
  return previews.find((preview) => preview.channelId === channelId);
}

/** 列表预览单行截断。 */
export function roomPreviewText(content: string, limit = 32): string {
  const text = content.replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}…`;
}

/**
 * 未读分割线要落在哪条消息之前（按时间正序的消息列表）。
 * 返回该消息 id；没有新消息或水位为空时返回空串。
 * 优先按 msgIdServer 定位水位那条（水位落在未加载区域时退回按时间比较）。
 */
export function unreadDividerBeforeId(
  chronological: readonly { id: string; msgIdServer: string; msgTimeMs: number }[],
  mark: { msgTime: number; msgIdServer: string } | null,
): string {
  if (!mark) return "";
  const markId = mark.msgIdServer.trim();
  if (markId !== "" && markId !== "0") {
    const index = chronological.findIndex((message) => message.msgIdServer.trim() === markId);
    if (index >= 0) return chronological[index + 1]?.id ?? "";
  }
  const next = chronological.find((message) => message.msgTimeMs > mark.msgTime);
  return next?.id ?? "";
}

/** 分割线与底部胶囊共用的条数文案：非 beyond 用可见条数精确值，beyond 退回快照并封顶。 */
export function unreadShownText(input: { region: number; snapshot: number; beyond: boolean }): string {
  if (input.beyond) return unreadBadgeText(input.snapshot);
  return String(Math.max(0, input.region));
}

/** 小房间门禁（只关心是否阻断及提示文案）。 */
export type SmallRoomGateLike = { kind: string; message: string };

/** 需要解释、本地无法作答的门禁：赠送鸡腿 / 贡献守护；unknown 不当成门禁。 */
export function smallRoomGateNotice<T extends SmallRoomGateLike>(gate: T | null): T | null {
  if (!gate || gate.kind === "question" || gate.kind === "unknown") return null;
  return gate;
}

/** 不可作答门禁的说明：原文已转述，这里只说明本地无从解锁。 */
export function smallRoomGateHint(gate: SmallRoomGateLike | null): string {
  if (gate?.kind === "chicken-leg") {
    return "这是成员给小房间设的赠送门槛，本应用无法代为解锁；条件满足后重新进入即可查看";
  }
  if (gate?.kind === "contribution") {
    return "这是成员给小房间设的贡献 / 守护门槛（服务端只用同一个业务码回，分不出是哪一种），本应用无法代为解锁；条件满足后重新进入即可查看";
  }
  return "当前账号未通过该小房间的准入条件，本应用无法代为解锁";
}

/** 小房间是否被暗号拦着：有暗号问题且本进程尚未解锁。 */
export function smallRoomRequiresAnswer(input: { hasChannel: boolean; hasQuestion: boolean; unlocked: boolean }): boolean {
  return input.hasChannel && input.hasQuestion && !input.unlocked;
}

/**
 * 贴底自愈：镜像里当前房间、当前频道又冒出未读时，是否该再标一次已读。
 * 只在贴底、页面可见、有消息、且不在进房/切频道收尾时成立。
 */
export function shouldAutoMarkSeen(input: {
  unread: number;
  atBottom: boolean;
  pageVisible: boolean;
  hasMessages: boolean;
  entryBusy: boolean;
}): boolean {
  return input.unread > 0
    && input.atBottom
    && input.pageVisible
    && input.hasMessages
    && !input.entryBusy;
}


/** 房间消息轮询间隔：没订 QChat 时 5 秒，QChat 覆盖当前频道时放宽到 30 秒。 */
export const ROOM_MESSAGE_POLL_MS = 5_000;
export const ROOM_MESSAGE_POLL_QCHAT_MS = 30_000;

export function shouldSkipRoomPoll(input: {
  force?: boolean;
  qchatCovered: boolean;
  sinceLastPollMs: number;
}): boolean {
  if (input.force) return false;
  return input.qchatCovered && input.sinceLastPollMs < ROOM_MESSAGE_POLL_QCHAT_MS;
}

/** HH:mm:ss（消息行右侧时刻）。 */
export function roomClockTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** HH:mm（聚合消息左侧 hover 时刻 / 时间分隔）。 */
export function roomCompactClock(ms: number): string {
  return roomClockTime(ms).slice(0, 5);
}

/** MM-DD HH:mm（直播分享卡 / 精华列表时刻）。 */
export function roomShortDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 消息字号三档（与设置页同一配置项，就地可切）。 */
export const ROOM_FONT_TIERS = [
  { value: "compact", label: "紧凑", px: 12 },
  { value: "normal", label: "标准", px: 13 },
  { value: "large", label: "大", px: 15 },
] as const;

export function roomMessageFontLabel(value: string | undefined): string {
  return ROOM_FONT_TIERS.find((tier) => tier.value === value)?.label ?? "标准";
}

export type RoomQuoteTone = "host" | "member" | "gift" | "fan";

export interface RoomQuoteTargetLike {
  kind: string;
  isMember: boolean;
  userId: string;
}

/** 引用块取色：礼物金 > 房主青 / 串门成员粉 > 粉丝紫；查不到原消息保守落到粉丝。 */
export function roomQuoteTone(
  message: { replyIsGift: boolean },
  target: RoomQuoteTargetLike | null | undefined,
  ownerId?: string | number | null,
): RoomQuoteTone {
  if (message.replyIsGift || target?.kind === "gift") return "gift";
  if (target?.isMember) {
    const owner = ownerId === null || ownerId === undefined ? "" : String(ownerId);
    return owner !== "" && target.userId === owner ? "host" : "member";
  }
  return "fan";
}

export type RoomCopyKey = "text" | "image" | "audio" | "video" | "share";

export interface RoomCopyTarget {
  key: RoomCopyKey;
  label: string;
  text: string;
}

const ROOM_COPY_LABELS: Record<RoomCopyKey, string> = {
  text: "复制文字",
  image: "复制图片链接",
  audio: "复制语音链接",
  video: "复制视频链接",
  share: "复制网页链接",
};

/** 一条消息可复制的内容清单：正文优先，媒体直链在后；空数组 = 无可复制内容。 */
export function roomCopyTargets(message: {
  kind: string;
  text: string;
  imageUrl?: string;
  audioUrl?: string;
  videoUrl?: string;
  shareUrl?: string;
}): RoomCopyTarget[] {
  const targets: RoomCopyTarget[] = [];
  if (message.kind !== "gift" && message.kind !== "live" && message.kind !== "share" && !isRoomPlaceholderText(message.text)) {
    targets.push({ key: "text", label: ROOM_COPY_LABELS.text, text: message.text });
  }
  if (message.kind === "share" && message.shareUrl) {
    targets.push({ key: "share", label: "复制网页链接", text: message.shareUrl });
  }
  if (message.imageUrl) targets.push({ key: "image", label: ROOM_COPY_LABELS.image, text: message.imageUrl });
  if (message.audioUrl) targets.push({ key: "audio", label: ROOM_COPY_LABELS.audio, text: message.audioUrl });
  if (message.videoUrl) targets.push({ key: "video", label: ROOM_COPY_LABELS.video, text: message.videoUrl });
  return targets;
}

export function roomCopyPrimary(message: {
  kind: string;
  text: string;
  imageUrl?: string;
  audioUrl?: string;
  videoUrl?: string;
  shareUrl?: string;
}): RoomCopyTarget | null {
  return roomCopyTargets(message)[0] ?? null;
}

/** 直播分享正文 → 纯标题（剥掉归一层加的 [直播分享] 前缀）。 */
export function liveShareTitle(text: string): string {
  return text.replace(/^\[直播分享\]\s*/, "").trim();
}

/** 网页分享正文 → 纯标题（剥掉归一层加的 [分享] 前缀）。 */
export function webShareTitle(text: string): string {
  return text.replace(/^\[分享\]\s*/, "").trim();
}

export type RoomLiveBadgeType = "live" | "radio" | "screen" | "playback";

/** 直播分享卡角标：回放 > 录屏 > 电台 > 直播；在播与否优先于 liveType。 */
export function liveCardBadge(
  message: { liveIsPlayback?: boolean; liveType?: number; liveMode?: number },
  onAir: boolean | null,
): { text: string; type: RoomLiveBadgeType } {
  if (message.liveIsPlayback || onAir === false) return { text: "回放", type: "playback" };
  if (message.liveType === 1) {
    return message.liveMode === 1 ? { text: "录屏", type: "screen" } : { text: "视频", type: "live" };
  }
  if (message.liveType === 2) return { text: "电台", type: "radio" };
  return { text: "视频", type: "live" };
}

export function liveCardHint(
  message: { liveId: string; liveIsPlayback?: boolean; liveType?: number; liveMode?: number },
  onAir: boolean | null,
): string {
  if (!message.liveId) return "这条分享没有可播放的直播或回放";
  const playback = message.liveIsPlayback || onAir !== true;
  return playback ? "在独立播放窗观看回放" : "在独立播放窗进入直播";
}

/** 视频占位尺寸：横屏封宽 280，竖屏封高 360；无尺寸回退 16:9。 */
export function roomVideoBox(message: { videoWidth: number; videoHeight: number }): { width: number; height: number } {
  const width = message.videoWidth > 0 ? message.videoWidth : 0;
  const height = message.videoHeight > 0 ? message.videoHeight : 0;
  if (width <= 0 || height <= 0) return { width: 280, height: 158 };
  if (width >= height) {
    const boxWidth = 280;
    return { width: boxWidth, height: Math.round((boxWidth * height) / width) };
  }
  const boxHeight = 360;
  return { width: Math.round((boxHeight * width) / height), height: boxHeight };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return null;
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function previewGiftSummary(gift: Record<string, unknown> | null): string {
  const name = textValue(gift?.giftName);
  if (!name) return "";
  const count = Number(gift?.giftNum ?? gift?.num ?? 0) || 0;
  return count > 1 ? `[礼物] ${name} x${count}` : `[礼物] ${name}`;
}

function previewFlipInfo(body: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ["flipCardAudioInfo", "flipCardVideoInfo", "filpCardAudioInfo", "filpCardVideoInfo", "flipCardInfo", "filpCardInfo"]) {
    const parsed = asRecord(body[key]);
    if (parsed) return parsed;
  }
  return body;
}

function previewBodyText(body: Record<string, unknown>): string {
  const raw = typeof body.text === "string" ? body.text.trim() : "";
  return raw.replace(/\uFFFC/g, "").trim();
}

/**
 * 左侧房间列表预览：`lastMsgList.msgContent` 与房间消息 bodys 同构，
 * 复用同一套类型分发（回复 / 翻牌带前缀，媒体走占位文案）。
 */
export function roomPreviewFromRawContent(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  const body = asRecord(trimmed);
  if (!body) return trimmed;
  const msgType = textValue(body.messageType).toUpperCase();
  const text = (() => {
    switch (msgType) {
      case "TEXT":
        return previewBodyText(body);
      case "IMAGE":
      case "EXPRESSIMAGE":
        return "[图片消息]";
      case "AUDIO":
        return "[语音消息]";
      case "VIDEO":
        return "[视频消息]";
      case "REPLY":
      case "GIFTREPLY":
      case "AUDIO_REPLY":
      case "AUDIO_GIFT_REPLY": {
        const info = asRecord(body.replyInfo) ?? asRecord(body.giftReplyInfo) ?? body;
        const own = textValue(info?.text);
        if (own) return own;
        return msgType.startsWith("AUDIO") ? "[语音回复消息]" : "[回复消息]";
      }
      case "FLIPCARD":
      case "FLIPCARD_AUDIO":
      case "FLIPCARD_VIDEO": {
        const answer = textValue(previewFlipInfo(body)?.answer);
        return answer && !answer.startsWith("{") ? answer : "[翻牌回复]";
      }
      case "LIVEPUSH":
      case "OPEN_LIVE":
      case "SHARE_LIVE":
      case "SHARE_PLAYBACK":
      case "PLAYBACK_SHARE": {
        const info = asRecord(body.shareInfo) ?? asRecord(body.livePushInfo) ?? body;
        const title = textValue(info?.shareTitle) || textValue(info?.liveTitle) || textValue(info?.title);
        return title ? `[直播分享] ${title}` : "[直播分享]";
      }
      case "PRESENT_NORMAL":
      case "PRESENT_TEXT":
      case "GIFT_TEXT":
      case "GIFT":
      case "GIFTS":
      case "RED_PACKET_2024":
      case "ZHONGQIU_ACTIVITY_LANTERN_FANS": {
        const gift = asRecord(body.giftInfo) ?? body;
        return previewGiftSummary(gift) || "[礼物]";
      }
      case "VOTE":
        return "[投票]";
      case "DISABLE_SPEAK":
        return "[禁言通知]";
      case "CLOSE_ROOM_CHAT":
        return "[房间聊天已关闭]";
      default:
        return previewBodyText(body) || "[新消息]";
    }
  })();
  const replyInfo = asRecord(body.replyInfo) ?? asRecord(body.giftReplyInfo);
  if (replyInfo) {
    const nick = textValue(replyInfo.replyName) || "用户";
    const replyText = textValue(replyInfo.replyText);
    const gift = asRecord(replyInfo.giftInfo);
    const quote = replyText || previewGiftSummary(gift);
    const own = textValue(replyInfo.text) || previewBodyText(body);
    return `[回复 ${nick}] ${own || quote || text}`;
  }
  const flip = previewFlipInfo(body);
  const question = textValue(flip?.question);
  if (question) {
    const answer = textValue(flip?.answer);
    return `[提问 ${question}]${answer && !answer.startsWith("{") ? ` ${answer}` : ""}`;
  }
  return text;
}

export interface RoomSortKey {
  temporary: boolean;
  pinned: boolean;
  closed: boolean;
  live: boolean;
  unread: boolean;
  latestTime: number;
  nickname: string;
}

/** 关闭线索 / 存档频道：与原版 PocketRoomChannel 对齐。 */
export interface RoomClosureChannel {
  channelId: string;
  serverId: string;
}

/** 当前频道 room/info 的复核结论。 */
export type RoomClosureVerdict = "closed" | "open" | "failed";

/** 归属判定输入：左列房间及其当前频道。 */
export interface RoomClosureHintRoom {
  userId: number;
  serverId: string;
  channelId: string;
}

/**
 * 原版 `isRoomClosed`：无留言板，或服务端明确回「已关闭」。
 * `hasMsgBoard === null` 表示字段缺失，不据此推断关闭。
 */
export function isRoomClosed(hasMsgBoard: boolean | null | undefined, errorMessage = ""): boolean {
  return hasMsgBoard === false || errorMessage.includes("关闭");
}

/**
 * 原版 `pickClosureHints`：按 serverId 归属关闭频道线索；
 * 与当前 jump 频道重合的不算（那是房间关闭后 jump 退到的直播频道）。
 */
export function pickClosureHints(
  closedChannels: readonly RoomClosureChannel[],
  rooms: readonly RoomClosureHintRoom[],
): Map<number, RoomClosureChannel> {
  const byServer = new Map<string, RoomClosureChannel>();
  for (const item of closedChannels) {
    if (!item.serverId || !item.channelId) continue;
    if (!byServer.has(item.serverId)) {
      byServer.set(item.serverId, { serverId: item.serverId, channelId: item.channelId });
    }
  }
  const byUser = new Map<number, RoomClosureChannel>();
  for (const room of rooms) {
    const archive = room.serverId ? byServer.get(room.serverId) : undefined;
    if (archive && archive.channelId !== room.channelId) {
      byUser.set(room.userId, archive);
    }
  }
  return byUser;
}

/**
 * 原版 `resolveRoomClosure`：`undefined` 未关闭；`null` 已关闭但无存档频道；
 * 有频道表示已关闭且能读存档。override 是进房实时结论，压过快照与复核结果。
 */
export function resolveRoomClosure(input: {
  archive: RoomClosureChannel | null;
  verdict?: RoomClosureVerdict;
  override?: "open" | "closed";
}): RoomClosureChannel | null | undefined {
  if (input.override === "open") return undefined;
  if (input.override === "closed") return input.archive ?? null;
  if (!input.archive) return undefined;
  if (input.verdict === "closed" || input.verdict === "failed") return input.archive;
  return undefined;
}

/**
 * 复刻原版 `Intl.Collator("zh").compare(nicknameA, nicknameB)` 的拼音顺序。
 * NSH 运行时的 Intl.Collator("zh")/localeCompare 目前是码点序，不能直接沿用。
 */
export function compareRoomNickname(left: string, right: string): number {
  const leftKey = zhNicknameSortKey(left);
  const rightKey = zhNicknameSortKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/** 房间页成员显示名：与原版一致，真名优先，其次艺名，最后兜底「口袋用户 id」。 */
export function roomMemberDisplayName(member: { userId: number; name: string; stageName: string }): string {
  return member.name || member.stageName || `口袋用户 ${member.userId}`;
}

/** 房间关注来源：口袋账号关注 ∪ 本机关注，屏蔽优先。 */
export type RoomFollowSource = "pocket" | "local" | "both";

export function roomFollowSource(
  localFollowed: boolean,
  pocketFollowed: boolean,
  blocked: boolean,
): RoomFollowSource | undefined {
  if (blocked) return undefined;
  if (localFollowed && pocketFollowed) return "both";
  if (pocketFollowed) return "pocket";
  if (localFollowed) return "local";
  return undefined;
}

export function isPocketFollowSource(source: RoomFollowSource | undefined): boolean {
  return source === "pocket" || source === "both";
}

export function isLocalFollowSource(source: RoomFollowSource | undefined): boolean {
  return source === "local" || source === "both";
}

/** 口袋镜像就绪前不显示「本地」标签，避免仅口袋关注房间被短暂误标。 */
export function showRoomLocalBadge(source: RoomFollowSource | undefined, pocketLoaded: boolean): boolean {
  return source === "local" && pocketLoaded;
}

/** 左列七级排序：临时 > 置顶 > 未关闭 > 直播中 > 有未读 > 最新未读时间倒序 > 昵称。 */
export function compareRoomSortKeys(left: RoomSortKey, right: RoomSortKey): number {
  return (
    Number(right.temporary) - Number(left.temporary)
    || Number(right.pinned) - Number(left.pinned)
    || Number(left.closed) - Number(right.closed)
    || Number(right.live) - Number(left.live)
    || Number(right.unread) - Number(left.unread)
    || right.latestTime - left.latestTime
    || compareRoomNickname(left.nickname, right.nickname)
  );
}

export function sortRoomEntries<T>(items: readonly T[], keyOf: (item: T) => RoomSortKey): T[] {
  return items
    .map((item, index) => ({ item, index, key: keyOf(item) }))
    .sort((left, right) => compareRoomSortKeys(left.key, right.key) || left.index - right.index)
    .map((entry) => entry.item);
}

/**
 * 未读快照变化后是否需要重排左列（对齐原版 use-pocket-rooms 的 watch(unreadRooms)）：
 * - 只有「新出现未读的房间」或「已有未读房间的最新未读时刻前移」才把房间浮上来；
 * - 读掉未读 / 只减未读数不让该房间当场下沉，避免用户刚点进房间它就从眼前溜走；
 * - 下一次自然排序（刷新、直播状态刷新、置顶变化、重新进入）再沉下去。
 */
export function shouldResortRoomUnread(
  previousIds: ReadonlySet<number>,
  nextIds: ReadonlySet<number>,
  previousLatest: ReadonlyMap<number, number>,
  nextLatest: ReadonlyMap<number, number>,
): boolean {
  for (const id of nextIds) {
    if (!previousIds.has(id)) return true;
    if ((nextLatest.get(id) ?? 0) > (previousLatest.get(id) ?? 0)) return true;
  }
  return false;
}

export interface RoomTabLike {
  mode: "room" | "small";
  name: string;
  icon: string;
  unread: number;
  locked: boolean;
  closed?: boolean;
}

/** 房间提醒开启摘要：用于左列铃铛标记提示文案；全部未开返回空串。 */
export function roomAlertSummary(
  prefs: { room?: boolean; small?: boolean; live?: boolean } | null | undefined,
): string {
  if (!prefs) return "";
  const parts: string[] = [];
  if (prefs.room) parts.push("大房间消息");
  if (prefs.small) parts.push("小房间消息");
  if (prefs.live) parts.push("开播");
  return parts.length > 0 ? `已开启${parts.join("、")}通知` : "";
}

/** 头部频道页签：大房间恒在；小房间发现后追加，带各自未读、暗号锁与关闭态。 */
export function buildRoomTabs(input: {
  roomName: string;
  roomIcon: string;
  bigUnread: number;
  roomClosed?: boolean;
  small?: { name: string; icon: string; unread: number; locked: boolean; closed?: boolean } | null;
}): RoomTabLike[] {
  const tabs: RoomTabLike[] = [
    {
      mode: "room",
      name: input.roomName || "房间",
      icon: input.roomIcon,
      unread: input.bigUnread,
      locked: false,
      ...(input.roomClosed ? { closed: true } : {}),
    },
  ];
  if (input.small) {
    tabs.push({
      mode: "small",
      name: input.small.name || "小房间",
      icon: input.small.icon,
      unread: input.small.unread,
      locked: input.small.locked,
      ...(input.small.closed ? { closed: true } : {}),
    });
  }
  return tabs;
}

/** 未读分割线在时间正序消息列表里的下标；-1 = 不画。 */
export function unreadDividerIndex(
  chronological: readonly { id: string; msgIdServer: string; msgTimeMs: number }[],
  mark: { msgTime: number; msgIdServer: string } | null,
): number {
  if (!mark) return -1;
  const markId = mark.msgIdServer.trim();
  if (markId !== "" && markId !== "0") {
    const index = chronological.findIndex((message) => message.msgIdServer.trim() === markId);
    if (index >= 0) return index + 1 < chronological.length ? index + 1 : -1;
  }
  return chronological.findIndex((message) => message.msgTimeMs > mark.msgTime);
}

/** 新消息到达高亮：只认追加，旧尾条仍原样在列表里时它之后才算新到。 */
export function arrivalIdsAfter(
  prevTailId: string | null,
  list: readonly { id: string }[],
  options: { replaced: boolean; atBottom: boolean },
): string[] {
  if (!prevTailId || options.replaced || !options.atBottom) return [];
  const index = list.findIndex((item) => item.id === prevTailId);
  if (index < 0) return [];
  return list.slice(index + 1).map((item) => item.id);
}


/** 向上翻历史的触发距离：滚动到距顶部小于该值才请求上一页。 */
export const ROOM_HISTORY_TRIGGER_DISTANCE = 60;
/** 一次加载完成后，需离开顶部超过该距离才重新允许触发，避免惯性/回弹连续翻页。 */
export const ROOM_HISTORY_REARM_DISTANCE = 120;
/** 两次向上翻页请求之间的最小冷却时间（毫秒）。 */
export const ROOM_HISTORY_LOAD_COOLDOWN_MS = 500;

export interface RoomHistoryScrollGate {
  offsetY: number;
  armed: boolean;
  loading: boolean;
  exhausted: boolean;
  ready: boolean;
  locked: boolean;
  now: number;
  lastLoadFinishedAt: number;
}

/** 是否重新进入顶部触发区：必须先离开顶部足够距离再回来。 */
export function shouldRearmRoomHistory(offsetY: number): boolean {
  return offsetY > ROOM_HISTORY_REARM_DISTANCE;
}

/** 单次触发闸门：armed 在每次加载开始时消费，配合距顶阈值与冷却避免滚动回弹连发。 */
export function shouldTriggerRoomHistoryLoad(gate: RoomHistoryScrollGate): boolean {
  if (!gate.ready || gate.locked || gate.loading || gate.exhausted || !gate.armed) return false;
  if (gate.offsetY >= ROOM_HISTORY_TRIGGER_DISTANCE) return false;
  return gate.now - gate.lastLoadFinishedAt >= ROOM_HISTORY_LOAD_COOLDOWN_MS;
}

/**
 * 计算向上翻页插入旧消息后的滚动位置：保持用户在旧内容中的视觉位置不变。
 * 旧内容整体下移了 contentHeight 增量，因此滚动偏移也需要同步增加；内容未增长时返回 null。
 */
export function roomHistoryAnchoredOffset(previousOffsetY: number, previousContentHeight: number, nextContentHeight: number): number | null {
  const delta = nextContentHeight - previousContentHeight;
  if (!(delta > 0.5)) return null;
  return Math.max(0, Math.max(0, previousOffsetY) + delta);
}

/** 房间历史可查归档起点（与原版一致：2022-04-01 之前不提供按日期查询）。 */
export const ROOM_ARCHIVE_START = "2022-04-01";

export type RoomDateInput = Date | number | string | null | undefined;

function roomDateDayRange(input: RoomDateInput): { start: number; end: number } | null {
  let date: Date | null = null;
  if (input instanceof Date) {
    date = new Date(input.getTime());
  } else if (typeof input === "number") {
    date = new Date(input);
  } else if (typeof input === "string") {
    const text = input.trim();
    if (!text) return null;
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(text);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const parsed = new Date(year, month - 1, day);
      if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) return null;
      date = parsed;
    } else {
      const parsed = new Date(text);
      if (Number.isNaN(parsed.getTime())) return null;
      date = parsed;
    }
  }
  if (!date || Number.isNaN(date.getTime())) return null;
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  return { start, end };
}

export function roomLocalDateString(input: RoomDateInput): string {
  const range = roomDateDayRange(input);
  if (!range) return "";
  const date = new Date(range.start);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 所选日期 → nextTime 游标：次日 00:00（本地），今天/未来钳到 now。 */
export function dateToNextTime(date: RoomDateInput, now = Date.now()): number {
  const range = roomDateDayRange(date);
  if (!range) return 0;
  const upper = Number.isFinite(now) && now > 0 ? Math.min(range.end, now) : range.end;
  return upper > 0 ? upper : 0;
}

/** 入团日与归档起点取较晚者；缺失、无效或晚于今天则回落到归档起点。 */
export function resolveRoomArchiveStart(joinTime: string | null | undefined, now = Date.now()): string {
  const joined = roomDateDayRange(joinTime);
  const floor = roomDateDayRange(ROOM_ARCHIVE_START);
  if (!joined || !floor) return ROOM_ARCHIVE_START;
  const today = Number.isFinite(now) && now > 0
    ? roomDateDayRange(now)?.start ?? Number.POSITIVE_INFINITY
    : Number.POSITIVE_INFINITY;
  if (joined.start < floor.start || joined.start > today) return ROOM_ARCHIVE_START;
  return roomLocalDateString(joined.start);
}

export function isRoomDateQueryable(date: RoomDateInput, now = Date.now(), from = ROOM_ARCHIVE_START): boolean {
  const range = roomDateDayRange(date);
  if (!range) return false;
  const floor = roomDateDayRange(from)?.start ?? roomDateDayRange(ROOM_ARCHIVE_START)?.start ?? 0;
  const today = Number.isFinite(now) && now > 0
    ? roomDateDayRange(now)?.start ?? Number.POSITIVE_INFINITY
    : Number.POSITIVE_INFINITY;
  return range.start >= floor && range.start <= today;
}

export function hasRoomMessageOnDay(messages: readonly { msgTimeMs: number }[], date: RoomDateInput): boolean {
  const range = roomDateDayRange(date);
  if (!range) return false;
  return messages.some((item) => item.msgTimeMs >= range.start && item.msgTimeMs < range.end);
}

/** 合并两页：按 id 去重后按 msgTime 正序（旧在上、新在下）。 */
export function mergeRoomMessagePages<T extends RoomMessageLike>(existing: readonly T[], incoming: readonly T[]): T[] {
  const merged = new Map<string, T>();
  for (const item of [...existing, ...incoming]) {
    if (!merged.has(item.id)) merged.set(item.id, item);
  }
  return [...merged.values()].sort((a, b) => a.msgTimeMs - b.msgTimeMs);
}

export function nextRoomPageCursor(requested: number, responded: number): number {
  return responded > 0 && responded < requested ? responded : 0;
}

export function classifyRoomDateError(error: unknown): { empty: boolean; message: string } {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = raw.split("Error: ").pop()?.trim() || "读取消息失败";
  return { empty: message.includes("系统处理异常"), message };
}

export interface RoomDateChannelLike {
  channelId: string;
  serverId: string;
}

function usableRoomDateChannel(channel: RoomDateChannelLike | null | undefined): RoomDateChannelLike | null {
  if (!channel) return null;
  const channelId = (channel.channelId || "").trim();
  const serverId = (channel.serverId || "").trim();
  return channelId && serverId ? { channelId, serverId } : null;
}

/** 按日期查看的频道：关闭态只认历史存档频道，否则按当前视图取小房间 / 大房间。 */
export function resolveRoomDateChannel(input: {
  closed: boolean;
  archive: RoomDateChannelLike | null | undefined;
  viewMode: "room" | "small";
  small: RoomDateChannelLike | null | undefined;
  room: RoomDateChannelLike | null | undefined;
}): RoomDateChannelLike | null {
  if (input.closed) return usableRoomDateChannel(input.archive);
  return usableRoomDateChannel(input.viewMode === "small" ? input.small : input.room);
}

export function roomDateFullTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 原版 canDeleteMessage：只能删自己发送、带回包 msgIdClient 且有有效时间的消息。 */
export function canDeleteRoomMessage(
  message: { userId: string; msgIdClient: string; msgTimeMs: number },
  accountUserId: string,
): boolean {
  const owner = accountUserId.trim();
  if (!owner || message.userId !== owner) return false;
  return message.msgIdClient.trim() !== "" && message.msgTimeMs > 0;
}

export function roomAlbumDownloadSummary(result: {
  downloaded: number;
  skipped: number;
  failed: number;
}): { text: string; tone: "success" | "warning" | "info" } {
  const parts = [`已下载 ${result.downloaded} 张`];
  if (result.skipped > 0) parts.push(`过滤小图 ${result.skipped} 张`);
  if (result.failed > 0) parts.push(`失败 ${result.failed} 张`);
  return {
    text: parts.join("，"),
    tone: result.failed > 0 ? "warning" : result.downloaded > 0 ? "success" : "info",
  };
}
