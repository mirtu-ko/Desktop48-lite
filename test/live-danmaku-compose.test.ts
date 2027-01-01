import type { PocketAuthState, PocketRoomChannelState, PocketRoomPermission } from '../src/preload/ipc-contract'
import { ElMessage } from 'element-plus'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useLiveDanmakuCompose } from '../src/renderer/src/composables/live/use-live-danmaku-compose'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

const loggedInState: PocketAuthState = {
  accountId: 'acc-a',
  loggedIn: true,
  userId: '999',
  nickname: '我',
  avatar: '',
  mobileMasked: '',
  clientProfile: 'pocket48',
  plainFallback: false,
  savedAt: 1,
}

function permission(overrides: Partial<PocketRoomPermission> = {}): PocketRoomPermission {
  return {
    sendText: true,
    cdTime: 10,
    roomRole: '0',
    followFlag: true,
    hasMsgBoard: true,
    ...overrides,
  }
}

function channelState(permissionOrNull: PocketRoomPermission | null): PocketRoomChannelState {
  if (!permissionOrNull)
    return { status: 'missing', message: '频道不存在' }
  const closed = permissionOrNull.hasMsgBoard === false
  return {
    status: 'ok',
    meta: { channelId: 'ch-10001', serverId: 'srv-10001', ownerId: 10001, hasMsgBoard: permissionOrNull.hasMsgBoard },
    permission: permissionOrNull,
    closed,
  }
}

const scopes: ReturnType<typeof effectScope>[] = []

function setup(options: {
  source?: string
  loggedIn?: boolean
  ownerUserId?: string
  permission?: PocketRoomPermission | null
  permissionError?: Error
  channel?: { serverId: string, channelId: string } | null
  channelError?: Error
  inspectChannel?: (channelId: string, force?: boolean) => Promise<PocketRoomChannelState>
} = {}) {
  const scope = effectScope()
  scopes.push(scope)
  const ownerUserId = ref(options.ownerUserId ?? '10001')
  const authState = ref<PocketAuthState>({ ...loggedInState, loggedIn: options.loggedIn ?? true })
  const pocketChatroomId = ref('room-1')
  const realName = ref('测试成员')
  const danmakuEnabled = ref(true)
  const liveEnded = ref(false)
  const loadFailed = ref(false)
  const isDisposed = ref(false)
  const pocketStatus = ref<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('connected')
  const sendBarrage = vi.fn(async () => {})
  const refreshDetailAfterMute = vi.fn(async () => {})
  const onCloseWindow = vi.fn()
  const closeGiftPanel = vi.fn()
  let giftSending = false
  const resolveChannel = vi.fn(async () => {
    if (options.channelError)
      throw options.channelError
    return options.channel === undefined ? { serverId: 'srv-10001', channelId: 'ch-10001' } : options.channel
  })
  const inspectChannel = options.inspectChannel ?? vi.fn(async () => {
    if (options.permissionError)
      throw options.permissionError
    return channelState(options.permission === undefined ? permission() : options.permission)
  })
  const compose = scope.run(() => useLiveDanmakuCompose({
    source: () => options.source ?? 'user',
    ownerUserId,
    pocketChatroomId,
    realName,
    danmakuEnabled,
    liveEnded,
    loadFailed,
    isDisposed,
    pocketStatus,
    sendBarrage,
    isGiftSending: () => giftSending,
    closeGiftPanel,
    refreshDetailAfterMute,
    onCloseWindow,
    authState,
    resolveChannel,
    inspectChannel,
  }))!

  return {
    ...compose,
    danmakuEnabled,
    ownerUserId,
    authState,
    pocketChatroomId,
    liveEnded,
    pocketStatus,
    resolveChannel,
    inspectChannel,
    sendBarrage,
    refreshDetailAfterMute,
    onCloseWindow,
    closeGiftPanel,
    setGiftSending: (value: boolean) => { giftSending = value },
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('直播弹幕 / 成员房间禁言判定', () => {
  it('成员房间 sendText=false：判定被禁言；正常房间 / 缺失状态 / 关闭退回流按可发言', async () => {
    const muted = setup({ permission: permission({ sendText: false, cdTime: 30 }) })
    expect(await muted.detectMemberRoomMute()).toBe(true)
    expect(muted.roomMuted.value).toBe(true)
    expect(muted.resolveChannel).toHaveBeenCalledWith('10001')
    expect(muted.inspectChannel).toHaveBeenCalledWith('ch-10001')

    const normal = setup({ permission: permission() })
    expect(await normal.detectMemberRoomMute()).toBe(false)

    const missing = setup({ permission: null })
    expect(await missing.detectMemberRoomMute()).toBe(false)

    // 完整关闭态：即使 sendText=false（退到直播频道）也不能冒充成员房间禁言。
    const closed = setup({ permission: permission({ sendText: false, hasMsgBoard: false }) })
    expect(await closed.detectMemberRoomMute()).toBe(false)
    expect(closed.roomMuted.value).toBe(false)
  })

  it('频道解析 / 权限查询失败按未知放行；仅个人直播 + 已登录 + 有房主时检测', async () => {
    const channelFail = setup({ channelError: new Error('频道解析失败') })
    expect(await channelFail.detectMemberRoomMute()).toBe(false)
    const permissionFail = setup({ permissionError: new Error('room/info 失败') })
    expect(await permissionFail.detectMemberRoomMute()).toBe(false)
    const noChannel = setup({ channel: null })
    expect(await noChannel.detectMemberRoomMute()).toBe(false)
    expect(noChannel.inspectChannel).not.toHaveBeenCalled()

    const open = setup({ source: 'open' })
    expect(await open.detectMemberRoomMute()).toBe(false)
    expect(open.resolveChannel).not.toHaveBeenCalled()
    const guest = setup({ loggedIn: false })
    expect(await guest.detectMemberRoomMute()).toBe(false)
    expect(guest.resolveChannel).not.toHaveBeenCalled()
    const noOwner = setup({ ownerUserId: '' })
    expect(await noOwner.detectMemberRoomMute()).toBe(false)
    expect(noOwner.resolveChannel).not.toHaveBeenCalled()
  })

  it('并发检测 / 检测中换号：迟到旧回包返回 null 且不覆盖当前状态', async () => {
    const pending: Array<(value: PocketRoomChannelState) => void> = []
    const state = setup({ inspectChannel: () => new Promise(resolve => pending.push(resolve)) })
    await flushMicrotasks()
    pending.length = 0

    const first = state.detectMemberRoomMute()
    await flushMicrotasks()
    const second = state.detectMemberRoomMute()
    await flushMicrotasks()
    expect(pending).toHaveLength(2)
    pending[0]!(channelState(permission({ sendText: false })))
    expect(await first).toBeNull()
    expect(state.roomMuted.value).toBe(false)
    pending[1]!(channelState(permission()))
    expect(await second).toBe(false)

    let resolveOld!: (value: PocketRoomChannelState) => void
    const switchState = setup({
      inspectChannel: () => new Promise((resolve) => {
        resolveOld = resolve
      }),
    })
    await flushMicrotasks()
    const task = switchState.detectMemberRoomMute()
    await flushMicrotasks()
    switchState.authState.value = { ...loggedInState, accountId: 'acc-b', savedAt: 2 }
    resolveOld(channelState(permission({ sendText: false })))
    expect(await task).toBeNull()
    expect(switchState.roomMuted.value).toBe(false)
  })
})

describe('直播弹幕 / +1 跟发预填', () => {
  it('填入草稿、展开输入框并自动开启被隐藏的弹幕层', async () => {
    const state = setup()
    await flushMicrotasks()
    state.danmakuEnabled.value = false
    state.prefillDanmakuCompose('  一起打call  ')
    expect(state.composing.value).toBe(true)
    expect(state.draft.value).toBe('一起打call')
    expect(state.danmakuEnabled.value).toBe(true)
    expect(state.closeGiftPanel).toHaveBeenCalled()
  })

  it('超长跟发内容按发送上限截断', async () => {
    const state = setup()
    await flushMicrotasks()
    state.prefillDanmakuCompose('弹'.repeat(180))
    expect(state.draft.value).toHaveLength(100)
  })

  it('不可发送、礼物发送中或已禁言时不预填', async () => {
    const open = setup({ source: 'open' })
    await flushMicrotasks()
    open.prefillDanmakuCompose('不应填入')
    expect(open.draft.value).toBe('')
    expect(open.composing.value).toBe(false)

    const gifting = setup()
    await flushMicrotasks()
    gifting.setGiftSending(true)
    gifting.prefillDanmakuCompose('不应填入')
    expect(gifting.draft.value).toBe('')
    expect(gifting.composing.value).toBe(false)

    const muted = setup({ permission: permission({ sendText: false }) })
    await flushMicrotasks()
    muted.prefillDanmakuCompose('不应填入')
    expect(muted.draft.value).toBe('')
    expect(muted.composing.value).toBe(false)
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')
  })
})

describe('useLiveDanmakuCompose 发送与 DISABLE_SPEAK', () => {
  it('发送前复核禁言：被禁言不调用 sendBarrage 并收起输入；成功清草稿', async () => {
    const muted = setup({ permission: permission({ sendText: false }) })
    muted.composing.value = true
    muted.draft.value = '你好'
    await muted.submitDanmaku()
    expect(muted.sendBarrage).not.toHaveBeenCalled()
    expect(muted.composing.value).toBe(false)

    const ok = setup()
    await flushMicrotasks()
    ok.composing.value = true
    ok.draft.value = '你好'
    await ok.submitDanmaku()
    expect(ok.sendBarrage).toHaveBeenCalledWith('你好')
    expect(ok.draft.value).toBe('')
  })

  it('未连接 / 同内容发送中不发；踢出与拉黑只处理本人事件', async () => {
    const offline = setup()
    offline.pocketStatus.value = 'disconnected'
    offline.draft.value = '你好'
    await offline.submitDanmaku()
    expect(offline.sendBarrage).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalledWith('互动消息尚未连接，请稍后再试')

    const state = setup()
    await state.handleDisableSpeak({ op: 3, operatorType: 1, operatorId: '10001', targetId: '888' })
    expect(state.onCloseWindow).not.toHaveBeenCalled()
    await state.handleDisableSpeak({ op: 3, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.onCloseWindow).toHaveBeenCalledTimes(1)

    await state.handleDisableSpeak({ op: 2, operatorType: 1, operatorId: '10001', targetId: '888' })
    expect(state.onCloseWindow).toHaveBeenCalledTimes(1)
    await state.handleDisableSpeak({ op: 2, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.onCloseWindow).toHaveBeenCalledTimes(2)
  })

  it('本人被禁言立即置禁言、收起输入、重取详情；管理员须为房主才生效', async () => {
    const state = setup()
    state.composing.value = true
    // 管理员但不是当前房主：忽略
    await state.handleDisableSpeak({ op: 1, operatorType: 2, operatorId: '42', targetId: '999' })
    expect(state.roomMuted.value).toBe(false)

    await state.handleDisableSpeak({ op: 1, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.composing.value).toBe(false)
    expect(state.roomMuted.value).toBe(true)
    expect(state.refreshDetailAfterMute).toHaveBeenCalledTimes(1)
  })

  it('禁言态点击发送入口不展开，提示节流为一次并后台复核恢复', async () => {
    const inspectChannel = vi.fn<(_channelId: string, _force?: boolean) => Promise<PocketRoomChannelState>>()
      .mockResolvedValueOnce(channelState(permission({ sendText: false })))
      .mockResolvedValue(channelState(permission({ sendText: true })))
    const state = setup({ inspectChannel })
    await flushMicrotasks()
    expect(state.roomMuted.value).toBe(true)

    state.toggleDanmakuCompose()
    state.toggleDanmakuCompose()
    expect(state.composing.value).toBe(false)
    expect(state.danmakuComposeOpen.value).toBe(false)
    expect(ElMessage.warning).toHaveBeenCalledTimes(1)
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')

    await flushMicrotasks()
    expect(state.roomMuted.value).toBe(false)
    expect(inspectChannel).toHaveBeenCalledTimes(3)
  })

  it('展开时自动开启消息层、礼物发送中 / 面板互斥、隐藏消息取消关闭；禁言到达自动收起', async () => {
    const inspectChannel = vi.fn<(_channelId: string, _force?: boolean) => Promise<PocketRoomChannelState>>()
      .mockResolvedValueOnce(channelState(permission({ sendText: true })))
      .mockResolvedValueOnce(channelState(permission({ sendText: false })))
    const state = setup({ inspectChannel })
    await flushMicrotasks()
    state.danmakuEnabled.value = false
    state.setGiftSending(true)
    state.toggleDanmakuCompose()
    expect(state.composing.value).toBe(false)
    state.setGiftSending(false)
    state.toggleDanmakuCompose()
    expect(state.danmakuEnabled.value).toBe(true)
    expect(state.composing.value).toBe(true)
    expect(state.closeGiftPanel).toHaveBeenCalled()
    expect(state.danmakuComposeOpen.value).toBe(true)
    await flushMicrotasks()
    expect(state.composing.value).toBe(false)
    expect(state.danmakuComposeOpen.value).toBe(false)
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')
  })

  it('dISABLE_SPEAK 后，在途旧检测回包不得把 roomMuted 写回 false', async () => {
    const pending: Array<(value: PocketRoomChannelState) => void> = []
    const state = setup({ inspectChannel: () => new Promise(resolve => pending.push(resolve)) })
    await flushMicrotasks()
    pending.length = 0
    const inflight = state.detectMemberRoomMute()
    await flushMicrotasks()
    expect(pending).toHaveLength(1)
    await state.handleDisableSpeak({ op: 1, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.roomMuted.value).toBe(true)
    pending[0]!(channelState(permission({ sendText: true })))
    expect(await inflight).toBeNull()
    expect(state.roomMuted.value).toBe(true)
  })

  it('回车发送在输入法组词中不触发，普通回车发送当前草稿', async () => {
    const state = setup()
    await flushMicrotasks()
    state.draft.value = '组词中的文本'
    const composing = { isComposing: true, preventDefault: vi.fn() } as unknown as KeyboardEvent
    state.onComposeEnter(composing)
    expect(composing.preventDefault).not.toHaveBeenCalled()
    expect(state.sendBarrage).not.toHaveBeenCalled()

    const normal = { isComposing: false, preventDefault: vi.fn() } as unknown as KeyboardEvent
    state.onComposeEnter(normal)
    await flushMicrotasks()
    expect(normal.preventDefault).toHaveBeenCalled()
    expect(state.sendBarrage).toHaveBeenCalledWith('组词中的文本')
  })
})
