/**
 * lite 差异（跟版合并时必读）：
 * - 房间列表快照：上一轮成功首灌的列表落 localStorage，冷启动首帧先水合、随后由权威结果整体覆盖；
 *   列表复用仍靠 listSignature + listNeedsReload，上游这段（含 followSignature）必须保留。
 * - 门禁判据在 Rust：上游 TS 的 classifyChannelGate 由 room.rs 实现，渲染层只经
 *   pocketGetRoomGate 取定性结果；改门禁口径要改 Rust，别在这里补一份 TS 版。
 * - 发送 / 删除保留：sendMessage（24/10 + ACK 回显）与 deleteOwnMessage（HTTP 删除）已接主进程。
 */

/**
 * 口袋「房间」页编排层：左侧关注成员房间列表 + 右侧房间消息流。
 *
 * 数据来源（与参考实现 yk1z/yaya_msg 同思路，落地在 desktop48 既有管道上）：
 * - 关注名单：口袋账号关注 ID（friendships/friends/id，只给 ID）∪ 本地关注名单，
 *   成员详情（头像/昵称/队伍）由本地成员目录反查——接口本身不返回这些；
 *   名单里可能混着官方号（袋王 / 各团官方号），它们不在成员名录里，
 *   回退 officialInfo（见 member-directory 的 findOfficialAccount）取真名与头像，
 *   其余口径与成员房间完全一致（同样解析频道、拉预览、计未读、参与排序，不另立档位）；
 *   被屏蔽的成员从这份并集里整体剔除（屏蔽优先，见 loadFollowedIds），
 *   屏蔽名单变化时左列条目就地摘除、右侧消息流一并收起（见 watch(blockedMembers)）；
 * - 房间频道：im/server/jump（starId=成员 userId）解析出 team server + channel，
 *   即口袋 App「房间」tab 里该成员的留言频道。解析不出频道 = 成员没有房间
 *   （含房间已关闭/被回收：同样解析不出频道，一并过滤，进不了列表）；
 *   首灌走批量 IPC（主进程缓存），懒解析/临时房间仍单发；
 * - 房间预览：日常更新来自主进程检测轮广播（pocketUnreadBatch.previews 镜像，见
 *   stores/pocket-unread 的 roomPreviews），首灌与手动刷新仍一次性批量拉取
 *   （im/team/classic/last/message/get，一次请求）；
 * - 房间消息：im/team/message/list/{homeowner,all} HTTP 拉取（msgTime 倒序，nextTime 游标翻历史），
 *   对应「只看房主 / 全部消息」两档范围；homeowner 会混入官方系统账号，已过滤。
 *   实时消息走 QChat 长连接（另一套 NIM 协议，见 main/pocket48/nim-qchat.ts）：
 *   进房订阅、收发消息与删除自己，推送（24/11）与 5s 轮询按 msgIdClient 双源去重，
 *   轮询同时是实时链路的兜底（断线 / 未识别类型的消息都靠它补齐）；
 * - 临时房间：成员详情卡底栏入口经 `/rooms?member=<userId>` 带进来的成员，可能不在关注
 *   名单里，只活在本次会话内存中（见 openTemporaryRoom / closeTemporaryRoom），
 *   频道解析缓存见 services/room-channel.ts。
 *
 * 失败一律静默降级：频道解析/消息拉取失败只影响右侧消息区，左侧列表照常可用；
 * 唯一例外是 token 失效（重新登录才能恢复），直接上抛让整页报错。
 */
import type { PocketRoomFollowSource } from '@common/pocket-rooms'
import type { PocketRoomBatch, PocketRoomChannel, PocketRoomGate, PocketRoomLastMessage, PocketRoomPermission, PocketRoomQChatStatus, PocketRoomQuestion, PocketRoomReplyTarget, PocketServerChannel, PocketServerDetail } from '@preload/ipc-contract'
import type { LiveListItem } from '@renderer/services/api-types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { RoomClosureVerdict } from '@renderer/utils/room-closure'
import type { RoomSnapshotRow } from '@renderer/utils/room-list-snapshot'
import { mergeFollowedIds, OFFICIAL_POCKET_USER_ID } from '@common/pocket-rooms'
import EventBus from '@renderer/services/event-bus'
import { resolveMemberRoomChannel } from '@renderer/services/room-channel'
import useFloatPlayersStore from '@renderer/stores/float-players'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useBlockedMembersStore, useFollowedMembersStore } from '@renderer/stores/member-flags'
import { pocketAccountKey, pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { latestUnreadTimeOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { debugLog, perfLog } from '@renderer/utils/debug'
import { createRoomQChatPreview } from '@renderer/dev/room-qchat-preview'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { isPlaceholderText, liveShareTitle, normalizePocketRoomMessage, normalizePocketRoomPreview, normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { pickClosureHints, resolveRoomClosure } from '@renderer/utils/room-closure'
import { parseRoomListSnapshot, ROOM_LIST_SNAPSHOT_KEY, serializeRoomListSnapshot } from '@renderer/utils/room-list-snapshot'
import { MESSAGE_POLL_MS, shouldSkipMessagePoll } from '@renderer/utils/room-message-poll'
import { advanceRoomHistoryState, mergeRoomMessageStream, resetHistoryStateAfterTrim, resolveMessageQueryCursor } from '@renderer/utils/room-message-stream'
import { isRoomServerIconCacheFresh, parseRoomServerIconCache, ROOM_SERVER_ICON_CACHE_KEY, serializeRoomServerIconCache } from '@renderer/utils/room-server-icon-cache'
import { isRoomClosed } from '@renderer/utils/room-status'
import { isSmallRoomUnlocked, markSmallRoomUnlocked, unmarkSmallRoomUnlocked } from '@renderer/utils/small-room-unlock'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { useDocumentVisibility, useIntervalFn } from '@vueuse/core'
import { computed, getCurrentInstance, nextTick, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, watch } from 'vue'

/** 左侧房间条目 */
export interface PocketRoom {
  userId: number
  nickname: string
  avatar: string
  teamName: string
  teamColor: string
  /** 房间频道（首灌批量解析，选中/轮询直接用） */
  serverId: string
  channelId: string
  /** 左列预览：频道最新一条消息文案；空串 = 暂无消息 */
  preview: string
  /**
   * 预览对应消息时刻（0 = 未知）。批量预览接口不回该字段，实际只用于选中房间轮询的单调比较；
   * 跨来源（批量 / 轮询）的先后由 refreshRoomPreviews 按来源划分所有权，不靠这个值。
   */
  previewTime: number
  /** 匹配到的在直播；null = 未开播（房间留言流与直播与否无关，仍可查看） */
  live: LiveListItem | null
  /** 关注来源；临时房间缺省（不属于关注名单） */
  followSource?: PocketRoomFollowSource
  /**
   * 临时房间（成员详情卡入口带过来的）：成员不在关注名单里，只活在本次会话内存中，
   * 不写关注名单、不落盘，撤掉条目即消失。见 openTemporaryRoom。
   */
  temporary?: boolean
}

/** 右侧消息区状态 */
export type PocketRoomChatStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 同房重选时强制重枚举小房间的最小间隔（同一成员） */
const SAME_ROOM_RECHECK_MS = 60_000
/** 昵称排序用的中文 Collator（与 localeCompare(x, 'zh') 同口径，但只构造一次） */
const zhCollator = new Intl.Collator('zh')
/**
 * 发送冷却下限（与主进程 pocket-room-qchat.ts 的 SEND_INTERVAL_MS 同值）。
 * 实际冷却取 max(本值, 服务端房间级 cdTime)：cdTime 才是真实的限流窗口，
 * 这里只镜像成按钮禁用态，避免用户点了才被拒。
 */
const SEND_COOLDOWN_MS = 1500

/** 右侧消息范围：member = 只看房主发言（homeowner 接口），all = 全部用户发言（all 接口） */
export type PocketRoomMessageScope = 'member' | 'all'

/** 右侧消息视图：room = 大房间留言流（默认），small = 小房间（暗号频道问答流） */
export type PocketRoomViewMode = 'room' | 'small'

/** 门禁缓存时长：赠送门槛按整点刷新，缓存太久会让刚解锁的小房间一直进不去 */
const SMALL_GATE_TTL = 5 * 60 * 1000
/** 锁定态自动重查门禁的间隔（暗号通过后服务端权限可能延迟生效） */
const SMALL_GATE_RECHECK_MS = 60_000
/** 暗号校验通过后确认门禁解除的轮询延迟（ms） */
const SMALL_GATE_CONFIRM_DELAYS = [0, 750, 2000] as const

/** 频道已不存在：房主更新/删除小房间后旧频道即此结局（服务端原文，与主进程同一判据） */
function isChannelMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('频道不存在')
}

export function usePocketRooms() {
  const inComponent = !!getCurrentInstance()
  const { refreshFollowedMembers, followedMembers } = useFollowedMembersStore()
  /** 屏蔽名单（本地可见性偏好，与关注正交）：左列过滤 + 条目的就地摘除都读这一份 */
  const { blockedMembers, ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
  const { findMemberByUserId, findOfficialAccount } = useMemberDirectoryStore()
  /** 未读镜像（主进程唯一真相）：左列排序与角标共用同一判据，见 sortRooms */
  const { unreadRooms, closedChannels, roomPreviews } = usePocketUnreadStore()
  /** 置顶名单（本地展示偏好）：参与 sortRooms，变化即重排 */
  const { pinnedIds, isRoomPinned } = useRoomPinsStore()
  const {
    liveByUserId,
    liveIdSet,
    refreshLiveStatus,
    ensureLiveStatusFresh,
    acquireLiveStatusPolling,
  } = useLiveStatusStore()

  const rooms = ref<PocketRoom[]>([])
  /** 页面是否处于 keep-alive 激活态：共享直播轮询只在可见房间页运行 */
  const pageActive = ref(false)
  /** 窗口可见性：隐藏/最小化时暂停消息轮询，恢复可见立即补拉 */
  const documentVisibility = useDocumentVisibility()
  /** 当前页持有的共享直播轮询释放函数 */
  let releaseLiveStatusPolling: (() => void) | null = null
  /** 首灌（关注 + 直播）中 */
  const loading = ref(false)
  /** 直播状态轮询中 */
  const liveRefreshing = ref(false)
  /** 首灌失败原因；空串 = 无失败 */
  const loadError = ref('')
  /** 口袋关注拉取失败原因（降级为本地名单时给一行提示）；空串 = 无 */
  const pocketFollowError = ref('')
  /**
   * 本页最近一次拿到的口袋关注 ID（权威名单）。本地关注名单变化时用它区分
   * local / both / pocket，无需再打一次账号接口；load() 整体替换，账号关注操作增量维护。
   */
  const pocketFollowIds = ref<Set<number>>(new Set())
  /** 被过滤掉的房间数（无房间 / 已关闭）；左列给一行说明，避免「关注了却看不到」的困惑 */
  const hiddenRoomCount = ref(0)
  /** 是否已登录（登录态镜像；未登录时页面展示登录引导） */
  const loggedIn = computed(() => pocketAuthState.value.loggedIn)
  /**
   * 临时房间：成员详情卡底栏入口经路由 query 带过来的成员（可能不在关注名单里）。
   * 只活在本次会话的内存中，不进关注名单、不落盘；撤掉条目即消失（见 closeTemporaryRoom）。
   */
  const temporaryRoom = ref<PocketRoom | null>(null)

  const selectedUserId = ref<number | null>(null)
  /**
   * 消息流用 shallowRef：单条消息对象归一化后不再被修改（删除/合并都是整数组替换），
   * 深度代理只会让模板里每个字段读取都过一层 Proxy，并把整个数组变成全量依赖。
   */
  const messages = shallowRef<PocketRoomMessageView[]>([])
  const chatStatus = ref<PocketRoomChatStatus>('idle')
  const chatStatusText = ref('')
  /** 更早历史是否已到头（加载更多按钮的禁用态） */
  const historyExhausted = ref(false)
  /** 加载更多中（按钮 loading 态） */
  const loadingMore = ref(false)

  /**
   * 房间精华消息（房主 / 管理员置顶的那批，口袋 App 房间顶部的「精华」）。
   * 按 msgTime **倒序**存：[0] 是最新一条，顶部精华条直接取它；弹层按同一顺序列出。
   * 只在进入房间 / 切频道时拉一页，不随 5s 消息轮询复查——精华是低频变更的内容，
   * 复查会让每个房间每次停留都多打一个请求。
   */
  const essenceMessages = ref<PocketRoomMessageView[]>([])
  /** 精华拉取中（弹层「加载更多」按钮的 loading 态；首屏拉取不阻塞任何界面） */
  const essenceLoading = ref(false)
  /** 精华是否已到头（弹层「加载更多」按钮的显隐） */
  const essenceExhausted = ref(false)
  /** 更早精华的游标；0 = 没有更多 */
  let essenceCursor = 0
  /** 精华按频道缓存：大小房间互切、重进同一房间不必重拉；登出 / 换号时清空 */
  const ESSENCE_CACHE_MS = 5 * 60_000
  const essenceCache = new Map<string, { messages: PocketRoomMessageView[], cursor: number, exhausted: boolean, at: number }>()

  /** 当前房间的频道（轮询/加载更多用）；null = 未选中或解析失败 */
  let activeChannel: { serverId: string, channelId: string } | null = null

  // ===== 房间发言（QChat 长连接）=====
  /**
   * 当前频道的发言权限（room/info 的 userFunction，服务端按当前账号算好）。
   * null = 未知（还没拉到 / 未登录 / 小房间暗号未通过 / 接口异常）——一律按可发言处理，
   * 让服务端拒绝兜底；只有明确 false 才禁用输入。
   */
  const roomPermission = ref<PocketRoomPermission | null>(null)
  /**
   * 能否在本房间发文字：false = 房主开了房间级禁言（或个人禁言）。
   * 供输入框直接显示禁言态并拦住发送。
   */
  const canSpeak = computed(() => roomPermission.value?.sendText !== false)
  /**
   * 房间送礼入口只看 room/info 的 sendGift：未知 / 缺失 / 非 true 一律不显示，
   * 与发言的「未知按可发言」相反。真正的发送复核仍在 Rust 现查 room/info。
   */
  const canSendGift = computed(() => roomPermission.value?.sendGift === true)
  /** 正在拉权限的频道 id：切房后旧回包不得覆盖新房间 */
  let permissionChannelId = ''
  /**
   * 进房 room/info 的实时关闭结论，按 channelId 存（大小房间互不污染）：`'open'` = 确认未关闭、
   * `'closed'` = 确认已关闭。存档频道一律取主进程快照，这里只记判定。
   */
  const closureOverrides = ref<Record<string, 'open' | 'closed'>>({})
  /**
   * 主进程关闭频道快照 → userId → 关闭前的留言频道（线索，未经复核）。
   * 归属只到 server 一级：同一 server 下的旧房间 / 小房间关闭时也会落到成员头上，
   * 所以它不能直接当关闭判据（见 verifyClosureHints 与 resolveRoomClosure）。
   */
  const snapshotClosed = computed(() => pickClosureHints(closedChannels.value, rooms.value))
  /** 成员主频道对应的 room/info 实时关闭结论（channelId → userId 反查，保持按成员 O(1) 判定） */
  const bigRoomClosureOverrides = computed(() => {
    const byUser = new Map<number, 'open' | 'closed'>()
    for (const room of rooms.value) {
      const override = closureOverrides.value[room.channelId]
      if (override)
        byUser.set(room.userId, override)
    }
    return byUser
  })
  /** 左列每个成员的当前频道：复核结论按 channelId 记，需要 userId → channelId 的反查 */
  const currentChannelIds = computed(() => {
    const map = new Map<number, string>()
    for (const room of rooms.value) {
      if (room.channelId)
        map.set(room.userId, room.channelId)
    }
    return map
  })
  /**
   * 关闭线索的复核结论：channelId → 当前频道是否确实关闭（room/info 的 hasMsgBoard）。
   * 快照只按 serverId 归属，同一 server 下的旧房间 / 小房间频道关闭时同样会被登记，
   * 单凭它标「已关闭」会把还活着的房间一起误标（柳雨呈 35967261 与已关闭的小房间 41128503 同 server）。
   */
  const closureVerdicts = ref<Record<string, RoomClosureVerdict>>({})
  /** 已复核过的频道：同一频道每次启动只复核一次，不随未读广播重复打接口（'failed' 也算已复核） */
  const closureChecked = new Set<string>()
  /** 复核在途：快照连续更新时不并发打同一频道 */
  const closureChecking = new Set<string>()
  /** 该成员是否有「同 server 别的频道已关闭」的快照线索（可能误归属，需复核） */
  function hasClosureHint(room: PocketRoom): boolean {
    return !!snapshotClosed.value.get(room.userId) && closureOverrides.value[room.channelId] !== 'open'
  }
  /**
   * 用当前频道的 room/info 复核关闭线索：房间里有没有留言板才是判据，
   * 不能凭同一 server 下别的频道（旧房间 / 小房间）的关闭记录就标「已关闭」。
   * 只复核带线索的房间——没有线索的本来就按未关闭展示，全量复核等于首灌多打 40 个请求。
   */
  async function verifyClosureHints(): Promise<void> {
    const pending = rooms.value.filter(room => !!room.channelId
      && hasClosureHint(room)
      && !closureVerdicts.value[room.channelId]
      && !closureChecked.has(room.channelId))
    if (!pending.length)
      return
    let settled = false
    for (const room of pending) {
      const channelId = room.channelId
      if (closureChecking.has(channelId))
        continue
      closureChecking.add(channelId)
      try {
        const permission = await window.mainAPI.pocketGetRoomPermissions(channelId)
        closureVerdicts.value[channelId] = isRoomClosed(permission?.hasMsgBoard ?? null) ? 'closed' : 'open'
      }
      catch (error) {
        // 服务端直说关闭：本身就是结论；其余（网络 / 协议异常）只记复核失败，线索照旧兜底
        const message = error instanceof Error ? error.message : String(error)
        closureVerdicts.value[channelId] = message.includes('关闭') ? 'closed' : 'failed'
      }
      finally {
        closureChecking.delete(channelId)
        closureChecked.add(channelId)
        settled = true
      }
    }
    // 结论落地后：沉底规则与左列预览都要按新结论重算（预览取回当前频道那条）
    if (settled) {
      sortRooms(rooms.value)
      applyMirrorPreviews()
    }
  }

  /** 官方账号（officialInfo）的 userId：袋王 / 各团官方号没有留言板，jump 退到的直播频道 hasMsgBoard=0，会被通用关闭判据误标「已关闭」 */
  const officialIds = ref<Set<number>>(new Set())
  async function loadOfficialIds() {
    try {
      const payload = await window.mainAPI.getAllMembers()
      officialIds.value = new Set((payload?.officials ?? [])
        .map(item => Number(item.userId))
        .filter(id => Number.isFinite(id)))
    }
    catch {
      // 名录读不到就按普通成员处理（宁可显示「已关闭」，也不把真关掉的房间误放出来）
    }
  }
  void loadOfficialIds()
  // 名录更新（syncInfo 落库）后官方号集合可能变化，与成员名录缓存同口径失效重取
  const onMembersUpdated = () => void loadOfficialIds()
  EventBus.on('members-updated', onMembersUpdated)
  onScopeDispose(() => EventBus.off('members-updated', onMembersUpdated))
  /** 官方号的频道形态（直播频道，无留言板）不适用通用关闭判据，一律按未关闭展示 */
  const isOfficialAccount = (userId: number | null): boolean => userId !== null && officialIds.value.has(userId)

  /**
   * 成员大房间关闭态：undefined = 未关闭，null = 已关闭但还没解析到存档频道（历史仍在旧频道）。
   * 只看大房间主频道的实时结论与主进程快照，不被小房间的关闭态影响。
   */
  function closureOf(userId: number | null): PocketRoomChannel | null | undefined {
    if (userId === null || isOfficialAccount(userId))
      return undefined
    const channelId = currentChannelIds.value.get(userId)
    return resolveRoomClosure({
      archive: snapshotClosed.value.get(userId) ?? null,
      verdict: channelId ? closureVerdicts.value[channelId] : undefined,
      override: bigRoomClosureOverrides.value.get(userId),
    })
  }
  /** 已关闭房间的历史留言频道；null = 未关闭或没解析到 */
  function archiveChannelOf(userId: number | null): PocketRoomChannel | null {
    return closureOf(userId) ?? null
  }
  /** 左列标记用：该成员的房间是否已关闭 */
  function isRoomClosedOf(userId: number): boolean {
    return closureOf(userId) !== undefined
  }
  /**
   * QChat 连接状态：进房即订阅，状态由主进程经 pocketRoomBatch 推进
   * （connecting → connected；断线 disconnected → reconnecting）。未 connected 时发送不可用。
   */
  const qchatStatus = ref<PocketRoomQChatStatus>('disconnected')
  /** 连接状态附言（重连次数 / 失败原因）；空串 = 无 */
  const qchatHint = ref('')
  /** 已订阅的 QChat 频道（同步中的在途值以 activeChannel 为准，见 syncQChatChannel） */
  let qchatChannel: { serverId: string, channelId: string, readOnly: boolean } | null = null
  /** 发送中（防重复提交；按钮 loading 态） */
  const sendBusy = ref(false)
  /**
   * 发送冷却剩余毫秒（与主进程 SEND_INTERVAL_MS 同口径的镜像）：主进程按会话限流，
   * 渲染层照抄一份只为按钮禁用态与倒数文案——真遇到并发发送，主进程的拒绝是最终防线。
   */
  const sendCooldownLeft = ref(0)
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined
  /** 回复态：选中了某条消息准备回复；null = 普通发言（输入条上方显示引用摘要） */
  const replyTarget = ref<PocketRoomReplyTarget | null>(null)
  /** 已加载消息的去重键集合：轮增量与翻历史共用，防重复插入 */
  let messageKeys = new Set<string>()
  /**
   * 被自己删除的消息 id：只用于「不再放回屏上」（服务端传播延迟内轮询回包还会带上）。
   * 不能继续依赖 messageKeys——窗口裁剪会撤掉被裁消息的去重键，那样删掉的消息会被拉回来。
   */
  const deletedMessageIds = new Set<string>()
  /**
   * 窗口裁剪闸门：只在贴底跟播时裁。上翻浏览历史时裁掉头部会让视口整体上跳，
   * 由页面按滚动位置实时设置（见 Rooms.vue 的 atBottom 联动）。
   */
  const messageTrimAllowed = ref(true)
  /** 更早历史游标；0 = 下次上翻改用最早持有消息作探测游标（非「没有更多」） */
  let historyCursor = 0
  /** 上翻连续零新增计数，达 HISTORY_MISS_LIMIT 判到头；任何切房/换口径/有新增都归零 */
  let historyMissStreak = 0
  /** 消息整批换掉的代号（清空 / replace 拉取各 +1）：消费方据此区分「追加」与「换了一批」 */
  const chatEpoch = ref(0)
  /** 消息范围（见 PocketRoomMessageScope）；切房时官方号默认 all，其余默认 member */
  const messageScope = ref<PocketRoomMessageScope>('member')
  /** 切换消息范围后的重拉中：房间与连接仍就绪，输入条不能随 loading 隐藏 */
  const scopeReloading = ref(false)
  /** selectRoom 复位默认范围时置位：这次赋值不是用户切档，不触发 watcher 重拉/重开 */
  let suppressScopeReload = false
  /** 大房间 / 小房间视图（见 PocketRoomViewMode）；切换时换频道重拉 */
  const viewMode = ref<PocketRoomViewMode>('room')
  /** 选中成员的小房间频道；null = 未发现（主进程归属自愈只认 lastMsgList 回包里出现过的频道） */
  const smallChannel = ref<PocketRoomChannel | null>(null)
  /** 小房间关闭态：room/info 实时结论优先，其次发现缓存里的 closed（hasMsgBoard=0） */
  const smallRoomClosed = computed(() => {
    // 官方账号频道 hasMsgBoard=0 是禁言/只读公告，不是房间关闭
    if (isOfficialAccount(selectedUserId.value))
      return false
    const channel = smallChannel.value
    if (!channel)
      return false
    const override = closureOverrides.value[channel.channelId]
    if (override === 'open')
      return false
    if (override === 'closed')
      return true
    return channel.closed === true
  })
  /** 当前小房间最新一条消息预览（主进程 lastMsgList 镜像；未解锁也能拿到，门禁页据此展示线索） */
  const smallRoomPreview = computed(() => {
    const channel = smallChannel.value
    if (!channel)
      return null
    const last = roomPreviews.value.get(channel.channelId)
    if (!last)
      return null
    const text = normalizePocketRoomPreview(last.msgContent)
    if (!text)
      return null
    return {
      text,
      starName: last.starName || '',
      msgTime: last.msgTime || 0,
    }
  })
  /** 当前选中房间是否已关闭（按当前视图对应频道判定，大小房间互不串台） */
  const roomClosed = computed(() =>
    viewMode.value === 'small'
      ? smallRoomClosed.value
      : closureOf(selectedUserId.value) !== undefined,
  )
  /** userId → 已发现的小房间频道缓存（只缓存命中；失效时由 dropSmallChannel 删除） */
  const smallChannelCache = new Map<number, PocketRoomChannel>()
  /**
   * 频道与 server 元数据（tab 频道名/图标 + 右侧频道资料卡）：连同所属 serverId 一起存，
   * 读取时校验归属——否则切成员后旧 server 的资料会顶到新房间上。
   */
  const channelMeta = ref<{ serverId: string, detail: PocketServerDetail | null, byId: Map<string, PocketServerChannel> }>({
    serverId: '',
    detail: null,
    byId: new Map(),
  })
  const channelMetaLoading = ref(false)
  /** serverId → 频道元数据缓存（含空频道表：接口通了但没给频道，不重复打接口） */
  const serverChannelMetaCache = new Map<string, { detail: PocketServerDetail, byId: Map<string, PocketServerChannel> }>()
  /** 当前小房间的暗号问题（channelId → 问题缓存，含 null：room/info 未被拦，即无门禁） */
  const smallQuestion = ref<PocketRoomQuestion | null>(null)
  const smallQuestionLoading = ref(false)
  const smallQuestionCache = new Map<string, { question: PocketRoomQuestion | null, at: number }>()
  /**
   * 当前小房间的门禁（含 null = 无门禁）。与暗号问题分开存：
   * 不可作答的门禁只说明、不给输入框，题面也只在暗号门禁下才有。
   */
  const smallGate = ref<PocketRoomGate | null>(null)
  const smallGateCache = new Map<string, { gate: PocketRoomGate | null, at: number }>()
  /** 服务端 403 / 暂无权限的原文：优先于门禁缓存展示，直到重新确认权限恢复 */
  const smallAccessDeniedMessage = ref('')

  /** 小房间只读预览：门禁未通过时用 QChat 24/16 历史展示消息，不解除门禁 */
  const smallPreviewMode = ref(false)
  const smallRoomQChatPreview = createRoomQChatPreview({
    getSelectedUserId: () => selectedUserId.value,
    getSmallChannel: () => smallChannel.value,
    getMessages: () => messages.value,
    isOwnMessage,
  })
  /**
   * 小房间是否需要暗号：已发现频道 + 确认被暗号拦下（拿到问题）+ 本进程未解锁。
   * 解锁态在 utils/small-room-unlock.ts（模块级，页面层重建不丢）；
   * 刻意与当前视图解耦——页签上的锁要在大房间视图下同样可见，
   * 否则「需要暗号」这件事只在切过去之后才暴露。
   */
  const smallRequiresAnswer = computed<boolean>(() =>
    !!smallChannel.value
    && smallQuestion.value !== null
    && !isSmallRoomUnlocked(smallChannel.value.channelId),
  )
  /** 不可作答的门禁：只能说明原因。`unknown` 不算（可能只是接口抽风，别把房间说死） */
  const smallGateNotice = computed<PocketRoomGate | null>(() => {
    if (smallAccessDeniedMessage.value)
      return { kind: 'unknown', status: 403, message: smallAccessDeniedMessage.value }
    const gate = smallGate.value
    if (!gate || gate.kind === 'question' || gate.kind === 'unknown')
      return null
    return gate
  })
  /** 锁定层是否展示：暗号（输入层）或不可作答的门禁（说明层） */
  const smallLocked = computed<boolean>(() =>
    viewMode.value === 'small'
    && (smallRequiresAnswer.value || smallGateNotice.value !== null),
  )
  /** 开发调试：开关开启且小房间处于锁定态时允许只读预览历史消息 */
  const smallPreviewAvailable = computed<boolean>(() =>
    smallRoomQChatPreview.enabled.value
    && viewMode.value === 'small'
    && !!smallChannel.value
    && !smallRoomClosed.value
    && smallLocked.value,
  )

  /** userId → 频道缓存：首灌批量解析后写入（懒解析 / 临时房间单发补入），选中/切回不重复解析 */
  const channelCache = new Map<number, { serverId: string, channelId: string }>()
  /** 首灌请求序号：丢弃过期回包，避免快速刷新时数据错乱 */
  let loadRequestId = 0
  /**
   * 上次首灌成功时的成员集合签名（见 followSignature）与完成时刻。
   * 切回页面时若签名未变且仍在复用窗口内，直接沿用当前列表。
   * 用内容签名而非「变化即脏」：load() 自己写入关注 / 屏蔽名单也会触发对应 watch，
   * 脏标记会被自己置位，复用永远不生效。
   */
  let listSignature = ''
  let listLoadedAt = 0
  /** 列表复用窗口：窗口内切回页面不整表重拉（直播 / 预览仍由各自的轮询与镜像维护） */
  const LIST_REUSE_MS = 60_000
  /**
   * 决定成员集合的全部输入：登录账号、本地关注、屏蔽名单、口袋账号关注镜像。
   * 任一变化都会改变签名，切回页面时据此整表重拉。
   */
  function followSignature(): string {
    const ids = (values: Iterable<number>) => [...values].sort((a, b) => a - b).join(',')
    return [
      pocketAuthState.value.userId,
      ids(followedMembers.value.map(entry => Number(entry.userId))),
      ids(blockedMembers.value.map(entry => Number(entry.userId))),
      ids(pocketFollowIds.value),
    ].join('|')
  }
  /** 切回页面是否需要整表重拉：列表空、超出复用窗口、或成员集合输入已变；加载中不重拉（会作废在途的那次） */
  function listNeedsReload(): boolean {
    if (loading.value)
      return false
    return rooms.value.length === 0
      || Date.now() - listLoadedAt > LIST_REUSE_MS
      || followSignature() !== listSignature
  }

  /** 选中请求序号：切人/卸载后丢弃在途解析与拉取回包，防消息串房 */
  let selectRequestId = 0

  /** 选中中的房间；null = 未选中或已不在列表 */
  const selectedRoom = computed<PocketRoom | null>(
    () => rooms.value.find(room => room.userId === selectedUserId.value) ?? null,
  )
  /** 当前真正打开的频道：小房间视图取小房间频道，大房间取选中成员的主频道；锁定 / 未解析为空 */
  const currentChannelId = computed(() => {
    if (viewMode.value === 'small')
      return smallLocked.value ? '' : smallChannel.value?.channelId ?? ''
    return selectedRoom.value?.channelId ?? ''
  })

  /** 大房间（选中成员主频道）的真实频道名；server/detail 未取到时回退 room/info channelName */
  const roomChannelName = computed(() => {
    const room = selectedRoom.value
    if (!room)
      return ''
    if (channelMeta.value.serverId === room.serverId) {
      const name = channelMeta.value.byId.get(room.channelId)?.channelName
      if (name)
        return name
    }
    const permission = roomPermission.value
    if (permission?.channelId === room.channelId && permission.channelName)
      return permission.channelName
    return ''
  })

  /** 小房间（暗号频道）的真实频道名；server/detail 未取到时回退发现缓存 / room/info channelName */
  const smallChannelName = computed(() => {
    const small = smallChannel.value
    if (!small)
      return ''
    if (channelMeta.value.serverId === small.serverId) {
      const name = channelMeta.value.byId.get(small.channelId)?.channelName
      if (name)
        return name
    }
    const permission = roomPermission.value
    if (permission?.channelId === small.channelId && permission.channelName)
      return permission.channelName
    return small.channelName || ''
  })

  /** 大房间频道图标（channelCustom.channelIcon 优先，其次 GroupChannel.icon）；空串 = 用通用图标兜底 */
  const roomChannelIcon = computed(() => {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return ''
    const channel = channelMeta.value.byId.get(room.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  })

  /** 小房间频道图标；空串 = 用通用图标 / 首字兜底 */
  const smallChannelIcon = computed(() => {
    const small = smallChannel.value
    if (!small || channelMeta.value.serverId !== small.serverId)
      return ''
    const channel = channelMeta.value.byId.get(small.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  })

  /** 当前房间所属 server 的详情（频道资料卡用）：仅当缓存归属匹配时返回 */
  const selectedServerMeta = computed<PocketServerDetail | null>(() => {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return null
    return channelMeta.value.detail
  })

  /** 口袋关注 ID；失败返回空数组并由调用方降级（不抛错） */
  async function loadPocketFollowedIds(): Promise<number[]> {
    try {
      return await window.mainAPI.pocketGetFollowedIds(pocketAccountKey(pocketAuthState.value))
    }
    catch (error) {
      pocketFollowError.value = error instanceof Error ? error.message : String(error)
      debugLog('pocket-rooms', '口袋关注拉取失败，降级为本地名单', error)
      return []
    }
  }

  /**
   * 左列成员：口袋关注 ID ∪ 本地关注 ID − 屏蔽名单。
   *
   * 减去屏蔽名单是「屏蔽优先」在房间页的落点：关注与屏蔽正交（见 composables/use-member-actions），
   * 账号关注照旧存在，但被屏蔽的成员不进左列——也就不必为它解析房间频道。
   */
  async function loadFollowedIds(): Promise<{ ids: number[], pocketIds: number[], followSourceOf: Map<number, PocketRoomFollowSource> }> {
    // 屏蔽名单必须先就位：isBlocked 在未加载的空名单上恒为 false，漏加载等于放行被屏蔽成员
    await ensureBlockedLoaded()
    // 首灌走 refresh 而非 ensureLoaded：store 是模块级单例，ensureLoaded 命中后
    // 不再重拉，页面首灌要的是「此刻」的名单（设置页/成员页改过关注后开页即生效）
    const [pocketIds, localEntries] = await Promise.all([
      loadPocketFollowedIds(),
      refreshFollowedMembers().then(() => followedMembers.value),
    ])
    return {
      ...mergeFollowedIds(pocketIds, localEntries.map(entry => entry.userId), isBlocked),
      pocketIds,
    }
  }

  /** 共享 store 的全站直播索引；force=true 用于手动刷新并绕过 120s 新鲜缓存。 */
  async function fetchLiveMap(force = false): Promise<Map<number, LiveListItem>> {
    await (force ? refreshLiveStatus(true) : ensureLiveStatusFresh())
    return liveByUserId.value
  }

  /**
   * 上次排序时「有未读」的成员集合：未读快照变化时据此判断要不要重排，
   * 见下方 watch(unreadRooms)。
   */
  let sortedUnreadIds = new Set<number>()

  /** 取列表中「有未读」的成员；判据与左列角标一致（大房间 + 小房间合计 > 0） */
  function collectUnreadIds(list: PocketRoom[]): Set<number> {
    const ids = new Set<number>()
    for (const room of list) {
      if (unreadCountOf(room.userId) > 0)
        ids.add(room.userId)
    }
    return ids
  }

  /**
   * 左列排序，七级判据：
   * 1. 临时房间恒置顶（用户刚点进来的那个，要第一眼看到）；
   * 2. 其次是用户手动置顶的成员（压过直播与未读：这是显式意图，见 stores/room-pins）；
   * 3. 已关闭的房间沉底——留言已停，没有「谁在说话」可看；
   * 4. 在直播的排在没直播的前面——「谁的房间开着」是第一眼信息；
   * 5. 其次是有未读的——「谁的房间有新消息」是第二眼信息；
   * 6. 同为有未读按最新一条未读的时刻降序——「谁刚说话」一眼可见；
   * 7. 同档按昵称 localeCompare('zh')。
   *
   * 未读判据取大房间 + 小房间合计（与左列角标同源），不是只看大房间：
   * 左列条目上只有一个角标，排序与它不一致会自相矛盾。
   * latestTime 取两频道最大值（aggregate 口径）；无未读恒为 0，已被第 5 级分走。
   */
  function sortRooms(list: PocketRoom[]) {
    // 每条的判据只读一次 store，比较函数里不再重复查询；昵称比较复用同一个 Collator
    const keyed = list.map(room => ({
      room,
      temp: Number(!!room.temporary),
      pinned: Number(isRoomPinned(room.userId)),
      closed: Number(isRoomClosedOf(room.userId)),
      live: Number(!!room.live),
      unread: Number(unreadCountOf(room.userId) > 0),
      latest: latestUnreadTimeOf(room.userId),
    }))
    keyed.sort((a, b) =>
      b.temp - a.temp
      || b.pinned - a.pinned
      || a.closed - b.closed
      || b.live - a.live
      || b.unread - a.unread
      || b.latest - a.latest
      || zhCollator.compare(a.room.nickname, b.room.nickname),
    )
    // 原地写回：rooms.value 的数组身份不变，外部持有的引用与响应式都照旧
    list.splice(0, list.length, ...keyed.map(item => item.room))
    sortedUnreadIds = collectUnreadIds(list)
  }

  // 共享 store 更新后同步到当前房间列表；页面不再自己持有直播轮询定时器。
  // liveIdSet 为 null = 直播列表还没成功加载过：此刻 liveByUserId 是空的（不等于「都没开播」），
  // 据此重排会把在播条目压到下面、等真数据回来再抬回去——载入后这次 watch 会再触发一次
  watch(liveByUserId, (liveMap) => {
    if (!rooms.value.length || liveIdSet.value === null)
      return
    for (const room of rooms.value)
      room.live = liveMap.get(room.userId) ?? null
    sortRooms(rooms.value)
  }, { immediate: true })

  /**
   * 置顶变化 → 立即重排：置顶是用户当场点下的，等下一次自然排序会看起来没生效。
   * 排序判据只此一处（sortRooms），页面不再按置顶二次分组。
   */
  watch(pinnedIds, () => {
    if (rooms.value.length)
      sortRooms(rooms.value)
  })

  /**
   * 未读变化 → 重排左列（新消息浮上来），只在两种「浮上来」时重排：
   * 新出现未读、或已有未读的房间又来新消息（latestTime 前移）。
   *
   * 读掉未读（进房即 markRead，本地乐观清零 + 主进程广播）不重排：那条正是用户刚点的，
   * 当场抽走会让人以为点错了。latestTime 回落同属「读掉」，也不重排——条目下沉留给
   * 下一次自然排序（重进页面 / 手动刷新 / 直播状态刷新）。
   *
   * 临时房间不在主进程未读检测范围内，对它这条 watch 是空转。
   */
  watch(unreadRooms, (snapshot, prevSnapshot) => {
    if (!rooms.value.length)
      return
    const next = collectUnreadIds(rooms.value)
    const bumped = [...next].some((userId) => {
      const key = String(userId)
      return (snapshot[key]?.latestTime ?? 0) > (prevSnapshot?.[key]?.latestTime ?? 0)
    })
    if (bumped || [...next].some(userId => !sortedUnreadIds.has(userId)))
      sortRooms(rooms.value)
    else
      sortedUnreadIds = next
  })

  /**
   * 屏蔽名单变化 → 就地摘掉对应条目，不等下一次首灌。
   *
   * 屏蔽入口在成员页卡片与三处详情抽屉（成员 / 直播 / 回放），都可能在房间页挂在
   * keep-alive 后台时发生；只在 load() 里过滤的话，用户切回来看到的仍是旧列表。
   * 临时条目除外：那是用户从成员详情卡主动打开的，显式意图压过屏蔽。
   */
  watch(blockedMembers, () => {
    if (!rooms.value.length)
      return
    const next = rooms.value.filter(room => room.temporary || !isBlocked(room.userId))
    if (next.length === rooms.value.length)
      return
    rooms.value = next
    sortedUnreadIds = collectUnreadIds(next)
    saveSnapshotRooms()
    // 正看着的成员被屏蔽：右侧消息流一并收起
    if (selectedUserId.value !== null && !next.some(room => room.userId === selectedUserId.value)) {
      selectedUserId.value = null
      clearChat()
      void syncQChatChannel()
    }
  })

  /**
   * 本地关注名单变化 → 就地重算左列来源（与屏蔽摘除同一条实时链路）。
   *
   * 成员页 / 设置页可能在房间页挂在 keep-alive 后台时改过本地 flag，只靠 load() 过滤
   * 的话用户切回来之前看到的仍是旧来源。口袋侧用本页镜像判定，不额外打账号接口。
   * 新关注的成员若还没有房间条目，不在这里解析频道——那是 load() 的职责，页面重新
   * 激活时会补上。首灌期间跳过：load 已用最新名单重建列表，watch 拿旧列表重算反而会打架。
   */
  watch(followedMembers, () => {
    if (loading.value || !rooms.value.length)
      return
    const localIds = new Set(followedMembers.value.map(entry => Number(entry.userId)))
    let changed = false
    for (const room of rooms.value) {
      if (room.temporary)
        continue
      const inPocket = pocketFollowIds.value.has(room.userId)
      const inLocal = localIds.has(room.userId)
      const source: PocketRoomFollowSource | undefined
        = inPocket && inLocal ? 'both' : inPocket ? 'pocket' : inLocal ? 'local' : undefined
      if (source === room.followSource)
        continue
      if (source) {
        room.followSource = source
        changed = true
      }
      else {
        dropRoom(room.userId)
      }
    }
    if (changed)
      saveSnapshotRooms()
  })

  /** lastMsgList → channelId → 消息 */
  function toLastMessageMap(items: PocketRoomLastMessage[]): Map<string, PocketRoomLastMessage> {
    const map = new Map<string, PocketRoomLastMessage>()
    for (const item of items) {
      if (item.channelId)
        map.set(item.channelId, item)
    }
    return map
  }

  /** 批量最新消息 → channelId → 消息；失败返回空 Map（预览静默降级，不影响房间可用） */
  async function fetchLastMessageMap(serverIds: string[]): Promise<Map<string, PocketRoomLastMessage>> {
    if (!serverIds.length)
      return new Map<string, PocketRoomLastMessage>()
    try {
      return toLastMessageMap(await window.mainAPI.pocketGetRoomLastMessages(serverIds))
    }
    catch (error) {
      debugLog('pocket-rooms', '房间最新消息拉取失败（无预览降级）', error)
      return new Map<string, PocketRoomLastMessage>()
    }
  }

  /**
   * 左列预览的唯一写入口：已关闭房间取关闭前的留言频道，其余取 jump 出来的当前频道。
   * msgTime 常为 0（降级回包），此时不做时间守卫。
   */
  function applyRoomPreview(room: PocketRoom, map: Map<string, PocketRoomLastMessage>): void {
    const channelId = archiveChannelOf(room.userId)?.channelId ?? room.channelId
    const last = map.get(channelId)
    if (!last)
      return
    if (last.msgTime > 0) {
      if (last.msgTime < room.previewTime)
        return
      room.previewTime = last.msgTime
    }
    const nextPreview = normalizePocketRoomPreview(last.msgContent)
    if (nextPreview !== room.preview)
      room.preview = nextPreview
  }

  /**
   * 主进程检测轮的预览镜像 → 左列文案（替代页面自有的 60s 预览轮询）。
   * 所有权与 refreshRoomPreviews 完全一致：选中且在大房间视图的未关闭房间归
   * 5s 消息轮询即时维护，镜像不回写；关闭房间取存档频道（applyRoomPreview 内部判定）。
   */
  function applyMirrorPreviews(): void {
    if (!rooms.value.length)
      return
    for (const room of rooms.value) {
      if (room.userId === selectedUserId.value && viewMode.value === 'room' && !isRoomClosedOf(room.userId))
        continue
      applyRoomPreview(room, roomPreviews.value)
    }
  }

  watch(roomPreviews, () => applyMirrorPreviews())

  /**
   * 关闭集合变化：已关闭的房间要沉到列表下方，左列还要显示关闭前那条告别语
   * （load 拿的是 jump 频道的，恒空）。关闭集合很少变，预览随同一份广播的镜像回填，
   * 不再另打批量接口。
   */
  watch(
    () => closedChannels.value.map(item => `${item.serverId}:${item.channelId}`).join(','),
    () => {
      if (rooms.value.length)
        sortRooms(rooms.value)
      applyMirrorPreviews()
      void verifyClosureHints()
    },
  )

  /**
   * 频道变化（成员换房 / jump 重新解析）：新频道要重新复核，旧结论按 channelId 自然失效；
   * 已复核过的频道在里面，所以排序、重进页面不会重复打接口。
   */
  watch(
    () => rooms.value.map(room => `${room.userId}:${room.channelId}`).join(','),
    () => void verifyClosureHints(),
  )

  /**
   * 批量解析全部关注成员的房间频道：一次 IPC，主进程走持久化缓存（缺失才打 jump），
   * 待解析成员全部失败**且**名单内没有任何有效频道（或 token 失效）才由主进程上抛
   * → load 整页报错；个别失败按无房间占位返回，不影响整页。
   * 解析为空（含失败占位）= 成员没有房间（含已关闭）→ 过滤，不进列表。
   *
   * 注：im/team/room/info 的 channelStatus 语义不明（实测正常房间也非 0），
   * 不能作关闭判据；关闭的房间在 jump 阶段就解析不出频道，已在此过滤。
   */
  async function resolveRooms(entries: PocketRoom[]): Promise<Array<{ entry: PocketRoom, channel: PocketRoomChannel }>> {
    const results = await window.mainAPI.pocketGetRoomChannels(entries.map(entry => entry.userId))
    const channelByUser = new Map(results.map(item => [item.userId, item.channel]))
    const resolved: Array<{ entry: PocketRoom, channel: PocketRoomChannel }> = []
    for (const entry of entries) {
      const channel = channelByUser.get(entry.userId)
      if (!channel?.serverId || !channel?.channelId)
        continue
      channelCache.set(entry.userId, channel)
      resolved.push({ entry, channel })
    }
    return resolved
  }

  /** 读快照：环境没有 localStorage（纯 Node 测试）、换号、存量脏的一律按空表 */
  function readSnapshotRows(): RoomSnapshotRow[] {
    return parseRoomListSnapshot(readStoredRaw(ROOM_LIST_SNAPSHOT_KEY), pocketAccountKey(pocketAuthState.value))
  }

  /** 快照唯一写入口：首灌拿到权威结果 / 列表变化后调；临时房间不属于关注名单，不落盘 */
  function saveSnapshotRooms(): void {
    const ownerId = pocketAccountKey(pocketAuthState.value)
    if (!ownerId || !pocketAuthState.value.loggedIn)
      return
    writeStoredRaw(
      ROOM_LIST_SNAPSHOT_KEY,
      serializeRoomListSnapshot(ownerId, rooms.value.filter(room => !room.temporary)),
    )
  }

  function clearSnapshotRooms(): void {
    try {
      globalThis.localStorage?.removeItem(ROOM_LIST_SNAPSHOT_KEY)
    }
    catch {
      // 清不掉也不影响本次会话：水合还要过 ownerId 校验
    }
  }

  /**
   * 首帧水合：把上一轮的列表直接摆上来，随后首灌用权威结果整体覆盖。
   *
   * 顺序照抄快照、不重排：快照本身就是上次的排序结论，而此刻直播与未读都还没回来
   * （live 全体为 null），按当前判据重排反而会把在播条目压到下面。
   * 屏蔽优先：名单已在前一步就位，水合时同步剔除。
   */
  function hydrateRoomsFromSnapshot(): boolean {
    if (rooms.value.length)
      return false
    const hydrated: PocketRoom[] = readSnapshotRows()
      .filter(row => !isBlocked(row.userId))
      .map(row => ({ ...row, previewTime: 0, live: null }))
    if (!hydrated.length)
      return false
    rooms.value = hydrated
    sortedUnreadIds = collectUnreadIds(hydrated)
    debugLog('pocket-rooms', `首帧水合：${hydrated.length} 个房间（快照）`)
    return true
  }

  /** 同房重选上次强制校正的时刻（按成员）：用于 SAME_ROOM_RECHECK_MS 时间门槛 */
  const sameRoomRecheckAt = new Map<number, number>()
  /** 上次首灌时的账号指纹（含 accountId），换号 / 换 token 时同步清掉账号相关的门禁与房间缓存 */
  let lastAccountKey = ''

  function applyRoomAvatar(userId: number, avatar: string): boolean {
    if (!avatar)
      return false
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.avatar === avatar)
      return false
    room.avatar = avatar
    return true
  }

  function readServerIconCache() {
    try {
      return parseRoomServerIconCache(globalThis.localStorage?.getItem(ROOM_SERVER_ICON_CACHE_KEY) ?? null)
    }
    catch {
      return {}
    }
  }

  function saveServerIconCache(cache: ReturnType<typeof readServerIconCache>): void {
    try {
      globalThis.localStorage?.setItem(ROOM_SERVER_ICON_CACHE_KEY, serializeRoomServerIconCache(cache))
    }
    catch {
      // 缓存写不进去只退化为每次回源，不影响列表
    }
  }

  /** server/detail 返回的 serverIcon 也记入同一份缓存索引，后续刷新可直接命中 */
  function rememberServerIcon(serverId: string, detail: PocketServerDetail): void {
    const avatar = detail.serverIcon || detail.serverDefaultIcon || ''
    if (!avatar || !serverId)
      return
    const cache = readServerIconCache()
    cache[serverId] = { avatar, at: Date.now() }
    saveServerIconCache(cache)
    if (applyRoomAvatarByServerId(serverId, pocketAvatarUrl(avatar)))
      saveSnapshotRooms()
  }

  /** 把按 serverId 取得的图标写进所有同 server 房间（含临时房间）；返回是否有非临时条目改动 */
  function applyRoomAvatarByServerId(serverId: string, avatar: string): boolean {
    if (!avatar)
      return false
    let persistedChanged = false
    for (const room of rooms.value) {
      if (room.serverId === serverId && room.avatar !== avatar) {
        room.avatar = avatar
        if (!room.temporary)
          persistedChanged = true
      }
    }
    return persistedChanged
  }

  /**
   * 后台补房间服务器图标：Android 左列显示的是 server/list 的 serverIcon（QChat 服务器图标），
   * 不是成员资料头像。房间列表先渲染不等待；缓存里已有的旧图标立刻上屏，只有缺失 / 过期的
   * serverId 才回源主进程。拿到新图标后就地改写条目并按需保存缓存。
   * 失败静默，保留已有 / 成员 / 官方头像兜底。
   */
  async function refreshRoomAvatars(targetRooms: readonly PocketRoom[], persist = true): Promise<void> {
    const candidates = targetRooms.filter(room => !!room.serverId)
    if (!candidates.length)
      return
    const cache = readServerIconCache()
    const now = Date.now()
    const refreshIds = new Set<string>()
    let persistedChanged = false
    for (const room of candidates) {
      const entry = cache[room.serverId]
      if (!entry || !isRoomServerIconCacheFresh(entry, now))
        refreshIds.add(room.serverId)
      if (entry?.avatar) {
        const avatar = pocketAvatarUrl(entry.avatar)
        if (applyRoomAvatar(room.userId, avatar) && !room.temporary)
          persistedChanged = true
      }
    }
    if (!refreshIds.size) {
      if (persistedChanged && persist)
        saveSnapshotRooms()
      return
    }
    try {
      const icons = await window.mainAPI.pocketGetRoomServerIcons([...refreshIds])
      const rawByServer = new Map(icons.map(item => [item.serverId, item.avatar]))
      const writeAt = Date.now()
      const latestCache = readServerIconCache()
      for (const serverId of refreshIds) {
        const raw = rawByServer.get(serverId) ?? ''
        // 请求期间别的入口（server/detail）写入了新鲜图标：不能用空回包覆盖
        if (!raw && latestCache[serverId]?.avatar && isRoomServerIconCacheFresh(latestCache[serverId], writeAt))
          continue
        latestCache[serverId] = { avatar: raw, at: writeAt }
        if (!raw)
          continue
        const avatar = pocketAvatarUrl(raw)
        for (const room of rooms.value) {
          if (room.serverId === serverId && room.avatar !== avatar) {
            room.avatar = avatar
            if (!room.temporary)
              persistedChanged = true
          }
        }
      }
      saveServerIconCache(latestCache)
      if (persistedChanged && persist)
        saveSnapshotRooms()
    }
    catch {
      // 图标补全失败不影响列表；保留成员 / 官方头像兜底
    }
  }

  /** 清理与当前登录账号强绑定的缓存（登出 / 换号共用，避免门禁判定串号） */
  function clearAccountCaches(): void {
    essenceCache.clear()
    smallGateCache.clear()
    smallQuestionCache.clear()
    smallChannelCache.clear()
    sameRoomRecheckAt.clear()
    closureOverrides.value = {}
    // 复核结论与账号的可见性有关（小房间门禁按账号算），换号一并清掉
    closureVerdicts.value = {}
    closureChecked.clear()
    serverChannelMetaCache.clear()
    channelMeta.value = { serverId: '', detail: null, byId: new Map() }
    channelMetaLoading.value = false
  }

  /**
   * 首灌：关注名单 + 成员详情 + 直播匹配 + 房间遍历（过滤无房间）+ 最新消息预览。
   * forceLive=true 供手动刷新（绕过 120s 直播缓存）；进页面复用新鲜缓存即可——
   * 直播只决定开播标记与排序，不该押在列表前面。
   */
  async function load(forceLive = false) {
    const requestId = ++loadRequestId
    loading.value = true
    loadError.value = ''
    pocketFollowError.value = ''
    hiddenRoomCount.value = 0
    // 首灌失败时 rooms 里可能只有快照水合结果：要连同落盘快照一起清掉，避免重试继续露出陈旧列表
    let hydratedFromSnapshot = false
    try {
      // 必须等登录态落库：ensurePocketAuthState 是「同步返回旧值 + 异步刷新」，
      // 冷启动首帧会误判未登录；这里是页面级首灌，等得起一次本地读
      await refreshPocketAuthState()
      if (requestId !== loadRequestId)
        return
      if (!pocketAuthState.value.loggedIn) {
        rooms.value = []
        selectedUserId.value = null
        clearChat()
        clearAccountCaches()
        lastAccountKey = ''
        clearSnapshotRooms()
        void syncQChatChannel()
        return
      }
      // 换号：账号强绑定的缓存（精华 / 门禁 / 题面 / 小房间归属）必须清掉，否则串号
      const currentAccountKey = pocketAccountKey(pocketAuthState.value)
      if (lastAccountKey && currentAccountKey !== lastAccountKey)
        clearAccountCaches()
      lastAccountKey = currentAccountKey

      // 屏蔽名单先就位：水合与名单过滤都读它（未加载的空名单恒放行）
      await ensureBlockedLoaded()
      if (requestId !== loadRequestId)
        return
      // 首帧先给上次的列表（本地读，零网络），下面拿到权威结果后整体覆盖
      hydratedFromSnapshot = hydrateRoomsFromSnapshot()

      // 直播状态与关注名单互不依赖：并行发起，别前后脚等。
      // 直播只影响开播标记与排序，拉取失败按无标记降级（与频道 / 预览同一口径）
      const livePromise = fetchLiveMap(forceLive).catch((error) => {
        debugLog('pocket-rooms', '直播状态拉取失败（无开播标记降级）', error)
        return liveByUserId.value
      })
      const { ids, pocketIds, followSourceOf } = await loadFollowedIds()
      if (requestId !== loadRequestId)
        return
      pocketFollowIds.value = new Set(pocketIds)
      // 签名按列表实际用到的输入截取：拉取期间再变，下次切回会因不符而重拉
      const usedSignature = followSignature()
      const liveMap = await livePromise
      if (requestId !== loadRequestId)
        return

      const entries: PocketRoom[] = await Promise.all(ids.map(async (userId): Promise<PocketRoom> => {
        const live = liveMap.get(userId) ?? null
        const member = await findMemberByUserId(userId)
        // 关注名单里可能混着官方号（袋王 / 各团官方号）：它们不在成员名录里，
        // 回退到 officialInfo 取真名与头像，否则左列只剩「口袋用户 N」且无头像。
        // 其余口径与成员房间一致——同样参与频道解析、预览、未读与排序，不另立档位。
        const official = member ? null : await findOfficialAccount(userId)
        return {
          userId,
          nickname: member?.realName || member?.nickname || official?.name || live?.userInfo?.nickname || `口袋用户 ${userId}`,
          avatar: member?.avatar || official?.avatar || '',
          teamName: member?.teamName || '',
          teamColor: member?.teamColor || '',
          followSource: followSourceOf.get(userId),
          serverId: '',
          channelId: '',
          preview: '',
          previewTime: 0,
          live,
        }
      }))
      if (requestId !== loadRequestId)
        return

      // 批量解析房间：无房间（含已关闭）的成员直接过滤，不进列表；
      // 名单内没有任何有效频道且待解析全部异常时主进程上抛，走下面的 catch 整页报错
      const resolved = await resolveRooms(entries)
      if (requestId !== loadRequestId)
        return
      hiddenRoomCount.value = entries.length - resolved.length

      // 先落列表：预览只是条目的灰字补充，不该把整列押在它后面（冷启动时它是一次完整往返）
      const nextRooms = resolved.map(({ entry, channel }) => {
        entry.serverId = channel.serverId
        entry.channelId = channel.channelId
        return entry
      })
      rooms.value = nextRooms
      // 关闭态按列表里的 serverId 归属，先落列表再排序（否则首批关闭房间沉不下去）
      sortRooms(rooms.value)
      // 临时房间不在关注名单里，重建列表会把它的条目一起冲掉：这里重新并入。
      // 必须早于下面的选中复核 —— 用户正看着的可能就是它
      insertTemporaryRoom()
      // 权威列表已覆盖快照水合结果：后续失败不再清列表
      hydratedFromSnapshot = false
      // 房间服务器图标后台补齐：不阻塞列表首帧，失败保留成员 / 官方头像
      void refreshRoomAvatars(rooms.value, true)
      // 关闭线索复核：快照按 serverId 归属，可能来自同 server 的旧房间 / 小房间，
      // 要用当前频道的 room/info 确认（不阻塞首屏，回包后自行修正标记与预览）
      void verifyClosureHints()
      // 选中项已不在列表（取关/刷新/房间被过滤）时清空右侧；仍在则保持选中（消息流不动）
      const stillSelected = rooms.value.some(room => room.userId === selectedUserId.value)
      if (!stillSelected && selectedUserId.value !== null) {
        selectedUserId.value = null
        clearChat()
        void syncQChatChannel()
      }

      // 左列预览：一次批量请求拿全部频道最新一条消息（失败无预览，不阻断）。
      // 列表已就位，回包到了逐条回填；关闭态由 rooms 与快照派生，此时才读得到关闭前的留言频道
      const lastMessageMap = await fetchLastMessageMap(resolved.map(item => item.channel.serverId))
      if (requestId !== loadRequestId)
        return
      for (const room of rooms.value) {
        // 选中且停在大房间视图的未关闭房间归 5s 消息轮询维护，批量回包不回写（有延迟，会退回上一条）
        if (room.userId === selectedUserId.value && viewMode.value === 'room' && !isRoomClosedOf(room.userId))
          continue
        applyRoomPreview(room, lastMessageMap)
      }
      // 预览回填后刷新一次快照，下次冷启动首帧能直接看到上次的灰字预览
      saveSnapshotRooms()
      listSignature = usedSignature
      listLoadedAt = Date.now()
      // 手动刷新：频道名 / 图标 / server 资料也强制重取一次，避免渲染层长期缓存盖住服务端变化
      if (forceLive) {
        serverChannelMetaCache.clear()
        const serverId = selectedRoom.value?.serverId
        if (serverId)
          void ensureChannelMeta(serverId, true)
      }
    }
    catch (error) {
      if (requestId === loadRequestId) {
        loadError.value = error instanceof Error ? error.message : String(error)
        // 失败不留复用窗口：下次切回必须重拉
        listLoadedAt = 0
        if (hydratedFromSnapshot) {
          // 首灌失败：丢弃仅来自快照的预渲染列表与本地快照，避免下次重试清掉错误后
          // 又先露出可能已关闭 / 取关的旧房间
          hydratedFromSnapshot = false
          rooms.value = []
          sortedUnreadIds = collectUnreadIds([])
          clearSnapshotRooms()
          if (selectedUserId.value !== null) {
            selectedUserId.value = null
            clearChat()
            void syncQChatChannel()
          }
        }
      }
      debugLog('pocket-rooms', '房间列表加载失败', error)
    }
    finally {
      if (requestId === loadRequestId)
        loading.value = false
    }
  }

  /**
   * 刷新左列预览文案（批量最新消息，一次请求覆盖全部房间；失败静默）。
   *
   * 预览的所有权按「来源」划分，不按时间戳比较 —— `lastMsgList` 实测拿不到真实 msgTime
   * （恒为 0，见 pa-sign.ts 的降级回包说明），时间守卫在这条链路上无从建立：
   * - 非选中房间：日常由主进程预览镜像（applyMirrorPreviews）维护，本函数供页面重新激活
   *   （onActivated → refreshRoomStatus）与显式调用时一次性拉取，回包文案与本地不同即采纳
   *   （左列刷新按钮走 load() 的首灌路径，同样会整表回填预览）；
   * - 选中且未关闭的房间：由 5s 消息轮询即时维护（见 mergeMessages 的 append 分支），本函数不覆盖
   *   —— 批量接口有延迟，回写会把用户正看着的房间的预览退回上一条。判定条件与
   *   mergeMessages 一致（仅 viewMode === 'room' 时轮询才写大房间预览），否则用户停在
   *   「小房间」视图时该房预览无人维护，会冻死。
   *
   * 回包若仍带真实 msgTime（pa 特征齐全时），退化为按时间单调：更旧的快照不采纳。
   * 取哪一条由 applyRoomPreview 决定：已关闭房间读历史留言频道，其余读当前频道。
   */
  async function refreshRoomPreviews() {
    if (!pocketAuthState.value.loggedIn || !rooms.value.length)
      return
    const lastMessageMap = await fetchLastMessageMap(rooms.value.map(room => room.serverId))
    for (const room of rooms.value) {
      // 选中且未关闭房间的预览由 5s 轮询维护，本函数不覆盖；关闭房间的轮询已停，
      // 由本函数与预览镜像（applyMirrorPreviews）按存档频道回填
      if (room.userId === selectedUserId.value && viewMode.value === 'room' && !isRoomClosedOf(room.userId))
        continue
      applyRoomPreview(room, lastMessageMap)
    }
  }

  /**
   * 刷新直播状态 + 左列最新消息预览，不重建列表（保留选中与消息流）。
   * force=false 供重新进入页面复用 120s 新鲜缓存；手动刷新传 true。
   * 预览部分复用 refreshRoomPreviews：手动刷新与页面重新激活时的一次性拉取；
   * 日常更新走主进程镜像广播（applyMirrorPreviews）。
   */
  async function refreshRoomStatus(force = true) {
    if (!pocketAuthState.value.loggedIn || !rooms.value.length)
      return
    liveRefreshing.value = true
    try {
      const liveMap = await fetchLiveMap(force)
      for (const room of rooms.value)
        room.live = liveMap.get(room.userId) ?? null
      await refreshRoomPreviews()
      sortRooms(rooms.value)
    }
    catch (error) {
      debugLog('pocket-rooms', '房间状态刷新失败', error)
    }
    finally {
      liveRefreshing.value = false
    }
  }

  /** 清空右侧消息区（轮询目标、游标、去重键一并复位） */
  function clearChat() {
    selectRequestId++
    activeChannel = null
    smallPreviewMode.value = false
    messageKeys = new Set()
    historyCursor = 0
    historyMissStreak = 0
    messages.value = []
    chatEpoch.value++
    scopeReloading.value = false
    historyExhausted.value = false
    essenceMessages.value = []
    essenceCursor = 0
    essenceExhausted.value = false
    essenceLoading.value = false
    chatStatus.value = 'idle'
    chatStatusText.value = ''
    // 发言态随房间清空：回复目标与冷却都不属于下一个房间
    replyTarget.value = null
    // 发言权限也属于房间：清空后回到「未知 = 可发言」，避免上个房间的禁言态残留
    roomPermission.value = null
    permissionChannelId = ''
    clearSendCooldown()
  }

  /** 门禁生效后立即丢弃已加载消息并退订 QChat 频道（门禁结果异步到达，不能把先前加载的内容留在状态里继续轮询/标已读） */
  watch(smallLocked, (locked) => {
    if (locked && !smallPreviewMode.value) {
      clearChat()
      void syncQChatChannel()
    }
  })

  function isRoomAccessDeniedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /暂无权限访问该频道|暂无权限|无权限|没有权限/.test(message)
  }

  /**
   * 消息接口返回「暂无权限访问该频道」：作废解锁态并重新上锁，停止消息轮询，
   * 立刻用 force 重查门禁以展示真实门槛（若仍未解除则保留 403 提示）。
   */
  function handleSmallRoomAccessDenied(channel: { channelId: string }, error: unknown): boolean {
    if (viewMode.value !== 'small'
      || smallChannel.value?.channelId !== channel.channelId
      || !isRoomAccessDeniedError(error)) {
      return false
    }
    const channelId = channel.channelId
    unmarkSmallRoomUnlocked(channelId)
    smallAccessDeniedMessage.value = error instanceof Error && error.message
      ? error.message
      : '暂无权限访问该频道'
    smallGate.value = null
    smallQuestion.value = null
    smallGateCache.delete(channelId)
    smallQuestionCache.delete(channelId)
    clearChat()
    syncMessagePoll()
    void refreshLockedSmallGate()
    return true
  }

  /** 退出只读预览态（不主动清消息，调用方按需 clearChat / 重开频道） */
  function leaveSmallPreview(): void {
    smallPreviewMode.value = false
  }

  /**
   * 打开小房间只读预览：只读订阅 QChat（只接状态、不接实时消息），再走 24/16 拉历史。
   * 不碰门禁状态：暗号 / 贡献门禁仍保留在下方，验证通过后再切回正式链路。
   */
  async function openSmallPreview(userId: number, target: PocketRoomChannel): Promise<void> {
    if (!smallPreviewAvailable.value)
      return
    const channel = { serverId: target.serverId, channelId: target.channelId }
    if (activeChannel
      && activeChannel.serverId === channel.serverId
      && activeChannel.channelId === channel.channelId
      && (chatStatus.value === 'loading' || chatStatus.value === 'ready')) {
      return
    }
    clearChat()
    const requestId = selectRequestId
    activeChannel = channel
    smallPreviewMode.value = true
    chatStatus.value = 'loading'
    chatStatusText.value = ''
    syncMessagePoll()
    try {
      await syncQChatChannel()
      if (requestId !== selectRequestId || !smallPreviewMode.value || activeChannel !== channel
        || selectedUserId.value !== userId || viewMode.value !== 'small') {
        return
      }
      if (qchatStatus.value !== 'connected') {
        chatStatus.value = 'error'
        chatStatusText.value = qchatHint.value || '云信房间订阅失败'
        return
      }
      await fetchRoomPage(channel, 0, 'replace')
      if (requestId !== selectRequestId || !smallPreviewMode.value || activeChannel !== channel
        || selectedUserId.value !== userId || viewMode.value !== 'small') {
        return
      }
      chatStatus.value = 'ready'
      chatStatusText.value = ''
    }
    catch (error) {
      if (requestId !== selectRequestId || activeChannel !== channel)
        return
      chatStatus.value = 'error'
      chatStatusText.value = error instanceof Error ? error.message : String(error)
    }
  }

  watch(smallPreviewAvailable, (available) => {
    const userId = selectedUserId.value
    if (available && userId !== null && viewMode.value === 'small' && smallChannel.value && smallLocked.value) {
      void openSmallPreview(userId, smallChannel.value)
      return
    }
    if (!available && smallPreviewMode.value) {
      clearChat()
      void syncQChatChannel()
    }
  })

  /**
   * 并入归一后的消息（规则集中在 utils/room-message-stream.ts）：replace = 首屏升序；
   * prepend = 翻更早历史；append = 轮询增量并按贴底状态裁剪窗口。返回新并入条数。
   */
  function mergeMessages(incoming: PocketRoomMessageView[], mode: 'replace' | 'prepend' | 'append'): number {
    const merged = mergeRoomMessageStream({
      current: messages.value,
      incoming,
      mode,
      seenIds: messageKeys,
      deletedIds: deletedMessageIds,
      trimAllowed: messageTrimAllowed.value,
    })
    for (const item of merged.fresh)
      messageKeys.add(item.id)
    if (merged.trimmed) {
      for (const id of merged.trimmedIds)
        messageKeys.delete(id)
      const reset = resetHistoryStateAfterTrim({
        cursor: historyCursor,
        missStreak: historyMissStreak,
        exhausted: historyExhausted.value,
      })
      historyCursor = reset.cursor
      historyMissStreak = reset.missStreak
      historyExhausted.value = reset.exhausted
    }
    if (mode === 'replace') {
      // 首屏 / 换口径：以本页为准，空页也要落成空列表
      messages.value = merged.messages
      chatEpoch.value++
      return merged.fresh.length
    }
    if (!merged.fresh.length)
      return 0
    messages.value = merged.messages
    // 选中房间的左列预览同步到最新一条（批量预览接口有延迟，本地即时补）；
    // 小房间视图的新消息不写大房间预览
    if (mode === 'append' && viewMode.value === 'room') {
      const selected = rooms.value.find(room => room.userId === selectedUserId.value)
      const newest = merged.fresh.reduce((a, b) => (a.msgTime >= b.msgTime ? a : b))
      if (selected && newest.msgTime >= selected.previewTime) {
        selected.preview = newest.text
        selected.previewTime = newest.msgTime
      }
    }
    return merged.fresh.length
  }

  // ===== 房间发言：连接同步 / 发送 / 删除（QChat）=====

  /** 自己发的消息（userId 口径见 normalizePocketRoomMessage；删除入口只对自己的展示） */
  function isOwnMessage(message: PocketRoomMessageView): boolean {
    const myId = pocketAuthState.value.userId
    return !!myId && !!message.userId && message.userId === myId
  }

  /**
   * 可回复的消息：有 msgIdClient 的文本 / 回复 / 礼物消息，且正文非占位
   * （eligibility 对齐参考实现——媒体消息没有可引用的文字，引用块会只剩空壳）。
   */
  function canReplyMessage(message: PocketRoomMessageView): boolean {
    if (smallPreviewMode.value)
      return false
    return !!message.msgIdClient
      && (message.kind === 'text' || message.kind === 'reply' || message.kind === 'gift')
      && !isPlaceholderText(message.text)
  }

  /** 可删除的消息：自己发的，且 ID 与时刻齐全（删除接口三者都要） */
  function canDeleteMessage(message: PocketRoomMessageView): boolean {
    if (smallPreviewMode.value)
      return false
    return isOwnMessage(message) && !!message.msgIdClient && message.msgTime > 0
  }

  /** 进入回复态：登记被回复消息摘要（msgIdClient 服务端据此关联原消息） */
  function startReply(message: PocketRoomMessageView): void {
    if (!canReplyMessage(message))
      return
    replyTarget.value = {
      msgIdClient: message.msgIdClient,
      senderName: message.nick || '用户',
      text: message.text,
    }
  }

  function cancelReply(): void {
    replyTarget.value = null
  }

  /** 开冷却倒数（自调度 setTimeout，到点自行收尾；切房/卸载由 clearCooldown 收） */
  function startSendCooldown(): void {
    const cdMs = Math.max(SEND_COOLDOWN_MS, (roomPermission.value?.cdTime ?? 0) * 1000)
    const until = Date.now() + cdMs
    const tick = () => {
      const left = until - Date.now()
      if (left <= 0) {
        sendCooldownLeft.value = 0
        cooldownTimer = undefined
        return
      }
      sendCooldownLeft.value = left
      cooldownTimer = setTimeout(tick, 200)
    }
    tick()
  }

  function clearSendCooldown(): void {
    if (cooldownTimer) {
      clearTimeout(cooldownTimer)
      cooldownTimer = undefined
    }
    sendCooldownLeft.value = 0
  }

  /**
   * QChat 订阅与 activeChannel 对齐（唯一收敛点，串行执行防切房竞态）。
   * 先订新房再退旧房：旧频道若是最后一条订阅，先退会整条连接销毁，每次切房都要重连。
   * 失败不抛——发送不可用而已，HTTP 轮询仍是消息链路兜底。
   */
  let qchatSyncChain: Promise<void> = Promise.resolve()

  function syncQChatChannel(): Promise<void> {
    qchatSyncChain = qchatSyncChain.then(reconcileQChatChannel).catch((error) => {
      debugLog('pocket-rooms', '房间频道订阅同步失败', error)
    })
    return qchatSyncChain
  }

  async function leaveQChatChannel(channel: { serverId: string, channelId: string }): Promise<void> {
    try {
      await window.mainAPI.pocketRoomQChatLeave(channel.serverId, channel.channelId)
    }
    catch (error) {
      debugLog('pocket-rooms', '退订房间频道失败', error)
    }
  }

  /** 当前 QChat 尝试代数：切房 / 手动重连后旧 enter 回包不得再覆盖状态 */
  let qchatAttempt = 0

  /**
   * 订阅身份：口袋关注（pocket / both）走成员订阅；本地关注 / 临时房间服务端不是好友，
   * 按官方客户端口径走访客订阅。followSource 缺失（旧快照等未知态）保守走成员优先，被拒仍回退访客。
   */
  function preferVisitorSubscription(): boolean {
    const room = selectedRoom.value
    if (!room)
      return false
    return room.temporary === true || room.followSource === 'local'
  }

  /**
   * 进入指定频道并按尝试代数收敛状态。若回包到达时已切房或被更新的尝试取代，
   * 且本次订阅确实成功且频道已不是当前目标，立即退订避免幽灵订阅。
   */
  async function enterQChatChannel(
    channel: { serverId: string, channelId: string },
    attempt: number,
    forceReconnect = false,
    preferVisitor = preferVisitorSubscription(),
    readOnly = smallPreviewMode.value,
  ): Promise<boolean> {
    try {
      const result = await window.mainAPI.pocketRoomQChatEnter(channel.serverId, channel.channelId, forceReconnect, preferVisitor, readOnly)
      if (attempt !== qchatAttempt || activeChannel !== channel) {
        if (result.ok && activeChannel !== channel)
          void leaveQChatChannel(channel)
        return false
      }
      if (!result.ok) {
        // 订阅/建连超时多为旧连接半开或服务端漏回包：强制重建一次会话再试，避免卡在旧连接上
        if (!forceReconnect && isRecoverableQChatEnterFailure(result.message ?? ''))
          return enterQChatChannel(channel, attempt, true, preferVisitor, readOnly)
        qchatStatus.value = 'disconnected'
        qchatHint.value = result.message || '房间连接失败'
        return false
      }
      qchatChannel = { ...channel, readOnly }
      qchatStatus.value = 'connected'
      qchatHint.value = ''
      return true
    }
    catch (error) {
      if (attempt === qchatAttempt && activeChannel === channel) {
        qchatStatus.value = 'disconnected'
        qchatHint.value = error instanceof Error ? error.message : String(error)
      }
      return false
    }
  }

  async function reconcileQChatChannel(): Promise<void> {
    const next = activeChannel
    const previous = qchatChannel
    const nextReadOnly = smallPreviewMode.value
    const sameChannel = !!next && !!previous && next.serverId === previous.serverId && next.channelId === previous.channelId
    if (!next && !previous)
      return
    if (sameChannel) {
      // 同频道同订阅模式：连接正常 / 正在建连 / 自动重连中都不重复进房；断线失败时补一次重新进入
      // 同频道但只读模式切换：必须重新进房更新主进程订阅权限（从只读切回正常 / 正常切只读）
      if (previous.readOnly === nextReadOnly
        && (qchatStatus.value === 'connected' || qchatStatus.value === 'connecting' || qchatStatus.value === 'reconnecting'))
        return
      const attempt = ++qchatAttempt
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
      await enterQChatChannel(next, attempt, false, preferVisitorSubscription(), nextReadOnly)
      return
    }
    if (!next) {
      if (previous)
        void leaveQChatChannel(previous)
      qchatChannel = null
      qchatStatus.value = 'disconnected'
      qchatHint.value = ''
      return
    }
    const attempt = ++qchatAttempt
    // 切到新频道即视为未就绪：不能沿用上一个频道的 connected，否则新频道订阅完成前发送会打到旧会话上
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    await enterQChatChannel(next, attempt, false, preferVisitorSubscription(), nextReadOnly)
    if (attempt !== qchatAttempt || activeChannel !== next)
      return
    // 只有成功换到新房才退旧房：换房失败时旧订阅仍是唯一链路，不能退。
    // 退订不阻塞同步链：旧频道退订慢/无响应时，下一次切房不能被它卡住
    if (previous && (qchatChannel?.serverId !== previous.serverId || qchatChannel?.channelId !== previous.channelId))
      void leaveQChatChannel(previous)
  }

  /**
   * 手动 / 自动重连当前频道：让主进程直接丢弃旧会话（含半开连接与旧频道订阅）后重建。
   * 绕过 qchatSyncChain：原链路可能正卡在在途 enter 上。
   */
  async function retryQChatChannel(): Promise<boolean> {
    const channel = activeChannel
    if (!channel)
      return false
    const attempt = ++qchatAttempt
    qchatStatus.value = 'connecting'
    qchatHint.value = ''
    qchatChannel = null
    return enterQChatChannel(channel, attempt, true, preferVisitorSubscription(), smallPreviewMode.value)
  }

  /** 进入房间失败是否属于「旧连接已死 / 无响应」：值得强制重建一次会话再试 */
  function isRecoverableQChatEnterFailure(message: string): boolean {
    return message.includes('请求超时')
      || message.includes('连接超时')
      || message.includes('连接云信超时')
      || message.includes('房间连接已断开')
      || message.includes('房间连接已变更')
      || message.includes('云信会话未连接')
  }

  /** 发送错误是否属于「主进程连接/订阅已失效」：这类错误在请求发出前就失败，重连后重发一次安全 */
  function isQChatConnectionInvalidError(message: string): boolean {
    return message.includes('房间连接已失效')
      || message.includes('房间连接已断开')
      || message.includes('云信会话未连接')
  }

  async function deliverRoomMessage(
    channel: { serverId: string, channelId: string },
    body: string,
    reply: PocketRoomReplyTarget | null,
  ): Promise<{ ok: boolean, message?: string }> {
    const result = await window.mainAPI.pocketSendRoomMessage(channel.serverId, channel.channelId, body, reply ?? undefined)
    // 回包期间已切房：旧频道的 ACK 不得插进新房间的消息流
    if (activeChannel !== channel)
      return { ok: true }
    // 自己刚发的消息不受「只看房主」过滤：发送就要有回音（房主过滤是给「看别人」的）
    const view = normalizePocketRoomQChatMessage(result.message)
    if (view)
      mergeMessages([view], 'append')
    replyTarget.value = null
    startSendCooldown()
    return { ok: true }
  }

  /**
   * 在当前房间发言（文字 / 回复）。
   *
   * 链路：24/10 发送 → ACK 回显（Rust 侧已按 msgIdClient 与服务端 ACK 对齐）→
   * 本地按 msgIdClient 与随后 24/11 的推送去重。冷却 / 禁言 / 关注关系都在主进程兜底一次，
   * 这里的前置判断只为给出更快的反馈。
   */
  async function sendMessage(text: string): Promise<{ ok: boolean, message?: string }> {
    return sendMessageWithQChat(text)
  }

  async function sendMessageWithQChat(text: string): Promise<{ ok: boolean, message?: string }> {
    if (smallPreviewMode.value)
      return { ok: false, message: '通过小房间入房验证后才能发言' }
    const channel = activeChannel
    if (!channel || chatStatus.value !== 'ready')
      return { ok: false, message: '请先进入房间' }
    if (!loggedIn.value)
      return { ok: false, message: '登录口袋48账号后才能发言' }
    // 服务端已明确禁言：入口已拦住，这里是并发/时序变化时的兜底
    if (!canSpeak.value)
      return { ok: false, message: '房主已开启全员禁言，暂时不能发言' }
    // 切房订阅未完成 / 断线时本地先拦住，避免打到主进程已失效的会话上
    if (qchatStatus.value !== 'connected') {
      return {
        ok: false,
        message: qchatHint.value || (qchatStatus.value === 'connecting' ? '房间正在连接，请稍候' : '房间未连接，暂不能发言'),
      }
    }
    if (sendBusy.value)
      return { ok: false }
    const body = text.trim()
    if (!body)
      return { ok: false }
    const reply = replyTarget.value
    sendBusy.value = true
    try {
      try {
        return await deliverRoomMessage(channel, body, reply)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!isQChatConnectionInvalidError(message))
          return { ok: false, message }
        // 主进程会话 / 频道订阅已丢失：自动重连当前频道后再发一次（这类错误发生在请求发出前，重发不会重复）
        const reconnected = await retryQChatChannel()
        if (!reconnected) {
          return {
            ok: false,
            message: qchatHint.value ? `${message}（重连失败：${qchatHint.value}）` : message,
          }
        }
        if (activeChannel !== channel)
          return { ok: false, message: '房间已切换，请重新发送' }
        try {
          return await deliverRoomMessage(channel, body, reply)
        }
        catch (retryError) {
          return { ok: false, message: retryError instanceof Error ? retryError.message : String(retryError) }
        }
      }
    }
    finally {
      sendBusy.value = false
    }
  }

  /**
   * 删除自己发的消息：走 HTTP 删除接口（QChat 协议没有删除命令），
   * 成功后本地摘除——回包不带新消息，轮询也不会补回（服务端已删）。
   */
  async function deleteOwnMessage(message: PocketRoomMessageView): Promise<{ ok: boolean, message?: string }> {
    return deleteOwnMessageWithHttp(message)
  }

  async function deleteOwnMessageWithHttp(message: PocketRoomMessageView): Promise<{ ok: boolean, message?: string }> {
    if (smallPreviewMode.value)
      return { ok: false, message: '通过小房间入房验证后才能删除消息' }
    const channel = activeChannel
    if (!channel)
      return { ok: false, message: '请先进入房间' }
    if (!canDeleteMessage(message))
      return { ok: false, message: '只能删除自己发送的消息' }
    try {
      await window.mainAPI.pocketDeleteRoomMessage(channel.channelId, message.msgIdClient, message.msgTime)
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    messages.value = messages.value.filter(item => item.id !== message.id)
    // 去重键让位给 deletedMessageIds：窗口裁剪会回收旧键，删除态不能跟着丢
    messageKeys.delete(message.id)
    deletedMessageIds.add(message.id)
    return { ok: true }
  }

  /**
   * 实时推送的可见性（与 HTTP 两档口径对齐）：「全部消息」全收；
   * 「只看房主」只收房主与自己——homeowner 链路本就不返回其他成员的发言，
   * 实时链路不过滤会让两档口径不一致（同样一条消息，轮询能显示、推送不能）。
   */
  function visibleInScope(view: PocketRoomMessageView): boolean {
    if (messageScope.value === 'all')
      return true
    const ownerId = selectedUserId.value === null ? '' : String(selectedUserId.value)
    return view.userId === ownerId || isOwnMessage(view)
  }

  /**
   * QChat 事件批次（主进程推给订阅了该账号房间会话的窗口）：连接状态 + 频道消息。
   * 消息只认当前订阅频道与 ready 态——切房瞬间可能收到旧频道的尾包；首屏拉取中
   * （replace）插进来的消息会被回包顶掉（去重键已登记但不在新页里），交给轮询补齐。
   */
  function onRoomBatch(batch: PocketRoomBatch): void {
    if (batch.kind === 'status') {
      const previous = qchatStatus.value
      qchatStatus.value = batch.status
      qchatHint.value = batch.message || ''
      // 重连成功后立即补拉断线期间的消息，不等下一个 30s 轮询节拍
      if (batch.status === 'connected'
        && (previous === 'reconnecting' || previous === 'disconnected')
        && messagePollAllowed()
        && qchatCoversActiveChannel()) {
        void pollRoomMessages(true)
      }
      return
    }
    if (smallPreviewMode.value || chatStatus.value !== 'ready' || !activeChannel)
      return
    const message = batch.message
    if (message.channelId !== activeChannel.channelId || message.serverId !== activeChannel.serverId)
      return
    const view = normalizePocketRoomQChatMessage(message)
    if (view && visibleInScope(view)) {
      const startedAt = performance.now()
      const fresh = mergeMessages([view], 'append')
      const elapsedMs = Math.round(performance.now() - startedAt)
      if (fresh > 0 && elapsedMs >= 16)
        perfLog('room-push', { channelId: message.channelId, ms: elapsedMs, total: messages.value.length })
    }
  }

  const stopRoomBatch = window.mainAPI.pocketRoomBatch(onRoomBatch)

  /** 已持有消息里最早的 msgTime（>0）；作上翻游标的兜底探测点 */
  function earliestHeldMsgTime(): number {
    let min = 0
    for (const item of messages.value) {
      if (item.msgTime > 0 && (min === 0 || item.msgTime < min))
        min = item.msgTime
    }
    return min
  }

  /** 拉取并归一一页房间消息；mode 见 mergeMessages */
  async function fetchRoomPage(
    channel: { serverId: string, channelId: string },
    nextTime: number,
    mode: 'replace' | 'prepend' | 'append',
  ): Promise<void> {
    const requestId = selectRequestId
    const scope = messageScope.value
    const startedAt = performance.now()
    // 上翻游标兜底：游标为 0（首屏回过 0 / 上次上翻无进展）时，用最早持有消息的 msgTime 作为探测
    const cursor = resolveMessageQueryCursor(mode, nextTime, earliestHeldMsgTime())
    let ipcDoneAt: number
    let rawCount: number
    let views: PocketRoomMessageView[]
    let responseNextTime: number
    if (smallPreviewMode.value && smallRoomQChatPreview.isPreviewChannel(channel)) {
      if (mode === 'append')
        return
      const page = await smallRoomQChatPreview.fetchPage(channel, { mode, cursor, scope })
      ipcDoneAt = performance.now()
      if (requestId !== selectRequestId)
        return
      rawCount = page.views.length
      views = page.views
      responseNextTime = page.nextTime
    }
    else {
      const result = await window.mainAPI.pocketGetRoomMessages(channel.channelId, channel.serverId, cursor, scope)
      ipcDoneAt = performance.now()
      // 回包期间已切房 / 换了拉取口径：旧回包不得并入当前列表
      if (requestId !== selectRequestId)
        return
      rawCount = result.messages.length
      views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      responseNextTime = result.nextTime
    }
    // 只看房主时剔掉混入的官方系统账号发言（接口侧不区分）
    const mergedInput = scope === 'member' ? views.filter(item => item.userId !== OFFICIAL_POCKET_USER_ID) : views
    const freshCount = mergeMessages(mergedInput, mode)
    const mergeDoneAt = performance.now()
    const elapsedMs = Math.round(mergeDoneAt - startedAt)
    const ipcMs = Math.round(ipcDoneAt - startedAt)
    const mergeMs = Math.round(mergeDoneAt - ipcDoneAt)
    const totalAfter = messages.value.length
    // 渲染耗时：merge 到下一帧回调，定位切房/翻页时的 long task 是否来自 Vue 更新 + DOM 渲染
    const logRenderPerf = () => {
      const renderMs = Math.round(performance.now() - mergeDoneAt)
      if (mode === 'append' && freshCount < 10 && renderMs < 50)
        return
      perfLog('room-render', {
        mode,
        channelId: channel.channelId,
        ipcMs,
        mergeMs,
        renderMs,
        raw: rawCount,
        fresh: freshCount,
        total: totalAfter,
        scope,
      })
    }
    void nextTick(() => {
      if (typeof requestAnimationFrame === 'function')
        requestAnimationFrame(logRenderPerf)
      else
        logRenderPerf()
    })
    // 轮询（append）只管追加新消息：回包游标属「最新一页」，不能拿去写上翻游标
    if (mode === 'append') {
      // 空闲轮询不打日志，避免 5s 一条淹没终端；有新消息或慢请求才记一行
      if (freshCount > 0 || elapsedMs >= 150) {
        perfLog('room-fetch', {
          mode,
          channelId: channel.channelId,
          ms: elapsedMs,
          raw: rawCount,
          fresh: freshCount,
          total: totalAfter,
          scope,
          cursor,
        })
      }
      return
    }
    // 历史状态推进集中在纯函数：replace 写游标；prepend 以「有进展」判失速，连续无进展才到头
    const nextHistory = advanceRoomHistoryState({
      mode,
      state: { cursor: historyCursor, missStreak: historyMissStreak, exhausted: historyExhausted.value },
      requestedCursor: cursor,
      responseNextTime,
      freshCount,
    })
    historyCursor = nextHistory.cursor
    historyMissStreak = nextHistory.missStreak
    historyExhausted.value = nextHistory.exhausted
    if (smallPreviewMode.value && smallRoomQChatPreview.isPreviewChannel(channel)) {
      historyCursor = responseNextTime
      historyMissStreak = 0
      historyExhausted.value = responseNextTime === 0
    }
    perfLog('room-fetch', {
      mode,
      channelId: channel.channelId,
      ms: elapsedMs,
      raw: rawCount,
      fresh: freshCount,
      total: totalAfter,
      scope,
      cursor,
    })
  }

  /**
   * 拉取精华消息一页（mode=replace 首屏 / more 弹层加载更多）。
   * 失败只记日志、不打断房间：精华是附加信息，拉不到时顶部条直接不出现。
   * 接口按 msgTime 倒序返回，这里统一再排一次（[0] = 最新），不依赖服务端顺序。
   */
  async function fetchEssencePage(
    channel: { serverId: string, channelId: string },
    mode: 'replace' | 'more',
  ): Promise<void> {
    const requestId = selectRequestId
    const cacheKey = `${channel.serverId}:${channel.channelId}`
    if (mode === 'replace') {
      // TTL 内且同一频道：直接沿用缓存的已加载页，不打接口
      const cached = essenceCache.get(cacheKey)
      if (cached && Date.now() - cached.at < ESSENCE_CACHE_MS) {
        essenceMessages.value = cached.messages
        essenceCursor = cached.cursor
        essenceExhausted.value = cached.exhausted
        essenceLoading.value = false
        return
      }
      essenceMessages.value = []
      essenceCursor = 0
      essenceExhausted.value = false
    }
    essenceLoading.value = true
    try {
      const result = await window.mainAPI.pocketGetRoomEssenceMessages(
        channel.channelId,
        channel.serverId,
        mode === 'more' ? essenceCursor : 0,
      )
      // 回包期间可能已切房 / 切频道：过期回包不得写进当前房间的状态
      if (requestId !== selectRequestId)
        return
      const views = result.messages
        .map(normalizePocketRoomMessage)
        .filter((item): item is PocketRoomMessageView => item !== null)
      const existing = new Set(essenceMessages.value.map(item => item.id))
      const fresh = views.filter(item => !existing.has(item.id))
      essenceMessages.value = [...essenceMessages.value, ...fresh].sort((a, b) => b.msgTime - a.msgTime)
      essenceCursor = result.nextTime
      essenceExhausted.value = !result.nextTime
      essenceCache.set(cacheKey, {
        messages: essenceMessages.value,
        cursor: essenceCursor,
        exhausted: essenceExhausted.value,
        at: Date.now(),
      })
    }
    catch (error) {
      if (requestId === selectRequestId)
        debugLog('pocket-rooms', '精华消息拉取失败（顶部精华条不展示）', error)
    }
    finally {
      if (requestId === selectRequestId)
        essenceLoading.value = false
    }
  }

  /** 弹层里加载更早的精华（用户主动触发；加载中 / 已到头时 no-op） */
  async function loadMoreEssence(): Promise<void> {
    if (!activeChannel || essenceLoading.value || essenceExhausted.value)
      return
    await fetchEssencePage(activeChannel, 'more')
  }

  // 房间新消息轮询：仅选中房间就绪后由 selectRoom 启动，暂停/恢复随页面激活态。
  // 定义须早于 selectRoom（其成功路径调 resumeMessagePoll）；回调引用的
  // pollRoomMessages 是函数声明，提升后可用
  const { pause: pauseMessagePoll, resume: resumeMessagePoll } = useIntervalFn(
    () => void pollRoomMessages(),
    MESSAGE_POLL_MS,
    { immediate: false },
  )

  /** 消息轮询是否允许运行：窗口可见；组件内还要求 KeepAlive 激活 */
  function messagePollAllowed(): boolean {
    return documentVisibility.value === 'visible' && (!inComponent || pageActive.value)
  }

  /** 按当前可见性 / 房间状态启停轮询定时器 */
  function syncMessagePoll(): void {
    if (messagePollAllowed() && activeChannel && chatStatus.value === 'ready' && !smallPreviewMode.value)
      resumeMessagePoll()
    else
      pauseMessagePoll()
  }

  // 窗口隐藏暂停轮询；恢复可见立即补拉一次，再恢复定时器
  watch(documentVisibility, (visibility) => {
    if (visibility === 'visible' && messagePollAllowed() && activeChannel)
      void pollRoomMessages(true)
    syncMessagePoll()
    syncSmallGateRecheck()
  })

  /** 非作答门禁（以及 403 重锁）的自动重查：页面可见时每 60s 强制拉一次 room/info */
  const { pause: pauseSmallGateRecheck, resume: resumeSmallGateRecheck } = useIntervalFn(
    () => void refreshLockedSmallGate(),
    SMALL_GATE_RECHECK_MS,
    { immediate: false },
  )
  let smallGateRechecking = false

  function canRecheckSmallGate(): boolean {
    return messagePollAllowed()
      && viewMode.value === 'small'
      && !!smallChannel.value
      && !smallChannel.value.closed
      && smallLocked.value
      && !smallRequiresAnswer.value
      && smallGateNotice.value !== null
  }

  function syncSmallGateRecheck(): void {
    if (canRecheckSmallGate())
      resumeSmallGateRecheck()
    else
      pauseSmallGateRecheck()
  }

  /** 强制刷新锁定层门禁：若 room/info 已正常而原先只是不可作答门禁，自动开房 */
  async function refreshLockedSmallGate(): Promise<void> {
    if (smallGateRechecking)
      return
    const channel = smallChannel.value
    const userId = selectedUserId.value
    if (!channel || userId === null || !canRecheckSmallGate())
      return
    const hadAccessDenied = smallAccessDeniedMessage.value !== ''
    const hadGate = smallGate.value !== null
    smallGateRechecking = true
    try {
      await ensureSmallQuestion(true)
      if (viewMode.value !== 'small'
        || selectedUserId.value !== userId
        || smallChannel.value?.channelId !== channel.channelId) {
        return
      }
      // 仍有门禁（题面已重新拉取或仍有不可作答门槛）：不自动放行
      if (smallGate.value !== null || smallQuestion.value !== null)
        return
      if (hadAccessDenied || !hadGate)
        return
      smallAccessDeniedMessage.value = ''
      clearChat()
      await openChannel(userId, channel)
    }
    finally {
      smallGateRechecking = false
      syncSmallGateRecheck()
    }
  }

  function onWindowFocus(): void {
    void refreshLockedSmallGate()
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
    window.addEventListener('focus', onWindowFocus)
  // 锁定态、页面可见性/激活态变化时同步重查定时器
  watch([smallLocked, smallRequiresAnswer, smallGateNotice, viewMode, pageActive, documentVisibility], () => {
    syncSmallGateRecheck()
  })

  /**
   * 取当前 server 的频道与资料（页签显示真实频道名/图标，右侧频道资料卡显示 server 资料）。
   * 一次请求覆盖该 server 下全部频道（大房间与小房间同 server）；命中缓存不再打接口；
   * 失败静默——页签回退通用名，频道资料卡不显示。
   */
  async function ensureChannelMeta(serverId: string, force = false): Promise<void> {
    if (!serverId)
      return
    const apply = (entry: { detail: PocketServerDetail, byId: Map<string, PocketServerChannel> }) => {
      if (selectedRoom.value?.serverId !== serverId && smallChannel.value?.serverId !== serverId)
        return
      channelMeta.value = { serverId, ...entry }
      channelMetaLoading.value = false
    }
    const cached = force ? undefined : serverChannelMetaCache.get(serverId)
    if (cached) {
      if (selectedRoom.value?.serverId === serverId)
        channelMetaLoading.value = false
      apply(cached)
      return
    }
    if (selectedRoom.value?.serverId === serverId)
      channelMetaLoading.value = true
    try {
      const detail = await window.mainAPI.pocketGetServerDetail(serverId, force)
      const byId = new Map(
        detail.channels.filter(item => item.channelId).map(item => [item.channelId, item]),
      )
      const entry = { detail, byId }
      serverChannelMetaCache.set(serverId, entry)
      apply(entry)
      rememberServerIcon(serverId, detail)
    }
    catch (error) {
      if (selectedRoom.value?.serverId === serverId)
        channelMetaLoading.value = false
      debugLog('pocket-rooms', '频道资料拉取失败（页签回退通用名）', error)
    }
  }

  /** 删除渲染层 server 详情缓存（当前正在展示同一个 server 时一并清空，等下一次 ensureChannelMeta 补回） */
  function invalidateChannelMeta(serverId: string): void {
    if (!serverId)
      return
    serverChannelMetaCache.delete(serverId)
    if (channelMeta.value.serverId === serverId) {
      channelMeta.value = { serverId: '', detail: null, byId: new Map() }
      channelMetaLoading.value = false
    }
  }

  /**
   * 发现选中成员的小房间频道（主进程枚举 server 频道列表的结果）；null = 未发现，入口隐藏。
   * 本地没有时让主进程重新枚举一次（server 级间隔，反复选中不会反复打接口）——
   * 房主新建 / 换新的小房间不必等最多一分钟的检测轮才出现。
   * `refresh` 用于同房重选：缓存命中也要问一次主进程，别一直显示已被换掉的旧频道。
   * 只缓存命中：缓存 null 会让新频道等到重启才出现。
   * 频道就位后顺手取一次暗号问题：页签上的锁图标靠它判定「是否需要暗号」，
   * 不能等到切进小房间才拉，否则在大房间视图下永远看不到锁。
   */
  async function ensureSmallChannel(userId: number, refresh = false): Promise<void> {
    const cached = smallChannelCache.get(userId)
    if (cached && !refresh) {
      if (selectedUserId.value === userId)
        smallChannel.value = cached
    }
    else {
      try {
        // 一次往返：主进程查自己的记录，没有（或要求校正）就枚举该 server 的频道列表
        const channel = await window.mainAPI.pocketRefreshSmallChannel(userId, refresh)
        // 强制枚举 / 频道变化后主进程的 server 详情可能已变，渲染层缓存必须作废
        if (refresh || (cached && (channel?.channelId !== cached.channelId || channel?.serverId !== cached.serverId))) {
          const serverId = channel?.serverId || cached?.serverId || ''
          if (serverId) {
            invalidateChannelMeta(serverId)
            if (selectedRoom.value?.serverId === serverId)
              void ensureChannelMeta(serverId)
          }
        }
        if (channel)
          smallChannelCache.set(userId, channel)
        if (selectedUserId.value === userId)
          smallChannel.value = channel
        if (!channel)
          debugLog('pocket-rooms', '小房间入口隐藏：主进程未发现', userId, '强制重查', refresh)
      }
      catch (error) {
        debugLog('pocket-rooms', '小房间频道查询失败（入口降级隐藏）', error)
      }
    }
    if (selectedUserId.value === userId && smallChannel.value && !smallChannel.value.closed)
      void ensureSmallQuestion()
  }

  /**
   * 作废失效的小房间频道并立刻重找：清本地缓存 → 通知主进程清归属 → 强制枚举该 server，
   * 返回房主换上的新频道（没有则 null）。旧频道被删后新频道通常已经在列表里，
   * 不必让用户等下一轮检测。
   */
  async function refreshAfterDrop(userId: number, channelId: string, serverId: string): Promise<PocketRoomChannel | null> {
    smallChannelCache.delete(userId)
    smallQuestionCache.delete(channelId)
    smallGateCache.delete(channelId)
    invalidateChannelMeta(serverId)
    if (selectedUserId.value === userId) {
      smallChannel.value = null
      smallQuestion.value = null
      smallGate.value = null
      smallAccessDeniedMessage.value = ''
      viewMode.value = 'room'
    }
    try {
      await window.mainAPI.pocketInvalidateSmallChannel(userId)
      const channel = await window.mainAPI.pocketRefreshSmallChannel(userId, true)
      if (channel)
        smallChannelCache.set(userId, channel)
      return channel
    }
    catch (error) {
      debugLog('pocket-rooms', '小房间重新发现失败（入口暂时隐藏）', error)
      return null
    }
    finally {
      if (selectedRoom.value?.serverId === serverId)
        void ensureChannelMeta(serverId)
    }
  }

  /**
   * 拉取当前小房间的门禁定性，只有暗号门禁才继续拉题面。
   * 鸡腿 / 贡献等不可作答门禁没有暗号可答，跳过 `pocketGetRoomQuestion`（否则必失败并打异常日志）。
   * 门禁按 `SMALL_GATE_TTL` 缓存：门槛会变，无限缓存会让解锁后的房间一直进不去。
   */
  async function ensureSmallQuestion(force = false): Promise<void> {
    const channel = smallChannel.value
    if (!channel || channel.closed) {
      smallQuestion.value = null
      smallGate.value = null
      smallAccessDeniedMessage.value = ''
      return
    }
    const channelId = channel.channelId
    const gate = await ensureSmallGate(channelId, force)
    if (gate === undefined) {
      // 门禁接口本身失败：保持原状，不把已有问题/门禁清掉
      smallQuestionLoading.value = false
      return
    }
    if (gate?.kind !== 'question') {
      // 无门禁或不可作答门禁（鸡腿 / 贡献 / 未知）：没有题面可拉，直接落空
      smallQuestionCache.set(channelId, { question: null, at: Date.now() })
      if (selectedUserId.value !== null && smallChannel.value?.channelId === channelId)
        smallQuestion.value = null
      // 真实的可识别门禁覆盖 403 提示；null / unknown 不清，避免把 403 重锁状态误放行
      if (gate && gate.kind !== 'unknown')
        smallAccessDeniedMessage.value = ''
      smallQuestionLoading.value = false
      return
    }
    const cached = force ? undefined : smallQuestionCache.get(channelId)
    if (cached && Date.now() - cached.at < SMALL_GATE_TTL) {
      smallQuestion.value = cached.question
    }
    else {
      smallQuestionLoading.value = true
      try {
        const question = await window.mainAPI.pocketGetRoomQuestion(channelId, force)
        smallQuestionCache.set(channelId, { question, at: Date.now() })
        if (selectedUserId.value !== null && smallChannel.value?.channelId === channelId) {
          smallQuestion.value = question
          smallAccessDeniedMessage.value = ''
        }
      }
      catch (error) {
        debugLog('pocket-rooms', '暗号问题拉取失败', error)
      }
      finally {
        smallQuestionLoading.value = false
      }
    }
  }

  /** 门禁定性（带 TTL 缓存）；force 绕过缓存；返回 undefined = 本次拉取失败（调用方保持原状） */
  async function ensureSmallGate(channelId: string, force = false): Promise<PocketRoomGate | null | undefined> {
    const cached = force ? undefined : smallGateCache.get(channelId)
    if (cached && Date.now() - cached.at < SMALL_GATE_TTL) {
      if (smallChannel.value?.channelId === channelId)
        smallGate.value = cached.gate
      return cached.gate
    }
    try {
      const gate = await window.mainAPI.pocketGetRoomGate(channelId, force)
      smallGateCache.set(channelId, { gate, at: Date.now() })
      if (smallChannel.value?.channelId === channelId)
        smallGate.value = gate
      return gate
    }
    catch (error) {
      debugLog('pocket-rooms', '房间门禁拉取失败（按未知处理）', channelId, error)
      return undefined
    }
  }

  /**
   * 提交暗号：只有服务端校验通过才解锁并加载小房间消息。
   *
   * 这不是「发送消息」而是**读权限的前置门槛**——小房间发现与题面解析都已完成，
   * 没有这一步整块功能就是打不开的房间。是否放行完全由服务端校验结果决定。
   */
  async function unlockSmall(answer: string): Promise<{ ok: boolean, message?: string }> {
    const channel = smallChannel.value
    const userId = selectedUserId.value
    if (!channel || userId === null)
      return { ok: false, message: '未发现该成员的小房间频道' }
    try {
      const question = smallQuestion.value
      const result = await window.mainAPI.pocketCheckRoomAnswer(
        channel.channelId,
        question?.questionId ?? '',
        answer,
      )
      if (!result.ok)
        return { ok: false, message: result.message || '暗号不正确' }
      // verify 通过不代表 room/info 立刻放行（服务端可能仍停在 2001）：短轮询确认门禁解除后才解锁
      let confirmed = false
      let lastGate: PocketRoomGate | null | undefined
      let lastError: unknown
      for (let index = 0; index < SMALL_GATE_CONFIRM_DELAYS.length; index++) {
        const previousDelay = index === 0 ? 0 : SMALL_GATE_CONFIRM_DELAYS[index - 1]
        const delay = SMALL_GATE_CONFIRM_DELAYS[index] - previousDelay
        if (delay > 0)
          await new Promise(resolve => setTimeout(resolve, delay))
        try {
          const gate = await window.mainAPI.pocketGetRoomGate(channel.channelId, true)
          lastGate = gate
          lastError = undefined
          if (gate === null) {
            confirmed = true
            break
          }
        }
        catch (error) {
          lastError = error
        }
      }
      if (!confirmed) {
        if (lastGate) {
          smallGateCache.set(channel.channelId, { gate: lastGate, at: Date.now() })
          if (smallChannel.value?.channelId === channel.channelId)
            smallGate.value = lastGate
        }
        const message = lastGate
          ? lastGate.message || '暗号已通过，但房间权限尚未生效，请稍后重试'
          : lastError instanceof Error && lastError.message
            ? lastError.message
            : '暗号已通过，但房间权限尚未生效，请稍后重试'
        return { ok: false, message }
      }
      const at = Date.now()
      smallGateCache.set(channel.channelId, { gate: null, at })
      smallQuestionCache.set(channel.channelId, { question: null, at })
      if (smallChannel.value?.channelId === channel.channelId) {
        smallGate.value = null
        smallQuestion.value = null
        smallAccessDeniedMessage.value = ''
      }
      leaveSmallPreview()
      markSmallRoomUnlocked(channel.channelId)
      // 确认轮询期间可能已切房 / 退回大房间：只落解锁态，不误清当前视图或串开旧频道
      if (selectedUserId.value !== userId
        || viewMode.value !== 'small'
        || smallChannel.value?.channelId !== channel.channelId) {
        return { ok: true }
      }
      clearChat()
      await openChannel(userId, channel)
      return { ok: true }
    }
    catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 换拉取口径后重拉当前频道（切消息范围用）：只复位消息流自身，其余状态原样保留。
   *
   * 不走 clearChat + reopenActiveView —— 那条路径推倒的东西比换口径需要的多：
   * 精华消息按频道取、与范围无关，却要被清空再拉一次（顶部条会闪一下）；
   * activeChannel 置空后还得再走一遍 openChannel。这里保留频道与精华，只把
   * 去重键 / 游标 / 到头标记复位，旧口径的消息先留在屏上
   * （chatStatus=loading 由底部文案提示），回包后整体替换。
   *
   * 失败时清空消息：旧口径的内容留在新档位下会读成「这一档就这些」。
   */
  async function reloadMessagesForScope() {
    const channel = activeChannel
    if (!channel)
      return
    selectRequestId++
    const requestId = selectRequestId
    // 在途的精华翻页已作废（回包会因 requestId 不符被丢弃），别把按钮留在加载态
    essenceLoading.value = false
    messageKeys = new Set()
    historyCursor = 0
    historyMissStreak = 0
    historyExhausted.value = false
    chatStatus.value = 'loading'
    chatStatusText.value = ''
    scopeReloading.value = true
    try {
      await fetchRoomPage(channel, 0, 'replace')
    }
    catch (error) {
      if (requestId !== selectRequestId)
        return
      if (handleSmallRoomAccessDenied(channel, error))
        return
      scopeReloading.value = false
      messages.value = []
      messageKeys = new Set()
      chatStatus.value = 'error'
      chatStatusText.value = error instanceof Error ? error.message : String(error)
      return
    }
    if (requestId !== selectRequestId)
      return
    scopeReloading.value = false
    chatStatus.value = 'ready'
    chatStatusText.value = ''
    syncMessagePoll()
  }

  /**
   * 拉取当前频道发言权限（进房时与消息并行，不阻塞消息渲染）。
   * 失败一律保持「未知」：小房间暗号未通过（status 2001）、网络异常都只影响输入框提示，
   * 不能把「没查到」当成「被禁言」——真禁言时服务端发送会拒绝，主进程也会回错误文案。
   * 关闭判定顺带用这里的回包做实时结论，优先于主进程快照。
   */
  async function loadRoomPermission(userId: number, channelId: string): Promise<void> {
    permissionChannelId = channelId
    roomPermission.value = null
    try {
      const permission = await window.mainAPI.pocketGetRoomPermissions(channelId)
      // 回包期间已切房：旧频道的权限不得贴到新房间的输入框上
      if (permissionChannelId !== channelId)
        return
      roomPermission.value = permission
      // 小房间权限请求成功 = room/info 未被门禁拦下（即使权限字段为空）：同步清掉门禁/题面缓存
      if (smallChannel.value?.channelId === channelId) {
        const at = Date.now()
        smallGateCache.set(channelId, { gate: null, at })
        smallGate.value = null
        smallQuestionCache.set(channelId, { question: null, at })
        smallQuestion.value = null
        smallAccessDeniedMessage.value = ''
      }
      applyRoomClosure(userId, channelId, isOfficialAccount(userId) ? false : isRoomClosed(permission?.hasMsgBoard ?? null))
    }
    catch (error) {
      // 也有的关闭形态是直接回错，文案由服务端给
      if (permissionChannelId === channelId) {
        applyRoomClosure(
          userId,
          channelId,
          isOfficialAccount(userId)
            ? false
            : isRoomClosed(null, error instanceof Error ? error.message : String(error)),
        )
      }
      debugLog('pocket-rooms', '房间发言权限拉取失败', error)
    }
  }

  /**
   * 关闭态实时结论的唯一写入口。存档频道只认主进程快照（关闭频道由检测轮统一反查），
   * 这里不再拿 lastMsgList 逐条试 room/info —— 那份探测与主进程完全同源，多打一轮只是浪费。
   */
  function applyRoomClosure(userId: number, channelId: string, closed: boolean): void {
    if (permissionChannelId !== channelId || selectedUserId.value !== userId)
      return
    closureOverrides.value = { ...closureOverrides.value, [channelId]: closed ? 'closed' : 'open' }
  }

  /** 在选中成员下打开指定频道（大房间或小房间）：首屏拉取 + 启动轮询 */
  async function openChannel(userId: number, channel: { serverId: string, channelId: string }) {
    leaveSmallPreview()
    const requestId = selectRequestId
    const startedAt = performance.now()
    activeChannel = channel
    // 切到不同频道时立刻撤掉旧房的 connected：消息首屏就绪后、新频道订阅完成前也不能放行发送
    if (qchatStatus.value === 'connected'
      && (!qchatChannel || qchatChannel.serverId !== channel.serverId || qchatChannel.channelId !== channel.channelId)) {
      qchatStatus.value = 'connecting'
      qchatHint.value = ''
    }
    chatStatus.value = 'loading'
    chatStatusText.value = ''
    // 精华、首屏消息、发言权限三路并行：禁言态晚到也不影响消息先显示
    void fetchEssencePage(channel, 'replace')
    void loadRoomPermission(userId, channel.channelId)
    try {
      await fetchRoomPage(channel, 0, 'replace')
    }
    catch (error) {
      if (requestId === selectRequestId) {
        if (handleSmallRoomAccessDenied(channel, error))
          return
        // 小房间在打开期间被房主更新：旧频道已删除。作废归属并立刻枚举该 server，
        // 找到新频道就直接切过去；没有小房间了才退回大房间，不把「频道不存在」当错误页留给用户。
        if (viewMode.value === 'small' && smallChannel.value?.channelId === channel.channelId && isChannelMissing(error)) {
          const next = await refreshAfterDrop(userId, channel.channelId, channel.serverId)
          if (requestId !== selectRequestId)
            return
          // 只在真的换到了新频道时自动切过去：同一频道重试只会再吃一次 404
          if (next && next.channelId !== channel.channelId && selectedUserId.value === userId) {
            smallChannel.value = next
            viewMode.value = 'small'
            await openChannel(userId, next)
            return
          }
          const bigChannel = channelCache.get(userId)
          if (bigChannel) {
            await openChannel(userId, bigChannel)
            return
          }
          await selectRoom(userId)
          return
        }
        chatStatus.value = 'error'
        chatStatusText.value = error instanceof Error ? error.message : String(error)
      }
      return
    }
    if (requestId !== selectRequestId || selectedUserId.value !== userId)
      return
    chatStatus.value = 'ready'
    chatStatusText.value = ''
    syncMessagePoll()
    perfLog('room-open', {
      userId,
      channelId: channel.channelId,
      mode: viewMode.value,
      ms: Math.round(performance.now() - startedAt),
      messages: messages.value.length,
      scope: messageScope.value,
    })
    // 进房即订阅；退旧房在 sync 内部后置，见 reconcileQChatChannel
    void syncQChatChannel()
  }

  /**
   * 选中房间：取缓存频道 → 拉最近一页消息 → 启动轮询。
   * 频道在首灌时已批量解析并缓存；缓存未命中（关注后有新增）才懒解析。
   * 选中态在 await 期间可能已被切换/清空，回包后必须复核，否则消息会串房。
   * 房间留言流与直播与否无关：未开播的成员同样有房间消息。
   */
  async function selectRoom(userId: number | null) {
    // 同房且已就绪：消息流与轮询保持不动，只校正小房间入口（房主可能刚换了小房间）。
    // 强制重枚举有时间门槛：同一成员每 SAME_ROOM_RECHECK_MS 至多一次，门槛内的重复点击走缓存，
    // 不再每次点击都绕过缓存打接口。频道真正失效仍由 refreshAfterDrop 的 force 路径处理。
    if (userId === selectedUserId.value && chatStatus.value === 'ready') {
      if (userId !== null) {
        const now = Date.now()
        const last = sameRoomRecheckAt.get(userId) ?? 0
        const force = now - last >= SAME_ROOM_RECHECK_MS
        if (force)
          sameRoomRecheckAt.set(userId, now)
        void ensureSmallChannel(userId, force)
        // 同房重选也顺便恢复断开的 QChat 连接（之前必须切走再回来才能重连）
        if (qchatStatus.value === 'disconnected')
          void syncQChatChannel()
      }
      return
    }
    clearChat()
    selectedUserId.value = userId
    // 官方号（袋王 / 各团官方号）的频道由官方账号发言组成，没有「房主本人」，
    // homeowner 会把它们当系统账号过滤掉，开场就是空列表——默认走全部消息。
    // 手动切过的范围随切房复位，与其他成员口径一致。
    // 复位属于「换房初始化」，不是用户切范围：不能触发 watcher 重拉消息，
    // 否则它会推进 selectRequestId，把在途 openChannel 打断在末尾 syncQChatChannel 之前，
    // 导致官方号 / 切回成员房都停在「正在连接」。
    const nextScope = userId !== null && isOfficialAccount(userId) ? 'all' : 'member'
    if (messageScope.value !== nextScope) {
      suppressScopeReload = true
      try {
        messageScope.value = nextScope
      }
      finally {
        suppressScopeReload = false
      }
    }
    // 视图随选中成员复位到大房间；小房间频道异步发现（不阻塞大房间首屏）
    viewMode.value = 'room'
    smallChannel.value = null
    smallQuestion.value = null
    smallGate.value = null
    smallAccessDeniedMessage.value = ''
    if (userId === null) {
      // 退房（点空白处取消选中）：同步退掉 QChat 订阅，连接交给主进程按需销毁
      void syncQChatChannel()
      return
    }
    void ensureSmallChannel(userId)

    const requestId = selectRequestId
    chatStatus.value = 'loading'
    chatStatusText.value = ''

    let channel = channelCache.get(userId) ?? null
    if (!channel) {
      try {
        channel = await window.mainAPI.pocketGetRoomChannel(userId)
      }
      catch (error) {
        if (requestId === selectRequestId) {
          chatStatus.value = 'error'
          chatStatusText.value = error instanceof Error ? error.message : String(error)
        }
        return
      }
      if (requestId !== selectRequestId)
        return
      if (!channel?.serverId || !channel?.channelId) {
        chatStatus.value = 'error'
        chatStatusText.value = '未解析到该成员的房间频道'
        return
      }
      channelCache.set(userId, channel)
    }

    // 频道名（页签显示真实名称）：与消息首屏并行，失败回退通用名
    void ensureChannelMeta(channel.serverId)

    await openChannel(userId, channel)
  }

  /**
   * 把临时房间并入左列：置顶（见 sortRooms），已在关注列表里则就地撤掉临时条目
   * ——同一成员两条会重复，关注条目已覆盖它。
   */
  function insertTemporaryRoom() {
    const temp = temporaryRoom.value
    if (!temp)
      return
    if (rooms.value.some(room => room.userId === temp.userId)) {
      temporaryRoom.value = null
      return
    }
    rooms.value = [temp, ...rooms.value]
    sortRooms(rooms.value)
  }

  /** 撤掉临时房间（左列关掉按钮 / 路由 query 消失）：正看着它就一并清空右侧消息区 */
  function closeTemporaryRoom() {
    const temp = temporaryRoom.value
    if (!temp)
      return
    temporaryRoom.value = null
    rooms.value = rooms.value.filter(room => room !== temp)
    if (selectedUserId.value === temp.userId) {
      selectedUserId.value = null
      clearChat()
      void syncQChatChannel()
    }
  }

  /**
   * 取关后把房间移出左列：这一列的唯一来源就是关注名单（口袋 ∪ 本地），两边都不再关注时
   * 它不该继续留在列表里。正看着它就把右侧一并收起，与屏蔽摘除同一条处理；
   * 临时房间不在关注名单内，原样保留。
   *
   * 快照同步重写：否则下次冷启动的首帧会把已取关的房间再从本地快照水合出来。
   */
  function dropRoom(userId: number): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.temporary)
      return
    rooms.value = rooms.value.filter(item => item.userId !== userId)
    sortedUnreadIds = collectUnreadIds(rooms.value)
    if (selectedUserId.value === userId) {
      selectedUserId.value = null
      clearChat()
      void syncQChatChannel()
    }
    saveSnapshotRooms()
  }

  /**
   * 临时房间「转正」：用户从资料卡给它加了关注（口袋或本地），它从此属于关注名单，
   * 不该再带「临时」标记或关闭钮。temporaryRoom 一并清掉，否则下次首灌的
   * insertTemporaryRoom 会把它当重复条目撤掉。
   */
  function promoteTemporaryRoom(userId: number): void {
    const temp = temporaryRoom.value
    if (!temp || temp.userId !== userId)
      return
    temporaryRoom.value = null
    const room = rooms.value.find(item => item.userId === userId)
    if (room)
      room.temporary = false
  }

  /**
   * 关注来源变化的唯一落点（资料卡两个关注开关共用）：写回房间来源；从「不关注」
   * 变成「关注」时顺手把临时条目转正，两边都不再关注时移出左列。快照一并重写，
   * 免得首帧水合出旧的关注标记。
   */
  function applyRoomFollowSource(userId: number, source: PocketRoomFollowSource | undefined): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room)
      return
    if (source)
      promoteTemporaryRoom(userId)
    room.followSource = source
    if (!source) {
      dropRoom(userId)
      return
    }
    saveSnapshotRooms()
  }

  /**
   * 账号关注操作成功后增量维护口袋侧镜像，供上面的本地名单 watch 重算来源。
   * 必须在账号请求成功之后调用：失败时保持旧态，下一轮 load() 会重新拉取权威名单。
   */
  function notePocketFollow(userId: number, followed: boolean): void {
    const next = new Set(pocketFollowIds.value)
    if (followed)
      next.add(userId)
    else
      next.delete(userId)
    pocketFollowIds.value = next
  }

  /**
   * 临时打开某成员的大房间（成员详情卡入口 → 路由 query 的唯一入口）。
   *
   * 与关注房间的区别只在「条目从哪来」：不改关注名单、不落盘。频道经
   * services/room-channel 解析（与入口显隐共用同一份缓存），拿到后并入列表并走
   * selectRoom 的同一条链路（小房间发现 / 频道名 / 首屏 / 轮询）。
   * 已关注成员不建临时条目——左列本来就有它。
   */
  async function openTemporaryRoom(userId: number): Promise<{ ok: boolean, message?: string }> {
    // 必须等登录态落库：否则冷启动首帧会被误判成「未登录」而拒绝打开
    await refreshPocketAuthState()
    if (!pocketAuthState.value.loggedIn)
      return { ok: false, message: '登录口袋48账号后才能查看房间' }

    const channel = await resolveMemberRoomChannel(userId)
    if (!channel)
      return { ok: false, message: '未查询到该成员的大房间' }

    // 频道入册：selectRoom 命中缓存即不再打一次 jump
    channelCache.set(userId, channel)

    if (rooms.value.some(room => room.userId === userId)) {
      temporaryRoom.value = null
      await selectRoom(userId)
      return { ok: true }
    }

    // 成员详情由本地名录反查（与关注房间同口径）；查不到降级为口袋昵称，不阻断打开
    const member = await findMemberByUserId(userId).catch(() => null)
    temporaryRoom.value = {
      userId,
      nickname: member?.realName || member?.nickname || `口袋用户 ${userId}`,
      avatar: member?.avatar || '',
      teamName: member?.teamName || '',
      teamColor: member?.teamColor || '',
      serverId: channel.serverId,
      channelId: channel.channelId,
      preview: '',
      previewTime: 0,
      live: liveByUserId.value.get(userId) ?? null,
      temporary: true,
    }
    insertTemporaryRoom()
    const temp = temporaryRoom.value
    if (temp)
      void refreshRoomAvatars([temp], false)
    await selectRoom(userId)
    return { ok: true }
  }

  /**
   * 按当前 `viewMode` 重开频道（调用方负责先 clearChat）。
   * 切视图与切消息范围共用这一条重开路径——范围变化只换拉取口径，不该改变看的是哪个频道。
   * 小房间频道缺失（自愈尚未发现）时退回大房间。
   */
  async function reopenActiveView() {
    const userId = selectedUserId.value
    if (userId === null)
      return
    const mode = viewMode.value
    if (mode === 'small' && smallChannel.value) {
      // 小房间锁定态：不拉消息，渲染层展示暗号输入层（解锁成功后 unlockSmall 里补拉）
      if (smallLocked.value) {
        if (smallPreviewAvailable.value)
          await openSmallPreview(userId, smallChannel.value)
        else
          void ensureSmallQuestion()
        return
      }
      await openChannel(userId, smallChannel.value)
      return
    }
    const channel = channelCache.get(userId) ?? null
    if (channel) {
      if (mode === 'small')
        viewMode.value = 'room'
      await openChannel(userId, channel)
      return
    }
    // 大房间频道缓存缺失：走完整选中流程补解析（会把视图复位到大房间，此处正确）
    viewMode.value = 'room'
    await selectRoom(userId)
  }

  /**
   * 切换大房间 / 小房间视图：换频道重拉当前成员的消息流（去重键/游标随 clearChat 复位）。
   * 轮询与翻历史走 activeChannel，自动跟随。
   */
  async function setViewMode(mode: PocketRoomViewMode) {
    if (viewMode.value === mode)
      return
    viewMode.value = mode
    smallAccessDeniedMessage.value = ''
    if (selectedUserId.value === null)
      return
    clearChat()
    await reopenActiveView()
  }

  /** 加载更早历史（prepend 到消息流头部） */
  async function loadMoreHistory() {
    if (!activeChannel || loadingMore.value || historyExhausted.value)
      return
    const channel = activeChannel
    loadingMore.value = true
    try {
      await fetchRoomPage(channel, historyCursor, 'prepend')
    }
    catch (error) {
      if (handleSmallRoomAccessDenied(channel, error))
        return
      chatStatusText.value = error instanceof Error ? error.message : String(error)
      debugLog('pocket-rooms', '房间历史加载失败', error)
    }
    finally {
      loadingMore.value = false
    }
  }

  /** 上次轮询时刻（ms）与所属频道：QChat 健康时据此放宽到 MESSAGE_POLL_QCHAT_MS；换频道重新起算 */
  let lastMessagePollAt = 0
  let lastMessagePollChannel = ''

  /** 当前房间是否由 QChat 推送覆盖：订阅的正是当前频道且已连接（只认 qchatChannel，enter 成功后才写入） */
  function qchatCoversActiveChannel(): boolean {
    const channel = activeChannel
    const subscribed = qchatChannel
    return !!channel && !!subscribed
      && subscribed.serverId === channel.serverId
      && subscribed.channelId === channel.channelId
      && subscribed.readOnly === smallPreviewMode.value
      && qchatStatus.value === 'connected'
  }

  /** 轮询用：拉最新一页，只追加新消息（无新消息零开销） */
  async function pollRoomMessages(force = false) {
    // 已关闭房间的当前频道恒空；判定后停掉空转轮询，历史由按日期入口走旧频道
    if (!activeChannel || chatStatus.value !== 'ready' || roomClosed.value || smallPreviewMode.value)
      return
    // 换频道重新起算，不借上一个房间的时间戳
    const channelKey = `${activeChannel.serverId}:${activeChannel.channelId}`
    if (channelKey !== lastMessagePollChannel) {
      lastMessagePollChannel = channelKey
      lastMessagePollAt = 0
    }
    // QChat 健康时放宽到 30s；断开后下一个 5s tick 即补拉；force（切回页面）绕过节流
    if (shouldSkipMessagePoll({
      force,
      qchatCovered: qchatCoversActiveChannel(),
      sinceLastPollMs: Date.now() - lastMessagePollAt,
    })) {
      return
    }
    const channel = activeChannel
    lastMessagePollAt = Date.now()
    try {
      await fetchRoomPage(channel, 0, 'append')
    }
    catch (error) {
      if (handleSmallRoomAccessDenied(channel, error))
        return
      // 失败不占降频窗口，按 5s 重试
      if (lastMessagePollChannel === channelKey)
        lastMessagePollAt = 0
      debugLog('pocket-rooms', '房间新消息轮询失败', error)
    }
  }

  /**
   * 分享消息指向的直播是否在播：true = 在播，false = 不在播（按回放处理），null = 直播列表还没拉过。
   * 数据来自共享 live-status store：120s 轮询 / 页面恢复 / 手动刷新都会更新。
   */
  function isSharedLiveOnAir(liveId: string): boolean | null {
    if (!liveId || liveIdSet.value === null)
      return null
    return liveIdSet.value.has(liveId)
  }

  /**
   * 打开直播分享卡对应的独立播放窗（房间页唯一的开播入口）。
   * 分享消息可能指向实时直播，也可能指向录播/回放；liveType/开播时间缺失时按
   * 「视频 + 现在」降级：不能把 0 传下去——播放器的「已播时长」会显示成 1970 起算的时长。
   *
   * 直播/回放选路对齐参考实现 yaya_msg：消息本身不带可靠标记，以当前直播列表为准——
   * liveId 在播 → 直播窗；不在播（或消息显式标记回放）→ 回放窗。
   */
  function openSharedLive(message: PocketRoomMessageView) {
    if (!message.liveId)
      return
    const { openLive, openPlayback } = useFloatPlayersStore()
    const payload = {
      liveId: message.liveId,
      nickname: message.nick,
      title: liveShareTitle(message.text) || '直播分享',
      startTime: message.liveStartTime || Date.now(),
      liveType: message.liveType || 1,
    }
    if (message.liveIsPlayback || isSharedLiveOnAir(message.liveId) !== true)
      openPlayback(payload)
    else
      openLive(payload)
  }

  /** 可见且房间已加载时订阅共享直播轮询；最后一个消费者释放后 store 自动停表。 */
  function syncLiveStatusPolling(): void {
    const shouldPoll = pageActive.value && pocketAuthState.value.loggedIn && rooms.value.length > 0
    if (shouldPoll && !releaseLiveStatusPolling) {
      releaseLiveStatusPolling = acquireLiveStatusPolling()
    }
    else if (!shouldPoll && releaseLiveStatusPolling) {
      releaseLiveStatusPolling()
      releaseLiveStatusPolling = null
    }
  }

  // pageActive 由 onActivated / onDeactivated 维护，只剩共享直播轮询一个开关
  watch([pageActive, loggedIn, () => rooms.value.length], () => {
    syncLiveStatusPolling()
  }, { immediate: true })

  // onActivated/onDeactivated 仅在组件 setup 中有效：裸 effectScope（单测）直驱时跳过
  if (getCurrentInstance()) {
    onActivated(() => {
      pageActive.value = true
      // 成员集合输入未变且在复用窗口内则沿用当前列表（直播与预览由共享轮询和镜像维护）；
      // 否则整表重拉，清掉陈旧的 pocketFollowError 并按两份名单重建左列。
      if (listNeedsReload())
        void load()
      // 后台期间 QChat 推送会被 onRoomBatch 拦截，切回且窗口可见时绕过 30s 节流立即补拉
      if (activeChannel && documentVisibility.value === 'visible')
        void pollRoomMessages(true)
      syncMessagePoll()
      syncSmallGateRecheck()
    })
    onDeactivated(() => {
      pageActive.value = false
      pauseMessagePoll()
      pauseSmallGateRecheck()
    })
  }

  // 退出或切换账号时撤销上一账号的订阅和页面数据；用包含 accountId 的指纹统一判定。
  watch([loggedIn, () => pocketAccountKey(pocketAuthState.value)], ([value], [wasLoggedIn]) => {
    if (wasLoggedIn) {
      rooms.value = []
      selectedUserId.value = null
      temporaryRoom.value = null
      clearChat()
      smallAccessDeniedMessage.value = ''
      qchatStatus.value = 'disconnected'
      qchatHint.value = ''
      void syncQChatChannel()
    }
    if (value || wasLoggedIn)
      void load()
  })

  // 切换消息范围：接口按范围过滤，只能重拉当前频道最近一页（未选中时切了也无需动作）。
  // 走 reloadMessagesForScope —— 频道没变，不必 clearChat + 重开（会连带清掉与范围无关的精华）。
  // 小房间锁定态不拉消息（暗号层展示），只补一次题面；频道尚未打开时才回退到原重开路径。
  // 同步 flush：selectRoom 复位默认范围时才能用 suppressScopeReload 精确跳过；
  // 异步 watcher 会在 openChannel 的 await 期间重拉消息、推进 selectRequestId 打断进房流程。
  watch(messageScope, () => {
    if (suppressScopeReload)
      return
    if (selectedUserId.value === null)
      return
    if (!activeChannel) {
      if (smallLocked.value) {
        if (smallPreviewAvailable.value && smallChannel.value)
          void openSmallPreview(selectedUserId.value, smallChannel.value)
        else
          void ensureSmallQuestion()
        return
      }
      clearChat()
      void reopenActiveView()
      return
    }
    void reloadMessagesForScope()
  }, { flush: 'sync' })

  // 卸载/作用域销毁：停轮询、退 QChat 订阅（消息区状态随页面销毁自然废弃）
  onScopeDispose(() => {
    loadRequestId++
    selectRequestId++
    pageActive.value = false
    releaseLiveStatusPolling?.()
    releaseLiveStatusPolling = null
    pauseMessagePoll()
    pauseSmallGateRecheck()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
      window.removeEventListener('focus', onWindowFocus)
    stopRoomBatch()
    clearSendCooldown()
    leaveSmallPreview()
    // 先清空跟踪目标再同步：不清的话 reconcile 看到「同房」直接返回，订阅不退
    activeChannel = null
    void syncQChatChannel()
  })

  return {
    rooms,
    pageActive,
    loading,
    liveRefreshing,
    loadError,
    pocketFollowError,
    hiddenRoomCount,
    loggedIn,
    selectedUserId,
    selectedRoom,
    temporaryRoom,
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
    smallLocked,
    smallPreviewMode,
    smallPreviewAvailable,
    smallQuestion,
    smallQuestionLoading,
    smallAccessDeniedMessage,
    /** 不可作答的门禁（赠送鸡腿等）：锁定层改成说明，不给输入框 */
    smallGateNotice,
    /** 小房间是否已关闭（hasMsgBoard=0 / 实时 room/info 结论）：页签与空态用 */
    smallRoomClosed,
    /** 小房间最新一条消息预览（未解锁也能展示） */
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
    refresh: load,
    refreshRoomStatus,
    refreshRoomPreviews,
    selectRoom,
    setViewMode,
    unlockSmall,
    openTemporaryRoom,
    closeTemporaryRoom,
    /** 关注开关改完来源后统一落库（见 applyRoomFollowSource） */
    applyRoomFollowSource,
    /** 口袋账号关注成功后维护镜像（见 notePocketFollow） */
    notePocketFollow,

    /** 该 userId 是否是官方频道（袋王 / 各团官方号）：官方号无队伍归属，也没有翻牌业务 */
    isOfficialAccount,

    /** 切回页面时列表是否需要整表重拉（复用窗口 + 成员集合签名），见 onActivated */
    listNeedsReload,

    loadMoreHistory,
    openSharedLive,
    isSharedLiveOnAir,

    qchatStatus,
    qchatHint,
    /** 手动重连当前频道（连接断开 / 卡在正在连接时由输入条右侧重试图标触发） */
    retryQChatConnection: retryQChatChannel,
    /** 当前房间是否允许发言（房主房间级禁言时 false，输入框据此禁用） */
    canSpeak,
    canSendGift,
    currentChannelId,
    sendBusy,
    sendCooldownLeft,
    replyTarget,
    isOwnMessage,
    canReplyMessage,
    canDeleteMessage,
    startReply,
    cancelReply,
    sendMessage,
    deleteOwnMessage,
  }
}
