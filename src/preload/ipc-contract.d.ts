/**
 * preload IPC 契约的单一来源：
 * - `IpcInvokeMap` 同时约束 preload 的通用 `invokeIpc()` 与主进程的通用 `handleTraced()`
 * - `IpcEventMap` 约束渲染层事件订阅；新增/改名通道漏改会直接 typecheck 报错
 * - 文件末尾通过 `declare global` 暴露给渲染进程的 `window.mainAPI`
 * - 分组顺序与 `index.ts` 中的实现保持一致，便于按域对照阅读
 *
 * 返回值类型以 Rust 侧 handler 的真实返回为准，DTO 定义见同目录 `contract-types.d.ts`。
 */
import type { AppConfig, ConfigKey, DanmakuDisplayKey, DanmakuDisplayToggle, FloatTopmost, RoomMessageDisplayKey, RoomMessageDisplayToggle } from '@common/app-config'
import type { BilibiliLiveErrorInfo } from '@common/bilibili-rooms'
import type { LiveDanmaku } from '@common/live-danmaku'
import type { GiftPendingReview, LiveGiftCatalog, LiveGiftOrder, LiveGiftQuantities, LiveGiftResult, RoomGiftCatalog, RoomGiftOrder, RoomGiftQuantities, RoomGiftResult } from '@common/live-gift'
import type { MemberFlag, MemberFlagKind } from '@common/member-flags'
import type { PocketClientProfileId } from '@common/pocket-client-profile'
import type { RemoteConfigSnapshot } from '@common/remote-config'
import type {
  AllMemberItem,
  MemberDataContent,
  NetDiagnoseItem,
  OfficialInfoItem,
  StarAdjunctItem,
  StarInfoItem,
  TaskSnapshot,
} from './contract-types'

// 网络请求参数（对端：main/ipc/register-system-ipc.ts；body 为序列化后的字符串）
export interface NetRequestOptions {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

/**
 * 网络请求回包：状态码与响应头必须原样回到渲染层。
 *
 * 主进程不能把非 2xx 统一抛成 Error——跨 IPC 的 reject 只保留 message，
 * 状态码会丢，渲染层就无法区分「429 该停」与「502 该重试」。
 */
export interface NetResponse {
  status: number
  body: string
  headers: Record<string, string>
}

// 网络诊断结果随契约一起暴露（渲染端设置页诊断列表消费）
export type { NetDiagnoseItem }

// ===== 成员与屏蔽名单 =====

// 类型随契约一起暴露（preload/index.ts 实现侧与渲染端合并函数引用）
export type { AllMemberItem, MemberDataContent, OfficialInfoItem, StarAdjunctItem }

// 类型随契约一起暴露（preload/index.ts 实现侧与渲染端引用）
export type { MemberFlag, MemberFlagKind }
// 客户端身份（本项目只保留口袋48）：跨进程传递与界面展示共用，来源 common
export type { PocketClientProfileId }
export type MemberInfo = StarInfoItem & { teamColor: string }

/**
 * getMemberTree 返回的成员树载荷（团体 → 队伍 → 成员叶子）。
 * 叶子节点是 starInfo 全量字段的 spread，字段由渲染端按需声明
 * （如 Members.vue 的 MemberDetail），故保留任意字段索引。
 */
export interface MemberTreeLeafNode {
  label: string
  value: string
  [key: string]: any
}

/** 队伍节点 */
export interface MemberTreeTeamPayload {
  teamName: string
  label: string
  value: string
  /** 队伍徽章（可能是相对路径，展示前需归一化） */
  teamBadge: string
  /** 队伍色（teamInfo 派生）；旧快照缺字段时为空串 */
  teamColor?: string
  children: MemberTreeLeafNode[]
}

/** 团体节点（树的根层） */
export interface MemberTreeGroupPayload {
  groupName: string
  groupId: number | string | undefined
  label: string
  value: string
  children: MemberTreeTeamPayload[]
}

/**
 * getAllMembers 返回：h5.48.cn 落库的 allmembers 成员名单 + 兼职成员档案 + 官方账号
 * （见 main/data.ts 对应类型）。
 */
export interface AllMembersPayload {
  allmembers: AllMemberItem[]
  /** starAdjunctInfo 兼职成员档案（status===1 为有效兼任，渲染端据此归入兼任队伍） */
  adjuncts?: StarAdjunctItem[]
  /**
   * officialInfo 官方账号（袋王 / 各团官方号）：字段与成员记录同构但不是成员，
   * 不在 starInfo 里。房间左列按 userId 反查官方频道（用户可能关注官方号）时用它取名与头像。
   */
  officials?: OfficialInfoItem[]
}

// ===== 房间相册批量下载 =====

/** 一张待下载图片；尺寸来自消息体，0 / 缺省表示未知（主进程下载后识别） */
export interface RoomAlbumDownloadSource {
  url: string
  width?: number
  height?: number
  /** 消息时间（ms），用于生成可读文件名 */
  msgTime?: number
  /** 发送者昵称，用于生成可读文件名 */
  nickname?: string
}

/** 逐张处理进度（对端：main/pocket48/room-album-download.ts） */
export interface RoomAlbumDownloadProgress {
  processed: number
  total: number
  downloaded: number
  skipped: number
  failed: number
}

/** 批量下载结果；canceled=true 表示用户在目录选择器里取消了保存 */
export interface RoomAlbumDownloadResult {
  canceled: boolean
  directory: string
  downloaded: number
  skipped: number
  failed: number
}

// ===== 播放 =====

/** createLiveStream 返回：本地 HTTP-FLV 播放地址（对端：main/stream.ts） */
export interface LiveStreamSession {
  url: string
  /** B 站会话的本地 HLS 兜底地址（FLV 候选全挂时切换；48 源不返回） */
  hlsUrl?: string
  liveId: string
  /** B 站会话实际画质 qn（服务端 current_qn，可能低于请求值；48 源不返回） */
  qn?: number
  /** B 站当前可选画质档位（按 qn 降序；48 源不返回） */
  qualities?: import('../common/bilibili-rooms').BilibiliLiveQuality[]
  /** 当前身份实际可用的最高 qn（超出档位应置灰；48 源不返回） */
  availableMaxQn?: number
}

/** B 站 Cookie 保存状态（只回传脱敏信息，Cookie 内容永不回渲染层） */
export interface BilibiliCookieValidation {
  state: 'valid' | 'invalid' | 'missing' | 'error'
  userId?: number
  userName?: string
  message: string
}

export interface BilibiliCookieStatus {
  configured: boolean
  encrypted: boolean
  updatedAt: number | null
}

/** 一批弹幕（对端：main/bilibili/danmaku-session.ts，攒批后按订阅者下发） */
export interface DanmakuBatch {
  /** 渲染层传入的房间号，多房间订阅时据此过滤 */
  roomId: number
  items: LiveDanmaku[]
}

// ===== 独立播放窗口 =====

/** 独立播放窗类型：live=直播，playback=回放，video=官方视频 MP4（对端：Rust float_window.rs） */
export type FloatPlayerKind = 'live' | 'playback' | 'video'

/**
 * 独立播放窗载荷：渲染端组装（stores/float-players.ts），主进程窗口管理器持有，
 * 播放窗渲染进程再经 floatPlayerGetPayload 回取。必须可结构化克隆。
 */
/** 开独立播放窗结果：limit 表示已达同时打开上限 */
export type FloatWindowOpenResult
  = | { ok: true, focused?: boolean }
    | { ok: false, reason: 'limit', limit: number }

export interface FloatPlayerPayload {
  liveId: string
  /** 主播名称：有值时标题栏展示为 nickname + title */
  nickname?: string
  /** 播放器头部标题 */
  title: string
  startTime: number
  /** 1=视频直播 2=电台 */
  liveType?: number
  /** 0=直播 1=录屏 */
  liveMode?: number
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne)，bilibili=B 站关注直播间 */
  source?: string
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatar?: string
  /** 首帧加载态封面兜底（相对路径或完整 URL） */
  cover?: string
  /** kind=video 时的可播放 MP4 地址（渲染端已把详情接口的相对 filePath 补成完整 URL） */
  videoUrl?: string
  /**
   * 该公演在 B 站直播间的匹配线索。只带线索不带房间号：房间该不该接，由播放窗按
   * 实时标题 + 开播态裁决（见 utils/bilibili-room.ts），个人直播缺省
   */
  bilibiliHint?: import('../common/bilibili-rooms').BilibiliRoomHint
  /** source=bilibili 时对应的 B 站房间号（弹幕与播放共用，跳过标题匹配） */
  bilibiliRoomId?: number
}

// ===== 口袋48账号 =====

/** 口袋48登录态（不含 token 本体；token 只留在主进程） */
export interface PocketAuthState {
  /** 当前激活账号条目的稳定 id；未登录 / 游客态为空串 */
  accountId: string
  loggedIn: boolean
  nickname: string
  avatar: string
  /** 口袋 userId（登录时落盘）；房间页据此判定「自己发的消息」（删除入口只对自己的展示） */
  userId: string
  /** 脱敏手机号（139****1234）；空串表示未记住 */
  mobileMasked: string
  /** 当前登录身份档位（模拟的官方客户端）；未登录时为默认档 */
  clientProfile: PocketClientProfileId
  /** true = 平台无安全加密能力，token 以明文落盘（仅提示用） */
  plainFallback: boolean
  /** 凭证保存时间（ms 时间戳）；0 = 无记录，供设置页展示「已保存 N 天」 */
  savedAt: number
}

/**
 * 已绑定的大号 / 小号。`userId` 一律字符串：服务端 ID 可能超出 JS 安全整数。
 * 主号恒排第一且 `isPrimary=true`；当前账号若不在服务端列表里会补上一行。
 */
export interface PocketLinkedAccount {
  userId: string
  nickname: string
  avatar: string
  isPrimary: boolean
}

export interface PocketAccountList {
  /** 当前生效的账号 userId；未登录为空串 */
  activeUserId: string
  accounts: PocketLinkedAccount[]
}

/** 本地已保存的口袋48账号（多账号切换列表用，不含 token） */
export interface PocketAccountEntry {
  id: string
  nickname: string
  avatar: string
  userId: string
  mobileMasked: string
  /** true = 平台无加密能力，该账号的 token 以明文保存 */
  plainFallback: boolean
  /** true = token 已失效，仅保留资料，点击需重新登录 */
  expired: boolean
  lastUsedAt: number
  /** 当前激活账号 */
  active: boolean
}

/** 私信会话（消息盒列表项）：preview 已把语音 / 视频替换成占位文案 */
export interface PocketConversation {
  id: string
  targetUserId: string
  name: string
  avatar: string
  preview: string
  /** 毫秒时间戳（服务端给什么就用什么，渲染层只做展示） */
  timestamp: number
  unreadCount: number
}

/** 单条私信：正文 / 图片 / 语音 / 视频四选一，其余降级成占位文案 */
export interface PocketDirectMessage {
  id: string
  senderId: string
  senderName: string
  /** true = 官方账号（club），气泡样式与成员不同 */
  senderIsClub: boolean
  text: string
  image: string
  audio?: { url: string, duration: number }
  video?: { url: string, poster?: string }
  timestamp: number
}

/** 消息分页回包：lastTime=0 表示已是尾页（界面据此收掉「加载更多」） */
export interface PocketMessagePage<T> {
  items: T[]
  lastTime: number
}

/** 翻牌价格档（answerType：1 文字 / 2 语音 / 3 视频） */
export interface PocketFanpaiCost {
  answerType: number
  baseCost: number
  normalCost: number
  privateCost: number
  anonymityCost: number
  status: number
}

/** 发言门禁结论：!allowed 时 message 可直接展示，reason 用于界面分支 */
export interface PocketSpeakPermission {
  allowed: boolean
  reason: string
  message: string
  commentStatus: number
  verified: boolean
}

/** 翻牌提交入参（costs 可省略，主进程会自己拉价格表） */
export interface PocketFanpaiQuestion {
  memberId: string
  content: string
  answerType: number
  /** 公开范围：1 公开 / 2 私密 / 3 匿名 */
  type: number
  cost: number
  costs?: PocketFanpaiCost[]
}

export interface PocketFanpaiResult {
  totalMoney: number
  cost: number
}
/** 发送验证码结果：needCaptcha=true 时携带反爬问答题 */
export interface PocketSmsResult {
  needCaptcha: boolean
  question: string
  options: string[]
  message: string
}

/** 登录有效性验证结果：imOk 表示弹幕实际依赖的 IM 凭据链路是否可用 */
export interface PocketVerifyResult {
  valid: boolean
  nickname: string
  userId: string
  level: string
  imOk: boolean
  imAccid: string
  /** 鸡腿余额；moneyOk=false 时三个余额无意义（接口失败不影响登录态判定） */
  moneyOk: boolean
  moneyPay: number
  moneyFree: number
  moneyTotal: number
  /** 鸡翅数量（成长值）；user/info/reload 的 support 字段 */
  support: string
  /** 社交资料：服务端不返回的字段为空串，UI 据此隐藏对应条目 */
  fans: string
  likes: string
  signature: string
  /** 是否已实名（user/info/reload 的 verification）；发言闸门依赖它 */
  verified: boolean
  /** 当前账号能否发言：commentStatus + verification 换算（reason/message 可直接展示） */
  speak: PocketSpeakPermission
  message: string
}

/** 每日签到奖励（POST /user/api/v1/checkin） */
export interface PocketCheckInResult {
  addExp: number
  addMoney: number
  addSupport: number
  days: number
}

/** 成员的房间频道（team server + channel）：口袋 App「房间」留言流的订阅目标 */
export interface PocketRoomChannel {
  serverId: string
  channelId: string
  /** room/info 的频道名（server/detail 未取到时的兜底） */
  channelName?: string
  /** room/info 的频道形态：0 主房间 / 1 小房间（仅小房间查询返回时可能带） */
  channelPocketType?: number
  /** room/info 的访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物 */
  pocketAccessMode?: number
  /** room/info 的频道背景 / 当前用户聊天背景 / 气泡皮肤 */
  bgImg?: string
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
  /** 小房间是否已关闭（hasMsgBoard=0）；来自发现缓存或 room/info 实时结果 */
  closed?: boolean
}

/**
 * 房间发言权限（room/info 的 userFunction，服务端按当前账号算好）。
 * sendText=false 即该房间禁止发言（房主房间级禁言或个人禁言），渲染层据此禁用输入框。
 */
export interface PocketRoomPermission {
  sendText: boolean
  /**
   * 能否在当前房间送礼（`userFunction.sendGift`）：只认明确的 true；
   * 字段缺失 / 非布尔 / 请求失败都不能当作可送礼。与能否发言、是否关注、是否实名无关。
   */
  sendGift?: boolean
  /** 房间级发言冷却（秒）：禁言房间实测 30，常规房间 10 */
  cdTime: number
  /** 房间身份："0" = 普通成员 */
  roomRole: string
  /** 字段含义未确认：实测已关注成员的回包也可能为 false，勿用于关注/权限判断 */
  followFlag: boolean
  /**
   * 该频道是否有房间留言板；null = 回包没给。hasMsgBoard=0 = 已关闭/无留言板
   */
  hasMsgBoard: boolean | null
  /** 频道 ID / 名称 / 所属 server / 房主（room/info channelInfo，所有频道通用） */
  channelId?: string
  channelName?: string
  serverId?: string
  ownerId?: number
  ownerName?: string
  /** 频道背景 / 当前用户聊天背景 / 气泡皮肤（room/info 元数据，所有频道通用） */
  bgImg?: string
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
  /** 频道形态：0 主房间 / 1 小房间/额外频道 */
  channelPocketType?: number
  /** 访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物 */
  pocketAccessMode?: number
  /** 频道功能类型：CHAT_CHANNEL / USER_LIVE / ... */
  functionType?: string
  /** server 类型：1 成员 server / 2 官方 server */
  serverType?: number
}

/** 频道自定义信息（seine 频道详情的 channelCustom） */
export interface PocketServerChannelCustom {
  channelPocketType?: string
  channelFunctionType?: string
  channelIcon?: string
  channelStatus?: string
  jumpPath?: string
  minaId?: string
  openType?: string
}

/** team server 下的频道（seine 频道详情）：channelId + 服务端给的频道名 + 可用于过滤的元数据 */
export interface PocketServerChannel {
  channelId: string
  channelName: string
  /** 0 = 系统频道，1 = 自定义频道；缺失 = 回包没给 */
  type?: number
  /** 频道图标（seine GroupChannel.icon） */
  icon?: string
  /** 频道自定义元数据（类型 / 功能 / 图标） */
  channelCustom?: PocketServerChannelCustom
  /** 频道房主 userId（部分回包提供；缺失 = 无法据此归属） */
  ownerId?: number
}

/** team server 资料 + 频道列表（seine server/detail 的 chatServerInfo 与 channelInfoList） */
export interface PocketServerDetail {
  serverId: string
  serverName?: string
  serverIcon?: string
  serverDefaultIcon?: string
  serverBgWallImg?: string
  serverOwner?: string
  serverOwnerName?: string
  /** 成员数（chatServerInfo.fansNum） */
  fansNum?: string
  /** 守护数（chatServerInfo.guardNum） */
  guardNum?: string
  guardIcon?: string
  guardName?: string
  /** 当前登录用户对该 server 的关注天数（visitorInfo.visitorFollowDays） */
  visitorFollowDays?: string
  /** 当前登录用户的连续守护天数（visitorInfo.visitorCardMonthDays） */
  visitorCardMonthDays?: string
  channels: PocketServerChannel[]
}

/** 房间服务器图标（server/list 的 serverIcon；Android 左列房间头像即此图） */
export interface PocketRoomServerIcon {
  serverId: string
  avatar: string
}

/** 小房间（暗号频道）的暗号问题（room/info 拦截信封解析结果） */
export interface PocketRoomQuestion {
  questionId: string
  question: string
}

/**
 * 小房间门禁种类：
 * - question = 暗号题（可本地作答）；chicken-leg = 赠送鸡腿；contribution = 贡献 / 守护；
 * - unknown = 认不出来的业务拒绝（可能只是接口抽风，别把房间说死进不去）
 */
export type PocketRoomGateKind = 'question' | 'chicken-leg' | 'contribution' | 'unknown'

/** 小房间门禁（room/info 失败回包的定性结果）；null = 无门禁 */
export interface PocketRoomGate {
  kind: PocketRoomGateKind
  /** 服务端业务码；回包没给时省略 */
  status?: number
  /** 服务端原文（question 类型为空串：它的原文是 JSON 信封，题面由 pocketInspectRoomChannel 返回） */
  message: string
}

/** room/info channelInfo + userChatConfig 的通用频道元数据 */
export interface PocketRoomChannelMeta {
  channelId: string
  channelName?: string
  serverId?: string
  ownerId?: number
  ownerName?: string
  bgImg?: string
  channelPocketType?: number
  pocketAccessMode?: number
  hasMsgBoard: boolean | null
  functionType?: string
  serverType?: number
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
}

/** room/info 统一状态契约（权限 / 门禁 / 暗号题面 / 关闭态单出口） */
export type PocketRoomChannelState
  = | { status: 'ok', meta: PocketRoomChannelMeta, permission: PocketRoomPermission, closed: boolean }
    | { status: 'gated', gate: PocketRoomGate, question: PocketRoomQuestion | null }
    | { status: 'missing', message: string }

/** 暗号提交结果（主进程对端：pocket-auth.checkRoomAnswer） */
export interface PocketRoomAnswerResult {
  ok: boolean
  /** ok 时：只可能是服务端校验通过 */
  via?: 'server'
  /**
   * !ok 时：wrong = 服务端明确判错（含未取到题面），unverified = 校验接口不可达。
   * 校验走 `im/api/v1/team/channel/question/answer/verify`（实测见
   * pocket-auth.checkRoomAnswer）；两种情况渲染层一律视为未通过（不放行），
   * 由 message 说明原因。
   */
  reason?: 'wrong' | 'unverified'
  message?: string
}

/** 单条房间消息（CustomMessageV2）：正文 bodys 多为 JSON 字符串，发送者资料在 extInfo.user */
export interface PocketRoomMessage {
  msgIdServer: string
  msgIdClient: string
  msgType: string
  msgTime: number
  bodys: string
  extInfo: string
}

export interface PocketRoomMessages {
  messages: PocketRoomMessage[]
  /** 更早历史的游标（接口返回；0 = 没有更多） */
  nextTime: number
}

/** 频道最后一条消息（左侧房间列表预览；msgContent 与房间消息 bodys 同构） */
export interface PocketRoomLastMessage {
  channelId: string
  starName: string
  msgContent: string
  msgTime: number
  /** 服务端真实未读数；null = pa 降级回包没给该字段 */
  unreadCount: number | null
}

// ===== 房间消息发送（QChat 圈组长连接） =====

// 对端：main/pocket48/pocket-room-qchat.ts（会话与发送）、nim-qchat.ts（协议解码）。
// 与直播间弹幕（pocketDanmaku*）是两套体系：房间留言走云信圈组，弹幕走云信聊天室。

/** QChat 传输层房间消息（主进程 nim-qchat.ts 解码出的形状；业务归一在渲染层 utils/pocket-room-message.ts） */
export interface PocketRoomQChatMessage {
  serverId: string
  channelId: string
  fromAccount: string
  fromClientType: number
  fromNick: string
  time: number
  /** 0 = 文本，100 = 自定义（回复等，正文在 attachment） */
  type: number
  body: string
  attachment: string
  ext: string
  msgIdClient: string
  msgIdServer: string
}

export type PocketRoomQChatStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

/** 房间 QChat 事件批次（对端：pocket-room-qchat.ts，发给订阅了该账号房间会话的窗口） */
export type PocketRoomBatch
  = | { kind: 'status', status: PocketRoomQChatStatus, message?: string }
    | { kind: 'sync-needed', serverId: string, channelId: string }
    | { kind: 'message', message: PocketRoomQChatMessage }

/** 回复态入参：被回复消息的摘要（msgIdClient 必填，服务端据此关联原消息） */
export interface PocketRoomReplyTarget {
  msgIdClient: string
  senderName: string
  text: string
  giftInfo?: Record<string, unknown>
}

/** 进房连接结果：!ok 时 message 说明原因（未登录 / 凭据失效 / 连接失败） */
export interface PocketRoomQChatEnterResult {
  ok: boolean
  message?: string
}

/**
 * 发送结果：服务端 ACK 的消息 ID 与时刻（time 为协议原值，秒/毫秒未归一），
 * 以及一条**发送回显**（ACK 只回 ID 与时刻，正文与资料由发送入参补全）——
 * 渲染层按 24/11 同一形状归一插入，与推送回显、HTTP 回包按 msgIdClient 三源去重。
 */
export interface PocketRoomSendResult {
  msgIdClient: string
  msgIdServer: string
  time: number
  message: PocketRoomQChatMessage
}

/** 口袋48聊天室原始消息（主进程协议客户端解码出的传输层形状；业务归一在渲染层 utils/pocket-chat-message.ts） */
export interface PocketRawChatMessage {
  uuid: string
  /** 传输层类型：0=文本，其余为自定义消息 */
  type: 'text' | 'custom'
  msgType: number
  /** 附件 / 正文（文本消息即正文） */
  attach: string
  /** 业务扩展 JSON 字符串（messageType / user / giftInfo 等都在里面） */
  custom: string
  /** 正文（文本消息取 attach，自定义消息取扩展文本属性）；缺失与空串语义不同：公告仅在明确空正文时撤销 */
  text?: string
  fromNick: string
  fromAvatar: string
  from: string
  time: number
}

export type PocketDanmakuStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

/** 口袋聊天室事件批次（对端：main/pocket48/pocket-danmaku.ts，仅发给订阅了该聊天室的窗口） */
export interface PocketDanmakuSendResult {
  /** 服务端回执的消息 ID（缺失时用本地生成值） */
  uuid: string
  /** 服务端回执时刻（ms；缺失时用本地时间） */
  time: number
}

export interface PocketDanmakuBatch {
  /** 渲染层传入的聊天室 ID，多会话订阅时据此过滤 */
  chatroomId: string
  kind: 'status' | 'messages'
  status?: PocketDanmakuStatus
  message?: string
  items?: PocketRawChatMessage[]
}

/**
 * 直播弹幕聊天气泡皮肤（主进程解出 Android .9.png 或 iOS 皮肤包后的可渲染形状）。
 * `slice` 为底板图物理像素九宫格切片（Android 取 npTc 拉伸区间、iOS 取中心点切片）；
 * `insets` 为内容文字内边距（CSS px）；textColor/nickColor 覆写文字色。
 */
export interface PocketBubbleSkin {
  /** 气泡底板图 data URL（MIME 按内容嗅探：image/png 或 image/webp） */
  image: string
  /** 图片倍率（Android .9.png 按 xxhdpi=3；iOS 按 @2x=2 / @3x=3 / 缺省=1） */
  scale: number
  /** 正文文字色（原始色值，渲染层 normalizeDanmakuColor 校验） */
  textColor: string
  /** 昵称文字色 */
  nickColor: string
  /** 内容文字内边距（CSS px，top/left/bottom/right） */
  insets: { top: number, left: number, bottom: number, right: number }
  /** 九宫格切片（底板图物理像素，top/right/bottom/left；与内容内边距分离，保证边角图案不被拉伸） */
  slice?: { top: number, right: number, bottom: number, left: number }
  /** 底板图原始像素尺寸（用于九宫格切片安全上限校验，防止切片重叠导致中心区塌陷） */
  imageSize?: { width: number, height: number }
  /** 官方气泡最小尺寸（CSS px；缺省 0） */
  minSize: { width: number, height: number }
  /** 是否为官方默认灰底皮肤（渲染层跳过皮肤并回落本地默认气泡背景与用户名色） */
  isDefault?: boolean
}

/** 房间气泡一侧（左/右）的皮肤资源：底板九宫格、文字色、角标与 GIF 四角 */
export interface PocketRoomBubbleSide {
  /** 底板图 data URL（PNG/WebP/GIF） */
  image: string
  /** 图片倍率（Android 房间资源按 xxhdpi=3） */
  scale: number
  /** 正文文字色 */
  textColor: string
  /** 昵称文字色 */
  nickColor: string
  /** 内容文字内边距（CSS px，top/left/bottom/right） */
  insets: { top: number, left: number, bottom: number, right: number }
  /** 九宫格切片（底板图物理像素） */
  slice?: { top: number, right: number, bottom: number, left: number }
  /** 底板图原始像素尺寸 */
  imageSize?: { width: number, height: number }
  /** 官方气泡最小尺寸（CSS px；缺省 0） */
  minSize: { width: number, height: number }
  /** 角标图片（type 1 右上 / 2 左上 / 3 左下 / 4 右下） */
  corners?: PocketRoomBubbleCorner[]
  /** GIF 气泡四角图片 data URL */
  gifCorners?: { topLeft?: string, topRight?: string, bottomLeft?: string, bottomRight?: string }
  /** GIF 四角边距与可选物理像素尺寸（APK 6 元素数组 [left, top, right, bottom, width, height]，兼容 4 元素） */
  gifMargins?: {
    topLeft?: PocketRoomGifMargin
    topRight?: PocketRoomGifMargin
    bottomLeft?: PocketRoomGifMargin
    bottomRight?: PocketRoomGifMargin
  }
}

export type PocketRoomGifMargin = [number, number, number, number] | [number, number, number, number, number, number]

export interface PocketRoomBubbleCorner {
  type: number
  image: string
  width: number
  height: number
  marginTop: number
  marginBottom: number
  marginStart: number
  marginEnd: number
}

/** 房间 QChat 气泡皮肤（按消息 bubbleId 解析后的左右两侧资源） */
export interface PocketRoomBubbleSkin {
  bubbleId: string
  left?: PocketRoomBubbleSide
  right?: PocketRoomBubbleSide
  /** 官方默认气泡包：渲染层跳过皮肤并回落本地默认气泡 */
  isDefault?: boolean
}

/** 全屏礼物特效请求（PRESENT_FULLSCREEN_TWO → giftpag.pag） */
export interface PocketGiftEffectRequest {
  /** 特效包 zip 完整 URL（渲染层 Tools.sourceUrl 归一后传入；主进程再校验白名单） */
  zipPath: string
  /** 包 MD5（zipMd5；提供则校验，不匹配返回 null） */
  zipMd5?: string
  /** 播放时长秒（playTime，归一 1~30，缺省 5） */
  playTime?: number
  /** 礼物名（仅日志/调试标识） */
  giftName?: string
}

/** 解包后的全屏礼物 PAG 动画（渲染层用 libpag Web SDK 播放） */
export interface PocketGiftEffectAsset {
  /** giftpag.pag 二进制（桥内部用 base64 文本传输，mainAPI 适配层还原为 Uint8Array） */
  pag: Uint8Array
  /** 播放时长秒（已归一 1~30） */
  playTime: number
  /** 礼物名 */
  giftName: string
}

// ===== 房间未读 =====

// 对端：main/pocket48/pocket-unread.ts。检测与未读状态归主进程（唯一真相），
// 渲染层 stores/pocket-unread.ts 只做镜像，变化经 pocketUnreadBatch 全量广播。

/** 单个房间的未读快照（userId 为键；count>0 的房间才会出现） */
export interface PocketUnreadRoomState {
  /** 未读条数（大房间 + 小房间合计；单频道按消息列表一页封顶 → 角标显示 50+） */
  count: number
  /** 大房间频道的未读贡献（频道切换 tab 的点点） */
  bigCount: number
  /** 小房间（暗号频道）的未读贡献（频道切换 tab 的点点） */
  smallCount: number
  /** 最新一条未读消息时刻（ms） */
  latestTime: number
}
/**
 * 单个频道的已读水位（「读到哪一条」）。
 * 渲染层按 msgIdServer 定位分割线，找不到退回 msgTime 比较；不要拿列表里的 id 回写水位。
 */
export interface PocketRoomReadMark {
  msgTime: number
  msgIdServer: string
}
/** 一键已读回执：房间数给提示文案用（角标有封顶，不报条数），频道数供排查 / 测试 */
export interface PocketMarkAllReadResult {
  /** 清掉未读的房间数（同一成员的大 / 小房间合并计一次） */
  rooms: number
  /** 清掉未读的频道数（大 / 小房间各计一次） */
  channels: number
}
/** 成员提醒偏好：大房间房主发言 / 小房间房主发言 / 个人开播 */
export interface PocketRoomAlerts {
  room: boolean
  small?: boolean
  live: boolean
}
/** 设置页提醒管理列表的一行（name 由渲染层用成员名录补齐） */
export interface PocketRoomAlertMember {
  userId: number
  name: string
  smallUnlocked: boolean
}
/** 未读全量快照 */
export interface PocketUnreadBatch {
  rooms: Record<string, PocketUnreadRoomState>
  /** 全部房间未读总数（Dock tab / 任务栏角标用） */
  total: number
  /** 已判定「房间关闭中」的旧留言频道；渲染层据此标记左列并恢复按日期查看 */
  closedChannels: PocketRoomChannel[]
  /**
   * 检测轮最近一次 lastMsgList（各频道最新一条消息，含关闭房间的存档频道）：
   * 房间页左列预览镜像用，替代页面自有的 60s 预览轮询。可选 = 旧快照回落为空。
   */
  previews?: PocketRoomLastMessage[]
  /** 当前口袋身份的成员提醒偏好（userId 为键） */
  alerts?: Record<string, PocketRoomAlerts>
}

// ===== 类型化 IPC 通道映射 =====

interface InvokeSpec<Args extends readonly unknown[], Return> {
  args: Args
  return: Return
}

/**
 * 通用任务通道前缀；具体通道由
 * `${prefix}Start|List|Remove|Started|Progress|End|Error` 组成。
 */
export type TaskChannelPrefix = 'downloadTask' | 'recordTask'

// 类型随契约一起暴露：preload 的事件订阅签名与渲染端 stores/tasks.ts 都要用它
export type { TaskSnapshot }

interface StaticIpcInvokeMap {
  netRequest: InvokeSpec<[options: NetRequestOptions], NetResponse>
  /**
   * 白名单内的图片转成 data URL。生日贺卡的分享图要把远程头像画进 canvas，
   * 直接画跨域 <img> 会污染画布导致 toDataURL 抛错，故由主进程取二进制再回传；
   * 与 netRequest 共用出口闸门，重定向每一跳都重新过白名单
   * （对端：main/ipc/register-system-ipc.ts）。
   */
  imageDataUrl: InvokeSpec<[url: string], string>
  /** B 站图片转 data URL：主进程带站点 Referer 请求，避开 CDN 对 localhost/tauri 来源的 403（B 站官方/CDN 域，http/https 不限） */
  bilibiliImageDataUrl: InvokeSpec<[url: string], string>
  /** 网络诊断：对核心服务域名逐一发轻量 GET，返回状态码/耗时/失败原因（对端：main/net/net-diagnose.ts） */
  netDiagnose: InvokeSpec<[], NetDiagnoseItem[]>
  saveMemberData: InvokeSpec<[content: Partial<MemberDataContent>], { ok: true }>
  getAllMembers: InvokeSpec<[], AllMembersPayload>
  hasMembers: InvokeSpec<[], boolean>
  getMemberInfo: InvokeSpec<[userId: number], MemberInfo | undefined>
  getMemberTree: InvokeSpec<[], MemberTreeGroupPayload[]>
  getMemberFlags: InvokeSpec<[kind: MemberFlagKind], MemberFlag[]>
  setMemberFlags: InvokeSpec<[kind: MemberFlagKind, ids: Array<number | string>], void>
  addMemberFlag: InvokeSpec<[kind: MemberFlagKind, userId: number], void>
  /** 批量幂等合并（口袋关注同步）：整批一次读改写 */
  addMemberFlags: InvokeSpec<[kind: MemberFlagKind, userIds: number[]], void>
  removeMemberFlag: InvokeSpec<[kind: MemberFlagKind, userId: number], void>
  getConfig: InvokeSpec<[key: ConfigKey], string>
  setConfig: InvokeSpec<[key: ConfigKey, value: string], void>
  openPath: InvokeSpec<[filePath: string], void>
  /** 打开网页分享：h5.48.cn 走带 dsbridge 注入的应用内分享窗（带当前账号 token），其他外链交系统浏览器 */
  openShareWeb: InvokeSpec<[url: string], void>
  selectDirectory: InvokeSpec<[], string | null>
  pathJoin: InvokeSpec<[...paths: string[]], string>
  /** PNG data URL 写入系统剪贴板（对端：main/ipc/register-system-ipc.ts） */
  copyImageToClipboard: InvokeSpec<[dataUrl: string], void>
  /** 打开无父窗口的保存对话框写入 PNG，返回保存路径；用户取消返回 null（模态对话框会让 frameless 窗白屏） */
  saveImageFile: InvokeSpec<[dataUrl: string, suggestedName: string], string | null>
  /** 打开一次目录选择器，随后把相册图片逐张写入所选目录（对端：main/pocket48/room-album-download.ts） */
  roomAlbumDownload: InvokeSpec<[sources: RoomAlbumDownloadSource[], filterSmall: boolean], RoomAlbumDownloadResult>
  createLiveStream: InvokeSpec<[rtmpUrl: string, liveId: string], LiveStreamSession>
  /** B 站直播间会话：主进程解析 playurl 并返回本地 HTTP-FLV 地址；forceRefresh 跳过成功缓存，qn 指定画质 */
  createBilibiliLiveStream: InvokeSpec<[roomId: number, liveId: string, forceRefresh?: boolean, qn?: number], { ok: true, session: LiveStreamSession } | { ok: false, error: BilibiliLiveErrorInfo }>
  openBilibiliCookieLogin: InvokeSpec<[], BilibiliCookieStatus | null>
  validateBilibiliCookie: InvokeSpec<[], BilibiliCookieValidation>
  stopLiveStream: InvokeSpec<[liveId: string], void>
  getBilibiliCookieStatus: InvokeSpec<[], BilibiliCookieStatus>
  saveBilibiliCookie: InvokeSpec<[cookie: string], BilibiliCookieStatus>
  clearBilibiliCookie: InvokeSpec<[], BilibiliCookieStatus>
  /** 返回 false 表示握手失败（房间号取不到 / WBI 被拒 / 网络异常），渲染层据此提示一次 */
  danmakuStart: InvokeSpec<[roomId: number], boolean>
  danmakuStop: InvokeSpec<[roomId: number], void>
  openFloatWindow: InvokeSpec<[kind: FloatPlayerKind, payload: FloatPlayerPayload], FloatWindowOpenResult>
  floatPlayerGetPayload: InvokeSpec<[kind: FloatPlayerKind, liveId: string], FloatPlayerPayload | null>
  floatWindowFitAspect: InvokeSpec<[aspect: number], void>
  floatWindowSetPlaying: InvokeSpec<[playing: boolean], void>
  /** 本窗置顶策略（图钉初值）；窗口记录不存在时返回 null */
  floatWindowGetTopmost: InvokeSpec<[], FloatTopmost | null>
  /** 图钉切换：只改本窗、不落盘（对端：main/ipc/register-float-window-ipc.ts） */
  floatWindowSetTopmost: InvokeSpec<[topmost: FloatTopmost], void>
  /** 写全局置顶偏好并作用到所有已开窗（设置页用） */
  floatWindowSetTopmostPreference: InvokeSpec<[topmost: FloatTopmost], void>
  notifyLiveUnavailable: InvokeSpec<[liveId: string], void>
  windowMinimize: InvokeSpec<[], void>
  windowToggleMaximize: InvokeSpec<[], void>
  windowClose: InvokeSpec<[], void>
  windowIsMaximized: InvokeSpec<[], boolean>
  /** 窗口全屏（非 HTML5 元素全屏，避开 WKWebView 的原生退出提示）；返回切换后的状态 */
  windowToggleFullscreen: InvokeSpec<[], boolean>
  windowIsFullscreen: InvokeSpec<[], boolean>
  /** 设置原生窗口标题（程序坞右键 / 调度中心显示的名字），与 document.title 是两回事 */
  windowSetTitle: InvokeSpec<[title: string], void>
  preventSleep: InvokeSpec<[], number>
  allowSleep: InvokeSpec<[id: number], void>
  /** 当前应用版本号（如 "0.1.9"），设置页展示用 */
  getAppVersion: InvokeSpec<[], string>
  /** 远程配置快照：入口 / tab 级紧急开关（对端：Rust remote_config.rs） */
  getRemoteConfig: InvokeSpec<[], RemoteConfigSnapshot>
  /** 仅开发模式：把当前口袋48账号 Token 复制到剪贴板（生产构建不注册该通道） */
  devCopyPocketToken: InvokeSpec<[], { ok: boolean, reason?: string }>
  /** 仅开发模式：列出当前在册口袋聊天室会话（跨窗口，由 Rust 会话表维护） */
  devListPocketChatrooms: InvokeSpec<[], Array<{ chatroomId: string, liveId: string, status: PocketDanmakuStatus, subscribers: number }>>
  /** 仅开发模式：向指定（或首个在册）聊天室注入伪造原始报文，经 pocketDanmakuBatch 下发到订阅窗口 */
  devInjectPocketRaw: InvokeSpec<[raw: Record<string, unknown>, chatroomId?: string], { ok: boolean, message: string, chatroomId?: string }>
  /** 仅开发模式：读取聊天室 13/7 原始报文抓包的开关与落盘路径 */
  devGetPocketDanmakuCapture: InvokeSpec<[], { enabled: boolean, file: string }>
  /** 仅开发模式：切换聊天室 13/7 原始报文抓包（写入系统临时目录的 desktop48-pocket-raw.ndjson） */
  devSetPocketDanmakuCapture: InvokeSpec<[enabled: boolean], { enabled: boolean, file: string }>
  /** 仅开发模式：绕过小房间门禁直读 QChat 24/16 历史消息 */
  devPocketRoomQChatHistory: InvokeSpec<[query: { serverId: string, channelId: string, beginTime?: number, endTime?: number, excludeMsgId?: string, limit?: number, reverse?: boolean }], { messages: PocketRoomQChatMessage[], hasMore: boolean, nextTime: number }>
  // 自动更新（updaterGetState / updaterCheck / updaterDownload / updaterInstall）已整块移除：
  // 设置页只保留一个跳 GitHub Releases 的静态入口，跳转走通用的 openExternal 通道。

  // ===== 口袋48账号 =====
  // 对端：main/ipc/register-pocket-ipc.ts；登录与凭证存储在 main/pocket48/pocket-auth.ts
  /** 发送登录验证码；命中反爬问答题时返回 needCaptcha=true 与题目选项 */
  pocketSendSms: InvokeSpec<[mobile: string, area?: string, answer?: string, clientProfile?: PocketClientProfileId], PocketSmsResult>
  /** 验证码登录；clientProfile 为本轮选定的身份档位，随凭证保存；失败以 reject 报错 */
  pocketLoginByCode: InvokeSpec<[mobile: string, code: string, area?: string, clientProfile?: PocketClientProfileId], PocketAuthState>
  /** 密码登录（仅大陆 11 位手机号）：主进程按官方 AES 加密后提交；失败以 reject 报错 */
  pocketLoginByPassword: InvokeSpec<[mobile: string, password: string], PocketAuthState>
  /** 丝瓜账号登录：打开官方 OAuth 窗口拿 code，再换口袋 token；用户关闭窗口会 reject */
  pocketLoginBySigua: InvokeSpec<[], PocketAuthState>
  /** 粘贴 token 登录：主进程校验有效后落盘；无效以 reject 报错 */
  pocketLoginByToken: InvokeSpec<[token: string, mobile?: string, clientProfile?: PocketClientProfileId], PocketAuthState>
  /** 当前登录态（读本地凭证，不做网络校验） */
  pocketGetAuthState: InvokeSpec<[], PocketAuthState>
  /** 列出本地已保存的口袋48账号（用于多账号切换） */
  pocketListAccounts: InvokeSpec<[], PocketAccountEntry[]>
  /** 切换到指定已保存账号；失效账号 reject */
  pocketSwitchAccount: InvokeSpec<[accountId: string], PocketAuthState>
  pocketSwitchToGuest: InvokeSpec<[], PocketAuthState>
  /** 移除指定已保存账号；移除当前账号等同退出登录 */
  pocketRemoveAccount: InvokeSpec<[accountId: string], PocketAuthState>
  /** 退出登录：只移除当前激活账号，其它已保存账号保留 */
  pocketLogout: InvokeSpec<[], void>
  /** 已绑定的大号 / 小号列表（读 user/info/reload 的 bigSmallInfo）；未登录 reject */
  pocketGetLinkedAccounts: InvokeSpec<[], PocketAccountList>
  /**
   * 切换大号 / 小号：服务端换发 token 并落盘；成功后广播 `pocketAuthChanged`，
   * 房间缓存 / QChat / 弹幕 / 未读一并按新账号复位。切换中重复调用 reject「正在切换账号」。
   */
  pocketSwitchLinkedAccount: InvokeSpec<[userId: string], PocketAuthState>

  // ===== 直播 / 房间送礼（共用账号级待核对锁与钱包） =====
  /** 直播礼物目录：只返回展示数据，crm / sendToRoomId 等路由留在 Rust */
  pocketGetLiveGifts: InvokeSpec<[liveId: string], LiveGiftCatalog>
  /** 钱包余额（鸡腿）：查询失败返回 undefined（不拖垮目录与背包礼物） */
  pocketGetLiveGiftBalance: InvokeSpec<[account: string], number | undefined>
  /** 直播礼物可选数量档位（含自定义开关） */
  pocketGetLiveGiftQuantities: InvokeSpec<[giftId: string], LiveGiftQuantities>
  /** 直播送礼：严格校验余额 / 数量 / 实名并核验回执；结果不明时落盘待核对锁 */
  pocketSendLiveGift: InvokeSpec<[order: LiveGiftOrder], LiveGiftResult>
  /** 房间礼物目录：收礼人固定为房主，路由不下发渲染层 */
  pocketGetRoomGifts: InvokeSpec<[channelId: string], RoomGiftCatalog>
  /** 房间礼物可选数量档位（固定档位 + 自定义，上限 100） */
  pocketGetRoomGiftQuantities: InvokeSpec<[giftId: string], RoomGiftQuantities>
  /** 房间送礼：发送前复查 room/info 权限、房主、实名、库存与余额 */
  pocketSendRoomGift: InvokeSpec<[order: RoomGiftOrder], RoomGiftResult>
  /** 检查是否需要弹出理性消费提醒；null = 可直接赠送 */
  pocketCheckGiftConsumeReminder: InvokeSpec<[account: string], string | null>
  /** 记录「今日不再提醒」（按账号 + 本地自然日） */
  pocketRememberGiftConsumeReminder: InvokeSpec<[account: string], void>
  /** 读取当前账号待核对的送礼记录；null = 无 */
  pocketGetLiveGiftReview: InvokeSpec<[account: string], GiftPendingReview | null>
  /** 用户核对后显式解除当前账号的待确认锁定 */
  pocketClearLiveGiftReview: InvokeSpec<[account: string, reviewId: string], void>

  // ===== 私信（消息盒） =====
  /** 会话列表首屏 / 下一页；lastTime 省略 = 第一页 */
  pocketGetConversations: InvokeSpec<[lastTime?: number], PocketMessagePage<PocketConversation>>
  /** 单会话历史（倒序下发，渲染层自己倒过来）；lastTime 省略 = 最新一页 */
  pocketGetConversationMessages: InvokeSpec<[targetUserId: string, lastTime?: number], PocketMessagePage<PocketDirectMessage>>

  // ===== 翻牌（提问） =====
  /** 该成员的翻牌价格表；成员不支持翻牌时返回空数组 */
  pocketGetFanpaiCosts: InvokeSpec<[memberId: string], PocketFanpaiCost[]>
  /** 提交翻牌提问；校验顺序与文案对齐 Android（内容 / 字数 / 价格 / 余额 / 实名 / 防重） */
  pocketSubmitFanpaiQuestion: InvokeSpec<[input: PocketFanpaiQuestion], PocketFanpaiResult>
  /** 当前账号能否发言 / 能否翻牌；fresh=true 跳过 30s 缓存 */
  pocketGetSpeakPermission: InvokeSpec<[fresh?: boolean, fanpai?: boolean], PocketSpeakPermission>
  /** 取直播的聊天室 id 与公告（需登录，无 token 的详情接口拿不到）；未登录返回 null，过期 reject */
  pocketGetLiveRoom: InvokeSpec<[liveId: string], { chatroomId: string, announcement?: string } | null>
  /**
   * 拉直播结束复盘（live/result，需登录）：总观看 / 本场时长 / 礼物流水 / 榜单前三，
   * 原样回传上游 content（字段是字符串数字，宽松解析归渲染层 live-result.ts）；
   * 未登录 / 接口失败 reject，调用方降级简版结束卡
   */
  pocketGetLiveResult: InvokeSpec<[liveId: string], Record<string, unknown>>
  /** 验证登录有效性：真实请求 token 校验与 IM 凭据两个需登录接口 */
  pocketVerifyLogin: InvokeSpec<[], PocketVerifyResult>
  /** 每日签到；重复签到 / 网络异常等失败以 reject 报错 */
  pocketCheckIn: InvokeSpec<[], PocketCheckInResult>
  /** 拉取账号关注成员 ID 列表（只给 ID，详情由本地成员树解析）；未登录空数组，过期 reject */
  pocketGetFollowedIds: InvokeSpec<[account: string], number[]>
  /** 关注成员（桌面端 toggle 双写）；失败 reject，调用方静默降级 */
  pocketFollowMember: InvokeSpec<[userId: number, account: string], void>
  /** 取消关注成员（桌面端 toggle 双写）；失败 reject，调用方静默降级 */
  pocketUnfollowMember: InvokeSpec<[userId: number, account: string], void>
  /** 解析成员的房间频道（口袋 App「房间」留言流用，非直播间弹幕）；未登录返回空频道，过期 reject */
  pocketGetRoomChannel: InvokeSpec<[userId: number], PocketRoomChannel>
  /**
   * 批量解析成员房间频道（房间页首灌）：命中主进程持久化缓存直接回，缺失才打 server/jump。
   * 全部待解析成员失败才 reject；token 失效原样 reject。不做取关清理。
   */
  pocketGetRoomChannels: InvokeSpec<[userIds: number[]], Array<{ userId: number, channel: PocketRoomChannel }>>
  /** 房间频道状态统一查询（room/info：权限 / 门禁 / 暗号题面 / 关闭态）；force=true 绕过 5s 短缓存 */
  pocketInspectRoomChannel: InvokeSpec<[channelId: string, force?: boolean], PocketRoomChannelState>
  /** 拉取房间频道消息（msgTime 倒序最新在前；nextTime 为更早历史游标，轮询传 0 拉最新） */
  pocketGetRoomMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number, scope?: 'member' | 'all'], PocketRoomMessages>
  /** 拉取房间精华消息（房主/管理员置顶的那批；与消息范围无关，nextTime 0 = 没有更多） */
  pocketGetRoomEssenceMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number], PocketRoomMessages>
  /** 批量拉取各 server 频道的最后一条消息（左侧列表预览） */
  pocketGetRoomLastMessages: InvokeSpec<[serverIds: string[]], PocketRoomLastMessage[]>
  /** 拉取 team server 资料与频道列表（房间页 tab 图标 + 右侧频道资料卡）；force=true 跳过缓存 */
  pocketGetServerDetail: InvokeSpec<[serverId: string, force?: boolean], PocketServerDetail>
  /** 拉取房间左列头像（team/server/list 的 serverIcon，按传入 serverId 过滤）；未登录返回空数组 */
  pocketGetRoomServerIcons: InvokeSpec<[serverIds: string[]], PocketRoomServerIcon[]>
  /** 起口袋聊天室弹幕会话并登记订阅；false = 未登录/凭据失效/参数无效 */
  pocketDanmakuStart: InvokeSpec<[chatroomId: string, liveId: string], boolean>
  /** 在已建立的聊天室会话上发弹幕；会话不在册会报错 */
  pocketDanmakuSend: InvokeSpec<[chatroomId: string, liveId: string, text: string], PocketDanmakuSendResult>
  /** 退订聊天室弹幕；最后一个订阅者离开时主进程断开连接 */
  pocketDanmakuStop: InvokeSpec<[chatroomId: string], void>
  pocketBubbleSkin: InvokeSpec<[url: string], PocketBubbleSkin | null>
  /**
   * 房间 QChat 气泡皮肤（按消息 ext.bubbleId 解析）：主进程同步气泡 DB 资源表，下载并解包
   * qchatAndroidUrl，返回左右两侧九宫格/文字色；空 ID、'0' 或坏包返回 null，渲染层回落默认气泡。
   */
  pocketRoomBubbleSkin: InvokeSpec<[bubbleId: string], PocketRoomBubbleSkin | null>
  /**
   * 全屏礼物特效（giftInfo.zipPath）：主进程下载 zip、按 zipMd5 校验、解出 giftpag.pag（base64 回传）并按 URL 缓存；
   * 坏包/校验失败/不支持包型返回 null，下载失败 reject（渲染层静默跳过该特效）。
   */
  pocketGiftEffect: InvokeSpec<[request: PocketGiftEffectRequest], PocketGiftEffectAsset | null>
  /**
   * 进场特效（liveIntoPromptIosUrl）：主进程下载 zip、解出 giftpag.pag（base64 回传）并独立缓存（与皮肤/全屏礼物分表）；
   * 不支持包型/坏包返回 null，下载失败 reject（渲染层回落着色横幅）。
   */
  pocketEntryEffect: InvokeSpec<[url: string], Uint8Array | null>
  /** 房间未读全量快照（启动时回取一次；后续变化走 pocketUnreadBatch 事件） */
  pocketUnreadState: InvokeSpec<[], PocketUnreadBatch>
  /** 设置成员提醒（大 / 小房间 / 个人开播）；三项全关删除条目 */
  pocketSetRoomAlerts: InvokeSpec<[account: string, userId: number, alerts: PocketRoomAlerts], void>
  /** 开发期发送一条测试系统通知，用于验证系统通知权限与点击跳转 */
  pocketSendTestRoomAlert: InvokeSpec<[userId: number, kind?: 'room' | 'small', name?: string], void>
  /** 当前账号已开启任一提醒的成员（只读本地名单，不访问成员房间） */
  pocketRoomAlertMembers: InvokeSpec<[], PocketRoomAlertMember[]>
  /** 当前页面正在观看的房间；推送先暂存，贴底确认后清零，2 秒未确认落入未读 */
  pocketSetRoomViewing: InvokeSpec<[userId: number | null, target?: 'room' | 'small'], void>
  /** 作废失效的小房间归属（房主更新后旧频道被删）；下一轮检测重新枚举该 server */
  pocketInvalidateSmallChannel: InvokeSpec<[userId: number], void>
  /** 重新发现小房间（枚举 server 频道列表）；force 绕过发现间隔，用于旧频道刚失效 */
  pocketRefreshSmallChannel: InvokeSpec<[userId: number, force?: boolean], PocketRoomChannel | null>
  /**
   * 提交小房间暗号：走服务端校验端点，success 才算通过（via=server）；
   * 接口不可达时 reason=unverified。
   */
  pocketCheckRoomAnswer: InvokeSpec<[channelId: string, questionId: string, answer: string], PocketRoomAnswerResult>
  /**
   * 标记房间已读：返回**清零前**的已读水位（分割线锚点；频道未解析或未锚定时为 null），
   * 随后清零目标频道并广播，另一路未读保留，水位推到当下。
   * 不要在调用方拆成「先取水位、再清零」两次调用
   */
  pocketMarkRead: InvokeSpec<[userId: number, target?: 'room' | 'small'], PocketRoomReadMark | null>
  /** 一键已读：把所有有未读的频道（含大 / 小房间）一次清零、广播，并把水位推到当下；不返回分割线锚点 */
  pocketMarkAllRead: InvokeSpec<[], PocketMarkAllReadResult>
  /**
   * 进入房间频道的 QChat 连接（订阅实时消息）。渲染层进房时调用，离房走 Leave；
   * 同一账号多频道复用一条连接，最后一个订阅者离开即断开。
   * forceReconnect=true 时先销毁该账号旧会话再重建（用于连接卡死/半开时恢复）。
   * preferVisitor=true 时优先访客订阅（25/9），用于本地关注 / 临时房间（服务端非好友）。
   */
  /** readOnly=true 只收连接状态、不接收实时消息并禁止写操作（dev 只读历史预览） */
  pocketRoomQChatEnter: InvokeSpec<[serverId: string, channelId: string, forceReconnect?: boolean, preferVisitor?: boolean, readOnly?: boolean], PocketRoomQChatEnterResult>
  /** 离开房间频道：退订并（无剩余订阅时）断开连接 */
  pocketRoomQChatLeave: InvokeSpec<[serverId: string, channelId: string], void>
  /**
   * 在房间频道发言（QChat 24/10）。reply 非空时为回复某条消息（custom 类型）；
   * 服务端 ACK 带回 msgIdServer 与时刻。未连接 / 冷却中 / 目标频道未订阅均 reject。
   */
  pocketSendRoomMessage: InvokeSpec<[serverId: string, channelId: string, text: string, reply?: PocketRoomReplyTarget], PocketRoomSendResult>
  /** 删除自己发的房间消息（HTTP im/api/v1/team/msg/delete；服务端按 accId 校验） */
  pocketDeleteRoomMessage: InvokeSpec<[channelId: string, msgIdClient: string, msgTime: number], void>

  // ===== B 站直播间信息 =====
  // 对端：main/bilibili/room-info.ts
  /**
   * 五个团体官方直播间的实时标题与开播状态（主进程缓存：成功 5 分钟、失败 30 秒；
   * force=true 绕过缓存，供「开播瞬间标题未改」的退避重试）；失败的房间以空标题占位
   */
  bilibiliRoomInfos: InvokeSpec<[force?: boolean], import('../common/bilibili-rooms').BilibiliRoomInfo[]>
  /** 当前正在开播的 B 站关注直播间（主进程带 Cookie 请求并缓存 60 秒；force 强制刷新） */
  getBilibiliFollowedLiveRooms: InvokeSpec<[force?: boolean], import('../common/bilibili-rooms').BilibiliFollowedRoom[]>
}

type TaskInvokeMap = {
  [K in TaskChannelPrefix as `${K}Start`]: InvokeSpec<[url: string, filename: string, liveId: string], string>
} & {
  [K in TaskChannelPrefix as `${K}List`]: InvokeSpec<[], TaskSnapshot[]>
} & {
  [K in TaskChannelPrefix as `${K}Remove`]: InvokeSpec<[liveId: string], void>
}

export type IpcInvokeMap = StaticIpcInvokeMap & TaskInvokeMap
export type IpcInvokeChannel = keyof IpcInvokeMap
export type IpcInvokeArgs<Channel extends IpcInvokeChannel> = IpcInvokeMap[Channel]['args']
export type IpcInvokeReturn<Channel extends IpcInvokeChannel> = IpcInvokeMap[Channel]['return']

/** 渲染层 invoke API：由通道映射派生，避免在 mainAPI 中重复声明参数与返回值。 */
export type IpcInvokeApi = {
  [Channel in IpcInvokeChannel]: (...args: IpcInvokeArgs<Channel>) => Promise<IpcInvokeReturn<Channel>>
}

type TaskEventMap = {
  [K in TaskChannelPrefix as `${K}Progress`]: [liveId: string, time: string]
} & {
  [K in TaskChannelPrefix as `${K}End`]: [liveId: string, filePath: string]
} & {
  /**
   * 任务失败 / 被取消。`cancelled` 为 true 表示用户在界面上点了「结束」：
   * 渲染层据此显示灰色「已取消」而不是红色「失败」，两者都终止任务但语义不同。
   *
   * `filePath` 是取消后仍然有效的产物（下载中途停止会把已下部分收尾成可播放的 MP4，
   * 录制停止也会保留已录到的部分）；没有可用文件时为空串。
   */
  [K in TaskChannelPrefix as `${K}Error`]: [liveId: string, error: string, cancelled: boolean, filePath: string]
} & {
  /**
   * 任务已在主进程登记。任务状态由主进程注册表统一持有、每个窗口各存一份镜像，
   * 因此这类事件广播给全部窗口（见 main/ipc/send.ts 的 broadcastIpc）：
   * 在独立播放窗发起的录制 / 下载，主窗口据此把它补进下载页列表。
   *
   * ⚠️ 唯一的例外是**删除类操作没有对应事件、也不广播**
   * （`${prefix}Remove` 是 invoke 通道）。跨窗一致性的前提是「只有一个窗口能发起删除」——
   * 下载页只在主窗口挂载。若将来播放窗也加删除入口，必须先补一个 Removed 广播事件，
   * 否则各窗口的镜像列表会分叉。
   */
  [K in TaskChannelPrefix as `${K}Started`]: [snapshot: TaskSnapshot]
}

export type IpcEventMap = {
  /** 相册批量下载逐张进度，仅回推发起窗口 */
  roomAlbumDownloadProgress: [progress: RoomAlbumDownloadProgress]
  windowOnMaximizeChange: [isMaximized: boolean]
  /** 本窗置顶策略变化（对端：main/window/float-window.ts）：图钉切换或全局偏好波及本窗时推送 */
  windowOnTopmostChange: [preference: FloatTopmost]
  /** 主进程转发：独立播放窗报告某直播已下架，主窗口据此刷新列表（对端：main/window/float-window.ts） */
  liveUnavailable: [liveId: string]
  /** B 站弹幕攒批下发（对端：main/bilibili/danmaku-session.ts，仅发给订阅了该房间的窗口） */
  danmakuBatch: [batch: DanmakuBatch]
  /** 口袋聊天室事件（对端：main/pocket48/pocket-danmaku.ts，仅发给订阅了该聊天室的窗口） */
  pocketDanmakuBatch: [batch: PocketDanmakuBatch]
  /** 房间 QChat 事件（对端：main/pocket48/pocket-room-qchat.ts：连接状态 + 实时消息，发给订阅了房间会话的窗口） */
  pocketRoomBatch: [batch: PocketRoomBatch]
  /**
   * 房间未读状态变化（对端：main/pocket48/pocket-unread.ts，全量快照）。
   * 未读状态由主进程统一持有、每个窗口各存镜像，因此广播给全部窗口（见 main/ipc/send.ts）。
   */
  pocketUnreadBatch: [state: PocketUnreadBatch]
  /** 点击房间消息系统通知：主窗口据此打开对应成员的大/小房间 */
  roomAlertOpen: [target: { userId: number, kind: 'room' | 'small' }]
  /** 点击个人开播系统通知：主窗口据此打开/聚焦独立播放窗 */
  liveAlertOpen: [target: {
    userId: number
    liveId: string
    nickname?: string
    title?: string
    startTime: number
    liveType: number
  }]
  /** 登录凭证已因 token 失效被清除（对端：pocket-auth.ts），各窗镜像据此复位 */
  pocketAuthExpired: []
  /** 换号成功（大号 ⇄ 小号 / 多账号切换）：新登录态广播全窗，渲染层据 savedAt 变更加载各账号维度数据 */
  pocketAuthChanged: [state: PocketAuthState]
  /** 已保存账号列表变化（登录 / 切换 / 游客 / 移除 / 失效） */
  pocketAccountsChanged: [accounts: PocketAccountEntry[]]
  /** 弹幕显示偏好变化（主进程写盘后广播给全部已打开窗口） */
  danmakuDisplayChanged: [payload: { key: DanmakuDisplayKey, value: DanmakuDisplayToggle }]
  /** 房间消息显示开关变化（主进程写盘后广播到各窗口实时生效） */
  roomMessageDisplayChanged: [payload: { key: RoomMessageDisplayKey, value: RoomMessageDisplayToggle }]
  /** 远程配置变化（刷新成功或缓存过期回退时广播到全部窗口） */
  remoteConfigChanged: [snapshot: RemoteConfigSnapshot]
} & TaskEventMap

export type IpcEventChannel = keyof IpcEventMap
export type IpcEventArgs<Channel extends IpcEventChannel> = IpcEventMap[Channel]

// ===== 主进程 API 契约 =====

/** 事件通道与渲染层订阅 API 同源推导。 */
type IpcEventSubscriptionApi = {
  [Channel in IpcEventChannel]: (
    callback: (...args: IpcEventArgs<Channel>) => void,
  ) => () => void
}

export type mainAPI = Omit<IpcInvokeApi, 'getConfig' | 'setConfig'> & IpcEventSubscriptionApi & {
  // ===== 需要保留键关联类型的配置 API =====
  getConfig: <K extends ConfigKey>(key: K) => Promise<AppConfig[K]>
  setConfig: <K extends ConfigKey>(key: K, value: AppConfig[K]) => Promise<void>

  // ===== 非 invoke / 非标准命名的渲染层 API =====
  downloadTaskStop: (liveId: string) => void
  recordTaskStop: (liveId: string) => void
}

// 渲染进程全局 Window 声明：类型契约仍以本文件为唯一来源，
// 避免 index.ts（含 Electron 实现细节）进入渲染层类型程序。
declare global {
  interface Window {
    mainAPI: mainAPI
  }
}
