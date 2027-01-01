// @vitest-environment jsdom
import type { PocketRoomChatStatus, PocketRoomMessageScope, PocketRoomViewMode } from '@renderer/composables/rooms/types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { useRoomViewportScroll } from '@renderer/composables/rooms/use-room-viewport-scroll'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, shallowRef } from 'vue'

vi.mock('@renderer/utils/video-solo', () => ({
  pauseOffscreenVideos: vi.fn(),
}))

function makeMessage(index: number): PocketRoomMessageView {
  return {
    id: `m-${index}`,
    msgIdServer: `s-${index}`,
    msgIdClient: `c-${index}`,
    kind: 'text',
    msgTime: 1_700_000_000_000 + index * 1000,
    userId: '100',
    nick: '成员',
    avatar: '',
    avatarFrame: '',
    bubbleId: '',
    isMember: true,
    level: 0,
    text: `消息内容 ${index}`,
    giftImage: '',
    imageUrl: '',
    imageWidth: 0,
    imageHeight: 0,
    audioUrl: '',
    videoUrl: '',
    videoPoster: '',
    videoWidth: 0,
    videoHeight: 0,
    liveId: '',
    liveCover: '',
    liveType: 0,
    liveMode: 0,
    liveStartTime: 0,
    liveIsPlayback: false,
    shareCover: '',
    shareDesc: '',
    shareUrl: '',
    quote: null,
  }
}

function makeMessages(count: number, prefix = 0): PocketRoomMessageView[] {
  return Array.from({ length: count }, (_, i) => makeMessage(prefix + i))
}

interface MockScrollDom {
  list: HTMLDivElement
  setGeometry: (opts: { scrollHeight?: number, clientHeight?: number, scrollTop?: number }) => void
  getState: () => { scrollHeight: number, clientHeight: number, scrollTop: number }
}

function createMockScrollDom(initial: { scrollHeight: number, clientHeight: number }): MockScrollDom {
  const list = document.createElement('div')
  document.body.appendChild(list)

  let scrollHeight = initial.scrollHeight
  let clientHeight = initial.clientHeight
  let scrollTop = 0

  Object.defineProperty(list, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(list, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  Object.defineProperty(list, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const max = Math.max(0, scrollHeight - clientHeight)
      scrollTop = Math.max(0, Math.min(max, Number(value) || 0))
    },
  })

  return {
    list,
    setGeometry(opts) {
      if (opts.scrollHeight !== undefined)
        scrollHeight = opts.scrollHeight
      if (opts.clientHeight !== undefined)
        clientHeight = opts.clientHeight
      if (opts.scrollTop !== undefined)
        scrollTop = opts.scrollTop
      const max = Math.max(0, scrollHeight - clientHeight)
      if (scrollTop > max)
        scrollTop = max
    },
    getState: () => ({ scrollHeight, clientHeight, scrollTop }),
  }
}

describe('useRoomViewportScroll', () => {
  const resizeCallbacks: Array<ResizeObserverCallback> = []
  const rafQueue: Array<FrameRequestCallback> = []
  const OriginalResizeObserver = globalThis.ResizeObserver
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancelRaf = globalThis.cancelAnimationFrame

  function flushRaf(): void {
    const callbacks = rafQueue.splice(0, rafQueue.length)
    for (const cb of callbacks)
      cb(performance.now())
  }

  beforeEach(() => {
    resizeCallbacks.length = 0
    rafQueue.length = 0
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb)
      }

      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = vi.fn()
  })

  afterEach(() => {
    document.body.innerHTML = ''
    globalThis.ResizeObserver = OriginalResizeObserver
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancelRaf
  })

  it('切房加载消息后自动滚到底部，且不误触发上翻', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>([])
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('loading')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
    }))!

    selectedUserId.value = 202
    messages.value = []
    await nextTick()

    const dom = createMockScrollDom({ scrollHeight: 3800, clientHeight: 600 })
    viewport.listRef.value = dom.list
    messages.value = makeMessages(50)
    await nextTick()
    await nextTick()
    flushRaf()

    expect(dom.getState().scrollTop).toBe(3200)
    expect(viewport.atBottom.value).toBe(true)
    expect(onUserScrolledUp).not.toHaveBeenCalled()

    scope.stop()
  })

  it('贴底状态下输入条挂载缩小容器高度时，自动重贴底且不误判为上翻历史', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(40))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
    }))!

    const dom = createMockScrollDom({ scrollHeight: 3200, clientHeight: 600 })
    viewport.listRef.value = dom.list
    viewport.scrollToBottom()
    expect(dom.getState().scrollTop).toBe(2600)
    expect(viewport.atBottom.value).toBe(true)

    dom.setGeometry({ clientHeight: 544 })
    for (const cb of resizeCallbacks)
      cb([], {} as ResizeObserver)
    viewport.onListScroll()
    flushRaf()

    expect(dom.getState().scrollTop).toBe(2656)
    expect(viewport.atBottom.value).toBe(true)
    expect(onUserScrolledUp).not.toHaveBeenCalled()

    scope.stop()
  })

  it('上翻历史后切频道重置贴底状态，未切频道时新消息累加 newCount，滚回底部触发 onReachedBottom', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(40))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()
    const onReachedBottom = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
      onReachedBottom,
    }))!

    const dom = createMockScrollDom({ scrollHeight: 3200, clientHeight: 600 })
    viewport.listRef.value = dom.list
    viewport.scrollToBottom()

    dom.setGeometry({ scrollTop: 1200 })
    viewport.onListScroll()
    flushRaf()
    expect(viewport.atBottom.value).toBe(false)
    expect(onUserScrolledUp).toHaveBeenCalledTimes(1)

    messages.value = [...messages.value, makeMessage(40), makeMessage(41)]
    await nextTick()
    expect(viewport.newCount.value).toBe(2)

    // 滚回底部：清空 newCount 并回调 onReachedBottom（由未读协调器统一标已读）
    dom.setGeometry({ scrollTop: 2600 })
    viewport.onListScroll()
    flushRaf()
    expect(viewport.atBottom.value).toBe(true)
    expect(viewport.newCount.value).toBe(0)
    expect(onReachedBottom).toHaveBeenCalledTimes(1)

    // 再次上翻后切频道：重置贴底与 newCount
    dom.setGeometry({ scrollTop: 1000 })
    viewport.onListScroll()
    flushRaf()
    expect(viewport.atBottom.value).toBe(false)

    viewMode.value = 'small'
    messages.value = []
    await nextTick()

    expect(viewport.atBottom.value).toBe(true)
    expect(viewport.newCount.value).toBe(0)

    scope.stop()
  })

  it('贴底状态下进房补页（fillLoadPage）向头部追加历史时保持贴底，不跳到中部也不误判上翻', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(20, 20))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()
    const dom = createMockScrollDom({ scrollHeight: 1600, clientHeight: 600 })

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {
        messages.value = [...makeMessages(20, 0), ...messages.value]
        dom.setGeometry({ scrollHeight: 3200 })
      }),
      onUserScrolledUp,
    }))!

    viewport.listRef.value = dom.list
    viewport.scrollToBottom()
    expect(dom.getState().scrollTop).toBe(1000)

    await viewport.fillLoadPage()

    expect(dom.getState().scrollTop).toBe(2600)
    expect(viewport.atBottom.value).toBe(true)
    expect(onUserScrolledUp).not.toHaveBeenCalled()

    scope.stop()
  })

  it('贴底状态下内容高度变化导致 scrollTop 被钳制时不误判上翻，而是自动重贴底', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(40))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
    }))!

    const dom = createMockScrollDom({ scrollHeight: 3200, clientHeight: 600 })
    viewport.listRef.value = dom.list
    viewport.scrollToBottom()
    expect(dom.getState().scrollTop).toBe(2600)

    dom.setGeometry({ scrollHeight: 2900 })
    dom.setGeometry({ scrollHeight: 3100 })
    viewport.onListScroll()
    flushRaf()

    expect(dom.getState().scrollTop).toBe(2500)
    expect(viewport.atBottom.value).toBe(true)
    expect(onUserScrolledUp).not.toHaveBeenCalled()

    scope.stop()
  })

  it('点击未读胶囊向上跳转时立即解除贴底，即使滚动期间内容高度变化也不会被拉回底部', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(50))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
    }))!

    const dom = createMockScrollDom({ scrollHeight: 3800, clientHeight: 600 })
    viewport.listRef.value = dom.list
    viewport.scrollToBottom()
    expect(dom.getState().scrollTop).toBe(3200)
    expect(viewport.atBottom.value).toBe(true)

    let targetTop = 900
    viewport.animateScrollTo(dom.list, () => targetTop, () => {
      dom.list.scrollTop = targetTop
      viewport.afterAnchorPlaced()
    })
    expect(viewport.atBottom.value).toBe(false)

    dom.setGeometry({ scrollHeight: 3500 })
    targetTop = 760
    let now = 0
    for (let i = 0; i < 40 && rafQueue.length > 0; i += 1) {
      now += 32
      const callbacks = rafQueue.splice(0, rafQueue.length)
      for (const cb of callbacks)
        cb(now)
    }

    expect(dom.getState().scrollTop).toBe(760)
    expect(viewport.atBottom.value).toBe(false)

    viewport.onListScroll()
    flushRaf()
    expect(dom.getState().scrollTop).toBe(760)
    expect(viewport.atBottom.value).toBe(false)

    scope.stop()
  })

  it('贴底状态下内容高度增长（如展开长文）经 contentRef 自动重贴底，随后用户上滚伴随高度增长不被拉回底部', async () => {
    const scope = effectScope()
    const messages = shallowRef<PocketRoomMessageView[]>(makeMessages(40))
    const selectedUserId = ref<number | null>(101)
    const viewMode = ref<PocketRoomViewMode>('room')
    const messageScope = ref<PocketRoomMessageScope>('member')
    const chatStatus = ref<PocketRoomChatStatus>('ready')
    const chatEpoch = ref(1)
    const loadingMore = ref(false)
    const historyExhausted = ref(false)
    const messageTrimAllowed = ref(true)
    const onUserScrolledUp = vi.fn()

    const viewport = scope.run(() => useRoomViewportScroll({
      messages,
      selectedUserId,
      viewMode,
      messageScope,
      chatStatus,
      chatEpoch,
      loadingMore,
      historyExhausted,
      messageTrimAllowed,
      loadMoreHistory: vi.fn(async () => {}),
      onUserScrolledUp,
    }))!

    const dom = createMockScrollDom({ scrollHeight: 3200, clientHeight: 600 })
    const contentEl = document.createElement('div')
    dom.list.appendChild(contentEl)
    viewport.listRef.value = dom.list
    viewport.contentRef.value = contentEl
    viewport.scrollToBottom()
    expect(dom.getState().scrollTop).toBe(2600)

    // 长文展开触发 contentRef ResizeObserver，贴底态自动跟到底部
    dom.setGeometry({ scrollHeight: 3500 })
    for (const cb of resizeCallbacks)
      cb([], {} as ResizeObserver)
    expect(dom.getState().scrollTop).toBe(2900)
    expect(viewport.atBottom.value).toBe(true)

    // 用户向上滚动，同时离屏行渲染使 scrollHeight 继续增长：应识别为上滚，不再拉回底部
    dom.setGeometry({ scrollHeight: 3680, scrollTop: 2200 })
    viewport.onListScroll()
    flushRaf()
    expect(dom.getState().scrollTop).toBe(2200)
    expect(viewport.atBottom.value).toBe(false)
    expect(onUserScrolledUp).toHaveBeenCalledTimes(1)

    scope.stop()
  })
})
