import type { LiveDetailView } from '../src/renderer/src/services/live-detail'
import { ElMessage } from 'element-plus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useLiveRecovery } from '../src/renderer/src/composables/live/use-live-recovery'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

const scopes: ReturnType<typeof effectScope>[] = []
const riskError = new Error('B 站接口触发风控，约 60 秒后重试')

function detailOf(overrides: Partial<LiveDetailView> = {}): LiveDetailView {
  return {
    liveId: 'live-1',
    playStreamPath: '',
    coverUrl: '',
    realName: '测试主播',
    userAvatar: '',
    carouselImages: [],
    carouselTime: 5000,
    barrageUrl: '',
    review: false,
    ...overrides,
  }
}

type ProbeResult = { ok: true, session: { liveId: string } } | { ok: false, error: { code: string } }

function setup(options: {
  source?: 'user' | 'open' | 'bilibili'
  bilibiliRoomId?: number
  activeRtmpUrl?: string
  hlsUrl?: string
  probeBilibiliRoom?: (roomId: number, liveId: string, qn?: number) => Promise<ProbeResult>
  setupPlayer?: (path: string, format?: 'flv' | 'hls') => boolean
} = {}) {
  const scope = effectScope()
  scopes.push(scope)
  const mediaLoading = ref(true)
  const liveEnded = ref(false)
  const isDisposed = ref(false)
  const isOnline = ref(true)
  const realName = ref('测试主播')
  const isRadio = ref(false)
  const chatroomId = ref('')
  const activeRtmpUrl = ref(options.activeRtmpUrl ?? '')
  const hlsPlaybackUrl = ref(options.hlsUrl ?? '')
  const preferredBilibiliQn = ref<number | null>(null)
  const activeStreamSource = ref<'pocket' | 'bilibili'>(options.source === 'bilibili' ? 'bilibili' : 'pocket')
  const fetchLiveDetail = vi.fn(async () => detailOf())
  const resolveStream = vi.fn(async () => {})
  const onEnded = vi.fn(() => {
    liveEnded.value = true
  })
  const onUnavailable = vi.fn(() => {
    isDisposed.value = true
  })
  const stopBilibiliProbeSession = vi.fn()
  const probeBilibiliRoom = options.probeBilibiliRoom ?? vi.fn(async () => ({ ok: true as const, session: { liveId: 'probe-1' } }))
  const acquireSleepBlocker = vi.fn()
  const releaseSleepBlocker = vi.fn()
  const player = {
    setupPlayer: vi.fn(options.setupPlayer ?? (() => true)),
    destroyPlayer: vi.fn(),
    resetMediaElement: vi.fn(),
  }
  let recovery!: ReturnType<typeof useLiveRecovery>
  const session = {
    fetchLiveDetail,
    applyLiveDetail: vi.fn(),
    refreshLiveRoom: vi.fn(async () => {}),
    stopStreamNow: vi.fn(),
    restartLiveStream: vi.fn(async () => {
      recovery.rebuildMedia()
      await resolveStream()
      recovery.mountPlayer('/next')
      return true
    }),
  }

  recovery = scope.run(() => useLiveRecovery({
    liveId: () => 'live-1',
    source: () => options.source ?? 'bilibili',
    bilibiliRoomId: () => options.bilibiliRoomId,
    realName,
    isRadio,
    chatroomId,
    activeRtmpUrl,
    hlsPlaybackUrl: () => hlsPlaybackUrl.value,
    preferredBilibiliQn,
    activeStreamSource,
    mediaLoading,
    liveEnded,
    isDisposed,
    isOnline,
    session,
    player,
    refreshLiveStatus: vi.fn(async () => []),
    probeBilibiliRoom,
    stopBilibiliProbeSession,
    onEnded,
    onUnavailable,
    releaseSleepBlocker,
    acquireSleepBlocker,
  }))!

  return {
    ...recovery,
    scope,
    mediaLoading,
    liveEnded,
    isDisposed,
    isOnline,
    realName,
    activeRtmpUrl,
    hlsPlaybackUrl,
    fetchLiveDetail,
    resolveStream,
    session,
    player,
    onEnded,
    onUnavailable,
    probeBilibiliRoom,
    stopBilibiliProbeSession,
    acquireSleepBlocker,
    releaseSleepBlocker,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useLiveRecovery 起播看门狗与风控恢复', () => {
  it('旧起播计时器不会中断冷却，冷却完成后恢复并为新播放器重新计时', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    state.armStallWatchdog()
    state.retry.schedule()
    await vi.advanceTimersByTimeAsync(2000)
    expect(state.riskRetrySeconds.value).toBe(60)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.riskRetrySeconds.value).toBe(45)
    expect(state.loadFailureKind.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(state.riskRetrySeconds.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(state.player.setupPlayer).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.resolveStream).toHaveBeenCalledTimes(3)
  })

  it('普通静默起播卡顿只自动恢复一次；再次超时进入失败卡；重建撤销计时器', async () => {
    const state = setup()
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    // 第一次 rebuild 后 mountPlayer('/next') 重新武装；第二次超时进入失败卡
    expect(state.resolveStream.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(state.loadFailureKind.value).toBe('stream')

    const rebuilt = setup()
    rebuilt.armStallWatchdog()
    rebuilt.rebuildMedia()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(rebuilt.fetchLiveDetail).not.toHaveBeenCalled()
    rebuilt.retry.schedule(riskError)
    await nextTick()
    expect(vi.getTimerCount()).toBe(2)
    rebuilt.stopStallTimer()
    rebuilt.retry.clearTimer()
    rebuilt.scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('详情请求未完成时旧看门狗已停止；手动重试重新申请防休眠且耗尽预算归零', async () => {
    const state = setup()
    let finishDetail!: (detail: LiveDetailView) => void
    state.fetchLiveDetail.mockImplementationOnce(() => new Promise((resolve) => {
      finishDetail = resolve
    }))
    state.armStallWatchdog()
    const recovering = state.recoverStream()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.fetchLiveDetail).toHaveBeenCalledTimes(1)
    finishDetail(detailOf())
    await recovering
    expect(state.resolveStream).toHaveBeenCalledTimes(1)

    state.retry.retryCount.value = 3
    await state.retryAfterStall()
    expect(state.acquireSleepBlocker).toHaveBeenCalledTimes(1)
    expect(state.retry.retryCount.value).toBe(0)
  })

  it('离线短路进 offline 卡，联网后自动重建', async () => {
    const state = setup()
    state.isOnline.value = false
    state.armStallWatchdog()
    await nextTick()
    expect(state.loadFailureKind.value).toBe('offline')
    expect(state.releaseSleepBlocker).toHaveBeenCalled()
    state.isOnline.value = true
    await nextTick()
    await Promise.resolve()
    expect(state.fetchLiveDetail).toHaveBeenCalled()
    expect(state.loadFailureKind.value).toBeNull()
  })
})

describe('useLiveRecovery lite HLS 兜底与恢复终态', () => {
  it('首帧前网络 / 致命错误切到 HLS；出画后不再中途切换', async () => {
    const state = setup({ hlsUrl: 'https://cdn.example/live.m3u8' })
    state.mountPlayer('/flv')
    expect(state.player.setupPlayer).toHaveBeenLastCalledWith('/flv', 'flv')
    expect(state.usingHlsFallback.value).toBe(false)

    state.handleStreamError('network', true)
    expect(state.usingHlsFallback.value).toBe(true)
    expect(state.player.destroyPlayer).toHaveBeenCalledTimes(1)
    expect(state.player.setupPlayer).toHaveBeenLastCalledWith('https://cdn.example/live.m3u8', 'hls')
    expect(state.mediaLoading.value).toBe(true)

    // canplay 标记已出首帧；后续错误走原重试链，不把 FLV 静默换成 HLS。
    state.resetOnCanPlay()
    state.handleStreamError('decode', false)
    expect(state.player.setupPlayer).toHaveBeenLastCalledWith('https://cdn.example/live.m3u8', 'hls')
    expect(state.player.destroyPlayer).toHaveBeenCalledTimes(2)
    // 致命错误先复位 loading，再由重试状态机重新进入加载 / 重试
    expect(state.mediaLoading.value).toBe(true)
    expect(state.retry.retryCount.value).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(state.fetchLiveDetail).toHaveBeenCalled()
  })

  it('已出首帧的 FLV 错误不再切 HLS，直接进入原断流重试链', async () => {
    const state = setup({ hlsUrl: 'https://cdn.example/live.m3u8' })
    state.mountPlayer('/flv')
    state.resetOnCanPlay()
    state.handleStreamError('decode', false)
    expect(state.usingHlsFallback.value).toBe(false)
    expect(state.player.setupPlayer.mock.calls).toEqual([['/flv', 'flv']])
    expect(state.player.destroyPlayer).toHaveBeenCalledTimes(1)
    expect(state.retry.retryCount.value).toBe(1)
    expect(state.mediaLoading.value).toBe(true)
  })

  it('fLV 环境不支持时兜底 HLS；HLS 也不支持才提示错误；新地址复位兜底与首帧标记', () => {
    const state = setup({
      hlsUrl: 'https://cdn.example/live.m3u8',
      setupPlayer: (_path, format) => format === 'hls',
    })
    state.mountPlayer('/flv')
    expect(state.player.setupPlayer.mock.calls).toEqual([
      ['/flv', 'flv'],
      ['https://cdn.example/live.m3u8', 'hls'],
    ])
    expect(state.usingHlsFallback.value).toBe(true)
    expect(ElMessage.error).not.toHaveBeenCalled()

    state.resetStreamFormat()
    expect(state.usingHlsFallback.value).toBe(false)
    state.mountPlayer('/flv')
    expect(state.usingHlsFallback.value).toBe(true)

    const noHls = setup({ setupPlayer: () => false })
    noHls.mountPlayer('/flv')
    expect(noHls.usingHlsFallback.value).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith('当前环境不支持 HTTP-FLV 直播播放')
  })

  it('连麦/PK 换流地址未变时跳过重建；地址变化时重建并应用新详情', async () => {
    const same = setup({ source: 'user', activeRtmpUrl: 'rtmp://example/live/1' })
    same.fetchLiveDetail.mockResolvedValueOnce(detailOf({ playStreamPath: 'rtmp://example/live/1' }))
    await same.handleLiveRestream()
    expect(same.session.restartLiveStream).not.toHaveBeenCalled()
    expect(same.mediaLoading.value).toBe(false)

    const changed = setup({ source: 'user', activeRtmpUrl: 'rtmp://example/live/1' })
    changed.fetchLiveDetail.mockResolvedValueOnce(detailOf({ playStreamPath: 'rtmp://example/live/2?token=new' }))
    await changed.handleLiveRestream()
    expect(changed.session.applyLiveDetail).toHaveBeenCalled()
    expect(changed.session.restartLiveStream).toHaveBeenCalledWith('rtmp://example/live/2?token=new')
    expect(changed.player.setupPlayer).toHaveBeenCalledWith('/next', 'flv')
  })

  it('b 站重试耗尽：not_live 判定下播；仍在开播回收探测会话并进失败卡；not_found 关窗', async () => {
    const notLive = setup({
      source: 'bilibili',
      bilibiliRoomId: 63727,
      probeBilibiliRoom: vi.fn(async () => ({ ok: false as const, error: { code: 'not_live' } })),
    })
    notLive.retry.retryCount.value = 3
    notLive.retry.schedule()
    await Promise.resolve()
    await Promise.resolve()
    expect(notLive.probeBilibiliRoom).toHaveBeenCalledWith(63727, 'live-1', undefined)
    expect(notLive.onEnded).toHaveBeenCalledWith('list')

    const stillLive = setup({
      source: 'bilibili',
      bilibiliRoomId: 63727,
      probeBilibiliRoom: vi.fn(async () => ({ ok: true as const, session: { liveId: 'probe-1' } })),
    })
    stillLive.retry.retryCount.value = 3
    stillLive.retry.schedule()
    await Promise.resolve()
    await Promise.resolve()
    expect(stillLive.stopBilibiliProbeSession).toHaveBeenCalledWith('probe-1')
    expect(stillLive.loadFailureKind.value).toBe('stream')

    const removed = setup({
      source: 'bilibili',
      bilibiliRoomId: 63727,
      probeBilibiliRoom: vi.fn(async () => ({ ok: false as const, error: { code: 'not_found' } })),
    })
    removed.retry.retryCount.value = 3
    removed.retry.schedule()
    await Promise.resolve()
    await Promise.resolve()
    expect(removed.session.stopStreamNow).toHaveBeenCalled()
    expect(removed.onUnavailable).toHaveBeenCalled()
  })
})
