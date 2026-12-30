/**
 * 小房间门禁状态机：频道发现、原子门禁快照、题面 / 关闭态、答题确认、403 重锁与自动重查。
 *
 * 从 lite `use-pocket-rooms.ts` 抽出；行为保持：
 * - `pocketInspectRoomChannel` 单出口，`gate/question/closed` 同快照；unknown 阻塞普通进房；
 * - 同房静默复查不闪 loading，瞬时失败保留已确认状态；
 * - discovery / gate 请求序号与 inflight 合并；换题 / 换房 / 403 竞态防护；
 * - 窗口聚焦与 60s 定时重查可恢复不可作答门槛 / 403，关闭态展示关闭空态。
 */
import type { PocketRoomChannel, PocketRoomGate, PocketRoomQuestion } from '@preload/ipc-contract'
import type { Ref } from 'vue'
import { pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog } from '@renderer/utils/debug'
import { isRoomClosed } from '@renderer/utils/room-status'
import { isSmallRoomUnlocked, markSmallRoomUnlocked, unmarkSmallRoomUnlocked } from '@renderer/utils/small-room-unlock'
import { useIntervalFn } from '@vueuse/core'
import { computed, ref, shallowReactive } from 'vue'

/** 同房重选时强制重枚举小房间的最小间隔（同一成员） */
const SAME_ROOM_RECHECK_MS = 60_000
/** 门禁缓存时长：赠送门槛按整点刷新，缓存太久会让刚解锁的小房间一直进不去 */
const SMALL_GATE_TTL = 5 * 60 * 1000
/** 锁定态自动重查门禁的间隔（服务端权限可能延迟生效） */
const SMALL_GATE_RECHECK_MS = 60_000
/** 暗号校验通过后确认门禁解除的轮询延迟（ms） */
const SMALL_GATE_CONFIRM_DELAYS = [0, 750, 2000] as const

export type SmallRoomGateViewMode = 'room' | 'small'
export type SmallRoomGateChatStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 按频道原子缓存的 room/info 快照：gate / question / closed 必须同批提交。 */
interface SmallGateSnapshot {
  gate: PocketRoomGate | null
  question: PocketRoomQuestion | null
  closed: boolean
  at: number
}

export interface SmallRoomGateChannelRef {
  serverId: string
  channelId: string
}

/** 频道已不存在：房主更新 / 删除小房间后旧频道即此结局（兼容 Error 与字符串文案） */
function isChannelMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes('频道不存在')
}

export interface UseSmallRoomGateOptions {
  getSelectedUserId: () => number | null
  /** 当前选中成员的大房间 serverId（用于判断是否刷新频道资料） */
  getSelectedRoomServerId: () => string
  getViewMode: () => SmallRoomGateViewMode
  setViewModeValue: (mode: SmallRoomGateViewMode) => void
  isOfficialAccount: (userId: number | null) => boolean
  messagePollAllowed: () => boolean
  getChatStatus: () => SmallRoomGateChatStatus
  getActiveChannel: () => SmallRoomGateChannelRef | null
  getIsPreviewMode: () => boolean
  /** 小房间是否已关闭（含服务端 archive / 门禁关闭态），省略时回退到 channel.closed || smallGateClosed */ 
  isSmallRoomClosed?: () => boolean
  invalidateChannelMeta: (serverId: string) => void
  ensureChannelMeta: (serverId: string, force?: boolean) => Promise<void>
  clearChat: () => void
  syncMessagePoll: () => void
  reopenActiveView: () => Promise<void>
  openChannel: (userId: number, channel: SmallRoomGateChannelRef) => Promise<void>
  leaveSmallPreview: () => void
  showClosedSmallRoom: () => void
  /** 可选：由编排层注入的共享小房间频道 ref，避免跨模块延迟绑定 bridge */
  smallChannel?: Ref<PocketRoomChannel | null>
}

export function useSmallRoomGate(options: UseSmallRoomGateOptions) {
  const smallChannel = options.smallChannel ?? ref<PocketRoomChannel | null>(null)
  /** 按频道原子缓存 gate + question + closed，避免两个缓存 TTL 不同步混出新旧状态 */
  const smallGateCache = shallowReactive(new Map<string, SmallGateSnapshot>())
  const smallQuestion = ref<PocketRoomQuestion | null>(null)
  const smallQuestionLoading = ref(false)
  const smallGate = ref<PocketRoomGate | null>(null)
  /** 最近一次 room/info ok 快照报告的关闭态；官方号公告频道不算关闭 */
  const smallGateClosedSnapshot = ref(false)
  const smallGateClosed = computed(() =>
    smallGateClosedSnapshot.value && !options.isOfficialAccount(options.getSelectedUserId()),
  )
  const smallAccessDeniedMessage = ref('')

  /** userId → 已发现的小房间频道缓存（只缓存命中；失效时删除） */
  const smallChannelCache = new Map<number, PocketRoomChannel>()
  /** 同频道门禁 / 题面在途请求去重，避免预取与进房各拉一次 */
  const smallQuestionInflight = new Map<string, Promise<void>>()
  /** 同房重选上次强制校正的时刻（按成员） */
  const sameRoomRecheckAt = new Map<number, number>()
  let smallDiscoveryId = 0
  let smallGateRequestId = 0
  let smallGateRechecking = false

  function invalidateSmallGateRequest(channelId?: string): void {
    smallGateRequestId++
    if (channelId)
      smallQuestionInflight.delete(channelId)
    else
      smallQuestionInflight.clear()
  }

  function resetSmallGatePresentation(): void {
    smallQuestion.value = null
    smallGate.value = null
    smallQuestionLoading.value = false
    smallAccessDeniedMessage.value = ''
    smallGateClosedSnapshot.value = false
  }

  const smallRequiresAnswer = computed<boolean>(() =>
    !!smallChannel.value
    && smallQuestion.value !== null
    && !isSmallRoomUnlocked(smallChannel.value.channelId, smallQuestion.value.questionId),
  )

  /** 不可作答 / 待确认的门禁：unknown 也必须展示并阻止普通进房，避免把请求失败当开放。 */
  const smallGateNotice = computed<PocketRoomGate | null>(() => {
    if (smallGateClosed.value)
      return null
    if (smallAccessDeniedMessage.value)
      return { kind: 'unknown', status: 403, message: smallAccessDeniedMessage.value }
    const gate = smallGate.value
    if (!gate || gate.kind === 'question')
      return null
    return gate
  })

  /** 锁定层是否展示：门禁 / 题面查询中、暗号输入层，或不可作答 / 未知门禁说明层。 */
  const smallLocked = computed<boolean>(() =>
    options.getViewMode() === 'small'
    && (smallQuestionLoading.value || smallRequiresAnswer.value || smallGateNotice.value !== null),
  )
  /** 已确认锁定（不含仅查询中） */
  const smallGateLocked = computed<boolean>(() =>
    smallRequiresAnswer.value || smallGateNotice.value !== null,
  )
  /** 可确认的锁：暗号待答，或已明确识别出的不可作答门禁（unknown / 403 不算确认） */
  const smallGateConfirmed = computed<boolean>(() =>
    smallRequiresAnswer.value
    || (smallGateNotice.value !== null && smallGateNotice.value.kind !== 'unknown'),
  )

  function applySmallGateSnapshot(channelId: string, snapshot: SmallGateSnapshot): void {
    if (options.getSelectedUserId() === null || smallChannel.value?.channelId !== channelId)
      return
    smallGate.value = snapshot.gate
    smallQuestion.value = snapshot.question
    smallGateClosedSnapshot.value = snapshot.closed
    if (snapshot.gate && snapshot.gate.kind !== 'unknown')
      smallAccessDeniedMessage.value = ''
  }

  /** room/info 确认可访问：原子清门禁 / 题面 / 403 提示，用于权限请求成功或自动重查恢复。 */
  function markChannelPermissionCleared(channelId: string, closed = false): void {
    if (smallChannel.value?.channelId !== channelId)
      return
    const at = Date.now()
    invalidateSmallGateRequest(channelId)
    const snapshot: SmallGateSnapshot = { gate: null, question: null, closed, at }
    smallGateCache.set(channelId, snapshot)
    applySmallGateSnapshot(channelId, snapshot)
    if (closed)
      smallAccessDeniedMessage.value = ''
  }

  /**
   * 发现选中成员的小房间频道；`refresh=true` 强制校正。
   * discovery 序号保证迟到的旧回包不会覆盖已校正的频道 / 门禁；频道变化时清旧门禁快照并按需重开当前视图。
   */
  async function ensureSmallChannel(userId: number, refresh = false): Promise<void> {
    const cached = smallChannelCache.get(userId)
    let channel = cached ?? null
    let discoveryId = smallDiscoveryId
    if (!cached || refresh) {
      discoveryId = ++smallDiscoveryId
      try {
        channel = await window.mainAPI.pocketRefreshSmallChannel(userId, refresh)
        if (discoveryId !== smallDiscoveryId || options.getSelectedUserId() !== userId)
          return
        // 强制枚举 / 频道变化后主进程的 server 详情可能已变，渲染层缓存必须作废
        if (refresh || (cached && (channel?.channelId !== cached.channelId || channel?.serverId !== cached.serverId))) {
          const serverId = channel?.serverId || cached?.serverId || ''
          if (serverId) {
            options.invalidateChannelMeta(serverId)
            if (options.getSelectedRoomServerId() === serverId)
              void options.ensureChannelMeta(serverId)
          }
        }
      }
      catch (error) {
        debugLog('pocket-rooms', '小房间频道查询失败，保留上次结果', error)
      }
      if (discoveryId !== smallDiscoveryId || options.getSelectedUserId() !== userId)
        return
      if (channel)
        smallChannelCache.set(userId, channel)
      else
        smallChannelCache.delete(userId)
    }
    if (options.getSelectedUserId() === userId) {
      const previous = smallChannel.value
      const changed = !!previous && (previous.channelId !== channel?.channelId || previous.serverId !== channel?.serverId)
      if (changed) {
        smallGateCache.delete(previous.channelId)
        invalidateSmallGateRequest(previous.channelId)
        resetSmallGatePresentation()
        if (options.getViewMode() === 'small') {
          // 当前正看着小房间且频道已更新：先撤旧房内容，再按新频道重走门禁 / 预览 / 消息链路。
          options.clearChat()
          smallChannel.value = channel
          if (!channel)
            options.setViewModeValue('room')
          await options.reopenActiveView()
          return
        }
      }
      smallChannel.value = channel
      if (!channel)
        debugLog('pocket-rooms', '小房间入口隐藏：主进程未发现', userId, '强制重查', refresh)
    }
    if (options.getSelectedUserId() === userId && smallChannel.value && !smallChannel.value.closed)
      void ensureSmallQuestion()
  }

  /** 同房重选按时间门槛强制校正小房间入口（避免每次点击都绕过缓存打接口）。 */
  function recheckSameRoomSmallChannel(userId: number): void {
    const now = Date.now()
    const last = sameRoomRecheckAt.get(userId) ?? 0
    const force = now - last >= SAME_ROOM_RECHECK_MS
    if (force)
      sameRoomRecheckAt.set(userId, now)
    void ensureSmallChannel(userId, force)
  }

  /**
   * 作废失效的小房间频道并立刻重找：清本地缓存 → 通知主进程清归属 → 强制枚举该 server。
   * discovery 序号保证迟到的旧回包不会把已校正的频道 / 门禁覆盖回来。
   */
  async function refreshAfterDrop(userId: number, channelId: string, serverId: string): Promise<PocketRoomChannel | null> {
    smallChannelCache.delete(userId)
    invalidateSmallGateRequest(channelId)
    smallGateCache.delete(channelId)
    options.invalidateChannelMeta(serverId)
    const discoveryId = ++smallDiscoveryId
    if (options.getSelectedUserId() === userId) {
      smallChannel.value = null
      resetSmallGatePresentation()
      options.setViewModeValue('room')
    }
    try {
      await window.mainAPI.pocketInvalidateSmallChannel(userId)
      if (discoveryId !== smallDiscoveryId)
        return null
      const channel = await window.mainAPI.pocketRefreshSmallChannel(userId, true)
      if (discoveryId !== smallDiscoveryId)
        return null
      if (channel)
        smallChannelCache.set(userId, channel)
      return channel
    }
    catch (error) {
      debugLog('pocket-rooms', '小房间重新发现失败（入口暂时隐藏）', error)
      return null
    }
    finally {
      if (options.getSelectedRoomServerId() === serverId)
        void options.ensureChannelMeta(serverId)
    }
  }

  /**
   * 拉取并原子提交小房间门禁快照：单次 `pocketInspectRoomChannel`。
   *
   * - gate / question / closed 同一快照提交；同频道在途合并；requestId 防迟到覆盖；
   * - 明确门禁 / 关闭快照在 TTL 内复用；unknown 不长期信任，网络失败保留已确认状态；
   * - 已就绪频道同房静默复查（softRecheck）不进入加载锁，未知失败也不清空已打开消息；
   * - 首次进房 / 强制重查拿不到结论时提交 unknown 锁定，不再把失败当作开放提前拉消息。
   */
  async function ensureSmallQuestion(force = false): Promise<void> {
    const channel = smallChannel.value
    if (!channel || channel.closed) {
      resetSmallGatePresentation()
      invalidateSmallGateRequest(channel?.channelId)
      return
    }
    const channelId = channel.channelId
    if (!force) {
      const existing = smallQuestionInflight.get(channelId)
      if (existing)
        return existing
      const cached = smallGateCache.get(channelId)
      const cachedValid = cached && Date.now() - cached.at < SMALL_GATE_TTL
        && (cached.gate?.kind !== 'unknown' || cached.closed === true)
      if (cached && cachedValid) {
        applySmallGateSnapshot(channelId, cached)
        return
      }
      if (cached)
        smallGateCache.delete(channelId)
    }
    const activeChannel = options.getActiveChannel()
    const softRecheck = options.getChatStatus() === 'ready'
      && !options.getIsPreviewMode()
      && !smallQuestionLoading.value
      && !smallAccessDeniedMessage.value
      && activeChannel?.channelId === channelId
      && activeChannel?.serverId === channel.serverId
      && smallGate.value === null
      && smallQuestion.value === null
      && !smallRequiresAnswer.value
    const requestId = ++smallGateRequestId
    const holder: { task?: Promise<void> } = {}
    const task = (async () => {
      if (!softRecheck && options.getSelectedUserId() !== null && smallChannel.value?.channelId === channelId)
        smallQuestionLoading.value = true
      const stillCurrent = () => options.getSelectedUserId() !== null && smallChannel.value?.channelId === channelId
      const commit = (snapshot: SmallGateSnapshot) => {
        if (requestId !== smallGateRequestId || !stillCurrent())
          return
        if (softRecheck && snapshot.gate?.kind === 'unknown' && !snapshot.closed)
          return
        smallGateCache.set(channelId, snapshot)
        applySmallGateSnapshot(channelId, snapshot)
      }
      try {
        const state = await window.mainAPI.pocketInspectRoomChannel(channelId, force)
        if (!stillCurrent())
          return
        if (state.status === 'ok') {
          commit({ gate: null, question: null, closed: state.closed, at: Date.now() })
          return
        }
        if (state.status === 'missing') {
          commit({
            gate: { kind: 'unknown', status: 0, message: state.message || '频道不存在' },
            question: null,
            closed: false,
            at: Date.now(),
          })
          return
        }
        const { gate, question } = state
        if (gate.kind === 'question') {
          if (!question?.questionId) {
            commit({
              gate: { kind: 'unknown', status: 0, message: '未取到暗号问题' },
              question: null,
              closed: false,
              at: Date.now(),
            })
            return
          }
          commit({ gate, question, closed: false, at: Date.now() })
          return
        }
        const closed = gate.kind === 'unknown'
          ? !isChannelMissing(gate.message || '') && isRoomClosed(null, gate.message || '')
          : false
        commit({ gate, question: null, closed, at: Date.now() })
      }
      catch (error) {
        // 已确认过的门禁 / 题面 / 关闭快照不能被瞬时网络失败降级成“暂时无法确认”；
        // unknown 本身不算确认，需要把失败刷成明确的未知提示。
        const cached = smallGateCache.get(channelId)
        const hasConfirmedState = (cached !== undefined
          && (cached.gate === null || cached.gate.kind !== 'unknown' || cached.question !== null || cached.closed))
          || (smallChannel.value?.channelId === channelId
            && ((smallGate.value !== null && smallGate.value.kind !== 'unknown') || smallQuestion.value !== null))
        if (hasConfirmedState) {
          debugLog('pocket-rooms', '房间门禁重查失败（保留已确认状态）', channelId, error)
          return
        }
        debugLog('pocket-rooms', '房间门禁拉取失败（按未知处理）', channelId, error)
        commit({
          gate: { kind: 'unknown', status: 0, message: '暂时无法确认入房权限，请重试' },
          question: null,
          closed: false,
          at: Date.now(),
        })
      }
      finally {
        if (holder.task && requestId === smallGateRequestId && smallQuestionInflight.get(channelId) === holder.task) {
          smallQuestionInflight.delete(channelId)
          if (smallChannel.value?.channelId === channelId)
            smallQuestionLoading.value = false
        }
      }
    })()
    holder.task = task
    smallQuestionInflight.set(channelId, task)
    return task
  }

  /** 非作答门禁（以及 403 重锁）的自动重查：页面可见时每 60s 强制拉一次 room/info。 */
  const { pause: pauseSmallGateRecheck, resume: resumeSmallGateRecheck } = useIntervalFn(
    () => void refreshLockedSmallGate(true),
    SMALL_GATE_RECHECK_MS,
    { immediate: false },
  )

  function canRecheckSmallGate(): boolean {
    return options.messagePollAllowed()
      && options.getViewMode() === 'small'
      && !!smallChannel.value
      && !smallChannel.value.closed
      && smallLocked.value
      && !smallRequiresAnswer.value
      && smallGateNotice.value !== null
  }

  function syncSmallGateRecheck(): void {
    if (canRecheckSmallGate())
      resumeSmallGateRecheck()
    else
      pauseSmallGateRecheck()
  }

  /**
   * 强制刷新锁定层门禁：若 room/info 已正常而原先只是不可作答门禁，自动开房。
   * 403 重锁后的恢复只由定时 / 聚焦重查触发（allowAccessDeniedRecovery=true）；
   * 403 当次立即重查仅用于展示真实门槛，不能在权限仍被收回时误放行。
   */
  async function refreshLockedSmallGate(allowAccessDeniedRecovery = false): Promise<void> {
    if (smallGateRechecking)
      return
    const channel = smallChannel.value
    const userId = options.getSelectedUserId()
    if (!channel || userId === null || !canRecheckSmallGate())
      return
    const hadAccessDenied = smallAccessDeniedMessage.value !== ''
    const hadGate = smallGate.value !== null
    smallGateRechecking = true
    try {
      await ensureSmallQuestion(true)
      if (options.getViewMode() !== 'small'
        || options.getSelectedUserId() !== userId
        || smallChannel.value?.channelId !== channel.channelId) {
        return
      }
      // 复查确认已关闭：清空消息、退订 QChat，展示关闭空态（不能再按 ok 打开频道）
      if (smallGateClosed.value) {
        smallAccessDeniedMessage.value = ''
        options.showClosedSmallRoom()
        return
      }
      // 仍有门禁（题面已重新拉取或仍有不可作答门槛）：不自动放行
      if (smallGate.value !== null || smallQuestion.value !== null)
        return
      if (hadAccessDenied && !allowAccessDeniedRecovery)
        return
      if (!hadGate && !hadAccessDenied)
        return
      smallAccessDeniedMessage.value = ''
      options.clearChat()
      await options.openChannel(userId, channel)
    }
    finally {
      smallGateRechecking = false
      syncSmallGateRecheck()
    }
  }

  function onWindowFocus(): void {
    void refreshLockedSmallGate(true)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
    window.addEventListener('focus', onWindowFocus)

  /**
   * 消息接口返回暂无权限：作废解锁态并重新上锁，停止消息轮询，
   * 立刻 force 重查门禁以展示真实门槛（若仍未解除则保留 403 提示）。
   */
  function handleSmallRoomAccessDenied(channel: { channelId: string }, error: unknown): boolean {
    if (options.getViewMode() !== 'small'
      || smallChannel.value?.channelId !== channel.channelId
      || !isRoomAccessDeniedError(error)) {
      return false
    }
    const channelId = channel.channelId
    unmarkSmallRoomUnlocked(channelId)
    smallAccessDeniedMessage.value = error instanceof Error && error.message
      ? error.message
      : '暂无权限访问该频道'
    smallGate.value = null
    smallQuestion.value = null
    smallQuestionLoading.value = false
    smallGateClosedSnapshot.value = false
    smallGateCache.delete(channelId)
    invalidateSmallGateRequest(channelId)
    options.clearChat()
    options.syncMessagePoll()
    void refreshLockedSmallGate()
    return true
  }

  function isRoomAccessDeniedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /暂无权限访问该频道|暂无权限|无权限|没有权限/.test(message)
  }

  /**
   * 提交暗号：只有服务端校验通过、且 force room/info 确认门禁真正解除才解锁。
   * 覆盖确认期间转已关闭、换号、切房 / 切视图、同频道换题等竞态。
   */
  async function unlockSmall(answer: string): Promise<{ ok: boolean, message?: string }> {
    const channel = smallChannel.value
    const userId = options.getSelectedUserId()
    if (!channel || userId === null)
      return { ok: false, message: '未发现该成员的小房间频道' }
    const question = smallQuestion.value
    if (!question || !smallRequiresAnswer.value || options.getViewMode() !== 'small')
      return { ok: false, message: '当前频道没有待验证的暗号' }
    const account = pocketAccountKey(pocketAuthState.value)
    try {
      const result = await window.mainAPI.pocketCheckRoomAnswer(channel.channelId, question.questionId, answer)
      if (!result.ok)
        return { ok: false, message: result.message || '暗号不正确' }
      // verify 通过不代表 room/info 立刻放行：短轮询确认门禁解除后才解锁
      let confirmed = false
      let closedDuringConfirm = false
      let lastGate: PocketRoomGate | null | undefined
      let lastQuestion: PocketRoomQuestion | null = null
      let lastError: unknown
      for (let index = 0; index < SMALL_GATE_CONFIRM_DELAYS.length; index++) {
        const previousDelay = index === 0 ? 0 : SMALL_GATE_CONFIRM_DELAYS[index - 1]
        const delay = SMALL_GATE_CONFIRM_DELAYS[index] - previousDelay
        if (delay > 0)
          await new Promise(resolve => setTimeout(resolve, delay))
        try {
          const state = await window.mainAPI.pocketInspectRoomChannel(channel.channelId, true)
          lastError = undefined
          if (state.status === 'ok') {
            if (state.closed && !options.isOfficialAccount(userId)) {
              closedDuringConfirm = true
              lastGate = undefined
              lastQuestion = null
              break
            }
            lastGate = null
            lastQuestion = null
            confirmed = true
            break
          }
          lastGate = state.status === 'gated'
            ? state.gate
            : { kind: 'unknown', status: 0, message: state.message || '频道不存在' }
          lastQuestion = state.status === 'gated' ? state.question : null
        }
        catch (error) {
          lastError = error
        }
      }
      if (closedDuringConfirm) {
        if (account === pocketAccountKey(pocketAuthState.value)) {
          const at = Date.now()
          smallGateCache.set(channel.channelId, {
            gate: null,
            question: null,
            closed: true,
            at,
          })
          if (options.getSelectedUserId() === userId
            && options.getViewMode() === 'small'
            && smallChannel.value?.channelId === channel.channelId
            && smallChannel.value.serverId === channel.serverId) {
            smallQuestionLoading.value = false
            smallGate.value = null
            smallQuestion.value = null
            smallGateClosedSnapshot.value = true
            smallAccessDeniedMessage.value = ''
            options.showClosedSmallRoom()
          }
        }
        return { ok: false, message: '房间已关闭' }
      }
      if (!confirmed) {
        if (account !== pocketAccountKey(pocketAuthState.value))
          return { ok: false, message: '账号已变更' }
        let failureGate: PocketRoomGate | undefined
        if (lastGate) {
          failureGate = lastGate.kind === 'question' && !lastQuestion?.questionId
            ? { kind: 'unknown', status: 0, message: '未取到暗号问题' }
            : lastGate
          const failureQuestion = failureGate.kind === 'question' ? lastQuestion : null
          smallGateCache.set(channel.channelId, {
            gate: failureGate,
            question: failureQuestion,
            closed: false,
            at: Date.now(),
          })
          if (options.getSelectedUserId() === userId
            && options.getViewMode() === 'small'
            && smallChannel.value?.channelId === channel.channelId
            && smallChannel.value.serverId === channel.serverId) {
            smallGate.value = failureGate
            smallQuestion.value = failureQuestion
            smallGateClosedSnapshot.value = false
          }
        }
        const message = failureGate
          ? failureGate.message || '暗号已通过，但房间权限尚未生效，请稍后重试'
          : lastError instanceof Error && lastError.message
            ? lastError.message
            : '暗号已通过，但房间权限尚未生效，请稍后重试'
        return { ok: false, message }
      }
      if (account !== pocketAccountKey(pocketAuthState.value))
        return { ok: false, message: '账号已变更' }
      // 确认期间可能已切房 / 退回大房间：先记录 (channelId, questionId) 解锁态与清除快照，
      // 回来后无需重答；只有仍停在原用户 / 小房间 / 同 server / 同题面时才清展示态并打开频道。
      markSmallRoomUnlocked(channel.channelId, question.questionId)
      smallGateCache.set(channel.channelId, { gate: null, question: null, closed: false, at: Date.now() })
      invalidateSmallGateRequest(channel.channelId)
      const stillViewing = options.getSelectedUserId() === userId
        && options.getViewMode() === 'small'
        && smallChannel.value?.channelId === channel.channelId
        && smallChannel.value.serverId === channel.serverId
        && smallQuestion.value?.questionId === question.questionId
      if (!stillViewing)
        return { ok: true }
      smallQuestionLoading.value = false
      smallGate.value = null
      smallQuestion.value = null
      smallGateClosedSnapshot.value = false
      smallAccessDeniedMessage.value = ''
      options.leaveSmallPreview()
      options.clearChat()
      await options.openChannel(userId, channel)
      return { ok: true }
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 切房复位发现序号、展示态与在途请求，防旧回包串房。 */
  function resetForRoomSwitch(): void {
    smallDiscoveryId++
    smallChannel.value = null
    invalidateSmallGateRequest()
    resetSmallGatePresentation()
  }

  function clearAccountCaches(): void {
    smallGateCache.clear()
    invalidateSmallGateRequest()
    resetSmallGatePresentation()
    smallDiscoveryId++
    smallChannelCache.clear()
    sameRoomRecheckAt.clear()
  }

  function dispose(): void {
    pauseSmallGateRecheck()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
      window.removeEventListener('focus', onWindowFocus)
    smallDiscoveryId++
    invalidateSmallGateRequest()
    smallGateCache.clear()
  }

  /** 小房间提醒可用性：频道已发现、room/info 已确认 gate === null 且未关闭、未锁定、非只读预览态。 */
  const smallAlertsAvailable = computed<boolean>(() => {
    const channel = smallChannel.value
    if (!channel)
      return false
    const closed = options.isSmallRoomClosed
      ? options.isSmallRoomClosed()
      : (channel.closed || smallGateClosed.value)
    if (closed)
      return false
    const snapshot = smallGateCache.get(channel.channelId)
    return snapshot?.gate === null
      && !smallGateLocked.value
      && !smallQuestionLoading.value
      && !options.getIsPreviewMode()
  })

  return {
    smallChannel,
    smallGateClosed,
    smallRequiresAnswer,
    smallGateNotice,
    smallLocked,
    smallGateLocked,
    smallGateConfirmed,
    smallAlertsAvailable,
    smallQuestion,
    smallQuestionLoading,
    smallAccessDeniedMessage,
    ensureSmallChannel,
    recheckSameRoomSmallChannel,
    refreshAfterDrop,
    ensureSmallQuestion,
    markChannelPermissionCleared,
    handleSmallRoomAccessDenied,
    unlockSmall,
    syncSmallGateRecheck,
    pauseSmallGateRecheck,
    resetForRoomSwitch,
    clearAccountCaches,
    dispose,
  }
}
