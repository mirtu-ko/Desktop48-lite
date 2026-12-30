<script setup lang="ts">
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { Close, StarFilled } from '@element-plus/icons-vue'
// 房间精华消息弹层：房间置顶消息的完整列表（msgTime 倒序，父级 use-pocket-rooms 持有数据与翻页）。
// 外壳 / 标题头 / 滚动列 / 关闭钮复用 app.scss 的「详情卡片共用」（单栏列表）；
// 消息条目与图片全屏预览统一由 RoomDialogMessageList 负责，本组件只做外壳与「加载更早」的上抛。
import RoomDialogMessageList from '@renderer/components/rooms/RoomDialogMessageList.vue'
import { computed } from 'vue'

const props = defineProps<{
  modelValue: boolean
  messages: PocketRoomMessageView[]
  loading: boolean
  /** 翻页到底：true 时底部按钮换成「没有更多了」 */
  exhausted: boolean
  /** 房主名，仅用于图片预览/下载埋点 */
  roomName?: string
  /** 房主 userId：串门成员 isMember 也可能为真，只有房主本人显示「房主」标 */
  ownerUserId?: number | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'loadMore': []
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})


</script>

<template>
  <!-- 外壳 / 标题头 / 滚动列复用 app.scss 的「详情卡片共用」，单栏列表 -->
  <el-dialog
    v-model="visible"
    class="detail-card-dialog essence-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
  >
    <div class="detail-card essence-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="detail-pane-title">精华消息</span>
          <span class="detail-pane-sub">{{ messages.length }} 条</span>
          <span class="essence-hint">房间置顶 · 按时间倒序</span>
        </div>

        <div v-if="messages.length" class="essence-list detail-scroll">
          <RoomDialogMessageList
            :messages="messages"
            variant="essence"
            :owner-name="props.roomName ?? ''"
            :owner-user-id="ownerUserId"
          />
        </div>

        <div v-else class="essence-empty">
          <el-icon :size="26">
            <StarFilled />
          </el-icon>
          <p>{{ loading ? '正在加载精华消息…' : '这个房间还没有精华消息' }}</p>
          <p class="essence-empty-hint">
            房主或管理员设为精华的消息会出现在这里
          </p>
        </div>

        <div v-if="messages.length" class="essence-foot">
          <el-button
            v-if="!exhausted"
            size="small"
            :loading="loading"
            @click="emit('loadMore')"
          >
            加载更早的精华
          </el-button>
          <span v-else class="essence-end">没有更多了</span>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="visible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
@use './room-dialog-shared' as shared;

/* 消息列表配方与按日期弹层共用（room-dialog-shared）：本弹层头像 36px、正文字号基准档，
   空态图标走关注金，行距比日期弹层略松 */
@include shared.room-message-list(
  $prefix: essence,
  $avatar-size: 36px,
  $font-size: var(--msg-font),
  $meta-margin: 4px,
  $item-pad: 12px 10px,
  $owner-height: 18px,
  $fallback-font-size: 13px,
  $empty-icon-color: color-mix(in srgb, var(--color-follow) 62%, var(--el-text-color-secondary))
);

/* 列表自持滚动，撑满标题头与底部翻页条之间的空间 */
.essence-list {
  flex: 1;
  padding: 6px 10px 14px;
}

/* 图片可点开全屏预览（PreviewImage 内置 viewer），与消息流一样给 zoom-in 光标 */
.essence-image {
  display: block;
  max-width: min(300px, 100%);
  max-height: 260px;
  margin-top: 8px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}

/* 底部翻页条：固定在栏底，列表再长也不用来回滚到底找按钮 */
.essence-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 10px;
  border-top: 1px solid var(--el-border-color-extra-light);
}
</style>
