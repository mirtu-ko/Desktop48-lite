import type { PlaybackProgressSample } from '@renderer/utils/live-stream'
import type { Ref } from 'vue'
import { debugLog } from '@renderer/utils/debug'
import { isPlaybackStarving, readPlaybackProgress } from '@renderer/utils/live-stream'
import Hls from 'hls.js'
import mpegts from 'mpegts.js'

/**
 * 直播播放器实例管理（mpegts.js HTTP-FLV + hls.js HLS 兜底）：
 * 创建/销毁/复位媒体元素，错误经回调上抛给组件编排层。
 * 直播优先本地 HTTP-FLV 低延迟；FLV 候选全挂时组件切到本地 HLS 地址重建。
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
   * 错误上抛。isNetwork=true 表示网络错误（调用方保持 loading 并进入重试）；
   * false 为致命错误（调用方销毁播放器后再重试）。
   */
  onError: (reason: string, isNetwork: boolean) => void
}) {

  let player: ReturnType<typeof mpegts.createPlayer> | null = null
  let hls: Hls | null = null
  /** 每次重建递增：异步回调（HLS manifest/error、冻结守卫）据此忽略旧实例事件 */
  let activeSeq = 0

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
    seq: number,
    mediaElement: HTMLVideoElement | HTMLAudioElement,
  ) {
    stopStarvationWatch()
    starvationTimer = setInterval(() => {
      if (seq !== activeSeq || options.isDisposed()) {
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
    activeSeq++
    stopStarvationWatch()
    if (player) {
      player.destroy()
      player = null
    }
    if (hls) {
      hls.destroy()
      hls = null
    }
  }

  function hasPlayer() {
    return player !== null || hls !== null
  }

  function play() {
    if (player) {
      void Promise.resolve(player.play()).catch((error) => {
        console.error('[use-live-player] 播放失败:', error)
      })
      return
    }
    const mediaElement = options.getMedia()
    if (!mediaElement)
      return
    void Promise.resolve(mediaElement.play()).catch((error) => {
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
   * 按本地地址创建并挂载播放器：默认 HTTP-FLV（mpegts.js），format='hls' 时用 hls.js（不支持则尝试原生 HLS）。
   * @returns false 表示当前环境不支持所选格式（调用方负责提示用户）
   */
  function setupPlayer(path: string, format: 'flv' | 'hls' = 'flv'): boolean {
    const mediaElement = options.getMedia()
    if (!mediaElement || !path)
      return true

    // 播放地址变化时，销毁旧实例并按最新地址重新挂载。
    destroyPlayer()
    const seq = ++activeSeq

    const handleCanPlay = () => {
      if (seq !== activeSeq)
        return
      debugLog('live', format === 'hls' ? 'HLS 媒体可播放（canplay）' : '媒体可播放（canplay）')
      options.mediaLoading.value = false
      // 起播归 stall 看门狗；canplay 后才武装冻结守卫，慢起播不抢重试预算
      startStarvationWatch(seq, mediaElement)
      options.onCanPlay()
    }
    const handleLoadedMetadata = () => {
      if (seq !== activeSeq)
        return
      options.onLoadedMetadata()
    }
    const handleError = () => {
      if (seq !== activeSeq)
        return
      options.onError(format === 'hls' ? 'hls media error' : 'native media error', false)
    }
    // 上游推流中断（如主播开始/停止连麦导致 RTMP 签名地址失效）→ 主进程拉流任务结束 →
    // 本地响应结束。响应没有 Content-Length，mpegts 判为「下载完成」而非 Early-EOF，
    // **不发 ERROR**；它随后 endOfStream 并把时长校正到最后一段，浏览器播完缓冲即触发 ended
    // （状态转为暂停，此时再调 play() 也无法继续）。
    // 直播流正常播放时永远不会 ended，故此处一律按网络错误上抛，交由重试重建。
    const handleEnded = () => {
      if (seq !== activeSeq)
        return
      debugLog('live', format === 'hls' ? 'HLS 流已结束（上游推流中断），按网络错误处理并重建' : '媒体流已结束（上游推流中断），按网络错误处理并重建')
      options.onError(format === 'hls' ? 'hls stream ended' : 'media ended', true)
    }

    if (format === 'hls') {
      mediaElement.oncanplay = handleCanPlay
      if (!options.isRadio())
        mediaElement.onloadedmetadata = handleLoadedMetadata
      mediaElement.onerror = handleError
      mediaElement.onended = handleEnded

      if (Hls.isSupported()) {
        const created = new Hls({
          enableWorker: true,
          lowLatencyMode: true,
          backBufferLength: 30,
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 6,
          maxLiveSyncPlaybackRate: 1.1,
        })
        hls = created
        created.on(Hls.Events.MANIFEST_PARSED, () => {
          if (seq === activeSeq)
            play()
        })
        created.on(Hls.Events.ERROR, (_event, data) => {
          if (seq !== activeSeq)
            return
          if (!data.fatal)
            return
          console.error('[use-live-player] HLS 错误:', data.type, data.details)
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            options.mediaLoading.value = true
            options.onError(`hls:${data.details}`, true)
            return
          }
          options.onError(`hls:${data.details}`, false)
        })
        created.attachMedia(mediaElement)
        created.loadSource(path)
        debugLog('live', `hls.js 播放器已挂载: ${path}`)
        return true
      }

      if (mediaElement.canPlayType('application/vnd.apple.mpegurl')) {
        mediaElement.src = path
        mediaElement.load()
        play()
        debugLog('live', `原生 HLS 播放器已挂载: ${path}`)
        return true
      }

      options.mediaLoading.value = false
      return false
    }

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

    mediaElement.oncanplay = handleCanPlay
    if (!options.isRadio())
      mediaElement.onloadedmetadata = handleLoadedMetadata
    mediaElement.onerror = handleError
    mediaElement.onended = handleEnded

    created.on(mpegts.Events.ERROR, (errorType, errorDetail, errorInfo) => {
      if (seq !== activeSeq || options.isDisposed()) {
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
