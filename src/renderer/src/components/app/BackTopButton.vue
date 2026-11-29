<script setup lang="ts">
import { Top } from '@element-plus/icons-vue'
import { isPageScroller, resolvePageScroller, scrollPageToTop } from '@renderer/utils/page-scroll'
import { useEventListener } from '@vueuse/core'
import { nextTick, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'

/** 滚动超过该距离才显示按钮 */
const SHOW_THRESHOLD = 240
/** 可滚动余量小于该值（内容不足一屏）时不显示 */
const MIN_SCROLLABLE = 40

const route = useRoute()
const visible = ref(false)

/** 根据容器的可滚动性与滚动位置更新按钮显示态 */
function syncVisible(el: HTMLElement) {
  const scrollable = el.scrollHeight - el.clientHeight > MIN_SCROLLABLE
  visible.value = scrollable && el.scrollTop > SHOW_THRESHOLD
}

function syncFromContainer() {
  const el = resolvePageScroller()
  if (el)
    syncVisible(el)
  else visible.value = false
}

/** scroll 事件不冒泡，但捕获阶段监听 document 能收到所有元素滚动；
 * 免去切页后重新定位容器，keep-alive / v-show / Suspense 场景天然兼容 */
function onDocScroll(e: Event) {
  const el = e.target
  if (!(el instanceof HTMLElement) || !isPageScroller(el))
    return
  syncVisible(el)
}

useEventListener(document, 'scroll', onDocScroll, { capture: true })

onMounted(() => nextTick(syncFromContainer))

// 切页时 keep-alive 保留滚动位置但不触发 scroll 事件，等 DOM 重新挂载后重新定位同步
watch(() => route.path, () => nextTick(syncFromContainer))
</script>

<template>
  <Transition name="back-top">
    <button
      v-if="visible"
      type="button"
      title="回到顶部"
      aria-label="回到顶部"
      class="back-top"
      @click="scrollPageToTop"
    >
      <el-icon><Top /></el-icon>
    </button>
  </Transition>
</template>

<style scoped lang="scss">
/* 右下角常驻件自上而下排：回顶在上、下载入口在下（见 DownloadsEntry）。
 * right 与 DownloadsEntry 同为 18px、同宽 38px，垂直对齐 */
.back-top {
  position: fixed;
  right: 18px;
  bottom: 74px;
  z-index: 95;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.85);
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.88);
  backdrop-filter: blur(14px);
  color: var(--brand-ink);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
  transition:
    background 0.18s var(--ease-out),
    border-color 0.18s var(--ease-out),
    color 0.18s var(--ease-out),
    box-shadow 0.18s var(--ease-out),
    transform 0.16s var(--ease-out);

  .el-icon {
    font-size: 16px;
  }

  &:hover {
    background: var(--gradient-brand);
    border-color: transparent;
    color: #fff;
    box-shadow: var(--shadow-glow);
    transform: translateY(-2px);
  }

  &:active {
    transform: scale(0.95);
  }
}

/* 显隐过渡：淡入 + 轻微上浮 */
.back-top-enter-active,
.back-top-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-out);
}

.back-top-enter-from,
.back-top-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
</style>
