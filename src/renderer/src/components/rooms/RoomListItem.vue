<script lang="ts">
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'

export interface RoomListEntry extends PocketRoom {
  pinned: boolean
  /** 消息通知提示文案；空串表示未开启通知 */
  alertHint?: string
  /** 未读角标文案；空串表示不展示 */
  unreadText: string
  /** 悬浮说明（进房 / 双击回底 / 右键菜单） */
  hint: string
  /** 房间已关闭 */
  closed: boolean
}
</script>

<script setup lang="ts">
import { BellFilled, Close } from '@element-plus/icons-vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import Tools from '@renderer/utils/tools'

/**
 * 左列条目：房间本体 + 页面已派生好的展示字段。
 *
 * 单独拆组件是为了让 `room.preview` 的读取发生在各自的渲染 effect 里：页面 computed 只把
 * 底层房间对象包成带 getter 的条目对象（不读 preview），新消息改写 preview 时只重渲染该条目。
 */
defineProps<{
  room: RoomListEntry
  active: boolean
  paused: boolean
}>()

const emit = defineEmits<{
  select: []
  dblclick: [event: MouseEvent]
  contextmenu: [event: MouseEvent]
  closeTemp: []
}>()
</script>

<template>
  <div
    class="room-wrap"
    :class="{ 'is-temp': room.temporary, 'is-paused': paused }"
    @dblclick="emit('dblclick', $event)"
    @contextmenu="emit('contextmenu', $event)"
  >
    <button
      type="button"
      class="room-item"
      :class="{ 'is-active': active, 'is-live': !!room.live }"
      :title="room.hint"
      @click="emit('select')"
    >
      <span class="room-avatar">
        <img v-if="room.avatar" :src="room.avatar" :alt="room.nickname" referrerpolicy="no-referrer">
        <span v-else class="room-avatar-fallback">{{ room.nickname.slice(0, 1) }}</span>
        <span v-if="room.live" class="room-live-badge" aria-label="直播中" />
        <span v-if="room.live" class="room-eq" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <!-- 未读数字角标（主进程未读检测 → stores/pocket-unread 镜像）：右上角保持未读红点 -->
        <span
          v-if="room.unreadText"
          class="unread-badge room-unread"
        >{{ room.unreadText }}</span>
      </span>
      <span class="room-meta">
        <span class="room-name-row">
          <span class="room-name ellipsis">{{ room.nickname }}</span>
          <!-- 置顶标记紧跟名字：名字不撑满整行（见 .room-name），标记才贴得住，
               名字起始位置也不因置顶而变 -->
          <el-tooltip
            v-if="room.pinned"
            content="已置顶（右键可取消）"
            placement="top"
          >
            <MediaIcon class="room-pin-ico" name="pushpinFilled" :size="13" />
          </el-tooltip>
          <el-tooltip
            v-if="room.alertHint"
            :content="room.alertHint"
            placement="top"
          >
            <el-icon class="room-alert-ico" :size="13" :aria-label="room.alertHint">
              <BellFilled />
            </el-icon>
          </el-tooltip>
          <!-- 仅靠本机关注留着的房间：账号关注会并进本机名单（both），不会挂这个标记 -->
          <span
            v-if="room.followSource === 'local'"
            class="room-local-tag"
            title="本地关注（仅本机，直播 / 回放优先展示）"
          >本地</span>
          <!-- 临时房间：本次会话临时打开的，不属于关注房间 -->
          <span v-if="room.temporary" class="room-temp-tag">临时</span>
          <span v-if="room.closed" class="room-closed-tag">已关闭</span>
        </span>

        <span v-if="room.preview" class="room-preview ellipsis">{{ room.preview }}</span>
      </span>
      <!-- 右缘：队伍徽标 -->
      <span
        v-if="room.teamName"
        class="room-side-tags"
      >
        <span
          v-if="room.teamName"
          class="room-team"
          :style="Tools.colorVarStyle('--tb-color', room.teamColor)"
        >{{ Tools.shortTeamName(room.teamName) }}</span>
      </span>
    </button>

    <!-- 关闭临时房间（悬浮显示；正看着时常驻，否则鼠标移开就找不到出口） -->
    <button
      v-if="room.temporary"
      type="button"
      class="room-temp-close"
      :aria-label="`关闭「${room.nickname}」的临时房间`"
      title="关闭临时房间"
      @click="emit('closeTemp')"
    >
      <el-icon :size="12">
        <Close />
      </el-icon>
    </button>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 与页面共用的占位符：scoped 样式不跨组件，按既有约定在组件内就地复制一份 */
%brand-avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 72%, #fff), var(--color-rooms));
}

%soft-tag {
  flex: none;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  color: var(--tag-color, var(--el-text-color-secondary));
  background: color-mix(in srgb, var(--tag-color, var(--el-text-color-secondary)) 12%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tag-color, var(--el-text-color-secondary)) 30%, transparent);
}

.room-wrap {
  position: relative;

  /* 临时条目右侧留出关闭钮的位置，昵称与预览不会压到按钮底下 */
  &.is-temp .room-meta {
    padding-right: 18px;
  }
}

/* 关闭临时房间：压在条目右上，悬浮显示、正看着时常驻。
 * 用 visibility 而非只靠 opacity：不可见时同时屏蔽命中，不留点得到的隐形按钮 */
.room-temp-close {
  position: absolute;
  top: 7px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 50%;
  color: var(--el-text-color-secondary);
  background: var(--el-bg-color);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
  opacity: 0;
  visibility: hidden;
  transition:
    opacity 0.18s ease,
    visibility 0s linear 0.18s,
    color 0.15s ease,
    background-color 0.15s ease;

  .room-wrap:hover &,
  .room-wrap:focus-within &,
  .room-item.is-active ~ & {
    opacity: 1;
    visibility: visible;
    transition-delay: 0s;
  }

  &:hover {
    color: #fff;
    background: var(--el-color-danger);
  }
}

.room-item {
  display: flex;
  align-items: center;
  gap: fluid(8px, 10px);
  width: 100%;
  padding: fluid(7px, 9px) 8px;
  border: none;
  border-radius: 12px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 0.18s ease;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-active {
    background: color-mix(in srgb, var(--color-rooms) 14%, transparent);

    .room-name {
      color: var(--color-rooms);
      font-weight: 600;
    }
  }
}

.room-avatar {
  position: relative;
  flex: none;
  width: fluid(36px, 42px);
  height: fluid(36px, 42px);

  img {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    object-fit: cover;
    background: var(--el-fill-color-light);
  }
}

.room-avatar-fallback {
  @extend %brand-avatar;

  width: 100%;
  height: 100%;
  font-size: 16px;
}

/* 开播状态：清晰直播描边环 + 下沿微韵律光柱 */
.room-live-badge {
  position: absolute;
  inset: -3.5px;
  border-radius: 50%;
  border: 2px solid var(--color-lives);
  pointer-events: none;
}

.room-item.is-live .room-avatar::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: linear-gradient(
    to bottom,
    transparent 52%,
    color-mix(in srgb, var(--color-lives) 32%, transparent) 82%,
    color-mix(in srgb, var(--color-lives) 68%, transparent) 100%
  );
  pointer-events: none;
}

.room-eq {
  position: absolute;
  bottom: 3px;
  left: 50%;
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 12px;
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 1;

  i {
    display: block;
    width: 2.5px;
    height: 12px;
    border-radius: 2px;
    background: linear-gradient(to top, rgba(255, 255, 255, 0.96) 0%, rgba(255, 255, 255, 0) 100%);
    transform-origin: bottom;
    animation: room-eq-bounce 1.15s ease-in-out infinite;

    &:nth-child(1) {
      animation-duration: 1.02s;
      animation-delay: -0.14s;
    }

    &:nth-child(2) {
      animation-duration: 1.32s;
      animation-delay: -0.64s;
    }

    &:nth-child(3) {
      animation-duration: 1.16s;
      animation-delay: -0.38s;
    }
  }
}

@keyframes room-eq-bounce {
  0%,
  100% {
    transform: scaleY(0.32);
  }

  50% {
    transform: scaleY(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .room-eq i {
    animation: none;
  }
}

.room-wrap.is-paused {
  .room-eq i {
    animation-play-state: paused;
  }
}

/* 未读数字角标：贴在头像右上角，外观走全局 .unread-badge，这里只给落点与外描边 */
.room-unread {
  position: absolute;
  top: -5px;
  right: -5px;
  box-shadow: 0 0 0 2px var(--el-bg-color);
}

.room-meta {
  flex: 1;
  min-width: 0;
}

.room-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

/* 名字不撑满整行：置顶图钉要贴得住名字，撑满会把标记推到行尾。
 * 过长时照常收缩截断（min-width: 0 + ellipsis），不挤掉右侧标记 */
.room-name {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 13px;
  color: var(--el-text-color-primary);
}

/* 名字行里的状态标签仍靠右：名字不再撑满后，靠 auto 外边距占住这段空隙 */
.room-name-row .room-temp-tag,
.room-name-row .room-closed-tag {
  margin-left: auto;
}

/* 置顶与消息通知标记：紧跟名字，与右栏头部按钮复用同一套图标和房间主题色。
 * 13px 是下限——11px 时针脚缩到不足一个物理像素，糊成小圆点 */
.room-pin-ico,
.room-alert-ico {
  flex: none;
  color: var(--color-rooms);
}

.room-team {
  @extend %soft-tag;

  --tag-color: var(--tb-color, var(--brand-primary));

  /* 队伍色只做淡底不加描边：它是身份标识，不像下面两个是状态提示 */
  box-shadow: none;
}

/* 「本地」关注标记：只在仅本地关注的房间出现，用中性色与「临时 / 已关闭」同规格 */
.room-local-tag {
  @extend %soft-tag;

  --tag-color: var(--el-text-color-secondary);
}

/* 「临时」标记（左列条目与右栏头部共用）：换房间主题青 + 描边，
 * 一眼与「关注房间」区分开——它不会在下次进页面时还在 */
.room-temp-tag {
  @extend %soft-tag;

  --tag-color: var(--color-rooms);
}

/* 「已关闭」标记：与临时标签同规格，用中性色表达不可用，不抢直播 / 未读的强调 */
.room-closed-tag {
  @extend %soft-tag;

  --tag-color: var(--el-text-color-secondary);
}

/* 条目右缘小标签列：队伍徽标。
 * 固定列宽：队伍徽标宽窄不一时仍对齐成列（过长的队名截断省略） */
.room-side-tags {
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  width: 38px;
  margin-left: 6px;
}

.room-side-tags .room-team {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 左列预览：频道最新一条消息（批量接口一次拉全，选中房间轮询到时本地即时补） */
.room-preview {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--el-text-color-placeholder);
}

@media (max-width: 960px) {
  .room-item {
    padding-inline: 6px;
  }
}
</style>
