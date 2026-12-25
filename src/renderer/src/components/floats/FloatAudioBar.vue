<script setup lang="ts">
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import useAudioPlayerStore from '@renderer/stores/audio-player'
import { formatMediaTime } from '@renderer/utils/time-format'
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'

const {
  playlist,
  currentIndex,
  currentTrack,
  playing,
  currentTime,
  duration,
  volume,
  muted,
  playAt,
  togglePlay,
  next,
  prev,
  seek,
  setVolume,
  toggleMute,
  removeAt,
  clearAll,
  isCurrent,
  isBroken,
} = useAudioPlayerStore()

/** 队列面板展开态 */
const panelVisible = ref(false)
/** 折叠为左下角迷你黑胶圆球 */
const collapsed = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const progressRef = ref<HTMLElement | null>(null)

// 进度条拖拽 / 悬停预览状态
const dragging = ref(false)
const dragRatio = ref(0)
const hovering = ref(false)
const hoverRatio = ref(0)

// 音量浮层：悬停展开竖向滑块，220ms 延迟收起防斜移误关；拖动期间锁定不收起
const VOLUME_WHEEL_STEP = 0.05
const volumeOpen = ref(false)
const volumeDragging = ref(false)
const volumePointerInside = ref(false)
let volumeCloseTimer: ReturnType<typeof setTimeout> | null = null
const volumeHint = ref('')
let volumeHintTimer: ReturnType<typeof setTimeout> | null = null

const volumePercent = computed(() => Math.round(Math.min(1, Math.max(0, volume.value)) * 100))
const isMutedVisual = computed(() => muted.value || volume.value <= 0)
const sliderPercent = computed(() => (isMutedVisual.value ? 0 : volumePercent.value))

function showVolumeHint(text: string) {
  volumeHint.value = text
  if (volumeHintTimer)
    clearTimeout(volumeHintTimer)
  volumeHintTimer = setTimeout(() => {
    volumeHint.value = ''
    volumeHintTimer = null
  }, 1000)
}

function clearVolumeCloseTimer() {
  if (volumeCloseTimer) {
    clearTimeout(volumeCloseTimer)
    volumeCloseTimer = null
  }
}

function openVolume() {
  volumePointerInside.value = true
  clearVolumeCloseTimer()
  volumeOpen.value = true
}

function scheduleCloseVolume() {
  volumePointerInside.value = false
  if (volumeDragging.value)
    return
  clearVolumeCloseTimer()
  volumeCloseTimer = setTimeout(() => {
    volumeOpen.value = false
    volumeCloseTimer = null
  }, 220)
}

function onVolumeSliderPointerDown() {
  volumeDragging.value = true
  clearVolumeCloseTimer()
}

function onVolumeInput(event: Event) {
  const value = Number.parseFloat((event.target as HTMLInputElement).value)
  if (Number.isNaN(value))
    return
  const percent = Math.round(Math.min(100, Math.max(0, value)))
  setVolume(percent / 100)
  showVolumeHint(percent > 0 ? `音量 ${percent}%` : '静音')
}

function onToggleMute() {
  toggleMute()
  showVolumeHint(isMutedVisual.value ? '静音' : `音量 ${volumePercent.value}%`)
}

function onVolumeWheel(event: WheelEvent) {
  const base = isMutedVisual.value ? 0 : volume.value
  const delta = event.deltaY < 0 ? VOLUME_WHEEL_STEP : -VOLUME_WHEEL_STEP
  const next = Math.round(Math.min(1, Math.max(0, base + delta)) * 100) / 100
  setVolume(next)
  const percent = Math.round(next * 100)
  showVolumeHint(percent > 0 ? `音量 ${percent}%` : '静音')
}

useEventListener(window, 'pointerup', () => {
  if (!volumeDragging.value)
    return
  volumeDragging.value = false
  if (!volumePointerInside.value)
    scheduleCloseVolume()
})

useEventListener(window, 'pointercancel', () => {
  if (!volumeDragging.value)
    return
  volumeDragging.value = false
  if (!volumePointerInside.value)
    scheduleCloseVolume()
})

const progress = computed(() => {
  if (!duration.value)
    return 0
  return Math.min(1, Math.max(0, currentTime.value / duration.value))
})

const displayProgress = computed(() => (dragging.value ? dragRatio.value : progress.value))
const canSeek = computed(() => duration.value > 0)
const previewRatio = computed(() => (dragging.value ? dragRatio.value : hoverRatio.value))
const showProgressTip = computed(() => canSeek.value && (dragging.value || hovering.value))
const previewTimeText = computed(() => formatMediaTime(previewRatio.value * (duration.value || 0)))

const hasPlayableTrack = computed(() => playlist.value.some(track => !isBroken(track.url)))
const hasPrevPlayable = computed(() => {
  for (let i = currentIndex.value - 1; i >= 0; i--) {
    if (!isBroken(playlist.value[i].url))
      return true
  }
  return false
})
const hasNextPlayable = computed(() => {
  for (let i = currentIndex.value + 1; i < playlist.value.length; i++) {
    if (!isBroken(playlist.value[i].url))
      return true
  }
  return false
})
/** 上一首可用条件：存在更早的可用曲目，或当前曲目已播超 3 秒（点击可回到开头） */
const canPrev = computed(() => currentIndex.value >= 0 && (currentTime.value > 3 || hasPrevPlayable.value))

const barTitle = computed(() => currentTrack.value?.name || '播放列表')
const barSubTitle = computed(() =>
  currentTrack.value
    ? `${currentTrack.value.singer} · ${currentTrack.value.albumTitle}`
    : `${playlist.value.length} 首待播`,
)

const coverStyle = computed(() => ({
  '--cover': currentTrack.value?.cover ? `url(${currentTrack.value.cover})` : 'none',
}))

function getRatioFromPointer(event: PointerEvent): number {
  const el = progressRef.value
  if (!el)
    return 0
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0)
    return 0
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
}

function onProgressPointerDown(event: PointerEvent) {
  if (!canSeek.value || event.button !== 0)
    return
  const el = progressRef.value
  el?.setPointerCapture?.(event.pointerId)
  dragging.value = true
  dragRatio.value = getRatioFromPointer(event)
}

function onProgressPointerMove(event: PointerEvent) {
  if (!canSeek.value)
    return
  const ratio = getRatioFromPointer(event)
  if (dragging.value) {
    dragRatio.value = ratio
    return
  }
  hovering.value = true
  hoverRatio.value = ratio
}

function finishProgressDrag(event: PointerEvent, commit: boolean) {
  if (!dragging.value)
    return
  const el = progressRef.value
  if (el?.hasPointerCapture?.(event.pointerId))
    el.releasePointerCapture(event.pointerId)
  const ratio = getRatioFromPointer(event)
  dragging.value = false
  if (commit && canSeek.value)
    seek(ratio * duration.value)
}

function onProgressPointerLeave() {
  hovering.value = false
}

function onTrackClick(index: number, url: string) {
  if (isBroken(url))
    return
  playAt(index)
}

function onInfoKeydown(event: KeyboardEvent) {
  if (event.isComposing)
    return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    panelVisible.value = !panelVisible.value
  }
}

/** 切换折叠态（折叠时同步收起队列面板与音量浮层） */
function toggleCollapsed() {
  collapsed.value = !collapsed.value
  if (collapsed.value) {
    panelVisible.value = false
    volumeOpen.value = false
  }
}

/** 一键停止播放并关闭浮窗 */
function onCloseBar() {
  clearVolumeCloseTimer()
  volumeOpen.value = false
  panelVisible.value = false
  collapsed.value = false
  clearAll()
}

// 列表被逐首移除清空时复位折叠态，下次起播默认以完整条出现
watch(() => playlist.value.length, (length) => {
  if (length === 0) {
    panelVisible.value = false
    collapsed.value = false
  }
})

// 展开面板时自动滚动到当前播放行
watch(panelVisible, async (visible) => {
  if (!visible)
    return
  await nextTick()
  panelRef.value?.querySelector('.panel-row.is-current')?.scrollIntoView({ block: 'nearest' })
})

// 点面板与播放条外部区域自动收起
useEventListener(document, 'pointerdown', (event: PointerEvent) => {
  if (!panelVisible.value)
    return
  if (rootRef.value && !rootRef.value.contains(event.target as Node))
    panelVisible.value = false
})

// 按 Esc 收起队列面板（跳过输入法组词态）
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing)
    return
  if (event.key === 'Escape' && panelVisible.value)
    panelVisible.value = false
})

onUnmounted(() => {
  clearVolumeCloseTimer()
  if (volumeHintTimer)
    clearTimeout(volumeHintTimer)
})
</script>

<template>
  <!-- 播放列表为空时整体隐藏（清空队列必已停止播放） -->
  <div v-if="playlist.length" ref="rootRef" class="float-audio">
    <!-- 队列面板：向上展开 -->
    <transition name="panel-pop">
      <div v-if="panelVisible" ref="panelRef" class="audio-panel frosted-surface">
        <div class="panel-head">
          <span class="panel-title">播放列表</span>
          <span class="panel-count">{{ playlist.length }} 首</span>
        </div>
        <el-scrollbar max-height="300px" class="panel-scroll">
          <div
            v-for="(track, index) in playlist"
            :key="track.key"
            class="panel-row"
            :class="{ 'is-current': isCurrent(track.key), 'is-broken': isBroken(track.url) }"
            @click="onTrackClick(index, track.url)"
          >
            <span class="row-index">
              <!-- 当前播放：均衡器跳动动效 -->
              <span v-if="isCurrent(track.key)" class="eq" :class="{ paused: !playing }">
                <i /><i /><i />
              </span>
              <template v-else>{{ index + 1 }}</template>
            </span>
            <CoverImage class="row-cover" :src="track.cover" :alt="track.name" loading="lazy">
              <span class="row-cover-ph"><MediaIcon name="playlistFilled" :size="14" /></span>
            </CoverImage>
            <div class="row-info">
              <div class="row-name ellipsis" :title="isBroken(track.url) ? `${track.name}（音频不可用）` : track.name">
                {{ track.name }}
              </div>
              <div class="row-album ellipsis" :title="`${track.singer} · ${track.albumTitle}`">
                {{ track.singer }} · {{ track.albumTitle }}
              </div>
            </div>
            <button class="row-remove" title="移除" @click.stop="removeAt(index)">
              <MediaIcon name="close" :size="13" />
            </button>
          </div>
        </el-scrollbar>
      </div>
    </transition>

    <!-- 折叠态：外层定位容器 + 同级圆球按钮与关闭徽章，避免交互元素嵌套截获键盘事件 -->
    <div v-if="collapsed" class="audio-orb-wrap">
      <button
        type="button"
        class="audio-orb frosted-surface"
        :class="{ 'is-playing': playing }"
        :style="{ '--orb-progress': `${displayProgress * 360}deg` }"
        :title="currentTrack ? `展开播放条 · ${currentTrack.name}` : '展开播放条'"
        :aria-label="currentTrack ? `展开播放条 · ${currentTrack.name}` : '展开播放条'"
        @click="toggleCollapsed"
      >
        <span class="bar-vinyl" :class="{ 'is-playing': playing }" :style="coverStyle" />
        <!-- 呼吸光环：只动 transform / opacity（独立元素增绘，不逐帧重画 box-shadow） -->
        <span class="orb-pulse" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="bar-close bar-close--orb"
        title="停止并关闭"
        aria-label="停止并关闭"
        @click="onCloseBar"
      >
        <MediaIcon name="close" :size="11" />
      </button>
    </div>

    <!-- 展开态迷你播放条：小旋转黑胶 + 进度 + 控制键；悬停右上角浮出关闭徽章 -->
    <div v-else class="audio-bar frosted-surface" :class="{ 'is-playing': playing }">
      <button
        class="bar-close"
        title="停止并关闭"
        aria-label="停止并关闭"
        @click.stop="onCloseBar"
      >
        <MediaIcon name="close" :size="11" />
      </button>

      <div
        ref="progressRef"
        class="bar-progress"
        :class="{ 'is-dragging': dragging, 'is-disabled': !canSeek }"
        @pointerdown="onProgressPointerDown"
        @pointermove="onProgressPointerMove"
        @pointerup="finishProgressDrag($event, true)"
        @pointercancel="finishProgressDrag($event, false)"
        @pointerleave="onProgressPointerLeave"
      >
        <div class="bar-progress-fill" :class="{ 'is-playing': playing }" :style="{ width: `${displayProgress * 100}%` }">
          <span v-if="canSeek" class="bar-progress-thumb" />
        </div>
        <span
          v-if="showProgressTip"
          class="bar-progress-tip"
          :style="{ left: `${previewRatio * 100}%` }"
        >
          {{ previewTimeText }}
        </span>
      </div>

      <span
        class="bar-vinyl"
        :class="{ 'is-playing': playing }"
        :style="coverStyle"
        role="button"
        tabindex="0"
        title="收起为迷你黑胶"
        @click="toggleCollapsed"
        @keydown.enter.space.prevent="toggleCollapsed"
      >
        <span class="vinyl-pulse" aria-hidden="true" />
      </span>

      <div
        class="bar-info"
        role="button"
        tabindex="0"
        :aria-expanded="panelVisible"
        :title="panelVisible ? '收起播放列表' : `${barTitle} · 点击展开播放列表`"
        @click="panelVisible = !panelVisible"
        @keydown="onInfoKeydown"
      >
        <div class="bar-name-row">
          <span v-if="playing" class="eq bar-eq" aria-hidden="true">
            <i /><i /><i />
          </span>
          <div class="bar-name ellipsis">
            {{ barTitle }}
          </div>
        </div>
        <div class="bar-sub-row" :title="barSubTitle">
          <span v-if="currentTrack" class="bar-time">{{ formatMediaTime(currentTime) }} / {{ formatMediaTime(duration) }}</span>
          <span v-else class="bar-sub ellipsis">{{ barSubTitle }}</span>
        </div>
      </div>

      <div class="bar-actions">
        <button
          class="ctrl-btn"
          :title="currentTime > 3 ? '重新播放本曲' : '上一首'"
          :disabled="!canPrev"
          @click="prev"
        >
          <MediaIcon name="prevFilled" :size="14" />
        </button>
        <button
          class="ctrl-btn ctrl-main"
          :title="playing ? '暂停' : '播放'"
          :disabled="!hasPlayableTrack"
          @click="togglePlay"
        >
          <MediaIcon :name="playing ? 'pauseFilled' : 'playFilled'" :size="15" />
        </button>
        <button
          class="ctrl-btn"
          title="下一首"
          :disabled="!hasNextPlayable"
          @click="next"
        >
          <MediaIcon name="nextFilled" :size="14" />
        </button>

        <!-- 音量：点喇叭切静音，悬停浮出竖向滑块，支持滚轮微调 -->
        <div
          class="bar-volume"
          @pointerenter="openVolume"
          @pointerleave="scheduleCloseVolume"
          @wheel.prevent="onVolumeWheel"
        >
          <button
            class="ctrl-btn"
            :class="{ 'is-active': volumeOpen }"
            :title="isMutedVisual ? '取消静音' : `音量 ${volumePercent}%`"
            :aria-label="isMutedVisual ? '取消静音' : '静音'"
            @click="onToggleMute"
          >
            <MediaIcon :name="isMutedVisual ? 'volumeOff' : 'volumeOn'" :size="14" />
          </button>

          <div v-if="volumeOpen" class="bar-volume-panel frosted-surface">
            <div class="bar-volume-track">
              <input
                type="range"
                class="bar-volume-slider"
                min="0"
                max="100"
                step="1"
                :value="sliderPercent"
                :style="{ '--fill': `${sliderPercent}%` }"
                aria-label="音量"
                @pointerdown.stop="onVolumeSliderPointerDown"
                @input="onVolumeInput"
              >
            </div>
          </div>

          <Transition name="vol-hint">
            <span v-if="volumeHint" class="bar-volume-hint" :class="{ 'is-above-panel': volumeOpen }">
              {{ volumeHint }}
            </span>
          </Transition>
        </div>

        <button
          class="ctrl-btn ctrl-list"
          :class="{ 'is-active': panelVisible }"
          :title="panelVisible ? '收起播放列表' : '播放列表'"
          @click="panelVisible = !panelVisible"
        >
          <MediaIcon name="playlistFilled" :size="14" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 左下角浮动播放条：与底部 Dock 同层的中性卡片表层 */
.float-audio {
  position: fixed;
  left: 14px;
  bottom: 14px;
  z-index: 99;
}

/* ===== 队列面板 ===== */
.audio-panel {
  --glass-fill: rgba(255, 255, 255, 0.96);
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  width: min(340px, calc(100vw - 28px));
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid var(--el-border-color-extra-light);

  .panel-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .panel-count {
    flex: 1;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--el-text-color-placeholder);
  }
}

.panel-scroll {
  :deep(.el-scrollbar__view) {
    padding: 4px 6px 8px;
  }
}

.panel-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background-color 0.15s var(--ease-out);

  &:hover {
    background: var(--el-fill-color-light);

    .row-remove {
      opacity: 1;
    }
  }

  &.is-current {
    background: var(--brand-soft);

    .row-name {
      color: var(--brand-ink);
      font-weight: 500;
    }
  }

  &.is-broken {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.row-index {
  flex: none;
  width: 20px;
  text-align: center;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

.row-cover {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 6px;
  object-fit: cover;
}

.row-cover-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  border-radius: 6px;
  background: var(--el-fill-color);
  color: var(--el-text-color-secondary);
}

.row-info {
  flex: 1;
  min-width: 0;
}

.row-name {
  font-size: 13px;
  color: var(--el-text-color-primary);
}

.row-album {
  margin-top: 2px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.row-remove {
  flex: none;
  display: inline-flex;
  padding: 4px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--el-text-color-placeholder);
  cursor: pointer;
  opacity: 0;
  transition:
    opacity 0.15s var(--ease-out),
    color 0.15s var(--ease-out),
    background-color 0.15s var(--ease-out);

  &:hover {
    background: color-mix(in srgb, var(--el-color-danger) 10%, transparent);
    color: var(--el-color-danger);
  }
}

/* ===== 折叠态迷你黑胶圆球 ===== */
.audio-orb-wrap {
  position: relative;
  display: inline-flex;
}

.audio-orb {
  --glass-fill: rgba(255, 255, 255, 0.96);
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  box-shadow: var(--shadow-md);
  cursor: pointer;
  transition: transform 0.15s var(--ease-out);

  &::before {
    content: '';
    position: absolute;
    inset: -1px;
    border-radius: 50%;
    padding: 2px;
    background: conic-gradient(
      var(--brand-primary) 0deg,
      var(--brand-secondary) calc(var(--orb-progress, 0deg) * 0.6),
      var(--brand-primary) var(--orb-progress, 0deg),
      transparent var(--orb-progress, 0deg)
    );
    -webkit-mask:
      linear-gradient(#000 0 0) content-box,
      linear-gradient(#000 0 0);
    mask:
      linear-gradient(#000 0 0) content-box,
      linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    pointer-events: none;
  }

  &:hover {
    transform: translateY(-1px);
  }

  &:active {
    transform: scale(0.97);
  }
}

/* 黑胶 / 圆球的播放呼吸环：外扩光圈用独立 span 做 transform + opacity，
 * 不再逐帧动画 box-shadow（盒阴影每帧都会触发 Paint / Layerize，带 backdrop-filter 的播放条上尤其重） */
.vinyl-pulse,
.orb-pulse {
  position: absolute;
  inset: 0;
  border: 2px solid rgba(var(--brand-rgb), 0.3);
  border-radius: 50%;
  opacity: 0;
  pointer-events: none;
}

.bar-vinyl.is-playing .vinyl-pulse {
  animation: audio-pulse-ring 2.2s ease-in-out infinite;
}

.audio-orb.is-playing .orb-pulse {
  animation: audio-pulse-ring 2.2s ease-in-out infinite;
}

/* ===== 迷你播放条 ===== */
.audio-bar {
  --glass-fill: rgba(255, 255, 255, 0.88);
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 316px;
  padding: 8px 10px;
  border: 1px solid rgba(255, 255, 255, 0.85);
  border-radius: var(--radius-lg);
  background: var(--glass-fill);
  backdrop-filter: blur(18px) saturate(165%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.9),
    var(--shadow-md);
  transition:
    border-color 0.2s var(--ease-out),
    box-shadow 0.2s var(--ease-out);

  &.is-playing {
    border-color: color-mix(in srgb, var(--brand-primary) 32%, transparent);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.9),
      0 8px 24px -8px rgba(var(--brand-rgb), 0.26);
  }
}

/* 右上角悬浮关闭徽章 */
.bar-close {
  position: absolute;
  top: -7px;
  right: -7px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  background: var(--el-bg-color);
  color: var(--el-text-color-secondary);
  box-shadow: var(--shadow-xs);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity 0.15s var(--ease-out),
    background-color 0.15s var(--ease-out),
    border-color 0.15s var(--ease-out),
    color 0.15s var(--ease-out);

  .audio-bar:hover &,
  .audio-bar:focus-within &,
  .audio-orb-wrap:hover &,
  .audio-orb-wrap:focus-within & {
    opacity: 1;
    pointer-events: auto;
  }

  &:hover {
    border-color: var(--el-color-danger);
    background: var(--el-color-danger);
    color: #fff;
  }
}

.bar-close--orb {
  top: -4px;
  right: -4px;
}

/* 顶部细进度条 */
.bar-progress {
  position: absolute;
  top: -5px;
  left: 12px;
  right: 12px;
  height: 10px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  touch-action: none;

  &.is-disabled {
    cursor: default;
  }

  &::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: 4px;
    height: 2px;
    border-radius: inherit;
    background: var(--el-border-color);
    transition:
      top 0.15s var(--ease-out),
      height 0.15s var(--ease-out);
  }

  &:not(.is-disabled):hover::before,
  &.is-dragging::before {
    top: 3px;
    height: 4px;
  }
}

.bar-progress-fill {
  position: relative;
  height: 2px;
  margin-top: 4px;
  border-radius: inherit;
  background: var(--gradient-brand);
  transition:
    height 0.15s var(--ease-out),
    margin-top 0.15s var(--ease-out);
  pointer-events: none;

  .bar-progress:not(.is-disabled):hover &,
  .bar-progress.is-dragging & {
    height: 4px;
    margin-top: 3px;
  }
}

.bar-progress-thumb {
  position: absolute;
  right: 0;
  top: 50%;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--brand-secondary);
  border: 2px solid #fff;
  box-shadow: var(--shadow-glow);
  transform: translate(50%, -50%) scale(0);
  opacity: 0;
  transition:
    transform 0.15s var(--ease-out),
    opacity 0.15s var(--ease-out);

  .bar-progress:not(.is-disabled):hover &,
  .bar-progress.is-dragging & {
    transform: translate(50%, -50%) scale(1);
    opacity: 1;
  }
}

.bar-progress-tip {
  position: absolute;
  bottom: calc(100% + 4px);
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  background: #171717;
  color: #fff;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  white-space: nowrap;
  transform: translateX(-50%);
  pointer-events: none;
}

/* 小黑胶：纹理真实，播放时旋转（暂停即停） */
.bar-vinyl {
  position: relative;
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: repeating-radial-gradient(circle at 50% 50%, #18181b 0 1.5px, #27272a 1.5px 2.5px);
  box-shadow:
    var(--shadow-xs),
    inset 0 0 0 1px rgba(255, 255, 255, 0.08);
  cursor: pointer;

  &::after {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    width: 16px;
    height: 16px;
    margin: -8px 0 0 -8px;
    border-radius: 50%;
    background-image: var(--cover);
    background-size: cover;
    background-position: center;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.25);
    animation: spin 8s linear infinite;
    animation-play-state: paused;
  }

  &.is-playing {
    &::after {
      animation-play-state: running;
    }
  }
}

.bar-info {
  flex: 1;
  min-width: 0;
  margin: -3px -4px;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background-color 0.15s var(--ease-out);

  &:hover {
    background: var(--el-fill-color-light);

    .bar-name {
      color: var(--brand-ink);
    }
  }
}

.bar-name-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.bar-eq {
  flex: none;
  height: 10px;
}

.bar-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--el-text-color-primary);
  transition: color 0.15s var(--ease-out);
}

.bar-sub-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  margin-top: 2px;
}

.bar-sub {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.bar-time {
  flex: none;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

.bar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.ctrl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--el-text-color-regular);
  cursor: pointer;
  transition:
    background-color 0.15s var(--ease-out),
    color 0.15s var(--ease-out),
    transform 0.12s var(--ease-out);

  &:hover:not(:disabled) {
    background: var(--el-fill-color-light);
    color: var(--el-text-color-primary);
  }

  &:active:not(:disabled) {
    transform: scale(0.95);
  }

  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  /* 主播放键：品牌紫粉渐变 */
  &.ctrl-main {
    width: 30px;
    height: 30px;
    margin: 0 2px;
    border-radius: 50%;
    background: var(--gradient-brand);
    color: #fff;
    box-shadow: var(--shadow-glow);

    &:hover:not(:disabled) {
      color: #fff;
      background: var(--gradient-brand-hover);
    }
  }

  &.is-active {
    color: var(--brand-ink);
    background: var(--brand-soft);
  }
}

/* 音量：锚住喇叭钮，向上浮出竖向滑块 */
.bar-volume {
  position: relative;
  flex: none;
}

.bar-volume-panel {
  --glass-fill: rgba(255, 255, 255, 0.96);
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  justify-content: center;
  padding: 8px 6px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-md);
  z-index: 4;
}

.bar-volume-track {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 92px;
  cursor: pointer;
}

.bar-volume-slider {
  --vol-track: #{fluid(5px, 6px)};
  --vol-thumb: #{fluid(12px, 14px)};
  width: 100%;
  height: 100%;
  margin: 0;
  writing-mode: vertical-lr;
  direction: rtl;
  -webkit-appearance: none;
  appearance: none;
  background: transparent;
  cursor: pointer;

  &::-webkit-slider-runnable-track {
    width: var(--vol-track);
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(
      to top,
      var(--brand-primary),
      var(--brand-secondary) var(--fill, 0%),
      var(--el-border-color) var(--fill, 0%)
    );
  }

  &::-webkit-slider-thumb {
    -webkit-appearance: none;
    box-sizing: border-box;
    width: var(--vol-thumb);
    height: var(--vol-thumb);
    margin-left: calc((var(--vol-track) - var(--vol-thumb)) / 2);
    border-radius: 50%;
    /* 白心 + 品牌色描边：与 MiniControls 滑块同一套视觉语言 */
    background: #fff;
    border: #{fluid(2px, 2.5px)} solid var(--brand-secondary);
    box-shadow: 0 0 8px color-mix(in srgb, var(--brand-secondary) 45%, transparent);
    transition: transform 0.14s ease;
  }

  &:hover::-webkit-slider-thumb,
  &:active::-webkit-slider-thumb {
    transform: scale(1.15);
  }
}

.bar-volume-hint {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 10px);
  transform: translateX(-50%);
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: #171717;
  color: #fff;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 1.45;
  white-space: nowrap;
  pointer-events: none;
  z-index: 5;

  &.is-above-panel {
    bottom: calc(100% + 124px);
  }
}

.vol-hint-enter-active,
.vol-hint-leave-active {
  transition:
    opacity 0.15s var(--ease-out),
    transform 0.15s var(--ease-out);
}

.vol-hint-enter-from,
.vol-hint-leave-to {
  opacity: 0;
  transform: translate(-50%, 4px);
}

/* 窄窗口收窄播放条，避免与底部居中 AppDock 重叠 */
@media (max-width: 1120px) {
  .audio-bar {
    width: clamp(256px, 24vw, 288px);
    gap: 6px;
  }
}

/* 呼吸刷新环：单向外扩涟漪（外扩淡出后停顿），只驱动 transform / opacity（合成器线程） */
@keyframes audio-pulse-ring {
  0% {
    opacity: 0;
    transform: scale(1);
  }

  20% {
    opacity: 1;
  }

  50% {
    opacity: 0;
    transform: scale(1.14);
  }

  100% {
    opacity: 0;
    transform: scale(1.14);
  }
}

@media (prefers-reduced-motion: reduce) {
  .bar-vinyl::after {
    animation: none;
  }

  /* 减少动效下停止外扩动画，但保留一圈静态呼吸环，播放状态仍可见 */
  .bar-vinyl.is-playing .vinyl-pulse,
  .audio-orb.is-playing .orb-pulse {
    animation: none;
    opacity: 0.65;
    transform: scale(1.08);
  }
}

/* 面板弹出动画 */
.panel-pop-enter-active,
.panel-pop-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-out);
}

.panel-pop-enter-from,
.panel-pop-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
</style>
