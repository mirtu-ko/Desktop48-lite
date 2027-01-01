/**
 * 口袋「房间」页编排门面：组装左列名录、小房间门禁、单频道消息会话与 QChat 实时层。
 *
 * 对外返回值与类型保持完全兼容；具体职责已拆分至 `./rooms/`：
 * - rooms/types.ts：共享类型与数据源策略接口
 * - rooms/use-room-directory.ts：左列名录、快照水合、服务器图标缓存、七级排序、关闭复核与临时房
 * - rooms/use-small-room-gate.ts：小房间发现、门禁状态机、答题确认与定时重查
 * - rooms/use-room-message-session.ts：一等 ChannelSession、分页/轮询、精华、权限与消息范围
 * - rooms/use-room-qchat.ts：QChat 串行订阅、实时推送、发言冷却与删消息
 *
 * lite 差异（跟版合并时必读）：
 * - 门禁判据在 Rust（room.rs），渲染层只经 pocketInspectRoomChannel 取 ok/gated/missing 原子状态；
 * - 保留 scopeReloading 独立状态（切消息范围重拉期间不收起输入条）；
 * - 保留关闭线索复核（verifyClosureHints）与本地服务器图标缓存（room-server-icon-cache）。
 */
import type { PocketRoomChannel } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ChannelRef, PocketRoomChatStatus, PocketRoomViewMode, RoomMessagePageSource } from './rooms/types'
import type { ChannelSession } from './rooms/use-room-message-session'
import { OFFICIAL_POCKET_USER_ID } from '@common/pocket-rooms'
import { createRoomQChatPreview } from '@renderer/dev/room-qchat-preview'
import { resolveMemberRoomChannel } from '@renderer/services/room-channel'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { pocketAccountKey, pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { perfLog } from '@renderer/utils/debug'
import { useDocumentVisibility } from '@vueuse/core'
import { computed, getCurrentInstance, onActivated, onDeactivated, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoomDirectory } from './rooms/use-room-directory'
import { useRoomMessageSession } from './rooms/use-room-message-session'
import { isOwnRoomMessage, useRoomQChatClient } from './rooms/use-room-qchat'
import { useSmallRoomGate } from './rooms/use-small-room-gate'

export type { PocketRoom, PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from './rooms/types'

/** 频道已不存在：房主更新/删除小房间后旧频道即此结局（服务端原文，与主进程同一判据） */
function isChannelMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('频道不存在')
}

export function usePocketRooms() {
  const { findMemberByUserId } = useMemberDirectoryStore()

  const inComponent = !!getCurrentInstance()
  const pageActive = ref(false)
  const documentVisibility = useDocumentVisibility()
  let releaseLiveStatusPolling: (() => void) | null = null

  const loggedIn = computed(() => pocketAuthState.value.loggedIn)
  const selectedUserId = ref<number | null>(null)
  const viewMode = ref<PocketRoomViewMode>('room')

  // 跨子模块共享的最小响应式状态：顶部一次性创建并向下注入，避免可变 bridge 延迟绑定与隐式初始化顺序
  const smallChannel = ref<PocketRoomChannel | null>(null)
  const activeSession = shallowRef<ChannelSession | null>(null)
  const messages = shallowRef<PocketRoomMessageView[]>([])
  const chatStatus = ref<PocketRoomChatStatus>('idle')
  const smallPreviewMode = ref(false)
  const roomSyncPending = ref(false)

  const messagePollAllowed = () => documentVisibility.value === 'visible' && (!inComponent || pageActive.value)

  // 开发调试：小房间 QChat 只读预览数据源策略
  const smallRoomQChatPreview = createRoomQChatPreview({
    getSelectedUserId: () => selectedUserId.value,
    getSmallChannel: () => smallChannel.value,
    getMessages: () => messages.value,
    isOwnMessage: isOwnRoomMessage,
  })

  const previewSource: RoomMessagePageSource = {
    supportsAppend: false,
    async fetchPage({ channel, mode, cursor, scope }) {
      if (mode === 'append' || !smallRoomQChatPreview.isPreviewChannel(channel))
        return { views: [], rawCount: 0, nextTime: 0, exactExhausted: true }
      const page = await smallRoomQChatPreview.fetchPage(channel, { mode, cursor, scope })
      const filtered = scope === 'member'
        ? page.views.filter(item => item.userId !== OFFICIAL_POCKET_USER_ID)
        : page.views
      return {
        views: filtered,
        rawCount: page.views.length,
        nextTime: page.nextTime,
        exactExhausted: true,
      }
    },
  }

  const directory = useRoomDirectory({
    getSelectedUserId: () => selectedUserId.value,
    getViewMode: () => viewMode.value,
    getSmallChannelServerId: () => smallChannel.value?.serverId ?? '',
    onSelectedRoomRemoved: () => {
      selectedUserId.value = null
      clearRoomSession()
      void syncRoomQChat()
    },
    onLoggedOut: () => {
      selectedUserId.value = null
      clearRoomSession()
      clearAccountCaches()
      void syncRoomQChat()
    },
    onAccountChanged: () => {
      clearAccountCaches()
    },
  })

  let getSmallRoomClosed = () => false

  const gate = useSmallRoomGate({
    smallChannel,
    getSelectedUserId: () => selectedUserId.value,
    getSelectedRoomServerId: () => directory.selectedRoom.value?.serverId ?? '',
    getViewMode: () => viewMode.value,
    setViewModeValue: (mode) => { viewMode.value = mode },
    isOfficialAccount: directory.isOfficialAccount,
    messagePollAllowed,
    getChatStatus: () => chatStatus.value,
    getActiveChannel: () => activeSession.value?.channel ?? null,
    getIsPreviewMode: () => smallPreviewMode.value,
    isSmallRoomClosed: () => getSmallRoomClosed(),
    invalidateChannelMeta: directory.invalidateChannelMeta,
    ensureChannelMeta: directory.ensureChannelMeta,
    clearChat: clearRoomSession,
    syncMessagePoll: syncRoomMessagePoll,
    reopenActiveView,
    openChannel,
    leaveSmallPreview: exitSmallPreview,
    showClosedSmallRoom,
  })

  /** 小房间关闭态：room/info 实时结论优先，其次发现缓存里的 closed（hasMsgBoard=0） */
  const smallRoomClosed = computed(() => {
    if (directory.isOfficialAccount(selectedUserId.value))
      return false
    const channel = smallChannel.value
    if (!channel)
      return false
    if (gate.smallGateClosed.value)
      return true
    const override = directory.getClosureOverride(channel.channelId)
    if (override === 'open')
      return false
    if (override === 'closed')
      return true
    return channel.closed === true
  })
  getSmallRoomClosed = () => smallRoomClosed.value

  const smallRoomPreview = computed(() => directory.smallRoomPreviewOf(smallChannel.value))

  const roomClosed = computed(() =>
    viewMode.value === 'small'
      ? smallRoomClosed.value
      : directory.closureOf(selectedUserId.value) !== undefined,
  )

  const session = useRoomMessageSession({
    sharedState: {
      activeSession,
      messages,
      chatStatus,
      smallPreviewMode,
    },
    getSelectedUserId: () => selectedUserId.value,
    getViewMode: () => viewMode.value,
    getSmallChannelId: () => smallChannel.value?.channelId ?? '',
    isOfficialAccount: directory.isOfficialAccount,
    isRoomClosed: () => roomClosed.value,
    isSmallLocked: () => gate.smallLocked.value,
    messagePollAllowed,
    qchatCoversActiveChannel: qchatCoversActiveChannelNow,
    getRoomSyncPending: () => roomSyncPending.value,
    clearRoomSyncPending: () => {
      roomSyncPending.value = false
    },
    onAppendPreview: (text, msgTime) => directory.updateSelectedRoomPreview(selectedUserId.value, text, msgTime),
    onPermissionCleared: (channelId, closed) => gate.markChannelPermissionCleared(channelId, closed),
    applyRoomClosure: directory.applyRoomClosure,
    showClosedSmallRoom,
    handleSmallRoomAccessDenied: (channel, error) => gate.handleSmallRoomAccessDenied(channel, error),
    onUserScopeChange: handleUserScopeChange,
    onClearChatExtra: resetQChatState,
    previewSource,
  })

  const qchat = useRoomQChatClient({
    roomSyncPending,
    getActiveChannel: () => session.getActiveChannel(),
    getIsPreviewMode: () => smallPreviewMode.value,
    getPreferVisitor: () => {
      const room = directory.selectedRoom.value
      return !!room && (room.temporary === true || room.followSource === 'local')
    },
    getChatStatus: () => chatStatus.value,
    getSelectedUserId: () => selectedUserId.value,
    getMessageScope: () => session.messageScope.value,
    getMessageCount: () => messages.value.length,
    getCanSpeak: () => session.canSpeak.value,
    getCooldownSeconds: () => session.roomPermission.value?.cdTime ?? 0,
    getIsSmallLocked: () => gate.smallLocked.value,
    messagePollAllowed,
    pollRoomMessages: force => session.pollRoomMessages(force),
    resetPollThrottle: () => session.resetPollThrottle(),
    mergeMessages: (incoming, mode) => session.mergeMessages(incoming, mode),
    removeDeletedMessage: id => session.removeDeletedMessage(id),
  })

  function clearRoomSession(): void {
    session.clearChat()
  }

  function syncRoomQChat(): Promise<void> {
    return qchat.syncQChatChannel()
  }

  function syncRoomMessagePoll(): void {
    session.syncMessagePoll()
  }

  function exitSmallPreview(): void {
    session.leaveSmallPreview()
  }

  function resetQChatState(): void {
    qchat.resetSessionState()
  }

  function qchatCoversActiveChannelNow(): boolean {
    return qchat.qchatCoversActiveChannel()
  }

  const roomChannelName = computed(() => directory.roomChannelNameOf(session.roomPermission.value))
  const smallChannelName = computed(() => directory.smallChannelNameOf(gate.smallChannel.value, session.roomPermission.value))
  const roomChannelIcon = computed(() => directory.roomChannelIconOf())
  const smallChannelIcon = computed(() => directory.smallChannelIconOf(gate.smallChannel.value))

  /** 开发调试：开关开启且小房间处于锁定态时允许只读预览历史消息 */
  const smallPreviewAvailable = computed<boolean>(() =>
    smallRoomQChatPreview.enabled.value
    && viewMode.value === 'small'
    && !!gate.smallChannel.value
    && !smallRoomClosed.value
    && gate.smallGateLocked.value
    && (!gate.smallQuestionLoading.value || session.smallPreviewMode.value),
  )

  /** 当前真正打开的频道：同房复查只暂停操作，保留已进入频道的身份，避免误关在途订单 */
  const currentChannelId = computed(() => {
    if (viewMode.value === 'small') {
      const channelId = gate.smallChannel.value?.channelId ?? ''
      const active = session.getActiveChannel()
      const rechecking = gate.smallQuestionLoading.value && session.chatStatus.value === 'ready'
        && !session.smallPreviewMode.value
        && active?.channelId === channelId
      return gate.smallLocked.value && !rechecking ? '' : channelId
    }
    return directory.selectedRoom.value?.channelId ?? ''
  })

  function clearAccountCaches(): void {
    session.clearAccountCaches()
    gate.clearAccountCaches()
    directory.clearAccountCaches()
  }

  function showClosedSmallRoom(): void {
    if (session.getActiveChannel())
      session.clearChat()
    session.chatStatus.value = 'ready'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    void qchat.syncQChatChannel()
  }

  async function openSmallPreview(userId: number, target: PocketRoomChannel): Promise<void> {
    if (!smallPreviewAvailable.value)
      return
    const channel: ChannelRef = { serverId: target.serverId, channelId: target.channelId }
    const currentActive = session.getActiveChannel()
    if (session.smallPreviewMode.value
      && currentActive?.serverId === channel.serverId
      && currentActive?.channelId === channel.channelId
      && (session.chatStatus.value === 'loading' || session.chatStatus.value === 'ready')) {
      return
    }
    session.clearChat()
    const epoch = session.captureEpoch()
    session.beginSession(channel, true)
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    try {
      await qchat.syncQChatChannel()
      if (!session.isCurrentEpoch(epoch) || !session.smallPreviewMode.value || session.getActiveChannel() !== channel
        || selectedUserId.value !== userId || viewMode.value !== 'small') {
        return
      }
      if (qchat.qchatStatus.value !== 'connected') {
        session.chatStatus.value = 'error'
        session.chatStatusText.value = qchat.qchatHint.value || '云信房间订阅失败'
        return
      }
      await session.fetchRoomPage(channel, 0, 'replace')
      if (!session.isCurrentEpoch(epoch) || !session.smallPreviewMode.value || session.getActiveChannel() !== channel
        || selectedUserId.value !== userId || viewMode.value !== 'small') {
        return
      }
      session.chatStatus.value = 'ready'
      session.chatStatusText.value = ''
    }
    catch (error) {
      if (!session.isCurrentEpoch(epoch) || session.getActiveChannel() !== channel)
        return
      session.chatStatus.value = 'error'
      session.chatStatusText.value = error instanceof Error ? error.message : String(error)
    }
  }

  async function openChannel(userId: number, channel: ChannelRef): Promise<void> {
    session.leaveSmallPreview()
    const epoch = session.captureEpoch()
    const startedAt = performance.now()
    session.beginSession(channel, false)
    qchat.notifyChannelSwitching()
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''
    void session.fetchEssencePage(channel, 'replace')
    void session.loadRoomPermission(userId, channel.channelId)
    try {
      await session.fetchRoomPage(channel, 0, 'replace')
    }
    catch (error) {
      if (session.isCurrentEpoch(epoch)) {
        if (gate.handleSmallRoomAccessDenied(channel, error))
          return
        if (viewMode.value === 'small' && gate.smallChannel.value?.channelId === channel.channelId && isChannelMissing(error)) {
          const next = await gate.refreshAfterDrop(userId, channel.channelId, channel.serverId)
          if (!session.isCurrentEpoch(epoch))
            return
          if (next && next.channelId !== channel.channelId && selectedUserId.value === userId) {
            gate.smallChannel.value = next
            viewMode.value = 'small'
            session.clearChat()
            await reopenActiveView()
            return
          }
          const bigChannel = directory.channelCache.get(userId)
          if (bigChannel) {
            await openChannel(userId, bigChannel)
            return
          }
          await selectRoom(userId)
          return
        }
        session.chatStatus.value = 'error'
        session.chatStatusText.value = error instanceof Error ? error.message : String(error)
      }
      return
    }
    if (!session.isCurrentEpoch(epoch) || selectedUserId.value !== userId)
      return
    session.chatStatus.value = 'ready'
    session.chatStatusText.value = ''
    session.syncMessagePoll()
    perfLog('room-open', {
      userId,
      channelId: channel.channelId,
      mode: viewMode.value,
      ms: Math.round(performance.now() - startedAt),
      messages: session.messages.value.length,
      scope: session.messageScope.value,
    })
    void qchat.syncQChatChannel()
  }

  async function selectRoom(userId: number | null, initialMode: PocketRoomViewMode = 'room'): Promise<void> {
    const showingGate = gate.smallLocked.value && session.chatStatus.value === 'idle'
    if (userId === selectedUserId.value && (session.chatStatus.value === 'ready' || showingGate)) {
      if (userId !== null && initialMode !== viewMode.value) {
        if (initialMode === 'small' && !gate.smallChannel.value)
          await gate.ensureSmallChannel(userId)
        if (initialMode === 'room' || gate.smallChannel.value) {
          await setViewMode(initialMode)
          return
        }
      }
      if (showingGate && gate.smallQuestionLoading.value)
        return
      if (userId !== null) {
        gate.recheckSameRoomSmallChannel(userId)
        if (qchat.qchatStatus.value === 'disconnected')
          void qchat.syncQChatChannel()
      }
      return
    }
    session.clearChat()
    selectedUserId.value = userId
    session.setDefaultScope(userId !== null && directory.isOfficialAccount(userId) ? 'all' : 'member')
    viewMode.value = userId !== null ? initialMode : 'room'
    gate.resetForRoomSwitch()
    if (userId === null) {
      void qchat.syncQChatChannel()
      return
    }

    const epoch = session.captureEpoch()
    session.chatStatus.value = 'loading'
    session.chatStatusText.value = ''

    // 深链直达小房间：等待小房间发现完成，避免先打开大房间再二次切视图引起闪烁与冗余请求
    if (initialMode === 'small') {
      const bigChannelPromise = directory.channelCache.get(userId)
        ? Promise.resolve(directory.channelCache.get(userId) ?? null)
        : window.mainAPI.pocketGetRoomChannel(userId).catch(() => null)
      const [, bigChannel] = await Promise.all([
        gate.ensureSmallChannel(userId),
        bigChannelPromise,
      ])
      if (!session.isCurrentEpoch(epoch))
        return
      if (bigChannel?.serverId && bigChannel?.channelId) {
        directory.channelCache.set(userId, bigChannel)
        void directory.ensureChannelMeta(bigChannel.serverId)
      }
      if (gate.smallChannel.value) {
        await reopenActiveView()
        return
      }
      viewMode.value = 'room'
      if (!bigChannel?.serverId || !bigChannel?.channelId) {
        session.chatStatus.value = 'error'
        session.chatStatusText.value = '未解析到该成员的房间频道'
        return
      }
      await openChannel(userId, bigChannel)
      return
    }

    void gate.ensureSmallChannel(userId)

    let channel = directory.channelCache.get(userId) ?? null
    if (!channel) {
      try {
        channel = await window.mainAPI.pocketGetRoomChannel(userId)
      }
      catch (error) {
        if (session.isCurrentEpoch(epoch)) {
          session.chatStatus.value = 'error'
          session.chatStatusText.value = error instanceof Error ? error.message : String(error)
        }
        return
      }
      if (!session.isCurrentEpoch(epoch))
        return
      if (!channel?.serverId || !channel?.channelId) {
        session.chatStatus.value = 'error'
        session.chatStatusText.value = '未解析到该成员的房间频道'
        return
      }
      directory.channelCache.set(userId, channel)
    }

    void directory.ensureChannelMeta(channel.serverId)
    await openChannel(userId, channel)
  }

  async function reopenActiveView(): Promise<void> {
    const userId = selectedUserId.value
    if (userId === null)
      return
    const mode = viewMode.value
    if (mode === 'small' && gate.smallChannel.value) {
      const channel = gate.smallChannel.value
      const knownClosed = channel.closed && smallRoomClosed.value
      if (!knownClosed) {
        const epoch = session.captureEpoch()
        await gate.ensureSmallQuestion()
        if (!session.isCurrentEpoch(epoch) || viewMode.value !== 'small'
          || selectedUserId.value !== userId
          || gate.smallChannel.value?.channelId !== channel.channelId
          || gate.smallChannel.value?.serverId !== channel.serverId) {
          return
        }
      }
      if (knownClosed || gate.smallGateClosed.value) {
        showClosedSmallRoom()
        return
      }
      if (gate.smallLocked.value) {
        if (smallPreviewAvailable.value) {
          await openSmallPreview(userId, channel)
        }
        else {
          session.chatStatus.value = 'idle'
          session.chatStatusText.value = ''
        }
        return
      }
      await openChannel(userId, channel)
      return
    }
    const channel = directory.channelCache.get(userId) ?? null
    if (channel) {
      if (mode === 'small')
        viewMode.value = 'room'
      await openChannel(userId, channel)
      return
    }
    viewMode.value = 'room'
    await selectRoom(userId)
  }

  async function setViewMode(mode: PocketRoomViewMode): Promise<void> {
    if (viewMode.value === mode)
      return
    viewMode.value = mode
    gate.smallAccessDeniedMessage.value = ''
    if (selectedUserId.value === null)
      return
    session.clearChat()
    await reopenActiveView()
  }

  async function openTemporaryRoom(userId: number, initialMode: PocketRoomViewMode = 'room'): Promise<{ ok: boolean, message?: string }> {
    await refreshPocketAuthState()
    if (!pocketAuthState.value.loggedIn)
      return { ok: false, message: '登录口袋48账号后才能查看房间' }

    const channel = await resolveMemberRoomChannel(userId)
    if (!channel)
      return { ok: false, message: '未查询到该成员的大房间' }

    directory.channelCache.set(userId, channel)

    if (directory.rooms.value.some(room => room.userId === userId)) {
      directory.temporaryRoom.value = null
      await selectRoom(userId, initialMode)
      return { ok: true }
    }

    const member = await findMemberByUserId(userId).catch(() => null)
    directory.temporaryRoom.value = {
      userId,
      nickname: member?.realName || member?.nickname || `口袋用户 ${userId}`,
      avatar: member?.avatar || '',
      teamName: member?.teamName || '',
      teamColor: member?.teamColor || '',
      serverId: channel.serverId,
      channelId: channel.channelId,
      preview: '',
      previewTime: 0,
      live: directory.liveByUserId.value.get(userId) ?? null,
      temporary: true,
    }
    directory.insertTemporaryRoom()
    const temp = directory.temporaryRoom.value
    if (temp)
      void directory.refreshRoomAvatars([temp], false)
    await selectRoom(userId, initialMode)
    return { ok: true }
  }

  function handleUserScopeChange(): void {
    if (selectedUserId.value === null)
      return
    if (!session.getActiveChannel()) {
      if (gate.smallLocked.value) {
        if (smallPreviewAvailable.value && gate.smallChannel.value)
          void openSmallPreview(selectedUserId.value, gate.smallChannel.value)
        else
          void gate.ensureSmallQuestion()
        return
      }
      session.clearChat()
      void reopenActiveView()
      return
    }
    void session.reloadMessagesForScope()
  }

  function syncLiveStatusPolling(): void {
    const shouldPoll = pageActive.value && pocketAuthState.value.loggedIn && directory.rooms.value.length > 0
    if (shouldPoll && !releaseLiveStatusPolling) {
      releaseLiveStatusPolling = directory.acquireLiveStatusPolling()
    }
    else if (!shouldPoll && releaseLiveStatusPolling) {
      releaseLiveStatusPolling()
      releaseLiveStatusPolling = null
    }
  }

  function activatePage(): void {
    if (pageActive.value)
      return
    pageActive.value = true
    if (directory.listNeedsReload())
      void directory.load()
    if (session.getActiveChannel() && documentVisibility.value === 'visible')
      void session.pollRoomMessages(true)
    session.syncMessagePoll()
    gate.syncSmallGateRecheck()
  }

  // 门禁确认生效（非查询中）后立即丢弃已加载消息并退订 QChat
  watch(() => gate.smallLocked.value && !gate.smallQuestionLoading.value, (locked) => {
    if (locked && session.getActiveChannel() && !session.smallPreviewMode.value) {
      session.clearChat()
      void qchat.syncQChatChannel()
    }
  })

  // 复查确认小房间已关闭：清空消息、退订并展示关闭空态
  watch(gate.smallGateClosed, (closed) => {
    if (closed && viewMode.value === 'small' && !session.smallPreviewMode.value)
      showClosedSmallRoom()
  })

  // 预览可用性变化：自动进入或退出只读预览
  watch(smallPreviewAvailable, (available) => {
    const userId = selectedUserId.value
    if (available && userId !== null && viewMode.value === 'small' && gate.smallChannel.value && gate.smallLocked.value) {
      void openSmallPreview(userId, gate.smallChannel.value)
      return
    }
    if (!available && session.smallPreviewMode.value) {
      session.clearChat()
      void qchat.syncQChatChannel()
    }
  })

  // 窗口隐藏暂停轮询；恢复可见立即补拉
  watch(documentVisibility, (visibility) => {
    if (visibility === 'visible' && messagePollAllowed() && session.getActiveChannel())
      void session.pollRoomMessages(true)
    session.syncMessagePoll()
    gate.syncSmallGateRecheck()
  })

  watch([pageActive, loggedIn, () => directory.rooms.value.length], () => {
    syncLiveStatusPolling()
  }, { immediate: true })

  // 退出或切换账号时撤销上一账号的订阅和页面数据
  watch([loggedIn, () => pocketAccountKey(pocketAuthState.value)], ([value], [wasLoggedIn]) => {
    if (wasLoggedIn) {
      directory.rooms.value = []
      selectedUserId.value = null
      directory.temporaryRoom.value = null
      session.clearChat()
      clearAccountCaches()
      qchat.qchatStatus.value = 'disconnected'
      qchat.qchatHint.value = ''
      void qchat.syncQChatChannel()
    }
    if (value || wasLoggedIn)
      void directory.load()
  })

  if (inComponent) {
    // 异步 authReady 后在已激活的 <KeepAlive> 内首次挂载子组件时，Vue 只触发 onMounted 不触发 onActivated
    onMounted(() => activatePage())
    onActivated(() => activatePage())
    onDeactivated(() => {
      pageActive.value = false
      session.pauseMessagePoll()
      gate.pauseSmallGateRecheck()
    })
  }

  onScopeDispose(() => {
    pageActive.value = false
    releaseLiveStatusPolling?.()
    releaseLiveStatusPolling = null
    session.dispose()
    gate.dispose()
    qchat.dispose()
  })

  return {
    rooms: directory.rooms,
    pageActive,
    loading: directory.loading,
    loadError: directory.loadError,
    pocketFollowError: directory.pocketFollowError,
    hiddenRoomCount: directory.hiddenRoomCount,
    loggedIn,
    selectedUserId,
    selectedRoom: directory.selectedRoom,
    temporaryRoom: directory.temporaryRoom,
    messages: session.messages,
    chatEpoch: session.chatEpoch,
    messageTrimAllowed: session.messageTrimAllowed,
    messageScope: session.messageScope,
    scopeReloading: session.scopeReloading,
    viewMode,
    smallChannel: gate.smallChannel,
    roomChannelName,
    smallChannelName,
    roomChannelIcon,
    smallChannelIcon,
    selectedServerMeta: directory.selectedServerMeta,
    roomPermission: session.roomPermission,
    channelMetaLoading: directory.channelMetaLoading,
    smallRequiresAnswer: gate.smallRequiresAnswer,
    smallGateConfirmed: gate.smallGateConfirmed,
    smallAlertsAvailable: gate.smallAlertsAvailable,
    smallGateLocked: gate.smallGateLocked,
    smallLocked: gate.smallLocked,
    smallPreviewMode: session.smallPreviewMode,
    smallPreviewAvailable,
    smallQuestion: gate.smallQuestion,
    smallQuestionLoading: gate.smallQuestionLoading,
    smallAccessDeniedMessage: gate.smallAccessDeniedMessage,
    smallGateNotice: gate.smallGateNotice,
    smallRoomClosed,
    smallRoomPreview,
    chatStatus: session.chatStatus,
    chatStatusText: session.chatStatusText,
    roomClosed,
    isRoomClosedOf: directory.isRoomClosedOf,
    archiveChannelOf: directory.archiveChannelOf,
    historyExhausted: session.historyExhausted,
    loadingMore: session.loadingMore,
    essenceMessages: session.essenceMessages,
    essenceLoading: session.essenceLoading,
    essenceExhausted: session.essenceExhausted,
    loadMoreEssence: session.loadMoreEssence,
    load: directory.load,
    refresh: directory.load,
    selectRoom,
    setViewMode,
    unlockSmall: gate.unlockSmall,
    openTemporaryRoom,
    closeTemporaryRoom: directory.closeTemporaryRoom,
    applyRoomFollowSource: directory.applyRoomFollowSource,
    notePocketFollow: directory.notePocketFollow,
    isOfficialAccount: directory.isOfficialAccount,
    listNeedsReload: directory.listNeedsReload,
    loadMoreHistory: session.loadMoreHistory,
    openSharedLive: directory.openSharedLive,
    isSharedLiveOnAir: directory.isSharedLiveOnAir,
    qchatStatus: qchat.qchatStatus,
    qchatHint: qchat.qchatHint,
    roomSyncPending: qchat.roomSyncPending,
    retryQChatConnection: qchat.retryQChatChannel,
    canSpeak: session.canSpeak,
    canSendGift: session.canSendGift,
    currentChannelId,
    sendBusy: qchat.sendBusy,
    sendCooldownLeft: qchat.sendCooldownLeft,
    replyTarget: qchat.replyTarget,
    isOwnMessage: qchat.isOwnMessage,
    canReplyMessage: qchat.canReplyMessage,
    canDeleteMessage: qchat.canDeleteMessage,
    startReply: qchat.startReply,
    cancelReply: qchat.cancelReply,
    sendMessage: qchat.sendMessage,
    deleteOwnMessage: qchat.deleteOwnMessage,
  }
}
