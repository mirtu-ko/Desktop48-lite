// @vitest-environment jsdom
import type { PocketRoomBatch, PocketRoomQChatMessage } from '../src/preload/ipc-contract'
import type { PocketRoomMessageView } from '../src/renderer/src/utils/pocket-room-message'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn(), perfLog: vi.fn() }))
vi.mock('@renderer/stores/pocket-auth', async () => {
  const { ref: vueRef } = await import('vue')
  return {
    pocketAuthState: vueRef({ loggedIn: true, userId: '999', accountId: 'acc-a' }),
  }
})

import { pocketAuthState } from '../src/renderer/src/stores/pocket-auth'
import { useRoomQChatClient } from '../src/renderer/src/composables/rooms/use-room-qchat'

const CHANNEL = { serverId: 's1', channelId: 'c1' }
const OTHER = { serverId: 's1', channelId: 'c2' }

function rawMessage(overrides: Partial<PocketRoomQChatMessage> = {}): PocketRoomQChatMessage {
  return {
    serverId: 's1',
    channelId: 'c1',
    fromAccount: '999',
    fromClientType: 0,
    fromNick: '我',
    time: 1_800_000_000_000,
    type: 0,
    body: '自发的消息',
    attachment: '',
    ext: '{}',
    msgIdClient: 'client-1',
    msgIdServer: 'server-1',
    ...overrides,
  }
}

function messageView(overrides: Partial<PocketRoomMessageView> = {}): PocketRoomMessageView {
  return {
    id: 'client-1',
    msgIdClient: 'client-1',
    msgIdServer: 'server-1',
    msgTime: 1_800_000_000_000,
    userId: '999',
    nick: '我',
    text: '你好',
    kind: 'text',
    isMember: true,
    ...overrides,
  } as PocketRoomMessageView
}

const scopes: ReturnType<typeof effectScope>[] = []
let batchHandler: ((batch: PocketRoomBatch) => void) | undefined

function setup() {
  let activeChannel: { serverId: string, channelId: string } | null = CHANNEL
  const preview = ref(false)
  const chatStatus = ref<'idle' | 'loading' | 'ready' | 'error'>('ready')
  const scopeMode = ref<'member' | 'all'>('all')
  const canSpeak = ref(true)
  const cooldownSeconds = ref(0)
  const smallLocked = ref(false)
  const pollAllowed = ref(true)
  const preferVisitor = ref(false)
  const messageCount = ref(4)
  const pollRoomMessages = vi.fn(async () => {})
  const resetPollThrottle = vi.fn()
  const mergeMessages = vi.fn(() => 1)
  const removeDeletedMessage = vi.fn()

  const mainAPI = {
    pocketRoomBatch: vi.fn((handler: (batch: PocketRoomBatch) => void) => {
      batchHandler = handler
      return vi.fn()
    }),
    pocketRoomQChatEnter: vi.fn(async () => ({ ok: true as const })),
    pocketRoomQChatLeave: vi.fn(async () => {}),
    pocketSendRoomMessage: vi.fn(async () => ({ ok: true, message: rawMessage() } as any)),
    pocketDeleteRoomMessage: vi.fn(async () => {}),
  }
  Object.defineProperty(window, 'mainAPI', { value: mainAPI, configurable: true, writable: true })
  pocketAuthState.value = {
    ...pocketAuthState.value,
    loggedIn: true,
    userId: '999',
    accountId: 'acc-a',
  }

  const scope = effectScope()
  scopes.push(scope)
  const qchat = scope.run(() => useRoomQChatClient({
    getActiveChannel: () => activeChannel,
    getIsPreviewMode: () => preview.value,
    getPreferVisitor: () => preferVisitor.value,
    getChatStatus: () => chatStatus.value,
    getSelectedUserId: () => 10001,
    getMessageScope: () => scopeMode.value,
    getMessageCount: () => messageCount.value,
    getCanSpeak: () => canSpeak.value,
    getCooldownSeconds: () => cooldownSeconds.value,
    getIsSmallLocked: () => smallLocked.value,
    messagePollAllowed: () => pollAllowed.value,
    pollRoomMessages,
    resetPollThrottle,
    mergeMessages,
    removeDeletedMessage,
  }))!

  return {
    ...qchat,
    mainAPI,
    preview,
    chatStatus,
    scopeMode,
    canSpeak,
    cooldownSeconds,
    smallLocked,
    pollAllowed,
    preferVisitor,
    pollRoomMessages,
    resetPollThrottle,
    mergeMessages,
    removeDeletedMessage,
    setActiveChannel: (next: typeof activeChannel) => { activeChannel = next },
    emit: (batch: PocketRoomBatch) => batchHandler?.(batch),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  batchHandler = undefined
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.clearAllMocks()
  delete (window as unknown as { mainAPI?: unknown }).mainAPI
})

describe('useRoomQChatClient 订阅生命周期', () => {
  it('进房订阅成功后 connected；切房先订新房再退旧房；退订清订阅状态', async () => {
    const q = setup()
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(1)
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', false, false, false)
    expect(q.qchatStatus.value).toBe('connected')
    expect(q.hasActiveSubscription()).toBe(true)
    expect(q.qchatCoversActiveChannel()).toBe(true)

    const next = { serverId: 's1', channelId: 'c2' }
    q.setActiveChannel(next)
    q.notifyChannelSwitching()
    expect(q.qchatStatus.value).toBe('connecting')
    const syncing = q.syncQChatChannel()
    // 先发新频道 enter；成功后才退旧频道。
    await Promise.resolve()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c2', false, false, false)
    expect(q.mainAPI.pocketRoomQChatLeave).not.toHaveBeenCalled()
    await syncing
    expect(q.mainAPI.pocketRoomQChatLeave).toHaveBeenCalledWith('s1', 'c1')
    expect(q.hasActiveSubscription()).toBe(true)

    q.setActiveChannel(null)
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatLeave).toHaveBeenLastCalledWith('s1', 'c2')
    expect(q.qchatStatus.value).toBe('disconnected')
    expect(q.hasActiveSubscription()).toBe(false)
  })

  it('同频道只读预览切换重新订阅且非只读订阅才可写；游客房优先访客订阅', async () => {
    const q = setup()
    q.preferVisitor.value = true
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', false, true, false)
    q.preview.value = true
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', false, true, true)
    expect(q.hasActiveSubscription()).toBe(false)
    expect(q.qchatStatus.value).toBe('connected')

    q.preview.value = false
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(3)
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', false, true, false)
    expect(q.hasActiveSubscription()).toBe(true)
  })

  it('可恢复建连失败强制重建重试一次；不可恢复失败保留断开与原因', async () => {
    const q = setup()
    q.mainAPI.pocketRoomQChatEnter
      .mockResolvedValueOnce({ ok: false, message: '请求超时' } as any)
      .mockResolvedValueOnce({ ok: true } as any)
    await q.syncQChatChannel()
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', true, false, false)
    expect(q.qchatStatus.value).toBe('connected')

    const denied = setup()
    denied.mainAPI.pocketRoomQChatEnter.mockResolvedValueOnce({ ok: false, message: '订阅被拒绝' } as any)
    await denied.syncQChatChannel()
    expect(denied.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(1)
    expect(denied.qchatStatus.value).toBe('disconnected')
    expect(denied.qchatHint.value).toBe('订阅被拒绝')
  })
})

describe('useRoomQChatClient 发送 / 回复 / 删除与冷却', () => {
  it('发送前校验预览 / 禁言 / 连接 / 空内容；成功回显、清回复、开冷却并防重入', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.preview.value = true
    expect(await q.sendMessage('你好')).toMatchObject({ ok: false })
    expect(q.mainAPI.pocketSendRoomMessage).not.toHaveBeenCalled()
    q.preview.value = false
    q.canSpeak.value = false
    expect(await q.sendMessage('你好')).toEqual({ ok: false, message: '房主已开启全员禁言，暂时不能发言' })
    q.canSpeak.value = true
    expect(await q.sendMessage('   ')).toEqual({ ok: false })

    const message = messageView()
    expect(q.canReplyMessage(message)).toBe(true)
    q.startReply(message)
    expect(q.replyTarget.value).toEqual({ msgIdClient: 'client-1', senderName: '我', text: '你好' })
    q.cooldownSeconds.value = 10
    const result = await q.sendMessage('  你好  ')
    expect(result).toEqual({ ok: true })
    expect(q.mainAPI.pocketSendRoomMessage).toHaveBeenCalledWith('s1', 'c1', '你好', {
      msgIdClient: 'client-1',
      senderName: '我',
      text: '你好',
    })
    expect(q.mergeMessages).toHaveBeenCalledWith([expect.objectContaining({ msgIdClient: 'client-1' })], 'append')
    expect(q.replyTarget.value).toBeNull()
    expect(q.sendCooldownLeft.value).toBe(10000)
    expect(q.sendBusy.value).toBe(false)

    q.cooldownSeconds.value = 0
    let release!: (value: any) => void
    q.mainAPI.pocketSendRoomMessage.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const pending = q.sendMessage('第二条')
    expect(await q.sendMessage('插队')).toEqual({ ok: false })
    release({ ok: true, message: rawMessage({ msgIdClient: 'client-2' }) })
    expect(await pending).toEqual({ ok: true })
  })

  it('连接 / 订阅失效发送自动重连后重发一次；其他错误直接返回', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.mainAPI.pocketSendRoomMessage
      .mockRejectedValueOnce(new Error('房间连接已失效，请重新进入房间'))
      .mockResolvedValueOnce({ ok: true, message: rawMessage() } as any)
    expect(await q.sendMessage('重发')).toEqual({ ok: true })
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenLastCalledWith('s1', 'c1', true, false, false)
    expect(q.mainAPI.pocketSendRoomMessage).toHaveBeenCalledTimes(2)

    const normal = setup()
    await normal.syncQChatChannel()
    normal.mainAPI.pocketSendRoomMessage.mockRejectedValueOnce(new Error('内容太短'))
    expect(await normal.sendMessage('嗯')).toEqual({ ok: false, message: '内容太短' })
    expect(normal.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(1)
  })

  it('等待回包期间已切房且旧频道报连接失效：不触发重连以免误拆新房间连接', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.mainAPI.pocketSendRoomMessage.mockImplementationOnce(async () => {
      q.setActiveChannel({ serverId: 's2', channelId: 'c2' })
      throw new Error('房间连接已失效，请重新进入房间')
    })
    expect(await q.sendMessage('旧房消息')).toEqual({ ok: false, message: '房间已切换，请重新发送' })
    expect(q.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(1)
  })

  it('只读预览 / 非本人消息不可删除；本人删除成功回调摘除，占位非文本不可回复', async () => {
    const q = setup()
    await q.syncQChatChannel()
    const mine = messageView()
    const other = messageView({ id: 'x', userId: '10002', msgIdClient: 'x' })
    expect(q.canDeleteMessage(other)).toBe(false)
    expect(await q.deleteOwnMessage(other)).toEqual({ ok: false, message: '只能删除自己发送的消息' })

    expect(await q.deleteOwnMessage(mine)).toEqual({ ok: true })
    expect(q.mainAPI.pocketDeleteRoomMessage).toHaveBeenCalledWith('c1', 'client-1', 1_800_000_000_000)
    expect(q.removeDeletedMessage).toHaveBeenCalledWith('client-1')

    q.preview.value = true
    expect(q.canDeleteMessage(mine)).toBe(false)
    expect(await q.deleteOwnMessage(mine)).toEqual({ ok: false, message: '通过小房间入房验证后才能删除消息' })

    q.preview.value = false
    expect(q.canReplyMessage(messageView({ text: '[图片消息]', kind: 'image' }))).toBe(false)
    q.startReply(messageView({ text: '[图片消息]', kind: 'image' }))
    expect(q.replyTarget.value).toBeNull()
  })
})

describe('useRoomQChatClient 实时批次', () => {
  it('status：重连后立即补拉；会话级假 connected 在无本窗口订阅时不写入', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.emit({ kind: 'status', status: 'disconnected' })
    expect(q.qchatStatus.value).toBe('disconnected')
    q.emit({ kind: 'status', status: 'reconnecting' })
    q.emit({ kind: 'status', status: 'connecting' })
    q.emit({ kind: 'status', status: 'connected' })
    expect(q.qchatStatus.value).toBe('connected')
    expect(q.pollRoomMessages).toHaveBeenCalledWith(true)

    q.preview.value = true
    await q.syncQChatChannel()
    await q.syncQChatChannel()
    // 手动把页面状态置回 connecting（模拟另一窗口重建共享连接），本窗口只有只读订阅
    q.emit({ kind: 'status', status: 'connecting' })
    q.emit({ kind: 'status', status: 'connected' })
    expect(q.qchatStatus.value).toBe('connecting')
  })

  it('sync-needed：仅当前频道且未锁非预览时清节流并立即复核补拉', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.resetPollThrottle.mockClear()
    q.pollRoomMessages.mockClear()
    q.emit({ kind: 'sync-needed', serverId: 's1', channelId: 'other' })
    expect(q.roomSyncPending.value).toBe(false)
    expect(q.resetPollThrottle).not.toHaveBeenCalled()

    q.smallLocked.value = true
    q.emit({ kind: 'sync-needed', serverId: 's1', channelId: 'c1' })
    expect(q.roomSyncPending.value).toBe(false)
    q.smallLocked.value = false
    q.pollAllowed.value = false
    q.emit({ kind: 'sync-needed', serverId: 's1', channelId: 'c1' })
    expect(q.roomSyncPending.value).toBe(true)
    expect(q.resetPollThrottle).toHaveBeenCalledTimes(1)
    expect(q.pollRoomMessages).not.toHaveBeenCalled()
    q.pollAllowed.value = true
    q.roomSyncPending.value = false
    q.emit({ kind: 'sync-needed', serverId: 's1', channelId: 'c1' })
    expect(q.roomSyncPending.value).toBe(true)
    expect(q.pollRoomMessages).toHaveBeenCalledWith(true)
  })

  it('message：只接收当前频道、当前范围可见消息；只看房主保留房主与自己', async () => {
    const q = setup()
    await q.syncQChatChannel()
    q.emit({ kind: 'message', message: rawMessage({ channelId: 'other' }) })
    expect(q.mergeMessages).not.toHaveBeenCalled()
    q.emit({ kind: 'message', message: rawMessage() })
    expect(q.mergeMessages).toHaveBeenCalledTimes(1)

    q.mergeMessages.mockClear()
    q.scopeMode.value = 'member'
    // fromAccount 12345 是串门成员，不在「只看房主」范围
    q.emit({ kind: 'message', message: rawMessage({ fromAccount: '12345', msgIdClient: 'm2' }) })
    expect(q.mergeMessages).not.toHaveBeenCalled()
    // 自己（999）不受只看房主过滤
    q.emit({ kind: 'message', message: rawMessage({ fromAccount: '999', msgIdClient: 'm3' }) })
    expect(q.mergeMessages).toHaveBeenCalledTimes(1)
  })
})
