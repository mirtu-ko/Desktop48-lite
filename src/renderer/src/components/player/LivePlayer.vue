<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 全屏态在 onMounted 里用 syncFullscreen() 同步（窗口全屏），勿改回元素全屏。
 * - 弹幕开关只管气泡层显隐；房间 QChat 连接由 use-pocket-rooms 进房即订阅，不在此处。
 */
import type { BilibiliRoomHint } from '@common/bilibili-rooms'
import type { LiveRecoverySource } from '@renderer/composables/live/use-live-recovery'
import type { LiveResultView } from '@renderer/services/live-result'
import type { LiveAnnouncement, PocketCohostUser, PocketRankUser } from '@renderer/utils/pocket-chat-message'
import type { PropType } from 'vue'
import { formatBilibiliQnLabel } from '@common/bilibili-rooms'
import { POCKET_DANMAKU_MAX_LENGTH } from '@common/live-danmaku'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useLiveDanmakuCompose } from '@renderer/composables/live/use-live-danmaku-compose'
import { useLiveRecovery } from '@renderer/composables/live/use-live-recovery'
import { useBilibiliRoom } from '@renderer/composables/use-bilibili-room'
import { useDanmakuLayer } from '@renderer/composables/use-danmaku-layer'
import { useLiveDanmaku } from '@renderer/composables/use-live-danmaku'
import { useLivePanelExpansion, useLivePanelVisibility } from '@renderer/composables/use-live-panel-visibility'
import { useLivePlayer } from '@renderer/composables/use-live-player'
import { useLiveSession } from '@renderer/composables/use-live-session'
import useMediaDownload from '@renderer/composables/use-media-download'
import { useMediaShortcuts } from '@renderer/composables/use-media-shortcuts'
import { useOnlinePoll } from '@renderer/composables/use-online-poll'
import { usePlayerControlsVisibility } from '@renderer/composables/use-player-controls-visibility'
import { useSleepBlocker } from '@renderer/composables/use-sleep-blocker'
import { useVideoRotation } from '@renderer/composables/use-video-rotation'
import EventBus from '@renderer/services/event-bus'
import { loadLiveResult } from '@renderer/services/live-result'
import { danmakuDisplay, ensureDanmakuDisplay } from '@renderer/stores/danmaku-display'
import { danmakuPlacement, ensureDanmakuPlacement, setDanmakuPlacement } from '@renderer/stores/danmaku-placement'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { pocketAccountKey, pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { isLiveEndedMessage, isLiveRemovedMessage, resolveRecordSourceUrl } from '@renderer/utils/live-stream'
import { startPerfSampler } from '@renderer/utils/perf-sampler'
import { flushPlayDuration, markPlayDurationStarted } from '@renderer/utils/play-duration'
import { formatMediaTime } from '@renderer/utils/time-format'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { formatViewNum } from '@renderer/utils/view-num'

import { useDocumentVisibility, useEventListener, useIntervalFn } from '@vueuse/core'

import { ElMessage } from 'element-plus'
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import LiveDanmakuStream from './LiveDanmakuStream.vue'
import LiveEntryEffectBanner from './LiveEntryEffectBanner.vue'
import LiveGiftEffectOverlay from './LiveGiftEffectOverlay.vue'
import LiveGiftPanel from './LiveGiftPanel.vue'
import MiniControls from './MiniControls.vue'
import PlayerLoading from './PlayerLoading.vue'
import RadioStage from './RadioStage.vue'
import RotationControls from './RotationControls.vue'

const props = defineProps({
  liveId: { type: String, required: true },
  /** 开演时间（毫秒时间戳），用于计算已播时长 */
  startTime: { type: Number, required: true },
  /** 1=视频直播（走 <video>），其它=电台（纯音频，走 RadioStage 的 <audio>） */
  liveType: { type: Number, required: true },
  liveMode: { type: Number, required: true },
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne)，bilibili=B 站关注直播间 */
  source: { type: String, default: 'user' },
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatarUrl: { type: String, default: '' },
  /** 首帧加载态封面兜底（相对路径或完整 URL） */
  coverUrl: { type: String, default: '' },
  /** 紧凑模式：隐藏次要信息，适配小尺寸独立播放窗 */
  compact: { type: Boolean, default: false },
  /** 该公演在 B 站直播间的匹配线索（公演名 / 团体 / 队伍）；缺省 = 个人直播，不显示弹幕入口 */
  bilibiliHint: { type: Object as PropType<BilibiliRoomHint | undefined>, default: undefined },
  /** source=bilibili 时对应的 B 站房间号（弹幕与播放共用，跳过标题匹配） */
  bilibiliRoomId: { type: Number as PropType<number | undefined>, default: undefined },
  /** 主播/房间显示名：B 站关注源没有 48 详情，用作 realName 兜底（结束卡/埋点） */
  nickname: { type: String, default: '' },
})

const emit = defineEmits(['close', 'avatar', 'aspect', 'playing', 'source', 'announcement'])

const nativeVideo = ref<HTMLVideoElement | null>(null)
// 电台模式的 audio 元素由 RadioStage 挂载/卸载时经 @audio 事件回传
const nativeAudio = ref<HTMLAudioElement | null>(null)
const videoBoxRef = ref<HTMLElement | null>(null)
const mediaLoading = ref(true)
// 下播结束态：停流后画面切复盘卡片（官方 LiveCloseFragment 同构），用户点关闭才关窗
const liveEnded = ref(false)
/** 复盘数据（live/result）；null = 没拉到（未登录 / 接口失败），结束卡降级简版 */
const liveResult = ref<LiveResultView | null>(null)
/** 结束卡头像加载失败记账（按 userId）：回退用户名首字母 */
const failedEndAvatars = reactive(new Set<string>())
// 卸载标记：置位后所有在途异步回包直接丢弃
const isManuallyUnmounted = ref(false)

let livePlayTracked = false
/** 本次播放会话起点（performance.now）：量首帧/恢复耗时 */
let sessionStartedAt = 0
/** 一次播放会话只报一条 live:end（下架等关窗路径不走 finishLiveEnded，需单独去重） */
let liveEndTracked = false
/** 前置句柄解除 session / player 回调对恢复状态机的初始化环引用；shallowRef 保证后置赋值能触发依赖刷新 */
const recoveryHandle = shallowRef<ReturnType<typeof useLiveRecovery> | null>(null)
/** 前向只读镜像：useLiveDanmakuCompose / 礼物入口在恢复状态机定义前就要读取加载失败态 */
const loadFailed = computed(() => recoveryHandle.value?.loadFailed.value ?? false)

/** live:end 归因：结束卡 / 下架 / 推送，不合并 */
type LiveEndBy = 'detail' | 'error' | 'list' | 'push' | 'removed'

/** 终态上报（一次会话一条），失败率按此去重 */
function trackLiveEnded(by: LiveEndBy) {
  if (liveEndTracked)
    return
  liveEndTracked = true
  trackEvent('live:end', { by, auth: pocketAuthState.value.loggedIn ? 'in' : 'guest' })
}

const isRadio = computed(() => props.liveType !== 1)

/** 详情明确反馈直播已被删除：广播下架 + 关闭浮窗 */
function closeUnavailableLive() {
  debugLog('live', `①直播:直播反馈不可用，关闭浮窗（liveId=${props.liveId}）`)
  // 下架不进结束卡，但也算本场终结
  trackLiveEnded('removed')
  ElMessage.error('直播不存在')
  EventBus.emit('live-unavailable', props.liveId)
  emit('close')
}

/** 状态查询确认本场已下播：埋点后进结束卡（不关窗） */
function finishLiveEnded(by: Exclude<LiveEndBy, 'removed'>) {
  if (liveEnded.value || isManuallyUnmounted.value)
    return
  trackLiveEnded(by)
  void enterLiveEnded()
}

// 播放防休眠（use-sleep-blocker，与 PlaybackPlayer 共用）
const { acquire: acquireSleepBlocker, release: releaseSleepBlocker } = useSleepBlocker()

// 旋转 / 容器全屏 / 迷你控制条状态：与 PlaybackPlayer 共用同一套实现（useVideoRotation）
const {
  rotationAngle,
  videoRect,
  videoWrapperStyle,
  videoStyle,
  rotateHint,
  shortcutHint,
  rotateLeft,
  rotateRight,
  resetRotation,
  onBoxDblClick,
  isFullscreen,
  toggleFullscreen,
  playing,
  muted,
  volume,
  togglePlay,
  toggleMute,
  applySavedVolume,
  onVolumeSliderInput,
  adjustVolume,
  VOLUME_STEP,
  onVolumeChange,
  updateVideoDimensions,
  // lite：全屏态以窗口为准，挂载时同步一次（用户可能按 Esc / 绿灯退出全屏）
  syncFullscreen,
} = useVideoRotation({
  videoBoxRef,
  getMedia: () => (isRadio.value ? nativeAudio.value : nativeVideo.value),
  getVideo: () => nativeVideo.value,
  isRadio,
  onAspect: aspect => emit('aspect', aspect),
})

// 播放/暂停上报父级：独立播放窗据此决定是否置顶（播放中才置顶）。
// 只上报「变化」而不带上初值：窗口刚打开时还在加载，此刻保持创建时的置顶态，
// 免得视频还没出画面就先掉到别的窗口后面。
watch(playing, value => emit('playing', value))

// ── 弹幕（双源按直播类型分流）────────────────────────────────────
// 公演（open）只用 B 站弹幕，房间号在播放窗里按实时标题 + 开播态匹配（带退避重试：开播瞬间
// 官方标题往往还没改）；个人直播（user）只用口袋48互动消息（聊天室 ID 由详情接口携带，需登录
// 且直播进行中）。两类互不混用。
const bilibiliHint = computed(() => (props.source === 'open' ? props.bilibiliHint : undefined))
const { roomId: bilibiliRoomId, exhausted: danmakuRoomExhausted } = useBilibiliRoom({
  hint: () => bilibiliHint.value,
  enabled: () => props.source === 'open' && !!bilibiliHint.value && !liveEnded.value && !isManuallyUnmounted.value,
})
const danmakuRoomId = computed(() => (props.source === 'bilibili' ? props.bilibiliRoomId : bilibiliRoomId.value))
/**
 * 弹幕开关只管「看不看得见」，不管「连不连」：关闭时只收起气泡层，
 * 订阅照旧（enabled 恒为 true），互动榜 / 在线人数 / 下播推送等同一路上的消息不受影响，
 * 重新打开也无需重连。
 */
const danmakuEnabled = ref(true)
// 弹幕输入（草稿 / 发送 / 禁言门控）见下方 useLiveDanmakuCompose：
// 浮窗空间小，发送收成「胶囊按钮 + 底部输入条」，展开时把气泡层抬起（见下方 extraBottom）。
// 摆放偏好是全局单例，读一次即可（两个播放器并发调用共用同一次 IPC）
void ensureDanmakuPlacement()
void ensureDanmakuDisplay()

// ── 已播时长（在线人数不走轮询，见下方 LIVEUPDATE）──────────────
const elapsedTime = ref(0)
const elapsedTimer = useIntervalFn(() => {
  elapsedTime.value = Date.now() - props.startTime
}, 1000, { immediate: false, immediateCallback: true })
const liveElapsedText = computed(() => {
  const totalSeconds = Math.max(0, Math.floor(elapsedTime.value / 1000))
  return formatMediaTime(totalSeconds)
})

// 在线人数：首帧来自会话详情；登录用户由口袋 LIVEUPDATE 推送实时更新（与官方 App 同构），
// 游客没有 IM 会话，改走定时轮询（见下方「游客在线人数轮询」）；开放公演接口恒不带故显示为空
const onlineNum = ref(0)
/** 累计礼物流水（LIVEUPDATE.allMoney）：0 = 未收到，榜单面板不显示该段 */
const liveAllMoney = ref(0)

// ── 直播会话：详情获取 + 本地 HTTP-FLV 生命周期 ──────────────────
const session = useLiveSession({
  liveId: () => props.liveId,
  source: () => props.source,
  bilibiliHint: () => bilibiliHint.value,
  bilibiliRoomId: () => props.bilibiliRoomId,
  nickname: () => props.nickname,
  avatarUrl: () => props.avatarUrl,
  coverUrl: () => props.coverUrl,
  isRadio: () => isRadio.value,
  isDisposed: isManuallyUnmounted,
  onAvatar: avatarUrl => emit('avatar', avatarUrl),
  onOnlineNum: (num) => {
    onlineNum.value = num
  },
  // 详情反馈下播/下架：前者进结束卡，后者广播通知列表页刷新并关窗
  onEnded: by => finishLiveEnded(by),
  onUnavailable: closeUnavailableLive,
  onSessionError: (error) => {
    debugLog('live', `①直播:首次详情获取失败 ${error}`)
    // B 站关注源多为接口风控/网络抖动，交给统一重试链；重试耗尽再进失败卡
    if (props.source === 'bilibili') {
      recoveryHandle.value?.scheduleSessionRetry(error)
      return
    }
    recoveryHandle.value?.markLoadFailed('detail')
  },
  // 回调依赖 retry/player，创建顺序成环，统一走提升的函数声明（见文件末尾）
  onBeforeRebuild: () => recoveryHandle.value?.rebuildMedia(),
  onSessionStart: beginSession,
})

// 详情展示状态直接解构给模板（解构出的仍是 ref，不丢响应性）。
// localPlaybackUrl = 本地 HTTP-FLV 地址，下方 watch 盯着它重建播放器
const { localPlaybackUrl, hlsPlaybackUrl, coverImage, realName, carousels, carouselTime, chatroomId, ownerUserId, activeRtmpUrl } = session
const { announcement } = session.notice
const { activeStreamSource, activeBilibiliQn } = session
// 公告入口已提升到浮窗标题栏；播放器只上报状态，不再在画面上渲染公告面板。
watch(announcement, (value: LiveAnnouncement | undefined) => emit('announcement', value ?? null), { immediate: true })
const { activeBilibiliQualities, activeBilibiliMaxQn, preferredBilibiliQn, switchBilibiliQuality } = session

/** 源角标：公演显示 48 源 / B 站源；B 站关注直播固定显示 B 站源；个人直播不显示 */
const streamSourceLabel = computed(() => {
  if (props.source === 'bilibili')
    return 'Bilibili'
  if (props.source !== 'open')
    return ''
  return activeStreamSource.value === 'bilibili' ? 'B 站源' : '48 源'
})
/** B 站源实际画质：取自主进程返回的 current_qn（服务端可能降级，如匿名请求原画只给超清） */
const streamQualityLabel = computed(() => {
  if (activeStreamSource.value !== 'bilibili' || !activeBilibiliQn.value)
    return ''
  return formatBilibiliQnLabel(activeBilibiliQn.value)
})
const qualityOptions = computed(() => activeStreamSource.value === 'bilibili' ? activeBilibiliQualities.value : [])
const showQualityMenu = computed(() => activeStreamSource.value === 'bilibili' && !!streamQualityLabel.value && qualityOptions.value.length > 0)
const qualityMenuOpen = ref(false)
const qualitySwitching = ref(false)
let qualityMenuCloseTimer: ReturnType<typeof setTimeout> | null = null

function clearQualityMenuTimer() {
  if (qualityMenuCloseTimer) {
    clearTimeout(qualityMenuCloseTimer)
    qualityMenuCloseTimer = null
  }
}

function openQualityMenu() {
  clearQualityMenuTimer()
  if (!qualitySwitching.value && showQualityMenu.value)
    qualityMenuOpen.value = true
}

function scheduleCloseQualityMenu() {
  clearQualityMenuTimer()
  qualityMenuCloseTimer = setTimeout(() => {
    qualityMenuOpen.value = false
    qualityMenuCloseTimer = null
  }, 220)
}

function isQualityUnavailable(qn: number) {
  return activeBilibiliMaxQn.value !== null && qn > activeBilibiliMaxQn.value
}

function toggleQualityMenu() {
  clearQualityMenuTimer()
  qualityMenuOpen.value = !qualityMenuOpen.value && !!showQualityMenu.value && !qualitySwitching.value
}

async function selectQuality(qn: number | null) {
  if (qualitySwitching.value || !showQualityMenu.value)
    return
  if (qn !== null && isQualityUnavailable(qn))
    return
  qualityMenuOpen.value = false
  if (preferredBilibiliQn.value === qn && activeBilibiliQn.value === qn)
    return
  qualitySwitching.value = true
  mediaLoading.value = true
  try {
    const switched = await switchBilibiliQuality(qn)
    if (!switched)
      mediaLoading.value = false
  }
  catch (err: any) {
    mediaLoading.value = false
    ElMessage.error(err?.message || '切换画质失败，请稍后重试')
  }
  finally {
    qualitySwitching.value = false
  }
}

// 复制入口：个人/公演用原始 RTMP（本机 127.0.0.1 地址只对自己有意义）；
// B 站关注源给房间页地址，避免暴露带时效签名的 CDN 流地址；下播后一并清空。
watch(
  [activeRtmpUrl, liveEnded],
  ([url, ended]) => {
    if (props.source === 'bilibili' && props.bilibiliRoomId) {
      emit('source', ended ? '' : `https://live.bilibili.com/${props.bilibiliRoomId}`)
      return
    }
    emit('source', ended ? '' : url)
  },
  { immediate: true },
)

// 弹幕订阅须在 session 之后创建：口袋源读 session.chatroomId，同步时立即求值
const pocketChatroomId = computed(() =>
  props.source === 'user' && pocketAuthState.value.loggedIn ? chatroomId.value : '')
/** 有任一弹幕源才显示气泡层与开关：未登录无口袋会话，公演的 B 站弹幕不受影响 */
const hasDanmakuRoom = computed(() => danmakuRoomId.value !== undefined || !!pocketChatroomId.value)
const showDanmaku = computed(() => hasDanmakuRoom.value && danmakuEnabled.value)
/** 公演没匹配到 B 站房间（重试用尽）：给一句可解释的空态，别让人以为弹幕坏了 */
const danmakuRoomMissing = computed(() =>
  props.source === 'open'
  && !!props.bilibiliHint
  && danmakuRoomExhausted.value
  && danmakuRoomId.value === undefined
  && !liveEnded.value)

const danmakuExpanded = ref(false)

/** 弹幕开关：只切气泡层显隐，不断开连接 */
function toggleDanmaku() {
  danmakuEnabled.value = !danmakuEnabled.value
  if (!danmakuEnabled.value)
    danmakuExpanded.value = false
}

// ── 互动榜单（口袋 LIVEUPDATE 消息）─────────────────────────────
// 榜单不进气泡层（锚点见 useDanmakuLayer.topLeft）；收起时留一条标题胶囊，点击展开；
// 同报文的 online / allMoney 路由到胶囊在线人数与榜单礼物流水段。
// 互动榜记忆显隐与展开状态，收到新内容时保留当前选择。
const rankUsers = ref<PocketRankUser[]>([])
/** ── 连麦贡献值榜单（口袋 MICROPHONE_CONNECTION_SCORE）── */
const cohostUsers = ref<PocketCohostUser[]>([])
const rankVisible = useLivePanelVisibility(props.compact)
const rankPanel = useLivePanelExpansion()
/** 加载失败的榜单头像（按「数据源:userId」记账）：回退首字母占位，避免切榜后误用 */
const failedRankAvatars = reactive(new Set<string>())

/** 当前展示的榜单数据源：连麦榜有数据时默认优先；两边都有时可由用户切换。 */
const panelSource = ref<'rank' | 'cohost'>('cohost')
const activePanelSource = computed<'rank' | 'cohost'>(() => {
  if (panelSource.value === 'cohost' && cohostUsers.value.length)
    return 'cohost'
  if (panelSource.value === 'rank' && rankUsers.value.length)
    return 'rank'
  return cohostUsers.value.length ? 'cohost' : 'rank'
})
const activePanelLabel = computed(() => activePanelSource.value === 'cohost' ? '连麦榜' : '互动榜')
const canSwitchPanelSource = computed(() => cohostUsers.value.length > 0 && rankUsers.value.length > 0)

interface LivePanelUser {
  userId: string
  userName: string
  avatar: string
  level?: number
  money?: number
  score?: number
}

const panelUsers = computed<LivePanelUser[]>(() => {
  if (activePanelSource.value === 'cohost') {
    return cohostUsers.value.map(user => ({
      userId: user.userId,
      userName: user.userName,
      avatar: user.avatar,
      score: user.score,
    }))
  }
  return rankUsers.value.map(user => ({
    userId: user.userId,
    userName: user.userName,
    avatar: user.avatar,
    level: user.level,
    money: user.money,
  }))
})

function selectPanelSource(source: 'rank' | 'cohost') {
  if (panelSource.value === source)
    return
  panelSource.value = source
  failedRankAvatars.clear()
}

function formatCohostScore(score: number): string {
  if (!Number.isFinite(score) || score <= 0)
    return '0'
  if (score >= 10000)
    return `${(score / 10000).toFixed(1)}w`
  return String(Math.floor(score))
}

function panelAvatarKey(user: { userId?: string }, index: number): string {
  return `${activePanelSource.value}:${user.userId || index}`
}

// ── 结束卡三围（复盘权威值优先，回落本地已采集的数据）────────────────
/** 本场时长：复盘 liveTime（毫秒）优先，回落本地已播时长 */
const endDurationText = computed(() => {
  const liveTime = liveResult.value?.liveTime ?? 0
  return liveTime > 0 ? formatMediaTime(Math.floor(liveTime / 1000)) : liveElapsedText.value
})
/** 总观看：只有复盘有（口径见 live-result 注释，0 = 没拉到，不显示该段） */
const endOnline = computed(() => liveResult.value?.liveOnline ?? 0)
/** 总礼物：复盘 totalMoney 优先，回落 LIVEUPDATE 累计流水 */
const endGift = computed(() => liveResult.value?.totalMoney || liveAllMoney.value)
/** 榜单前三：与互动榜同构，头像/昵称/贡献值 */
const endTopUsers = computed(() => liveResult.value?.topUsers.slice(0, 3) ?? [])

// 前置句柄解除 useLiveDanmaku 回调对 compose（禁言 / 发送）的初始化环引用
let composeHandle: ReturnType<typeof useLiveDanmakuCompose> | null = null
/** 全屏礼物特效层与进场特效横幅层：由 useLiveDanmaku 回调入队，组件内串行播放。 */
const giftEffectRef = ref<InstanceType<typeof LiveGiftEffectOverlay> | null>(null)
const entryEffectRef = ref<InstanceType<typeof LiveEntryEffectBanner> | null>(null)
const { danmakuItems, danmakuHistory, stop: stopDanmaku, sendBarrage, pocketStatus, setTrimAllowed } = useLiveDanmaku({
  roomId: () => danmakuRoomId.value,
  liveId: () => props.liveId,
  pocketRoomId: () => pocketChatroomId.value,
  // 连接恒开：气泡层的显隐由 danmakuEnabled 单独控制（隐藏消息 ≠ 断开互动会话），
  // 关掉弹幕后再开会话会让互动榜、在线人数、下播推送一并失联
  enabled: () => true,
  onRank: (users) => {
    rankUsers.value = users
    debugLog('rankUsers', users)
    // 换场清榜时一并清头像失败记录，下一场从头加载
    if (!users.length)
      failedRankAvatars.clear()
  },
  onCohost: (users) => {
    const hadCohost = cohostUsers.value.length > 0
    cohostUsers.value = users
    debugLog('cohostUsers', users)
    if (!users.length) {
      failedRankAvatars.clear()
      panelSource.value = 'cohost'
      return
    }
    if (!hadCohost)
      panelSource.value = 'cohost'
  },
  onGiftEffect: effect => giftEffectRef.value?.enqueue(effect),
  onEntryEffect: event => entryEffectRef.value?.enqueue(event),
  onLiveUpdate: ({ online, allMoney }) => {
    // 0 视为无效值不采纳：人数不会瞬间泄为 0，接了只会让显示消失
    if (online !== undefined && online > 0)
      onlineNum.value = online
    if (allMoney !== undefined)
      liveAllMoney.value = allMoney
  },
  onDisableSpeak: notice => void composeHandle?.handleDisableSpeak(notice),
  onLiveEnd: closeLiveEnded,
  onLiveRestream: () => { void recoveryHandle.value?.handleLiveRestream() },
  onAnnouncement: session.notice.fromChat,
  onPocketReconnected: session.refreshLiveRoom,
})

/** 传给 LiveDanmakuStream 的取值器：弹幕更新只在弹幕层内部订阅，不带动整个播放器模板 */
function getDanmakuItems() {
  return danmakuItems.value
}

function getDanmakuHistory() {
  return danmakuHistory.value
}

function setDanmakuExpanded(next: boolean) {
  if (next && !showDanmaku.value)
    return
  if (danmakuExpanded.value === next)
    return
  if (next)
    trackEvent('danmaku:mode')
  danmakuExpanded.value = next
}

// 礼物面板仅在登录后的个人直播和电台中提供，账号或场次变化时丢弃旧选择。
const canGift = computed(() => props.source === 'user' && pocketAuthState.value.loggedIn && !liveEnded.value && !loadFailed.value)
const giftAccount = computed(() => pocketAccountKey(pocketAuthState.value))
const giftPanel = ref<InstanceType<typeof LiveGiftPanel>>()
const giftOpen = ref(false)
watch([giftAccount, () => props.liveId], () => {
  giftOpen.value = false
}, { flush: 'sync' })
watch(canGift, (allowed) => {
  if (!allowed && !giftPanel.value?.hasOrder)
    giftOpen.value = false
}, { flush: 'sync' })

// ── 弹幕输入与禁言门控（独立 composable，可直接单测）───────────────
const compose = useLiveDanmakuCompose({
  source: () => props.source,
  ownerUserId,
  pocketChatroomId,
  realName,
  danmakuEnabled,
  liveEnded,
  loadFailed,
  isDisposed: isManuallyUnmounted,
  pocketStatus,
  sendBarrage,
  isGiftSending: () => !!giftPanel.value?.sending,
  closeGiftPanel: () => { giftOpen.value = false },
  refreshDetailAfterMute: async () => {
    const data = await session.fetchLiveDetail()
    if (isManuallyUnmounted.value || liveEnded.value)
      return
    session.applyLiveDetail(data)
  },
  onCloseWindow: () => emit('close'),
})
composeHandle = compose

const {
  composing,
  draft,
  sending,
  inputRef,
  roomMuted,
  canSendDanmaku,
  danmakuComposeOpen,
  toggleDanmakuCompose,
  prefillDanmakuCompose,
  onComposeEnter,
  submitDanmaku,
} = compose

/** 模板函数式 ref：解构出的 inputRef 不是模板编译器识别的顶层 ref，显式回写元素。 */
function setDanmakuInputRef(el: unknown) {
  inputRef.value = el instanceof HTMLInputElement ? el : null
}

function toggleGiftPanel() {
  if (giftPanel.value?.sending)
    return
  composing.value = false
  giftOpen.value = !giftOpen.value
}

// ── 无操作自动隐藏控件 ──────────────────────────────────────────
const {
  controlsVisible,
  cursorHidden,
  reveal: revealControls,
  onControlEnter,
  onControlLeave,
  onContainerLeave,
} = usePlayerControlsVisibility({
  isFullscreen,
  keepVisible: () => !playing.value || giftOpen.value || danmakuComposeOpen.value || danmakuExpanded.value || mediaLoading.value || liveEnded.value,
})

function onActionsFocusOut(event: FocusEvent) {
  const container = event.currentTarget as HTMLElement | null
  const next = event.relatedTarget as Node | null
  if (!container || !next || !container.contains(next))
    onControlLeave()
}

const {
  fontSize: danmakuFontSize,
  position: danmakuPosition,
  topLeft: rankPosition,
  canFloatLeft: canFloatDanmaku,
  floating: danmakuFloating,
} = useDanmakuLayer({
  videoRect: () => videoRect.value,
  compact: () => props.compact,
  fullscreen: () => isFullscreen.value,
  // 黑边不够宽（videoRect.left < 60）时由 computeDanmakuLayout 自行回落画面内，
  // 与全屏无关：窗口态下竖屏直播同样留得出左侧栏
  placement: () => danmakuPlacement.value,
  controlsVisible: () => controlsVisible.value,
  // 公演 / B 站关注源的 B 站弹幕可能很长；限制在窗口宽度的 33%，避免单条横跨整块画面
  maxWidth: () => (props.source === 'open' || props.source === 'bilibili' ? '33vw' : undefined),
  // 输入条展开时气泡层整条抬起：避让量在 --dm-compose-clearance 里（输入条高度 + 间距）
  extraBottom: () => (composing.value && danmakuEnabled.value ? 'var(--dm-compose-clearance)' : undefined),
})

/** 摆放只在「左侧黑边够宽」时开放：按钮只在此时出现，状态由 is-on 表示（不用 disabled） */
function toggleDanmakuPlacement() {
  const next = danmakuFloating.value ? 'video' : 'left'
  void setDanmakuPlacement(next)
  trackEvent('danmaku:placement', { placement: next })
}

/** 弹幕输入条展开时按下画面空白处收起（与录播全部弹幕面板同口径） */
function onVideoPointerDown(event: PointerEvent) {
  revealControls()
  const target = event.target as HTMLElement | null
  if (giftOpen.value && !giftPanel.value?.sending && !target?.closest('.gift-panel, .gift-toggle'))
    giftOpen.value = false
  if (danmakuExpanded.value && !target?.closest('.live-danmaku__box, .mini-controls, .player-actions, .danmaku-compose'))
    danmakuExpanded.value = false
  if (!danmakuComposeOpen.value)
    return
  if (target?.closest('.danmaku-compose, .mini-controls, .player-actions, .live-danmaku'))
    return
  composing.value = false
}

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing)
    return
  if (event.key === 'Escape' && danmakuExpanded.value)
    danmakuExpanded.value = false
})

watch(shortcutHint, (hint) => {
  if (hint)
    revealControls()
})

watch(nativeAudio, (el) => {
  if (el)
    applySavedVolume(el)
})

// ── 游客在线人数轮询 ────────────────────────────────────────────
// 未登录拿不到 LIVEUPDATE，人数否则会一直停在进房首帧；90s 补拉一次详情、只取 onlineNum。
// 交给 use-online-poll 计时：可见 / 已登录 / 结束态翻转时自动启停
const documentVisibility = useDocumentVisibility()
useOnlinePoll({
  enabled: () => props.source === 'user'
    && !pocketAuthState.value.loggedIn
    && !liveEnded.value
    && !isManuallyUnmounted.value
    && documentVisibility.value === 'visible',
  // 只取这一个字段：详情里的 playStreamPath 一旦应用就是重建流
  fetchOnline: async () => (await session.fetchLiveDetail({ silent: true })).onlineNum,
  onOnline: (num) => {
    onlineNum.value = num
  },
  onError: error => debugLog('live', `①直播:游客在线人数刷新失败（静默，下次轮询再试） ${error}`),
})

// ── mpegts 播放器实例 ────────────────────────────────────────────
const player = useLivePlayer({
  getMedia: () => (isRadio.value ? nativeAudio.value : nativeVideo.value),
  isRadio: () => isRadio.value,
  isDisposed: () => isManuallyUnmounted.value,
  mediaLoading,
  onCanPlay: onPlayerCanPlay,
  onLoadedMetadata: () => updateVideoDimensions(),
  onError: (reason, isNetwork) => recoveryHandle.value?.handleStreamError(reason, isNetwork),
})

// ── 直播恢复状态机（独立 composable，适配 lite 的 HLS 兜底 / 电台 / 防休眠）──
const { refreshLiveStatus } = useLiveStatusStore()
const recovery = useLiveRecovery({
  liveId: () => props.liveId,
  source: () => props.source as LiveRecoverySource,
  bilibiliRoomId: () => props.bilibiliRoomId,
  realName,
  isRadio,
  chatroomId,
  activeRtmpUrl,
  hlsPlaybackUrl: () => hlsPlaybackUrl.value,
  preferredBilibiliQn,
  activeStreamSource,
  mediaLoading,
  liveEnded,
  isDisposed: isManuallyUnmounted,
  session: {
    fetchLiveDetail: opts => session.fetchLiveDetail(opts),
    applyLiveDetail: view => session.applyLiveDetail(view),
    refreshLiveRoom: () => session.refreshLiveRoom(),
    restartLiveStream: rtmpUrl => session.restartLiveStream(rtmpUrl),
    stopStreamNow: () => session.stopStreamNow(),
  },
  player: {
    setupPlayer: (path, format = 'flv') => player.setupPlayer(path, format),
    destroyPlayer: () => player.destroyPlayer(),
    resetMediaElement: () => player.resetMediaElement(),
  },
  refreshLiveStatus,
  onEnded: by => finishLiveEnded(by),
  onUnavailable: closeUnavailableLive,
  releaseSleepBlocker,
  acquireSleepBlocker: () => { void acquireSleepBlocker() },
})
recoveryHandle.value = recovery

const {
  retry,
  loadFailure,
  loadingView,
  retryAfterStall,
  mountPlayer,
  usingHlsFallback,
  resetStreamFormat,
  stopStallTimer,
} = recovery

/** 会话启动（getLiveOne 开始）：复位 loading、重试预算与本轮流首帧标记 */
function beginSession() {
  debugLog('live', `①直播会话开始（liveId=${props.liveId}, source=${props.source}），复位 loading 与重试计数`)
  sessionStartedAt = performance.now()
  liveEndTracked = false
  recovery.beginSession()
}

/** canplay：加载恢复态复位由恢复链负责；这里保留首帧计时 / 播放埋点与媒体尺寸同步 */
function onPlayerCanPlay() {
  debugLog('live', '①直播:播放就绪（canplay），复位恢复态与重试预算')
  perfLog('live-canplay', {
    liveId: props.liveId,
    source: props.source,
    liveType: props.liveType,
    first: !livePlayTracked,
    ms: sessionStartedAt > 0 ? Math.round(performance.now() - sessionStartedAt) : 0,
    retries: retry.retryCount.value,
    streamSource: activeStreamSource.value,
  })
  recovery.resetOnCanPlay()
  // 首次出画才算成功播放；断流重连后的 canplay 不重复计数
  if (!livePlayTracked) {
    livePlayTracked = true
    markPlayDurationStarted()
    trackEvent('live:play', {
      starName: realName.value,
      media: isRadio.value ? 'radio' : 'video',
      source: props.source === 'open' ? 'open' : props.source === 'bilibili' ? 'bilibili' : 'user',
    })
  }
  applySavedVolume()
  if (!isRadio.value)
    updateVideoDimensions()
}
/**
 * 进入下播结束态（官方 LiveCloseFragment 同构：停流后画面切结束卡，用户点关闭才关窗）。
 * 入口：CLOSELIVE 推送（仅登录用户）、详情/列表状态确认（游客同样可用）。
 * 去重：多条路径可能结伴到达（下播时推流中断必触发错误）。
 */
async function enterLiveEnded() {
  if (liveEnded.value)
    return
  liveEnded.value = true
  debugLog('live', `①直播:进入结束态（liveId=${props.liveId}），停流并拉复盘`)
  // 先收摊再拉复盘：计时 / 重试 / 弹幕会话全部停掉，停流触发的错误事件被 liveEnded 拦下
  elapsedTimer.pause()
  stopStallTimer()
  retry.reset()
  stopDanmaku()
  session.stopStreamNow()
  player.destroyPlayer()
  player.resetMediaElement()
  releaseSleepBlocker()
  mediaLoading.value = false
  EventBus.emit('live-unavailable', props.liveId)
  // 游客（未登录）拿不到复盘：接口必须带 token，必然 400 —— 直接停在简版卡，不白跑一次
  if (!pocketAuthState.value.loggedIn) {
    debugLog('live', '①直播:未登录，跳过复盘拉取，展示简版结束卡')
    return
  }
  try {
    const result = await loadLiveResult(props.liveId)
    if (isManuallyUnmounted.value)
      return
    liveResult.value = result
  }
  catch (error) {
    // 未登录 / 接口失败都降级简版卡：本地已有的主播名 + 已播时长也够交代这一场
    debugLog('live', `①直播:复盘拉取失败，降级简版结束卡 ${error}`)
  }
}

/** 主播下播（CLOSELIVE，官方收到即切结束态）：进结束态展示复盘，不再直接关窗 */
function closeLiveEnded() {
  debugLog('live', `①直播:收到 CLOSELIVE，直播结束（liveId=${props.liveId}）`)
  // 走统一入口，避免推送路径漏报 live:end
  finishLiveEnded('push')
}

// ── 录制 ─────────────────────────────────────────────────────────
// 录制发起流程由 useMediaDownload 统一处理（目录校验 / 文件名 / 任务下发与回放下载共用）；
// 录制走原始 RTMP 地址直存文件，和页面播放的 HTTP-FLV 链路保持解耦。
// 状态查询与停止取共享任务 store：任务由谁发起、下载页是否挂载都不影响这里
const { running: recording, busy: recordBusy, onActionClick: onRecordClick } = useMediaDownload({
  kind: 'record',
  liveId: () => props.liveId,
  getRealName: () => realName.value,
  startTime: () => props.startTime,
  ext: () => 'flv',
  separator: () => ' ',
  // 每次录制都拉最新详情：直播的 RTMP 地址会随推流变化，用缓存的旧地址可能拉不到流
  getUrl: async () => {
    if (props.source === 'bilibili')
      return null
    try {
      const detail = await session.fetchLiveDetail()
      // 下播后的详情是回放 VOD（review=true / https），不能喂给录制 ffmpeg；
      // 返回 '' 让主进程按“直播已结束”正常收尾，而不是继续录回放或拿旧地址重试。
      return resolveRecordSourceUrl(detail, props.source)
    }
    catch (error) {
      // 失败原因已由 apis.ts 的 request() 统一弹窗提示（直播已下架/网络错误）
      debugLog('live', `①直播:获取录制源地址失败 ${error}`)
      // 下播/下架是终结态：通知主进程结束录制；普通网络错误返回 null，保留退回旧地址重试的机会
      if (error instanceof Error && (isLiveEndedMessage(error.message) || isLiveRemovedMessage(error.message)))
        return ''
      return null
    }
  },
})

// ── 键盘快捷键（窗口级监听：按键只到 OS 激活的播放窗） ──────────────────────
// 按键分派与 PlaybackPlayer 共用 useMediaShortcuts（键位单源）；
// 直播不接 ←/→（seek 对直播无意义）；F 全屏、M 静音与 ↑/↓ 音量照常生效
// 电台模式只禁画面旋转，其余快捷键照常生效
useMediaShortcuts({
  getMedia: () => null,
  actions: {
    toggleMute,
    toggleFullscreen,
    rotateLeft: () => {
      if (!isRadio.value)
        rotateLeft()
    },
    rotateRight: () => {
      if (!isRadio.value)
        rotateRight()
    },
    resetRotation: () => {
      if (!isRadio.value)
        resetRotation()
    },
    volumeUp: () => adjustVolume(VOLUME_STEP),
    volumeDown: () => adjustVolume(-VOLUME_STEP),
  },
})

/** 续播：浮窗回到前台 / 重新挂载时按播放器现存状态恢复 */
async function resumeLive() {
  if (isManuallyUnmounted.value)
    return
  await acquireSleepBlocker()
  elapsedTimer.resume()
  // 播放器仍在则直接续播，否则按缓存地址重建或全量拉流
  if (player.hasPlayer()) {
    player.play()
  }
  else if (usingHlsFallback.value && hlsPlaybackUrl.value) {
    mountPlayer(hlsPlaybackUrl.value, 'hls')
  }
  else if (localPlaybackUrl.value) {
    mountPlayer(localPlaybackUrl.value)
  }
  else {
    await session.getLiveOne()
  }
}

let playerWatchStopHandle: (() => void) | null = null
let livePerfSampler: ReturnType<typeof startPerfSampler> | null = null

onMounted(() => {
  syncFullscreen()
  livePerfSampler = startPerfSampler('live-player', {
    enabled: () => !liveEnded.value && !isManuallyUnmounted.value,
    extra: () => {
      const media = (isRadio.value ? nativeAudio.value : nativeVideo.value) as HTMLMediaElement | null
      const quality = nativeVideo.value?.getVideoPlaybackQuality?.()
      const buffered = media?.buffered
      const bufferAhead = media && buffered && buffered.length
        ? Math.max(0, buffered.end(buffered.length - 1) - media.currentTime)
        : 0
      return {
        liveId: props.liveId,
        source: props.source,
        liveType: props.liveType,
        loading: mediaLoading.value,
        paused: media?.paused ?? true,
        readyState: media?.readyState ?? -1,
        bufferAhead: Number(bufferAhead.toFixed(2)),
        dropped: quality?.droppedVideoFrames ?? 0,
        totalFrames: quality?.totalVideoFrames ?? 0,
        rate: media?.playbackRate ?? 1,
        retries: retry.retryCount.value,
        bubbles: danmakuItems.value.length,
      }
    },
  })
  // 播放器实例跟随播放地址：地址一变就重建。
  // 首次播放 / 断流重试 / 恢复播放都只是「写 localPlaybackUrl」，
  // 重建播放器的逻辑收敛在这一处（immediate 让首挂载也走同一条路径）。
  playerWatchStopHandle = watch(
    () => localPlaybackUrl.value,
    (newPath) => {
      if (isManuallyUnmounted.value)
        return
      resetStreamFormat()
      mountPlayer(newPath)
    },
    { immediate: true },
  )

  // 迷你窗存在即启动播放会话
  resumeLive()
})

onUnmounted(() => {
  livePerfSampler?.stop()
  livePerfSampler = null
  // 先 dispose：所有在途异步回包（详情响应、开会话响应）立即失效
  session.dispose()
  recovery.disposeRecovery()
  clearQualityMenuTimer()
  elapsedTimer.pause()
  if (playerWatchStopHandle) {
    playerWatchStopHandle()
    playerWatchStopHandle = null
  }
  player.destroyPlayer()
  player.resetMediaElement()
  // 兜底：窗口销毁走 FloatPlayer 的 flushPlayDuration
  flushPlayDuration()
  releaseSleepBlocker()
})
</script>

<template>
  <div class="live-player">
    <div
      ref="videoBoxRef"
      class="video-box"
      :class="{ 'video-box-background': !isRadio, 'is-cursor-hidden': cursorHidden }"
      @pointermove="revealControls"
      @pointerleave="onContainerLeave"
      @pointerdown="onVideoPointerDown"
      @dblclick="onBoxDblClick"
    >
      <RadioStage
        v-if="isRadio"
        :carousels="carousels"
        :interval="carouselTime"
        autoplay
        @audio="nativeAudio = $event"
        @play="playing = true"
        @pause="playing = false"
        @volumechange="onVolumeChange"
      />
      <div v-else class="video-wrapper" :style="videoWrapperStyle">
        <video
          ref="nativeVideo"
          autoplay
          class="video-player"
          :class="{ 'media-hidden': mediaLoading }"
          :style="videoStyle"
          :poster="coverImage"
          @play="playing = true"
          @pause="playing = false"
          @volumechange="onVolumeChange"
        />
      </div>
      <!-- 直播弹幕（B 站公演源 + 口袋互动消息）：常驻可滚动列表，与 video-wrapper 同级，不参与画面旋转 -->
      <LiveDanmakuStream
        :get-items="getDanmakuItems"
        :visible="showDanmaku && !mediaLoading && !liveEnded"
        :expanded="danmakuExpanded"
        :get-all-entries="getDanmakuHistory"
        :compact="compact"
        :plain="danmakuFloating"
        :can-compose="canSendDanmaku && !roomMuted"
        :show-badges="danmakuDisplay.danmakuShowBadges"
        :show-skins="danmakuDisplay.danmakuShowSkins"
        :font-size="danmakuFontSize"
        :position="danmakuPosition"
        @trim-change="setTrimAllowed"
        @prefill="prefillDanmakuCompose"
        @expand="setDanmakuExpanded(true)"
        @collapse="setDanmakuExpanded(false)"
      />

      <!-- 进场特效横幅层（PAG 横幅，从窗口右上角 1/4 高度处飞入；pointer-events:none） -->
      <LiveEntryEffectBanner
        ref="entryEffectRef"
        :enabled="showDanmaku && !mediaLoading && !liveEnded && danmakuDisplay.danmakuShowEntryEffects"
        :compact="compact"
      />

      <!-- 全屏礼物特效层（PAG 动画，盖过弹幕、低于控制条；pointer-events:none，不挡操作） -->
      <LiveGiftEffectOverlay
        ref="giftEffectRef"
        :enabled="!mediaLoading && !liveEnded && danmakuDisplay.danmakuShowGiftEffects"
      />

      <!-- 弹幕输入条：展开时压在控制条上方，气泡层随之抬起（useDanmakuLayer 的 extraBottom）。
           回车发送、Esc 收起；正文长度上限与 Rust 侧校验同源 -->
      <div v-if="danmakuComposeOpen" class="danmaku-compose">
        <input
          :ref="setDanmakuInputRef"
          v-model="draft"
          class="danmaku-compose__input"
          type="text"
          :maxlength="POCKET_DANMAKU_MAX_LENGTH"
          :placeholder="pocketStatus === 'connected' ? '发条弹幕，和大家聊聊' : '互动消息连接中…'"
          @keydown.enter="onComposeEnter"
          @keydown.esc="composing = false"
        >
        <button
          class="danmaku-compose__send"
          :disabled="!draft.trim() || sending"
          @click="submitDanmaku"
        >
          {{ sending ? '发送中' : '发送' }}
        </button>
      </div>

      <!-- 下播结束态：复盘卡片盖住画面（官方 LiveCloseFragment 同构）——停流后仍停留，
           用户点关闭才关窗；复盘没拉到（未登录/接口失败）时退化为简版卡（标题+时长+关闭） -->
      <div v-if="liveEnded" class="live-end" :class="{ 'is-compact': compact }">
        <div class="live-end__title">
          直播已结束
        </div>
        <div class="live-end__name" :title="realName">
          {{ realName }}
        </div>
        <div class="live-end__stats">
          <span class="live-end__stat">时长 {{ endDurationText }}</span>
          <span v-if="endOnline > 0" class="live-end__stat">总观看 {{ formatViewNum(endOnline) }}</span>
          <span v-if="endGift > 0" class="live-end__stat">礼物 {{ formatViewNum(endGift) }}</span>
        </div>
        <div v-if="endTopUsers.length" class="live-end__tops">
          <div v-for="(item, index) in endTopUsers" :key="item.user.userId || index" class="live-end__top">
            <img
              v-if="item.user.userAvatar && !failedEndAvatars.has(item.user.userId || String(index))"
              class="live-end__avatar"
              :src="Tools.sourceUrl(item.user.userAvatar)"
              referrerpolicy="no-referrer"
              alt=""
              @error="failedEndAvatars.add(item.user.userId || String(index))"
            >
            <span v-else class="live-end__avatar live-end__avatar--fallback">{{ (item.user.userName || '神')[0] }}</span>
            <span class="live-end__top-name" :title="item.user.userName">{{ item.user.userName }}</span>
            <span class="live-end__top-money">{{ item.money.toLocaleString() }}</span>
          </div>
        </div>
        <button class="live-end__close" @click="emit('close')">
          关闭
        </button>
      </div>

      <PlayerLoading
        v-if="mediaLoading && !liveEnded && !loadFailed"
        :masked="isRadio"
        :background="coverImage"
        :label="loadingView.label"
        :hint="loadingView.hint"
      />

      <!-- 加载失败（流异常 / 详情失败 / 网络断开）：复用结束卡外壳，文案按来源派生 -->
      <div v-if="loadFailed && !liveEnded" class="live-end live-load-failed" :class="{ 'is-compact': compact }">
        <div class="live-end__title">
          {{ loadFailure?.title }}
        </div>
        <div class="live-end__name" :title="realName">
          {{ realName }}
        </div>
        <div class="live-load-failed__hint">
          {{ loadFailure?.hint }}
        </div>
        <button class="live-end__close" @click="retryAfterStall">
          {{ loadFailure?.action }}
        </button>
      </div>
      <!-- 悬浮按钮整组随加载与失败卡隐藏：蒙层盖住全部浮层，且流就绪前录制无从谈起 -->
      <div
        v-show="!mediaLoading && !liveEnded && !loadFailed"
        class="player-actions"
        :class="{ 'is-hidden': !controlsVisible, 'has-active': recording }"
        :inert="!controlsVisible && !recording"
        @pointerenter="onControlEnter"
        @pointerleave="onControlLeave"
        @focusin="onControlEnter"
        @focusout="onActionsFocusOut"
      >
        <RotationControls
          v-if="liveType === 1"
          :angle="rotationAngle"
          :inert="!controlsVisible"
          @rotate-left="rotateLeft"
          @rotate-right="rotateRight"
          @reset="resetRotation"
        />
        <button
          v-if="props.source !== 'bilibili'"
          class="action-btn action-btn--record"
          :class="{ 'is-active': recording }"
          :disabled="recordBusy"
          :title="recording ? '录制中，点击结束' : recordBusy ? '正在启动录制…' : '录制'"
          :aria-label="recording ? '结束录制' : '录制'"
          @click="onRecordClick"
        >
          <MediaIcon name="videoCamera" />
        </button>
      </div>

      <!-- 互动榜共用弹幕层的画面锚点，独立于弹幕开关；公告入口在浮窗标题栏。 -->
      <div
        v-if="!mediaLoading && !liveEnded && !loadFailed && panelUsers.length"
        class="live-panels"
        :style="rankPosition"
        @dblclick.stop
      >
        <template v-if="panelUsers.length && rankVisible">
          <button
            v-if="!rankPanel.expanded.value"
            :ref="rankPanel.toggleEl"
            type="button"
            class="live-panel-summary"
            :title="liveAllMoney > 0 ? `展开${activePanelLabel}，本场累计礼物 ${liveAllMoney.toLocaleString()}` : `展开${activePanelLabel}`"
            :aria-label="`展开${activePanelLabel}，共 ${panelUsers.length} 人${liveAllMoney > 0 ? `，本场累计礼物 ${liveAllMoney.toLocaleString()}` : ''}`"
            aria-expanded="false"
            @click="rankPanel.toggle"
          >
            <MediaIcon name="trophy" class="live-panel-summary__icon" />
            <span class="rank-collapsed__avatars" aria-hidden="true">
              <template v-for="(user, index) in panelUsers.slice(0, 3)" :key="panelAvatarKey(user, index)">
                <img
                  v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
                  class="rank-panel__avatar rank-collapsed__avatar"
                  :src="Tools.sourceUrl(user.avatar)"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                  alt=""
                  @error="failedRankAvatars.add(panelAvatarKey(user, index))"
                >
                <span
                  v-else
                  class="rank-panel__avatar rank-panel__avatar--fallback rank-collapsed__avatar"
                >{{ (user.userName || '神')[0] }}</span>
              </template>
            </span>
            <span v-if="liveAllMoney > 0" class="rank-collapsed__gift">
              {{ formatViewNum(liveAllMoney) }}
            </span>
          </button>

          <div
            v-else
            id="live-rank-panel"
            class="live-panel"
            role="region"
            :aria-label="activePanelLabel"
          >
            <div class="live-panel__title">
              <div
                v-if="canSwitchPanelSource"
                class="live-panel__sources"
                role="tablist"
                aria-label="榜单类型"
              >
                <button
                  type="button"
                  role="tab"
                  class="live-panel__source"
                  :class="{ 'is-active': activePanelSource === 'cohost' }"
                  :aria-selected="activePanelSource === 'cohost'"
                  @click="selectPanelSource('cohost')"
                >
                  连麦榜
                </button>
                <span class="live-panel__source-sep">/</span>
                <button
                  type="button"
                  role="tab"
                  class="live-panel__source"
                  :class="{ 'is-active': activePanelSource === 'rank' }"
                  :aria-selected="activePanelSource === 'rank'"
                  @click="selectPanelSource('rank')"
                >
                  互动榜
                </button>
              </div>
              <button
                v-else
                type="button"
                class="live-panel__heading"
                :title="`收起${activePanelLabel}`"
                :aria-label="`收起${activePanelLabel}`"
                aria-expanded="true"
                @click="rankPanel.toggle"
              >
                <MediaIcon name="trophy" />
                <span>{{ activePanelLabel }}</span>
              </button>
              <button
                :ref="rankPanel.toggleEl"
                type="button"
                class="live-panel__collapse"
                :title="`收起${activePanelLabel}`"
                :aria-label="`收起${activePanelLabel}`"
                aria-expanded="true"
                @click="rankPanel.toggle"
              >
                <span class="live-panel__end">
                  <span v-if="liveAllMoney > 0" class="live-panel__meta" :title="`本场累计礼物 ${liveAllMoney.toLocaleString()}`">
                    礼物 {{ formatViewNum(liveAllMoney) }}
                  </span>
                  <MediaIcon name="chevronDown" class="live-panel__chevron is-open" />
                </span>
              </button>
            </div>
            <div class="live-panel__body">
              <div
                v-for="(user, index) in panelUsers.slice(0, 10)"
                :key="panelAvatarKey(user, index)"
                class="rank-panel__row"
              >
                <span class="rank-panel__index" :class="{ 'is-top': index < 3 }">{{ index + 1 }}</span>
                <!-- 头像：加载失败或服务端未给时回退用户名首字母 -->
                <img
                  v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
                  class="rank-panel__avatar"
                  :src="Tools.sourceUrl(user.avatar)"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                  alt=""
                  @error="failedRankAvatars.add(panelAvatarKey(user, index))"
                >
                <span v-else class="rank-panel__avatar rank-panel__avatar--fallback">{{ (user.userName || '神')[0] }}</span>
                <span class="rank-panel__name" :title="user.userName || '神秘用户'">{{ user.userName || '神秘用户' }}</span>
                <!-- 等级 + 贡献值：右对齐贴尾，任一缺失时只展示另一项 -->
                <span v-if="user.level || user.money || user.score !== undefined" class="rank-panel__meta">
                  <span v-if="user.level" class="rank-panel__level">Lv.{{ user.level }}</span>
                  <span v-if="user.money" class="rank-panel__money">{{ user.money.toLocaleString() }}</span>
                  <span
                    v-if="user.score !== undefined"
                    class="rank-panel__money"
                    :title="`连麦贡献值 ${user.score.toLocaleString()}`"
                  >{{ formatCohostScore(user.score) }}</span>
                </span>
              </div>
            </div>
          </div>
        </template>
      </div>

      <LiveGiftPanel
        v-if="giftOpen && (canGift || giftPanel?.hasOrder)"
        ref="giftPanel"
        :can-send="canGift"
        :live-id="liveId"
        :account="giftAccount"
        :nickname="pocketAuthState.nickname || pocketAuthState.mobileMasked || pocketAuthState.userId"
        @close="giftOpen = false"
      />

      <!-- 控制条：LIVE 状态段走 #leading 插槽；加载 / 失败 / 结束期间整条隐藏 -->
      <MiniControls
        v-if="!mediaLoading && !liveEnded && !loadFailed"
        :class="{ 'has-gifts': canGift }"
        :playing="playing"
        :muted="muted"
        :volume="volume"
        :hint="shortcutHint"
        :visible="controlsVisible"
        :is-fullscreen="isFullscreen"
        @toggle-play="togglePlay"
        @toggle-mute="toggleMute"
        @volume-change="onVolumeSliderInput"
        @toggle-fullscreen="toggleFullscreen"
        @control-enter="onControlEnter"
        @control-leave="onControlLeave"
      >
        <template #leading>
          <!-- 发送弹幕排最左；隐藏消息时按钮保留（会话未断），只有输入条随开关收起 -->
          <button
            v-if="canSendDanmaku"
            class="player-capsule__btn danmaku-send-toggle"
            :class="{ 'is-on': danmakuComposeOpen, 'is-disabled': roomMuted }"
            :title="roomMuted ? '你已被禁言，暂时不能发送弹幕' : danmakuComposeOpen ? '收起弹幕输入' : '发送弹幕'"
            :aria-label="roomMuted ? '你已被禁言，暂时不能发送弹幕' : danmakuComposeOpen ? '收起弹幕输入' : '发送弹幕'"
            :aria-disabled="roomMuted || undefined"
            @click="toggleDanmakuCompose"
          >
            <MediaIcon name="send" />
          </button>

          <!-- 弹幕开关：只切显隐，不断开互动会话 -->
          <button
            v-if="hasDanmakuRoom"
            class="player-capsule__btn danmaku-toggle"
            :class="{ 'is-on': danmakuEnabled }"
            :title="danmakuEnabled ? '隐藏房间消息' : '显示房间消息'"
            :aria-label="danmakuEnabled ? '隐藏房间消息' : '显示房间消息'"
            @click="toggleDanmaku"
          >
            <MediaIcon name="chat" />
          </button>

          <!-- 摆放切换：左侧黑边够宽时出现（窗口态竖屏直播同样适用）。
               不挡画面是刚需，故与弹幕开关并排常驻在胶囊最左段 -->
          <button
            v-if="canFloatDanmaku"
            class="player-capsule__btn danmaku-float-toggle"
            :class="{ 'is-on': danmakuFloating }"
            :title="danmakuFloating ? '弹幕移回画面内' : '弹幕移到左侧黑边'"
            :aria-label="danmakuFloating ? '弹幕移回画面内' : '弹幕移到左侧黑边'"
            @click="toggleDanmakuPlacement"
          >
            <MediaIcon name="panelLeft" />
          </button>

          <!-- 互动榜入口：只在本场有榜单数据时出现。 -->
          <button
            v-if="panelUsers.length"
            class="player-capsule__btn live-panel-toggle"
            :class="{ 'is-on': rankVisible }"
            :title="rankVisible ? `隐藏${activePanelLabel}` : `显示${activePanelLabel}`"
            :aria-label="rankVisible ? `隐藏${activePanelLabel}` : `显示${activePanelLabel}`"
            :aria-expanded="rankVisible"
            @click="rankVisible = !rankVisible"
          >
            <MediaIcon name="trophy" />
          </button>

          <!-- 送礼入口：登录后的个人直播可用；面板与前两个面板同一套深色玻璃包装 -->
          <button
            v-if="canGift"
            class="player-capsule__btn gift-toggle"
            :class="{ 'is-on': giftOpen }"
            :aria-expanded="giftOpen"
            :title="giftOpen ? '收起礼物' : '送礼物'"
            :aria-label="giftOpen ? '收起礼物' : '送礼物'"
            @click="toggleGiftPanel"
          >
            <MediaIcon name="gift" />
          </button>

          <span class="live-status">
            <span class="live-dot" />
            <span class="live-label">LIVE</span>
            <span class="live-elapsed">{{ liveElapsedText }}</span>
            <span v-if="onlineNum > 0" class="live-online">在线 {{ onlineNum }}</span>
            <span
              v-if="streamSourceLabel"
              class="live-source"
              :class="{ 'is-bilibili': activeStreamSource === 'bilibili' }"
              :title="activeStreamSource === 'bilibili' ? '当前使用 B 站官方直播间直播流' : '当前使用 48 官方直播流'"
            >{{ streamSourceLabel }}</span>
            <span
              v-if="danmakuRoomMissing"
              class="live-danmaku-hint"
              title="B 站官方直播间此刻没有这场公演，暂时收不到弹幕"
            >暂无弹幕</span>
          </span>
        </template>

        <template v-if="showQualityMenu" #quality>
          <div
            class="mini-quality"
            @pointerenter="openQualityMenu"
            @pointerleave="scheduleCloseQualityMenu"
            @dblclick.stop
          >
            <button
              type="button"
              class="player-capsule__btn mini-quality__btn live-quality"
              :class="{ 'is-open': qualityMenuOpen, 'is-active': preferredBilibiliQn !== null }"
              :disabled="qualitySwitching"
              :title="`当前实际画质：${streamQualityLabel}（qn=${activeBilibiliQn}）· 点击切换`"
              :aria-label="`切换 B 站画质，当前 ${streamQualityLabel}`"
              :aria-expanded="qualityMenuOpen"
              @click.stop="toggleQualityMenu"
            >
              <span>{{ streamQualityLabel }}</span>
              <MediaIcon name="chevronDown" class="mini-quality__chevron" :class="{ 'is-open': qualityMenuOpen }" />
            </button>
            <div v-if="qualityMenuOpen" class="mini-quality__panel" role="menu">
              <button
                type="button"
                class="mini-quality__option"
                :class="{ 'is-current': preferredBilibiliQn === null }"
                role="menuitemradio"
                :aria-checked="preferredBilibiliQn === null"
                @click.stop="selectQuality(null)"
              >
                自动
              </button>
              <button
                v-for="item in qualityOptions"
                :key="item.qn"
                type="button"
                class="mini-quality__option"
                :class="{ 'is-current': preferredBilibiliQn === item.qn, 'is-disabled': isQualityUnavailable(item.qn) }"
                role="menuitemradio"
                :aria-checked="preferredBilibiliQn === item.qn"
                :disabled="isQualityUnavailable(item.qn)"
                :title="isQualityUnavailable(item.qn) ? '当前未登录或账号无权限使用该画质' : undefined"
                @click.stop="selectQuality(item.qn)"
              >
                {{ item.label }}
              </button>
            </div>
          </div>
        </template>
      </MiniControls>

      <div v-if="rotateHint && !liveEnded" class="rotate-hint">
        {{ rotateHint }}
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.live-player {
  /* 输入条与胶囊的间距；输入条自身高度 = 胶囊高（上下内距同用 --fp-capsule-pad）。
     气泡层的 extraBottom 直接读 --dm-compose-clearance，改尺寸只改这三条 */
  --dm-compose-gap: #{fp(6px, 8px)};
  --dm-compose-clearance: calc(var(--fp-capsule-btn) + 2 * var(--fp-capsule-pad) + var(--dm-compose-gap));
  width: 100%;
  height: 100%;
  display: flex;
}

.video-box {
  width: 100%;
  height: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  position: relative;
  overflow: hidden;
  min-height: 200px;
}

/* 加载期间隐藏媒体元素本体，避免浏览器原生 buffering 转圈与自定义 overlay 叠加 */
.video-box .media-hidden {
  opacity: 0;
}

.video-box-background {
  background: #0c0c0c;
}

/* 下播结束卡：盖住整块画面（官方 LiveCloseFragment 同构）——停流后仍停留，点关闭才关窗。
   实色深底不用磨砂：悬在视频上的 backdrop-filter 每帧成本高（与榜单面板同一理由） */
.live-end {
  position: absolute;
  inset: 0;
  z-index: 35;
  /* 卡内文字 / 头像共用一条曲线：12px 正文 → 15px、21px 头像 → 28px（紧凑档另有更紧的覆写） */
  --le-text: #{fp(12px, 15px)};
  --le-avatar: #{fp(21px, 28px)};
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(var(--fp-gap) * 2);
  padding: fp(13px, 22px);
  background: #0c0c0c;
  color: #fff;
  text-align: center;
  user-select: none;
}

.live-end__title {
  font-size: fp(16px, 20px);
  font-weight: 600;
}

.live-end__name {
  max-width: 100%;
  font-size: fp(13px, 16px);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 三围（时长 / 总观看 / 礼物）：芯片横排，空间不够整组换行 */
.live-end__stats {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: fp(5px, 8px);
}

.live-end__stat {
  padding: fp(3px, 5px) fp(10px, 14px);
  border-radius: var(--radius-xs);
  background: rgba(255, 255, 255, 0.1);
  font-size: var(--le-text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 榜单前三：头像 + 昵称 + 贡献值，金色贡献值与互动榜同语言 */
.live-end__tops {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  max-width: fp(230px, 320px);
  margin-top: 2px;
}

.live-end__top {
  display: flex;
  align-items: center;
  gap: calc(var(--fp-gap) * 2);
  font-size: var(--le-text);
}

.live-end__avatar {
  flex: none;
  width: var(--le-avatar);
  height: var(--le-avatar);
  border-radius: 50%;
  object-fit: cover;
}

.live-end__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: 11px;
  font-weight: 600;
}

.live-end__top-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  opacity: 0.9;
}

.live-end__top-money {
  flex: none;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

/* 关闭：品牌渐变胶囊 */
.live-end__close {
  margin-top: 4px;
  padding: fp(6px, 9px) fp(18px, 26px);
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: var(--le-text);
  font-weight: 500;
  color: #fff;
  background: var(--gradient-brand);
  box-shadow: var(--shadow-glow);
  cursor: pointer;
}

.live-end__close:hover {
  background: var(--gradient-brand-hover);
}

/* 加载失败卡复用结束卡外壳，只补一行原因说明 */
.live-load-failed__hint {
  max-width: fp(240px, 340px);
  font-size: var(--le-text);
  line-height: 1.6;
  opacity: 0.55;
}

/* compact 小浮窗：收紧间距与字号，榜单同步缩小保留（窄窗高度够，只省横向） */
.live-end.is-compact {
  gap: 6px;
  padding: 10px;
}

.live-end.is-compact .live-end__title {
  font-size: 16px;
}

.live-end.is-compact .live-end__name {
  font-size: 13px;
}

.live-end.is-compact .live-end__stat {
  padding: 3px 10px;
  font-size: 12px;
}

.live-end.is-compact .live-end__tops {
  gap: 3px;
  max-width: 100%;
}

.live-end.is-compact .live-end__top {
  gap: 6px;
  font-size: 12px;
}

.live-end.is-compact .live-end__avatar {
  width: 20px;
  height: 20px;
}

/* LIVE 状态段：内嵌在 MiniControls 胶囊最左段的芯片（样式作用于插槽内容）。
   整条胶囊里唯一可收缩的就是它：放不下时先由在线人数自己让位（见 .live-online），
   圆点、LIVE 标识与已播时长始终完整，右侧按钮也不会被挤出胶囊条 */
.live-status {
  /* 状态段内的大小字混排：小字号子项不能沿用 line-height:1（会按自身字号缩成更矮的行盒，
     垂直居中后基线/视觉中心比 LIVE 与时长低半像素）；统一用父级字号作为绝对行高对齐中线 */
  --live-status-line: var(--fp-font);

  display: inline-flex;
  align-items: center;
  gap: fp(4px, 7px);
  flex: 0 1 auto;
  min-width: 0;
  padding: fp(2px, 5px) fp(7px, 12px);
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1;
  white-space: nowrap;
  overflow: hidden;
  user-select: none;
}

/* 在线人数是胶囊里优先级最低的一段：位置不够时只有它收缩并省略（空间真让出去，
   不是「留着空档只是不画字」），宽度够就完整显示 */
.live-online {
  flex: 0 1 auto;
  min-width: 0;
  margin-left: 1px;
  font-size: var(--fp-font-sm);
  line-height: var(--live-status-line);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 弹幕缺口的空态：只解释不催促（可能只是官方还没开播），em 性弱于在线人数 */
.live-danmaku-hint {
  flex: 0 1 auto;
  min-width: 0;
  padding-left: fp(2px, 4px);
  font-size: var(--fp-font-sm);
  line-height: var(--live-status-line);
  opacity: 0.7;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 公演直播源角标：只说明当前来自 48 还是 B 站，弱化到不抢 LIVE/时长 */
.live-source {
  flex: 0 0 auto;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.12);
  font-size: var(--fp-font-sm);
  line-height: var(--live-status-line);
  opacity: 0.9;
}

.live-source.is-bilibili {
  color: #ff9ccf;
  background: rgba(251, 114, 153, 0.16);
}

/* 画质切换：与倍速同款锚点 + 上浮面板（位于 MiniControls #quality 插槽，不放进可收缩的 .live-status） */
.mini-quality {
  position: relative;
  flex-shrink: 0;

  &__btn {
    width: auto;
    min-width: 0;
    padding: 0 fp(5px, 7px);
    border-radius: var(--radius-pill);
    font-size: var(--fp-font-sm);
    font-weight: 600;
    color: rgba(255, 255, 255, 0.86);

    &.is-open {
      background: var(--player-glass-hover);
    }

    &.is-active {
      color: var(--brand-secondary);
    }

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }
  }

  &__chevron {
    width: fp(11px, 13px);
    height: fp(11px, 13px);
    margin-left: fp(1px, 2px);
    transition: transform 0.15s ease;

    &.is-open {
      transform: rotate(180deg);
    }
  }

  &__panel {
    position: absolute;
    bottom: calc(100% + #{fp(1px, 2px)});
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: fp(180px, 240px);
    overflow-y: auto;
    padding: fp(4px, 5px);
    border-radius: fp(10px, 12px);
    background: var(--player-glass-bg);
    box-shadow: inset 0 0 0 1px var(--player-glass-ring);
    z-index: 35;
  }

  &__option {
    padding: fp(3px, 4px) fp(9px, 11px);
    border: none;
    border-radius: var(--radius-xs);
    font-family: inherit;
    font-size: var(--fp-font-sm);
    color: rgba(255, 255, 255, 0.86);
    background: transparent;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 0.15s ease,
      color 0.15s ease;

    &:hover {
      color: #fff;
      background: var(--player-glass-hover);
    }

    &.is-current {
      font-weight: 600;
      color: var(--brand-secondary);
      background: rgba(255, 255, 255, 0.1);
    }

    &.is-disabled,
    &:disabled {
      color: rgba(255, 255, 255, 0.32);
      background: transparent;
      cursor: not-allowed;
    }
  }
}

/* 弹幕开关：开启时图标转舞台玫粉 */
.danmaku-toggle.is-on {
  color: var(--brand-secondary);
}

/* 发送开关：激活（输入条展开）时整钮转实色红底、图标反白，hover 不改（保持「正在发」） */
.danmaku-send-toggle {
  color: var(--brand-secondary);

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }

  /* 成员房间禁言：视觉置灰但保留点击（点击 toast 说明原因，与未登录弹幕开关同款） */
  &.is-disabled {
    opacity: 0.45;

    &:hover,
    &:active {
      background: transparent;
      transform: none;
    }
  }
}

.danmaku-compose {
  position: absolute;
  /* 层级在控制条（20）之上、悬浮按钮（30）之下：输入条只与胶囊上下相邻，不参与争抢 */
  z-index: 22;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(var(--fp-control-gap) + var(--fp-capsule-btn) + 2 * var(--fp-capsule-pad) + var(--dm-compose-gap));
  width: min(calc(100% - 2 * #{fp(12px, 18px)}), 520px);
  display: flex;
  align-items: center;
  gap: var(--fp-capsule-pad);
  /* 上下内距与胶囊同源：输入条总高恒等于胶囊高，气泡层的避让量才不用跟着分辨率改 */
  padding: var(--fp-capsule-pad) var(--fp-capsule-pad) var(--fp-capsule-pad) #{fp(7px, 12px)};
  border-radius: var(--radius-pill);
  background: var(--player-glass-bg);
  box-shadow: inset 0 0 0 1px var(--player-glass-ring);
}

.danmaku-compose__input {
  flex: 1;
  min-width: 0;
  /* 去掉原生控件外观：窗口无边框，原生 input 的浅色底在视频上过亮 */
  border: none;
  background: transparent;
  color: #fff;
  font-family: inherit;
  font-size: var(--fp-font);
  line-height: 1.2;
  outline: none;
}

.danmaku-compose__input::placeholder {
  color: rgba(255, 255, 255, 0.55);
}

.danmaku-compose__send {
  flex-shrink: 0;
  height: var(--fp-capsule-btn);
  padding: 0 #{fp(9px, 14px)};
  border: none;
  border-radius: var(--radius-pill);
  background: var(--brand-secondary);
  color: #fff;
  font-family: inherit;
  font-size: var(--fp-font-sm);
  cursor: pointer;
}

.danmaku-compose__send:disabled {
  /* 置灰只降不透明度、不改底色：深色胶囊里换底色会显得按钮消失 */
  opacity: 0.45;
  cursor: default;
}

.danmaku-float-toggle {
  color: rgba(255, 255, 255, 0.72);
  &.is-on {
    color: var(--brand-secondary);
  }
}

/* 送礼默认用互动榜同款金色；弹框展开时与发送弹幕开关同款实色常亮，移入弹框也不回退。 */
.gift-toggle {
  color: #f7ba2a;

  &.is-on,
  &.is-on:hover {
    background: var(--color-lives);
    color: #fff;
  }
}

/* 送礼可用时，小窗最多 8 个按钮，优先保留时长。 */
@media (width < 390px) {
  .has-gifts .live-online {
    display: none;
  }
}

@media (width < 340px) {
  .has-gifts {
    --fp-capsule-btn: clamp(20px, calc((100vw - 80px) / 9), 25px);

    .live-label {
      display: none;
    }

    .live-status {
      --live-status-line: var(--fp-font-sm);

      padding-inline: 4px;
      gap: 3px;
      font-size: var(--fp-font-sm);
    }
  }
}

@media (width < 260px) {
  .has-gifts:has(.danmaku-float-toggle) .live-status {
    display: none;
  }
}

/* 互动榜开关激活时转金色。 */
.live-panel-toggle.is-on {
  color: #f7ba2a;
}

/* 收起态：一条可点的摘要胶囊，圆角和底色与展开面板同源 */
.live-panel-summary {
  flex: none;
  display: flex;
  align-items: center;
  gap: fp(4px, 6px);
  box-sizing: border-box;
  max-width: min(100%, fp(232px, 288px));
  padding: fp(4px, 7px) fp(8px, 11px);
  border: 0;
  border-radius: fp(9px, 13px);
  background: rgba(0, 0, 0, 0.72);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1);
  color: #fff;
  font: inherit;
  font-size: var(--fp-font);
  line-height: 1.4;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.8);
    box-shadow: inset 0 0 0 1px rgba(247, 186, 42, 0.36);
  }
}

.live-panel-summary__icon {
  flex: none;
  font-size: fp(16px, 20px);
  color: #f7ba2a;
}

.rank-collapsed__gift {
  flex: none;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.rank-collapsed__avatars {
  display: flex;
  align-items: center;
}

.rank-collapsed__avatar {
  flex: none;
  margin-left: fp(-6px, -8px);
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.78);

  &:first-child {
    margin-left: 0;
  }
}

.live-panels {
  position: absolute;
  /* left / top 由脚本注入（useDanmakuLayer.topLeft）：锚画面左边缘、贴窗口顶，与气泡层同一内缩量。
     right / bottom 约束容器可用范围，窄窗按容器宽度收窄，避免与右上角操作按钮抢位 */
  right: var(--fp-inset);
  bottom: calc(var(--fp-control-gap) + var(--dm-compose-clearance));
  container-type: inline-size;
  z-index: 29;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--fp-gap);
  pointer-events: none;

  > * {
    pointer-events: auto;
  }
}

.live-panel {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: min(100%, fp(232px, 288px));
  max-height: 45%;
  min-height: 0;
  padding: fp(7px, 12px) fp(8px, 14px);
  border-radius: fp(9px, 13px);
  /* 实色深底（非磨砂）：悬在视频上的 backdrop-filter 每帧成本高，加深底色压画面 */
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1.4;
  user-select: none;
}

@container (width < 420px) {
  .live-panel:first-child,
  .live-panel-summary:first-child {
    margin-top: calc(var(--fp-btn) + var(--fp-gap));
  }
}

.live-panel__title {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--fp-gap);
  width: 100%;
  padding: 0 0 fp(5px, 8px);
  margin: 0 0 fp(3px, 6px);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  font: inherit;
  font-weight: 600;
  color: #f7ba2a;
  transition:
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    color: #ffd166;
    border-bottom-color: rgba(247, 186, 42, 0.42);
  }
}

.live-panel__heading,
.live-panel__collapse {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.live-panel__collapse {
  flex-shrink: 0;
  margin-left: auto;
}

.live-panel__sources {
  display: inline-flex;
  align-items: center;
  gap: fp(2px, 4px);
  min-width: 0;
}

.live-panel__source {
  padding: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  font-weight: 500;
  line-height: inherit;
  color: rgba(255, 255, 255, 0.52);
  background: transparent;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: rgba(255, 255, 255, 0.88);
  }

  &.is-active {
    color: #f7ba2a;
    font-weight: 600;
    cursor: default;
  }

  &:focus-visible {
    outline: 2px solid #f7ba2a;
    outline-offset: 2px;
  }
}

.live-panel__source-sep {
  color: rgba(255, 255, 255, 0.32);
  font-weight: 400;
}

.live-panel__end {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  margin-left: auto;
}

/* 累计礼物流水（LIVEUPDATE.allMoney）：标题行右端，金色与贡献值列同语言 */
.live-panel__meta {
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.live-panel__body {
  overflow-y: auto;
  padding-block: fp(1.5px, 3px);
}

.live-panel__chevron {
  flex: none;
  color: rgba(255, 255, 255, 0.68);
  transition:
    color 0.15s ease,
    transform 0.15s ease;

  &.is-open {
    transform: rotate(180deg);
  }
}

.live-panel__title:hover .live-panel__chevron {
  color: #fff;
}

.live-panel-summary:focus-visible,
.live-panel__heading:focus-visible,
.live-panel__collapse:focus-visible,
.live-panel-toggle:focus-visible {
  outline: 2px solid #f7ba2a !important;
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .live-panel-summary,
  .live-panel__chevron {
    transition: none;
  }
}

.rank-panel__row {
  display: flex;
  align-items: center;
  gap: fp(5px, 8px);
  line-height: 1.4;

  & + & {
    margin-top: fp(3px, 6px);
  }
}

/* 序号与尾部徽标按 em 定宽：字号已随浮层曲线走，宽跟着字号走即可，不必再写一条曲线 */
.rank-panel__index {
  flex: none;
  min-width: 1.35em;
  text-align: center;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}

.rank-panel__index.is-top {
  font-weight: 600;
  color: #f7ba2a;
  opacity: 1;
}

/* 头像：无图 / 加载失败时回退用户名首字母占位（宽度即行高，随面板一同放大） */
.rank-panel__avatar {
  flex: none;
  width: fp(18px, 24px);
  height: fp(18px, 24px);
  border-radius: 50%;
  object-fit: cover;
}

.rank-panel__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: var(--fp-font-sm);
  font-weight: 600;
}

.rank-panel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 尾部元信息（等级 + 贡献值）：flex:none 贴右，不随昵称伸缩 */
.rank-panel__meta {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--fp-gap);
}

/* 等级徽标 */
.rank-panel__level {
  flex: none;
  min-width: 3.2em;
  padding: 0 5px;
  box-sizing: border-box;
  border-radius: var(--radius-pill);
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.5;
  text-align: center;
  color: #fff;
  background: var(--gradient-brand);
}

/* 贡献值：金色数字列，定宽右对齐 + tabular-nums */
.rank-panel__money {
  flex: none;
  min-width: 3.1em;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.36;
  color: #f7ba2a;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* 悬浮按钮（录制）与右上角容器样式为全局 .player-actions / .action-btn，见 app.scss */

.live-dot {
  width: fp(7px, 10px);
  height: fp(7px, 10px);
  border-radius: 50%;
  background: var(--color-lives);
  animation: live-pulse 1.6s ease-in-out infinite;
}

.live-label {
  font-weight: 600;
}

.live-elapsed {
  font-variant-numeric: tabular-nums;
  opacity: 0.9;
}

@keyframes live-pulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 rgba(244, 63, 94, 0.5);
  }

  50% {
    opacity: 0.72;
    box-shadow: 0 0 0 4px rgba(244, 63, 94, 0);
  }
}
</style>
