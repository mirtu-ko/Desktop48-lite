<script setup lang="ts">
/**
 * 独立播放窗根组件（无边框 + 自定义标题栏）。
 *
 * 与 Electron `components/floats/FloatWindowApp.vue` 同结构：hash 只带 kind + liveId 短 key，
 * 全量载荷经 `floatPlayerGetPayload` 回取；窗口控制通道按「发起窗口」定位，所以同一份
 * `window.mainAPI` 在这里作用的就是本窗。
 *
 * 播放器直接用原版 `LivePlayer` / `PlaybackPlayer`（原样迁入）：
 * 结束卡 / 加载失败卡 / 直播下架广播 / 禁言门控 / 互动榜单 / 弹幕开关与摆放 /
 * 媒体快捷键 / 观看时长统计全部在里面，浮窗只负责窗口壳与置顶策略。
 */
import type { FloatPlayerKind, FloatPlayerPayload } from '@preload/ipc-contract'
import type { LiveAnnouncement } from '@renderer/utils/pocket-chat-message'
import { isFloatTopmostPinned, nextFloatTopmost } from '@common/float-window'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useEventListener } from '@vueuse/core'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue'
import { copyText } from '@renderer/utils/clipboard'
import { flushPlayDuration, openPlayDuration } from '@renderer/utils/play-duration'
import LivePlayer from '@renderer/components/player/LivePlayer.vue'
import EventBus from '@renderer/services/event-bus'

// `PlaybackPlayer` → `use-playback-engine` → hls.js（564 KB）只有录播浮窗用，
// 静态 import 会把它塞进每扇直播窗的预加载清单。
const PlaybackPlayer = defineAsyncComponent(() => import('@renderer/components/player/PlaybackPlayer.vue'))
const OfficialVideoPlayer = defineAsyncComponent(() => import('@renderer/components/player/OfficialVideoPlayer.vue'))

const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
const rawKind = params.get('kind')
const kind: FloatPlayerKind = rawKind === 'playback' || rawKind === 'video' ? rawKind : 'live'
const liveId = params.get('liveId') ?? ''
// 时长不能在组件卸载时上报：关窗会销毁整个渲染进程，Vue 的 onUnmounted 不执行。
// 三段式登记：打开时记类型、首次出画记起点、关窗（或 pagehide）时上报一次分桶。
openPlayDuration(kind)

// undefined=加载中；null=主进程已查不到（窗口信息失效）
const payload = ref<FloatPlayerPayload | null | undefined>(undefined)
const avatarUrl = ref('')
const isMaximized = ref(false)
const hint = ref('')
// 提示图标随语义换：图钉对应置顶，链环对应复制地址
const hintIcon = ref<'pushpinFilled' | 'link'>('pushpinFilled')
let hintTimer: ReturnType<typeof setTimeout> | undefined

// 播放器上报的原始流地址（直播 rtmp / 回放 m3u8·mp4）：详情解析后才有值，下播后为空
const streamUrl = ref('')

// ── 标题栏公告：状态由 LivePlayer 上抛，浮层锚定在胶囊下方 ──────────────
const rootEl = ref<HTMLElement | null>(null)
const barEl = ref<HTMLElement | null>(null)
const announcement = ref<LiveAnnouncement | null>(null)
const announcementOpen = ref(false)
const announcementUnread = ref(false)
const announcementButton = ref<HTMLButtonElement | null>(null)
const announcementPopover = ref<HTMLElement | null>(null)
const announcementPopoverStyle = ref<Record<string, string>>({})
/** 本窗是否已经自动展示过一次公告；后续更新只标未读，不再自动弹出 */
const announcementAutoShown = ref(false)
const ANNOUNCEMENT_AUTO_CLOSE_MS = 7_000
let announcementAutoCloseTimer: ReturnType<typeof setTimeout> | undefined

// 本窗置顶策略由主进程持有（图钉只改这一扇窗，不落盘）
const topmost = ref<'always' | 'playing' | 'never'>('playing')
// null = 播放器还没上报；图钉亮灭要以「此刻是否真的置顶」为准
const playing = ref<boolean | null>(null)
const pinned = computed(() => isFloatTopmostPinned(topmost.value, playing.value))

let disposeMaximizeChange: (() => void) | undefined
let disposeTopmostChange: (() => void) | undefined

/** 播放窗与主窗口不共享 EventBus：上报主进程转发给主窗口，列表页才能刷新 */
function onLiveUnavailable(id: string) {
  void window.mainAPI.notifyLiveUnavailable(id)
}

onMounted(() => {
  EventBus.on('live-unavailable', onLiveUnavailable)
  void syncWindowFullscreen()
  void window.mainAPI.floatPlayerGetPayload(kind, liveId).then((value) => {
    payload.value = value
  })
  void window.mainAPI.windowIsMaximized().then((value) => {
    isMaximized.value = value
  })
  // 先订阅再取初值：取的过程中被改动也不会停在旧值上
  disposeTopmostChange = window.mainAPI.windowOnTopmostChange((preference) => {
    topmost.value = preference
  })
  void window.mainAPI.floatWindowGetTopmost().then((preference) => {
    if (preference)
      topmost.value = preference
  })
  disposeMaximizeChange = window.mainAPI.windowOnMaximizeChange((value) => {
    isMaximized.value = value
  })
})

/** 子播放器上抛公告：更新内容；未展开时标新，已展开时原地刷新并清除新消息提示 */
function onAnnouncement(value: LiveAnnouncement | null) {
  const previous = announcement.value
  if (!value) {
    announcement.value = null
    clearAnnouncementAutoClose()
    announcementOpen.value = false
    announcementUnread.value = false
    return
  }
  const changed = !previous || previous.text !== value.text || previous.time !== value.time
  announcement.value = value
  if (!changed)
    return
  if (!announcementAutoShown.value) {
    if (htmlFullscreen.value) {
      announcementUnread.value = true
      return
    }
    autoShowAnnouncement()
    return
  }
  if (announcementOpen.value) {
    void nextTick(updateAnnouncementPopoverPosition)
    if (announcementAutoCloseTimer !== undefined)
      scheduleAnnouncementAutoClose()
  }
  else {
    announcementUnread.value = true
  }
}

function clearAnnouncementAutoClose() {
  if (announcementAutoCloseTimer === undefined)
    return
  clearTimeout(announcementAutoCloseTimer)
  announcementAutoCloseTimer = undefined
}

function scheduleAnnouncementAutoClose() {
  clearAnnouncementAutoClose()
  announcementAutoCloseTimer = setTimeout(() => {
    announcementAutoCloseTimer = undefined
    if (announcementOpen.value)
      announcementOpen.value = false
  }, ANNOUNCEMENT_AUTO_CLOSE_MS)
}

/** 首次有公告时自动展开一次；若未被用户提前关闭，7 秒后自动收起 */
function autoShowAnnouncement() {
  if (announcementAutoShown.value || !announcement.value || htmlFullscreen.value)
    return
  announcementAutoShown.value = true
  announcementOpen.value = true
  announcementUnread.value = false
  void nextTick(updateAnnouncementPopoverPosition)
  scheduleAnnouncementAutoClose()
}

/** 浮层落在标题栏下方并右对齐胶囊；窄窗夹取到窗口内，避免越界或贴住边缘 */
function updateAnnouncementPopoverPosition() {
  const trigger = announcementButton.value
  const popover = announcementPopover.value
  const root = rootEl.value
  const bar = barEl.value
  if (!trigger || !popover || !root || !bar)
    return
  const triggerRect = trigger.getBoundingClientRect()
  const popoverRect = popover.getBoundingClientRect()
  const rootRect = root.getBoundingClientRect()
  const barRect = bar.getBoundingClientRect()
  const edge = 10
  const gap = 8
  const maxLeft = Math.max(edge, rootRect.width - popoverRect.width - edge)
  const preferredLeft = triggerRect.right - rootRect.left - popoverRect.width
  const left = Math.min(Math.max(preferredLeft, edge), maxLeft)
  announcementPopoverStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(barRect.bottom - rootRect.top + gap)}px`,
  }
}

function toggleAnnouncement() {
  if (!announcement.value)
    return
  if (announcementOpen.value) {
    clearAnnouncementAutoClose()
    announcementOpen.value = false
    return
  }
  announcementOpen.value = true
  announcementUnread.value = false
  void nextTick(updateAnnouncementPopoverPosition)
}

function closeAnnouncement() {
  clearAnnouncementAutoClose()
  announcementOpen.value = false
  void nextTick(() => announcementButton.value?.focus())
}

const announcementTimeText = computed(() => {
  const time = announcement.value?.time
  return time ? `更新于 ${new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''
})

const barTitle = computed(() => {
  const current = payload.value
  if (!current)
    return ''
  return current.nickname ? `${current.nickname}: ${current.title}` : current.title
})

const kindLabel = computed(() => kind === 'live' ? '直播' : kind === 'playback' ? '回放' : '视频')

// macOS 程序坞右键菜单 / 调度中心窗口标题。
// document.title 与原生窗口标题是两个独立字段：只改前者，程序坞右键里仍是建窗时的
// 「直播」/「回放」/「视频」。两条都要设，后者经 windowSetTitle 落到 Rust 的 set_title。
watchEffect(() => {
  const title = barTitle.value
  if (!title)
    return
  const full = `${kindLabel.value} · ${title}`
  document.title = full
  void window.mainAPI.windowSetTitle(full).catch(() => undefined)
})

const viewportWidth = ref(window.innerWidth)
const compact = computed(() => viewportWidth.value < 420)

function onClose() {
  // 先上报观看时长再关窗：窗口销毁后渲染层不再有机会发事件
  flushPlayDuration()
  void window.mainAPI.windowClose()
}

function onMinimize() {
  void window.mainAPI.windowMinimize()
}

/** 切换由主进程执行，新状态经 windowOnMaximizeChange 推回来（不做本地乐观更新） */
function onToggleMaximize() {
  void window.mainAPI.windowToggleMaximize()
}

/** 子播放器上报视频宽高比 → 主进程按比例定形窗口 */
function onAspect(aspect: number) {
  void window.mainAPI.floatWindowFitAspect(aspect)
}

function onAvatar(url: string) {
  if (url && url !== avatarUrl.value)
    avatarUrl.value = url
}

function onPlaying(value: boolean) {
  playing.value = value
  void window.mainAPI.floatWindowSetPlaying(value)
}

function showHint(text: string, icon: 'pushpinFilled' | 'link' = 'pushpinFilled') {
  hintIcon.value = icon
  hint.value = text
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    hint.value = ''
  }, 1800)
}

/** 子播放器上报原始播放地址，空串 = 已失效，复制入口随之置灰 */
function onSource(url: string) {
  streamUrl.value = url
}

/** 复制原始播放地址，供 VLC 等外部播放器直接打开 */
async function onCopyStreamUrl() {
  if (!streamUrl.value)
    return
  const copied = await copyText(streamUrl.value)
  showHint(copied ? '播放地址已复制' : '复制失败，请重试', 'link')
}

/** 图钉是本窗二态：点亮时取消置顶，未点亮时改为始终置顶 */
function onToggleTopmost() {
  const next = nextFloatTopmost(topmost.value, playing.value)
  void window.mainAPI.floatWindowSetTopmost(next).then(() => {
    showHint(next === 'always' ? '本窗已置顶 · 始终在最前' : '本窗已取消置顶 · 播放时也不置顶')
  })
}

const topmostTitle = computed(() => {
  if (pinned.value) {
    return topmost.value === 'always'
      ? '本窗已置顶 · 点击取消置顶'
      : '本窗播放中置顶（设置页策略）· 点击取消置顶'
  }
  return topmost.value === 'never'
    ? '本窗不置顶 · 点击始终置顶'
    : '本窗已暂停，暂不置顶（设置页策略）· 点击始终置顶'
})

// 全屏时标题栏虽不可见，其拖拽区仍可能吞点击：全屏期间停用 drag
/** 窗口全屏（不是 DOM 全屏）：全屏时标题栏隐藏，只留画面 */
const htmlFullscreen = ref(false)

async function syncWindowFullscreen() {
  try {
    htmlFullscreen.value = await window.mainAPI.windowIsFullscreen()
  }
  catch {
    htmlFullscreen.value = false
  }
}
useEventListener(window, 'resize', () => {
  viewportWidth.value = window.innerWidth
  // 窗口全屏状态由主进程持有；玩家按 Esc / 绿灯按钮退出全屏时这里同步回来，
  // 否则标题栏的收起状态会与实际不同步
  void syncWindowFullscreen()
  if (announcementOpen.value)
    void nextTick(updateAnnouncementPopoverPosition)
})

// Alt+F4 / 任务栏关闭走 pagehide，同样要上报
useEventListener(window, 'pagehide', () => {
  flushPlayDuration()
})

useEventListener(document, 'fullscreenchange', () => {
  htmlFullscreen.value = !!document.fullscreenElement
})
watch(htmlFullscreen, (fullscreen) => {
  if (fullscreen) {
    clearAnnouncementAutoClose()
    announcementOpen.value = false
  }
  else if (!announcementAutoShown.value) {
    autoShowAnnouncement()
  }
})
watch(announcementOpen, (open) => {
  if (open)
    void nextTick(updateAnnouncementPopoverPosition)
})
watch(() => payload.value?.liveId, () => {
  clearAnnouncementAutoClose()
  announcementAutoShown.value = false
  announcement.value = null
  announcementOpen.value = false
  announcementUnread.value = false
})
useEventListener(document, 'pointerdown', (event: PointerEvent) => {
  if (!announcementOpen.value)
    return
  const target = event.target as Node | null
  if (announcementButton.value?.contains(target) || announcementPopover.value?.contains(target))
    return
  clearAnnouncementAutoClose()
  announcementOpen.value = false
})
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || !announcementOpen.value)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  closeAnnouncement()
})
// 窗口全屏状态由主进程持有，本窗只镜像（切换在播放器的全屏按钮里发起）
onUnmounted(() => {
  EventBus.off('live-unavailable', onLiveUnavailable)
  disposeMaximizeChange?.()
  disposeTopmostChange?.()
  clearTimeout(hintTimer)
  clearAnnouncementAutoClose()
})
</script>

<template>
  <div class="fw-shell" :class="{ 'is-fullscreen': htmlFullscreen }">
    <div ref="rootEl" class="fw-root">
      <!-- 皮肤类 app-title-bar 提供底色 / 拖拽 / 按钮外观（与主窗同源），fw-bar 只补本窗排布 -->
      <div
        ref="barEl"
        class="fw-bar app-title-bar"
        :class="{ 'is-html-fullscreen': htmlFullscreen }"
        data-tauri-drag-region
        @dblclick="onToggleMaximize"
      >
        <button
          class="fw-pin"
          :class="{ 'is-on': pinned }"
          :title="topmostTitle"
          @click.stop="onToggleTopmost"
          @dblclick.stop
        >
          <MediaIcon name="pushpinFilled" />
        </button>
        <!-- 拖拽区必须逐个标：data-tauri-drag-region 不继承，子元素不标就会吞掉拖拽。
             kind 徽章兼作复制入口：hover 浮现链环，点击复制；无地址时置灰、仅当纯标识
             （可点元素自己不是拖拽区，正好让出点击） -->
        <button
          class="fw-kind"
          :class="{ 'is-playback': kind === 'playback', 'is-video': kind === 'video' }"
          :disabled="!streamUrl"
          :title="streamUrl ? `复制${kindLabel}地址` : '播放地址尚未就绪'"
          @click.stop="onCopyStreamUrl"
          @dblclick.stop
        >
          <span class="fw-kind-label">{{ kindLabel }}</span>
          <MediaIcon name="link" class="fw-kind-icon" />
        </button>
        <img v-if="avatarUrl" :src="avatarUrl" alt="avatar" class="fw-avatar" data-tauri-drag-region draggable="false">
        <span class="fw-title ellipsis" :title="barTitle" data-tauri-drag-region>{{ barTitle }}</span>
        <!-- 公告入口：标题栏内自适应胶囊，详情由根节点下的锚定浮层展示 -->
        <button
          v-if="announcement"
          ref="announcementButton"
          type="button"
          class="fw-announcement"
          :class="{ 'is-open': announcementOpen, 'is-unread': announcementUnread }"
          :title="announcementOpen ? '收起公告' : announcement.text"
          :aria-label="announcementUnread ? '有新公告，点击查看' : announcementOpen ? '收起公告' : '查看直播公告'"
          :aria-expanded="announcementOpen"
          aria-controls="fw-announcement-popover"
          @click.stop="toggleAnnouncement"
          @dblclick.stop
        >
          <MediaIcon name="megaphone" class="fw-announcement__icon" />
          <span class="fw-announcement__label">公告</span>
          <span class="fw-announcement__snippet">{{ announcement.text }}</span>
          <span v-if="announcementUnread" class="fw-announcement__dot" aria-hidden="true" />
        </button>
        <div class="app-title-bar-actions" @dblclick.stop>
          <button class="app-title-bar-btn" title="最小化" @click.stop="onMinimize">
            <MediaIcon name="minus" />
          </button>
          <button class="app-title-bar-btn" :title="isMaximized ? '还原' : '最大化'" @click.stop="onToggleMaximize">
            <MediaIcon :name="isMaximized ? 'windowRestore' : 'windowMaximize'" />
          </button>
          <button class="app-title-bar-btn app-title-bar-btn--close" title="关闭" @click.stop="onClose">
            <MediaIcon name="close" />
          </button>
        </div>
      </div>

      <div class="fw-body">
        <!-- 直播：原版 LivePlayer（结束卡 / 失败卡 / 下架广播 / 禁言门控 / 榜单 / 弹幕开关都在里面） -->
        <LivePlayer
          v-if="payload && kind === 'live'"
          :live-title="payload.title"
          :live-id="payload.liveId"
          :start-time="payload.startTime"
          :live-type="payload.liveType ?? 1"
          :live-mode="payload.liveMode ?? 0"
          :source="payload.source || 'user'"
          :avatar-url="payload.avatar || ''"
          :cover-url="payload.cover || ''"
          :bilibili-hint="payload.bilibiliHint"
          :bilibili-room-id="payload.bilibiliRoomId"
          :nickname="payload.nickname || ''"
          :compact="compact"
          @avatar="onAvatar"
          @aspect="onAspect"
          @playing="onPlaying"
          @source="onSource"
          @announcement="onAnnouncement"
          @close="onClose"
        />
        <!-- 官方视频：详情接口直给 MP4，复用回放引擎与播放器操作，不需要转流 -->
        <OfficialVideoPlayer
          v-else-if="payload && kind === 'video'"
          :url="payload.videoUrl || ''"
          :title="payload.title"
          :cover-url="payload.cover || ''"
          :compact="compact"
          @aspect="onAspect"
          @playing="onPlaying"
          @source="onSource"
        />
        <!-- 回放：原版 PlaybackPlayer（无 close emit，回放不依赖「直播下架」关闭路径） -->
        <PlaybackPlayer
          v-else-if="payload"
          :live-id="payload.liveId"
          :start-time="payload.startTime"
          :source="payload.source || 'user'"
          :avatar-url="payload.avatar || ''"
          :compact="compact"
          @avatar="onAvatar"
          @aspect="onAspect"
          @playing="onPlaying"
          @source="onSource"
        />
        <div v-else-if="payload === null" class="fw-hint">
          播放信息已失效，请关闭后重新打开
        </div>
        <div v-else class="fw-hint">
          正在打开播放窗口…
        </div>

        <Transition name="fw-toast">
          <div v-if="hint" class="fw-toast" role="status">
            <MediaIcon :name="hintIcon" />
            <span>{{ hint }}</span>
          </div>
        </Transition>
      </div>

      <!-- 公告浮层挂在根节点而非标题栏内：不被标题栏高度/拖拽区裁剪，定位由胶囊实时矩形计算 -->
      <Transition name="fw-notice">
        <aside
          v-if="announcement && announcementOpen && !htmlFullscreen"
          id="fw-announcement-popover"
          ref="announcementPopover"
          class="fw-notice"
          :style="announcementPopoverStyle"
          role="dialog"
          aria-modal="false"
          aria-label="直播公告"
          @dblclick.stop
        >
          <header class="fw-notice__head">
            <MediaIcon name="megaphone" class="fw-notice__icon" />
            <strong class="fw-notice__title">直播公告</strong>
            <span v-if="announcementTimeText" class="fw-notice__time">{{ announcementTimeText }}</span>
            <button
              type="button"
              class="fw-notice__close"
              title="关闭公告"
              aria-label="关闭公告"
              @click="closeAnnouncement"
            >
              <MediaIcon name="close" />
            </button>
          </header>
          <div class="fw-notice__body" aria-live="polite">
            {{ announcement.text }}
          </div>
        </aside>
      </Transition>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@renderer/assets/css/fluid' as *;

/*
 * 窗口外壳：透明窗 + 自绘圆角/投影（float_window.rs 已关掉系统窗影）。
 * 播放画面本身是直角全幅的，圆角只作用在窗壳上；全屏时去掉圆角与留白，
 * 否则全屏画面四角会被切掉一圈、还会留出没有内容的投影边。
 */
.fw-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  box-sizing: border-box;
}

.fw-root {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--el-bg-color-page);
  color: var(--el-text-color-primary);
}

/* 窗口圆角与外框描边由系统窗口（shadow: true）原生绘制，不再叠画直角内线以免四角被裁出缺口 */

/* 高度与 Rust 侧 float_bar_height() 是同一条曲线：窄窗 30px、1200 及以上 34px */
.fw-bar {
  --bar-h: #{fp(30px, 34px, 1)};
  height: var(--bar-h);
  /* 栏高上限 34 = FLOAT_BAR_HEIGHT；按钮 / 图标 / 间距也在 1200 封顶，
     否则窗口继续变宽时它们还会等比放大，栏内会被挤成宽扁条。 */
  --bar-btn-w: #{fp(28px, 48px, 1)};
  --bar-icon-size: #{fp(13px, 16px, 1)};
  gap: #{fp(6px, 9px, 1)};
  padding: 0 0 0 6px;
  background: linear-gradient(90deg, #f6f3fe, #f0edfc);
  backdrop-filter: none;
  border-bottom: 1px solid rgba(var(--brand-rgb), 0.14);
  color: #1a1629;

  :deep(.app-title-bar-btn) {
    color: #4b4560;

    &:hover,
    &:focus-visible {
      background: rgba(var(--brand-rgb), 0.1);
      color: var(--brand-ink);
    }
  }

  :deep(.app-title-bar-btn--close:hover),
  :deep(.app-title-bar-btn--close:focus-visible) {
    background: #dc2626;
    color: #fff;
  }
}

/* 窗口全屏时整条标题栏收起 */
.fw-bar.is-html-fullscreen {
  display: none;
}

.fw-pin {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fp(24px, 28px, 1);
  height: fp(24px, 28px, 1);
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  font-size: var(--bar-icon-size);
  color: #5b5470;
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s var(--ease-out),
    background-color 0.15s var(--ease-out);

  &:hover {
    color: var(--brand-ink);
    background: rgba(var(--brand-rgb), 0.1);
  }
}

.fw-pin.is-on {
  color: var(--brand-ink);
  background: rgba(var(--brand-rgb), 0.16);

  &:hover {
    background: rgba(var(--brand-rgb), 0.24);
  }
}

/* kind 徽章兼作复制入口：hover 时文字与链环交叉淡换，无地址时仅当标识 */
.fw-kind {
  position: relative;
  flex-shrink: 0;
  padding: 2px fp(6px, 8px, 1);
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: fp(10px, 11px, 1);
  font-weight: 600;
  line-height: 1.3;
  color: #fff;
  background: var(--color-lives);
  /* 标题栏整条是拖拽区，按钮必须让出 */
  -webkit-app-region: no-drag;
  cursor: pointer;
  transition: filter 0.15s ease;

  /* 底色已是 hover 反馈，只轻轻提亮 */
  &:hover:not(:disabled) {
    filter: brightness(1.12);
  }

  &:active:not(:disabled) {
    filter: brightness(0.95);
  }

  &:disabled {
    cursor: default;
  }

  &.is-playback {
    color: #fff;
    background: var(--gradient-brand);
  }

  &.is-video {
    color: #fff;
    background: var(--color-albums);
  }
}

/* 文字与链环同位交叉淡换，徽章尺寸不跳 */
.fw-kind-label {
  transition: opacity 0.15s ease;
}

.fw-kind-icon {
  position: absolute;
  inset: 0;
  width: 1.1em;
  height: 1.1em;
  margin: auto;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.fw-kind:hover:not(:disabled) .fw-kind-label {
  opacity: 0;
}

.fw-kind:hover:not(:disabled) .fw-kind-icon {
  opacity: 1;
}

.fw-avatar {
  width: fp(20px, 22px, 1);
  height: fp(20px, 22px, 1);
  border-radius: 50%;
  flex-shrink: 0;
  object-fit: cover;
  border: 1px solid rgba(var(--brand-rgb), 0.18);
}

.fw-title {
  flex: 1;
  min-width: 0;
  font-size: fp(12px, 13px, 1);
  font-weight: 600;
  color: #1a1629;
}

/* 公告胶囊：浅金底 + 深琥珀字，贴合浅色标题栏；窄窗只留图标，宽窗逐级展开标签与摘要。 */
.fw-announcement {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: fp(24px, 28px, 1);
  min-width: fp(24px, 28px, 1);
  padding: 0 fp(5px, 7px, 1);
  border: 0;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: fp(10px, 11px, 1);
  line-height: 1;
  color: #7a5200;
  background: rgba(247, 186, 42, 0.16);
  box-shadow: inset 0 0 0 1px rgba(190, 133, 15, 0.26);
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.1s ease;

  &:hover {
    color: #6b4500;
    background: rgba(247, 186, 42, 0.25);
  }

  &:active {
    transform: scale(0.94);
  }

  &.is-open {
    color: #5f3d00;
    background: rgba(247, 186, 42, 0.34);
    box-shadow: inset 0 0 0 1px rgba(181, 123, 7, 0.52);
  }
}

.fw-announcement__icon {
  flex: none;
  font-size: var(--bar-icon-size);
}

.fw-announcement__label {
  display: none;
  flex: none;
  margin-left: fp(4px, 5px, 1);
  font-weight: 600;
  white-space: nowrap;
}

.fw-announcement__snippet {
  display: none;
  flex: 0 1 auto;
  min-width: 0;
  margin-left: clamp(0px, calc(100vw - 640px), #{fp(4px, 5px, 1)});
  overflow: hidden;
  font-weight: 400;
  color: #6d5a37;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fw-announcement.is-open .fw-announcement__snippet {
  color: #5f4108;
}

.fw-announcement__dot {
  position: absolute;
  top: 1px;
  right: 1px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-lives);
  box-shadow: 0 0 0 1.5px #f3f0fb;
  pointer-events: none;
}

@media (width >= 420px) {
  .fw-announcement {
    max-width: min(240px, 30vw);
    padding-inline: fp(7px, 9px, 1);
  }

  .fw-announcement__label {
    display: inline;
  }

  .fw-announcement__snippet {
    display: block;
    max-width: clamp(0px, calc(100vw - 640px), 180px);
  }
}

.fw-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: #09090b;
}

/* 公告浮层：与标题栏同源的浅色纸面，不用深色蒙层压视频；位置由脚本夹取到标题栏下方。 */
.fw-notice {
  position: absolute;
  z-index: 38;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(360px, calc(100vw - 20px));
  max-height: min(48vh, 320px);
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid rgba(var(--brand-rgb), 0.14);
  color: var(--el-text-color-primary);
  background:
    radial-gradient(260px 90px at 0% 0%, rgba(var(--brand-rgb), 0.1), transparent 72%),
    linear-gradient(180deg, #fff 0%, #f7f4fd 100%);
  box-shadow:
    0 2px 6px -1px rgba(var(--shadow-rgb), 0.14),
    0 18px 40px -14px rgba(20, 18, 32, 0.46);
}

.fw-notice__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: fp(5px, 7px, 1);
  padding: 11px 10px 10px 12px;
  border-bottom: 1px solid rgba(var(--brand-rgb), 0.08);
}

.fw-notice__icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  font-size: 15px;
  color: #9a6500;
  background: rgba(247, 186, 42, 0.2);
  box-shadow: inset 0 0 0 1px rgba(190, 133, 15, 0.12);
}

.fw-notice__title {
  flex: none;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  color: #6b4500;
}

.fw-notice__time {
  min-width: 0;
  margin-left: auto;
  overflow: hidden;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fw-notice__close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  font-size: 14px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--brand-primary);
    background: rgba(var(--brand-rgb), 0.1);
  }
}

.fw-notice__body {
  min-height: 0;
  padding: 11px 14px 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--brand-rgb), 0.24) transparent;
  font-size: fp(12px, 13px);
  line-height: 1.75;
  color: var(--el-text-color-regular);
  overflow-wrap: anywhere;
  white-space: pre-line;
  user-select: text;
  cursor: text;
}

.fw-notice-enter-active,
.fw-notice-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.fw-notice-enter-from,
.fw-notice-leave-to {
  opacity: 0;
  transform: translateY(-5px);
}

.fw-toast {
  position: absolute;
  top: 12px;
  left: 50%;
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 24px);
  padding: fp(7px, 9px) fp(14px, 18px);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: var(--radius-pill);
  font-size: var(--fp-font);
  line-height: 1.4;
  color: #fff;
  background: rgba(22, 18, 38, 0.86);
  box-shadow: 0 10px 26px -14px rgba(0, 0, 0, 0.8);
  backdrop-filter: blur(8px);
  pointer-events: none;
  transform: translateX(-50%);
}

.fw-toast-enter-active,
.fw-toast-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.fw-toast-enter-from,
.fw-toast-leave-to {
  opacity: 0;
  transform: translate(-50%, -6px);
}

@media (prefers-reduced-motion: reduce) {
  .fw-toast-enter-active,
  .fw-toast-leave-active,
  .fw-notice-enter-active,
  .fw-notice-leave-active {
    transition: none;
  }
}

.fw-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
}
</style>
