import type { PocketConversation, PocketDirectMessage } from '@preload/ipc-contract'
import { toMessageId } from '@common/pocket-ids'

/**
 * 私信（消息盒）字段归一：把服务端下发的「一坨 content」翻译成界面能直接渲染的形状。
 *
 * 为什么放在渲染层：载体判定（语音条 / 视频面）和占位文案跟着界面走，改文案不需要重新编译 Rust。
 * 唯一的硬约束是**不要按扩展名猜翻牌载体**——翻牌回答的 answerType 才是权威，CDN 会给签名路径
 * 或错扩展名。1 文字 / 2 语音 / 3 视频，与口袋 7.1.44 的 BoxQaIncomingMediaMsgVH 一致。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function natural(value: unknown): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : 0
}

function mediaRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      value = JSON.parse(value)
    }
    catch {
      return
    }
  }
  return isRecord(value) ? value : undefined
}

/**
 * 媒体域名白名单：口径与 Electron 主进程 `net/allowed-hosts.ts` 一致。
 * 渲染层直接把这些 URL 塞进 `<img>` / `<audio>`，放行任意域名等于给私信正文一个外链加载器。
 */
const ALLOWED_HOSTS = ['pocketapi.48.cn', 'www.cgt48.com', 'b50.ckg48.com', 'live.48.cn']
const ALLOWED_SUFFIXES = ['.48.cn', '.snh48.com', '.yunxinsvr.com']

function isAllowedUrl(url: URL): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return false
  if (url.username || url.password)
    return false
  const host = url.hostname.toLowerCase()
  return ALLOWED_HOSTS.includes(host) || ALLOWED_SUFFIXES.some(suffix => host.endsWith(suffix))
}

/** 媒体地址归一：`[语音](https://…)` 这类 markdown 外壳剥掉，相对路径挂到对应 CDN。 */
function mediaUrl(value: unknown, base = 'https://mp4.48.cn'): URL | undefined {
  const raw = text(value).trim()
  const path = /^\[[^\]]+\]\((https?:\/\/\S+)\)$/i.exec(raw)?.[1] ?? raw
  if (!path)
    return
  try {
    const url = new URL(path, base)
    return isAllowedUrl(url) ? url : undefined
  }
  catch {
    return
  }
}

const FLIP_ANSWER_AUDIO = 2
const FLIP_ANSWER_VIDEO = 3

const audioExtension = /\.(?:aac|m4a|mp3|wav|ogg|opus|amr|flac)$/i
const videoExtension = /\.(?:mp4|mov|m4v|webm)$/i

function messageAudio(value: Record<string, unknown> | undefined, typed = false): PocketDirectMessage['audio'] {
  const url = mediaUrl(value?.url)
  if (!url)
    return
  const duration = natural(value?.duration)
  // 会话摘要没有媒体类型，部分聊天正文也只带序列化的媒体对象：没时长 + 非音频扩展名就甭当语音。
  if (!typed && (!(duration || natural(value?.size)) || !audioExtension.test(url.pathname)))
    return
  return { url: url.href, duration }
}

function messageVideo(value: Record<string, unknown> | undefined, typed = false): PocketDirectMessage['video'] {
  if (!value)
    return
  const url = mediaUrl(value.videoUrl) ?? mediaUrl(value.url) ?? mediaUrl(value.mp4Url)
    ?? mediaUrl(value.playUrl) ?? mediaUrl(value.videoPath) ?? mediaUrl(value.path)
  if (!url || audioExtension.test(url.pathname))
    return
  if (!typed && natural(value.answerType) !== FLIP_ANSWER_VIDEO && !videoExtension.test(url.pathname))
    return
  const poster = mediaUrl(value.previewImg || value.coverUrl || value.cover || value.poster, 'https://source.48.cn')
  return { url: url.href, ...(poster && { poster: poster.href }) }
}

/** 会话列表项归一；`newestMessage` 可能是文本、序列化媒体对象或空 */
export function toConversation(entry: Record<string, unknown>): PocketConversation | null {
  const user = isRecord(entry.user) ? entry.user : {}
  const club = isRecord(entry.club) ? entry.club : {}
  const targetUserId = toMessageId(user.userId)
  const id = toMessageId(entry.conversationId) || targetUserId || toMessageId(club.clubId)
  if (!id)
    return null
  const media = mediaRecord(entry.newestMessage)
  let preview = text(entry.newestMessage)
  if (messageAudio(media))
    preview = '[语音消息]'
  else if (messageVideo(media))
    preview = '[视频消息]'
  return {
    id,
    targetUserId,
    name: text(club.clubName) || text(user.nickname) || text(user.nickName) || '未知会话',
    avatar: text(club.clubAvatar) || text(user.avatar),
    preview,
    timestamp: natural(entry.newestMessagetime),
    unreadCount: natural(entry.noreadNum),
  }
}

/** 单条私信归一；解析不出任何内容时给占位文案而不是空气泡 */
export function toDirectMessage(entry: Record<string, unknown>): PocketDirectMessage | null {
  const id = toMessageId(entry.messageId)
  if (!id)
    return null
  const user = isRecord(entry.user) ? entry.user : null
  const club = !user && isRecord(entry.club) ? entry.club : null
  const content = isRecord(entry.content) ? entry.content : {}
  const type = entry.messageType
  const image = type === 'IMAGE' ? text(content.image) : ''
  const flipLabel = type === 'FLIPCARD_QUESTION' ? '翻牌提问' : type === 'FLIPCARD_ANSWER' ? '翻牌回答' : ''
  const flipAnswer = type === 'FLIPCARD_ANSWER'
  const answerType = natural(content.answerType)
  const typedAudio = type === 'AUDIO' || (flipAnswer && answerType === FLIP_ANSWER_AUDIO)
  const typedVideo = type === 'VIDEO' || (flipAnswer && answerType === FLIP_ANSWER_VIDEO)
  const media = mediaRecord(content.text)
  const audio = image || typedVideo
    ? undefined
    : messageAudio(media, typedAudio) ?? (typedAudio ? messageAudio(content, true) : undefined)
  const video = image || audio || typedAudio
    ? undefined
    : messageVideo(media, typedVideo) ?? messageVideo(mediaRecord(content.videoInfo), true) ?? messageVideo(content, typedVideo)

  let body = text(content.text)
  if (audio || (video && media))
    body = ''
  else if (!body && !image && !video)
    body = '[消息内容不可预览]'
  if (type === 'AUDIO' && !audio)
    body = '[语音消息不可播放]'
  if (type === 'VIDEO' && !video)
    body = '[视频消息不可播放]'
  if (flipLabel && (answerType > 1 || video || audio)) {
    // 回答的载体由 answerType 声明：解析不出附件时补「不可播放」，提问没这条约定，按解析结果命名。
    const declared = !flipAnswer ? '' : answerType === FLIP_ANSWER_AUDIO ? '语音' : answerType === FLIP_ANSWER_VIDEO ? '视频' : ''
    const kind = video ? '视频' : audio ? '语音' : declared || '媒体'
    body = `[${flipLabel}·${kind}${audio || video || !declared ? '' : '不可播放'}]`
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
  }
}

export function toConversationPage(entries: unknown[]): PocketConversation[] {
  return entries.filter(isRecord).map(toConversation).filter((item): item is PocketConversation => !!item)
}

export function toDirectMessagePage(entries: unknown[]): PocketDirectMessage[] {
  return entries.filter(isRecord).map(toDirectMessage).filter((item): item is PocketDirectMessage => !!item)
}
