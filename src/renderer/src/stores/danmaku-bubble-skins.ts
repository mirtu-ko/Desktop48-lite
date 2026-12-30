/**
 * 直播弹幕气泡皮肤缓存（渲染层）：按 zip URL（归一后）懒加载，经主进程 `pocketBubbleSkin` 下载解包。
 *
 * - 同一 URL 并发只请求一次；成功后常驻并按最近使用顺序淘汰（稳态 LRU 上限 64）；
 *   加载中的条目不淘汰，极端并发时可短暂超过上限。失败记 failed，本会话不再重试（回落默认气泡）。
 * - reactive Map：皮肤到位后引用它的气泡样式自动更新，无需刷新弹幕条目。
 * - 缓存键用 zip URL 不用 liveBubbleId：实测同一 id 对应多套资源、大整数 id 有舍入漂移。
 */
import type { PocketBubbleSkin } from '@preload/ipc-contract'
import { resolveBubbleSkinUrl } from '@renderer/utils/danmaku-bubble-skin'
import { debugLog } from '@renderer/utils/debug'
import { reactive } from 'vue'

interface BubbleSkinEntry {
  status: 'loading' | 'ready' | 'failed'
  skin?: PocketBubbleSkin
}

const MAX_SKIN_ENTRIES = 64
const entries = reactive(new Map<string, BubbleSkinEntry>())
/** 访问顺序与响应式状态分开维护：get 命中会刷新 LRU，但不应触发气泡重新渲染 */
const accessOrder = new Map<string, number>()
let accessSequence = 0
let cacheGeneration = 0

function touch(url: string): void {
  accessOrder.set(url, ++accessSequence)
}

function dropEntry(url: string): void {
  entries.delete(url)
  accessOrder.delete(url)
}

/** 为新项腾出容量：淘汰最久未使用的已结束项；loading 中不删，避免重复请求 */
function makeRoomForEntry(): void {
  while (entries.size >= MAX_SKIN_ENTRIES) {
    let victim: string | undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const [key, entry] of entries) {
      if (entry.status === 'loading')
        continue
      const order = accessOrder.get(key) ?? 0
      if (order < oldest) {
        oldest = order
        victim = key
      }
    }
    if (!victim)
      break
    dropEntry(victim)
  }
}

/** 懒加载某皮肤 URL（幂等）：loading / ready / failed 均直接返回，不重复请求；可选提供失败回退 URL */
export function ensureDanmakuBubbleSkin(rawUrl: string, fallbackRawUrl?: string): void {
  const url = resolveBubbleSkinUrl(rawUrl)
  const fallbackUrl = fallbackRawUrl ? resolveBubbleSkinUrl(fallbackRawUrl) : ''
  if (!url) {
    if (fallbackUrl)
      ensureDanmakuBubbleSkin(fallbackUrl)
    return
  }
  const existing = entries.get(url)
  if (existing) {
    touch(url)
    if (existing.status === 'failed' && fallbackUrl && fallbackUrl !== url)
      ensureDanmakuBubbleSkin(fallbackUrl)
    return
  }
  makeRoomForEntry()
  const generation = cacheGeneration
  entries.set(url, { status: 'loading' })
  touch(url)
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.pocketBubbleSkin) {
    entries.set(url, { status: 'failed' })
    return
  }
  Promise.resolve(api.pocketBubbleSkin(url))
    .then((skin) => {
      if (generation !== cacheGeneration)
        return
      if (skin) {
        entries.set(url, { status: 'ready', skin })
        touch(url)
        return
      }
      entries.set(url, { status: 'failed' })
      touch(url)
      if (fallbackUrl && fallbackUrl !== url)
        ensureDanmakuBubbleSkin(fallbackUrl)
    })
    .catch((error) => {
      if (generation !== cacheGeneration)
        return
      entries.set(url, { status: 'failed' })
      touch(url)
      debugLog('live', '口袋弹幕: 气泡皮肤加载失败', url, error)
      if (fallbackUrl && fallbackUrl !== url)
        ensureDanmakuBubbleSkin(fallbackUrl)
    })
}

/** 查询某皮肤 URL 是否已加载失败（用于调用方切到备用包） */
export function isDanmakuBubbleSkinFailed(rawUrl: string): boolean {
  const url = resolveBubbleSkinUrl(rawUrl)
  return url ? entries.get(url)?.status === 'failed' : false
}

/** 取已就绪皮肤；未到位 / 失败返回 undefined（调用方回落默认气泡样式） */
export function getDanmakuBubbleSkin(rawUrl: string): PocketBubbleSkin | undefined {
  const url = resolveBubbleSkinUrl(rawUrl)
  if (!url)
    return undefined
  const skin = entries.get(url)?.skin
  if (skin)
    touch(url)
  return skin
}

/** 会话/账号切换时可清空（皮肤为公共静态资源，非必须；测试与清理用） */
export function resetDanmakuBubbleSkins(): void {
  cacheGeneration++
  entries.clear()
  accessOrder.clear()
}
