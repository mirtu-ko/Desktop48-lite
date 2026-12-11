<script setup lang="ts">
import { Download } from '@element-plus/icons-vue'
import useTasksStore, { isTaskActive } from '@renderer/stores/tasks'
import { computed } from 'vue'

/** 右下角常驻下载入口：任务中心卡片的唯一入口，角标显示进行中的任务数（含正在启动） */
const emit = defineEmits<{ open: [] }>()

const { downloadTasks, recordTasks } = useTasksStore()

const runningCount = computed(
  () =>
    downloadTasks.value.filter(task => isTaskActive(task.status)).length
    + recordTasks.value.filter(task => isTaskActive(task.status)).length,
)
</script>

<template>
  <button
    type="button"
    class="downloads-entry"
    :class="{ 'is-running': runningCount > 0 }"
    title="任务中心"
    aria-label="任务中心"
    @click="emit('open')"
  >
    <el-icon><Download /></el-icon>
    <span
      v-if="runningCount"
      class="entry-badge"
    >{{ runningCount > 99 ? '99+' : runningCount }}</span>
  </button>
</template>

<style scoped lang="scss">
.downloads-entry {
  position: fixed;
  right: 18px;
  bottom: 24px;
  z-index: 96;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.85);
  border-radius: 50%;
  color: color-mix(in srgb, var(--color-downloads) 72%, #1f1b2e);
  background: rgba(255, 255, 255, 0.88);
  backdrop-filter: blur(14px);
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

  &.is-running {
    border-color: color-mix(in srgb, var(--color-downloads) 40%, transparent);
    background: color-mix(in srgb, var(--color-downloads) 12%, #fff);
    color: var(--color-downloads);
    box-shadow: 0 6px 16px -6px color-mix(in srgb, var(--color-downloads) 50%, transparent);
  }

  &:hover {
    background: linear-gradient(135deg, #34d399, var(--color-downloads));
    border-color: transparent;
    color: #fff;
    box-shadow: 0 6px 18px -6px color-mix(in srgb, var(--color-downloads) 58%, transparent);
    transform: translateY(-2px);
  }

  &:active {
    transform: scale(0.95);
  }
}

/* 运行中任务角标：紧凑等宽数字胶囊 */
.entry-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border: 1.5px solid #fff;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  color: #fff;
  background: var(--color-downloads);
}

@media (prefers-reduced-motion: reduce) {
  .downloads-entry {
    transition: none;
  }
}
</style>
