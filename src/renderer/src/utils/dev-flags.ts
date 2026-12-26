import { ref } from 'vue'

/**
 * 渲染层开发调试开关（仅开发模式生效，状态保存在 localStorage）。
 * 设置页「开发」分组读写这里；业务代码只通过 isDev* 函数门控，不直接访问 localStorage。
 */
export interface DevFlags {
  /** 进入房间 / 切换消息范围时输出完整消息列表（兼容原 VITE_ROOM_MESSAGE_DUMP=1） */
  roomMessageDump: boolean
  /** 房间页 / 直播播放器 / 弹幕链每 5s 输出 [PERF] 采样日志 */
  perfSampler: boolean
  /** 将口袋聊天室 13/7 原始收包轨迹追加写入系统临时目录的 desktop48-pocket-raw.ndjson */
  pocketDanmakuCapture: boolean
  /** 开发调试：小房间门禁未通过时用 QChat 24/16 只读预览（不解除门禁、不接收实时推送） */
  smallRoomQChatPreview: boolean
}

const STORAGE_KEY = 'desktop48:dev-flags:v1'

function storage(): Storage | null {
  if (!import.meta.env.DEV || typeof window === 'undefined')
    return null
  try {
    return window.localStorage
  }
  catch {
    return null
  }
}

function parseStored(raw: string | null): Partial<DevFlags> {
  if (!raw)
    return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    const value = parsed as Record<string, unknown>
    return {
      roomMessageDump: typeof value.roomMessageDump === 'boolean' ? value.roomMessageDump : undefined,
      perfSampler: typeof value.perfSampler === 'boolean' ? value.perfSampler : undefined,
      pocketDanmakuCapture: typeof value.pocketDanmakuCapture === 'boolean' ? value.pocketDanmakuCapture : undefined,
      smallRoomQChatPreview: typeof value.smallRoomQChatPreview === 'boolean' ? value.smallRoomQChatPreview : undefined,
    }
  }
  catch {
    return {}
  }
}

function readStored(): Partial<DevFlags> {
  const store = storage()
  if (!store)
    return {}
  try {
    return parseStored(store.getItem(STORAGE_KEY))
  }
  catch {
    return {}
  }
}

const stored = readStored()
/** 主进程抓包状态是否已被用户显式存储过（决定首次打开设置页以谁为准） */
let hasStoredPocketDanmakuCapture = stored.pocketDanmakuCapture !== undefined

/** 模块级响应式状态：设置页切换后，主窗口内已挂载的页面/播放器立即生效 */
export const devFlags = {
  roomMessageDump: ref(stored.roomMessageDump ?? import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1'),
  perfSampler: ref(stored.perfSampler ?? true),
  pocketDanmakuCapture: ref(stored.pocketDanmakuCapture ?? false),
  smallRoomQChatPreview: ref(stored.smallRoomQChatPreview ?? false),
}

function defaultRoomMessageDump(): boolean {
  return import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1'
}

interface DevFlagsSnapshot {
  roomMessageDump: boolean
  perfSampler: boolean
  pocketDanmakuCapture: boolean
  smallRoomQChatPreview: boolean
}

const listeners = new Set<(flags: DevFlagsSnapshot) => void>()

function persist(): void {
  const store = storage()
  if (!store)
    return
  try {
    store.setItem(STORAGE_KEY, JSON.stringify({
      roomMessageDump: devFlags.roomMessageDump.value,
      perfSampler: devFlags.perfSampler.value,
      pocketDanmakuCapture: devFlags.pocketDanmakuCapture.value,
      smallRoomQChatPreview: devFlags.smallRoomQChatPreview.value,
    }))
  }
  catch {
    // 隐私模式 / 存储不可用：开关仅在当前会话内存态生效
  }
}

function notify(): void {
  const snapshot: DevFlagsSnapshot = {
    roomMessageDump: devFlags.roomMessageDump.value,
    perfSampler: devFlags.perfSampler.value,
    pocketDanmakuCapture: devFlags.pocketDanmakuCapture.value,
    smallRoomQChatPreview: devFlags.smallRoomQChatPreview.value,
  }
  for (const listener of [...listeners])
    listener(snapshot)
}

/** 订阅开关变化（供性能采样等非组件模块即时启停）；返回取消函数 */
export function onDevFlagsChange(listener: (flags: DevFlagsSnapshot) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setDevRoomMessageDump(enabled: boolean): void {
  devFlags.roomMessageDump.value = enabled
  persist()
  notify()
}

export function setDevPerfSampler(enabled: boolean): void {
  devFlags.perfSampler.value = enabled
  persist()
  notify()
}

export function setDevPocketDanmakuCapture(enabled: boolean): void {
  devFlags.pocketDanmakuCapture.value = enabled
  hasStoredPocketDanmakuCapture = true
  persist()
  notify()
}

export function hasStoredDevPocketDanmakuCapture(): boolean {
  return hasStoredPocketDanmakuCapture
}

export function setDevSmallRoomQChatPreview(enabled: boolean): void {
  devFlags.smallRoomQChatPreview.value = enabled
  persist()
  notify()
}

export function isDevRoomMessageDumpEnabled(): boolean {
  return import.meta.env.DEV && devFlags.roomMessageDump.value
}

export function isDevPerfSamplerEnabled(): boolean {
  return import.meta.env.DEV && devFlags.perfSampler.value
}

export function isDevPocketDanmakuCaptureEnabled(): boolean {
  return import.meta.env.DEV && devFlags.pocketDanmakuCapture.value
}

export function isDevSmallRoomQChatPreviewEnabled(): boolean {
  return import.meta.env.DEV && devFlags.smallRoomQChatPreview.value
}

/** 其它窗口改了开关时同步内存态（localStorage 的 storage 事件天然只在跨文档触发） */
function onStorage(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY)
    return
  const parsed = parseStored(event.newValue)
  devFlags.roomMessageDump.value = parsed.roomMessageDump ?? defaultRoomMessageDump()
  devFlags.perfSampler.value = parsed.perfSampler ?? true
  devFlags.pocketDanmakuCapture.value = parsed.pocketDanmakuCapture ?? false
  devFlags.smallRoomQChatPreview.value = parsed.smallRoomQChatPreview ?? false
  hasStoredPocketDanmakuCapture = parsed.pocketDanmakuCapture !== undefined
  notify()
}

if (import.meta.env.DEV && typeof window !== 'undefined' && typeof window.addEventListener === 'function')
  window.addEventListener('storage', onStorage)
