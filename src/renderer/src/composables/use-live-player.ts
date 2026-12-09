import type { PlaybackProgressSample } from '@renderer/utils/live-stream'
import type { Ref } from 'vue'
import { debugLog } from '@renderer/utils/debug'
import { isPlaybackStarving, readPlaybackProgress } from '@renderer/utils/live-stream'
import mpegts from 'mpegts.js'

/**
 * mpegts 播放器实例管理：
 * 创建/销毁/复位媒体元素，错误经回调上抛给组件编排层。
 * 直播用本地 HTTP-FLV + 追帧配置，低延迟优先。
 */
export function useLivePlayer(options: {
  /** 电台模式返回 audio 元素，普通直播返回 video 元素 */
  getMedia: () => HTMLVideoElement | HTMLAudioElement | null
  isRadio: () => boolean
  isDisposed: () => boolean
  mediaLoading: Ref<boolean>
  /** canplay：加载完成（组件在此复位恢复态、刷新视频尺寸） */
  onCanPlay: () => void
  /** loadedmetadata：仅非电台模式挂载，用于刷新视频尺寸 */
  onLoadedMetadata: () => void
  /**
   * 错误上抛。isNetwork=true 表示 mpegts 网络错误
   * （调用方保持 loading 并进入重试）；false 为致命错误
   * （调用方销毁播放器后再重试）。
   */
  onError: (reason: string, isNetwork: boolean) => void
}) {

  let player: ReturnType<typeof mpegts.createPlayer> | null = null

  /**
   * 播放期冻结守卫：`stream-idle-guard` 只认零字节，数据以低于码率「细水长流」时画面冻在
   * 最后一帧且无人报错（mpegts 不发 ERROR、响应不结束）。每 1s 采样播放位置，连续 6s
   * 不前进即按网络错误上抛重建：6s 高于追帧/抖动自愈区间，低于 10s 零字节守卫，
   * 先接管它够不到的「变慢」故障；再短会把 1~2s 正常抖动也当断流，白耗重试预算。
   * 起播超时归调用方的 15s stall 看门狗，故只在 canplay 后武装，避免慢起播时抢耗重试预算。
   */
  const STARVATION_POLL_MS = 1000
  const STARVATION_TIMEOUT_MS = 6000
  let starvationTimer: ReturnType<typeof setInterval> | null = null
  let lastProgressSample: PlaybackProgressSample | null = null
  /** 上一次采样时刻；冻结从「位置最后一次前进」的那一拍起算 */
  let lastProgressSampleAt = 0
  let frozenSince: number | null = null

  function stopStarvationWatch() {
    if (starvationTimer) {
      clearInterval(starvationTimer)
      starvationTimer = null
    }
    lastProgressSample = null
    frozenSince = null
  }

  /** 冻结守卫：与播放器实例绑定，重建/销毁/卸载自动注销，调用方无需额外收拾 */
  function startStarvationWatch(
    instance: ReturnType<typeof mpegts.createPlayer>,
    mediaElement: HTMLVideoElement | HTMLAudioElement,
  ) {
    stopStarvationWatch()
    starvationTimer = setInterval(() => {
      if (player !== instance || options.isDisposed()) {
        stopStarvationWatch()
        return
      }

      const sample = readPlaybackProgress(mediaElement)
      const previous = lastProgressSample
      const previousAt = lastProgressSampleAt
      lastProgressSample = sample
      lastProgressSampleAt = Date.now()

      if (!previous || !isPlaybackStarving(previous, sample)) {
        frozenSince = null
        return
      }
      if (frozenSince === null) {
        frozenSince = previousAt
        return
      }
      if (Date.now() - frozenSince < STARVATION_TIMEOUT_MS)
        return

      debugLog('live', `画面冻结：连续 ${STARVATION_TIMEOUT_MS}ms 播放位置未推进（前向缓冲 ${(sample.bufferedEnd - sample.currentTime).toFixed(2)}s），按网络错误重建`)
      // 上报即卸任：后续交给重试链，重建时自然重建守卫
      stopStarvationWatch()
      options.onError('playback frozen', true)
    }, STARVATION_POLL_MS)
  }

  function destroyPlayer() {
    stopStarvationWatch()
    if (player) {
      player.destroy()
      player = null
    }
  }

  function hasPlayer() {
    return player !== null
  }

  function play() {
    if (!player)
      return
    void Promise.resolve(player.play()).catch((error) => {
      console.error('[use-live-player] 播放失败:', error)
    })
  }

  /** 清空媒体元素并解除事件绑定，供重建/卸载时复位 */
  function resetMediaElement() {
    const mediaElement = options.getMedia()
    if (!mediaElement)
      return
    mediaElement.pause()
    mediaElement.removeAttribute('src')
    mediaElement.load()
    mediaElement.onerror = null
    mediaElement.oncanplay = null
    mediaElement.onloadedmetadata = null
    mediaElement.onended = null
  }

  /**
   * 按本地 FLV 地址创建并挂载 mpegts 播放器。
   * @returns false 表示当前环境不支持 HTTP-FLV（调用方负责提示用户）
   */
  function setupPlayer(path: string): boolean {
    const mediaElement = options.getMedia()
    if (!mediaElement || !path)
      return true

    // 播放地址变化时，销毁旧实例并按最新本地 FLV 地址重新挂载。
    destroyPlayer()

    if (!mpegts.isSupported() || !mpegts.getFeatureList().mseLivePlayback) {
      options.mediaLoading.value = false
      return false
    }

    const created = mpegts.createPlayer({
      type: 'flv',
      isLive: true,
      cors: true,
      withCredentials: false,
      url: path,
    }, {
      enableWorker: true,
      enableStashBuffer: false,
      isLive: true,
      lazyLoad: false,
      /**
       * SourceBuffer 回收：mpegts.js 默认关闭。本链路又开了 `enableStashBuffer: false`
       * （不攒 stash，收到即 append），两者叠加的结果是 MSE 里已播过的片段没人驱逐，
       * 直播开得越久内存越高（公演一场常有 1~3 小时）。回看超过 60s 触发回收，
       * 清理后保留最近 30s 足够追帧与短回退。
       */
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 60,
      autoCleanupMinBackwardDuration: 30,
      liveBufferLatencyChasing: true,
      // 追帧阈值放宽：太激进的低延迟会在网络抖动时频繁触发跳帧/变速，
      // 表现为小窗卡顿或断流感；这里用约 1.5s 缓冲换取播放连续性。
      liveBufferLatencyMaxLatency: 3,
      liveBufferLatencyMinRemain: 1.5,
      liveSync: true,
      liveSyncMaxLatency: 3.5,
      liveSyncTargetLatency: 1.5,
      // 追帧速率保守化：高负载机器上 1.2x 抢跑本身可感知（卡一下后突然快放）
      liveSyncPlaybackRate: 1.1,
    })

    player = created
    created.attachMediaElement(mediaElement)
    created.load()
    play()
    debugLog('live', `mpegts 播放器已挂载: ${path}`)

    mediaElement.oncanplay = () => {
      debugLog('live', '媒体可播放（canplay）')
      options.mediaLoading.value = false
      // 起播归 stall 看门狗；canplay 后才武装冻结守卫，慢起播不抢重试预算
      startStarvationWatch(created, mediaElement)
      options.onCanPlay()
    }

    if (!options.isRadio())
      mediaElement.onloadedmetadata = () => options.onLoadedMetadata()

    mediaElement.onerror = () => {
      options.onError('native media error', false)
    }

    // 上游推流中断（如主播开始/停止连麦导致 RTMP 签名地址失效）→ 主进程 FFmpeg 退出 →
    // 本地 FLV 响应结束。响应没有 Content-Length，mpegts 判为「下载完成」而非 Early-EOF，
    // **不发 ERROR**；它随后 endOfStream 并把时长校正到最后一段，浏览器播完缓冲即触发 ended
    // （状态转为暂停，此时再调 play() 也无法继续）。
    // 直播流正常播放时永远不会 ended，故此处一律按网络错误上抛，交由重试重建。
    // ⚠️ 不要改用 mpegts 的 LOADING_COMPLETE：enableWorker 下 worker 回传的包只有
    // { msg, event }、不带 extraData，主线程按 `'extraData' in packet` 判断后直接丢弃。
    mediaElement.onended = () => {
      if (player !== created)
        return

      debugLog('live', '媒体流已结束（上游推流中断），按网络错误处理并重建')
      options.onError('media ended', true)
    }

    created.on(mpegts.Events.ERROR, (errorType, errorDetail, errorInfo) => {
      if (options.isDisposed()) {
        created.destroy()
        if (player === created)
          player = null
        return
      }

      console.error('[use-live-player] HTTP-FLV 错误:', errorType, errorDetail, errorInfo)
      if (errorType === mpegts.ErrorTypes.NETWORK_ERROR) {
        options.mediaLoading.value = true
        options.onError(`${errorType}:${errorDetail}`, true)
        return
      }

      options.onError(`${errorType}:${errorDetail}`, false)
    })

    return true
  }

  return { setupPlayer, destroyPlayer, resetMediaElement, hasPlayer, play }
}
