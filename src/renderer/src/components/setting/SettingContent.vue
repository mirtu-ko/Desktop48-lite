<script setup lang="ts">
import type { DanmakuDisplayKey, RoomMessageDisplayKey } from '@common/app-config'
import type { MemberFlag } from '@preload/ipc-contract'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { ChatLineSquare, Hide, MagicStick } from '@element-plus/icons-vue'
import { DANMAKU_DISPLAY_OPTIONS, danmakuDisplay, setDanmakuDisplay } from '@renderer/stores/danmaku-display'
import { messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { ROOM_MESSAGE_DISPLAY_OPTIONS, roomMessageDisplay, setRoomMessageDisplay } from '@renderer/stores/room-message-display'
import Tools from '@renderer/utils/tools'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed } from 'vue'
import SettingRoomAlerts from './SettingRoomAlerts.vue'

/**
 * 内容与可见性组：弹幕显示、房间消息（字号 / 头像框 / 气泡皮肤 / 房间背景）与屏蔽成员名单。
 *
 * 名单是 stores/member-flags 的模块级共享状态（成员页也会改它），
 * 这里只做展示，并给出「清空」「去成员页操作」「解除单个屏蔽」三个出口。
 * 房间消息字号住在 stores/message-font（房间页聊天工具条也改同一个值），
 * 装饰与背景开关住在 stores/room-message-display，主进程广播到各窗口实时生效；这里只接线。
 */
const props = defineProps<{ blockedMembers: MemberFlag[] }>()
const emit = defineEmits<{
  unblock: [userId: number]
  goMembers: []
  clearAll: []
}>()

/** 登录态由设置页挂载时 refreshPocketAuthState 拉好；这里只读，登录/退出即时切换 */
const loggedIn = computed(() => pocketAuthState.value.loggedIn)

/** 清空名单前二次确认 */
async function onClear(): Promise<void> {
  try {
    await ElMessageBox.confirm(`确定清空全部 ${props.blockedMembers.length} 个屏蔽成员？`, '清空屏蔽名单', {
      type: 'warning',
      customClass: 'app-confirm',
      modalClass: 'detail-card-overlay',
      confirmButtonText: '清空',
      cancelButtonText: '取消',
    })
  }
  catch {
    return // 用户取消
  }
  emit('clearAll')
}

/** 单选组的事件是宽联合类型，这里收窄成三个合法取值再落盘，其余值忽略（埋点在 store 里一并做） */
async function onPickMessageFont(value: string | number | boolean | undefined): Promise<void> {
  if (value !== 'compact' && value !== 'normal' && value !== 'large')
    return
  await setMessageFontSize(value)
}

async function onToggleDanmakuDisplay(key: DanmakuDisplayKey, value: string | number | boolean): Promise<void> {
  const ok = await setDanmakuDisplay(key, Boolean(value))
  if (!ok)
    ElMessage.error('保存弹幕显示设置失败，请重试')
}

async function onToggleRoomMessageDisplay(key: RoomMessageDisplayKey, value: string | number | boolean): Promise<void> {
  const ok = await setRoomMessageDisplay(key, Boolean(value))
  if (!ok)
    ElMessage.error('保存房间消息设置失败，请重试')
}
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="content">
    内容与可见性
  </h2>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-lives)' }"
      >
        <el-icon><MagicStick /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          弹幕显示
        </div>
        <div class="row-desc">
          单独控制直播弹幕中的装饰与动效展示，修改后对已打开的播放窗实时生效
        </div>
      </div>
    </div>
    <div class="row-body">
      <div class="danmaku-toggle-grid">
        <div
          v-for="item in DANMAKU_DISPLAY_OPTIONS"
          :key="item.key"
          class="danmaku-toggle-item"
        >
          <div class="danmaku-toggle-item__text">
            <div class="danmaku-toggle-item__label">
              {{ item.label }}
            </div>
            <div class="danmaku-toggle-item__desc">
              {{ item.description }}
            </div>
          </div>
          <el-switch
            :model-value="danmakuDisplay[item.key]"
            :aria-label="`显示${item.label}`"
            @update:model-value="(val: string | number | boolean) => onToggleDanmakuDisplay(item.key, val)"
          />
        </div>
      </div>
    </div>
  </section>
  <section v-if="loggedIn" class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-rooms)' }"
      >
        <el-icon><ChatLineSquare /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          房间消息
        </div>
        <div class="row-desc">
          房间聊天里消息文字、头像框、气泡皮肤与背景的展示设置，修改后实时生效
        </div>
      </div>
    </div>
    <div class="row-body">
      <div class="danmaku-toggle-grid">
        <div class="danmaku-toggle-item">
          <div class="danmaku-toggle-item__text">
            <div class="danmaku-toggle-item__label">
              字号
            </div>
            <div class="danmaku-toggle-item__desc">
              消息文字大小，提供紧凑 / 标准 / 大三档
            </div>
          </div>
          <el-radio-group
            class="room-message-font-radio"
            aria-label="房间消息字号"
            :model-value="messageFontSize"
            @update:model-value="onPickMessageFont"
          >
            <el-radio-button
              v-for="tier in MESSAGE_FONT_TIERS"
              :key="tier.value"
              :value="tier.value"
            >
              {{ tier.label }}
            </el-radio-button>
          </el-radio-group>
        </div>
        <div
          v-for="item in ROOM_MESSAGE_DISPLAY_OPTIONS"
          :key="item.key"
          class="danmaku-toggle-item"
        >
          <div class="danmaku-toggle-item__text">
            <div class="danmaku-toggle-item__label">
              {{ item.label }}
            </div>
            <div class="danmaku-toggle-item__desc">
              {{ item.description }}
            </div>
          </div>
          <el-switch
            :model-value="roomMessageDisplay[item.key]"
            :aria-label="`显示房间消息${item.label}`"
            @update:model-value="(val: string | number | boolean) => onToggleRoomMessageDisplay(item.key, val)"
          />
        </div>
      </div>
    </div>
  </section>
  <SettingRoomAlerts v-if="loggedIn" />
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-members)' }"
      >
        <el-icon><Hide /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          屏蔽成员
        </div>
        <div class="row-desc">
          已屏蔽 {{ blockedMembers.length }} 名成员，其直播、回放与房间消息将不再展示
        </div>
      </div>
      <div class="row-actions">
        <el-button
          type="danger"
          plain
          :disabled="!blockedMembers.length"
          @click="onClear"
        >
          清空
        </el-button>
        <el-button
          type="primary"
          @click="emit('goMembers')"
        >
          屏蔽成员
        </el-button>
      </div>
    </div>
    <div class="row-body">
      <div v-if="blockedMembers.length" class="tag-list">
        <el-tag
          v-for="member in blockedMembers"
          :key="member.userId"
          closable
          :color="Tools.toHex(member.teamColor)"
          :style="{ '--tag-ink': Tools.readableInk(Tools.toHex(member.teamColor)) }"
          @close="emit('unblock', member.userId)"
        >
          {{ member.realName }}
        </el-tag>
      </div>
      <div v-else class="empty-hint">
        尚未屏蔽任何成员，点击「屏蔽成员」前往成员页操作
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.danmaku-toggle-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}

.danmaku-toggle-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--el-fill-color-light) 55%, transparent);
  border: 1px solid color-mix(in srgb, var(--el-border-color-lighter) 80%, transparent);
}

.danmaku-toggle-item__text {
  min-width: 0;
}

.danmaku-toggle-item__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.danmaku-toggle-item__desc {
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--el-text-color-secondary);
}

.room-message-font-radio {
  flex: none;
}

@media (max-width: 640px) {
  .danmaku-toggle-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;

  :deep(.el-tag) {
    color: var(--tag-ink, #fff);
    border-color: color-mix(in srgb, currentColor 22%, transparent);

    .el-tag__close {
      color: currentColor;

      &:hover {
        color: currentColor;
        background: color-mix(in srgb, currentColor 18%, transparent);
      }
    }
  }
}

/* 屏蔽名单空态：样式见全局 .empty-hint */

/* 权利声明：小字号次要色，低调呈现；两类声明做成响应式双栏卡片 */
</style>
