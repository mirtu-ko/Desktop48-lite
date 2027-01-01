/**
 * 房间 QChat 客户端：串行订阅同步、手动重连、实时推送、发言冷却、发送 / 回复 / 删除。
 *
 * 从 lite `use-pocket-rooms.ts` 抽出；行为保持 lite 原有增强：
 * - 进房自动订阅、只读预览同频道切换模式重订、先订新房再退旧房；
 * - 可恢复的建连 / 订阅失败强制重建一次会话；发送遇连接失效自动重连后重发一次；
 * - `sync-needed` 立即清轮询节流并复核补拉。
 * 不持有房间消息数组、轮询定时器或门禁状态；这些经 options 回调协作。
 */
import type { PocketRoomBatch, PocketRoomQChatStatus, PocketRoomReplyTarget } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { isPlaceholderText, normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { ref } from 'vue'

/** 发送冷却下限（与 Rust `room_qchat.rs` 的 SEND_INTERVAL_MS 同值） */
const SEND_COOLDOWN_MS = 1500

export interface RoomQChatChannelRef {
  serverId: string
  channelId: string
}

export type RoomQChatChatStatus = 'idle' | 'loading' | 'ready' | 'error'
export type RoomQChatMessageScope = 'member' | 'all'

export interface UseRoomQChatClientOptions {
  getActiveChannel: () => RoomQChatChannelRef | null
  getIsPreviewMode: () => boolean
  getPreferVisitor: () => boolean
  getChatStatus: () => RoomQChatChatStatus
  getSelectedUserId: () => number | null
  getMessageScope: () => RoomQChatMessageScope
  getMessageCount: () => number
  getCanSpeak: () => boolean
  /** 服务端房间级发言冷却秒数（room/info cdTime） */
  getCooldownSeconds: () => number
  getIsSmallLocked: () => boolean
  messagePollAllowed: () => boolean
  pollRoomMessages: (force?: boolean) => Promise<void>
  /** 推送被主进程判为无法确认权限后，清掉本页轮询节流（下一轮立即在 5s 内复核） */
  resetPollThrottle: () => void
  mergeMessages: (incoming: PocketRoomMessageView[], mode: 'replace' | 'prepend' | 'append') => number
  /** 删除成功后同步从消息流 / 去重键 / 已删墓碑中摘除 */
  removeDeletedMessage: (messageId: string) => void
  /** 可选：由编排层注入的共享 roomSyncPending ref，避免跨模块延迟绑定 bridge */
  roomSyncPending?: import('vue').Ref<boolean>
}

/** 自己发的消息（userId 口径与 normalizePocketRoomMessage 一致） */
export function isOwnRoomMessage(message: PocketRoomMessageView): boolean {
  const myId = pocketAuthState.value.userId
  return !!myId && !!message.userId && message.userId === myId
}

/** 进入房间失败是否属于「旧连接已死 / 无响应」：值得强制重建一次会话再试 */
function isRecoverableQChatEnterFailure(message: string): boolean {
  return message.includes('请求超时')
    || message.includes('连接超时')
    || message.includes('连接云信超时')
    || message.includes('房间连接已断开')
    || message.includes('房间连接已变更')
    || message.includes('云信会话未连接')
}

/** 发送错误是否属于「主进程连接 / 订阅已失效」：发生在请求发出前，重连后重发一次安全 */
function isQChatConnectionInvalidError(message: string): boolean {
  return message.includes('房间连接已失效')
    || message.includes('房间连接已断开')
    || message.includes('云信会话未连接')
}

export function useRoomQChatClient(options: UseRoomQChatClientOptions) {
  const qchatStatus = ref<PocketRoomQChatStatus>('disconnected')
  const qchatHint = ref('')
  const roomSyncPending = options.roomSyncPending ?? ref(false)
  const sendBusy = ref(false)
  const sendCooldownLeft = ref(0)
  const replyTarget = ref<PocketRoomReplyTarget | null>(null)

  let qchatChannel: { serverId: string, channelId: string, readOnly: boolean } | null = null
  let qchatSyncChain: Promise<void> = Promise.resolve()
  let qchatAttempt = 0
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined

  /** 当前频道是否持有本窗口自己的、已确认的普通（非只读）QChat 订阅。 */
  function hasActiveSubscription(): boolean {
    const channel = options.getActiveChannel()
    const subscribed = qchatChannel
    return !!channel && !!subscribed
      && subscribed.serverId === channel.serverId
      && subscribed.channelId === channel.channelId
      && !subscribed.readOnly
  }

  /** 当前房间是否由 QChat 推送覆盖：订阅的是当前频道、模式一致且已连接。 */
  function qchatCoversActiveChannel(): boolean {
    const channel = options.getActiveChannel()
    const subscribed = qchatChannel
    return !!channel && !!subscribed
      && subscribed.serverId === channel.serverId
      && subscribed.channelId === channel.channelId
      && subscribed.readOnly === options.getIsPreviewMode()
      && qchatStatus.value === 'connected'
  }

  /** 切频道 / 退出只读预览 / 同频道换订阅模式：立即撤掉可写 connected，直到新订阅确认。 */
  function notifyChannelSwitching(): void {
    if (qchatStatus.value === 'connected' && !hasActiveSubscription()) {
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
    }
  }

  /**
   * 可回复消息：有 msgIdClient 的文本 / 回复 / 礼物消息且正文非占位；
   * 只读预览不允许回复。
   */
  function canReplyMessage(message: PocketRoomMessageView): boolean {
    if (options.getIsPreviewMode())
      return false
    return !!message.msgIdClient
      && (message.kind === 'text' || message.kind === 'reply' || message.kind === 'gift')
      && !isPlaceholderText(message.text)
  }

  /** 可删除：自己发的且 ID 与时刻齐全；只读预览不允许删除。 */
  function canDeleteMessage(message: PocketRoomMessageView): boolean {
    if (options.getIsPreviewMode())
      return false
    return isOwnRoomMessage(message) && !!message.msgIdClient && message.msgTime > 0
  }

  function startReply(message: PocketRoomMessageView): void {
    if (!canReplyMessage(message))
      return
    replyTarget.value = {
      msgIdClient: message.msgIdClient,
      senderName: message.nick || '用户',
      text: message.text,
    }
  }

  function cancelReply(): void {
    replyTarget.value = null
  }

  function clearSendCooldown(): void {
    if (cooldownTimer) {
      clearTimeout(cooldownTimer)
      cooldownTimer = undefined
    }
    sendCooldownLeft.value = 0
  }

  /** 开冷却倒数（自调度 setTimeout；切房 / 卸载由 clearSendCooldown 收） */
  function startSendCooldown(): void {
    const cdMs = Math.max(SEND_COOLDOWN_MS, options.getCooldownSeconds() * 1000)
    const until = Date.now() + cdMs
    const tick = () => {
      const left = until - Date.now()
      if (left <= 0) {
        sendCooldownLeft.value = 0
        cooldownTimer = undefined
        return
      }
      sendCooldownLeft.value = left
      cooldownTimer = setTimeout(tick, 200)
    }
    tick()
  }

  function resetSessionState(): void {
    roomSyncPending.value = false
    replyTarget.value = null
    clearSendCooldown()
  }

  async function leaveQChatChannel(channel: RoomQChatChannelRef): Promise<void> {
    try {
      await window.mainAPI.pocketRoomQChatLeave(channel.serverId, channel.channelId)
    }
    catch (error) {
      debugLog('pocket-rooms', '退订房间频道失败', error)
    }
  }

  /**
   * 进入指定频道并收敛到当前尝试代数。若回包到达时已切房或被更新尝试取代，
   * 且本次订阅成功且频道已不是当前目标，立即退订避免幽灵订阅。
   */
  async function enterQChatChannel(
    channel: RoomQChatChannelRef,
    attempt: number,
    forceReconnect = false,
    preferVisitor = options.getPreferVisitor(),
    readOnly = options.getIsPreviewMode(),
  ): Promise<boolean> {
    try {
      const result = await window.mainAPI.pocketRoomQChatEnter(channel.serverId, channel.channelId, forceReconnect, preferVisitor, readOnly)
      const active = options.getActiveChannel()
      if (attempt !== qchatAttempt || active !== channel) {
        if (result.ok && active !== channel)
          void leaveQChatChannel(channel)
        return false
      }
      if (!result.ok) {
        // 订阅 / 建连超时多为旧连接半开或服务端漏回包：强制重建一次会话再试
        if (!forceReconnect && isRecoverableQChatEnterFailure(result.message ?? ''))
          return enterQChatChannel(channel, attempt, true, preferVisitor, readOnly)
        qchatStatus.value = 'disconnected'
        qchatHint.value = result.message || '房间连接失败'
        return false
      }
      qchatChannel = { ...channel, readOnly }
      qchatStatus.value = 'connected'
      qchatHint.value = ''
      return true
    }
    catch (error) {
      if (attempt === qchatAttempt && options.getActiveChannel() === channel) {
        qchatStatus.value = 'disconnected'
        qchatHint.value = error instanceof Error ? error.message : String(error)
      }
      return false
    }
  }

  async function reconcileQChatChannel(): Promise<void> {
    const next = options.getActiveChannel()
    const previous = qchatChannel
    const nextReadOnly = options.getIsPreviewMode()
    const sameChannel = !!next && !!previous && next.serverId === previous.serverId && next.channelId === previous.channelId
    if (!next && !previous)
      return
    if (sameChannel) {
      // 同频道同订阅模式：连接正常 / 正在建连 / 自动重连中都不重复进房；
      // 同频道只读模式切换必须重新进房更新主进程订阅权限。
      if (previous.readOnly === nextReadOnly
        && (qchatStatus.value === 'connected' || qchatStatus.value === 'connecting' || qchatStatus.value === 'reconnecting')) {
        return
      }
      const attempt = ++qchatAttempt
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
      await enterQChatChannel(next, attempt, false, options.getPreferVisitor(), nextReadOnly)
      return
    }
    if (!next) {
      if (previous)
        void leaveQChatChannel(previous)
      qchatChannel = null
      qchatStatus.value = 'disconnected'
      qchatHint.value = ''
      return
    }
    const attempt = ++qchatAttempt
    // 切到新频道即视为未就绪：不能沿用上一个频道的 connected
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    await enterQChatChannel(next, attempt, false, options.getPreferVisitor(), nextReadOnly)
    if (attempt !== qchatAttempt || options.getActiveChannel() !== next)
      return
    // 只有成功换到新房才退旧房；退订不阻塞同步链
    if (previous && (qchatChannel?.serverId !== previous.serverId || qchatChannel?.channelId !== previous.channelId))
      void leaveQChatChannel(previous)
  }

  /** QChat 订阅与 activeChannel 对齐（唯一收敛点，串行执行防切房竞态）。 */
  function syncQChatChannel(): Promise<void> {
    qchatSyncChain = qchatSyncChain.then(reconcileQChatChannel).catch((error) => {
      debugLog('pocket-rooms', '房间频道订阅同步失败', error)
    })
    return qchatSyncChain
  }

  /**
   * 手动 / 自动重连当前频道：让主进程直接丢弃旧会话（含半开连接与旧频道订阅）后重建。
   * 绕过 qchatSyncChain：原链路可能正卡在在途 enter 上。
   */
  async function retryQChatChannel(): Promise<boolean> {
    const channel = options.getActiveChannel()
    if (!channel)
      return false
    const attempt = ++qchatAttempt
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    qchatChannel = null
    return enterQChatChannel(channel, attempt, true, options.getPreferVisitor(), options.getIsPreviewMode())
  }

  async function deliverRoomMessage(
    channel: RoomQChatChannelRef,
    body: string,
    reply: PocketRoomReplyTarget | null,
  ): Promise<{ ok: boolean, message?: string }> {
    const result = await window.mainAPI.pocketSendRoomMessage(channel.serverId, channel.channelId, body, reply ?? undefined)
    // 回包期间已切房：旧频道的 ACK 不得插进新房间的消息流
    if (options.getActiveChannel() !== channel)
      return { ok: true }
    // 自己刚发的消息不受「只看房主」过滤：发送就要有回音
    const view = normalizePocketRoomQChatMessage(result.message)
    if (view)
      options.mergeMessages([view], 'append')
    replyTarget.value = null
    startSendCooldown()
    return { ok: true }
  }

  async function sendMessage(text: string): Promise<{ ok: boolean, message?: string }> {
    if (options.getIsPreviewMode())
      return { ok: false, message: '通过小房间入房验证后才能发言' }
    const channel = options.getActiveChannel()
    if (!channel || options.getChatStatus() !== 'ready')
      return { ok: false, message: '请先进入房间' }
    if (!pocketAuthState.value.loggedIn)
      return { ok: false, message: '登录口袋48账号后才能发言' }
    if (!options.getCanSpeak())
      return { ok: false, message: '房主已开启全员禁言，暂时不能发言' }
    if (qchatStatus.value !== 'connected') {
      return {
        ok: false,
        message: qchatHint.value || (qchatStatus.value === 'connecting' ? '房间正在连接，请稍候' : '房间未连接，暂不能发言'),
      }
    }
    if (sendBusy.value)
      return { ok: false }
    const body = text.trim()
    if (!body)
      return { ok: false }
    const reply = replyTarget.value
    sendBusy.value = true
    try {
      try {
        return await deliverRoomMessage(channel, body, reply)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!isQChatConnectionInvalidError(message))
          return { ok: false, message }
        // 等待回包期间已切房：不得调用 retryQChatChannel 误拆新房间的健康连接
        if (options.getActiveChannel() !== channel)
          return { ok: false, message: '房间已切换，请重新发送' }
        // 会话 / 订阅已丢失：自动重连当前频道后再发一次（失败发生在请求发出前，不会重复）
        const reconnected = await retryQChatChannel()
        if (!reconnected) {
          return {
            ok: false,
            message: qchatHint.value ? `${message}（重连失败：${qchatHint.value}）` : message,
          }
        }
        if (options.getActiveChannel() !== channel)
          return { ok: false, message: '房间已切换，请重新发送' }
        try {
          return await deliverRoomMessage(channel, body, reply)
        }
        catch (retryError) {
          return { ok: false, message: retryError instanceof Error ? retryError.message : String(retryError) }
        }
      }
    }
    finally {
      sendBusy.value = false
    }
  }

  async function deleteOwnMessage(message: PocketRoomMessageView): Promise<{ ok: boolean, message?: string }> {
    if (options.getIsPreviewMode())
      return { ok: false, message: '通过小房间入房验证后才能删除消息' }
    const channel = options.getActiveChannel()
    if (!channel)
      return { ok: false, message: '请先进入房间' }
    if (!canDeleteMessage(message))
      return { ok: false, message: '只能删除自己发送的消息' }
    try {
      await window.mainAPI.pocketDeleteRoomMessage(channel.channelId, message.msgIdClient, message.msgTime)
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    options.removeDeletedMessage(message.id)
    return { ok: true }
  }

  /**
   * 实时推送的可见性（与 HTTP 两档口径对齐）：
   * 「全部消息」全收；「只看房主」只收房主与自己。
   */
  function visibleInScope(view: PocketRoomMessageView): boolean {
    if (options.getMessageScope() === 'all')
      return true
    const selectedId = options.getSelectedUserId()
    const ownerId = selectedId === null ? '' : String(selectedId)
    return view.userId === ownerId || isOwnRoomMessage(view)
  }

  /**
   * QChat 事件批次：连接状态 + 频道消息 + 无法确认权限时的 sync-needed。
   * 消息只认当前订阅频道与 ready 态。
   */
  function onRoomBatch(batch: PocketRoomBatch): void {
    if (batch.kind === 'status') {
      const previous = qchatStatus.value
      // 另一窗口重建共享连接时本窗口可能仍停在 connecting：没有自己的有效普通订阅，
      // 不能把会话级 connected 当成本频道就绪。
      if (batch.status === 'connected' && previous === 'connecting' && !hasActiveSubscription()) {
        qchatHint.value = ''
        return
      }
      qchatStatus.value = batch.status
      qchatHint.value = batch.message || ''
      // 重连成功后立即补拉断线期间的消息，不等下一个 30s 轮询节拍
      if (batch.status === 'connected'
        && previous !== 'connected'
        && options.messagePollAllowed()
        && hasActiveSubscription()
        && qchatCoversActiveChannel()) {
        void options.pollRoomMessages(true)
      }
      return
    }
    if (batch.kind === 'sync-needed') {
      const active = options.getActiveChannel()
      if (active?.channelId === batch.channelId && active.serverId === batch.serverId
        && !options.getIsSmallLocked() && !options.getIsPreviewMode()) {
        roomSyncPending.value = true
        // 立即复核权限并补拉；不把无法确认权限的推送内容当作消息显示。
        options.resetPollThrottle()
        if (options.messagePollAllowed())
          void options.pollRoomMessages(true)
      }
      return
    }
    if (options.getIsPreviewMode() || options.getChatStatus() !== 'ready')
      return
    const active = options.getActiveChannel()
    if (!active)
      return
    const message = batch.message
    if (message.channelId !== active.channelId || message.serverId !== active.serverId)
      return
    const view = normalizePocketRoomQChatMessage(message)
    if (view && visibleInScope(view)) {
      const startedAt = performance.now()
      const fresh = options.mergeMessages([view], 'append')
      const elapsedMs = Math.round(performance.now() - startedAt)
      if (fresh > 0 && elapsedMs >= 16)
        perfLog('room-push', { channelId: message.channelId, ms: elapsedMs, total: options.getMessageCount() })
    }
  }

  const stopRoomBatch = window.mainAPI.pocketRoomBatch(onRoomBatch)

  function dispose(): void {
    stopRoomBatch()
    clearSendCooldown()
    void syncQChatChannel()
  }

  return {
    qchatStatus,
    qchatHint,
    roomSyncPending,
    sendBusy,
    sendCooldownLeft,
    replyTarget,
    hasActiveSubscription,
    qchatCoversActiveChannel,
    notifyChannelSwitching,
    isOwnMessage: isOwnRoomMessage,
    canReplyMessage,
    canDeleteMessage,
    startReply,
    cancelReply,
    clearSendCooldown,
    resetSessionState,
    syncQChatChannel,
    retryQChatChannel,
    sendMessage,
    deleteOwnMessage,
    dispose,
  }
}
