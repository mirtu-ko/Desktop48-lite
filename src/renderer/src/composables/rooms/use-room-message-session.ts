/**
 * 单频道消息会话、分页/轮询、精华缓存、发言权限与数据源策略。
 *
 * 关键不变量：
 * - 用一等 ChannelSession 对象（shallowRef）与统一 sessionEpoch 收口当前频道状态；
 * - messageScope 为 WritableComputedRef：用户写入同步触发 onUserScopeChange，
 *   内部 setDefaultScope 仅改 rawScope，无需 suppressScopeReload 布尔锁；
 * - 保留 scopeReloading 独立状态：切换消息范围重拉期间保持输入框可见；
 * - HTTP 轮询源与 DEV QChat 只读历史源统一收敛于 RoomMessagePageSource 策略。
 */
import type { PocketRoomPermission } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { Ref, ShallowRef } from 'vue'
import type { ChannelRef, PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode, RoomMessagePageResult, RoomMessagePageSource } from './types'
import { OFFICIAL_POCKET_USER_ID } from '@common/pocket-rooms'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { normalizePocketRoomMessage } from '@renderer/utils/pocket-room-message'
import { MESSAGE_POLL_MS, shouldSkipMessagePoll } from '@renderer/utils/room-message-poll'
import { advanceRoomHistoryState, mergeRoomMessageStream, resetHistoryStateAfterTrim, resolveMessageQueryCursor } from '@renderer/utils/room-message-stream'
import { isRoomClosed } from '@renderer/utils/room-status'
import { useIntervalFn } from '@vueuse/core'
import { computed, nextTick, ref, shallowRef } from 'vue'

/** 精华按频道缓存时长（5 分钟） */
const ESSENCE_CACHE_MS = 5 * 60_000

/** 单个打开的频道会话状态 */
export interface ChannelSession {
  channel: ChannelRef
  epoch: number
  readOnlyPreview: boolean
  seenKeys: Set<string>
  historyCursor: number
  historyMissStreak: number
}

export interface UseRoomMessageSessionOptions {
  getSelectedUserId: () => number | null
  getViewMode: () => PocketRoomViewMode
  getSmallChannelId: () => string
  isOfficialAccount: (userId: number | null) => boolean
  isRoomClosed: () => boolean
  isSmallLocked: () => boolean
  messagePollAllowed: () => boolean
  qchatCoversActiveChannel: () => boolean
  getRoomSyncPending: () => boolean
  clearRoomSyncPending: () => void
  onAppendPreview: (text: string, msgTime: number) => void
  onPermissionCleared: (channelId: string, closed?: boolean) => void
  applyRoomClosure: (userId: number, channelId: string, closed: boolean) => void
  showClosedSmallRoom: () => void
  handleSmallRoomAccessDenied: (channel: { channelId: string }, error: unknown) => boolean
  onUserScopeChange: () => void
  onClearChatExtra: () => void
  previewSource: RoomMessagePageSource
  /** 可选：由编排层注入的共享响应式状态，避免跨模块延迟绑定 bridge */
  sharedState?: {
    activeSession: ShallowRef<ChannelSession | null>
    messages: ShallowRef<PocketRoomMessageView[]>
    chatStatus: Ref<PocketRoomChatStatus>
    smallPreviewMode: Ref<boolean>
  }
}

function createHttpMessageSource(): RoomMessagePageSource {
  return {
    supportsAppend: true,
    async fetchPage({ channel, cursor, scope }) {
      const result = await window.mainAPI.pocketGetRoomMessages(channel.channelId, channel.serverId, cursor, scope)
      const views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      const filtered = scope === 'member'
        ? views.filter(item => item.userId !== OFFICIAL_POCKET_USER_ID)
        : views
      return {
        views: filtered,
        rawCount: result.messages.length,
        nextTime: result.nextTime,
      }
    },
  }
}

export function useRoomMessageSession(options: UseRoomMessageSessionOptions) {
  /** 当前活跃频道会话（shallowRef 保留 channel 对象身份全等判定） */
  const activeSession = options.sharedState?.activeSession ?? shallowRef<ChannelSession | null>(null)
  /** 统一取消代际：clearChat / reloadMessagesForScope / dispose 均递增 */
  let sessionEpoch = 0

  const httpSource = createHttpMessageSource()

  /** 内部消息范围：setDefaultScope 直接改写而不触发重拉 */
  const rawScope = ref<PocketRoomMessageScope>('member')
  const messageScope = computed<PocketRoomMessageScope>({
    get: () => rawScope.value,
    set: (next) => {
      if (rawScope.value === next)
        return
      rawScope.value = next
      options.onUserScopeChange()
    },
  })

  function setDefaultScope(next: PocketRoomMessageScope): void {
    rawScope.value = next
  }

  /**
   * 消息流用 shallowRef：单条消息对象归一化后不再被修改（删除/合并都是整数组替换），
   * 深度代理只会让模板里每个字段读取都过一层 Proxy。
   */
  const messages = options.sharedState?.messages ?? shallowRef<PocketRoomMessageView[]>([])
  const chatStatus = options.sharedState?.chatStatus ?? ref<PocketRoomChatStatus>('idle')
  const chatStatusText = ref('')
  const historyExhausted = ref(false)
  const loadingMore = ref(false)
  const chatEpoch = ref(0)
  const scopeReloading = ref(false)
  const messageTrimAllowed = ref(true)
  const smallPreviewMode = options.sharedState?.smallPreviewMode ?? ref(false)

  const essenceMessages = ref<PocketRoomMessageView[]>([])
  const essenceLoading = ref(false)
  const essenceExhausted = ref(false)
  let essenceCursor = 0
  const essenceCache = new Map<string, { messages: PocketRoomMessageView[], cursor: number, exhausted: boolean, at: number }>()

  /** 被自己删除的消息 id：防止服务端传播延迟内被轮询写回 */
  const deletedMessageIds = new Set<string>()
  /** 当前频道发言权限（room/info 的 userFunction） */
  const roomPermission = ref<PocketRoomPermission | null>(null)
  const canSpeak = computed(() => roomPermission.value?.sendText !== false)
  const canSendGift = computed(() => roomPermission.value?.sendGift === true)
  let permissionChannelId = ''

  /** 上次轮询时刻（ms）与所属频道：QChat 健康时据此放宽到 MESSAGE_POLL_QCHAT_MS；换频道重新起算 */
  let lastMessagePollAt = 0
  let lastMessagePollChannel = ''

  function captureEpoch(): number {
    return sessionEpoch
  }

  function isCurrentEpoch(epoch: number): boolean {
    return epoch === sessionEpoch
  }

  function getActiveChannel(): ChannelRef | null {
    return activeSession.value?.channel ?? null
  }

  function beginSession(channel: ChannelRef, readOnlyPreview = false): ChannelSession {
    const session: ChannelSession = {
      channel,
      epoch: sessionEpoch,
      readOnlyPreview,
      seenKeys: new Set(),
      historyCursor: 0,
      historyMissStreak: 0,
    }
    activeSession.value = session
    smallPreviewMode.value = readOnlyPreview
    return session
  }

  function leaveSmallPreview(): void {
    if (!smallPreviewMode.value)
      return
    smallPreviewMode.value = false
    const session = activeSession.value
    if (session)
      session.readOnlyPreview = false
  }

  function resetPollThrottle(): void {
    lastMessagePollAt = 0
  }

  function clearChat(): void {
    sessionEpoch++
    activeSession.value = null
    smallPreviewMode.value = false
    messages.value = []
    chatEpoch.value++
    scopeReloading.value = false
    historyExhausted.value = false
    essenceMessages.value = []
    essenceCursor = 0
    essenceExhausted.value = false
    essenceLoading.value = false
    chatStatus.value = 'idle'
    chatStatusText.value = ''
    roomPermission.value = null
    permissionChannelId = ''
    options.onClearChatExtra()
  }

  function clearAccountCaches(): void {
    essenceCache.clear()
    deletedMessageIds.clear()
  }

  function mergeMessages(incoming: PocketRoomMessageView[], mode: 'replace' | 'prepend' | 'append'): number {
    const session = activeSession.value
    const seenIds = session?.seenKeys ?? new Set<string>()
    const merged = mergeRoomMessageStream({
      current: messages.value,
      incoming,
      mode,
      seenIds,
      deletedIds: deletedMessageIds,
      trimAllowed: messageTrimAllowed.value,
    })
    if (session) {
      for (const item of merged.fresh)
        session.seenKeys.add(item.id)
      if (merged.trimmed) {
        for (const id of merged.trimmedIds)
          session.seenKeys.delete(id)
        const reset = resetHistoryStateAfterTrim({
          cursor: session.historyCursor,
          missStreak: session.historyMissStreak,
          exhausted: historyExhausted.value,
        })
        session.historyCursor = reset.cursor
        session.historyMissStreak = reset.missStreak
        historyExhausted.value = reset.exhausted
      }
    }
    if (mode === 'replace') {
      messages.value = merged.messages
      chatEpoch.value++
      return merged.fresh.length
    }
    if (!merged.fresh.length)
      return 0
    messages.value = merged.messages
    if (mode === 'append' && options.getViewMode() === 'room') {
      const newest = merged.fresh.reduce((a, b) => (a.msgTime >= b.msgTime ? a : b))
      options.onAppendPreview(newest.text, newest.msgTime)
    }
    return merged.fresh.length
  }

  function removeDeletedMessage(messageId: string): void {
    messages.value = messages.value.filter(item => item.id !== messageId)
    activeSession.value?.seenKeys.delete(messageId)
    deletedMessageIds.add(messageId)
  }

  function earliestHeldMsgTime(): number {
    let min = 0
    for (const item of messages.value) {
      if (item.msgTime > 0 && (min === 0 || item.msgTime < min))
        min = item.msgTime
    }
    return min
  }

  async function fetchRoomPage(
    channel: ChannelRef,
    nextTime: number,
    mode: 'replace' | 'prepend' | 'append',
  ): Promise<void> {
    const epoch = sessionEpoch
    const scope = rawScope.value
    const startedAt = performance.now()
    const cursor = resolveMessageQueryCursor(mode, nextTime, earliestHeldMsgTime())
    const session = activeSession.value
    const source = session?.readOnlyPreview ? options.previewSource : httpSource
    if (mode === 'append' && !source.supportsAppend)
      return
    const page: RoomMessagePageResult = await source.fetchPage({ channel, mode, cursor, scope })
    if (epoch !== sessionEpoch)
      return
    const ipcDoneAt = performance.now()
    const freshCount = mergeMessages(page.views, mode)
    const mergeDoneAt = performance.now()
    const elapsedMs = Math.round(mergeDoneAt - startedAt)
    const ipcMs = Math.round(ipcDoneAt - startedAt)
    const mergeMs = Math.round(mergeDoneAt - ipcDoneAt)
    const totalAfter = messages.value.length
    const logRenderPerf = () => {
      const renderMs = Math.round(performance.now() - mergeDoneAt)
      if (mode === 'append' && freshCount < 10 && renderMs < 50)
        return
      perfLog('room-render', {
        mode,
        channelId: channel.channelId,
        ipcMs,
        mergeMs,
        renderMs,
        raw: page.rawCount,
        fresh: freshCount,
        total: totalAfter,
        scope,
      })
    }
    void nextTick(() => {
      if (typeof requestAnimationFrame === 'function')
        requestAnimationFrame(logRenderPerf)
      else
        logRenderPerf()
    })
    if (mode === 'append') {
      if (freshCount > 0 || elapsedMs >= 150) {
        perfLog('room-fetch', {
          mode,
          channelId: channel.channelId,
          ms: elapsedMs,
          raw: page.rawCount,
          fresh: freshCount,
          total: totalAfter,
          scope,
          cursor,
        })
      }
      return
    }
    if (session && activeSession.value === session) {
      const nextHistory = advanceRoomHistoryState({
        mode,
        state: {
          cursor: session.historyCursor,
          missStreak: session.historyMissStreak,
          exhausted: historyExhausted.value,
        },
        requestedCursor: cursor,
        responseNextTime: page.nextTime,
        freshCount,
      })
      session.historyCursor = page.exactExhausted ? page.nextTime : nextHistory.cursor
      session.historyMissStreak = page.exactExhausted ? 0 : nextHistory.missStreak
      historyExhausted.value = page.exactExhausted ? page.nextTime === 0 : nextHistory.exhausted
    }
    perfLog('room-fetch', {
      mode,
      channelId: channel.channelId,
      ms: elapsedMs,
      raw: page.rawCount,
      fresh: freshCount,
      total: totalAfter,
      scope,
      cursor,
    })
  }

  async function fetchEssencePage(
    channel: ChannelRef,
    mode: 'replace' | 'more',
  ): Promise<void> {
    const epoch = sessionEpoch
    const cacheKey = `${channel.serverId}:${channel.channelId}`
    if (mode === 'replace') {
      const cached = essenceCache.get(cacheKey)
      if (cached && Date.now() - cached.at < ESSENCE_CACHE_MS) {
        essenceMessages.value = cached.messages
        essenceCursor = cached.cursor
        essenceExhausted.value = cached.exhausted
        essenceLoading.value = false
        return
      }
      essenceMessages.value = []
      essenceCursor = 0
      essenceExhausted.value = false
    }
    essenceLoading.value = true
    try {
      const result = await window.mainAPI.pocketGetRoomEssenceMessages(
        channel.channelId,
        channel.serverId,
        mode === 'more' ? essenceCursor : 0,
      )
      if (epoch !== sessionEpoch)
        return
      const views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      const existing = new Set(essenceMessages.value.map(item => item.id))
      const fresh = views.filter(item => !existing.has(item.id))
      essenceMessages.value = [...essenceMessages.value, ...fresh].sort((a, b) => b.msgTime - a.msgTime)
      essenceCursor = result.nextTime
      essenceExhausted.value = !result.nextTime
      essenceCache.set(cacheKey, {
        messages: essenceMessages.value,
        cursor: essenceCursor,
        exhausted: essenceExhausted.value,
        at: Date.now(),
      })
    }
    catch (error) {
      if (epoch === sessionEpoch)
        debugLog('pocket-rooms', '精华消息拉取失败（顶部精华条不展示）', error)
    }
    finally {
      if (epoch === sessionEpoch)
        essenceLoading.value = false
    }
  }

  async function loadMoreEssence(): Promise<void> {
    const channel = getActiveChannel()
    if (!channel || essenceLoading.value || essenceExhausted.value)
      return
    await fetchEssencePage(channel, 'more')
  }

  async function loadRoomPermission(userId: number, channelId: string): Promise<void> {
    permissionChannelId = channelId
    roomPermission.value = null
    try {
      const state = await window.mainAPI.pocketInspectRoomChannel(channelId)
      if (permissionChannelId !== channelId)
        return
      if (state.status === 'ok') {
        roomPermission.value = state.permission
        const closed = options.isOfficialAccount(userId) ? false : state.closed
        options.onPermissionCleared(channelId, closed)
        options.applyRoomClosure(userId, channelId, closed)
        return
      }
      roomPermission.value = null
      const message = state.status === 'gated' ? state.gate.message : state.message
      options.applyRoomClosure(
        userId,
        channelId,
        options.isOfficialAccount(userId) ? false : isRoomClosed(null, message),
      )
    }
    catch (error) {
      if (permissionChannelId === channelId) {
        options.applyRoomClosure(
          userId,
          channelId,
          options.isOfficialAccount(userId)
            ? false
            : isRoomClosed(null, error instanceof Error ? error.message : String(error)),
        )
      }
      debugLog('pocket-rooms', '房间发言权限拉取失败', error)
    }
  }

  const { pause: pauseMessagePoll, resume: resumeMessagePoll } = useIntervalFn(
    () => void pollRoomMessages(),
    MESSAGE_POLL_MS,
    { immediate: false },
  )

  function syncMessagePoll(): void {
    if (options.messagePollAllowed() && activeSession.value && chatStatus.value === 'ready' && !smallPreviewMode.value)
      resumeMessagePoll()
    else
      pauseMessagePoll()
  }

  async function pollRoomMessages(force = false): Promise<void> {
    const session = activeSession.value
    if (!session || chatStatus.value !== 'ready' || options.isRoomClosed() || smallPreviewMode.value)
      return
    const channel = session.channel
    const channelKey = `${channel.serverId}:${channel.channelId}`
    if (channelKey !== lastMessagePollChannel) {
      lastMessagePollChannel = channelKey
      lastMessagePollAt = 0
    }
    if (shouldSkipMessagePoll({
      force,
      qchatCovered: options.qchatCoversActiveChannel(),
      sinceLastPollMs: Date.now() - lastMessagePollAt,
    })) {
      return
    }
    const needsSync = options.getRoomSyncPending()
    lastMessagePollAt = Date.now()
    try {
      if (needsSync) {
        const state = await window.mainAPI.pocketInspectRoomChannel(channel.channelId, true)
        if (activeSession.value?.channel !== channel)
          return
        if (options.isSmallLocked() || options.isRoomClosed() || !options.messagePollAllowed()) {
          lastMessagePollAt = 0
          return
        }
        if (state.status !== 'ok')
          throw new Error(state.status === 'gated' ? state.gate.message || '房间访问权限已变更' : state.message || '无法确认房间访问权限')
        const userId = options.getSelectedUserId()
        if (state.closed && !options.isOfficialAccount(userId)) {
          if (userId !== null) {
            if (options.getViewMode() === 'small' && options.getSmallChannelId() === channel.channelId)
              options.onPermissionCleared(channel.channelId, true)
            options.applyRoomClosure(userId, channel.channelId, true)
          }
          if (options.getViewMode() === 'small' && options.getSmallChannelId() === channel.channelId)
            options.showClosedSmallRoom()
          options.clearRoomSyncPending()
          lastMessagePollAt = 0
          return
        }
        const permission = state.permission
        if ((permission.channelId && permission.channelId !== channel.channelId)
          || (permission.serverId && permission.serverId !== channel.serverId)) {
          throw new Error('无法确认房间访问权限')
        }
      }
      await fetchRoomPage(channel, 0, 'append')
      if (needsSync && activeSession.value?.channel === channel && lastMessagePollAt !== 0)
        options.clearRoomSyncPending()
    }
    catch (error) {
      if (options.handleSmallRoomAccessDenied(channel, error))
        return
      if (lastMessagePollChannel === channelKey)
        lastMessagePollAt = 0
      debugLog('pocket-rooms', '房间新消息轮询失败', error)
    }
  }

  async function loadMoreHistory(): Promise<void> {
    const session = activeSession.value
    if (!session || loadingMore.value || historyExhausted.value)
      return
    const channel = session.channel
    loadingMore.value = true
    try {
      await fetchRoomPage(channel, session.historyCursor, 'prepend')
    }
    catch (error) {
      if (options.handleSmallRoomAccessDenied(channel, error))
        return
      chatStatusText.value = error instanceof Error ? error.message : String(error)
      debugLog('pocket-rooms', '房间历史加载失败', error)
    }
    finally {
      loadingMore.value = false
    }
  }

  async function reloadMessagesForScope(): Promise<void> {
    const session = activeSession.value
    if (!session)
      return
    const epoch = ++sessionEpoch
    session.epoch = epoch
    session.seenKeys = new Set()
    session.historyCursor = 0
    session.historyMissStreak = 0
    essenceLoading.value = false
    historyExhausted.value = false
    chatStatus.value = 'loading'
    chatStatusText.value = ''
    scopeReloading.value = true
    try {
      await fetchRoomPage(session.channel, 0, 'replace')
    }
    catch (error) {
      if (epoch !== sessionEpoch)
        return
      if (options.handleSmallRoomAccessDenied(session.channel, error))
        return
      scopeReloading.value = false
      messages.value = []
      session.seenKeys = new Set()
      chatStatus.value = 'error'
      chatStatusText.value = error instanceof Error ? error.message : String(error)
      return
    }
    if (epoch !== sessionEpoch)
      return
    scopeReloading.value = false
    chatStatus.value = 'ready'
    chatStatusText.value = ''
    syncMessagePoll()
  }

  function dispose(): void {
    sessionEpoch++
    pauseMessagePoll()
    leaveSmallPreview()
    activeSession.value = null
  }

  return {
    activeSession,
    messages,
    chatStatus,
    chatStatusText,
    historyExhausted,
    loadingMore,
    chatEpoch,
    scopeReloading,
    messageTrimAllowed,
    smallPreviewMode,
    messageScope,
    setDefaultScope,
    essenceMessages,
    essenceLoading,
    essenceExhausted,
    roomPermission,
    canSpeak,
    canSendGift,
    captureEpoch,
    isCurrentEpoch,
    getActiveChannel,
    beginSession,
    leaveSmallPreview,
    resetPollThrottle,
    clearChat,
    clearAccountCaches,
    mergeMessages,
    removeDeletedMessage,
    fetchRoomPage,
    fetchEssencePage,
    loadMoreEssence,
    loadRoomPermission,
    pollRoomMessages,
    syncMessagePoll,
    pauseMessagePoll,
    loadMoreHistory,
    reloadMessagesForScope,
    dispose,
  }
}
