<script setup lang="ts">
import type { PocketRoomCopyKey, PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import type { MessageImageMeta } from '@renderer/utils/room-message-layout'
import type { ComponentPublicInstance } from 'vue'
import { messageFontPx } from '@common/app-config'
import { ArrowRight, DocumentCopy, VideoCamera } from '@element-plus/icons-vue'
import RoomShareCard from '@renderer/components/rooms/RoomShareCard.vue'
import RoomVoiceBar from '@renderer/components/rooms/RoomVoiceBar.vue'
import PreviewImage from '@renderer/components/ui/PreviewImage.vue'
import { messageFontSize } from '@renderer/stores/message-font'
import { ensureRoomBubbleSkin, getRoomBubbleSkin } from '@renderer/stores/room-bubble-skins'
import { roomMessageDisplay } from '@renderer/stores/room-message-display'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { isPlaceholderText, liveShareTitle, pocketRoomCopyTargets, webShareTitle } from '@renderer/utils/pocket-room-message'
import { buildRoomBubbleDecorations, buildRoomBubbleSkinStyle } from '@renderer/utils/room-bubble-skin'
import { formatClockTime, formatShortTime } from '@renderer/utils/room-message-layout'
import { sourceUrl } from '@renderer/utils/tools'
import { useResizeObserver } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'

/**
 * 房间消息流的单条气泡行（时间分隔 + 未读分割线 + 头像 / 昵称 / 气泡 / 媒体 / 翻牌 / 直播卡）。
 *
 * 拆成独立组件是为了让 keyed 列表在窗口从头部裁剪 / 上翻 prepend、下标整体平移时，
 * 未变化行的 vnode 能通过 props 浅比较直接跳过（v-memo 的缓存按数组下标存，平移会全部失效，
 * 800 行满窗时每条新消息都会重绘整列表）。因此组件内只做本行的纯展示派生，
 * 所有列表级状态由页面通过 props 传入。
 */
const props = defineProps<{
  message: PocketRoomMessageView
  /** 时间分隔文案；空串 = 不显示 */
  divider: string
  /** 未读分割线文案；空串 = 本行不显示 */
  unreadText: string
  compact: boolean
  /** 页面持有的到达高亮集合（同一响应式 Set 传给每行，行内只订阅自己 id 的 key） */
  arrivingIds: ReadonlySet<string>
  isOwner: boolean
  quoteTone: PocketRoomQuoteTone
  previewList: string[]
  previewIndex: number
  previewMetas: MessageImageMeta[]
  /** 分享卡目标直播是否在播；null = 未知 */
  liveOnAir: boolean | null
  giftFailed: boolean
  /** 未读分割线 DOM 锚点登记（列表级 ref 回调，引用稳定） */
  setAnchor: (el: Element | ComponentPublicInstance | null) => void
}>()

const emit = defineEmits<{
  menu: [event: MouseEvent, message: PocketRoomMessageView]
  copy: [message: PocketRoomMessageView]
  mediaLoad: []
  giftError: [src: string]
  openLive: [message: PocketRoomMessageView]
  openShare: [message: PocketRoomMessageView]
}>()

/** 头像框加载失败后本行隐藏叠层，避免破图；avatarFrame 变化时重置 */
const frameFailed = ref(false)
watch(() => props.message.avatarFrame, () => {
  frameFailed.value = false
})
const avatarFrameUrl = computed(() => {
  if (!roomMessageDisplay.value.roomMessageShowAvatarFrames || frameFailed.value || !props.message.avatarFrame)
    return ''
  return sourceUrl(props.message.avatarFrame)
})

/** 房间气泡皮肤：按消息 bubbleId 懒加载；仅纯文字气泡消费皮肤，回复（引用）/媒体/直播/分享/礼物保持原样式 */
const skinEligible = computed(() => {
  const message = props.message
  return roomMessageDisplay.value.roomMessageShowBubbleSkins
    && !message.imageUrl && !message.audioUrl && !message.videoUrl
    && message.kind !== 'live' && message.kind !== 'share' && message.kind !== 'gift'
    && message.kind !== 'flip' && message.kind !== 'reply'
})
/** 当前房间消息流为全列左对齐单栏布局，统一使用 left 侧皮肤，避免自己发的消息出现尖角朝右与留白反向 */
const SKIN_SIDE = 'left' as const
watch(
  [() => props.message.bubbleId, skinEligible],
  ([bubbleId, eligible]) => {
    if (bubbleId && eligible)
      ensureRoomBubbleSkin(bubbleId)
  },
  { immediate: true },
)
const bubbleSkinStyle = computed<Record<string, string> | undefined>(() => {
  if (!skinEligible.value || !props.message.bubbleId)
    return undefined
  const skin = getRoomBubbleSkin(props.message.bubbleId)
  if (!skin)
    return undefined
  const fontScale = messageFontPx(messageFontSize.value) / messageFontPx('normal')
  return buildRoomBubbleSkinStyle(skin, SKIN_SIDE, { fontScale })
})
const bubbleDecorations = computed(() => {
  if (!bubbleSkinStyle.value || !props.message.bubbleId)
    return []
  return buildRoomBubbleDecorations(getRoomBubbleSkin(props.message.bubbleId), SKIN_SIDE)
})

/** 长文折叠候选阈值：绝大多数短消息不挂 ResizeObserver，避免破坏 content-visibility: auto */
const LONG_TEXT_CHAR_THRESHOLD = 160
const LONG_TEXT_LINE_THRESHOLD = 8

const textEl = ref<HTMLElement | null>(null)
const expanded = ref(false)
const isLongText = ref(false)

const mayOverflow = computed(() => {
  const text = props.message.text
  if (!text)
    return false
  if (text.length >= LONG_TEXT_CHAR_THRESHOLD)
    return true
  let newlines = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && ++newlines >= LONG_TEXT_LINE_THRESHOLD - 1)
      return true
  }
  return false
})

const clamped = computed(() => mayOverflow.value && !expanded.value)
const clampedMasked = computed(() => isLongText.value && !expanded.value)

function measureTextOverflow(): void {
  if (!mayOverflow.value) {
    isLongText.value = false
    return
  }
  const el = textEl.value
  // content-visibility: auto 跳过离屏布局时 clientHeight 为 0，等进入视口后再由 ResizeObserver 复测
  if (!el || el.clientHeight === 0 || expanded.value)
    return
  isLongText.value = el.scrollHeight > el.clientHeight + 1
}

useResizeObserver(
  computed(() => (mayOverflow.value ? textEl.value : null)),
  measureTextOverflow,
)

watch(() => props.message.id, () => {
  expanded.value = false
  isLongText.value = false
})

function toggleExpanded(): void {
  expanded.value = !expanded.value
  void nextTick(() => emit('mediaLoad'))
}

/** 复制项文案：与页面右键菜单同一套 UILabel，组件内只用于 hover 复制按钮提示 */
const COPY_LABELS: Record<PocketRoomCopyKey, string> = {
  text: '复制文字',
  image: '复制图片链接',
  audio: '复制语音链接',
  video: '复制视频链接',
  link: '复制链接',
}

/** 消息时刻（HH:mm:ss）：走原生 Date，无 dayjs 解析开销 */
function messageTime(msgTime: number) {
  return msgTime ? formatClockTime(msgTime) : ''
}

/** 聚合消息左侧 hover 展示的精简时刻（HH:mm） */
function compactTime(msgTime: number) {
  return msgTime ? messageTime(msgTime).slice(0, 5) : ''
}

/** hover 复制按钮的文案；空串 = 这条没有可复制内容，按钮不渲染（如系统通知、投票） */
const copyLabel = computed(() => {
  const first = pocketRoomCopyTargets(props.message)[0]
  return first ? COPY_LABELS[first.key] : ''
})

/** 新消息到达高亮：只让这一行订阅 arrivingIds 里自己的 id，页面无需因高亮集合变化整体重渲染 */
const arriving = computed(() => props.arrivingIds.has(props.message.id))

/**
 * 视频尺寸占位：服务端 bodys 带真实 w/h（实测竖屏 w=1080/h=1920）。横屏沿用 280px 宽上限、按真实比例出高；
 * 竖屏高度封顶 360px（小窗再按视口收缩）、宽度按比例收——两维都显式算出，不赌 aspect-ratio 对 block 尺寸的解析。
 * 无尺寸（视频翻牌等）返回 undefined，回退 .msg-video 默认 16:9 占位。
 */
function videoBoxStyle(message: PocketRoomMessageView) {
  if (!message.videoWidth || !message.videoHeight)
    return undefined
  if (message.videoWidth >= message.videoHeight)
    return { aspectRatio: `${message.videoWidth} / ${message.videoHeight}`, width: 'min(280px, 100%)' }
  const height = 'min(360px, 50vh)'
  return { height, width: `calc(${height} * ${(message.videoWidth / message.videoHeight).toFixed(4)})` }
}

/** 短时刻（MM-DD HH:mm）：直播分享卡的时刻行 */
function shortTime(ts: number | string) {
  return formatShortTime(ts)
}

/**
 * 直播分享卡角标（类型语义对齐 LiveItem）：回放 > 录屏 > 电台 > 直播。
 * 在播与否优先于 liveType：分享消息本身不带可靠回放标记（yaya_msg 同款），
 * 以当前直播列表判定——liveId 不在播即回放；列表未拉到（null）时按 liveType 兜底展示。
 */
const liveBadge = computed(() => {
  const message = props.message
  if (message.liveIsPlayback || props.liveOnAir === false)
    return { text: '回放', type: 'playback' as const }
  if (message.liveType === 1)
    return message.liveMode === 1 ? { text: '录屏', type: 'screen' as const } : { text: '视频', type: 'live' as const }
  if (message.liveType === 2)
    return { text: '电台', type: 'radio' as const }
  return { text: '视频', type: 'live' as const }
})

/** 分享卡 hover：点击打开的是独立播放窗，直播与回放走不同窗口 */
const liveHint = computed(() => {
  const message = props.message
  if (!message.liveId)
    return '这条分享没有可播放的直播或回放'
  const playback = message.liveIsPlayback || props.liveOnAir !== true
  return playback ? '在独立播放窗观看回放' : '在独立播放窗进入直播'
})
</script>

<template>
  <div class="msg-item">
    <!-- 时间分隔：跨天显示日期，同一天内断档超过 5 分钟显示时刻（见 dividerMap） -->
    <div v-if="divider" class="msg-date-pill">
      {{ divider }}
    </div>
    <!-- 未读分割线：水位之后的第一条；日期分隔在前，重合时叠成两层。水位沉出窗口（补页触顶）时钉在窗口顶、文案降级 -->
    <div
      v-if="unreadText"
      :ref="setAnchor"
      class="msg-unread-pill"
    >
      {{ unreadText }}
    </div>
    <div
      class="msg-row"
      :class="[`msg-row--${message.kind}`, { 'is-compact': compact, 'msg-row--member': message.isMember, 'msg-row--member-visitor': message.isMember && !isOwner, 'msg-row--member-reply': message.isMember && message.quote && message.kind !== 'flip', 'is-arriving': arriving }]"
      @contextmenu.prevent="emit('menu', $event, message)"
    >
      <template v-if="message.kind === 'system'">
        <div class="msg-system-pill">
          {{ message.text }}
        </div>
      </template>
      <template v-else>
        <!-- 同人连续消息：隐藏重复头像，左侧占位处 hover 显示精简时刻 -->
        <span v-if="compact" class="msg-avatar-spacer">
          <span class="msg-compact-time" :title="messageTime(message.msgTime)">{{ compactTime(message.msgTime) }}</span>
        </span>
        <div v-else class="msg-avatar-wrap">
          <el-image
            v-if="message.avatar"
            class="msg-avatar"
            :src="pocketAvatarUrl(message.avatar)"
            :alt="message.nick"
            :preview-src-list="[pocketAvatarUrl(message.avatar)]"
            preview-teleported
            hide-on-click-modal
            fit="cover"
            referrerpolicy="no-referrer"
          />
          <span v-else class="msg-avatar msg-avatar--fallback">{{ message.nick.slice(0, 1) }}</span>
          <img
            v-if="avatarFrameUrl"
            class="msg-avatar-frame"
            :src="avatarFrameUrl"
            alt=""
            draggable="false"
            referrerpolicy="no-referrer"
            @error="frameFailed = true"
          >
        </div>
        <div class="msg-main">
          <div v-if="!compact" class="msg-meta">
            <!-- 昵称位于气泡底板之外：不吃皮肤包里的 leftNickNameColor（常见为白色，会与浅色页面背景融在一起），
                 统一走应用语义色（成员/房主身份色、礼物金等），保证对比度 -->
            <span class="msg-nick ellipsis">{{ message.nick || '用户' }}</span>
            <span v-if="message.isMember" class="msg-member-tag">{{ isOwner ? '房主' : '成员' }}</span>
            <!-- 等级徽章：房主标签与等级互斥展示，语义对齐弹幕气泡的 Lv 徽章 -->
            <span v-else-if="message.level > 0" class="msg-level">Lv{{ message.level }}</span>
            <span class="msg-time">{{ messageTime(message.msgTime) }}</span>
            <!-- hover 复制：压在时间戳上（绝对定位不占位），键盘可达；右键菜单是完整入口 -->
            <button
              v-if="copyLabel"
              type="button"
              class="msg-copy"
              :title="copyLabel"
              :aria-label="`${copyLabel}：${message.nick || '用户'}的消息`"
              @click="emit('copy', message)"
            >
              <el-icon :size="12">
                <DocumentCopy />
              </el-icon>
            </button>
          </div>

          <!-- 引用块：被回复消息的摘要（昵称 + 内容），只读展示。
               翻牌不走这里——翻牌不是回复某条消息，而是一张问答卡（见 .msg-flip） -->
          <div
            v-if="message.quote && message.kind !== 'flip'"
            class="msg-quote"
            :class="`msg-quote--${quoteTone}`"
          >
            <span class="msg-quote-nick">{{ message.quote.nick }}</span>
            <span class="msg-quote-text">{{ message.quote.text || '引用了一条消息' }}</span>
          </div>

          <!-- 翻牌卡：上「回答」下「提问」，中间一条分隔线。
               翻牌不引用某条消息，而是成员对粉丝提问的公开回答，所以不复用引用块：
               回答是主内容（文字 / 语音条 / 视频），提问是被翻原文，完整展开不截断 -->
          <div
            v-if="message.kind === 'flip' && message.quote"
            class="msg-flip"
          >
            <div class="msg-flip-answer">
              <RoomVoiceBar v-if="message.audioUrl" :src="message.audioUrl" />
              <video
                v-else-if="message.videoUrl"
                class="msg-video"
                :style="videoBoxStyle(message)"
                :src="message.videoUrl"
                :poster="message.videoPoster || undefined"
                controls
                preload="metadata"
                playsinline
                @loadedmetadata="emit('mediaLoad')"
              />
              <p v-else class="msg-flip-answer-text">
                {{ message.text }}
              </p>
            </div>
            <div class="msg-flip-ask">
              <span class="msg-flip-ask-tag">{{ message.quote.nick }}</span>
              <p class="msg-flip-ask-text">
                {{ message.quote.text }}
              </p>
            </div>
          </div>

          <div
            v-else
            class="msg-bubble"
            :class="{
              'msg-bubble--media': message.imageUrl || message.audioUrl || message.videoUrl,
              'msg-bubble--live': message.kind === 'live',
              'msg-bubble--share': message.kind === 'share',
              'msg-bubble--gift': message.kind === 'gift',
              'msg-bubble--skinned': !!bubbleSkinStyle,
            }"
            :style="bubbleSkinStyle"
          >
            <!-- 气泡皮肤角标 / GIF 四角：绝对定位叠加在底板上，不参与点击与文本流 -->
            <img
              v-for="deco in bubbleDecorations"
              :key="deco.key"
              class="msg-bubble-deco"
              :src="deco.image"
              :style="deco.style"
              alt=""
              aria-hidden="true"
              draggable="false"
            >
            <!-- 图片：PreviewImage（el-image 全屏预览 + 下载工具条，按原始尺寸占位；
                 预览范围 = 当前已加载消息的图片列表，可与相册一样左右切换） -->

            <PreviewImage
              v-if="message.imageUrl"
              class="msg-image"
              :src="message.imageUrl"
              :image-width="message.imageWidth"
              :image-height="message.imageHeight"
              :preview-list="previewList"
              :initial-index="previewIndex"
              :name-metas="previewMetas"
              lazy
              @load="emit('mediaLoad')"
              @error="emit('mediaLoad')"
            />
            <template v-else-if="message.audioUrl">
              <RoomVoiceBar :src="message.audioUrl" />
              <!-- 语音条本身就是内容，类型占位文案不再补一行；回复消息的真实正文（非占位）仍要展示 -->
              <p v-if="!isPlaceholderText(message.text)" class="msg-media-text">
                {{ message.text }}
              </p>
            </template>

            <video
              v-else-if="message.videoUrl"
              class="msg-video"
              :style="videoBoxStyle(message)"
              :src="message.videoUrl"
              :poster="message.videoPoster || undefined"
              controls
              preload="metadata"
              playsinline
              @loadedmetadata="emit('mediaLoad')"
            />

            <!-- 直播/回放分享卡：竖排小卡（与 LiveItem 同构）——16:9 封面 + 类型角标叠封面 +
           标题 + 开播时间与动作提示，可点开独立播放窗（liveId 缺失时只读）。
           回放卡由 liveIsPlayback 区分（角标 + 动作文案），点击走回放播放窗 -->
            <button
              v-else-if="message.kind === 'live'"
              type="button"
              class="msg-live"
              :class="{ 'is-clickable': !!message.liveId }"
              :disabled="!message.liveId"
              :title="liveHint"
              :aria-label="`${liveBadge.text}：${liveShareTitle(message.text) || '快来看看吧'}`"
              @click="emit('openLive', message)"
            >
              <span class="msg-live-cover">
                <el-image
                  v-if="message.liveCover"
                  class="msg-live-cover-img"
                  :src="message.liveCover"
                  fit="cover"
                  lazy
                >
                  <template #error>
                    <span class="msg-live-cover-ph">
                      <el-icon :size="22">
                        <VideoCamera />
                      </el-icon>
                    </span>
                  </template>
                </el-image>
                <span v-else class="msg-live-cover-ph">
                  <el-icon :size="22">
                    <VideoCamera />
                  </el-icon>
                </span>
                <!-- 封面蒙层与播放入口：强化分享卡的视频语义，同时保持角标在最上层 -->
                <span class="msg-live-cover-mask" aria-hidden="true">
                  <span class="msg-live-play">
                    <el-icon :size="24">
                      <VideoCamera />
                    </el-icon>
                  </span>
                </span>
                <span
                  class="msg-live-badge"
                  :class="`msg-live-badge--${liveBadge.type}`"
                >{{ liveBadge.text }}</span>
              </span>
              <span class="msg-live-text">
                <span class="msg-live-title">{{ liveShareTitle(message.text) || '快来看看吧' }}</span>
                <span class="msg-live-meta">
                  <span v-if="message.liveStartTime">{{ shortTime(message.liveStartTime) }}</span>
                  <span v-if="message.liveId" class="msg-live-action">
                    {{ liveBadge.type === 'playback' ? '观看回放' : '进入直播' }}
                    <el-icon :size="12">
                      <ArrowRight />
                    </el-icon>
                  </span>
                </span>
              </span>
            </button>
            <!-- 网页分享卡：标题 + 摘要 + 方形封面，整卡外链；无标题降级只读 -->
            <RoomShareCard
              v-else-if="message.kind === 'share'"
              :cover="message.shareCover"
              :title="webShareTitle(message.text)"
              :desc="message.shareDesc"
              :url="message.shareUrl"
              @open="emit('openShare', message)"
            />
            <template v-else>
              <!-- 礼物图片：协议在 giftInfo.picPath 等字段里，随文案并排展示；取不到图或加载失败只留文案 -->
              <img
                v-if="message.kind === 'gift' && message.giftImage && !giftFailed"
                class="msg-gift-image"
                :src="message.giftImage"
                alt=""
                loading="lazy"
                referrerpolicy="no-referrer"
                @error="emit('giftError', message.giftImage)"
              >
              <!-- 正文：候选长文默认限高 10 行，仅真实溢出时加渐隐遮罩并展示展开按钮 -->
              <div
                ref="textEl"
                class="msg-text"
                :class="{ 'is-clamped': clamped, 'is-clamped-masked': clampedMasked }"
                :data-msg-id="message.id"
              >
                {{ message.text }}
              </div>
              <button
                v-if="isLongText"
                type="button"
                class="msg-text-toggle"
                @click="toggleExpanded"
              >
                {{ expanded ? '收起' : '展开全文' }}
              </button>
            </template>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 与页面共用的两个占位符：scoped 样式不跨组件，按既有约定在组件内就地复制一份 */
%brand-avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 72%, #fff), var(--color-rooms));
}

%mini-pill {
  flex: none;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 600;
}

/* 每条消息自成内容可见性容器，离屏跳过布局与绘制（800 行满窗无需虚拟列表）。
 * content-visibility: auto 会隐式启用 paint containment，
 * 通过 padding-left/margin-left 预留 7px 让 .msg-row.is-arriving::before（left: -7px）留在绘制边界内 */
.msg-item {
  padding-left: 7px;
  margin-left: -7px;
  content-visibility: auto;
  contain-intrinsic-size: auto 76px;
}

/* ===== 聊天气泡卡片 ===== */
.msg-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: fluid(8px, 10px);
  padding: fluid(4px, 5px) 2px;
  border-radius: var(--radius-sm);
}

.msg-avatar-wrap {
  position: relative;
  flex: none;
  width: fluid(30px, 34px);
  height: fluid(30px, 34px);
  margin-top: 2px;
}

.msg-avatar {
  flex: none;
  width: fluid(30px, 34px);
  height: fluid(30px, 34px);
  margin-top: 2px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--el-fill-color-light);
}

.msg-avatar-wrap .msg-avatar {
  width: 100%;
  height: 100%;
  margin-top: 0;
}

.msg-avatar-frame {
  position: absolute;
  inset: -16%;
  width: 132%;
  height: 132%;
  object-fit: contain;
  pointer-events: none;
  user-select: none;
  z-index: 1;
}

.msg-avatar.el-image {
  cursor: zoom-in;
}

.msg-avatar--fallback {
  @extend %brand-avatar;

  font-size: 14px;
}

.msg-main {
  flex: 1;
  min-width: 0;
}

.msg-meta {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-bottom: 3px;
}

.msg-nick {
  flex: none;
  max-width: 50%;
  font-size: var(--msg-font-sm);
  font-weight: 600;
  color: var(--room-nick, var(--brand-primary));
}

/* 作者名色调按消息类型区分（与浮窗气泡层同语义）：礼物 → 金；系统（禁言/关闭通知）→ 弱化 */
.msg-row--gift .msg-nick {
  color: var(--msg-gift-ink);
}

.msg-row--system .msg-nick {
  color: var(--el-text-color-secondary);
  font-weight: 500;
}

/* 房主徽标：实心房间色，与普通用户拉开层级（房间留言的主人就是 xox 本人） */
.msg-member-tag {
  @extend %mini-pill;

  line-height: 15px;
  color: #fff;
  /* 随行取色：房主房间青、串门成员成员蓝（见 .msg-row--member-visitor） */
  background: var(--msg-accent, var(--color-rooms));
}

.msg-time {
  flex: none;
  margin-left: auto;
  font-size: var(--msg-font-2xs);
  font-variant-numeric: tabular-nums;
  color: var(--room-time-ink, var(--el-text-color-placeholder));
}

/* 聚合消息的左侧头像占位：保持气泡左对齐，hover 时淡入精简时刻 */
.msg-avatar-spacer {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: fluid(30px, 34px);
  padding-top: 7px;
}

.msg-compact-time {
  font-size: var(--msg-font-2xs);
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--room-time-ink, var(--el-text-color-placeholder));
  opacity: 0;
  user-select: none;
  transition: opacity 0.14s ease;
}

.msg-row:hover .msg-compact-time,
.msg-row:focus-within .msg-compact-time {
  opacity: 1;
}

/* 同人连续消息：保留呼吸间距，同时比换人时的组间留白更紧凑 */
.msg-row.is-compact {
  padding-top: 4px;
  padding-bottom: 4px;
}

/* hover 复制按钮：绝对定位压在时间戳上，不占位（否则每行的时刻都会向左缩一格）；
 * 自身有底色与描边，盖住时刻仍看得清。默认不可点，避免点到隐形按钮 */
.msg-copy {
  position: absolute;
  top: 50%;
  right: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 18px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-xs);
  color: var(--el-text-color-secondary);
  background: var(--el-bg-color);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-50%);
  transition:
    opacity 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
    border-color: color-mix(in srgb, var(--room-accent-text, var(--brand-primary)) 40%, var(--el-border-color-lighter));
  }
}

.msg-row:hover .msg-copy,
.msg-copy:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

/* 按钮正好铺在时刻那一格上：显示时把时刻让开（保留占位），
 * 否则会从按钮边上露出半截时间戳，看着像渲染坏了 */
.msg-row:hover .msg-time,
.msg-row:focus-within .msg-time {
  visibility: hidden;
}

@media (prefers-reduced-motion: reduce) {
  .msg-copy {
    transition: none;
  }
}

.msg-bubble {
  display: inline-block;
  /* 封顶 760：超宽屏上聊天区能有 1900px，长消息整行横跨整屏无法阅读；
   * 常规窗口下聊天区不足 760，这里不生效 */
  max-width: min(760px, 100%);
  padding: 7px 12px;
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  /* 普通用户正文整梯下移一档，把「正文色」那一格让给成员回复类（见 --msg-reply-ink） */
  color: color-mix(in srgb, var(--el-text-color-regular) 88%, var(--el-text-color-secondary));
  background: var(--el-fill-color-light);
}

.msg-row--gift .msg-bubble {
  color: var(--msg-gift-ink);
  background: color-mix(in srgb, var(--el-color-warning) 16%, var(--el-fill-color-light));
}

/* 气泡皮肤：底板由 border-image 九宫格提供，正文/昵称色取皮肤配置；覆盖成员/回复强化底色 */
.msg-bubble--skinned {
  position: relative;
  overflow: visible;
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
  border-radius: 0;

  > :not(.msg-bubble-deco) {
    position: relative;
    z-index: 1;
  }
}

.msg-bubble-deco {
  position: absolute;
  max-width: none;
  pointer-events: none;
  user-select: none;
  z-index: 0;
}

.msg-row--member .msg-bubble--skinned,
.msg-row--member-reply .msg-bubble--skinned {
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
}

/* 礼物消息：图片与名称/数量并排，图片小图标化，避免撑高气泡。
 * 必须 inline-flex（不是 flex）：flex 是块级容器会把气泡拉成通栏 */
.msg-bubble--gift {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(100%, 420px);
}

.msg-gift-image {
  flex: none;
  width: 40px;
  height: 40px;
  object-fit: contain;
}

/* 成员（xox）消息整卡提亮：房间页的主角是成员发言，与普通用户气泡拉开层级。
 * 规则放在礼物之后——成员发的礼物/翻牌同样按成员卡呈现（不再染金），
 * 系统通知走居中 pill，不经过这套样式 */
.msg-row--member {
  /* 成员身份色：房主走房间青，串门成员在下面覆写为树莓 */
  --msg-accent: var(--color-rooms);

  .msg-nick {
    /* 深色房间背景直接使用白字主色；浅色背景混入 --ink-deep 压深，保证对比度 */
    color: var(--room-member-ink, color-mix(in srgb, var(--msg-accent) 70%, var(--ink-deep)));
  }

  /* 成员（xox）普通文字消息：相比普通用户气泡再微提一层，正文用主色、底色与描边更实。
   * 回复/引用类消息看 .msg-row--member-reply，不套这份强化 */
  .msg-bubble:not(.msg-bubble--media) {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--msg-accent) 16%, var(--el-fill-color-light));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--msg-accent) 42%, transparent);
  }
}

/* 串门成员（roleId>1 但不是本房间房主）：身份色换成树莓，房间青留给房主本人。
 * 树莓与青接近互补，冷暖分层比蓝/青更稳；撞直播玫红是刻意的，亮度对齐房主青
 * （白底 2.54:1，房主 2.49:1），不抢视觉也不比房主更重。
 * 只改取色变量——昵称 / 气泡底色与描边 / 「成员」徽标同步换色 */
.msg-row--member-visitor {
  --msg-accent: var(--color-member-guest);
}

/* 成员回复/引用类消息：顺着别人话题回的次要消息，比成员原创、也比普通用户发言弱一档
 * （中间色 + 更淡底 + 去掉描边）。字色不再用纯次级灰——那档只有约 3:1，读不清 */
.msg-row--member-reply {
  .msg-nick {
    color: var(--room-member-ink, var(--msg-reply-ink));
  }

  .msg-bubble:not(.msg-bubble--media) {
    color: var(--msg-reply-ink);
    background: var(--el-fill-color-lighter);
    box-shadow: none;
  }
}

/* 皮肤正文色必须压过上面成员/成员回复气泡的 `:not(.msg-bubble--media)` 规则
 * （那些规则权重更高且在后面，否则所有带皮肤的消息文本都会变成成员正文深色） */
.msg-row .msg-bubble.msg-bubble--skinned {
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
}

/* ===== 长文折叠：成员小作文超过 10 行先收起来 ===== */
/* 候选长文未展开态先用 max-height 限高（不加渐隐），scrollHeight > clientHeight 时再加渐隐与展开按钮 */
.msg-text.is-clamped {
  max-height: calc(1.6em * 10);
  overflow: hidden;
}

.msg-text.is-clamped-masked {
  /* 末行渐隐，提示下面还有内容 */
  mask-image: linear-gradient(180deg, #000 74%, transparent);
}

.msg-text-toggle {
  display: block;
  padding: 2px 0 0;
  border: none;
  font-family: inherit;
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  /* 房间青在浅底上太浅，压深才够读（与礼物金同一套处理） */
  color: color-mix(in srgb, var(--color-rooms) 60%, #000);
  background: none;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

/* ===== 引用块：被回复消息的摘要（昵称 + 内容），只读展示 =====
   颜色编码「被回复的是谁」：房主青 / 串门成员树莓 / 礼物金 / 粉丝品牌紫。
   竖线与昵称共用一套 accent/ink，延续消息行已有的身份色语义（.msg-row--member 等） */
.msg-quote {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: var(--msg-reply-ink);

  display: flex;
  align-items: baseline;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  margin-bottom: 4px;
  padding: 3px 10px;
  /* 左侧竖线是引用块的视觉锚点（聊天软件通用语），颜色随被回复方身份 */
  border-left: 2px solid color-mix(in srgb, var(--msg-quote-accent) 55%, transparent);
  border-radius: var(--radius-xs) var(--msg-radius-sm) var(--msg-radius-sm) var(--radius-xs);
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  text-align: left;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);

  .msg-quote-nick {
    flex: none;
    max-width: 40%;
    overflow: hidden;
    font-weight: 600;
    color: var(--msg-quote-ink);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .msg-quote-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

/* 引用块按被回复方身份取色：与消息行身份色同源，避免「成员」在不同区域两套颜色。
   ink 混黑保证小字号在浅底上过 AA；粉丝昵称本就是品牌紫，保持原色即可。 */
.msg-quote--host {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: color-mix(in srgb, var(--color-rooms) 55%, #000);
}

.msg-quote--member {
  --msg-quote-accent: var(--color-member-guest);
  --msg-quote-ink: color-mix(in srgb, var(--color-member-guest) 55%, #000);
}

.msg-quote--gift {
  --msg-quote-accent: var(--el-color-warning);
  --msg-quote-ink: var(--msg-gift-ink);
}

.msg-quote--fan {
  --msg-quote-accent: var(--room-accent-text, var(--brand-primary));
  --msg-quote-ink: var(--room-accent-text, var(--brand-primary));
}

/* ===== 翻牌卡：成员回答（上）+ 粉丝提问（下），中间一条分隔线 =====
   翻牌不是回复某条消息，而是成员对粉丝提问的公开回答，所以不复用引用块：
   自带卡片外壳，回答在上（主内容）、被翻提问在下（完整展开）。 */
.msg-flip {
  display: flex;
  flex-direction: column;
  width: fit-content;
  max-width: 100%;
  overflow: hidden;
  /* 收角一侧与头像同向，其余三面取气泡大档——与同层级的消息气泡对齐 */
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  text-align: left;
  background: var(--el-fill-color-lighter);
  /* 描边用 inset 阴影而非 border：配合 overflow 裁圆角不会在四角留缺口 */
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 24%, transparent);
}

/* 上半：成员的回答（文字 / 语音条 / 视频），整宽展示 */
.msg-flip-answer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  padding: 8px 12px;
  color: var(--el-text-color-primary);

  /* 卡片宽度由内容决定（fit-content），媒体块按百分比铺满时不能再向外撑 */
  video {
    max-width: 100%;
    /* 与卡片同心：外角取同心内角，否则画面圆角会贴着卡片圆角"各转各的" */
    border-radius: var(--msg-radius-inner);
  }
}

.msg-flip-answer-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 下半：被翻的粉丝提问。原样完整展示，不截断；底衬压一档读起来是「背景信息」 */
.msg-flip-ask {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 12px;
  /* 分隔线同样走 inset 阴影：border 会在卡片圆角处被裁出缺口。
   * 颜色取「房间色混进主题描边」，和卡片外圈、提问药丸同一套强调色，明暗主题都稳 */
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--color-rooms) 30%, var(--el-border-color-lighter));
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
}

.msg-flip-ask-tag {
  @extend %mini-pill;

  /* 提问可能占多行，标签始终贴在首行 */
  margin-top: 3px;
  line-height: 15px;
  color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
  background: color-mix(in srgb, var(--color-rooms) 16%, var(--el-fill-color-light));
}

.msg-flip-ask-text {
  min-width: 0;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ===== 直播/回放分享卡：竖排小卡（LiveItem 同构）——16:9 封面 + 角标叠封面 + 标题 + 时间/动作 ===== */
/* 卡片自带圆角与内边距，气泡只留 4px 外框；网页分享卡同款外框 */
.msg-bubble--live,
.msg-bubble--share {
  padding: 4px;
  background: var(--el-fill-color-light);
}

.msg-live {
  display: flex;
  flex-direction: column;
  width: 272px;
  min-width: 0;
  padding: 0;
  border: none;
  font: inherit;
  text-align: left;
  color: inherit;
  background: none;
  /* 与气泡内壁同心：外角取同心内角，收角一侧与气泡收角对齐 */
  border-radius: var(--radius-xs) var(--msg-radius-inner) var(--msg-radius-inner) var(--msg-radius-inner);

  &.is-clickable {
    cursor: pointer;

    &:hover {
      .msg-live-cover-img {
        transform: scale(1.04);
      }

      .msg-live-action {
        color: var(--color-lives);
      }

      .msg-live-play {
        transform: translateY(-1px) scale(1.06);
        background: color-mix(in srgb, var(--color-lives) 86%, #000);
        box-shadow: 0 8px 24px color-mix(in srgb, var(--color-lives) 42%, transparent);
      }
    }
  }
}

.msg-live-cover {
  position: relative;
  width: 100%;
  aspect-ratio: 3 / 4;
  overflow: hidden;
  /* 与卡片同角（卡片 padding 为 0，内角不再递减），左上咬合气泡收角 */
  border-radius: var(--radius-xs) var(--msg-radius-inner) var(--msg-radius-inner) var(--msg-radius-inner);
  background: var(--el-fill-color);
}

.msg-live-cover-img {
  display: block;
  width: 100%;
  height: 100%;
  transition: transform 0.3s ease;
}

/* 直播封面蒙层：底部稍深，保证中央播放入口与页面底色之间总有足够对比 */
.msg-live-cover-mask {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  background: linear-gradient(180deg, rgba(0, 0, 0, 18%), rgba(0, 0, 0, 46%));
}

.msg-live-play {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  border: 1px solid rgba(255, 255, 255, 50%);
  border-radius: 50%;
  color: #fff;
  background: rgba(0, 0, 0, 42%);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 28%);
  backdrop-filter: blur(8px);
  transition:
    transform 0.2s ease,
    background-color 0.2s ease,
    box-shadow 0.2s ease;
}

/* 封面兜底：解析不到封面或加载失败时回退类型图标 */
.msg-live-cover-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  color: #fff;
  background: var(--color-lives);
}

/* 类型角标叠封面左上角（与 LiveItem 的 .live-badge 同位置、同规格、同配色），回放中性灰 */
.msg-live-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  line-height: 18px;
  letter-spacing: 1px;
  color: #fff;
  white-space: nowrap;

  &.msg-live-badge--live {
    background: var(--color-lives);
  }

  &.msg-live-badge--radio {
    background: var(--color-downloads);
  }

  &.msg-live-badge--screen {
    /* 与 LiveItem 的录屏徽章同一配方：琥珀压深一档，白字才读得清 */
    background: color-mix(in srgb, var(--color-shows) 82%, #000);
  }

  &.msg-live-badge--playback {
    background: var(--el-color-info);
  }
}

.msg-live-text {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  min-width: 0;
  padding: 10px 6px 5px;
}

.msg-live-title {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  font-size: var(--msg-font);
  line-height: 1.5;
  word-break: break-word;
  color: var(--el-text-color-primary);
}

.msg-live-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--msg-font-xs);
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-placeholder);
}

/* 动作提示：可点时才渲染，文案按回放/直播区分（观看回放 / 进入直播） */
.msg-live-action {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  color: var(--el-text-color-secondary);
  transition: color 0.18s ease;
}

/* 媒体气泡：去掉外层聊天底框，媒体贴边展示（自带圆角/底色） */
.msg-bubble--media {
  padding: 0;
  background: none;
}

.msg-image {
  display: block;
  /* 宽高由组件按原图算定（见 PreviewImage 的 boxStyle）；这两行只兜窄窗与超限 */
  max-width: min(240px, 100%);
  max-height: 280px;
  border-radius: var(--msg-radius);
  /* 加载前/透明图的底色，避免空白一块再突然出图 */
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}

.msg-video {
  display: block;
  /* 默认 16:9 预留兜底；bodys 带真实 w/h 时 videoBoxStyle 覆盖为真实比例
     （竖屏高度封顶）——加载前后高度都不变，滚动不抖动 */
  width: min(280px, 100%);
  aspect-ratio: 16 / 9;
  border-radius: var(--msg-radius);
  background: #000;
}

/* 语音条附带的正文（语音回复的回复语等） */

.msg-media-text {
  margin: 6px 0 0;
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--el-text-color-regular);
}

/* 系统通知（禁言 / 关闭房间聊天）：居中弱化小药丸，不占头像位 */
.msg-row--system {
  justify-content: center;
  padding: 4px 0;
}

.msg-system-pill {
  padding: 3px 10px;
  border-radius: var(--radius-xs);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
  background: var(--el-fill-color-lighter);
}

/* 日期分隔线 */
.msg-date-pill {
  width: fit-content;
  padding: 2px 10px;
  margin: fluid(8px, 10px) auto fluid(3px, 4px);
  border-radius: var(--radius-xs);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
}

/* 未读分割线：两侧细线夹一行品牌色文案（flex 撑满行宽，线自动延伸）。
 * 比日期药丸更强——它回答的是「从哪里开始是新消息」，是进房后第一眼要找的东西 */
.msg-unread-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: fluid(10px, 14px) 0 fluid(5px, 6px);
  font-size: var(--msg-font-xs);
  font-weight: 600;
  line-height: 1;
  color: var(--room-accent-text, var(--brand-primary, var(--el-color-primary)));

  &::before,
  &::after {
    content: '';
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, currentColor 55%, transparent);
  }
}

/* 等级徽章：金色语义对齐弹幕气泡的 Lv；房主标签与等级互斥，不并存 */
.msg-level {
  @extend %mini-pill;

  padding: 0 6px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
  box-shadow: inset 0 0 0 1px var(--el-color-warning-light-5);
}

/* ===== 新消息到达：一次性高亮（只贴底时挂上）=====
 * 底色渐隐 + 左侧细条，一眼看出「刚进来这几条」；上翻浏览时不挂，交给浮标计数。
 * prefers-reduced-motion 下动画关掉、退化为静态细条 —— 不用动效也仍有位置提示 */
.msg-row.is-arriving {
  animation: msg-arrive-flash var(--arrive-flash) ease-out both;
}

.msg-row.is-arriving::before {
  content: '';
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: -7px;
  width: 2px;
  border-radius: var(--radius-pill);
  background: var(--color-rooms);
  animation: msg-arrive-bar var(--arrive-flash) ease-out both;
}

@keyframes msg-arrive-flash {
  from {
    background-color: color-mix(in srgb, var(--color-rooms) 22%, transparent);
  }

  to {
    background-color: transparent;
  }
}

@keyframes msg-arrive-bar {
  0% {
    opacity: 0;
    transform: scaleY(0.4);
  }

  22% {
    opacity: 1;
    transform: none;
  }

  100% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .msg-row.is-arriving,
  .msg-row.is-arriving::before {
    animation: none;
  }
}
</style>
