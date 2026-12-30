/**
 * 房间未读协调器（已读标记单一写入口）：
 * - 统一收口进房/切频道水位捕获（runRoomEntry）、大/小房间进房结算、回底补标、切回前台补标与检测轮自愈；
 * - 内部维护显式 entryState（idle | entering | settled），消除外部手动加锁/解锁；
 * - 维护未读分割线、自动补页（最多 4 页）与真实 DOM 跳转浮标。
 */
import type { PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ComponentPublicInstance, ComputedRef, Ref, ShallowRef } from 'vue'
import { useUnreadSeenGuard } from '@renderer/composables/use-unread-seen'
import { markRoomRead, unreadChannelOf } from '@renderer/stores/pocket-unread'
import { unreadShownText } from '@renderer/utils/room-unread'
import { useIntersectionObserver } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'

/** 补页触顶上限：水位仍在更早窗口外时标记 beyond */
const UNREAD_FILL_MAX_PAGES = 4
/** 跳转后分割线距视口顶的比例 */
const UNREAD_ANCHOR_TOP_RATIO = 0.25

export interface UnreadAnchorState {
  userId: number
  target: 'room' | 'small'
  msgIdServer: string
  msgTime: number
  count: number
  beyond: boolean
}

export interface UseRoomUnreadDividerOptions {
  listRef: Ref<HTMLElement | null>
  messages: ShallowRef<PocketRoomMessageView[]>
  selectedUserId: Ref<number | null>
  viewMode: Ref<PocketRoomViewMode>
  messageScope: Ref<PocketRoomMessageScope>
  chatStatus: Ref<PocketRoomChatStatus>
  roomClosed: ComputedRef<boolean>
  smallLocked: ComputedRef<boolean>
  smallGateConfirmed: ComputedRef<boolean>
  historyExhausted: Ref<boolean>
  atBottom: Ref<boolean>
  pageVisible: ComputedRef<boolean>
  getRouteMemberQuery: () => unknown
  cancelSmoothScroll: () => void
  scrollToBottom: (smooth?: boolean) => void
  fillLoadPage: () => Promise<void>
  prefersReducedMotion: () => boolean
  /** 使用页面自定义平滑滚动动画（支持动态目标坐标） */
  animateScrollTo?: (el: HTMLElement, target: () => number, finish: () => void) => void
  /** 对齐后刷新滚动状态 */
  afterAnchorPlaced?: () => void
}

export function useRoomUnreadDivider(options: UseRoomUnreadDividerOptions) {
  const unreadAnchor = ref<UnreadAnchorState | null>(null)
  const unreadJumped = ref(false)
  let enteringDepth = 0
  const entryState = ref<'idle' | 'entering' | 'settled'>('idle')

  function isEntryBusy(): boolean {
    return entryState.value === 'entering'
  }

  async function withEntering<T>(fn: () => Promise<T>): Promise<T> {
    enteringDepth += 1
    entryState.value = 'entering'
    try {
      return await fn()
    }
    finally {
      enteringDepth = Math.max(0, enteringDepth - 1)
      if (enteringDepth === 0)
        entryState.value = 'settled'
    }
  }

  function resetUnreadAnchor(): void {
    unreadAnchor.value = null
    unreadJumped.value = false
  }

  /** 包裹一次进房 / 切频道流程：先撤旧分割线并锁定自动补标，完成后自动恢复 */
  function runRoomEntry<T>(fn: () => Promise<T>): Promise<T> {
    resetUnreadAnchor()
    return withEntering(fn)
  }

  function canAutoMarkRead(): boolean {
    return !isEntryBusy()
      && options.pageVisible.value
      && options.chatStatus.value === 'ready'
      && options.atBottom.value
      && options.selectedUserId.value !== null
      && options.messages.value.length > 0
  }

  function onReachedBottom(): void {
    if (canAutoMarkRead())
      void markRoomRead(options.selectedUserId.value!, options.viewMode.value)
  }

  const unreadIndex = computed(() => {
    const anchor = unreadAnchor.value
    if (!anchor || anchor.userId !== options.selectedUserId.value || anchor.target !== options.viewMode.value)
      return -1
    const list = options.messages.value
    if (anchor.msgIdServer) {
      const byId = list.findIndex(message => message.msgIdServer === anchor.msgIdServer)
      if (byId >= 0)
        return byId + 1 < list.length ? byId + 1 : -1
    }
    return list.findIndex(message => message.msgTime > anchor.msgTime)
  })

  const unreadRegionCount = computed(() =>
    unreadIndex.value >= 0 ? options.messages.value.length - unreadIndex.value : 0,
  )

  const unreadAnchorEl = ref<HTMLElement | null>(null)
  function setUnreadAnchorEl(el: Element | ComponentPublicInstance | null): void {
    unreadAnchorEl.value = el instanceof HTMLElement ? el : null
  }

  const unreadAnchorBeyond = computed(() =>
    unreadAnchor.value?.beyond === true && unreadIndex.value === 0,
  )

  const unreadShownLabel = computed(() =>
    unreadShownText({
      region: unreadRegionCount.value,
      snapshot: unreadAnchor.value?.count ?? 0,
      beyond: unreadAnchorBeyond.value,
    }),
  )

  const unreadDividerText = computed(() => {
    if (!unreadAnchor.value)
      return ''
    return unreadAnchorBeyond.value
      ? `新消息从更早开始（${unreadShownLabel.value} 条），上翻继续查看`
      : `以下是 ${unreadShownLabel.value} 条新消息`
  })

  const activeUnreadCount = computed(() => {
    const userId = options.selectedUserId.value
    if (userId === null)
      return 0
    const unread = unreadChannelOf(userId)
    return options.viewMode.value === 'small' ? unread.small : unread.big
  })

  useUnreadSeenGuard({
    unread: activeUnreadCount,
    selectedUserId: options.selectedUserId,
    viewMode: options.viewMode,
    atBottom: options.atBottom,
    pageVisible: options.pageVisible,
    hasMessages: computed(() => options.messages.value.length > 0),
    entryBusy: isEntryBusy,
    markRead: (userId, target) => void markRoomRead(userId, target),
  })

  const unreadAnchorIntersecting = ref(false)
  watch(unreadAnchorEl, (el) => {
    // 锚点挂载后先视为可见，等 IntersectionObserver 首帧给出真实结果，
    // 避免分割线本来就在屏内时「n 条未读」胶囊闪一下又消失。
    unreadAnchorIntersecting.value = el !== null
  }, { flush: 'sync' })
  useIntersectionObserver(
    unreadAnchorEl,
    ([entry]) => { unreadAnchorIntersecting.value = entry?.isIntersecting === true },
    { root: options.listRef, rootMargin: '-24px 0px' },
  )
  const unreadAnchorVisible = computed(() => unreadAnchorEl.value !== null && unreadAnchorIntersecting.value)

  async function markRoomReadCapturing(userId: number, target: 'room' | 'small', count: number): Promise<boolean> {
    if (options.selectedUserId.value !== userId || options.viewMode.value !== target)
      return false
    unreadJumped.value = false
    const prev = await markRoomRead(userId, target)
    if (options.selectedUserId.value !== userId || options.viewMode.value !== target)
      return false
    if (count <= 0 || !prev) {
      unreadAnchor.value = null
      return false
    }
    unreadAnchor.value = {
      userId,
      target,
      msgIdServer: String(prev.msgIdServer ?? ''),
      msgTime: prev.msgTime,
      count,
      beyond: false,
    }
    return true
  }

  async function settleRoomEnter(userId: number, unreadCount: number, mode: PocketRoomViewMode = 'room'): Promise<void> {
    if (options.selectedUserId.value !== userId || options.viewMode.value !== mode)
      return
    if (options.chatStatus.value !== 'ready') {
      unreadAnchor.value = null
      return
    }
    const hasContent = options.messages.value.length > 0
    const emptyRoom = !hasContent && (options.roomClosed.value || options.messageScope.value === 'all')
    if (!hasContent && !emptyRoom) {
      unreadAnchor.value = null
      return
    }
    await markRoomReadCapturing(userId, mode, hasContent ? unreadCount : 0)
    if (unreadCount <= 0 || !hasContent)
      return
    if (options.selectedUserId.value !== userId)
      return
    await nextTick()
    options.scrollToBottom()
  }

  /** 小房间切入/直达后的未读结算：已确认门禁直接清角标，已放行且就绪时标已读并回底。 */
  async function settleSmallRoomEnter(userId: number, hadUnread: number): Promise<void> {
    if (hadUnread <= 0)
      return
    if (options.smallGateConfirmed.value) {
      await markRoomReadCapturing(userId, 'small', hadUnread)
      return
    }
    if (!options.smallLocked.value && options.chatStatus.value === 'ready') {
      const hasContent = options.messages.value.length > 0
      if (hasContent || options.messageScope.value === 'all') {
        await markRoomReadCapturing(userId, 'small', hasContent ? hadUnread : 0)
        if (hasContent && options.selectedUserId.value === userId && options.viewMode.value === 'small') {
          await nextTick()
          options.scrollToBottom()
        }
      }
    }
  }

  function unreadAnchorTarget(el: HTMLElement): number {
    const anchor = unreadAnchorEl.value
    if (!anchor)
      return 0
    const anchorTop = el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top
    return Math.max(0, anchorTop - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO)
  }

  function jumpToUnread(): void {
    const el = options.listRef.value
    if (!el || unreadIndex.value < 0 || !unreadAnchorEl.value)
      return
    options.cancelSmoothScroll()
    unreadJumped.value = true
    const getTarget = () => unreadAnchorTarget(el)
    const placeAtAnchor = () => {
      el.scrollTop = getTarget()
      options.afterAnchorPlaced?.()
    }
    if (options.prefersReducedMotion()) {
      placeAtAnchor()
      return
    }
    if (options.animateScrollTo) {
      options.animateScrollTo(el, getTarget, placeAtAnchor)
      return
    }
    el.scrollTo({ top: getTarget(), behavior: 'smooth' })
  }

  let fillRunningFor: UnreadAnchorState | null = null
  async function fillUnreadWindow(): Promise<void> {
    const anchor = unreadAnchor.value
    if (!anchor || fillRunningFor === anchor)
      return
    fillRunningFor = anchor
    try {
      for (let page = 0; page < UNREAD_FILL_MAX_PAGES; page++) {
        if (options.historyExhausted.value)
          return
        if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
          return
        const before = options.messages.value.length
        await options.fillLoadPage()
        if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
          return
        if (options.historyExhausted.value)
          return
        if (options.messages.value.length === before)
          return
      }
      if (unreadAnchor.value === anchor && unreadIndex.value === 0)
        unreadAnchor.value = { ...anchor, beyond: true }
    }
    finally {
      if (fillRunningFor === anchor)
        fillRunningFor = null
    }
  }

  watch(unreadIndex, (index) => {
    if (index === 0)
      void fillUnreadWindow()
  })

  watch(options.messageScope, () => {
    options.cancelSmoothScroll()
    resetUnreadAnchor()
  })

  // 贴底时收到新消息或首屏就绪，统一由本协调器补标已读（entering 期间由进房结算接管）
  watch(options.messages, () => {
    if (canAutoMarkRead())
      void markRoomRead(options.selectedUserId.value!, options.viewMode.value)
  })

  watch(options.chatStatus, (status, prev) => {
    if (status === 'ready' && prev !== 'ready' && canAutoMarkRead())
      void markRoomRead(options.selectedUserId.value!, options.viewMode.value)
  })

  watch(options.pageVisible, async (visible) => {
    if (!visible)
      return
    const rawQueryMember = options.getRouteMemberQuery()
    const queryMember = Number(Array.isArray(rawQueryMember) ? rawQueryMember[0] : rawQueryMember)
    if (Number.isFinite(queryMember) && queryMember > 0 && queryMember !== options.selectedUserId.value)
      return
    const userId = options.selectedUserId.value
    if (isEntryBusy() || userId === null || !options.messages.value.length || !options.atBottom.value)
      return
    const target = options.viewMode.value
    const hadUnread = activeUnreadCount.value
    if (hadUnread <= 0) {
      void markRoomRead(userId, target)
      return
    }
    await withEntering(() => markRoomReadCapturing(userId, target, hadUnread))
  })

  return {
    unreadAnchor,
    unreadJumped,
    unreadIndex,
    unreadShownLabel,
    unreadDividerText,
    unreadAnchorVisible,
    runRoomEntry,
    onReachedBottom,
    resetUnreadAnchor,
    setUnreadAnchorEl,
    settleRoomEnter,
    settleSmallRoomEnter,
    jumpToUnread,
  }
}
