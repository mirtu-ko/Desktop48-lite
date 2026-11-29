<script setup lang="ts">
// 底部居中 Dock 导航：与页首 FloatingTabBar / FloatingRefreshDock 同构的磨砂胶囊浮岛。
export interface DockItem {
  /** 路由 path（Constants.Menu 值，如 '/lives'），同时作为激活态匹配标识；点击后原样 push */
  index: string
  label: string
  /** Element Plus 图标组件 */
  icon: any
  /** 对应功能主题色 */
  color?: string
  /** 角标数字：>0 时显示，超过 99 显示 99+ */
  badge?: number
}

const props = defineProps<{
  items: DockItem[]
  active: string
}>()

const emit = defineEmits<{ change: [index: string], revisit: [index: string] }>()

/**
 * 双击导航项：只对当前项生效（非当前项的第一次 click 已经导航过去，双击不再额外响应），
 * 语义交给父组件 —— 回顶 / 刷新是页面级动作，Dock 只管报告手势。
 */
function onItemDblClick(item: DockItem) {
  if (item.index === props.active)
    emit('revisit', item.index)
}
</script>

<template>
  <nav
    class="app-dock frosted-surface"
    aria-label="主导航"
  >
    <button
      v-for="item in items"
      :key="item.index"
      type="button"
      class="dock-item"
      :class="{ 'is-active': active === item.index }"
      :style="{ '--item-color': item.color || 'var(--brand-primary)' }"
      :aria-current="active === item.index ? 'page' : undefined"
      @click="emit('change', item.index)"
      @dblclick="onItemDblClick(item)"
    >
      <span class="dock-icon">
        <el-icon><component :is="item.icon" /></el-icon>
      </span>
      <span class="dock-label">{{ item.label }}</span>
      <!-- 角标：锚在条目右上角外缘，无论 1 位数还是 99+ 都不遮挡图标主体 -->
      <span
        v-if="item.badge"
        class="dock-badge"
      >{{ item.badge > 99 ? '99+' : item.badge }}</span>
    </button>
  </nav>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 底部居中 Dock：外廓为胶囊（--radius-pill），与页首左右浮动胶囊成套 */
.app-dock {
  position: fixed;
  left: 50%;
  bottom: fluid(10px, 14px);
  z-index: 100;
  display: flex;
  align-items: center;
  gap: var(--dock-gap);
  padding: 4px fluid(6px, 8px);
  border-radius: var(--radius-pill);
  user-select: none;
  transform: translateX(-50%);
}

.dock-item {
  --item-color: var(--brand-primary);

  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: var(--dock-item-w);
  padding: fluid(4px, 5px) 4px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition:
    background 0.16s var(--ease-out),
    color 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.12s var(--ease-out);

  .dock-icon {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 20px;
    color: color-mix(in srgb, var(--item-color) 58%, var(--el-text-color-secondary));
    transition:
      color 0.16s var(--ease-out),
      transform 0.16s var(--ease-out);

    .el-icon {
      font-size: fluid(16px, 17px);
    }
  }

  .dock-badge {
    position: absolute;
    top: -1px;
    left: calc(50% + 7px);
    z-index: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 14px;
    height: 14px;
    padding: 0 3.5px;
    border: 1.5px solid #fff;
    border-radius: var(--radius-pill);
    font-size: 9px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    color: #fff;
    background: var(--color-lives);
    pointer-events: none;
  }

  .dock-label {
    font-size: 11px;
    font-weight: 500;
    line-height: 1.2;
    color: var(--el-text-color-secondary);
    transition: color 0.16s var(--ease-out);
  }

  &:hover:not(.is-active) {
    background: color-mix(in srgb, var(--item-color) 10%, transparent);

    .dock-icon {
      color: var(--item-color);
      transform: translateY(-1px);
    }

    .dock-label {
      color: color-mix(in srgb, var(--item-color) 78%, var(--el-text-color-primary));
    }
  }

  &:active {
    transform: scale(0.96);
  }

  /* 激活态：与左上 FloatingTabBar 同款的主题色实心微渐变胶囊 */
  &.is-active {
    background: linear-gradient(135deg, color-mix(in srgb, var(--item-color) 76%, #fff), var(--item-color));
    box-shadow: 0 3px 10px -3px color-mix(in srgb, var(--item-color) 52%, transparent);

    .dock-icon {
      color: #fff;
    }

    .dock-label {
      color: #fff;
      font-weight: 600;
    }
  }
}

@media (prefers-reduced-motion: reduce) {
  .dock-item,
  .dock-item .dock-icon,
  .dock-item .dock-label {
    transition: none;
  }
}
</style>
