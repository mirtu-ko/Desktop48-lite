/**
 * 应用配置的键 / 类型 / 默认值，唯一来源（主进程、preload 契约、渲染端共用）。
 * 「未设置」= 缺失 / 空串 / 非字符串，一律按默认值生效。
 */

/** 配置的合法键（固定集合，IPC 侧以运行时校验防渲染端乱传） */
export type ConfigKey
  = | 'downloadDirectory'
    | 'danmakuPlacement'
    | 'floatTopmost'
    | 'messageFontSize'
    | 'showLiveSource'
    | DanmakuDisplayKey
    | RoomMessageDisplayKey

/** 弹幕摆放：video = 画面内；left = 移到左侧黑边（黑边不够宽会自动回落 video） */
export type DanmakuPlacement = 'video' | 'left'

/** 独立播放窗置顶策略：always = 始终置顶；playing = 仅播放时置顶；never = 从不置顶 */
export type FloatTopmost = 'always' | 'playing' | 'never'

/** 房间消息字号档位：compact = 紧凑；normal = 标准；large = 大 */
export type MessageFontSize = 'compact' | 'normal' | 'large'

/** 公演直播源：pocket = 48 官方流（默认）；bilibili = 优先 B 站官方直播间并回落 48 源 */
export type ShowLiveSource = 'pocket' | 'bilibili'

/** 弹幕显示开关取值：on = 显示（默认）；off = 隐藏/关闭 */
export type DanmakuDisplayToggle = 'on' | 'off'

/** 房间消息显示开关取值：on = 显示；off = 隐藏/关闭（默认） */
export type RoomMessageDisplayToggle = 'on' | 'off'

/** 弹幕显示可单独控制的四项键名 */
export type DanmakuDisplayKey
  = | 'danmakuShowBadges'
    | 'danmakuShowSkins'
    | 'danmakuShowEntryEffects'
    | 'danmakuShowGiftEffects'

export const DANMAKU_DISPLAY_KEYS: readonly DanmakuDisplayKey[] = [
  'danmakuShowBadges',
  'danmakuShowSkins',
  'danmakuShowEntryEffects',
  'danmakuShowGiftEffects',
]

/** 房间消息可单独控制的装饰键名（字号由 messageFontSize 独立控制） */
export type RoomMessageDisplayKey
  = | 'roomMessageShowAvatarFrames'
    | 'roomMessageShowBubbleSkins'
    | 'roomMessageShowBackground'

export const ROOM_MESSAGE_DISPLAY_KEYS: readonly RoomMessageDisplayKey[] = [
  'roomMessageShowAvatarFrames',
  'roomMessageShowBubbleSkins',
  'roomMessageShowBackground',
]

/** 三档的像素值与中文名：正文 --msg-font 取 px，其余刻度在 app.scss 里按档位派生 */
export const MESSAGE_FONT_TIERS: ReadonlyArray<{ value: MessageFontSize, label: string, px: number }> = [
  { value: 'compact', label: '紧凑', px: 12 },
  { value: 'normal', label: '标准', px: 13 },
  { value: 'large', label: '大', px: 15 },
]

/** 档位 → 正文 px；未知值按标准档（与改造前的硬编码 13px 一致） */
export function messageFontPx(value: unknown): number {
  return MESSAGE_FONT_TIERS.find(tier => tier.value === value)?.px ?? 13
}

/** 取值收窄：跨 IPC 传来的裸字符串与旧配置都靠它兜住 */
export function isFloatTopmost(value: unknown): value is FloatTopmost {
  return value === 'always' || value === 'playing' || value === 'never'
}

export function isDanmakuDisplayKey(value: unknown): value is DanmakuDisplayKey {
  return typeof value === 'string' && (DANMAKU_DISPLAY_KEYS as readonly string[]).includes(value)
}

export function isRoomMessageDisplayKey(value: unknown): value is RoomMessageDisplayKey {
  return typeof value === 'string' && (ROOM_MESSAGE_DISPLAY_KEYS as readonly string[]).includes(value)
}

/** 枚举型配置的合法取值：载入与写入两侧共用，拦住脏值落盘 */
export const CONFIG_ENUMS: Partial<Record<ConfigKey, readonly string[]>> = {
  danmakuPlacement: ['video', 'left'],
  floatTopmost: ['always', 'playing', 'never'],
  messageFontSize: ['compact', 'normal', 'large'],
  showLiveSource: ['pocket', 'bilibili'],
  danmakuShowBadges: ['on', 'off'],
  danmakuShowSkins: ['on', 'off'],
  danmakuShowEntryEffects: ['on', 'off'],
  danmakuShowGiftEffects: ['on', 'off'],
  roomMessageShowAvatarFrames: ['on', 'off'],
  roomMessageShowBubbleSkins: ['on', 'off'],
  roomMessageShowBackground: ['on', 'off'],
}

/** 配置生效值类型：init() 补齐默认值后读取不会缺键 */
export type AppConfig = Record<ConfigKey, string>

/** 各键初始默认值：init() 缺项补齐并写盘（仅此一处写默认值） */
export const CONFIG_DEFAULTS: AppConfig = {
  /** 空串表示「未配置」：下载前由 use-download-guard 提示用户去设置页配置 */
  downloadDirectory: '',
  /** 弹幕摆放偏好：竖屏直播是否移到左侧黑边，默认留在画面内 */
  danmakuPlacement: 'video',
  /** 独立播放窗置顶策略：默认沿用「播放中置顶、暂停让出层级」 */
  floatTopmost: 'playing',
  /** 房间消息字号：默认标准档，保持重构前 13px 观感 */
  messageFontSize: 'normal',
  /** 公演直播源：默认沿用 48 官方流 */
  showLiveSource: 'pocket',
  /** 弹幕徽章（粉丝牌/名牌/榜单标/头衔徽章）：默认显示 */
  danmakuShowBadges: 'on',
  /** 弹幕气泡皮肤：默认显示 */
  danmakuShowSkins: 'on',
  /** 直播进场特效横幅：默认显示 */
  danmakuShowEntryEffects: 'on',
  /** 直播全屏礼物特效：默认显示 */
  danmakuShowGiftEffects: 'on',
  /** 房间消息头像框：默认关闭 */
  roomMessageShowAvatarFrames: 'off',
  /** 房间消息气泡皮肤：默认关闭 */
  roomMessageShowBubbleSkins: 'off',
  /** 房间消息背景：默认关闭（无自定义背景时使用应用默认背景） */
  roomMessageShowBackground: 'off',
}
