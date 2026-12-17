/**
 * 单条直播弹幕（协议产出 → IPC 下发）。
 * 落 common 而非 main：preload 契约会被渲染层加载，类型留 main 会把 node:buffer 拖进 web 项目。
 */

/** 单个表情：图片地址与原始尺寸（B 站下发值，px） */
export interface DanmakuEmote {
  url: string
  width: number
  height: number
}

/** 表情名 → 表情图。键即弹幕文本里的占位符，形如 "[热]" */
export type DanmakuEmoteMap = Record<string, DanmakuEmote>

export interface LiveDanmaku {
  text: string
  username: string
  /** 发送者 uid；匿名连接或服务端掩码时缺省 */
  userId?: number
  /** 本条弹幕用到的表情；没有表情时缺省 */
  emots?: DanmakuEmoteMap
}

/** 口袋聊天室单条弹幕上限（与 APK / Rust 侧校验同源） */
export const POCKET_DANMAKU_MAX_LENGTH = 100
