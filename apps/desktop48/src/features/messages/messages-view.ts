/**
 * 私信（消息盒）字段归一：把服务端下发的原始 JSON 翻译成界面能直接渲染的形状。
 *
 * 归一规则放在渲染层（与旧 Tauri 版 `utils/pocket-direct-message.ts` 保持一字不差）：
 * 载体判定（语音条 / 视频面）和占位文案跟着界面走。唯一的硬约束是**不要按扩展名猜翻牌载体**
 * ——翻牌回答的 `answerType` 才是权威，CDN 会给签名路径或错扩展名。
 * 1 文字 / 2 语音 / 3 视频，与口袋 7.1.44 的 BoxQaIncomingMediaMsgVH 一致。
 */

export interface PocketConversation {
  id: string;
  targetUserId: string;
  name: string;
  avatar: string;
  preview: string;
  /** 毫秒时间戳（服务端给什么就用什么，渲染层只做展示） */
  timestamp: number;
  unreadCount: number;
}

export interface PocketMessageAudio {
  url: string;
  duration: number;
}

export interface PocketMessageVideo {
  url: string;
  poster?: string;
}

export interface PocketDirectMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderIsClub: boolean;
  text: string;
  image: string;
  audio?: PocketMessageAudio;
  video?: PocketMessageVideo;
  timestamp: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function natural(value: unknown): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function mediaRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  return isRecord(value) ? value : undefined;
}

/** 消息 ID 归一：0 / '0' 与缺失一律视为「无 id」（空串）。 */
export function toMessageId(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? String(value) : "";
  const raw = typeof value === "string" ? value.trim() : "";
  return raw && raw !== "0" ? raw : "";
}

/**
 * 媒体域名白名单：口径与旧版主进程 `net/allowed-hosts.ts` 一致。
 * 渲染层直接把这些 URL 塞进 `<img>` / `<audio>`，放行任意域名等于给私信正文一个外链加载器。
 */
const ALLOWED_HOSTS = ["pocketapi.48.cn", "www.cgt48.com", "b50.ckg48.com", "live.48.cn"];
const ALLOWED_SUFFIXES = [".48.cn", ".snh48.com", ".yunxinsvr.com"];

function isAllowedUrl(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return ALLOWED_HOSTS.includes(host) || ALLOWED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** 媒体地址归一：`[语音](https://…)` 这类 markdown 外壳剥掉，相对路径挂到对应 CDN。 */
function mediaUrl(value: unknown, base = "https://mp4.48.cn"): URL | undefined {
  const raw = text(value).trim();
  const path = /^\[[^\]]+\]\((https?:\/\/\S+)\)$/i.exec(raw)?.[1] ?? raw;
  if (!path) return;
  try {
    const url = new URL(path, base);
    return isAllowedUrl(url) ? url : undefined;
  } catch {
    return;
  }
}

const FLIP_ANSWER_AUDIO = 2;
const FLIP_ANSWER_VIDEO = 3;

const audioExtension = /\.(?:aac|m4a|mp3|wav|ogg|opus|amr|flac)$/i;
const videoExtension = /\.(?:mp4|mov|m4v|webm)$/i;

function messageAudio(
  value: Record<string, unknown> | undefined,
  typed = false,
): PocketMessageAudio | undefined {
  const url = mediaUrl(value?.url);
  if (!url) return;
  const duration = natural(value?.duration);
  // 会话摘要没有媒体类型，部分聊天正文也只带序列化的媒体对象：没时长 + 非音频扩展名就甭当语音。
  if (!typed && (!(duration || natural(value?.size)) || !audioExtension.test(url.pathname))) return;
  return { url: url.href, duration };
}

function messageVideo(
  value: Record<string, unknown> | undefined,
  typed = false,
): PocketMessageVideo | undefined {
  if (!value) return;
  const url =
    mediaUrl(value.videoUrl) ??
    mediaUrl(value.url) ??
    mediaUrl(value.mp4Url) ??
    mediaUrl(value.playUrl) ??
    mediaUrl(value.videoPath) ??
    mediaUrl(value.path);
  if (!url || audioExtension.test(url.pathname)) return;
  if (!typed && natural(value.answerType) !== FLIP_ANSWER_VIDEO && !videoExtension.test(url.pathname)) {
    return;
  }
  const poster = mediaUrl(
    value.previewImg || value.coverUrl || value.cover || value.poster,
    "https://source.48.cn",
  );
  return { url: url.href, ...(poster && { poster: poster.href }) };
}

/** 会话列表项归一；`newestMessage` 可能是文本、序列化媒体对象或空。 */
export function toConversation(entry: Record<string, unknown>): PocketConversation | null {
  const user = isRecord(entry.user) ? entry.user : {};
  const club = isRecord(entry.club) ? entry.club : {};
  const targetUserId = toMessageId(user.userId);
  const id = toMessageId(entry.conversationId) || targetUserId || toMessageId(club.clubId);
  if (!id) return null;
  const media = mediaRecord(entry.newestMessage);
  let preview = text(entry.newestMessage);
  if (messageAudio(media)) preview = "[语音消息]";
  else if (messageVideo(media)) preview = "[视频消息]";
  return {
    id,
    targetUserId,
    name: text(club.clubName) || text(user.nickname) || text(user.nickName) || "未知会话",
    avatar: text(club.clubAvatar) || text(user.avatar),
    preview,
    timestamp: natural(entry.newestMessagetime),
    unreadCount: natural(entry.noreadNum),
  };
}

/** 单条私信归一；解析不出任何内容时给占位文案而不是空气泡。 */
export function toDirectMessage(entry: Record<string, unknown>): PocketDirectMessage | null {
  const id = toMessageId(entry.messageId);
  if (!id) return null;
  const user = isRecord(entry.user) ? entry.user : null;
  const club = !user && isRecord(entry.club) ? entry.club : null;
  const content = isRecord(entry.content) ? entry.content : {};
  const type = entry.messageType;
  const image = type === "IMAGE" ? text(content.image) : "";
  const flipLabel =
    type === "FLIPCARD_QUESTION" ? "翻牌提问" : type === "FLIPCARD_ANSWER" ? "翻牌回答" : "";
  const flipAnswer = type === "FLIPCARD_ANSWER";
  const answerType = natural(content.answerType);
  const typedAudio = type === "AUDIO" || (flipAnswer && answerType === FLIP_ANSWER_AUDIO);
  const typedVideo = type === "VIDEO" || (flipAnswer && answerType === FLIP_ANSWER_VIDEO);
  const media = mediaRecord(content.text);
  const audio =
    image || typedVideo
      ? undefined
      : (messageAudio(media, typedAudio) ?? (typedAudio ? messageAudio(content, true) : undefined));
  const video =
    image || audio || typedAudio
      ? undefined
      : (messageVideo(media, typedVideo) ??
        messageVideo(mediaRecord(content.videoInfo), true) ??
        messageVideo(content, typedVideo));

  let body = text(content.text);
  if (audio || (video && media)) body = "";
  else if (!body && !image && !video) body = "[消息内容不可预览]";
  if (type === "AUDIO" && !audio) body = "[语音消息不可播放]";
  if (type === "VIDEO" && !video) body = "[视频消息不可播放]";
  if (flipLabel && (answerType > 1 || video || audio)) {
    // 回答的载体由 answerType 声明：解析不出附件时补「不可播放」，提问没这条约定，按解析结果命名。
    const declared =
      !flipAnswer
        ? ""
        : answerType === FLIP_ANSWER_AUDIO
          ? "语音"
          : answerType === FLIP_ANSWER_VIDEO
            ? "视频"
            : "";
    const kind = video ? "视频" : audio ? "语音" : declared || "媒体";
    body = `[${flipLabel}·${kind}${audio || video || !declared ? "" : "不可播放"}]`;
  }
  return {
    id,
    senderId: toMessageId(user ? user.userId : club ? club.clubId : entry.userId),
    senderName: text(user?.nickName) || text(user?.nickname) || text(club?.clubName),
    senderIsClub: !!club,
    text: body,
    image,
    ...(audio && { audio }),
    ...(video && { video }),
    timestamp: natural(entry.timestamp),
  };
}

export function toConversationPage(entries: readonly unknown[]): PocketConversation[] {
  return entries
    .filter(isRecord)
    .map(toConversation)
    .filter((item): item is PocketConversation => !!item);
}

export function toDirectMessagePage(entries: readonly unknown[]): PocketDirectMessage[] {
  return entries
    .filter(isRecord)
    .map(toDirectMessage)
    .filter((item): item is PocketDirectMessage => !!item);
}

/** 合并分页：首屏 (`from === 0`) 替换，之后追加并按 id 去重。 */
export function mergeMessagePage<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  from: number,
): T[] {
  const next = from ? [...existing] : [];
  const ids = new Set(next.map((item) => item.id));
  for (const item of incoming) {
    if (item.id && ids.has(item.id)) continue;
    ids.add(item.id);
    next.push(item);
  }
  return next;
}

/**
 * 推进分页游标：`seenCursors` 记已用过的游标，服务端在尾页重复回同一个 `lastTime`
 * 时立刻停手（游标归 0），不会无限「加载更多」。返回新的游标并原地更新 `seenCursors`。
 */
export function advanceMessageCursors(
  seenCursors: Set<number>,
  from: number,
  pageItemCount: number,
  lastTime: number,
): number {
  if (from === 0) seenCursors.clear();
  seenCursors.add(from);
  return pageItemCount > 0 && !seenCursors.has(lastTime) ? lastTime : 0;
}

/** 服务端按时间倒序下发，界面按时间正序排。 */
export function sortConversationHistory<T extends { timestamp: number }>(
  items: readonly T[],
): T[] {
  return [...items].reverse().sort((a, b) => a.timestamp - b.timestamp);
}

/** 自己发的消息靠右（官方号发的永远算「对方」）。 */
export function isOutgoingMessage(
  message: { senderId: string; senderIsClub: boolean },
  userId: string,
): boolean {
  return !message.senderIsClub && !!message.senderId && message.senderId === userId;
}

/** 口袋头像 / 图片相对路径归一（`sourceUrl`，与旧版 Tools.sourceUrl 同口径）。 */
export function pocketSourceUrl(path: string): string {
  const raw = (path || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("//")) return `https:${raw}`;
  return `https://source.48.cn/${raw.replace(/^\/+/, "")}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 会话列表时间：今天 HH:mm，否则 MM-DD。 */
export function conversationTimeLabel(timestamp: number, now: number = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  return sameDay
    ? `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

const RELATIVE_DAYS = 7;

/**
 * 相对写法（对照旧版 `formatRelativeDate`）：今天 / 昨天显示时刻，一周内显示「N 天前」，
 * 更早（或脏数据落在未来）回退绝对日期。无效输入返回 null。
 */
export function formatRelativeDate(
  input: number | string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (input === null || input === undefined || input === "") return null;
  const value = typeof input === "string" && /^\d+$/.test(input) ? Number(input) : input;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const current = new Date(now);
  const todayStart = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // 按自然日取整：跨夏令时或毫秒级偏差都不该把「昨天」算成「2 天前」
  const diffDays = Math.round((todayStart - dateStart) / 86_400_000);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (diffDays < 0) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `昨天 ${hm}`;
  if (diffDays < RELATIVE_DAYS) return `${diffDays} 天前 ${hm}`;
  return date.getFullYear() === current.getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}
