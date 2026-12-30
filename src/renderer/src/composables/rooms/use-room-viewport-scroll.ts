/**
 * 房间消息流视口滚动控制器（纯 UI 滚动层，真实 DOM + CSS content-visibility）：
 * - atBottom 贴底开关（仅在视口/内容高度未变且用户主动上滚时退钉）；
 * - useResizeObserver 监听容器缩放（如 RoomComposer 挂载/展开），贴底态自动重贴底；
 * - 可中断平滑滚动动画（支持动态目标坐标，只检反向拖动中止）；
 * - 头部翻页 / 进房补页视口保持；
 * - KeepAlive onDeactivated / onActivated 视口还原。
 */
import type { PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { Ref, ShallowRef } from 'vue'
import { pauseOffscreenVideos } from '@renderer/utils/video-solo'
import { useResizeObserver } from '@vueuse/core'
import { getCurrentInstance, nextTick, onActivated, onDeactivated, onUnmounted, ref, watch } from 'vue'

export interface UseRoomViewportScrollOptions {
  messages: ShallowRef<PocketRoomMessageView[]>
  selectedUserId: Ref<number | null>
  viewMode: Ref<PocketRoomViewMode>
  messageScope: Ref<PocketRoomMessageScope>
  chatStatus: Ref<PocketRoomChatStatus>
  chatEpoch: Ref<number>
  loadingMore: Ref<boolean>
  historyExhausted: Ref<boolean>
  messageTrimAllowed: Ref<boolean>
  loadMoreHistory: () => Promise<void>
  onUserScrolledUp: () => void
  onReachedBottom?: () => void
  onRoomSwitched?: () => void
  onDeactivate?: () => void
  onHistoryExhaustedNotice?: () => void
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useRoomViewportScroll(options: UseRoomViewportScrollOptions) {
  const listRef = ref<HTMLElement | null>(null)
  const contentRef = ref<HTMLElement | null>(null)
  const atBottom = ref(true)
  const newCount = ref(0)

  watch(atBottom, (value) => {
    options.messageTrimAllowed.value = value
  }, { immediate: true })

  let lastSeenScrollTop = -1
  let lastScrollHeight = -1
  let lastClientHeight = -1
  let preservingScroll = false
  let savedScrollTop = 0
  let savedAtBottom = true
  let restoringScroll = false
  let smoothRaf = 0
  let smoothToken = 0
  let scrollRaf = 0
  let viewportUpdateRaf = 0

  function cancelSmoothScroll(): void {
    smoothToken += 1
    if (smoothRaf !== 0) {
      cancelAnimationFrame(smoothRaf)
      smoothRaf = 0
    }
  }

  function flushPendingScroll(): void {
    if (scrollRaf !== 0) {
      cancelAnimationFrame(scrollRaf)
      scrollRaf = 0
    }
  }

  function syncViewportSnapshot(el: HTMLElement): void {
    lastSeenScrollTop = el.scrollTop
    lastScrollHeight = el.scrollHeight
    lastClientHeight = el.clientHeight
  }

  function markBottomReached(): void {
    const wasAtBottom = atBottom.value
    atBottom.value = true
    newCount.value = 0
    const el = listRef.value
    if (el && el.isConnected)
      syncViewportSnapshot(el)
    if (!wasAtBottom)
      options.onReachedBottom?.()
  }

  function animateScroll(
    el: HTMLElement,
    scrollOpts: {
      target: () => number
      finish: (target: number) => void
    },
  ): void {
    cancelSmoothScroll()
    const token = smoothToken
    const startTop = el.scrollTop
    const initialTarget = scrollOpts.target()
    if (Math.abs(initialTarget - startTop) < 2) {
      scrollOpts.finish(initialTarget)
      return
    }
    const direction = initialTarget >= startTop ? 1 : -1
    const distance = Math.abs(initialTarget - startTop)
    const duration = Math.min(520, 200 + distance * 0.15)
    let startedAt: number | null = null
    let expected = startTop
    let from = startTop
    const step = (now: number) => {
      smoothRaf = 0
      if (token !== smoothToken || !el.isConnected)
        return
      if (startedAt === null)
        startedAt = now
      const target = scrollOpts.target()
      if ((direction > 0 && el.scrollTop >= target - 2) || (direction < 0 && el.scrollTop <= target + 2)) {
        scrollOpts.finish(target)
        return
      }
      const drift = el.scrollTop - expected
      if ((direction > 0 && drift < -2) || (direction < 0 && drift > 2)) {
        evaluateListScroll()
        return
      }
      const progress = Math.max(0, Math.min(1, (now - startedAt) / duration))
      if (progress >= 1) {
        scrollOpts.finish(target)
        return
      }
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2
      if ((direction > 0 && drift > 2) || (direction < 0 && drift < -2)) {
        if (eased < 0.99)
          from = (el.scrollTop - target * eased) / (1 - eased)
        else
          from += drift
      }
      const next = from + (target - from) * eased
      el.scrollTop = direction > 0 ? Math.max(el.scrollTop, next) : Math.min(el.scrollTop, next)
      expected = el.scrollTop
      smoothRaf = requestAnimationFrame(step)
    }
    smoothRaf = requestAnimationFrame(step)
  }

  function scrollToBottom(smooth = false): void {
    const el = listRef.value
    if (!el)
      return
    if (smooth && !prefersReducedMotion()) {
      animateScroll(el, {
        target: () => Math.max(0, el.scrollHeight - el.clientHeight),
        finish: () => {
          el.scrollTop = el.scrollHeight
          syncViewportSnapshot(el)
          markBottomReached()
        },
      })
      return
    }
    cancelSmoothScroll()
    el.scrollTop = el.scrollHeight
    syncViewportSnapshot(el)
    if (smooth)
      markBottomReached()
  }

  function animateScrollTo(el: HTMLElement, target: () => number, finish: () => void): void {
    atBottom.value = false
    animateScroll(el, { target, finish })
  }

  function afterAnchorPlaced(): void {
    const el = listRef.value
    if (el && el.isConnected) {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      if (!nearBottom)
        atBottom.value = false
      syncViewportSnapshot(el)
    }
    evaluateListScroll()
  }

  function onListResize(): void {
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    if (el.clientHeight === lastClientHeight)
      return
    if (atBottom.value && smoothRaf === 0 && !preservingScroll && !restoringScroll) {
      scrollToBottom()
      return
    }
    if (viewportUpdateRaf)
      return
    viewportUpdateRaf = requestAnimationFrame(() => {
      viewportUpdateRaf = 0
      const current = listRef.value
      if (!current || !current.isConnected)
        return
      if (atBottom.value && smoothRaf === 0 && !preservingScroll && !restoringScroll)
        scrollToBottom()
      else
        lastClientHeight = current.clientHeight
    })
  }

  function onContentResize(): void {
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    if (atBottom.value && smoothRaf === 0 && !preservingScroll && !restoringScroll && el.scrollHeight !== lastScrollHeight) {
      scrollToBottom()
    }
  }

  useResizeObserver(listRef, onListResize)
  useResizeObserver(contentRef, onContentResize)

  function evaluateListScroll(): void {
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    pauseOffscreenVideos(el)
    if (restoringScroll) {
      syncViewportSnapshot(el)
      return
    }
    if (smoothRaf !== 0)
      return
    const prevSeen = lastSeenScrollTop
    const scrolledUp = prevSeen >= 0 && el.scrollTop < prevSeen - 1
    if (atBottom.value && !preservingScroll) {
      const viewportResized = lastClientHeight >= 0 && el.clientHeight !== lastClientHeight
      const contentShrank = lastScrollHeight >= 0 && el.scrollHeight < lastScrollHeight - 1
      const contentGrew = lastScrollHeight >= 0 && el.scrollHeight > lastScrollHeight + 1
      // 内容增长不会导致浏览器向下钳制 scrollTop；此时若 scrollTop 变小属于用户主动上滚，不得拉回底部
      if (viewportResized || contentShrank || (contentGrew && !scrolledUp)) {
        scrollToBottom()
        return
      }
    }
    syncViewportSnapshot(el)
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    if (!nearBottom && scrolledUp) {
      atBottom.value = false
      options.onUserScrolledUp()
    }
    else if (nearBottom) {
      markBottomReached()
    }
    if (atBottom.value)
      newCount.value = 0
    if (!preservingScroll && el.scrollTop < 60 && options.chatStatus.value === 'ready'
      && !options.loadingMore.value && !options.historyExhausted.value) {
      void onLoadMore()
    }
  }

  function onListScroll(): void {
    if (scrollRaf !== 0)
      return
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0
      evaluateListScroll()
    })
  }

  function onMediaLoad(): void {
    const el = listRef.value
    if (el)
      pauseOffscreenVideos(el)
    if (smoothRaf !== 0 || preservingScroll || !atBottom.value)
      return
    scrollToBottom()
  }

  async function onLoadMore(): Promise<void> {
    const el = listRef.value
    if (!el) {
      await options.loadMoreHistory()
      return
    }
    const prevHeight = el.scrollHeight
    const prevTop = el.scrollTop
    const epoch = options.chatEpoch.value
    preservingScroll = true
    try {
      await options.loadMoreHistory()
    }
    finally {
      preservingScroll = false
    }
    await nextTick()
    if (epoch !== options.chatEpoch.value)
      return
    if (smoothRaf === 0) {
      if (atBottom.value) {
        scrollToBottom()
      }
      else {
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
        syncViewportSnapshot(el)
      }
    }
    if (options.historyExhausted.value)
      options.onHistoryExhaustedNotice?.()
  }

  async function fillLoadPage(): Promise<void> {
    const el = listRef.value
    if (!el) {
      await options.loadMoreHistory()
      return
    }
    const stickBottom = atBottom.value
    const prevHeight = el.scrollHeight
    const prevTop = el.scrollTop
    const epoch = options.chatEpoch.value
    preservingScroll = true
    try {
      await options.loadMoreHistory()
    }
    finally {
      preservingScroll = false
    }
    await nextTick()
    if (epoch !== options.chatEpoch.value)
      return
    if (stickBottom && atBottom.value) {
      scrollToBottom()
      return
    }
    if (smoothRaf !== 0)
      return
    el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
    syncViewportSnapshot(el)
  }

  function resetScrollState(): void {
    cancelSmoothScroll()
    atBottom.value = true
    newCount.value = 0
    lastSeenScrollTop = -1
    lastScrollHeight = -1
    lastClientHeight = -1
    preservingScroll = false
  }

  watch(options.viewMode, resetScrollState)

  watch(options.messageScope, () => {
    resetScrollState()
    void nextTick(() => scrollToBottom())
  })

  watch(options.selectedUserId, () => {
    resetScrollState()
    options.onRoomSwitched?.()
  })

  watch(options.messages, async (list, prev) => {
    const len = list.length
    const oldLen = prev?.length
    if (preservingScroll)
      return
    if (!atBottom.value) {
      if (oldLen !== undefined && len > oldLen)
        newCount.value += len - oldLen
      return
    }
    newCount.value = 0
    await nextTick()
    if (!atBottom.value || smoothRaf !== 0 || preservingScroll)
      return
    scrollToBottom()
  })

  watch(options.chatStatus, (status, prev) => {
    if (status !== 'ready' || prev === 'ready' || !atBottom.value || preservingScroll)
      return
    void nextTick(() => {
      if (atBottom.value && smoothRaf === 0 && !preservingScroll)
        scrollToBottom()
    })
  })

  if (getCurrentInstance()) {
    onDeactivated(() => {
      const el = listRef.value
      savedAtBottom = atBottom.value
      savedScrollTop = el && el.isConnected ? el.scrollTop : lastSeenScrollTop
      flushPendingScroll()
      cancelSmoothScroll()
      options.onDeactivate?.()
    })

    onActivated(async () => {
      restoringScroll = true
      try {
        await nextTick()
        const el = listRef.value
        if (!el || !el.isConnected)
          return
        if (savedAtBottom) {
          scrollToBottom()
          markBottomReached()
        }
        else {
          el.scrollTop = savedScrollTop
          syncViewportSnapshot(el)
        }
      }
      finally {
        restoringScroll = false
      }
    })

    onUnmounted(() => {
      flushPendingScroll()
      cancelSmoothScroll()
      if (viewportUpdateRaf) {
        cancelAnimationFrame(viewportUpdateRaf)
        viewportUpdateRaf = 0
      }
    })
  }

  return {
    listRef,
    contentRef,
    atBottom,
    newCount,
    scrollToBottom,
    cancelSmoothScroll,
    prefersReducedMotion,
    animateScrollTo,
    afterAnchorPlaced,
    onListScroll,
    onMediaLoad,
    onLoadMore,
    fillLoadPage,
  }
}
