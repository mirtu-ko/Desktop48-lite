<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 发送：输入条只在「已登录 + 已选房 + 未锁小房间 + 未关房 + chat ready」时挂载；
 *   QChat 进房即自动订阅（与上游一致），输入条占位文案反映连接状态。
 * - 加载 / 错误文案只渲染一处：列表有内容走底部 .main-foot，列表为空走中部空态。
 * - 关注来源变更统一走 applyRoomFollowSource，不要直接改 room.followSource。
 * - 小房间锁定层两种形态：暗号给输入框，赠送 / 贡献门槛只说明（smallGateNotice，门禁由 Rust 定性）。
 */
// 口袋「房间」页：左栏关注成员房间列表，右栏房间消息流（成员在房间频道的留言，非直播间弹幕）。
// 数据与连接编排见 composables/use-pocket-rooms.ts（本页只做展示与交互）。

import type { MessageFontSize } from '@common/app-config'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import type { PocketRoomCopyKey, PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { MessageImageMeta } from '@renderer/utils/room-message-layout'
import type { InputInstance } from 'element-plus'
import type { Component, ComponentPublicInstance } from 'vue'
import { MESSAGE_FONT_TIERS } from '@common/app-config'
import { ArrowRight, Calendar, ChatDotRound, Check, Close, Delete, DocumentCopy, Link, Lock, Microphone, Picture, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import LiveGiftPanel from '@renderer/components/player/LiveGiftPanel.vue'
import RoomAlbum from '@renderer/components/rooms/RoomAlbum.vue'
import RoomDateDialog from '@renderer/components/rooms/RoomDateDialog.vue'
import RoomEssenceDialog from '@renderer/components/rooms/RoomEssenceDialog.vue'
import FanpaiComposer from '@renderer/components/rooms/FanpaiComposer.vue'
import RoomChannelCard from '@renderer/components/rooms/RoomChannelCard.vue'
import RoomMessageMenu from '@renderer/components/rooms/RoomMessageMenu.vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomMessageRow from '@renderer/components/rooms/RoomMessageRow.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'

import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { hasUnreadPocketMessages, refreshUnreadPocketMessages } from '@renderer/composables/use-pocket-messages'
import { usePocketRooms } from '@renderer/composables/use-pocket-rooms'
import { useUnreadSeenGuard } from '@renderer/composables/use-unread-seen'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import MemberDetailCard from '@renderer/components/ui/MemberDetailCard.vue'
import { useMemberDetail } from '@renderer/composables/use-member-detail'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useFollowedMembersStore } from '@renderer/stores/member-flags'
import { ensureMessageFontSize, messageFontSize, setMessageFontSize } from '@renderer/stores/message-font'
import { markAllRoomsRead, markRoomRead, unreadChannelOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { copyText } from '@renderer/utils/clipboard'
import { debugLog } from '@renderer/utils/debug'
import { isDevRoomMessageDumpEnabled } from '@renderer/utils/dev-flags'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { pocketRoomCopyTargets } from '@renderer/utils/pocket-room-message'
import { arrivalIdsAfter } from '@renderer/utils/room-arrivals'
import { resolveDateChannel, resolveRoomArchiveStart } from '@renderer/utils/room-date-jump'
import { shouldTrackRoomEnter } from '@renderer/utils/room-enter-tracker'
import { createRoomMessageDerived, syncRoomMessageDerived } from '@renderer/utils/room-message-derived'
import { EMPTY_IMAGE_LIST_STATE, syncMessageImageList } from '@renderer/utils/room-message-layout'
import { buildVirtualLayout, findRowIndexAtOffset, findVisibleRange, VIRTUAL_OVERSCAN_PX } from '@renderer/utils/virtual-message-list'
import { unreadBadgeLabel, unreadBadgeText as unreadText, unreadShownText } from '@renderer/utils/room-unread'
import { claimVideoSolo, pauseAllVideos, pauseOffscreenVideos, releaseVideoSolo } from '@renderer/utils/video-solo'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { useDebounceFn, useDocumentVisibility, useEventListener, useIntersectionObserver, useResizeObserver } from '@vueuse/core'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, h, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const {
  rooms,
  pageActive,
  loading,
  liveRefreshing,
  loadError,
  pocketFollowError,
  hiddenRoomCount,
  loggedIn,
  selectedRoom,
  selectedUserId,
  messages,
  chatEpoch,
  messageTrimAllowed,
  messageScope,
  scopeReloading,
  viewMode,
  smallChannel,
  roomChannelName,
  smallChannelName,
  roomChannelIcon,
  smallChannelIcon,
  selectedServerMeta,
  channelMetaLoading,
  smallRequiresAnswer,
  smallGateConfirmed,
  smallLocked,
  smallPreviewMode,
  smallQuestion,
  smallQuestionLoading,
  smallGateNotice,
  smallRoomClosed,
  smallRoomPreview,
  chatStatus,
  chatStatusText,
  roomClosed,
  isRoomClosedOf,
  archiveChannelOf,
  historyExhausted,
  loadingMore,
  essenceMessages,
  essenceLoading,
  essenceExhausted,
  loadMoreEssence,
  load,
  selectRoom,
  setViewMode,
  unlockSmall,
  openTemporaryRoom,
  closeTemporaryRoom,
  applyRoomFollowSource,
  notePocketFollow,

  loadMoreHistory,
  openSharedLive,
  isSharedLiveOnAir,

  qchatStatus,
  qchatHint,
  roomSyncPending,
  retryQChatConnection,
  canSpeak,
  canSendGift,
  currentChannelId,
  sendBusy,
  sendCooldownLeft,
  isOfficialAccount,
  replyTarget,
  canReplyMessage,
  canDeleteMessage,
  startReply,
  cancelReply,
  sendMessage,
  deleteOwnMessage,
} = usePocketRooms()

const router = useRouter()
const route = useRoute()

/** 窗口可见性：与 pageActive 合并为 pageVisible */
const docVisibility = useDocumentVisibility()
/** 房间页可见性：合并 KeepAlive 激活态与窗口可见性或未读补标 */
const pageVisible = computed(() => pageActive.value && docVisibility.value === 'visible')

// 房间页性能采样（仅开发模式）：FPS / long task / DOM / heap + 当前消息与房间规模
let roomPerfSampler: ReturnType<typeof startPerfSampler> | null = null
watch(pageVisible, (visible) => {
  if (!visible)
    pauseAllVideos()
  if (visible && !roomPerfSampler) {
    roomPerfSampler = startPerfSampler('room-page', {
      extra: () => ({
        rooms: rooms.value.length,
        messages: messages.value.length,
        selected: selectedUserId.value ?? 0,
        status: chatStatus.value,
        qchat: qchatStatus.value,
        view: viewMode.value,
      }),
    })
  }
  else if (!visible && roomPerfSampler) {
    roomPerfSampler.stop()
    roomPerfSampler = null
  }
}, { immediate: true })
onUnmounted(() => {
  roomPerfSampler?.stop()
  roomPerfSampler = null
})

/**
 * 「消息」红点：切到房间页 / 登录态变化 / 换号时轻量拉一次消息盒子首页。
 * 每次只拉一页 20 条会话，只为判断有没有未读，不加载聊天内容。
 */
watch([pageActive, loggedIn, () => pocketAccountKey(pocketAuthState.value)], ([active, isLoggedIn], [, , prevAccount]) => {
  if (!isLoggedIn) {
    hasUnreadPocketMessages.value = false
    return
  }
  if (prevAccount !== undefined && prevAccount !== pocketAccountKey(pocketAuthState.value))
    hasUnreadPocketMessages.value = false
  if (active)
    void refreshUnreadPocketMessages()
}, { immediate: true })

/** 精华消息弹层是否打开 */
const essenceOpen = ref(false)
/** 按日期查看弹层是否打开 */
const dateOpen = ref(false)

/** 打开按日期查看：入口只有头部一处，埋点放在这里 */
function openDateDialog() {
  dateOpen.value = true
  trackEvent('room:date_open')
}

/** starName 由调用方传：取关会 dropRoom 清空选中项，事后查不到名字 */
function trackRoomFollow(action: 'follow' | 'unfollow', target: 'pocket' | 'local', starName: string) {
  trackEvent('member:follow', { action, from: 'room', target, starName })
}

const { findMemberByUserId } = useMemberDirectoryStore()
/** 成员详情卡：房间页只借它的打开/关闭与关注屏蔽态，数据仍走成员名录 */
const { selectedMember, detailFollowed, detailBlocked, openMemberDetail, closeMemberDetail, toggleFollowMember, toggleBlockMember } = useMemberDetail()
const { followMember, unfollowMember } = useFollowedMembersStore()

/** 置顶名单（本地展示偏好，见 stores/room-pins）：顺序由 composable 的 sortRooms 统一决定，这里只读标记与切换 */
const { isRoomPinned, toggleRoomPin } = useRoomPinsStore()

/** action 取点击前状态，颠倒就读不出来 */
function onToggleRoomPin(userId: number, from: 'menu' | 'header') {
  const action = isRoomPinned(userId) ? 'unpin' : 'pin'
  toggleRoomPin(userId)
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  trackEvent('room:pin', { action, from, starName })
}
const displayRooms = computed(() => rooms.value.map((room) => {
  // preview / previewTime 不能在这里读值：选中房间收到新消息时 mergeMessages 会原地写 preview，
  // 一旦本 computed 读了它们，每来一条消息整列 displayRooms 都会失效、所有左列条目全部重渲染。
  // 留成 getter：RoomListItem 在自己的渲染 effect 里读 room.preview，只更新真正变了的那个条目；
  // 其余字段逐个显式列出（不能 `...room`，展开同样会读一遍 preview）。
  return {
    userId: room.userId,
    nickname: room.nickname,
    avatar: room.avatar,
    teamName: room.teamName,
    teamColor: room.teamColor,
    serverId: room.serverId,
    channelId: room.channelId,
    live: room.live,
    followSource: room.followSource,
    temporary: room.temporary,
    get preview() { return room.preview },
    get previewTime() { return room.previewTime },
    pinned: isRoomPinned(room.userId),
    unreadText: roomUnreadText(room.userId),
    hint: roomItemHint(room),
    closed: isRoomClosedOf(room.userId),
  }
}))
/** 头部置顶按钮的当前态：入口与左列标记共用同一份名单 */
const selectedRoomPinned = computed(() => !!selectedRoom.value && isRoomPinned(selectedRoom.value.userId))

/**
 * 左列头部「全部标为已读」：范围是整个未读镜像（关注成员全集，大 / 小房间一起清）。
 * 文案报「有未读的房间数」而不是条数——角标单频道一页封顶，报总数会失真。
 */
const { unreadRooms } = usePocketUnreadStore()
const unreadRoomCount = computed(() => Object.values(unreadRooms.value).filter(entry => entry.count > 0).length)
const markAllReadHint = computed(() => unreadRoomCount.value > 0
  ? `全部标为已读（${unreadRoomCount.value} 个房间有未读）`
  : '暂无未读')
const markAllReadBusy = ref(false)

async function onMarkAllRoomsRead() {
  if (markAllReadBusy.value || unreadRoomCount.value === 0)
    return
  markAllReadBusy.value = true
  try {
    const result = await markAllRoomsRead()
    if (!result) {
      ElMessage.error('一键已读失败，请稍后重试')
      return
    }
    if (result.rooms > 0)
      ElMessage.success(`已将 ${result.rooms} 个房间标为已读`)
  }
  finally {
    markAllReadBusy.value = false
  }
}

/** 当前房间成员的入团时间；名录未同步或查不到时为空，起点回落到归档日 */
const roomJoinTime = ref('')
let joinLookupSeq = 0
watch(selectedUserId, async (userId) => {
  const seq = ++joinLookupSeq
  roomJoinTime.value = ''
  if (userId === null)
    return
  try {
    const member = await findMemberByUserId(userId)
    if (seq === joinLookupSeq)
      roomJoinTime.value = member?.joinTime || ''
  }
  catch {
    // 名录未同步：保留空值，由起点计算回落
  }
}, { immediate: true })

/** 按日期查看的可查起点：入团日与归档日取较晚者 */
const roomArchiveStart = computed(() => resolveRoomArchiveStart(roomJoinTime.value))

/**
 * 按日期查看的读取频道与不可用原因：关闭态只认历史存档频道，其余按视图取小房间 / 大房间
 * （见 resolveDateChannel）。关闭却没解析到存档频道时按日期无可读内容，弹层据此说明原因。
 */
const dateTarget = computed(() => {
  const closed = roomClosed.value
  // 关闭存档只适用于大房间（旧留言频道）；小房间关闭后没有单独的存档频道
  const archive = viewMode.value === 'small' ? null : archiveChannelOf(selectedUserId.value)
  return {
    channel: resolveDateChannel({
      closed,
      archive,
      viewMode: viewMode.value,
      small: smallChannel.value,
      room: selectedRoom.value,
    }),
    missing: closed && !archive,
  }
})

/** 小房间上锁时收起弹层：门禁未通过不该留着房间历史 */
watch(smallLocked, (locked) => {
  if (locked) {
    dateOpen.value = false
    essenceOpen.value = false
  }
})

/** 顶部精华条展示的那条：最新一条精华（列表已按 msgTime 倒序） */
const newestEssence = computed(() => essenceMessages.value[0] ?? null)

/** 精华条摘要：单行展示，正文优先；图片 / 语音等占位文案由归一化给出 */
const essenceSummary = computed(() => {
  const message = newestEssence.value
  if (!message)
    return ''
  return message.text || '[消息]'
})

/** 精华条悬停提示：列窄时昵称与正文会被收起，全文只能从这里读到 */
const essenceBarTitle = computed(() => {
  const message = newestEssence.value
  if (!message)
    return '查看房间精华消息'
  return `查看精华 · ${message.nick}：${essenceSummary.value}`
})

/** 左列房间未读角标文案：v-if 与插值共用同一出口，计数语义与封顶规则见 utils/room-unread */
function roomUnreadText(userId: number): string {
  return unreadBadgeLabel(unreadCountOf(userId))
}

/** 是否在口袋账号侧有关注（pocket / both 都算；本地独有的不算） */
function isPocketFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'pocket' || source === 'both'
}

/** 是否在本机名单里（local / both 都算） */
function isLocallyFollowed(source: PocketRoom['followSource']): boolean {
  return source === 'local' || source === 'both'
}

const selectedPocketFollowed = computed(() => isPocketFollowed(selectedRoom.value?.followSource))
const selectedLocalFollowed = computed(() => isLocallyFollowed(selectedRoom.value?.followSource))
/** 官方频道：无队伍归属、无翻牌业务（徽标文案与入口都据此分叉） */
const selectedRoomOfficial = computed(() => isOfficialAccount(selectedUserId.value))
/** 发翻牌弹窗开关（入口在资料卡，仅口袋已关注的非官方成员可见） */
const fanpaiOpen = ref(false)
/** 登录引导卡的功能提要（与消息页同一套视觉，图标各自贴合房间） */
const roomGatePoints = [
  { icon: StarFilled, label: '关注同步' },
  { icon: ChatDotRound, label: '房间消息' },
  { icon: VideoCamera, label: '直播回放' },
]


/**
 * 资料卡的两个关注开关：口袋关注写账号并并进本机名单，本地关注只写本机名单。
 * 两个来源都不再关注时房间移出左列，来源变更统一走 composable 的单一入口。
 */
const pocketFollowBusy = ref(false)
const localFollowBusy = ref(false)

async function togglePocketFollow() {
  const room = selectedRoom.value
  if (!room || pocketFollowBusy.value || localFollowBusy.value)
    return
  const willFollow = !selectedPocketFollowed.value
  // 本地状态在 await 前截下：回包期间可能已切房
  const keepLocal = selectedLocalFollowed.value
  if (!willFollow) {
    const ok = await ElMessageBox.confirm(
      `确定在口袋账号取消关注「${room.nickname}」吗？该操作会同步到你的口袋账号。`,
      '取消口袋关注',
      {
        type: 'warning',
        customClass: 'app-confirm',
        modalClass: 'detail-card-overlay',
        confirmButtonText: '取消关注',
        cancelButtonText: '再想想',
      },
    ).then(() => true).catch(() => false)
    if (!ok)
      return
  }
  pocketFollowBusy.value = true
  try {
    if (willFollow) {
      await window.mainAPI.pocketFollowMember(room.userId, pocketAccountKey(pocketAuthState.value))
      // 先更新口袋镜像再写本地：本地 store 的变化会触发来源 watch
      notePocketFollow(room.userId, true)
      const localOk = await followMember({ userId: room.userId, realName: room.nickname, teamColor: room.teamColor })
      applyRoomFollowSource(room.userId, localOk ? 'both' : 'pocket')
      trackRoomFollow('follow', 'pocket', room.nickname)
      ElMessage({
        message: localOk ? '已关注（口袋账号 + 本机）' : '已关注口袋账号，本机记录同步失败',
        type: localOk ? 'success' : 'warning',
      })
      return
    }
    await window.mainAPI.pocketUnfollowMember(room.userId, pocketAccountKey(pocketAuthState.value))
    notePocketFollow(room.userId, false)
    applyRoomFollowSource(room.userId, keepLocal ? 'local' : undefined)
    trackRoomFollow('unfollow', 'pocket', room.nickname)
    ElMessage({
      message: keepLocal ? '已取消口袋关注，本地关注保留' : '已取消关注，房间已移出列表',
      type: 'success',
    })
  }
  catch (error) {
    ElMessage.error(willFollow ? '口袋关注失败，请稍后重试' : '口袋取关失败，请稍后重试')
    debugLog('pocket-rooms', '口袋关注/取关失败', error)
  }
  finally {
    pocketFollowBusy.value = false
  }
}

/** 本地关注只写本机名单；口袋已关注时仍可单独管理本机收藏（来源保持 both / pocket） */
async function toggleLocalFollow() {
  const room = selectedRoom.value
  if (!room || localFollowBusy.value || pocketFollowBusy.value)
    return
  const inPocket = selectedPocketFollowed.value
  const willFollow = !selectedLocalFollowed.value
  localFollowBusy.value = true
  try {
    if (willFollow) {
      const ok = await followMember({ userId: room.userId, realName: room.nickname, teamColor: room.teamColor })
      if (!ok) {
        ElMessage.error('本地关注失败，请稍后重试')
        return
      }
      applyRoomFollowSource(room.userId, inPocket ? 'both' : 'local')
      trackRoomFollow('follow', 'local', room.nickname)
      ElMessage({ message: '已在本机关注该成员', type: 'success' })
      return
    }
    const ok = await unfollowMember(room.userId)
    if (!ok) {
      ElMessage.error('本地取关失败，请稍后重试')
      return
    }
    const starName = room.nickname
    applyRoomFollowSource(room.userId, inPocket ? 'pocket' : undefined)
    trackRoomFollow('unfollow', 'local', starName)
    ElMessage({ message: inPocket ? '已移出本机关注，仍保留口袋关注' : '已移出本机，房间不再显示', type: 'success' })
  }
  finally {
    localFollowBusy.value = false
  }
}

// ===== 未读分割线（进房时的已读水位锚点）=====

/**
 * 本次进房截到的未读起点（清零前的已读水位 + 条数）；null = 不画分割线。
 * userId / target 限定归属：切房或换频道后该锚点不再参与定位。
 */
const unreadAnchor = ref<{
  userId: number
  target: 'room' | 'small'
  /** 水位那条的服务端 id：优先按它定位（同一毫秒多条不致错位） */
  msgIdServer: string
  msgTime: number
  /** 截下时的未读条数（角标口径，含封顶）：底部胶囊文案用 */
  count: number
  /** 补页触顶后水位仍在窗口外：分割线钉窗口顶、文案降级（见 fillUnreadWindow） */
  beyond: boolean
} | null>(null)
/** 未读胶囊是否已让位：跳转过后、或用户自己上翻去找时收起（分割线本身保留） */
const unreadJumped = ref(false)
/**
 * 进房 / 切频道收尾在途数：不清零前贴底监听不抢跑 markRoomRead，否则锚点截不到旧水位。
 * 用计数而非布尔：连点两个房间时两趟收尾重叠，布尔会被先结束的一趟解掉，后一趟的分割线随之丢失。
 */
let entryMarkDepth = 0
function beginEntryMark() {
  entryMarkDepth += 1
}
function endEntryMark() {
  entryMarkDepth = Math.max(0, entryMarkDepth - 1)
}
/** 分割线在 messages 里的下标；-1 = 不画（没有锚点，或列表里没有比水位更新的消息） */
const unreadIndex = computed(() => {
  const anchor = unreadAnchor.value
  if (!anchor || anchor.userId !== selectedUserId.value || anchor.target !== viewMode.value)
    return -1
  const list = messages.value
  // 优先按 id 找到水位那条，分割线落在其后（同一毫秒多条不致错位）；id 不在窗口时退回时刻比较
  if (anchor.msgIdServer) {
    const byId = list.findIndex(message => message.msgIdServer === anchor.msgIdServer)
    if (byId >= 0)
      return byId + 1 < list.length ? byId + 1 : -1
  }
  return list.findIndex(message => message.msgTime > anchor.msgTime)
})
/**
 * 分割线以下的可见条数（「以下是 N 条新消息」）：与分割线位置一致。
 * 不用 anchor.count——那是角标口径（只数房主发言、按一页封顶），与可见条数对不上。
 */
const unreadRegionCount = computed(() =>
  unreadIndex.value >= 0 ? messages.value.length - unreadIndex.value : 0,
)

/** 分割线的 DOM 锚点（v-for 内函数 ref，元素卸载时传 null） */
const unreadAnchorEl = ref<HTMLElement | null>(null)
function setUnreadAnchorEl(el: Element | ComponentPublicInstance | null) {
  unreadAnchorEl.value = el instanceof HTMLElement ? el : null
}

/**
 * 清零目标频道未读并截下分割线锚点：水位由 markRoomRead 原子带回（先截后推），
 * count 由调用方在清零前取得（乐观清零后只剩 0）。回包时已切房 / 换频道则不落锚点。
 */
async function markRoomReadCapturing(userId: number, target: 'room' | 'small', count: number) {
  // 先复核当前仍在目标房间与频道：避免切换加载期间又切走，把没在看的频道未读误清掉
  if (selectedUserId.value !== userId || viewMode.value !== target)
    return false
  unreadJumped.value = false
  const prev = await markRoomRead(userId, target)
  if (selectedUserId.value !== userId || viewMode.value !== target)
    return false
  if (count <= 0 || !prev) {
    unreadAnchor.value = null
    return false
  }
  unreadAnchor.value = {
    userId,
    target,
    msgIdServer: String(prev.msgIdServer ?? ''),
    msgTime: prev.msgTime,
    count,
    beyond: false,
  }
  return true
}

/** 分割线钉在窗口顶且补页触顶：水位仍在更早的未加载区域（上翻补进后恢复精确定位） */
const unreadAnchorBeyond = computed(() =>
  unreadAnchor.value?.beyond === true && unreadIndex.value === 0,
)

/**
 * 分割线与底部胶囊共用的条数文案：两处必须完全一致（非 beyond 报精确条数，beyond 走 50+ 封顶），
 * 避免「分割线 4 条、胶囊 3 条」或补页超 50 条时「分割线 65 条、胶囊 50+ 条」。
 */
const unreadShownLabel = computed(() =>
  unreadShownText({
    region: unreadRegionCount.value,
    snapshot: unreadAnchor.value?.count ?? 0,
    beyond: unreadAnchorBeyond.value,
  }),
)

/** 分割线文案：正常报「以下是 N 条」；水位在未加载区域时降级为提示上翻 */
const unreadDividerText = computed(() => {
  if (!unreadAnchor.value)
    return ''
  return unreadAnchorBeyond.value
    ? `新消息从更早开始（${unreadShownLabel.value} 条），上翻继续查看`
    : `以下是 ${unreadShownLabel.value} 条新消息`
})

/**
 * 换消息范围（只看房主 / 全部消息）等于换了一批消息：进房时截的水位在新列表里通常不存在，
 * 分割线会退回按时刻比较、落在并非真实边界的位置。清掉重算，等下次进房再截。
 */
watch(messageScope, () => {
  cancelSmoothScroll()
  unreadAnchor.value = null
  unreadJumped.value = false
  // 换范围是换一批消息：旧列表的滚动位置/高度不能沿用到新列表，否则切档后
  // 会停在旧 scrollTop 对应的半空位置（甚至把旧偏移当新列表位置）。
  // 与切房同口径：重新钉底、清「N 条新消息」并作废旧滚动基线，新列表回包后由
  // messages 监听滚到底；在途上翻请求的结果也会被 selectRequestId 丢弃。
  atBottom.value = true
  newCount.value = 0
  lastSeenScrollTop = -1
  preservingScroll = false
  void nextTick(() => scrollToBottom())
})

/**
 * 频道切换（页签）：切到哪个频道就清该频道未读。
 * 点已激活的页签直接返回——重进会覆盖原分割线并强制回底打断上翻；
 * 上翻期间攒的未读由「回到底部即补标」清（onListScroll）。
 */
async function onViewModeChange(mode: 'room' | 'small') {
  if (mode === viewMode.value)
    return
  const userId = selectedUserId.value
  if (mode !== 'room') {
    // 小房间未读同样在清零前截（两个频道各有自己的水位与条数）：
    // 1. 已确认门禁（待答暗号 / 明确不可作答门槛）：点过来即清零（避免没有权限的用户永远消不掉角标），
    //    同时保留截下的水位锚点——若用户随后输入暗号解锁，加载完消息仍能画出未读分割线；
    // 2. 已放行：等首屏消息就绪后再标已读并回底（加载失败不清，保留角标待重试）；
    // 3. 查询中 / unknown / 403 尚未确认：不吞未读角标。
    const hadUnread = userId !== null ? unreadChannelOf(userId).small : 0
    unreadAnchor.value = null
    unreadJumped.value = false
    beginEntryMark()
    try {
      await setViewMode(mode)
      if (userId !== null && hadUnread > 0) {
        if (smallGateConfirmed.value) {
          await markRoomReadCapturing(userId, 'small', hadUnread)
        }
        else if (!smallLocked.value && chatStatus.value === 'ready') {
          const hasContent = messages.value.length > 0
          if (hasContent || messageScope.value === 'all') {
            await markRoomReadCapturing(userId, 'small', hasContent ? hadUnread : 0)
            if (hasContent && selectedUserId.value === userId && viewMode.value === 'small') {
              await nextTick()
              scrollToBottom()
            }
          }
        }
      }
    }
    finally {
      endEntryMark()
    }
    return
  }
  const hadUnread = userId !== null ? unreadChannelOf(userId).big : 0
  unreadAnchor.value = null
  unreadJumped.value = false
  beginEntryMark()
  try {
    await setViewMode(mode)
    if (userId !== null)
      await settleBigRoomEnter(userId, hadUnread)
  }
  finally {
    endEntryMark()
  }
}

/**
 * 频道页签（大房间 + 已发现的小房间）：名称取服务端频道名（见 use-pocket-rooms 的
 * ensureChannelNames），未取到退回通用名；未读按频道分计，落在各自页签上。
 * 小房间未发现时也渲染整条页签栏（只剩大房间一个页签），保持头部结构稳定。
 */
const roomTabs = computed<Array<{ mode: 'room' | 'small', name: string, icon: string, unread: number, locked: boolean, closed: boolean }>>(() => {
  const userId = selectedRoom.value?.userId
  if (userId === undefined)
    return []
  const unread = unreadChannelOf(userId)
  const tabs: Array<{ mode: 'room' | 'small', name: string, icon: string, unread: number, locked: boolean, closed: boolean }> = [
    { mode: 'room', name: roomChannelName.value || '房间', icon: roomChannelIcon.value, unread: unread.big, locked: false, closed: isRoomClosedOf(userId) },
  ]
  if (smallChannel.value) {
    tabs.push({
      mode: 'small',
      name: smallChannelName.value || '小房间',
      icon: smallChannelIcon.value,
      unread: unread.small,
      // 暗号或鸡腿 / 贡献等不可作答门禁都挂锁：与当前视图无关，页签上始终提示
      locked: smallGateConfirmed.value,
      closed: smallRoomClosed.value,
    })
  }
  return tabs
})

function roomTabTitle(tab: { mode: 'room' | 'small', name: string, locked: boolean, closed: boolean }): string {
  const lockHint = tab.mode === 'small' && smallRequiresAnswer.value
    ? '需要暗号，点击后输入'
    : '需要满足成员设置的访问条件，点击查看'
  if (tab.locked && tab.closed)
    return `「${tab.name}」已关闭（${lockHint}）`
  if (tab.locked)
    return `「${tab.name}」${lockHint}`
  if (tab.closed)
    return `「${tab.name}」已关闭`
  return `切换到「${tab.name}」`
}

/** 记录加载失败的页签图标 URL；图标换了地址会自动重试 */
const failedTabIcons = ref<Set<string>>(new Set())
function tabIconUrl(tab: { icon: string }): string {
  if (!tab.icon || failedTabIcons.value.has(tab.icon))
    return ''
  return pocketAvatarUrl(tab.icon)
}
function markTabIconFailed(tab: { icon: string }): void {
  if (!tab.icon)
    return
  const next = new Set(failedTabIcons.value)
  next.add(tab.icon)
  failedTabIcons.value = next
}

/** 头部副标题：直播中优先显示直播标题，否则显示 server · 当前频道，信息未到时退回通用文案 */
const roomHeadSubtitle = computed(() => {
  if (selectedRoom.value?.live?.title)
    return selectedRoom.value.live.title
  const serverName = selectedServerMeta.value?.serverName || ''
  const channelName = viewMode.value === 'small' ? smallChannelName.value : roomChannelName.value
  if (serverName && channelName)
    return `${serverName} · ${channelName}`
  return serverName || channelName || '房间留言'
})

/** 不可作答门禁的说明：原文已转述，这里只说「本地无从解锁、条件满足后自动放行」 */
const smallGateHint = computed(() => {
  const kind = smallGateNotice.value?.kind
  if (kind === 'chicken-leg')
    return '这是成员给小房间设的赠送门槛，本应用无法代为解锁；条件满足后重新进入即可查看'
  if (kind === 'contribution')
    return '这是成员给小房间设的贡献 / 守护门槛（服务端只用同一个业务码回，分不出是哪一种），本应用无法代为解锁；条件满足后重新进入即可查看'
  return '当前账号未通过该小房间的准入条件，本应用无法代为解锁'
})

/** 小房间暗号输入层（锁定态展示） */
const smallAnswer = ref('')
const smallSubmitting = ref(false)
const smallAnswerError = ref('')
/** 只读预览开启且门禁未通过时，消息区仍展示历史，但工具行仅展示范围页签 */
const showRoomMessages = computed(() => !smallLocked.value || smallPreviewMode.value)
/** 小房间加载/提交期间禁切消息范围：避免与门禁/预览初始化竞态 */
const scopeSwitchDisabled = computed(() =>
  viewMode.value === 'small' && (smallSubmitting.value || chatStatus.value === 'loading'),
)

/** 输入即清错误：改一个字的成本应当低于重读一次报错 */
function onSmallAnswerInput() {
  smallAnswerError.value = ''
}

/**
 * 提交暗号。只有服务端校验通过才解锁并加载小房间消息；
 * 未通过一律停留在锁定层，如实展示失败原因。
 */
async function submitSmallAnswer() {
  const answer = smallAnswer.value.trim()
  if (smallSubmitting.value || !answer)
    return
  smallSubmitting.value = true
  smallAnswerError.value = ''
  const result = await unlockSmall(answer)
  smallSubmitting.value = false
  // 门禁通过率是这块功能唯一有效的指标，不记录暗号本身
  trackEvent('room:unlock_small', { result: result.ok ? 'ok' : 'fail' })
  if (!result.ok) {
    smallAnswerError.value = result.message || '暗号不正确'
    return
  }
  smallAnswer.value = ''
}

// 换成员 / 换视图 / 换小房间频道或题面 / 换账号即复位输入层，避免旧报错留到下一位身上
watch(
  [selectedUserId, viewMode, () => smallChannel.value?.channelId, () => smallQuestion.value?.questionId, () => pocketAccountKey(pocketAuthState.value)],
  () => {
    pauseAllVideos()
    smallAnswer.value = ''
    smallAnswerError.value = ''
    smallSubmitting.value = false
  },
  { flush: 'sync' },
)

/** 在直播的房间数：列表头部一句话说明 */
const liveCount = ref(0)
/** 置顶房间数：数列表现成的 pinned 标记（与房间条目同源，不重读置顶名单） */
const pinnedRoomCount = computed(() => displayRooms.value.filter(room => room.pinned).length)

/** 左栏副标题悬浮提示：展示完整统计明细，头部本身保持单行精简 */
const sideSummaryTooltip = computed(() => {
  const parts = [`${rooms.value.length} 个房间`]
  if (liveCount.value)
    parts.push(`${liveCount.value} 个正在直播`)
  if (pinnedRoomCount.value)
    parts.push(`${pinnedRoomCount.value} 个置顶`)
  if (hiddenRoomCount.value)
    parts.push(`已隐藏 ${hiddenRoomCount.value} 个未开通 / 已关闭房间`)
  return parts.join(' · ')
})

watch(rooms, (list) => {
  liveCount.value = list.filter(room => room.live).length
  // 参数会在调用前求值，生产环境的 debugLog 是 no-op —— 用 dev 门控把整段构造成本挡掉
  if (import.meta.env.DEV) {
    debugLog('rooms-page', '获取频道列表完成', {
      count: list.length,
      liveCount: liveCount.value,
      hiddenRoomCount: hiddenRoomCount.value,
      rooms: list.map(room => ({
        userId: room.userId,
        nickname: room.nickname,
        serverId: room.serverId,
        channelId: room.channelId,
        liveId: room.live?.liveId ?? '',
        previewTime: room.previewTime,
      })),
    })
  }
}, { immediate: true })

watch([selectedUserId, chatStatus], ([userId, status]) => {
  if (!import.meta.env.DEV)
    return
  const room = rooms.value.find(item => item.userId === userId) ?? null
  debugLog('rooms-page', '频道详情状态更新', {
    userId,
    status,
    statusText: chatStatusText.value,
    messageCount: messages.value.length,
    room: room
      ? {
          userId: room.userId,
          nickname: room.nickname,
          serverId: room.serverId,
          channelId: room.channelId,
          liveId: room.live?.liveId ?? '',
          previewTime: room.previewTime,
        }
      : null,
  })
}, { immediate: true })

/** dev 调试：进入房间后看消息规模；完整消息体由设置 → 开发 → 输出完整房间消息控制（兼容 VITE_ROOM_MESSAGE_DUMP=1） */
watch(chatStatus, (status) => {
  if (status !== 'ready' || !import.meta.env.DEV)
    return
  if (isDevRoomMessageDumpEnabled())
    debugLog('rooms-page', '进入房间获取的消息列表', JSON.parse(JSON.stringify(messages.value)))
  else
    debugLog('rooms-page', `进入房间消息列表就绪：${messages.value.length} 条`)
})
// ===== 消息流自动滚底 =====
// 切房强制回底（新房子的滚动位置没有意义）；同房新消息且本就贴在底部时才拽回，
// 上翻看历史不强行打断；翻更早历史时保持视口（新消息插在头部，贴回去等于白翻）
//
// atBottom 是「钉底」开关而非纯几何判断：内容增长（懒加载图片/视频撑高）只改
// scrollHeight 不改 scrollTop，不能据此判定用户上滚 —— 否则贴底后异步派发的
// scroll 事件会拿「已长高」的 scrollHeight 把钉底误判成离开底部，媒体补贴底
// 全被拦住，进房就停在了半空。onListScroll 只在 scrollTop 相对上次变小时退钉。
const listRef = ref<HTMLElement | null>(null)
const atBottom = ref(true)
/** 消息窗口裁剪跟贴底状态联动：上翻浏览历史时裁掉头部会把视口拽跳，回底后下次追加再裁 */
watch(atBottom, (value) => {
  messageTrimAllowed.value = value
}, { immediate: true })
/** 上次滚动位置：-1 = 尚未建立基线（切房重置），用于识别用户上滚 */
let lastSeenScrollTop = -1
/** 翻历史中：抑制 length 监听的回底，改由 onLoadMore 显式保持视口 */
let preservingScroll = false
/**
 * keep-alive 停用会把消息子树搬进离线容器：元素一脱离文档，浏览器就丢弃布局、把 scrollTop 归零
 * （实测不派发 scroll 事件），切回来时视口停在最上面，而 atBottom / lastSeenScrollTop 还是切走前的值。
 * 停用前记下位置与贴底状态，激活后还原；还原期间压住可能派发的假滚动（见 evaluateListScroll）。
 */
let savedScrollTop = 0
let savedAtBottom = true
let restoringScroll = false
/** 在途的平滑回底：帧回调句柄 + 令牌（取消靠令牌，避免旧帧回调写回 scrollTop） */
let smoothRaf = 0
let smoothToken = 0
/** 平滑回底进行中：虚拟列表的行高补偿 / 滚动事件判定在此期间让位，避免打断动画或把程序化滚动当用户上滚 */
let smoothActive = false

/** 上翻历史时收到的新消息数：浮标提示用，回底 / 切房清零 */
const newCount = ref(0)

// ===== 消息列表虚拟滚动 =====
// 只真实挂载视口上下 OVERSCAN 像素内的行，其余高度交给上下占位撑起滚动条。
// 行高不等（文字 / 图片 / 卡片），渲染后由 ResizeObserver 实测写回；未测过的行用估计高度，
// 贴底时高度变化继续由 scrollToBottom 钉底，上翻时只补偿「视口上方行」的高度差以保持阅读位置。
const rowsRef = ref<HTMLElement | null>(null)
const rowHeights = new Map<string, number>()
const heightVersion = ref(0)
const virtualLayout = computed(() => {
  heightVersion.value
  return buildVirtualLayout(messages.value, rowHeights)
})
const messageIndexById = computed(() => {
  const map = new Map<string, number>()
  const list = messages.value
  for (let index = 0; index < list.length; index += 1)
    map.set(list[index].id, index)
  return map
})
/** 可视窗口状态（非响应式）：滚动时只刷新这个对象 + 范围跨越行边界时才触发重渲染 */
const scrollViewport = { scrollTop: 0, height: 0 }
const windowRange = shallowRef({ start: 0, end: 0, top: 0, bottom: 0 })
/** 实际挂载的消息行（下标由 windowRange 给出，模板只遍历这些行） */
const visibleRows = computed(() => {
  const range = windowRange.value
  const list = messages.value
  const end = Math.min(range.end, list.length)
  const start = Math.min(range.start, end)
  const rows: Array<{ index: number, message: PocketRoomMessageView }> = []
  for (let index = start; index < end; index += 1) {
    const message = list[index]
    if (message)
      rows.push({ index, message })
  }
  return rows
})

function refreshWindowRange() {
  const layout = virtualLayout.value
  const count = messages.value.length
  const next = count
    ? findVisibleRange(
        layout.offsets,
        layout.total,
        scrollViewport.scrollTop,
        scrollViewport.height || 640,
        VIRTUAL_OVERSCAN_PX,
      )
    : { start: 0, end: 0, top: 0, bottom: 0 }
  const current = windowRange.value
  if (current.start === next.start && current.end === next.end
    && current.top === next.top && current.bottom === next.bottom) {
    return
  }
  windowRange.value = next
}

function updateVirtualViewport() {
  const el = listRef.value
  const rows = rowsRef.value
  if (!el || !el.isConnected || !rows) {
    scrollViewport.scrollTop = 0
    scrollViewport.height = 0
    refreshWindowRange()
    return
  }
  // 行容器顶边相对滚动视口的位置：向上滚动时 rows 顶边可能还在视口下方（负值），按 0 夹住
  scrollViewport.scrollTop = el.getBoundingClientRect().top - rows.getBoundingClientRect().top
  scrollViewport.height = el.clientHeight
  refreshWindowRange()
}

function afterRowsRendered() {
  void nextTick(() => {
    updateVirtualViewport()
    syncRowObserver()
    measureLongText(false)
  })
}

let rowResizeObserver: ResizeObserver | null = null
const observedRowElements = new Set<Element>()
const pendingRowMeasurements = new Map<string, number>()
let rowMeasureRaf = 0
let pendingAboveDelta = 0
let heightAdjustQueued = false

function cancelRowMeasureFlush() {
  if (!rowMeasureRaf)
    return
  cancelAnimationFrame(rowMeasureRaf)
  rowMeasureRaf = 0
}
function resetRowObserver() {
  rowResizeObserver?.disconnect()
  rowResizeObserver = null
  observedRowElements.clear()
  pendingRowMeasurements.clear()
  cancelRowMeasureFlush()
}

/**
 * ResizeObserver 回调里只收数据、不改响应式状态 / 布局：
 * 回调内同步触发 Vue 重渲染会让同一帧里已观察节点再次改尺寸，浏览器会报
 * `ResizeObserver loop completed with undelivered notifications`。
 * 真正写回行高、调整占位与滚动统一推迟到下一帧。
 */
function scheduleRowMeasureFlush() {
  if (!pendingRowMeasurements.size || rowMeasureRaf || smoothActive)
    return
  rowMeasureRaf = requestAnimationFrame(() => {
    rowMeasureRaf = 0
    // 平滑回底期间暂缓应用实测行高：累计的高度修正会把 virtualLayout.total 持续收缩，
    // 滚动目标（底边）因此追着当前位置跑，浏览器钳制 scrollTop 后就会表现为「瞬间到底」。
    if (smoothActive || !pendingRowMeasurements.size)
      return
    const measurements = new Map(pendingRowMeasurements)
    pendingRowMeasurements.clear()
    applyRowHeights(measurements)
  })
}

function onRowResize(entries: ResizeObserverEntry[]) {
  for (const entry of entries) {
    const el = entry.target as HTMLElement
    const id = el.dataset.msgId
    if (!id)
      continue
    const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
    if (Number.isFinite(height) && height > 0)
      pendingRowMeasurements.set(id, height)
  }
  scheduleRowMeasureFlush()
}

function syncRowObserver() {
  const rows = rowsRef.value
  if (!rows) {
    resetRowObserver()
    return
  }
  if (!rowResizeObserver) {
    if (typeof ResizeObserver === 'undefined')
      return
    rowResizeObserver = new ResizeObserver(onRowResize)
  }
  const observer = rowResizeObserver
  const current = new Set<Element>()
  rows.querySelectorAll<HTMLElement>('.msg-item[data-msg-id]').forEach((el) => {
    if (!el.dataset.msgId)
      return
    current.add(el)
    if (!observedRowElements.has(el)) {
      observedRowElements.add(el)
      observer.observe(el)
    }
  })
  for (const el of observedRowElements) {
    if (current.has(el))
      continue
    observer.unobserve(el)
    observedRowElements.delete(el)
  }
}

function scheduleHeightAdjust() {
  // 平滑回底在途时滚动位置由动画驱动：行高补偿如果改 scrollTop，会在下一帧被动画当成「用户上滚」而中止
  if (smoothActive) {
    pendingAboveDelta = 0
    return
  }
  if (heightAdjustQueued)
    return
  heightAdjustQueued = true
  void nextTick(() => {
    heightAdjustQueued = false
    if (smoothActive) {
      pendingAboveDelta = 0
      return
    }
    const el = listRef.value
    if (!el || !el.isConnected) {
      pendingAboveDelta = 0
      return
    }
    if (atBottom.value) {
      pendingAboveDelta = 0
      scrollToBottom()
      return
    }
    const adjust = pendingAboveDelta
    pendingAboveDelta = 0
    if (adjust !== 0) {
      el.scrollTop = Math.max(0, el.scrollTop + adjust)
      lastSeenScrollTop = el.scrollTop
    }
    updateVirtualViewport()
  })
}

function applyRowHeights(measurements: Map<string, number>) {
  const layout = virtualLayout.value
  const indexById = messageIndexById.value
  const anchorIndex = findRowIndexAtOffset(layout.offsets, Math.max(0, scrollViewport.scrollTop))
  let changed = false
  let aboveDelta = 0
  for (const [id, height] of measurements) {
    const index = indexById.get(id)
    if (index === undefined)
      continue
    const prev = rowHeights.get(id)
    const oldHeight = prev ?? (layout.offsets[index + 1] - layout.offsets[index])
    if (prev !== undefined && Math.abs(prev - height) < 0.5)
      continue
    rowHeights.set(id, height)
    if (Math.abs(oldHeight - height) < 0.5)
      continue
    changed = true
    if (index < anchorIndex)
      aboveDelta += height - oldHeight
  }
  if (!changed)
    return
  if (!atBottom.value && !smoothActive && aboveDelta !== 0)
    pendingAboveDelta += aboveDelta
  heightVersion.value += 1
  refreshWindowRange()
  if (!smoothActive)
    scheduleHeightAdjust()
}

let viewportUpdateRaf = 0
function scheduleViewportUpdate() {
  if (viewportUpdateRaf)
    return
  viewportUpdateRaf = requestAnimationFrame(() => {
    viewportUpdateRaf = 0
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    // 只在可视区高度变化时重算窗口；滚动条出现导致宽度变化交给行高测量去收敛
    if (el.clientHeight === scrollViewport.height)
      return
    updateVirtualViewport()
  })
}

useResizeObserver(listRef, scheduleViewportUpdate)

watch(rowsRef, (el) => {
  if (!el) {
    resetRowObserver()
    return
  }
  void nextTick(() => {
    syncRowObserver()
    updateVirtualViewport()
  })
})

watch(() => [windowRange.value.start, windowRange.value.end] as const, () => {
  void nextTick(() => {
    syncRowObserver()
    measureLongText(false)
  })
})

onUnmounted(() => {
  resetRowObserver()
  if (viewportUpdateRaf) {
    cancelAnimationFrame(viewportUpdateRaf)
    viewportUpdateRaf = 0
  }
})

/** 当前房间、当前频道的角标未读：贴底自愈的触发源（贴底时它应为 0） */
const activeUnreadCount = computed(() => {
  const userId = selectedUserId.value
  if (userId === null)
    return 0
  const unread = unreadChannelOf(userId)
  return viewMode.value === 'small' ? unread.small : unread.big
})

/**
 * 贴底自愈（见 composables/use-unread-seen）：检测轮把已经看过的消息又数成未读时补标一次。
 * 收尾在途不补——分割线还要截旧水位（entryMarkDepth）。
 */
useUnreadSeenGuard({
  unread: activeUnreadCount,
  selectedUserId,
  viewMode,
  atBottom,
  pageVisible,
  hasMessages: computed(() => messages.value.length > 0),
  entryBusy: () => entryMarkDepth > 0,
  markRead: (userId, target) => void markRoomRead(userId, target),
})

/** 待处理的滚动回调：一帧只算一次（滚动事件在触控板/滚轮下可达 100+ Hz） */
let scrollRaf = 0

/**
 * 滚动入口：按帧合并。判定逻辑每次都要读 scrollTop / scrollHeight / clientHeight 三个布局属性，
 * 逐个事件同步读等于每帧多次强制 reflow；合并后取到的仍是本帧最后的滚动位置，判定口径不变。
 */
function onListScroll() {
  if (scrollRaf !== 0)
    return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    updateVirtualViewport()
    evaluateListScroll()
  })
}

/**
 * 丢掉未处理的滚动回调。keep-alive 切走时 Vue 先把子树搬进离线容器再跑 onDeactivated，
 * 此时 listRef 已脱离文档，scrollHeight / clientHeight / scrollTop 全是 0——
 * 补算会把 atBottom 强置为 true 并误触发 onLoadMore，所以这里只取消、不补算。
 */
function onListVideoPlay(event: Event) {
  if (event.target instanceof HTMLVideoElement)
    claimVideoSolo(event.target)
}

function onListVideoPause(event: Event) {
  if (event.target instanceof HTMLVideoElement)
    releaseVideoSolo(event.target)
}

function flushPendingScroll() {
  if (scrollRaf === 0)
    return
  cancelAnimationFrame(scrollRaf)
  scrollRaf = 0
}

/** 贴底后的状态收尾：置 atBottom、清「N 条新消息」计数、刚回底这一刻补标已读 */
function markBottomReached() {
  const wasAtBottom = atBottom.value
  atBottom.value = true
  newCount.value = 0
  // 上翻后回到底部即补标（贴底即已读，与 length 监听同口径）；只在刚回底这一刻标，
  // 停在底部时新消息由 length 监听管
  if (!wasAtBottom && pageVisible.value && entryMarkDepth === 0
    && selectedUserId.value !== null && messages.value.length) {
    void markRoomRead(selectedUserId.value, viewMode.value)
  }
}

function evaluateListScroll() {
  const el = listRef.value
  // 离线 DOM（keep-alive 停用中）的布局属性全是 0，按它判定必然出错，直接跳过
  if (!el || !el.isConnected)
    return
  pauseOffscreenVideos(el)
  // 还原在途：重新插回文档若补派「scrollTop 归零」的滚动事件，不能拿它退钉底、也不能触顶翻历史
  if (restoringScroll) {
    lastSeenScrollTop = el.scrollTop
    return
  }
  // 平滑滚动在途：滚动的状态收尾由动画完成时统一处理；中途让 evaluate 改写 atBottom / newCount 会打断动画。
  // 注意不要在这里更新 lastSeenScrollTop：未读跳转结束后要靠它对比旧位置来判断是否已离开底部。
  if (smoothActive)
    return
  const prevSeen = lastSeenScrollTop
  lastSeenScrollTop = el.scrollTop
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  // scrollTop 相对上次变小才是用户真的上滚，才允许退出钉底；
  // 仅 scrollHeight 变大（媒体撑高、追加消息）保持钉底，由媒体回调继续补贴底
  if (!nearBottom && prevSeen >= 0 && el.scrollTop < prevSeen - 1) {
    atBottom.value = false
    // 用户自己上翻去找未读，胶囊让位（分割线还在，不重复挡视线）
    unreadJumped.value = true
  }
  else if (nearBottom) {
    markBottomReached()
  }
  // 贴底时即便暂未贴近底端（媒体尚未撑完）也保持计数清零
  if (atBottom.value)
    newCount.value = 0
  // 贴近顶部自动翻更早历史；加载中 / 已到头 / 上一次还在恢复视口时不触发。
  // 平滑回底在途时不翻历史：它的初帧还在顶部，会拉起一次补页把视口拽回旧位置
  if (!preservingScroll && smoothRaf === 0 && el.scrollTop < 60 && !loadingMore.value && !historyExhausted.value)
    void onLoadMore()
}

/** 回底：所有程序化贴底统一走这里，同步 lastSeenScrollTop 供 onListScroll 判定。
 * smooth 只给用户主动点的两处（新消息浮标 / 双击房间）：跟播贴底、进房定形仍走瞬时。
 */
function scrollToBottom(smooth = false) {
  const el = listRef.value
  if (!el)
    return
  if (smooth && !prefersReducedMotion()) {
    smoothScrollToBottom(el)
    return
  }
  cancelSmoothScroll()
  el.scrollTop = el.scrollHeight
  lastSeenScrollTop = el.scrollTop
  updateVirtualViewport()
  if (smooth)
    markBottomReached()
}

/** 系统开了「减少动态效果」就退回瞬时贴底 */
function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function cancelSmoothScroll() {
  smoothToken += 1
  const wasSmooth = smoothActive
  smoothActive = false
  if (smoothRaf !== 0) {
    cancelAnimationFrame(smoothRaf)
    smoothRaf = 0
  }
  if (wasSmooth)
    scheduleRowMeasureFlush()
}

watch(viewMode, cancelSmoothScroll)

/** 行容器在滚动内容中的顶边偏移（与当前 scrollTop 无关的常量） */
function rowsContentTop(el: HTMLElement): number {
  const rows = rowsRef.value
  if (!rows)
    return el.scrollHeight - el.clientHeight
  return el.scrollTop + rows.getBoundingClientRect().top - el.getBoundingClientRect().top
}

/**
 * 通用平滑滚动（虚拟列表适配版）。
 * - target 每帧重算；虚拟列表动画期间暂缓应用实测行高，布局总高稳定，目标不会追着当前位置收缩；
 * - 用首帧 rAF 时间当起点；easeInOutCubic，时长 200–520ms；
 * - 用户中途反向滚动 / 上滚时立即让位；结束后把滚动状态交回 evaluateListScroll 或调用方收尾。
 */
function animateScroll(
  el: HTMLElement,
  options: {
    target: () => number
    finish: (target: number) => void
  },
) {
  cancelSmoothScroll()
  const token = smoothToken
  const startTop = el.scrollTop
  const initialTarget = options.target()
  if (Math.abs(initialTarget - startTop) < 2) {
    options.finish(initialTarget)
    return
  }
  const direction = initialTarget >= startTop ? 1 : -1
  const distance = Math.abs(initialTarget - startTop)
  const duration = Math.min(520, 200 + distance * 0.15)
  let startedAt: number | null = null
  let expected = startTop
  let from = startTop
  smoothActive = true
  pendingAboveDelta = 0
  const cleanup = () => {
    smoothActive = false
    scheduleRowMeasureFlush()
  }
  const finish = () => {
    cleanup()
    options.finish(options.target())
  }
  const abort = () => {
    cleanup()
    evaluateListScroll()
  }
  const step = (now: number) => {
    smoothRaf = 0
    if (token !== smoothToken || !el.isConnected) {
      cleanup()
      return
    }
    if (startedAt === null)
      startedAt = now
    const target = options.target()
    if (direction > 0) {
      if (el.scrollTop >= target - 2) {
        finish()
        return
      }
    }
    else if (el.scrollTop <= target + 2) {
      finish()
      return
    }
    const drift = el.scrollTop - expected
    if (drift < -2 || (direction < 0 && drift > 2)) {
      abort()
      return
    }
    const progress = Math.max(0, Math.min(1, (now - startedAt) / duration))
    if (progress >= 1) {
      finish()
      return
    }
    const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2
    if (drift > 2 && direction > 0) {
      if (eased < 0.99)
        from = (el.scrollTop - target * eased) / (1 - eased)
      else
        from += drift
    }
    const next = from + (target - from) * eased
    el.scrollTop = direction > 0 ? Math.max(el.scrollTop, next) : Math.min(el.scrollTop, next)
    expected = el.scrollTop
    updateVirtualViewport()
    smoothRaf = requestAnimationFrame(step)
  }
  smoothRaf = requestAnimationFrame(step)
}

/**
 * 平滑回底（新消息浮标 / 双击房间）。不用原生 `scrollTo({ behavior: 'smooth' })`：
 * 一是动画途中图片加载把内容撑高，原生动画会停在旧目标上（半空）；这里每帧重算目标。
 * 二是原生动画的中间帧 scrollTop 天然递增，无法中途让位给用户上滚；这里比对上一帧写入值，
 * 对不上就是用户自己滚了，立即放弃（滚动事件随后按「上滚」把 atBottom 退掉）。
 */
function smoothScrollToBottom(el: HTMLElement) {
  animateScroll(el, {
    // 动画期间实测行高暂缓应用，scrollHeight 不会累计收缩；每帧取真实可滚到底的底边
    target: () => Math.max(0, el.scrollHeight - el.clientHeight),
    finish: () => {
      el.scrollTop = el.scrollHeight
      lastSeenScrollTop = el.scrollTop
      updateVirtualViewport()
      markBottomReached()
    },
  })
}

/** 分割线在视口内时浮标让位；交点状态只由 observer 写，元素卸载用 DOM ref 兜底，避免残留 true 压住新锚点 */
const unreadAnchorIntersecting = ref(false)
useIntersectionObserver(
  unreadAnchorEl,
  ([entry]) => { unreadAnchorIntersecting.value = entry?.isIntersecting === true },
  // 上下各留 24px：线只贴边露出一点时仍保留跳转入口
  { root: listRef, rootMargin: '-24px 0px' },
)
const unreadAnchorVisible = computed(() => unreadAnchorEl.value !== null && unreadAnchorIntersecting.value)

/** 跳转后分割线距视口顶的比例：上方留一点旧消息作上下文，其余空间都给新消息 */
const UNREAD_ANCHOR_TOP_RATIO = 0.25

/** 未读分割线在滚动容器里的目标 scrollTop（锚点已挂载按真实 DOM，否则按虚拟布局估算） */
function unreadAnchorTarget(el: HTMLElement, index: number): number {
  const anchor = unreadAnchorEl.value
  if (anchor) {
    const anchorTop = el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top
    return Math.max(0, anchorTop - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO)
  }
  const rows = rowsRef.value
  if (!rows)
    return 0
  return Math.max(0, rowsContentTop(el) + (virtualLayout.value.offsets[index] ?? 0) - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO)
}

/** 跳到未读分割线：只滚消息容器，把线落在视口上部，胶囊随即让位（分割线留着做视觉标记） */
function jumpToUnread() {
  const el = listRef.value
  const index = unreadIndex.value
  if (!el || index < 0)
    return
  cancelSmoothScroll()
  unreadJumped.value = true
  const placeAtAnchor = (fallback: number) => {
    // 锚点行在动画末段应已挂载；按真实 DOM 对齐一次，避免估算行高误差留下几十 px 偏差
    const anchor = unreadAnchorEl.value
    let top = fallback
    if (anchor) {
      const anchorTop = el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top
      top = Math.max(0, anchorTop - el.clientHeight * UNREAD_ANCHOR_TOP_RATIO)
    }
    el.scrollTop = top
    updateVirtualViewport()
    // 让滚动评估按新位置更新 atBottom / unreadJumped / 触顶补页（与真实滚动事件同一口径）
    evaluateListScroll()
  }
  if (prefersReducedMotion()) {
    placeAtAnchor(unreadAnchorTarget(el, index))
    return
  }
  // 虚拟滚动下未读行可能尚未挂载：按布局估算平滑滚过去，动画期间暂缓实测行高避免目标追着收缩。
  // 目标在动画开始时定住（布局在动画期间冻结），末尾再按真实 DOM 锚点对齐一次。
  // 不写 lastSeenScrollTop —— 动画结束时 evaluateListScroll 按旧位置对比，把 atBottom 退掉。
  const target = unreadAnchorTarget(el, index)
  animateScroll(el, {
    target: () => target,
    finish: () => placeAtAnchor(target),
  })
}

/** 左列条目：进房、双击回底、右键标已读都没有文字入口，靠 hover 说明 */
function roomItemHint(room: PocketRoom): string {
  const hints = [`进入「${room.nickname}」的房间`]
  if (room.userId === selectedUserId.value)
    hints.push('双击回到最新消息')
  if (unreadCountOf(room.userId))
    hints.push('右键置顶 / 标为已读')
  else
    hints.push('右键置顶')
  return hints.join(' · ')
}

/**
 * 双击左列房间条目：若正是当前房间，消息流立即钉回底部
 * （其他房间双击时单击已先选中、进房流程本身会回底，无需额外处理）。
 */
function onRoomWrapDblClick(room: PocketRoom, event: MouseEvent) {
  // 临时房间的关闭钮不参与：双击关闭钮误触回底没有意义
  if ((event.target as HTMLElement).closest('.room-temp-close'))
    return
  if (room.userId === selectedUserId.value)
    scrollToBottom(true)
}

/**
 * 进入大房间视图的收尾（点左列条目、点大房间页签共用）：进房即清该成员**大房间**的
 * 未读（Tab 级计数移交房间页），小房间未读保留、留给它自己的页签入口。
 * 首屏加载失败不清——用户没看到消息，角标留到重进或重试。
 * 首屏空页分两种：房间确已关闭（room/info 无留言板）或「全部消息」档也空，才当真没有内容；
 * 「只看房主」档的空页可能只是房主没发过言，粉丝发言在「全部消息」里，不能凭它清零。
 * 进房前有未读时加载完成强制回底，避免「角标没了但新消息还在上面」；
 * 未读为 0 时交给消息流自身的贴底逻辑（同房重进不重拉，位置保留）。
 *
 * unreadCount 传条数：锚点要用它，而 markRoomRead 会乐观清零，之后只剩 0。
 */
async function settleBigRoomEnter(userId: number, unreadCount: number) {
  // 选房 / 切页签期间已切到其他房间或小房间：直接退出，不误清当前房间的锚点或未读
  if (selectedUserId.value !== userId || viewMode.value !== 'room')
    return
  // 加载失败：未读保留，留到下次进房成功再清
  if (chatStatus.value !== 'ready') {
    unreadAnchor.value = null
    return
  }
  const hasContent = messages.value.length > 0
  // 空页且确实没有可读内容：不画未读分割线（列表里无处可落），但角标要清
  const emptyRoom = !hasContent && (roomClosed.value || messageScope.value === 'all')
  if (!hasContent && !emptyRoom) {
    unreadAnchor.value = null
    return
  }
  await markRoomReadCapturing(userId, 'room', hasContent ? unreadCount : 0)
  if (unreadCount <= 0 || !hasContent)
    return
  // 收尾期间已切房：不能把新房间的列表拽到底部
  if (selectedUserId.value !== userId)
    return
  await nextTick()
  scrollToBottom()
}

/** 点进房间（左列条目）：选中 → 清大房间未读（有未读则回底） */
async function enterRoom(userId: number) {
  const starName = rooms.value.find(room => room.userId === userId)?.nickname || ''
  if (shouldTrackRoomEnter(userId, starName))
    trackEvent('rooms:enter', { starName })
  // 未读数在 markRoomRead 乐观清零前取，否则永远是 0
  const hadUnread = unreadChannelOf(userId).big
  // 换房先撤掉上一间的分割线：消息清空与水位重取之间有间隙，别让旧锚点落回新列表
  unreadAnchor.value = null
  unreadJumped.value = false
  // 收尾在途时压住贴底监听，锚点要截在第一趟清零之前
  beginEntryMark()
  try {
    await selectRoom(userId)
    await settleBigRoomEnter(userId, hadUnread)
  }
  finally {
    endEntryMark()
  }
}

/**
 * 临时房间的边界就是这条路由 query：成员详情卡底栏入口 push `/rooms?member=<userId>`，
 * query 一旦消失（Dock 切回房间页、走别的入口）即撤掉临时条目——离开页面就不再保留。
 * 成员不在关注名单里也照样打开，这正是「临时」的用途（不写关注名单、不落盘）；
 * 若该成员已在关注列表中（如托盘点击未读房间），走 enterRoom 保留未读分割线与收尾保护。
 */
watch(() => route.query.member, async (value) => {
  const userId = Number(Array.isArray(value) ? value[0] : value)
  if (!Number.isFinite(userId) || userId <= 0) {
    closeTemporaryRoom()
    return
  }
  if (rooms.value.some(room => room.userId === userId)) {
    closeTemporaryRoom()
    await enterRoom(userId)
    // 已关注成员进房后清掉 query：避免残留 ?member 挡住后续页内回显补标（临时房间保留 query 维系其生命周期）
    if (route.path === '/rooms' && route.query.member === value)
      void router.replace({ path: '/rooms' })
    return
  }
  const result = await openTemporaryRoom(userId)
  if (!result.ok)
    ElMessage.warning(result.message || '未能打开该成员的大房间')
}, { immediate: true })

/** 左列关掉临时房间：一并清掉 query。否则 URL 还留着这个成员，下次点同一个入口不触发 watch */
function closeTempRoom() {
  closeTemporaryRoom()
  if (route.query.member)
    void router.replace({ path: '/rooms' })
}

watch(selectedUserId, () => {
  atBottom.value = true
  newCount.value = 0
  // 在途的平滑回底作废：否则它会把新房间的列表按旧目标拽下去
  cancelSmoothScroll()
  // 重置滚动基线：切房清空旧内容时浏览器钳制 scrollTop，会触发一次「向上」的
  // scroll 事件 —— 不是用户上滚，不能据此退钉
  lastSeenScrollTop = -1
  // 折叠 / 到达高亮都是「这一屏」的状态，换房即复位
  resetCardState()
})

// 监听数组引用而不是 length：消息窗口饱和后会一直钉在 MESSAGE_WINDOW_SIZE 条，每次 append 都是
// 800 → 800，按 length 监听会被 Vue 判为「没变」整段跳过——贴底不再滚、长文不再折叠、未读不再标已读。
// messages 是 shallowRef，增删都是整数组替换，引用变化就是内容变化的充分信号；同长度换内容（换口径）也该重测。
watch(messages, async (list, prev) => {
  const len = list.length
  const oldLen = prev?.length
  // 行高空缓存随窗口裁剪回收；列表被整批替换时也保证不会带入旧房间高度
  if (rowHeights.size) {
    if (!len) {
      rowHeights.clear()
    }
    else {
      for (const id of rowHeights.keys()) {
        if (!messageIndexById.value.has(id))
          rowHeights.delete(id)
      }
    }
  }
  refreshWindowRange()
  // 渲染后量可见行高 / 重挂 ResizeObserver / 增量测长文（只处理当前真实挂载的行）
  afterRowsRendered()
  // 翻更早历史：视口由 onLoadMore 保持，prepend 不计入新消息
  if (preservingScroll)
    return
  if (!atBottom.value) {
    // 上翻浏览历史时来了新消息：只计数，不打断
    if (oldLen !== undefined && len > oldLen)
      newCount.value += len - oldLen
    return
  }
  newCount.value = 0
  // 贴底浏览即已读：清当前视图频道未读并对齐基线，广播后角标同步消失；上翻不标记。
  // 收尾在途时让位（见 entryMarkDepth）；不可见（窗口隐藏或 KeepAlive 停用）时不标，
  // 回到可见后由 pageVisible 监听补标
  if (pageVisible.value && entryMarkDepth === 0 && selectedUserId.value !== null && messages.value.length)
    void markRoomRead(selectedUserId.value, viewMode.value)
  await nextTick()
  // 新列表 / 新占位先落 DOM（首挂载时窗口高度此前为 0），再钉底
  updateVirtualViewport()
  await nextTick()
  scrollToBottom()
})

/**
 * 回显 / 切回补标：不可见期间攒有未读时，截旧水位画「以下是 N 条新消息」分割线再清零
 * （新消息由 onActivated 的轮询补齐后分割线自动落位）；无未读时仅常规补标。
 * 带 member 深链切入且指向其他房间（如托盘点另一位未读成员）时让位给 enterRoom，避免误标旧房间。
 */
watch(pageVisible, async (visible) => {
  if (!visible)
    return
  const rawQueryMember = route.query.member
  const queryMember = Number(Array.isArray(rawQueryMember) ? rawQueryMember[0] : rawQueryMember)
  if (Number.isFinite(queryMember) && queryMember > 0 && queryMember !== selectedUserId.value)
    return
  const userId = selectedUserId.value
  if (entryMarkDepth > 0 || userId === null || !messages.value.length || !atBottom.value)
    return
  const target = viewMode.value
  const hadUnread = activeUnreadCount.value
  if (hadUnread <= 0) {
    void markRoomRead(userId, target)
    return
  }
  beginEntryMark()
  try {
    await markRoomReadCapturing(userId, target, hadUnread)
  }
  finally {
    endEntryMark()
  }
})

/**
 * 媒体加载后重新贴底：图片/视频在 length 监听滚底时高度还是 0（lazy / preload=metadata），
 * 加载完成内容变高会把底部「拽」下去，导致选房后停在不贴底的位置——
 * 且 onListScroll 会把 atBottom 置 false，之后再也不自动回底。
 * 所以媒体加载完成（成功或失败，占位高度都可能变）且仍贴底时补一次贴底；
 * 用户已上翻（atBottom=false）则不打扰。
 */
function onMediaLoad() {
  const el = listRef.value
  if (el)
    pauseOffscreenVideos(el)
  if (smoothActive || preservingScroll || !atBottom.value)
    return
  scrollToBottom()
}

async function onLoadMore() {
  const el = listRef.value
  if (!el) {
    await loadMoreHistory()
    return
  }
  const prevHeight = el.scrollHeight
  const prevTop = el.scrollTop
  const epoch = chatEpoch.value
  preservingScroll = true
  try {
    await loadMoreHistory()
  }
  finally {
    preservingScroll = false
  }
  await nextTick()
  // 加载期间换房 / 换消息范围 / 重开频道：旧列表的 prevTop/prevHeight 已无意义，
  // 不能再按「头部插入」去改新列表的视口（否则会沿用旧滚动高度停到半空）。
  if (epoch !== chatEpoch.value)
    return
  // 加载期间用户点了浮标回底 / 平滑回底在途：不能再按「头部插入」把视口拽回旧位置
  if (smoothRaf === 0) {
    if (atBottom.value) {
      updateVirtualViewport()
      await nextTick()
      scrollToBottom()
    }
    else {
      // 先让虚拟窗口按新列表重排占位，再取 scrollHeight 算头部插入的总增量
      updateVirtualViewport()
      await nextTick()
      // 头部插入了 prevHeight → scrollHeight 的增量，视口按同样增量下移，肉眼位置不变
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
      lastSeenScrollTop = el.scrollTop
      updateVirtualViewport()
    }
  }
  // 本次上翻才发现到头才提示（此后 onListScroll 不再触发，天然只出一次）
  if (historyExhausted.value)
    ElMessage.info('没有更早的消息了')
}

/**
 * 未读补页的一页：与 onLoadMore 只差视口策略——贴底时保持贴底（与进房回底并行时，
 * 视口换算会把人拽回旧位置），上翻中按插入增量保持视口；不弹到头提示。
 */
async function fillLoadPage() {
  const el = listRef.value
  if (!el) {
    await loadMoreHistory()
    return
  }
  const stickBottom = atBottom.value
  const prevHeight = el.scrollHeight
  const prevTop = el.scrollTop
  const epoch = chatEpoch.value
  preservingScroll = true
  try {
    await loadMoreHistory()
  }
  finally {
    preservingScroll = false
  }
  await nextTick()
  if (epoch !== chatEpoch.value)
    return
  if (stickBottom && atBottom.value) {
    updateVirtualViewport()
    await nextTick()
    scrollToBottom()
    return
  }
  if (smoothRaf !== 0)
    return
  updateVirtualViewport()
  await nextTick()
  el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
  lastSeenScrollTop = el.scrollTop
  updateVirtualViewport()
}

/**
 * 未读补页（触顶兜底）：`unreadIndex === 0` 说明水位那条沉在已加载窗口外（未读 ≥ 一页）。
 * 循环补拉更早历史把它补进窗口，分割线落到真实边界、条数一并精确；补满上限仍在窗口外
 * 则标记 `beyond`、文案降级（继续上翻补进后恢复）。
 * 锚点对象身份即令牌：换房 / 重进换了锚点即作废在途补页。
 */
const UNREAD_FILL_MAX_PAGES = 4
let fillRunningFor: typeof unreadAnchor.value = null

async function fillUnreadWindow() {
  const anchor = unreadAnchor.value
  if (!anchor || fillRunningFor === anchor)
    return
  fillRunningFor = anchor
  try {
    for (let page = 0; page < UNREAD_FILL_MAX_PAGES; page++) {
      if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
        return
      const before = messages.value.length
      await fillLoadPage()
      if (unreadAnchor.value !== anchor || unreadIndex.value !== 0)
        return
      // 到头：全部历史已在窗口里，「以下是 N 条」就是真实条数，不降级
      if (historyExhausted.value)
        return
      // 无进展（加载失败 / 别的加载在途）：不误判不空转，保持原文案
      if (messages.value.length === before)
        return
    }
    // 补满上限，水位仍在窗口外：真实起点在更早，文案降级
    if (unreadAnchor.value === anchor && unreadIndex.value === 0)
      unreadAnchor.value = { ...anchor, beyond: true }
  }
  finally {
    if (fillRunningFor === anchor)
      fillRunningFor = null
  }
}

// 分割线钉到窗口顶（unreadIndex 归 0）即补页；空列表先停在 -1，首屏到达后自然触发
watch(unreadIndex, (index) => {
  if (index === 0)
    void fillUnreadWindow()
})

/**
 * 是否当前房间的房主本人。
 * `isMember` 只表示「发言者是成员（roleId>1）」——「全部消息」档下其他成员串门发言
 * 也满足该条件，标成「房主」是错的，这里按 userId 与房间成员比对区分。
 */
function isRoomOwner(message: PocketRoomMessageView): boolean {
  return selectedUserId.value !== null && message.userId === String(selectedUserId.value)
}

// ===== 长文折叠：成员小作文超过 10 行先收起来 =====
/** 折叠行数：注入 CSS 变量 --collapse-lines，由 .msg-text.is-clamped 按行高换算成 max-height */
const COLLAPSE_LINES = 10

/**
 * 判定为超长的消息 id。只登记不撤销：展开态没有高度截断，再量一次会「量不到溢出」，
 * 把刚点开的「收起」按钮判没。登记表每轮整体重建，顺带清掉已不在列表里的旧 id。
 */
const longTextIds = ref<Set<string>>(new Set())
/** 已展开全文的消息 id：只在内存，切房即复位（换个人没必要继承上一位的阅读状态） */
const expandedTextIds = ref<Set<string>>(new Set())

/** 该条正文是否处于收起态（超长且未展开） */
function isLongTextClamped(id: string): boolean {
  return longTextIds.value.has(id) && !expandedTextIds.value.has(id)
}

function toggleLongText(id: string) {
  const next = new Set(expandedTextIds.value)
  if (next.has(id))
    next.delete(id)
  else
    next.add(id)
  expandedTextIds.value = next
}

/** 已在当前列宽下量过高度的正文消息 id（非响应式）：新消息到达时跳过已测节点，只在窗口缩放时清空重测 */
const measuredTextIds = new Set<string>()

/**
 * 测量正文高度，超出折叠行数的登记为超长。收起态用 max-height 截断，scrollHeight 仍是完整内容高度——
 * 反复量结果稳定，不会「量一次收起来、再量就不是超长」地来回抖。
 * - forceAll = false（日常消息增删 / 虚拟窗口挂载新行）：只测当前已挂载且尚未量过的正文节点；
 * - forceAll = true（窗口缩放改变列宽）：清空已测表并重测已挂载行；未挂载的旧行保留登记，滚入视口后再量。
 */
function measureLongText(forceAll = false) {
  const root = listRef.value
  if (!root)
    return

  if (forceAll) {
    measuredTextIds.clear()
    const next = new Set<string>(longTextIds.value)
    const alive = new Set(messages.value.map(item => item.id))
    for (const id of next) {
      if (!alive.has(id))
        next.delete(id)
    }
    root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
      const id = el.dataset.msgId
      if (!id)
        return
      measuredTextIds.add(id)
      if (longTextIds.value.has(id) || el.scrollHeight > el.clientHeight + 1)
        next.add(id)
    })
    if (next.size !== longTextIds.value.size || [...next].some(id => !longTextIds.value.has(id)))
      longTextIds.value = next
    return
  }

  // 虚拟滚动下未测正文只可能是当前挂载的节点：直接扫 DOM（O(挂载行数)），不再扫 800 条消息找 id
  const newlyLong: string[] = []
  root.querySelectorAll<HTMLElement>('.msg-text').forEach((el) => {
    const id = el.dataset.msgId
    if (!id || measuredTextIds.has(id))
      return
    measuredTextIds.add(id)
    if (!longTextIds.value.has(id) && el.scrollHeight > el.clientHeight + 1)
      newlyLong.push(id)
  })
  if (!newlyLong.length && measuredTextIds.size <= messages.value.length + 200)
    return

  // 窗口长期裁剪后按需回收已不在列表里的旧 id，避免 Set 无界增长
  let nextLong: Set<string> | null = null
  if (newlyLong.length) {
    nextLong = new Set(longTextIds.value)
    for (const id of newlyLong)
      nextLong.add(id)
  }
  if (measuredTextIds.size > messages.value.length + 200) {
    const alive = new Set(messages.value.map(item => item.id))
    for (const id of measuredTextIds) {
      if (!alive.has(id))
        measuredTextIds.delete(id)
    }
    const base = nextLong ?? longTextIds.value
    for (const id of base) {
      if (!alive.has(id)) {
        nextLong ??= new Set(longTextIds.value)
        nextLong.delete(id)
      }
    }
  }
  if (nextLong)
    longTextIds.value = nextLong
}

// 列宽变化会改变折行数，只有窗口缩放会把列宽改掉（右栏固定宽、聊天区自适应）；内容变化的触发点收在 messages 的
// 监听里（与贴底逻辑同一条），两个入口覆盖全部「需要重量」的时机
const measureLongTextDebounced = useDebounceFn(() => measureLongText(true), 150)
useEventListener(window, 'resize', measureLongTextDebounced)

// 字号变了等于列宽变了：折行数跟着变，已有的高度测量全部作废，必须全量重测，
// 否则长文折叠按旧字号的高度判，会出现「明明超长却不折叠」。
// 同时高度变了，原本贴底的列表会飘到半空，按 atBottom 补一次贴底（同 scrollToBottom 的语义）
watch(messageFontSize, () => {
  measuredTextIds.clear()
  void nextTick(() => {
    measureLongText(true)
    if (atBottom.value)
      scrollToBottom()
  })
})
void ensureMessageFontSize()

/** 当前档位的中文名：按钮上直接显示，不用点开才知道现在是哪一档 */
const messageFontLabel = computed(
  () => MESSAGE_FONT_TIERS.find(tier => tier.value === messageFontSize.value)?.label ?? '标准',
)

/** 就地切档：与设置页共用同一个 store，写盘失败会回滚（埋点也在 store 里） */
function pickMessageFont(value: MessageFontSize) {
  void setMessageFontSize(value)
}

// ===== 新消息到达高亮（只贴底时）=====
/** 时长同时注入 CSS 变量：动画与类移除同一节拍，不会闪到一半被掐 */
const ARRIVE_FLASH_MS = 1200
/**
 * 待高亮的消息 id：响应式 Set 整体作为 prop 下放给行组件，由行内 computed 按 id 订阅。
 * 页面模板不读集合内容 —— 新消息 / 到时清除都不再触发整页重渲染（满窗 800 行时省掉每次消息 2 次全量 vnode 构建）。
 */
const arrivingIds = reactive(new Set<string>())
let arrivingTimer: ReturnType<typeof setTimeout> | undefined

/** 逐个删而不是 Set.clear()：clear 会触发集合里全部 key 的依赖，逐条 delete 只唤醒对应到达行 */
function clearArrivals() {
  for (const id of [...arrivingIds])
    arrivingIds.delete(id)
}

function flashArrivals(ids: string[]) {
  for (const id of ids)
    arrivingIds.add(id)
  if (arrivingTimer)
    clearTimeout(arrivingTimer)
  arrivingTimer = setTimeout(() => {
    clearArrivals()
    arrivingTimer = undefined
  }, ARRIVE_FLASH_MS)
}

onUnmounted(() => {
  if (arrivingTimer) {
    clearTimeout(arrivingTimer)
    arrivingTimer = undefined
  }
})

/**
 * 上一条消息 id：新到判定见 utils/room-arrivals。换消息范围是整批替换，
 * 旧尾条仍在新列表里（房主发言在前、粉丝发言在后），必须靠 chatEpoch 排除，否则整屏闪绿。
 */
let tailMessageId: string | null = null
/** 上一轮看到的换批代号：不等 = 这次 messages 变化是整批替换 */
let seenChatEpoch = chatEpoch.value

watch(messages, (list) => {
  const prevTail = tailMessageId
  const replaced = chatEpoch.value !== seenChatEpoch
  seenChatEpoch = chatEpoch.value
  tailMessageId = list.length ? list[list.length - 1].id : null
  const arrivals = arrivalIdsAfter(prevTail, list, { replaced, atBottom: atBottom.value })
  if (arrivals.length)
    flashArrivals(arrivals)
}, { flush: 'post' })

// ===== 发言输入条（进房自动订阅，消息就绪后在消息区底部常驻）=====
/** 草稿：按房间（成员 + 大/小房间）分开存，切房回来还在，再切到别处不会串 */
const drafts = reactive(new Map<string, string>())
const draftKey = computed(() => `${selectedUserId.value ?? ''}:${viewMode.value}`)
const draft = computed({
  get: () => drafts.get(draftKey.value) ?? '',
  set: (value: string) => {
    if (value)
      drafts.set(draftKey.value, value)
    else drafts.delete(draftKey.value)
  },
})
const draftInput = ref<InputInstance | null>(null)

watch(() => pocketAccountKey(pocketAuthState.value), () => {
  // 换号 / 登出后草稿和翻牌弹层都属于上一个身份，不能留给新账号
  drafts.clear()
  fanpaiOpen.value = false
})

/**
 * 输入条挂载条件：已登录 + 已选房 + 小房间未锁 + 房间未关。
 * 连接随进房自动建立；输入条在消息就绪后显示，占位文案反映当前连接状态。
 */
const composerMounted = computed(() =>
  loggedIn.value
  && !!selectedRoom.value
  && !smallLocked.value
  && !roomClosed.value,
)
const composerVisible = computed(() =>
  composerMounted.value
  && (chatStatus.value === 'ready' || scopeReloading.value),
)

/**
 * 发言阻断原因（房间级不可发言的唯一判定口）：
 * unfollowed = 该成员不在口袋账号关注里（只有本地名单或临时房间），服务端不接受发言；
 * muted = 房主开了房间级禁言（room/info 的 userFunction.sendText === false）。
 * null = 可发言，剩下的只看连接与冷却。
 */
const speakBlock = computed<'unfollowed' | 'muted' | null>(() => {
  if (!composerVisible.value)
    return null
  // 口袋关注拉取失败时所有房间的来源都退化成 local，此时无从判断真实关注关系，
  // 不拦（否则整页误禁言），交给服务端拒
  if (!pocketFollowError.value && !isPocketFollowed(selectedRoom.value?.followSource))
    return 'unfollowed'
  return canSpeak.value ? null : 'muted'
})

const composerMuted = computed(() => speakBlock.value === 'muted')

/** 阻断提示节流：反复点输入框时只每 3s 提示一次，不堆一屏 toast */
let speakBlockToastAt = 0

/** 输入条可交互（不含连接状态）：阻断态直接不可交互 */
const composerUsable = computed(() =>
  composerVisible.value
  && !speakBlock.value
  && !sendBusy.value
  && sendCooldownLeft.value === 0,
)

/** 可发送：连接就绪 + 不在发送中 / 冷却中（主进程同口径限流是最终防线） */
const canSend = computed(() =>
  composerUsable.value
  && qchatStatus.value === 'connected',
)

/** 连接耗时提示：连接超过 8 秒仍未就绪时换文案，提示可以重试，避免用户以为卡死 */
const qchatConnectingSlow = ref(false)
let qchatSlowTimer: ReturnType<typeof setTimeout> | undefined
function resetQChatSlowTimer() {
  if (qchatSlowTimer) {
    clearTimeout(qchatSlowTimer)
    qchatSlowTimer = undefined
  }
  qchatConnectingSlow.value = false
  if (qchatStatus.value === 'connecting') {
    qchatSlowTimer = setTimeout(() => {
      qchatConnectingSlow.value = true
      qchatSlowTimer = undefined
    }, 8_000)
  }
}
watch(qchatStatus, resetQChatSlowTimer, { immediate: true })
onUnmounted(() => {
  if (qchatSlowTimer)
    clearTimeout(qchatSlowTimer)
})

/** 实时连接未就绪且可发言时：输入条右侧展示独立的重试图标按钮（不占新行，避免切房布局跳动）。
 * 正常建连（connecting）不显示，只有失败 / 重连中 / 建连超过 8 秒仍未就绪才显示，避免误以为失败。 */
const showQChatRetry = computed(() =>
  composerVisible.value
  && !speakBlock.value
  && (qchatStatus.value === 'disconnected'
    || qchatStatus.value === 'reconnecting'
    || (qchatStatus.value === 'connecting' && qchatConnectingSlow.value)),
)

const qchatRetryChannelKey = ref('')
const qchatRetryBusy = computed(() =>
  qchatRetryChannelKey.value !== '' && qchatRetryChannelKey.value === currentChannelId.value,
)
async function onRetryQChat() {
  const key = currentChannelId.value
  if (!key || qchatRetryBusy.value)
    return
  qchatRetryChannelKey.value = key
  // 重试时连接态可能仍停在 connecting，watcher 不会触发，这里手动复位慢连接提示与计时
  resetQChatSlowTimer()
  try {
    await retryQChatConnection()
  }
  finally {
    if (qchatRetryChannelKey.value === key)
      qchatRetryChannelKey.value = ''
  }
}

/** 占位文案即状态：未就绪时只提示连接 / 重连，不给点击引导 */
const composerPlaceholder = computed(() => {
  if (!composerVisible.value)
    return ''
  // 阻断原因优先于连接状态：连接了也发不出去，别让文案引导用户等连接
  if (speakBlock.value === 'unfollowed')
    return '请关注后发言'
  if (speakBlock.value === 'muted')
    return '暂时不能发言'
  if (sendBusy.value)
    return '正在发送…'
  if (sendCooldownLeft.value > 0)
    return `发送冷却中（${Math.ceil(sendCooldownLeft.value / 1000)}s）…`
  if (qchatStatus.value === 'connecting')
    return qchatConnectingSlow.value ? '连接较慢，可点击重试' : '正在连接房间…'
  if (qchatStatus.value === 'reconnecting')
    return qchatHint.value || '连接断开，正在重连…'
  if (qchatStatus.value !== 'connected')
    return qchatHint.value || '房间未连接，暂不能发言'
  return '说点什么…'
})

/** 发送钮文案：发送中 / 冷却倒数 / 发送 */
const sendButtonLabel = computed(() => {
  if (sendBusy.value)
    return '发送中'
  if (sendCooldownLeft.value > 0)
    return `${Math.ceil(sendCooldownLeft.value / 1000)}s`
  return '发送'
})

/** 发送钮 hover：说明倒数与禁用原因，这些状态不写在按钮文字里 */
const sendButtonHint = computed(() => {
  if (speakBlock.value === 'unfollowed')
    return '该成员未在口袋账号关注，关注后才能发言'
  if (speakBlock.value === 'muted')
    return '全员禁言，暂不能发言'
  if (sendBusy.value)
    return '正在发送消息'
  if (sendCooldownLeft.value > 0)
    return `发言冷却中，${Math.ceil(sendCooldownLeft.value / 1000)}s 后可继续发送`
  if (qchatStatus.value !== 'connected')
    return '房间连接未就绪，暂不能发送'
  return '发送消息（也可按 Enter）'
})

/** 阻断态点输入框 / 敲 Enter：只解释原因，不发请求 */
function noticeSpeakBlock(): void {
  const block = speakBlock.value
  if (!block || Date.now() - speakBlockToastAt < 3000)
    return
  speakBlockToastAt = Date.now()
  // 被墙的用户到不了 room:send；与 toast 共用节流，一次被拦下的意图算一条
  trackEvent('room:send_blocked', { reason: block })
  ElMessage.info(block === 'unfollowed'
    ? '该成员未在口袋账号关注，关注后才能发言'
    : '房主已开启全员禁言，暂时不能发言')
}

function onComposerClick(): void {
  if (speakBlock.value)
    noticeSpeakBlock()
}

/** Enter 发送；组词中的 Enter 是拼音选字，不是确认 */
function onDraftEnter(event: KeyboardEvent) {
  if (event.isComposing)
    return
  void onSendClick('enter')
}

async function onSendClick(via: 'enter' | 'button') {
  if (!composerUsable.value) {
    // 被墙时 Enter 也能敲：之前静默丢弃，现在同样提示
    if (speakBlock.value)
      noticeSpeakBlock()
    return
  }
  if (!canSend.value) {
    // 连接随进房建立：只在尚未就绪时解释一句
    if (qchatStatus.value !== 'connected') {
      const fallback = qchatStatus.value === 'disconnected'
        ? '房间未连接，暂不能发言'
        : '房间正在连接，请稍候'
      ElMessage.info(qchatHint.value || fallback)
    }
    return
  }
  const text = draft.value.trim()
  if (!text)
    return
  // 回复态必须在发送前取材：发送成功会清空 replyTarget，await 之后再读永远是 no，
  // 回复成功会被记成「没在回复」，报表里就只剩失败样本带 hasReply=yes
  const hasReply = replyTarget.value ? 'yes' : 'no'
  const result = await sendMessage(text)
  trackEvent('room:send', {
    result: result.ok ? 'ok' : 'fail',
    via,
    hasReply,
  })
  if (result.ok) {
    draft.value = ''
    return
  }
  if (result.message)
    ElMessage.error(result.message)
}

/** 删除自己消息：破坏性操作二次确认，成功后本地摘除（主进程已删） */
async function confirmDeleteOwn(message: PocketRoomMessageView) {
  try {
    await ElMessageBox.confirm('删除后所有人都看不到这条消息，确定删除吗？', '删除消息', {
      type: 'warning',
      customClass: 'app-confirm',
      modalClass: 'detail-card-overlay',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  }
  catch {
    // 用户取消：安静退出，不弹错误
    return
  }
  const result = await deleteOwnMessage(message)
  if (result.ok)
    ElMessage.success('消息已删除')
  else
    ElMessage.error(result.message || '删除失败')
}

// 输入条高度联动「新消息浮标」：浮标贴在输入条上方，不挡住发送钮。
const composerRef = ref<HTMLElement | null>(null)
const composerHeight = ref(0)
useResizeObserver(
  composerRef,
  (entries) => {
    composerHeight.value = entries[0]?.borderBoxSize?.[0]?.blockSize
      ?? entries[0]?.contentRect.height
      ?? 0
  },
  { box: 'border-box' },
)
const newMsgFloatStyle = computed(() => ({
  bottom: `${12 + (composerVisible.value ? composerHeight.value : 0)}px`,
}))

// ===== 房间送礼 =====
/**
 * 入口只看 room/info 明确的 sendGift === true（canSendGift）；面板打开期间权限、账号、
 * 当前频道或房间可用性任一变化都立即关闭，旧房间的礼物选择不能带到新房间。
 */
const giftPanel = ref<InstanceType<typeof LiveGiftPanel>>()
const giftOpen = ref(false)
const giftAccount = computed(() => pocketAccountKey(pocketAuthState.value))
/** 面板贴在输入条上方：输入条在文档流里而非浮层，用实测高度换算成底边避让量 */
const roomGiftLayerStyle = computed(() => ({ '--dm-compose-clearance': `${composerHeight.value}px` }))
watch([giftAccount, currentChannelId], () => {
  giftOpen.value = false
}, { flush: 'sync' })
// 权限收回或输入条隐藏时，发送中 / 结果页保留面板让用户看到结果；与直播侧 hasOrder 口径一致。
watch([canSendGift, composerVisible], () => {
  if ((!canSendGift.value || !composerVisible.value) && !giftPanel.value?.hasOrder)
    giftOpen.value = false
}, { flush: 'sync' })

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  if (!loggedIn.value || !composerVisible.value || !canSendGift.value || !currentChannelId.value)
    return
  giftOpen.value = !giftOpen.value
}

useEventListener(window, 'pointerdown', (event: PointerEvent) => {
  if (!giftOpen.value || giftPanel.value?.sending || !(event.target instanceof Element))
    return
  // 面板与礼物入口自己处理；其余任意位置（含输入框）点击都收起，发送中除外
  if (event.target.closest('.gift-panel, .room-gift-toggle'))
    return
  giftOpen.value = false
})

// ===== 复制（hover 按钮 + 右键菜单）=====
/** 右键菜单的目标：消息（回复 / 复制 / 删除）或左列房间条目（置顶 / 标已读） */
type RoomMenuTarget
  = | { kind: 'message', message: PocketRoomMessageView }
    | { kind: 'room', room: PocketRoom }

/**
 * 右键菜单的唯一状态：光标位置 + 目标。两类菜单共用一个 ref，
 * 「同时只开一个」由赋值天然成立，不再靠两套 close 互相调用来维持。
 */
const menu = ref<{ x: number, y: number, target: RoomMenuTarget } | null>(null)

/** 复制项的文案与图标：清单本身（有哪些可复制）在归一层，这里只贴 UILabel */
const COPY_ITEMS: Record<PocketRoomCopyKey, { label: string, icon: Component }> = {
  text: { label: '复制文字', icon: DocumentCopy },
  image: { label: '复制图片链接', icon: Picture },
  audio: { label: '复制语音链接', icon: Microphone },
  video: { label: '复制视频链接', icon: VideoCamera },
  link: { label: '复制链接', icon: Link },
}

/** 右键菜单项：danger 只影响配色（删除是破坏性操作，与普通动作分开） */
interface RoomMenuItem {
  key: string
  label: string
  icon: Component
  danger?: boolean
}

function copyMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  return pocketRoomCopyTargets(message).map(item => ({ key: item.key, ...COPY_ITEMS[item.key] }))
}

/**
 * 消息菜单全量项：回复 → 复制 → 删除。
 * 回复 / 删除的 eligibility 在归一层（canReplyMessage / canDeleteMessage）：
 * 别人发的文本类消息可回复，自己发的才可删（服务端也只允许删自己的）。
 */
function messageMenuItems(message: PocketRoomMessageView): RoomMenuItem[] {
  const items: RoomMenuItem[] = []
  if (canReplyMessage(message))
    items.push({ key: 'reply', label: '回复', icon: ChatDotRound })
  items.push(...copyMenuItems(message))
  if (canDeleteMessage(message))
    items.push({ key: 'delete', label: '删除', icon: Delete, danger: true })
  return items
}

/** 当前该展示哪一组项：两类目标各自成组，模板只读这一处 */
const menuItems = computed<RoomMenuItem[]>(() => {
  const current = menu.value
  if (!current)
    return []
  return current.target.kind === 'message'
    ? messageMenuItems(current.target.message)
    : roomMenuItems(current.target.room)
})

/** 复制并如实反馈：剪贴板被拒时静默会让人以为按钮坏了 */
async function runCopy(key: PocketRoomCopyKey, message: PocketRoomMessageView) {
  const target = pocketRoomCopyTargets(message).find(item => item.key === key)
  if (!target)
    return
  const ok = await copyText(target.text)
  if (ok)
    ElMessage.success(`已${COPY_ITEMS[key].label}`)
  else
    ElMessage.error(`${COPY_ITEMS[key].label}失败`)
}

/** hover 按钮：复制该条的首选内容（有正文复制正文，媒体消息退化为直链） */
function copyPrimary(message: PocketRoomMessageView) {
  const first = pocketRoomCopyTargets(message)[0]
  if (first)
    void runCopy(first.key, message)
}

/**
 * 打开菜单（唯一入口）：消息没有可回复 / 可复制 / 可删除的动作时不弹（系统通知、投票等），
 * 房间条目恒可弹——置顶是常规操作。
 */
function openMenu(event: MouseEvent, target: RoomMenuTarget) {
  if (target.kind === 'message') {
    const message = target.message
    if (!canReplyMessage(message) && !canDeleteMessage(message) && !pocketRoomCopyTargets(message).length)
      return
  }
  menu.value = { x: event.clientX, y: event.clientY, target }
}

function closeMenu() {
  menu.value = null
}

/** 动作分发：先关菜单再执行，动作里再触发右键时不会新旧状态叠加 */
function onMenuPick(key: string) {
  const current = menu.value
  menu.value = null
  if (!current)
    return
  const { target } = current
  if (target.kind === 'room') {
    if (key === 'pin' || key === 'unpin') {
      onToggleRoomPin(target.room.userId, 'menu')
      return
    }
    void markRoomRead(target.room.userId, key === 'read-small' ? 'small' : 'room')
    return
  }
  if (key === 'reply') {
    startReply(target.message)
    void nextTick(() => draftInput.value?.focus())
    return
  }
  if (key === 'delete') {
    void confirmDeleteOwn(target.message)
    return
  }
  void runCopy(key as PocketRoomCopyKey, target.message)
}

/** 消息右键：模板已 .prevent，这里只走一次入口 */
function openMessageMenu(event: MouseEvent, message: PocketRoomMessageView) {
  openMenu(event, { kind: 'message', message })
}

/** 网页分享卡：h5.48.cn 由 Rust 开带 dsbridge 注入的应用内分享窗，其他外链交系统浏览器 */
function openSharedWeb(message: PocketRoomMessageView) {
  if (!message.shareUrl)
    return
  void window.mainAPI.openShareWeb(message.shareUrl).catch((error: unknown) => {
    ElMessage.error(error instanceof Error ? error.message : '打开网页失败')
  })
}

// ===== 左列房间条目的右键菜单 =====
// 两件事：置顶 / 取消置顶（展示顺序），以及未读的手动出口。
// 未读出口的由来：进房清零要求首屏消息加载成功（见 settleBigRoomEnter），频道失效 / 空页时
// 那条路走不通，角标会一直挂着；右键直接标已读是这类房间当前唯一的手动出口。

// ===== 左列房间条目的右键菜单 =====
// 两件事：置顶 / 取消置顶（展示顺序），以及未读的手动出口。
// 未读出口的由来：进房清零要求首屏消息加载成功（见 settleBigRoomEnter），频道失效 / 空页时
// 那条路走不通，角标会一直挂着；右键直接标已读是这类房间当前唯一的手动出口。
// 菜单状态与消息菜单共用上面那一个 menu，动作在 onMenuPick 里按 target.kind 分流。

/**
 * 图钉（MediaIcon 实心壳）：菜单只接受组件，这里把 name 固定住；
 * 列标记与菜单共用同一枚，避免「同一个概念两套图标语言」。
 */
const PinIcon = () => h(MediaIcon, { name: 'pushpinFilled' })

/** 置顶恒有；未读按分部各给一条：大 / 小房间是两个独立频道，进哪个清哪个 */
function roomMenuItems(room: PocketRoom): RoomMenuItem[] {
  const pinned = isRoomPinned(room.userId)
  const items: RoomMenuItem[] = [
    pinned
      ? { key: 'unpin', label: '取消置顶', icon: PinIcon }
      : { key: 'pin', label: '置顶', icon: PinIcon },
  ]
  const unread = unreadChannelOf(room.userId)
  if (unread.big > 0)
    items.push({ key: 'read-room', label: '大房间标为已读', icon: Check })
  if (unread.small > 0)
    items.push({ key: 'read-small', label: '小房间标为已读', icon: Check })
  return items
}

/** 右键必定接管：置顶是常规操作，不再只在有未读时才弹菜单 */
function onRoomContextMenu(room: PocketRoom, event: MouseEvent) {
  event.preventDefault()
  openMenu(event, { kind: 'room', room })
}

// 页面切走（keep-alive 只停用不销毁）：右键菜单挂在 body 上，不关会盖住别的页面。
// 顺带记下滚动位置与贴底状态——子树已被搬进离线容器时读不到布局，退回上次滚动基线
onDeactivated(() => {
  pauseAllVideos()
  const el = listRef.value
  savedAtBottom = atBottom.value
  savedScrollTop = el && el.isConnected ? el.scrollTop : lastSeenScrollTop
  flushPendingScroll()
  cancelSmoothScroll()
  resetCardState()
})

/**
 * 切回页面：还原滚动位置（贴底则重新钉底），压住还原期间可能派发的「scrollTop 归零」假滚动。
 * 不做这一步的话，切回就丢掉视口：一回来停在最上面、钉底开关还停在旧值，新消息只计数不贴底。
 */
onActivated(async () => {
  restoringScroll = true
  try {
    await nextTick()
    const el = listRef.value
    if (!el || !el.isConnected)
      return
    updateVirtualViewport()
    if (savedAtBottom) {
      await nextTick()
      scrollToBottom()
      markBottomReached()
    }
    else {
      el.scrollTop = savedScrollTop
      lastSeenScrollTop = el.scrollTop
      updateVirtualViewport()
    }
  }
  finally {
    restoringScroll = false
  }
})

/**
 * 折叠 / 到达高亮 / 右键菜单的整块复位：换房与页面切走共用。
 * 待高亮的定时器一并清掉，避免它在新房间的列表上把 id 撞亮。
 */
function resetCardState() {
  measuredTextIds.clear()
  longTextIds.value = new Set()
  expandedTextIds.value = new Set()
  clearArrivals()
  if (arrivingTimer) {
    clearTimeout(arrivingTimer)
    arrivingTimer = undefined
  }
  closeMenu()
}

// ===== 引用块 =====
// 引用块只读展示「谁 + 说了什么」摘要：回复类是被回复者 + 被引用内容，翻牌是被翻提问
// （昵称位固定「提问」）。不做点击跳转——被引用消息往往不在当前列表，跳转价值有限。

/**
 * 当前已加载消息的图片预览快照：图片序列没变（如纯文字消息到达）时复用旧对象引用，
 * 避免聊天流里所有 <PreviewImage> 的 previewList / nameMetas 跟着无效重渲染。
 */
/**
 * 快照要跨求值存活，所以不用 computed——在 computed 里改外部变量属于求值副作用（多读一次结果就不确定）；
 * 改用 shallowRef + sync watch：messages 是 shallowRef，整数组替换即内容变化，同步推进快照语义与原先一致。
 */
const messageImageState = shallowRef(EMPTY_IMAGE_LIST_STATE)
watch(messages, (list) => {
  messageImageState.value = syncMessageImageList(list, messageImageState.value)
}, { immediate: true, flush: 'sync' })
const messageImageUrls = computed(() => messageImageState.value.urls)
const messageImageMetas = computed(() => messageImageState.value.metas)
const messageImageIndex = computed(() => messageImageState.value.indexMap)
/** 非图片行传给 RoomMessageRow 的稳定空引用：图片列表更新时纯文字行不跟着重渲染 */
const EMPTY_PREVIEW_LIST: string[] = []
const EMPTY_PREVIEW_METAS: MessageImageMeta[] = []

/** 加载失败的礼物图片：退回纯文案，不再显示破图 */
const failedGiftImages = ref<Set<string>>(new Set())
function markGiftImageFailed(src: string) {
  if (!src || failedGiftImages.value.has(src))
    return
  failedGiftImages.value = new Set(failedGiftImages.value).add(src)
}

/**
 * 消息流展示派生（时间分隔 / 连续聚合 / 引用块配色）增量同步：
 * 按消息 id 维护缓存，追加消息只算新增行与边界，不再每条消息重扫 800 条整表。
 * 以 id 索引供模板查表，头部裁剪 / prepend 下标整体平移也不会串行。
 */
const messageDerived = shallowRef(createRoomMessageDerived())
watch(
  [messages, unreadIndex, selectedUserId],
  ([list, unreadIdx, userId]) => {
    messageDerived.value = syncRoomMessageDerived(list, messageDerived.value, {
      ownerId: userId,
      unreadIndex: unreadAnchor.value ? unreadIdx : -1,
    })
  },
  { immediate: true, flush: 'sync' },
)

/** 加载中文案：底部状态行与中部空态共用一份 */
const LOADING_TEXT = '正在加载房间消息…'

/**
 * 右栏状态文案：列表里还有旧消息时由底部小字提示加载/失败，不打断阅读；
 * 列表为空时状态交给中部空态卡片，底部不再重复（见 .main-foot 的 v-if）。
 */
const statusText = computed(() => {
  // 切换消息范围时旧消息仍在屏上、输入条也保持常驻：不要在这时插入底部加载行，
  // 否则 .main-foot 会突然多出一行高度，把输入框顶得跳一下。
  if (scopeReloading.value)
    return ''
  if (chatStatus.value === 'loading')
    return LOADING_TEXT
  if (chatStatus.value === 'error')
    return chatStatusText.value || '房间消息加载失败'
  if (roomSyncPending.value)
    return '实时消息可能有延迟，正在重新同步…'
  return ''
})

onMounted(() => {
  debugLog('rooms-page', 'Rooms 页面挂载，开始获取频道列表', { loggedIn: loggedIn.value })
  void load()
})
</script>

<template>
  <div class="page-root rooms-page" :class="{ 'is-paused': !pageVisible }">
    <!-- 未登录：共用登录引导卡（房间依赖账号关注关系） -->
    <LoginGate
      v-if="!loggedIn && !loading"
      color="var(--color-rooms)"
      :icon="ChatDotRound"
      title="登录后查看关注房间"
      description="房间列表来自口袋48账号的关注成员，登录后可查看 TA 们房间里的消息（文字 / 图片 / 语音 / 回复等）。"
      :points="roomGatePoints"
      action-label="去设置页登录"
      @login="router.push('/setting')"
    />

    <template v-else>
      <!-- 左栏：关注成员房间 -->
      <aside class="rooms-side">
        <header class="side-head">
          <span class="side-title-icon icon-tile" :style="{ '--tile-color': 'var(--color-rooms)' }">
            <el-icon :size="18"><ChatDotRound /></el-icon>
          </span>
          <div class="side-title-text">
            <h2 class="side-title">
              关注房间
            </h2>
            <el-tooltip :content="sideSummaryTooltip" placement="bottom-start" :show-after="200">
              <p class="side-sub ellipsis">
                {{ rooms.length }} 个房间<template v-if="liveCount">
                  · {{ liveCount }} 直播
                </template>
              </p>
            </el-tooltip>
          </div>
          <div class="side-head-actions">
            <!-- 一键已读：刷新左侧的紧凑图标钮；置灰态保留占位，不让刷新钮在有无未读间左右跳 -->
            <el-tooltip :content="markAllReadHint" placement="top">
              <span class="side-mark-all-wrap">
                <el-button
                  class="side-mark-all"
                  size="small"
                  circle
                  :loading="markAllReadBusy"
                  :disabled="markAllReadBusy || unreadRoomCount === 0"
                  :aria-label="markAllReadHint"
                  @click="onMarkAllRoomsRead"
                >
                  <MediaIcon v-if="!markAllReadBusy" name="checkDouble" :size="14" />
                </el-button>
              </span>
            </el-tooltip>
            <el-tooltip content="刷新列表与直播状态" placement="top">
              <el-button
                class="side-refresh"
                size="small"
                circle
                :loading="loading || liveRefreshing"
                @click="load(true)"
              >
                <el-icon v-if="!loading && !liveRefreshing">
                  <Refresh />
                </el-icon>
              </el-button>
            </el-tooltip>
          </div>
        </header>

        <!-- 房间 / 消息两栏切换：未读点分别在两个入口上（房间数 / 私信有无未读） -->
        <RoomsSectionSwitch active="rooms" />

        <p v-if="pocketFollowError" class="side-warn">
          口袋关注获取失败，暂时仅显示本地关注
        </p>

        <div v-if="loadError" class="side-error">
          <p>{{ loadError }}</p>
          <el-button size="small" @click="load()">
            重试
          </el-button>
        </div>

        <div v-else-if="rooms.length" class="room-list detail-scroll">
          <RoomListItem
            v-for="room in displayRooms"
            :key="room.userId"
            :room="room"
            :active="selectedRoom?.userId === room.userId"
            :paused="!pageVisible"
            @select="enterRoom(room.userId)"
            @dblclick="onRoomWrapDblClick(room, $event)"
            @contextmenu="onRoomContextMenu(room, $event)"
            @close-temp="closeTempRoom"
          />
          <!-- 筛选说明：未开通 / 已关闭的房间不进列表，但条数要可见 -->
          <p v-if="hiddenRoomCount" class="room-list-hidden">
            已隐藏 {{ hiddenRoomCount }} 个未开通 / 已关闭房间
          </p>
        </div>

        <div v-else-if="!loading" class="side-empty">
          <el-icon :size="30">
            <StarFilled />
          </el-icon>
          <template v-if="hiddenRoomCount">
            <p>关注的成员暂未开通房间</p>
            <p class="side-empty-hint">
              已过滤 {{ hiddenRoomCount }} 个未开通 / 已关闭的房间
            </p>
          </template>
          <template v-else>
            <p>还没有关注任何成员</p>
            <p class="side-empty-hint">
              在成员页点「关注」，或到设置页同步口袋关注
            </p>
          </template>
        </div>

        <div v-else class="side-loading">
          <el-icon class="is-loading" :size="22">
            <Refresh />
          </el-icon>
        </div>
      </aside>

      <!-- 右栏：房间消息 -->
      <main class="rooms-main">
        <template v-if="selectedRoom">
          <header class="main-head">
            <span class="main-avatar">
              <img v-if="selectedRoom.avatar" :src="selectedRoom.avatar" :alt="selectedRoom.nickname" referrerpolicy="no-referrer">
              <span v-else class="main-avatar-fallback">{{ selectedRoom.nickname.slice(0, 1) }}</span>
            </span>
            <div class="main-head-text">
              <div class="main-head-name-row">
                <h3 class="main-head-name">
                  {{ selectedRoom.nickname }}
                </h3>
                <span
                  v-if="selectedRoom.teamName"
                  class="room-team"
                  :style="Tools.colorVarStyle('--tb-color', selectedRoom.teamColor)"
                >{{ Tools.shortTeamName(selectedRoom.teamName) }}</span>
                <span v-if="selectedRoom.temporary" class="room-temp-tag">临时</span>
                <span v-if="selectedRoom.live" class="main-live-tag">直播中</span>
              </div>
              <p class="main-head-sub">
                {{ roomHeadSubtitle }}
              </p>
            </div>

            <!-- 频道切换（大房间 / 小房间）：放头部右侧，页签显示服务端真实频道名；
                 小房间未发现时也整条渲染（只剩大房间一个页签） -->
            <div
              v-if="roomTabs.length > 0"
              class="room-tabs"
              role="tablist"
              aria-label="房间频道"
            >
              <button
                v-for="tab in roomTabs"
                :key="tab.mode"
                type="button"
                role="tab"
                class="room-tab"
                :class="{ 'is-active': viewMode === tab.mode, 'is-closed': tab.closed }"
                :aria-selected="viewMode === tab.mode"
                :title="roomTabTitle(tab)"
                @click="onViewModeChange(tab.mode)"
              >
                <img
                  v-if="tabIconUrl(tab)"
                  class="room-tab-icon"
                  :src="tabIconUrl(tab)"
                  alt=""
                  referrerpolicy="no-referrer"
                  @error="markTabIconFailed(tab)"
                >
                <el-icon v-else class="room-tab-icon-fallback" :size="13">
                  <ChatDotRound />
                </el-icon>
                <span class="room-tab-name">{{ tab.name }}</span>
                <el-icon v-if="tab.locked" :size="12" class="room-tab-lock">
                  <Lock />
                </el-icon>
                <MediaIcon v-if="tab.closed" class="room-tab-closed" name="ban" :size="14" />
                <span v-if="tab.unread" class="unread-badge">{{ unreadText(tab.unread) }}</span>
              </button>
            </div>

            <!-- 置顶入口：右键菜单之外的可发现入口，落在头部右端。
                 左列的图钉是「已置顶」状态，这里是操作，同一枚图标串起两者；
                 带文字是因为纯图标没人认得出来（藏起来就等于没有入口） -->
            <button
              type="button"
              class="head-pin-btn"
              :class="{ 'is-on': selectedRoomPinned }"
              :title="selectedRoomPinned ? '取消置顶：不再排在左列最前' : '置顶：把该房间排到左列最前'"
              @click="onToggleRoomPin(selectedRoom.userId, 'header')"
            >
              <MediaIcon name="pushpinFilled" :size="13" />
              {{ selectedRoomPinned ? '已置顶' : '置顶' }}
            </button>
          </header>

          <!-- 右区双栏：左侧聊天流，右侧成员信息卡 + 相册 -->
          <div class="main-body">
            <section class="main-chat">
              <!-- 消息范围（只看房主 / 全部消息）：聊天区右上角。
                   与头部的频道页签分两层——频道是导航、范围是次级筛选，故用中性配色 -->
              <div v-if="showRoomMessages" class="chat-tools">
                <!-- 精华消息：房间顶部置顶条，展示最新一条精华；点击打开完整列表。
                     房间没有精华时整条不渲染，不占位、不留空壳 -->
                <button
                  v-if="!smallLocked && newestEssence"
                  type="button"
                  class="essence-bar"
                  :title="essenceBarTitle"
                  @click="essenceOpen = true"
                >
                  <span class="essence-tag">
                    <el-icon :size="11"><StarFilled /></el-icon>
                    精华
                  </span>
                  <span class="essence-bar-nick">{{ newestEssence.nick }}：</span>
                  <span class="essence-bar-text">{{ essenceSummary }}</span>
                  <span v-if="essenceMessages.length > 1" class="essence-bar-count">{{ essenceMessages.length }}</span>
                </button>
                <button
                  v-if="!smallLocked"
                  type="button"
                  class="date-jump-btn"
                  aria-label="按日期查看历史消息"
                  title="按日期查看历史消息"
                  @click="openDateDialog"
                >
                  <el-icon :size="12">
                    <Calendar />
                  </el-icon>
                  <span class="tool-label">按日期</span>
                </button>
                <!-- 消息字号：与设置页「内容与可见性」同一个配置项，就地可试。
                     popover 内容会 teleport 到 body，样式在文件末尾的非 scoped 块里 -->
                <el-popover
                  placement="bottom-end"
                  :width="168"
                  trigger="click"
                  popper-class="msg-font-popper"
                >
                  <template #reference>
                    <button
                      type="button"
                      class="font-btn"
                      :aria-label="`消息字号：${messageFontLabel}`"
                      :title="`消息字号：${messageFontLabel}，点击切换`"
                    >
                      <span class="font-btn-sample">Aa</span>
                      <span class="tool-label">{{ messageFontLabel }}</span>
                    </button>
                  </template>
                  <div class="msg-font-menu" role="radiogroup" aria-label="消息字号">
                    <button
                      v-for="tier in MESSAGE_FONT_TIERS"
                      :key="tier.value"
                      type="button"
                      role="radio"
                      class="msg-font-item"
                      :class="{ 'is-active': messageFontSize === tier.value }"
                      :aria-checked="messageFontSize === tier.value"
                      @click="pickMessageFont(tier.value)"
                    >
                      <span class="msg-font-sample" :style="{ fontSize: `${tier.px}px` }">Aa</span>
                      <span class="msg-font-name">{{ tier.label }}</span>
                      <span class="msg-font-px">{{ tier.px }}px</span>
                    </button>
                  </div>
                </el-popover>
                <div class="scope-tabs" role="tablist" aria-label="消息范围">
                  <button
                    type="button"
                    role="tab"
                    class="scope-tab"
                    :class="{ 'is-active': messageScope === 'member' }"
                    :aria-selected="messageScope === 'member'"
                    :disabled="scopeSwitchDisabled"
                    title="只看房主：仅显示房主 / 成员发言，不含粉丝留言；切换后重新拉取"
                    @click="messageScope = 'member'"
                  >
                    只看房主
                  </button>
                  <button
                    type="button"
                    role="tab"
                    class="scope-tab"
                    :class="{ 'is-active': messageScope === 'all' }"
                    :aria-selected="messageScope === 'all'"
                    :disabled="scopeSwitchDisabled"
                    title="全部消息：包含粉丝发言、回复与其他成员串门；切换后重新拉取"
                    @click="messageScope = 'all'"
                  >
                    全部消息
                  </button>
                </div>
              </div>

              <div
                v-if="messages.length && showRoomMessages"
                ref="listRef"
                class="msg-scroll detail-scroll"
                :style="{ '--arrive-flash': `${ARRIVE_FLASH_MS}ms`, '--collapse-lines': COLLAPSE_LINES }"
                @scroll="onListScroll"
                @play.capture="onListVideoPlay"
                @pause.capture="onListVideoPause"
                @ended.capture="onListVideoPause"
              >
                <div class="msg-more">
                  <span v-if="loadingMore" class="msg-more-text">
                    <el-icon class="is-loading"><Refresh /></el-icon>
                    正在加载更早的消息…
                  </span>
                  <span v-else-if="historyExhausted" class="msg-more-text">没有更早的消息了</span>
                </div>
                <!-- 聊天气泡卡片：只挂载可视窗口上下 OVERSCAN 内的行，其余高度由上下占位撑起 -->
                <div ref="rowsRef" class="msg-rows">
                  <div
                    v-if="windowRange.top > 0"
                    class="msg-vspacer"
                    :style="{ height: `${windowRange.top}px` }"
                    aria-hidden="true"
                  />
                  <RoomMessageRow
                    v-for="row in visibleRows"
                    :key="row.message.id"
                    :data-msg-id="row.message.id"
                    :message="row.message"
                    :divider="messageDerived.dividers.get(row.message.id) ?? ''"
                    :unread-text="unreadAnchor && unreadIndex === row.index ? unreadDividerText : ''"
                    :compact="messageDerived.compactIds.has(row.message.id)"
                    :arriving-ids="arrivingIds"
                    :is-owner="isRoomOwner(row.message)"
                    :quote-tone="messageDerived.quoteTones.get(row.message.id) ?? 'fan'"
                    :long-text="longTextIds.has(row.message.id)"
                    :clamped="isLongTextClamped(row.message.id)"
                    :preview-list="row.message.imageUrl ? messageImageUrls : EMPTY_PREVIEW_LIST"
                    :preview-index="row.message.imageUrl ? (messageImageIndex.get(row.message.id) ?? 0) : 0"
                    :preview-metas="row.message.imageUrl ? messageImageMetas : EMPTY_PREVIEW_METAS"
                    :live-on-air="row.message.kind === 'live' ? isSharedLiveOnAir(row.message.liveId) : null"
                    :gift-failed="row.message.giftImage ? failedGiftImages.has(row.message.giftImage) : false"
                    :set-anchor="setUnreadAnchorEl"
                    @menu="openMessageMenu"
                    @copy="copyPrimary"
                    @toggle-long="toggleLongText"
                    @media-load="onMediaLoad"
                    @gift-error="markGiftImageFailed"
                    @open-live="openSharedLive"
                    @open-share="openSharedWeb"
                  />
                  <div
                    v-if="windowRange.bottom > 0"
                    class="msg-vspacer"
                    :style="{ height: `${windowRange.bottom}px` }"
                    aria-hidden="true"
                  />
                </div>
              </div>

              <div v-else-if="showRoomMessages && chatStatus === 'error'" class="msg-empty">
                <el-icon :size="30">
                  <ChatDotRound />
                </el-icon>
                <p>
                  {{ smallPreviewMode ? '只读预览加载失败，可稍后重试或通过下方入房验证恢复' : (chatStatusText || '房间消息加载失败') }}
                </p>
                <p v-if="!smallPreviewMode" class="msg-empty-hint">
                  点击左侧房间可重试
                </p>
              </div>

              <div v-else-if="showRoomMessages" class="msg-empty">
                <el-icon :size="30">
                  <ChatDotRound />
                </el-icon>
                <template v-if="chatStatus === 'loading'">
                  <p>{{ smallPreviewMode ? '正在加载历史消息…' : LOADING_TEXT }}</p>
                </template>
                <template v-else-if="roomClosed">
                  <p>该房间已关闭</p>
                  <p class="msg-empty-hint">
                    房间关闭后不再有新消息
                  </p>
                </template>
                <template v-else>
                  <p>{{ smallPreviewMode ? '暂无可预览的历史消息' : '暂无消息' }}</p>
                  <p class="msg-empty-hint">
                    {{ smallPreviewMode ? '通过下方入房验证后，可继续接收实时消息并参与发言' : '成员在房间里发送的文字、图片、语音与回复会显示在这里' }}
                  </p>
                </template>
              </div>

              <!-- 小房间门禁层：门禁未通过时展示；只读预览时压缩为底部的一条入房验证栏 -->
              <div
                v-if="smallLocked"
                class="small-lock"
                :class="{ 'is-compact': smallPreviewMode }"
              >
                <div class="small-lock-card">
                  <span v-if="!smallPreviewMode" class="small-lock-badge">
                    <el-icon :size="18">
                      <Lock />
                    </el-icon>
                  </span>
                  <p class="small-lock-title">
                    「{{ smallChannelName || '小房间' }}」{{ smallGateNotice ? (smallPreviewMode ? '入房权限' : '需要权限') : (smallPreviewMode ? '入房暗号' : '需要暗号') }}
                  </p>
                  <div v-if="!smallPreviewMode && smallRoomPreview" class="small-lock-preview">
                    <span class="small-lock-preview-head">
                      <span class="small-lock-preview-tag">最新消息</span>
                      <span v-if="smallRoomPreview.starName" class="small-lock-preview-nick">{{ smallRoomPreview.starName }}</span>
                    </span>
                    <span class="small-lock-preview-text">{{ smallRoomPreview.text }}</span>
                  </div>
                  <template v-if="smallGateNotice">
                    <!-- 门槛原文是服务端对当前账号的判定（含刷新说明），原样转述，不自己编改写规则 -->
                    <blockquote v-if="smallGateNotice.message" class="small-lock-question">
                      {{ smallGateNotice.message }}
                    </blockquote>
                    <p class="small-lock-hint">
                      {{ smallGateHint }}
                    </p>
                  </template>
                  <template v-else>
                    <blockquote v-if="smallQuestion?.question" class="small-lock-question">
                      {{ smallQuestion.question }}
                    </blockquote>
                    <p v-else-if="smallQuestionLoading" class="small-lock-hint">
                      正在获取暗号问题…
                    </p>
                    <p v-else class="small-lock-hint">
                      未取到暗号问题，可直接输入暗号
                    </p>

                    <div class="small-lock-form">
                      <el-input
                        v-model="smallAnswer"
                        placeholder="输入暗号"
                        clearable
                        autofocus
                        :disabled="smallSubmitting"
                        @input="onSmallAnswerInput"
                        @keyup.enter="submitSmallAnswer"
                      />
                      <el-button
                        type="primary"
                        :loading="smallSubmitting"
                        @click="submitSmallAnswer"
                      >
                        进入
                      </el-button>
                    </div>

                    <p v-if="smallAnswerError" class="small-lock-error">
                      {{ smallAnswerError }}
                    </p>
                  </template>
                </div>
              </div>

              <!-- 发言输入条：房间就绪后常驻消息区底部。进房即订阅，未就绪时占位文案即状态 -->
              <div v-if="composerVisible" ref="composerRef" class="chat-composer">
                <div v-if="replyTarget" class="composer-reply">
                  <span class="composer-reply-name">回复 {{ replyTarget.senderName }}</span>
                  <span class="composer-reply-text">{{ replyTarget.text || '消息' }}</span>
                  <button
                    type="button"
                    class="composer-reply-close"
                    title="取消回复"
                    aria-label="取消回复"
                    @click="cancelReply"
                  >
                    <el-icon :size="12">
                      <Close />
                    </el-icon>
                  </button>
                </div>
                <div class="composer-row">
                  <button
                    v-if="canSendGift"
                    type="button"
                    class="composer-gift room-gift-toggle"
                    :class="{ 'is-on': giftOpen }"
                    :aria-expanded="giftOpen"
                    :title="giftOpen ? '收起礼物' : '送礼物'"
                    :aria-label="giftOpen ? '收起礼物' : '送礼物'"
                    @click="toggleGiftPanel"
                  >
                    <MediaIcon name="gift" />
                  </button>
                  <el-input
                    ref="draftInput"
                    v-model="draft"
                    class="composer-input"
                    :class="{ 'is-blocked': !!speakBlock }"
                    :placeholder="composerPlaceholder"
                    :readonly="!canSend"
                    maxlength="500"
                    clearable
                    @click="onComposerClick"
                    @keyup.enter="onDraftEnter"
                  >
                    <!-- 禁言状态合并进输入框：即使草稿仍占着 placeholder，左侧标记也能持续说明原因 -->
                    <template #prefix>
                      <span v-if="composerMuted" class="composer-muted-mark">
                        <el-icon :size="12">
                          <Lock />
                        </el-icon>
                        全员禁言
                      </span>
                    </template>
                  </el-input>
                  <button
                    v-if="showQChatRetry"
                    type="button"
                    class="composer-retry"
                    :disabled="qchatRetryBusy"
                    :title="qchatRetryBusy ? '正在重新连接房间' : '连接未就绪，点击重试连接'"
                    :aria-label="qchatRetryBusy ? '正在重新连接房间' : '重试连接'"
                    @click="onRetryQChat"
                  >
                    <el-icon :size="15" :class="{ 'is-loading': qchatRetryBusy }">
                      <Refresh />
                    </el-icon>
                  </button>
                  <el-button
                    class="composer-send"
                    type="primary"
                    round
                    :loading="sendBusy"
                    :disabled="!composerUsable"
                    :title="sendButtonHint"
                    @click="onSendClick('button')"
                  >
                    {{ sendButtonLabel }}
                  </el-button>
                </div>
              </div>

              <!-- 房间送礼面板：复用直播礼物面板的交互，但按 room/info 的房主与 sendGift 权限独立加载 -->
              <div
                v-if="giftOpen && currentChannelId && (canSendGift || giftPanel?.hasOrder)"
                class="room-gift-layer"
                :style="roomGiftLayerStyle"
              >
                <LiveGiftPanel
                  ref="giftPanel"
                  kind="room"
                  :channel-id="currentChannelId"
                  :account="giftAccount"
                  :can-send="canSendGift"
                  :nickname="pocketAuthState.nickname || pocketAuthState.mobileMasked || pocketAuthState.userId"
                  @close="giftOpen = false"
                />
              </div>

              <!-- 列表里有内容时状态贴底提示；列表为空时中部空态已承担展示，避免同一句出现两次 -->
              <footer v-if="statusText && messages.length" class="main-foot">
                {{ statusText }}
              </footer>

              <!-- 进房遗留未读的跳转浮标：贴底且分割线不在视口内才出现，点它滚到那里。
                   与下面的「新消息」浮标互斥（一个只在贴底、一个只在离开底部时出现） -->
              <Transition name="msg-float">
                <button
                  v-if="atBottom && unreadAnchor && unreadIndex >= 0 && !unreadJumped && !unreadAnchorVisible"
                  type="button"
                  class="new-msg-float new-msg-float--up"
                  :style="newMsgFloatStyle"
                  title="跳到未读消息的起点"
                  @click="jumpToUnread"
                >
                  <el-icon :size="12">
                    <ArrowRight />
                  </el-icon>
                  {{ unreadShownLabel }} 条未读
                </button>
              </Transition>

              <!-- 上翻历史时收到新消息的浮标：点击回底（贴在输入条上方，见 newMsgFloatStyle） -->
              <Transition name="msg-float">
                <button
                  v-if="newCount > 0 && !atBottom"
                  type="button"
                  class="new-msg-float"
                  :style="newMsgFloatStyle"
                  title="回到最新消息"
                  @click="scrollToBottom(true)"
                >
                  <el-icon :size="12">
                    <ArrowRight />
                  </el-icon>
                  {{ newCount }} 条新消息
                </button>
              </Transition>
            </section>

            <aside class="rooms-aside detail-scroll">
              <RoomChannelCard
                v-if="selectedServerMeta || channelMetaLoading"
                :server="selectedServerMeta"
                :loading="channelMetaLoading && !selectedServerMeta"
              />
              <RoomProfileCard
                :user-id="selectedRoom.userId"
                :nickname="selectedRoom.nickname"
                :avatar="selectedRoom.avatar"
                :team-name="selectedRoom.teamName"
                :team-color="selectedRoom.teamColor"
                :live="selectedRoom.live"
                :pocket-followed="selectedPocketFollowed"
                :local-followed="selectedLocalFollowed"
                :pocket-follow-busy="pocketFollowBusy"
                :local-follow-busy="localFollowBusy"
                :pocket-unavailable="!!pocketFollowError"
                :official="selectedRoomOfficial"
                @toggle-pocket-follow="togglePocketFollow"
                @toggle-local-follow="toggleLocalFollow"
                @open-fanpai="fanpaiOpen = true"
                @open-detail="openMemberDetail(selectedRoom.userId, 'room')"
              />
              <RoomAlbum :messages="messages" :owner-name="selectedRoom?.nickname ?? ''" />
            </aside>
          </div>

          <!-- 发翻牌：入口在资料卡（仅口袋已关注的非官方成员），校验与提交都在主进程兜底 -->
          <FanpaiComposer
            v-if="selectedRoom && !selectedRoomOfficial"
            v-model="fanpaiOpen"
            :member-id="String(selectedRoom.userId)"
            :member-name="selectedRoom.nickname"
            @sent="load()"
          />

          <!-- 成员完整资料：与成员页 / 直播页共用同一张详情卡（点资料卡头像或昵称打开） -->
          <MemberDetailCard
            :member="selectedMember"
            :blocked="detailBlocked"
            :followed="detailFollowed"
            @close="closeMemberDetail"
            @toggle-block="toggleBlockMember"
            @toggle-follow="toggleFollowMember"
          />

          <!-- 精华消息弹层：完整列表（数据与翻页在 use-pocket-rooms，展示收在组件内） -->
          <RoomEssenceDialog
            v-model="essenceOpen"
            :room-name="selectedRoom?.nickname ?? ''"
            :owner-user-id="selectedRoom?.userId"
            :messages="essenceMessages"
            :loading="essenceLoading"
            :exhausted="essenceExhausted"
            @load-more="loadMoreEssence"
          />

          <!-- 按日期查看弹层：独立只读轨道，不进主消息流、不碰已读与轮询 -->
          <RoomDateDialog
            v-model="dateOpen"
            :channel="dateTarget.channel"
            :scope="messageScope"
            :room-name="selectedRoom?.nickname ?? ''"
            :owner-user-id="selectedRoom?.userId"
            :archive-start="roomArchiveStart"
            :empty-reason="dateTarget.missing ? '该房间已关闭，暂未取到关闭前的留言频道' : ''"
          />
        </template>

        <div v-else class="main-placeholder">
          <el-icon :size="34">
            <ChatDotRound />
          </el-icon>
          <p>从左侧选择一位关注的成员</p>
          <p class="main-placeholder-hint">
            查看 TA 的房间，浏览成员们发送的消息
          </p>
        </div>
      </main>
    </template>

    <!-- 右键菜单（Teleport 到 body，定位在光标处）：目标为消息或左列房间条目，
         动作按 menu.target.kind 分发；两类共用一个状态，同时只会有一个 -->
    <RoomMessageMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="menuItems"
      @pick="onMenuPick"
      @close="closeMenu"
    />
  </div>
</template>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

/* ===== 页内复用骨架（%placeholder，不出本样式块）=====
 * 本页多处重复的造型收在这里：改一处即整页同步。颜色/尺寸等差异留给使用处，
 * 只抽「形状 + 过渡」这一层。若未来其它页面也要同款，再升级为 app.scss 公共类 */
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

%empty-block {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
}

%pill-tab {
  padding: fluid(3px, 4px) 12px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;
}

/* 软标签：队伍徽标 / 本地 / 临时 / 已关闭四个状态标记共用，色相由 --tag-color 给出 */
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

/* 分段控件外壳：消息范围页签与频道页签共用 */
%segmented {
  display: flex;
  flex: none;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-pill);
  background: var(--el-fill-color-light);
}

/* 双栏骨架：左栏固定宽度，右栏自适应；整页不滚动，两栏各自滚（给 Dock 留底部空间）。
 * box-sizing 必须显式声明：项目没有全局 border-box 重置，.page-root 的 height:100%
 * 若按 content-box 把上下内边距算到外面，整页会高出视口，滚动被甩给 .app-content */
.rooms-page {
  display: flex;
  box-sizing: border-box;
  gap: fluid(10px, 14px);
  /* 本页无左上浮动 tab 栏，顶部内边距不走 --page-pad（那含 64px tab 预留） */
  padding: fluid(10px, 14px) 14px var(--dock-reserve);
  overflow: hidden;
}

/* ===== 左栏：关注房间列表 ===== */
.rooms-side {
  display: flex;
  flex: none;
  flex-direction: column;
  /* 窗口 ≥1000 时稳定 300；更窄时按 30vw 收，最低 240，把余量让给消息流 */
  width: clamp(240px, 30vw, 300px);
  min-height: 0;
  border-radius: var(--radius-card);
  background: var(--glass-fill);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  backdrop-filter: var(--glass-blur);
}

.side-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: fluid(10px, 14px) 14px fluid(8px, 10px);

  .side-title-icon {
    width: 34px;
    height: 34px;

    .el-icon {
      font-size: 18px;
    }
  }
}

.side-title-text {
  flex: 1;
  min-width: 0;
}

.side-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--el-text-color-primary);
}

.room-list-hidden {
  margin: 8px 8px 2px;
  font-size: 11px;
  line-height: 1.5;
  text-align: center;
  color: var(--el-text-color-placeholder);
}

.side-sub {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.4;
  color: var(--el-text-color-secondary);
}

/* 左列头部的操作组（全部已读 + 刷新）：组内 4px，不再吃 header 的 10px gap，
   240px 最窄宽度下仍给标题 / 副标题留余量 */
.side-head-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.side-mark-all-wrap {
  display: inline-flex;
}

.side-warn {
  margin: 0 14px 8px;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-color-warning);
  background: color-mix(in srgb, var(--el-color-warning) 10%, transparent);
}

.side-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  margin: 14px;
  padding: 18px 12px;
  border-radius: 12px;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);

  p {
    margin: 0;
  }
}

.room-list {
  flex: 1;
  box-sizing: border-box;
  min-height: 0;
  padding: 0 8px 12px;
}

/* 右栏头部仍需复用的状态标签（左列条目样式在 RoomListItem.vue） */
.room-team {
  @extend %soft-tag;

  --tag-color: var(--tb-color, var(--brand-primary));
  box-shadow: none;
}

.room-temp-tag {
  @extend %soft-tag;

  --tag-color: var(--color-rooms);
}

.side-empty,
.side-loading {
  @extend %empty-block;

  gap: 8px;
  padding: 24px 16px;
  color: var(--el-text-color-placeholder);

  p {
    margin: 0;
    font-size: 13px;
  }
}

/* 三处空态的次级提示行（精华弹层的同款规格收在其组件内） */
.side-empty-hint,
.msg-empty-hint,
.main-placeholder-hint {
  font-size: 11px;
  line-height: 1.6;
  color: var(--el-text-color-placeholder);
}

/* ===== 右栏：房间消息 ===== */
.rooms-main {
  /* 聊天列的水平内距：头部 / 工具条 / 消息区 / 输入条共用，
   * 分开写会让头像与气泡左边缘在改档后错开 */
  --chat-pad-x: #{fluid(13px, 16px)};

  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: var(--radius-card);
  background: var(--glass-fill);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  backdrop-filter: var(--glass-blur);
}

.main-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: fluid(8px, 12px);
  padding: fluid(8px, 14px) var(--chat-pad-x);
  border-bottom: 1px solid var(--el-border-color-lighter);
}

/* 头部置顶按钮：右键菜单之外的可发现入口。
 * 未置顶是中性底（提示可操作），置顶后转房间青 + 淡底 + 细描边，与左列图钉标记同一观感。
 * min-width 固定「置顶 / 已置顶」两态的宽度，切换时不推动左侧页签 */
.head-pin-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 74px;
  padding: fluid(3px, 4px) 10px;
  border: none;
  border-radius: 8px;
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-light);
  /* 暗色主题下填充与页底差得少，靠一圈内描边把按钮边界交代清楚 */
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 10%, transparent);
  }

  &.is-on {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 14%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 30%, transparent);
  }
}

/* 消息范围切换（只看房主 / 全部消息）：聊天区右上角，中性配色。
 * 与头部频道页签（房间青）分两层——这里是次级筛选，不抢导航的视觉权重 */
.chat-tools {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: fluid(8px, 12px);
  padding: fluid(6px, 10px) var(--chat-pad-x) 0;
}

/* 只有精华条让位：右侧两个控件定宽不压缩，否则窄栏里按钮会被挤到文字逐字换行
 * （<button> 的 min-width 是 auto，中文没有断词点，压缩后每行只剩一个字） */

/* 顶部精华条：房间置顶精华消息的入口，展示最新一条。
 * 与右侧消息范围同一行——两者都是消息区的次级控件，不额外占一行高度。
 * 整条可点，正文单行省略；没有精华时整条不渲染（见模板 v-if） */
.essence-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
  max-width: min(520px, 66%);
  /* 独占左侧，把消息范围推到右边；无精华条时 scope-tabs 仍靠右（justify-content） */
  margin-right: auto;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-regular);
  background: color-mix(in srgb, var(--color-follow) 14%, transparent);
  cursor: pointer;
  transition: background-color 0.15s ease;

  &:hover {
    background: color-mix(in srgb, var(--color-follow) 24%, transparent);
  }
}

.essence-tag {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  font-weight: 600;
  /* 鎏金在浅底上对比不足，压深后才可读（与礼物金 / 总选金字同一套处理） */
  color: color-mix(in srgb, var(--color-follow) 62%, #000);
}

/* 昵称可压缩并省略：栏窄时先牺牲它，正文与标签仍完整 */
.essence-bar-nick {
  flex: 0 1 auto;
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-text {
  overflow: hidden;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.essence-bar-count {
  flex: none;
  padding: 0 5px;
  border-radius: var(--radius-xs);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-secondary);
  background: color-mix(in srgb, var(--el-bg-color) 70%, transparent);
}

.scope-tabs {
  @extend %segmented;
}

.scope-tab {
  @extend %pill-tab;

  flex: none;
  white-space: nowrap;

  &:hover {
    color: var(--el-text-color-primary);
  }

  &.is-active {
    font-weight: 600;
    color: var(--el-text-color-primary);
    background: var(--el-bg-color);
    box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }
}

/* 按日期查看入口：与消息范围同一行的次级控件，用浅底与范围页签区分 */
.date-jump-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

/* 消息字号入口：与「按日期」同一套药丸，左侧的 Aa 样例字跟随当前档位 */
.font-btn {
  @extend %pill-tab;

  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  background: var(--el-fill-color-light);

  &:hover {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

.font-btn-sample {
  font-size: var(--msg-font-sm);
  font-weight: 600;
  line-height: 1;
}

/* 工具条两段降级：先收按钮，再收精华条 —— 两件事不同时发生，否则窄窗一眼看去全是残骸。
 * 阈值按列宽量出：文字版按钮约 350、图标版约 265；精华条完整约 262 */
@container (max-width: 620px) {
  .tool-label {
    display: none;
  }

  /* 只有图标时左右内距不必留 12px：省下的 8px 全给精华条 */
  .date-jump-btn,
  .font-btn {
    padding: 3px 8px;
  }
}

@container (max-width: 520px) {
  /* 昵称与正文让位，只留「精华 + 计数」：悬停 title 里有全文（见 essenceBarTitle） */
  .essence-bar-nick,
  .essence-bar-text {
    display: none;
  }
}

.main-avatar {
  flex: none;
  width: fluid(38px, 44px);
  height: fluid(38px, 44px);

  img {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    object-fit: cover;
    background: var(--el-fill-color-light);
  }
}

.main-avatar-fallback {
  @extend %brand-avatar;

  width: 100%;
  height: 100%;
  font-size: 17px;
}

.main-head-text {
  flex: 1;
  min-width: 0;
}

.main-head-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.main-head-name {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.main-live-tag {
  @extend %mini-pill;

  padding: 0 7px;
  line-height: 17px;
  color: #fff;
  background: var(--color-lives);
}

.main-head-sub {
  margin: fluid(2px, 3px) 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* 右区双栏：左聊天流自适应，右侧信息栏固定宽；各自滚动 */
.main-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.main-chat {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  /* 工具条按「列宽」而非「窗口宽」降级：右侧信息栏在 960px 出进，两者不是一条线。
   * layout containment 会让这里成为 absolute 的包含块，列内浮层需 Teleport 到 body */
  container-type: inline-size;
}

/* 房间礼物浮层：铺满聊天列作为面板的定位容器（面板相对它贴左下、在输入条上方展开），不拦截空白处点击。
 * 面板自身的尺寸与浅色房间主题令牌都在 LiveGiftPanel 的 room 变体内，这里只负责位置；
 * 底边避让量由输入条实测高度写入 --dm-compose-clearance，面板始终悬在输入条上方。 */
.room-gift-layer {
  position: absolute;
  inset: 0;
  z-index: 33;
  pointer-events: none;

  :deep(.gift-panel) {
    pointer-events: auto;
  }
}

/* 频道页签（大房间 / 小房间）：落在头部右侧，显示服务端真实频道名。
 * 强调色用房间主题青（页面里所有房间语义都用它），不用品牌紫——
 * 这一条正是「我在哪个频道」最需要一眼看清的地方；未读走全局 .unread-badge。
 * 频道名与房间名都不做长度截断（不省略号），窄窗口时头部允许换行 */
.rooms-main .main-head {
  flex-wrap: wrap;
}

.rooms-main .main-head-name-row {
  flex-wrap: wrap;
  row-gap: 4px;
}

.rooms-main .main-head-name,
.rooms-main .main-head-sub {
  overflow: visible;
  white-space: normal;
  text-overflow: clip;
  overflow-wrap: anywhere;
}

.rooms-main .main-head-name {
  line-height: 1.35;
}

.rooms-main .main-head-sub {
  line-height: 1.4;
}

.room-tabs {
  @extend %segmented;

  flex-wrap: wrap;
  max-width: 100%;
  margin-left: auto;
}

.room-tab {
  @extend %pill-tab;

  display: inline-flex;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  gap: 4px;

  &:hover {
    color: var(--color-rooms);
  }

  &.is-active {
    font-weight: 600;
    color: #fff;
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-rooms) 74%, #fff), var(--color-rooms));
    box-shadow: 0 3px 10px -4px color-mix(in srgb, var(--color-rooms) 60%, transparent);
  }

  .unread-badge {
    flex: none;
  }
}

.room-tab-icon,
.room-tab-icon-fallback {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 4px;
}

.room-tab-icon {
  object-fit: cover;
}

.room-tab-icon-fallback {
  color: var(--color-rooms);
  opacity: 0.8;
}

.room-tab.is-active .room-tab-icon-fallback {
  color: inherit;
  opacity: 0.92;
}

/* 锁：这是「进去要暗号」的状态信息，非选中态用暖色提示；选中态跟白字站稳对比 */
.room-tab-lock {
  flex: none;
  color: var(--el-color-warning);
}

.room-tab.is-active .room-tab-lock {
  color: inherit;
}

.room-tab.is-closed .room-tab-name {
  opacity: 0.6;
}

/* 关闭标记：禁止/不可用图标（圆圈斜杠），避免与关闭按钮的叉号混淆；title 里有「已关闭」说明 */
.room-tab-closed {
  flex: none;
  color: var(--el-text-color-regular);
}

.room-tab.is-active .room-tab-closed {
  color: inherit;
}

/* 频道名完整展示，窄窗口允许换行而非横向溢出 */
.room-tab-name {
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: left;
}

/* 小房间暗号锁定层：盖住消息区，不展示任何消息内容。
 * 卡片自成一块「门牌」：徽标 → 标题 → 成员出的题（引用块）→ 输入行 → 兜底提示。
 * 题目是成员手写的原话，用引用块而非正文呈现，避免与界面自己的措辞混作一类。 */
.small-lock {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.small-lock-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: min(340px, 100%);
  padding: 26px 22px 22px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-lg);
  background: var(--el-bg-color);
  box-shadow: 0 8px 28px rgb(0 0 0 / 6%);
  text-align: center;
}

/* 徽标用暖色：语义是「需要确认」而非错误，同时不跟页面导航的房间青抢权重 */
.small-lock-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
}

.small-lock-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--el-text-color-primary);
}

/* 成员出的题：左竖线 + 底色的引用块，一眼分辨「这是别人写的」。
 * 这是用户唯一需要读懂的内容，用正文主色，不用降级灰 */
.small-lock-question {
  box-sizing: border-box;
  width: 100%;
  margin: 0;
  padding: 9px 12px;
  border-left: 3px solid var(--el-color-warning-light-3);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--el-text-color-primary);
  background: var(--el-fill-color-light);
  text-align: left;
  overflow-wrap: anywhere;
}

/* 小房间最新一条消息预览：即使未解锁也可展示（来自主进程 lastMsgList 镜像），只做线索不给全文 */
.small-lock-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-lighter);
  text-align: left;
}

.small-lock-preview-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.4;
}

.small-lock-preview-tag {
  flex: none;
  color: var(--color-rooms);
  font-weight: 600;
}

.small-lock-preview-nick {
  overflow: hidden;
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.small-lock-preview-text {
  display: -webkit-box;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.small-lock-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-placeholder);
  overflow-wrap: anywhere;
}

.small-lock-form {
  display: flex;
  gap: 8px;
  width: 100%;

  .el-input {
    flex: 1;
  }
}

.small-lock-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
}

/* 只读预览态：门禁层收成消息区下方的一条验证栏，保留题面 / 输入框 */
.small-lock.is-compact {
  flex: none;
  align-items: stretch;
  padding: 8px 12px;
  border-top: 1px solid var(--el-border-color-lighter);
  background: var(--el-bg-color);
}

.small-lock.is-compact .small-lock-card {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  width: 100%;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  box-shadow: none;
  text-align: left;
}

.small-lock.is-compact .small-lock-title {
  flex: none;
  font-size: 12px;
}

.small-lock.is-compact .small-lock-question,
.small-lock.is-compact .small-lock-hint {
  flex: 1 1 100%;
  margin: 0;
  font-size: 12px;
}

.small-lock.is-compact .small-lock-form {
  flex: 1 1 240px;
  width: auto;
  min-width: 200px;
}

.small-lock.is-compact .small-lock-error {
  flex: 1 1 100%;
}

.rooms-aside {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  /* 信息栏随窗口收：系数 = 基准 264 / 1400，1400 及更宽逐像素等于原值，
   * 更窄时先让出宽度给聊天区（相册三列等比变窄），下限 200 保证资料卡可读 */
  width: clamp(200px, 18.86vw, 264px);
  padding: 12px;
  overflow-y: auto;
  border-left: 1px solid var(--el-border-color-lighter);
}

/* 窗口不够宽时收起右侧信息栏（资料卡 + 相册），把宽度让给聊天区：
 * 固定占用 = 页面左右内距 28 + 列表 300 + 间距 14 + 信息栏 200–264，约 542–606px，
 * 低于 960px 时聊天区余量不足以舒展气泡，宁可失去信息栏也不压缩消息可读性。
 * 信息是「有更好」，相册与资料在成员页另有入口，隐藏不损失关键路径 */
@media (max-width: 960px) {
  .rooms-aside {
    display: none;
  }

  /* 窄窗才收水平留白；垂直分量归密度档，两条轴各改各的 */
  .rooms-page,
  .side-head {
    padding-inline: 10px;
  }


  /* 聊天列比设置页 / 列表页更挤：右栏资料卡与相册已收起，左列还要保住条目宽度 */
  .rooms-main {
    --chat-pad-x: 12px;
  }
}

.msg-scroll {
  flex: 1;
  box-sizing: border-box;
  min-height: 0;
  padding: fluid(8px, 12px) var(--chat-pad-x);
  /* 虚拟列表自己补偿视口上方行的高度变化，禁掉浏览器自带的滚动锚定，避免双重补偿 */
  overflow-anchor: none;

  /* 消息列圆角表：整列只分「大 / 小」两档 + 指向头像的收角，改这一处即整列同步。
   * --msg-radius-inner 是「大档 − 内距」的同心内角（直播卡在气泡内含 4px 内距），
   * 内部盒在收角那一侧沿用收角，否则会从外角后露出底衬缺口；
   * 媒体块（图片 / 视频 / 语音条）不带收角——它们不是「说话」 */
  --msg-radius: 14px;
  --msg-radius-sm: 6px;
  --msg-radius-inner: calc(var(--msg-radius) - 4px);

  /* 礼物金：底色保持淡金，文字压深一半 —— 原 #ffd479 / #e8b84b 是深底弹幕沿用的亮金，
   * 叠在浅色底上只有 1.4:1 / 1.9:1，粉丝送礼的昵称与正文基本读不出来 */
  --msg-gift-ink: color-mix(in srgb, var(--el-color-warning) 50%, #000);
  /* 回复类正文：正文色与次级灰的中点，比成员原创弱一档，但仍过 AA（约 4.5:1） */
  --msg-reply-ink: color-mix(in srgb, var(--el-text-color-regular) 62%, var(--el-text-color-secondary));
  /* 到达高亮时长由页面按 ARRIVE_FLASH_MS 注入：动画与类的移除同一节拍 */
  --arrive-flash: 1200ms;
}

.msg-rows {
  width: 100%;
}

/* 虚拟列表上下占位：撑起未挂载行的滚动高度，不参与事件与布局绘制 */
.msg-vspacer {
  width: 100%;
  pointer-events: none;
}

/* 加载更早历史：贴在消息流顶部的状态行（滚动到顶自动触发，不再有按钮） */
/* 顶部占位条定高：空闲/加载中/到头布局恒定，贴顶视口不因 spinner 出入被推下抖动 */
.msg-more {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 28px;
}

.msg-more-text {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--msg-font-sm);
  color: var(--el-text-color-placeholder);
}

/* 上翻历史时收到新消息的浮标：悬在聊天区右下角 */
.new-msg-float {
  position: absolute;
  right: 16px;
  bottom: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 13px;
  border: none;
  border-radius: var(--radius-pill);
  font-size: var(--msg-font-sm);
  font-weight: 500;
  color: #fff;
  background: var(--gradient-brand);
  box-shadow: 0 3px 10px -3px rgba(var(--brand-rgb), 0.34);
  cursor: pointer;

  .el-icon {
    transform: rotate(90deg);
  }

  &:hover {
    opacity: 0.9;
  }
}

/* 未读浮标指向分割线（向上）：与上面同款 ArrowRight，反向旋转。
 * 同特异度，必须定义在 .new-msg-float 之后才生效 */
.new-msg-float--up .el-icon {
  transform: rotate(-90deg);
}

/* 浮标出入场：与 BackTopButton 同款的下沉淡入淡出；reduced-motion 下瞬切 */
.msg-float-enter-active,
.msg-float-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.2s ease;
}

.msg-float-enter-from,
.msg-float-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

@media (prefers-reduced-motion: reduce) {
  .msg-float-enter-active,
  .msg-float-leave-active {
    transition: none;
  }
}

.msg-empty,
.main-placeholder {
  @extend %empty-block;

  gap: 8px;
  color: var(--el-text-color-placeholder);

  p {
    margin: 0;
    font-size: 13px;
  }
}

.main-foot {
  flex: none;
  padding: 8px var(--chat-pad-x) calc(8px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

/* 发言输入条：房间就绪后常驻消息区底部（与 .main-foot 互斥出现：后者只在加载/错误态）。
 * 禁用态不置灰整条——占位文案即连接状态（正在连接 / 重连中 / 未连接原因），
 * 用户要能看到「为什么发不了」，而不是面对一个灰掉的输入框猜原因 */
.chat-composer {
  flex: none;
  padding: fluid(8px, 10px) var(--chat-pad-x) calc(fluid(8px, 10px) + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--el-border-color-lighter);
}

/* 回复态摘要：被回复者昵称 + 内容一行省略，取消钮靠右 */
.composer-reply {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding: 4px 8px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  background: var(--el-fill-color-lighter);
}

.composer-reply-name {
  flex: none;
  font-weight: 600;
  /* 房间语义色（与页签 / 图标同一支），不用品牌紫 */
  color: var(--color-rooms);
}

.composer-reply-text {
  overflow: hidden;
  min-width: 0;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--el-text-color-secondary);
}

.composer-reply-close {
  display: inline-flex;
  flex: none;
  align-items: center;
  margin-left: auto;
  padding: 2px;
  border: none;
  border-radius: var(--radius-xs);
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--el-text-color-primary);
    background: var(--el-fill-color);
  }
}

/* 阻断态与输入框合并：锁定标记常驻在输入框内，警告色只落在这一处 */
.composer-input.is-blocked :deep(.el-input__wrapper) {
  background: var(--el-color-warning-light-9);
  box-shadow: 0 0 0 1px var(--el-color-warning-light-5) inset;
}

.composer-input.is-blocked :deep(.el-input__inner),
.composer-input.is-blocked :deep(.el-input__inner::placeholder) {
  color: var(--el-color-warning-dark-2);
}

.composer-muted-mark {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  margin-right: 6px;
  padding-right: 8px;
  border-right: 1px solid var(--el-color-warning-light-5);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--el-color-warning-dark-2);
}

.composer-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.composer-gift {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color-blank);
  font-size: 17px;
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    color: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
    border-color: color-mix(in srgb, var(--color-gifts) 42%, transparent);
    background: color-mix(in srgb, var(--color-gifts) 10%, transparent);
  }

  &.is-on {
    color: #fff;
    border-color: var(--color-gifts);
    background: var(--color-gifts);
    box-shadow: 0 2px 6px -2px color-mix(in srgb, var(--color-gifts) 55%, transparent);
  }
}

/* 重试连接：独立于发送钮的圆形图标按钮，高度与礼物钮一致，不改变输入条高度 */
.composer-retry {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 50%;
  color: var(--color-rooms);
  background: var(--el-fill-color-blank);
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--color-rooms) 45%, transparent);
    background: color-mix(in srgb, var(--color-rooms) 10%, transparent);
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: default;
  }
}

/* 发送钮定宽：文案在「发送 / 发送中 / 冷却倒数」之间切换，宽度跳变会抖 */
.composer-send {
  flex: none;
  min-width: 64px;
}
</style>

<style lang="scss">
/* 消息字号弹层：内容由 el-popover teleport 到 body，scoped 规则够不着，故放非 scoped 块。
   每档的 Aa 直接按该档 px 渲染，点之前就能看出差别 */
.msg-font-popper.el-popover.el-popper {
  padding: 6px;
}

.msg-font-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.msg-font-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--radius-xs);
  font-family: inherit;
  font-size: var(--msg-font-2xs);
  color: var(--el-text-color-regular);
  text-align: left;
  background: none;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-active {
    color: var(--color-rooms);
    background: color-mix(in srgb, var(--color-rooms) 12%, transparent);
  }
}

/* 样例字：固定列宽让三档的文字起始对齐，字重拉开一眼可辨 */
.msg-font-sample {
  flex: none;
  width: 26px;
  font-weight: 600;
  line-height: 1.3;
}

.msg-font-name {
  flex: 1;
}

.msg-font-px {
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

/* 弹层里的样例字不受当前档位影响：它们要展示的是「选了会变成多大」 */
.msg-font-item.is-active .msg-font-px {
  color: inherit;
}
</style>
