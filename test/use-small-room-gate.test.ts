import type { PocketRoomChannel, PocketRoomChannelState, PocketRoomGate, PocketRoomQuestion } from '../src/preload/ipc-contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

import { pocketAuthState } from '../src/renderer/src/stores/pocket-auth'
import { useSmallRoomGate } from '../src/renderer/src/composables/rooms/use-small-room-gate'
import { clearSmallRoomUnlocks, isSmallRoomUnlocked } from '../src/renderer/src/utils/small-room-unlock'

const USER = 10001
const CHANNEL_ID = 'ch-10001-small'
const SERVER_ID = 'srv-10001'

function channel(channelId = CHANNEL_ID, closed = false): PocketRoomChannel {
  return { serverId: SERVER_ID, channelId, closed }
}

function okState(channelId = CHANNEL_ID, closed = false): PocketRoomChannelState {
  return {
    status: 'ok',
    meta: { channelId, serverId: SERVER_ID, ownerId: USER, hasMsgBoard: !closed },
    permission: {
      sendText: true,
      cdTime: 10,
      roomRole: '0',
      followFlag: true,
      hasMsgBoard: !closed,
      channelId,
    },
    closed,
  }
}

function gatedState(gate: PocketRoomGate, question: PocketRoomQuestion | null = null): PocketRoomChannelState {
  return { status: 'gated', gate, question }
}

const questionGate: PocketRoomGate = { kind: 'question', status: 2001, message: '' }
const question: PocketRoomQuestion = { questionId: 'q1', question: '暗号是什么？' }

const cleanups: Array<() => void> = []

function setup(options: { officialUserId?: number | null } = {}) {
  const selectedUserId = ref<number | null>(USER)
  const selectedServerId = ref(SERVER_ID)
  const viewMode = ref<'room' | 'small'>('small')
  const messageAllowed = ref(true)
  const chatStatus = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const activeChannel = ref<{ serverId: string, channelId: string } | null>(null)
  const preview = ref(false)

  const invalidateChannelMeta = vi.fn()
  const ensureChannelMeta = vi.fn(async () => {})
  const clearChat = vi.fn()
  const syncMessagePoll = vi.fn()
  const reopenActiveView = vi.fn(async () => {})
  const openChannel = vi.fn(async () => {})
  const leaveSmallPreview = vi.fn()
  const showClosedSmallRoom = vi.fn()

  const mainAPI = {
    pocketRefreshSmallChannel: vi.fn(async (): Promise<PocketRoomChannel | null> => channel()),
    pocketInvalidateSmallChannel: vi.fn(async () => {}),
    pocketInspectRoomChannel: vi.fn(async (): Promise<PocketRoomChannelState> => okState()),
    pocketCheckRoomAnswer: vi.fn(async () => ({ ok: true as const, via: 'server' as const })),
  }
  const addListener = vi.fn()
  const removeListener = vi.fn()
  ;(globalThis as any).window = {
    addEventListener: addListener,
    removeEventListener: removeListener,
    mainAPI,
  }
  pocketAuthState.value = {
    ...pocketAuthState.value,
    loggedIn: true,
    userId: '999',
    accountId: 'acc-a',
  }
  clearSmallRoomUnlocks()

  const scope = effectScope()
  const gate = scope.run(() => useSmallRoomGate({
    getSelectedUserId: () => selectedUserId.value,
    getSelectedRoomServerId: () => selectedServerId.value,
    getViewMode: () => viewMode.value,
    setViewModeValue: (mode) => { viewMode.value = mode },
    isOfficialAccount: userId => options.officialUserId != null && userId === options.officialUserId,
    messagePollAllowed: () => messageAllowed.value,
    getChatStatus: () => chatStatus.value,
    getActiveChannel: () => activeChannel.value,
    getIsPreviewMode: () => preview.value,
    invalidateChannelMeta,
    ensureChannelMeta,
    clearChat,
    syncMessagePoll,
    reopenActiveView,
    openChannel,
    leaveSmallPreview,
    showClosedSmallRoom,
  }))!

  const cleanup = () => {
    gate.dispose()
    scope.stop()
    delete (globalThis as any).window
  }
  cleanups.push(cleanup)
  return {
    gate,
    mainAPI,
    selectedUserId,
    selectedServerId,
    viewMode,
    messageAllowed,
    chatStatus,
    activeChannel,
    preview,
    invalidateChannelMeta,
    ensureChannelMeta,
    clearChat,
    syncMessagePoll,
    reopenActiveView,
    openChannel,
    leaveSmallPreview,
    showClosedSmallRoom,
    addListener,
    removeListener,
  }
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const fn of cleanups.splice(0))
    fn()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('useSmallRoomGate 发现与原子快照', () => {
  it('快速重选 / 刷新发现：旧 discover 回包不得覆盖更新的频道与门禁', async () => {
    const s = setup()
    let resolveOld!: (value: PocketRoomChannel | null) => void
    let resolveNew!: (value: PocketRoomChannel | null) => void
    s.mainAPI.pocketRefreshSmallChannel
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve }))
    const oldTask = s.gate.ensureSmallChannel(USER)
    await flush()
    const newTask = s.gate.ensureSmallChannel(USER, true)
    await flush()
    const next = channel('ch-new')
    resolveNew(next)
    await newTask
    await flush()
    expect(s.gate.smallChannel.value?.channelId).toBe('ch-new')
    expect(s.mainAPI.pocketInspectRoomChannel).toHaveBeenCalledWith('ch-new', false)
    resolveOld(channel('ch-old'))
    await oldTask
    await flush()
    expect(s.gate.smallChannel.value?.channelId).toBe('ch-new')
  })

  it('room/info 首次失败提交 unknown 锁并阻止普通放行；force 重查恢复后解除', async () => {
    const s = setup()
    s.mainAPI.pocketInspectRoomChannel.mockRejectedValueOnce(new Error('请求超时'))
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallQuestion.value).toBeNull()
    expect(s.gate.smallGateNotice.value).toMatchObject({ kind: 'unknown' })
    expect(s.gate.smallGateNotice.value?.message).toContain('无法确认')
    expect(s.gate.smallLocked.value).toBe(true)
    expect(s.gate.smallGateConfirmed.value).toBe(false)
    expect(s.openChannel).not.toHaveBeenCalled()

    await s.gate.ensureSmallQuestion(true)
    expect(s.gate.smallGateNotice.value).toBeNull()
    expect(s.gate.smallLocked.value).toBe(false)
    expect(s.gate.smallGateConfirmed.value).toBe(false)
  })

  it('明确关闭快照优先于门禁；官方号关闭快照不算关闭；clearAccountCaches 全清', async () => {
    const s = setup()
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(okState(CHANNEL_ID, true))
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallGateClosed.value).toBe(true)
    expect(s.gate.smallGateNotice.value).toBeNull()
    expect(s.gate.smallLocked.value).toBe(false)

    // 官方号公告频道的关闭快照不算房间关闭
    const official = setup({ officialUserId: USER })
    official.mainAPI.pocketInspectRoomChannel.mockResolvedValue(okState(CHANNEL_ID, true))
    await official.gate.ensureSmallChannel(USER)
    await flush()
    expect(official.gate.smallGateClosed.value).toBe(false)

    s.gate.clearAccountCaches()
    expect(s.gate.smallGateClosed.value).toBe(false)
    expect(s.gate.smallQuestion.value).toBeNull()
    expect(s.gate.smallGateNotice.value).toBeNull()
    expect(s.gate.smallLocked.value).toBe(false)
    s.gate.resetForRoomSwitch()
    expect(s.gate.smallChannel.value).toBeNull()
  })

  it('同房重选按时间门槛强制刷新，门槛内复用缓存', async () => {
    const s = setup()
    await s.gate.ensureSmallChannel(USER)
    const calls = s.mainAPI.pocketRefreshSmallChannel.mock.calls.length
    s.gate.recheckSameRoomSmallChannel(USER)
    await flush()
    expect(s.mainAPI.pocketRefreshSmallChannel).toHaveBeenCalledTimes(calls + 1)
    expect(s.mainAPI.pocketRefreshSmallChannel).toHaveBeenLastCalledWith(USER, true)
    s.gate.recheckSameRoomSmallChannel(USER)
    await flush()
    expect(s.mainAPI.pocketRefreshSmallChannel).toHaveBeenCalledTimes(calls + 1)
    await vi.advanceTimersByTimeAsync(60_000)
    s.gate.recheckSameRoomSmallChannel(USER)
    await flush()
    expect(s.mainAPI.pocketRefreshSmallChannel).toHaveBeenCalledTimes(calls + 2)
  })
})

describe('useSmallRoomGate 解锁 / 403 / 关闭', () => {
  it('同一频道换题重新验证；答题 force 确认成功才记录 channelId+questionId 并打开频道', async () => {
    const s = setup()
    let unlockedOnServer = false
    s.mainAPI.pocketInspectRoomChannel.mockImplementation(async (_id, force) => {
      if (!unlockedOnServer)
        return gatedState(questionGate, question)
      return okState()
    })
    s.mainAPI.pocketCheckRoomAnswer.mockImplementation(async () => {
      unlockedOnServer = true
      return { ok: true as const, via: 'server' as const }
    })
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallRequiresAnswer.value).toBe(true)
    expect(s.gate.smallGateConfirmed.value).toBe(true)
    expect(s.gate.smallQuestion.value?.questionId).toBe('q1')

    const result = await s.gate.unlockSmall('answer')
    expect(result).toEqual({ ok: true })
    expect(isSmallRoomUnlocked(CHANNEL_ID, 'q1')).toBe(true)
    expect(isSmallRoomUnlocked(CHANNEL_ID, 'q2')).toBe(false)
    expect(s.mainAPI.pocketInspectRoomChannel.mock.calls.some(args => args[0] === CHANNEL_ID && args[1] === true)).toBe(true)
    expect(s.openChannel).toHaveBeenCalledWith(USER, channel())

    // 同频道换题：旧题解锁不再免验证
    unlockedOnServer = false
    s.mainAPI.pocketCheckRoomAnswer.mockClear()
    s.gate.markChannelPermissionCleared(CHANNEL_ID)
    const s2 = setup()
    s2.mainAPI.pocketInspectRoomChannel
      .mockResolvedValueOnce(gatedState(questionGate, question))
      .mockResolvedValueOnce(gatedState(questionGate, { questionId: 'q2', question: '新题' }))
      .mockResolvedValueOnce(okState())
    s2.mainAPI.pocketCheckRoomAnswer.mockImplementation(async () => ({ ok: true as const, via: 'server' as const }))
    await s2.gate.ensureSmallChannel(USER)
    await flush()
    expect(s2.gate.smallRequiresAnswer.value).toBe(true)
    await s2.gate.ensureSmallQuestion(true)
    expect(s2.gate.smallQuestion.value?.questionId).toBe('q2')
    expect(s2.gate.smallRequiresAnswer.value).toBe(true)
  })

  it('答题确认期间房间转为关闭：返回房间已关闭并展示关闭空态，不记录解锁', async () => {
    const s = setup()
    s.mainAPI.pocketInspectRoomChannel
      .mockResolvedValueOnce(gatedState(questionGate, question))
      .mockResolvedValueOnce(okState(CHANNEL_ID, true))
    await s.gate.ensureSmallChannel(USER)
    await flush()
    const result = await s.gate.unlockSmall('answer')
    expect(result).toEqual({ ok: false, message: '房间已关闭' })
    expect(isSmallRoomUnlocked(CHANNEL_ID)).toBe(false)
    expect(s.gate.smallGateClosed.value).toBe(true)
    expect(s.gate.smallQuestion.value).toBeNull()
    expect(s.showClosedSmallRoom).toHaveBeenCalled()
    expect(s.openChannel).not.toHaveBeenCalled()
  })

  it('403：立刻作废解锁与消息并展示真实门禁；定时重查确认恢复后允许自动开房', async () => {
    const s = setup()
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(gatedState({ kind: 'contribution', status: 2002, message: '贡献不足' }))
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallGateNotice.value?.kind).toBe('contribution')
    s.activeChannel.value = { serverId: SERVER_ID, channelId: CHANNEL_ID }

    // 403 当次立即重查仍被门禁拦住：保留 403 提示等待重查恢复
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValueOnce(gatedState({ kind: 'unknown', status: 403, message: '暂无权限访问该频道' }))
    const handled = s.gate.handleSmallRoomAccessDenied({ channelId: CHANNEL_ID }, new Error('暂无权限访问该频道'))
    expect(handled).toBe(true)
    expect(s.clearChat).toHaveBeenCalled()
    expect(s.syncMessagePoll).toHaveBeenCalled()
    expect(s.gate.smallLocked.value).toBe(true)
    expect(s.gate.smallGateNotice.value).toMatchObject({ status: 403 })
    await flush()
    expect(s.gate.smallAccessDeniedMessage.value).toBe('暂无权限访问该频道')

    // 定时重查：force room/info 已 ok，允许恢复时清 403 并重开频道
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(okState())
    s.gate.syncSmallGateRecheck()
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(s.gate.smallAccessDeniedMessage.value).toBe('')
    expect(s.openChannel).toHaveBeenCalledWith(USER, expect.objectContaining({ channelId: CHANNEL_ID, serverId: SERVER_ID }))
  })

  it('unknown 门禁文案含「频道不存在」时不误判为已关闭', async () => {
    const s = setup()
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(
      gatedState({ kind: 'unknown', status: 404, message: '频道不存在或已关闭' }),
    )
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallGateClosed.value).toBe(false)
    expect(s.gate.smallGateNotice.value?.message).toBe('频道不存在或已关闭')
  })

  it('窗口 focus 注册/注销与 scope dispose 清理定时器', () => {
    const s = setup()
    expect(s.addListener).toHaveBeenCalledWith('focus', expect.any(Function))
    s.gate.dispose()
    expect(s.removeListener).toHaveBeenCalledWith('focus', expect.any(Function))
  })

  it('smallAlertsAvailable 仅在已确认无门禁且未关闭/未锁定/非预览态时为 true', async () => {
    const s = setup()
    expect(s.gate.smallAlertsAvailable.value).toBe(false)

    // 有暗号门禁时不可开启小房间提醒
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(
      gatedState({ kind: 'question', status: 2001, message: '' }, { questionId: 'q1', question: '暗号？' }),
    )
    await s.gate.ensureSmallChannel(USER)
    await flush()
    expect(s.gate.smallAlertsAvailable.value).toBe(false)

    // 答题解锁且 room/info 确认放行后转为 true
    s.mainAPI.pocketCheckRoomAnswer.mockResolvedValue({ ok: true, via: 'server' })
    s.mainAPI.pocketInspectRoomChannel.mockResolvedValue(okState())
    const unlocked = await s.gate.unlockSmall('答案')
    expect(unlocked.ok).toBe(true)
    expect(s.gate.smallAlertsAvailable.value).toBe(true)
  })
})
