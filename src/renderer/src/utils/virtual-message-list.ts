import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'

/**
 * 房间消息流的可变行高虚拟列表纯计算（无 DOM / Vue 依赖，便于单测）。
 *
 * 行高由渲染后的 ResizeObserver 实测写回缓存；未实测过的行用估计高度兜底。
 * 布局用前缀和数组：800 条窗口重算只需一次线性扫，可视区间用二分查找。
 */

/** 视口外多渲染的像素缓冲：滚动时提前把上下行挂载，减少白屏与频繁挂载 */
export const VIRTUAL_OVERSCAN_PX = 480

export interface VirtualLayout {
  /** 前缀和：offsets[i] 是第 i 条消息的行顶（offsets.length = n + 1） */
  offsets: number[]
  total: number
}

export interface VirtualRange {
  /** 第一个渲染的下标（含） */
  start: number
  /** 最后一个渲染下标的后一位（不含） */
  end: number
  /** 顶部占位高度 */
  top: number
  /** 底部占位高度 */
  bottom: number
}

/** 未测量行的初始估计：按消息形态 + 文本粗略行数，只为滚动条/贴底目标大致准确，挂载后马上会被实测覆盖 */
export function estimateMessageHeight(message: PocketRoomMessageView): number {
  if (message.kind === 'system')
    return 48
  if (message.imageUrl || message.videoUrl || message.kind === 'live' || message.kind === 'share')
    return 236
  if (message.audioUrl)
    return 96
  if (message.quote || message.kind === 'flip' || message.kind === 'gift' || message.kind === 'vote')
    return 124
  const textLength = message.text?.length ?? 0
  const lines = Math.min(10, Math.max(1, Math.ceil(textLength / 28)))
  return 76 + (lines - 1) * 22
}

export function buildVirtualLayout(
  list: readonly PocketRoomMessageView[],
  measuredHeights: ReadonlyMap<string, number>,
  estimate: (message: PocketRoomMessageView) => number = estimateMessageHeight,
): VirtualLayout {
  const offsets = new Array<number>(list.length + 1)
  let total = 0
  for (let index = 0; index < list.length; index += 1) {
    offsets[index] = total
    const message = list[index]
    const measured = measuredHeights.get(message.id)
    total += measured !== undefined && Number.isFinite(measured) && measured > 0
      ? measured
      : estimate(message)
  }
  offsets[list.length] = total
  return { offsets, total }
}

/** 求第一个满足 offsets[i + 1] > y 的行下标（y 落在哪一行） */
export function findRowIndexAtOffset(offsets: readonly number[], y: number): number {
  const count = offsets.length - 1
  if (count <= 0)
    return 0
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid + 1] <= y)
      low = mid + 1
    else
      high = mid
  }
  return Math.min(low, count - 1)
}

export function findVisibleRange(
  offsets: readonly number[],
  total: number,
  scrollTop: number,
  viewportHeight: number,
  overscanPx: number = VIRTUAL_OVERSCAN_PX,
): VirtualRange {
  const count = offsets.length - 1
  if (count <= 0)
    return { start: 0, end: 0, top: 0, bottom: 0 }

  const overscan = Number.isFinite(overscanPx) && overscanPx > 0 ? overscanPx : 0
  const minY = Math.max(0, scrollTop - overscan)
  const maxY = Math.max(0, scrollTop) + Math.max(0, viewportHeight) + overscan

  // start：第一行「底边 > minY」
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid + 1] <= minY)
      low = mid + 1
    else
      high = mid
  }
  const start = Math.min(low, count)

  // end：第一行「顶边 >= maxY」（不含）
  low = start
  high = count
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid] < maxY)
      low = mid + 1
    else
      high = mid
  }
  const end = Math.max(start, Math.min(low, count))

  return {
    start,
    end,
    top: offsets[start] ?? total,
    bottom: Math.max(0, total - (offsets[end] ?? total)),
  }
}
