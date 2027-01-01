//! 房间未读检测（对照 Electron `pocket-unread.ts`）。状态归 Rust，渲染层只做镜像。
//!
//! 每 60s 一轮：先批量预览各频道最新一条（`msgKey` 变化即触发），再对触发的频道拉一页消息
//! 数出「比已读水位更新」的条数。水位只在首见锚定与 `markRead` 时推进，检测轮绝不推进。
//!
//! 持久化 `pocket48-unread/<accountId>.json`（原子写 + 坏档回退）：频道解析结果与水位一并落盘；
//! 旧版单文件 `pocket48-unread.json` 在首个激活账号挂载时迁移。

mod alert_prefs;
mod marks;
mod registry;
mod store;
#[cfg(test)]
mod tests;

pub use store::UnreadStore;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app_log::log_line;
use crate::room::{PocketServerChannel, loose_text};
use marks::{aggregate, clear_channel_runtime, closed_channel_list};

/// 轮询间隔：低频检测（每轮一次批量预览），又不至于让角标迟滞超过一分钟。
pub const POLL_INTERVAL: Duration = Duration::from_secs(60);
/// 常态轮最多拉取的房间消息列表数：一页几十 KB，关注多时按 lastProbeAt 轮转摊平。
const MAX_MESSAGE_PROBES: usize = 12;
/// 首轮名额：探测时刻只在本进程内，重启后全空，按常态名额排队会让排在后面的房间等上几分钟。
const BOOT_MAX_MESSAGE_PROBES: usize = 60;
/// 消息列表并发上限：常态轮 12 个房间分 3 路拉完。
const PROBE_CONCURRENCY: usize = 3;
/// 首轮并发：名额放宽后仍要限速，避免开屏瞬间打出几十个列表请求。
const BOOT_PROBE_CONCURRENCY: usize = 6;
/// 首轮频道解析并发：与 `room::room_channels_batch` / `net.rs` 单域名在途上限一致，再高只会排队。
const CHANNEL_RESOLVE_CONCURRENCY: usize = 5;
/// 有未读却超过这么久没探测过的频道强制补探一次（频道停更后触发锚会冻住）。
const STALE_UNREAD_PROBE_MS: i64 = 30 * 60 * 1000;
/// 有效频道的归属复核间隔：换房后零未读的成员只能靠它自愈
const CHANNEL_RECHECK_TTL_MS: i64 = 60 * 60 * 1000;
/// 每轮最多复核的频道数（单轮接口预算有界）
const CHANNEL_RECHECK_PER_TICK: usize = 2;
/// 频道连续探测失败达这个次数即作废重解析（成员换房 / 关房后旧频道会一直失败）
const CHANNEL_FAIL_LIMIT: u32 = 3;
/// 「暂无权限」/ 门禁拒绝的频道：冷却期内跳过探测（频道活着但当前账号进不去）
const ACCESS_DENIED_COOLDOWN: Duration = Duration::from_secs(30 * 60);
/// 小房间探测的轮次间隔：每 N 轮（≈5 分钟）才探一次，大房间每轮照常；跳过的不推进触发锚，下轮补上。
/// 小房间（暗号 / 赠送门槛）大多是死频道，每轮参与名额竞争会白花一半接口预算。
const SMALL_PROBE_EVERY_ROUNDS: usize = 5;
/// 无房间占位 / 归属反查失败的默认重试间隔
const EMPTY_CHANNEL_TTL_MS: i64 = 30 * 60 * 1000;
/// 明确的负缓存 TTL（频道不存在 / 元数据已判定非聊天频道）：6 小时内不再重查
const NEGATIVE_CHANNEL_TTL_MS: i64 = 6 * 60 * 60 * 1000;
/// 小房间主动发现的间隔：同一成员 server 两次「拉频道列表 + 试暗号」之间的最小间隔
const SMALL_DISCOVER_TTL_MS: i64 = 30 * 60 * 1000;
/// 小房间候选探测遇到瞬态错误（500 / 网络）时的缩短重试间隔，不占用整轮 30 分钟间隔
const SMALL_DISCOVER_RETRY_MS: i64 = 5 * 60 * 1000;
/// 各 server 发现时间戳错开窗口：避免 30 分钟到期后所有 server 在同一轮集中重新枚举
const SMALL_DISCOVER_JITTER_MS: i64 = 10 * 60 * 1000;
/// 每轮主动发现最多枚举的 server 数：启动/到期集中时平滑到后续轮次，避免单轮 30+ 请求
const MAX_DISCOVER_SERVERS_PER_ROUND: usize = 8;
/// 小房间消息探测遇到瞬态错误时的短冷却，避免每轮重打并刷失败堆栈
const SMALL_CHANNEL_ERROR_COOLDOWN: Duration = Duration::from_secs(2 * 60);
/// 关注成员映射里没有该成员时写的空占位只按短 TTL 重试（映射本身缓存 5 分钟）
const STAR_MAP_MISS_TTL_MS: i64 = 5 * 60 * 1000;
/// 官方系统账号：不计入未读（与 Electron `OFFICIAL_POCKET_USER_ID` 同值）。
const OFFICIAL_POCKET_USER_ID: &str = "121569667";
const UNREAD_FILE: &str = "pocket48-unread.json";
/// 实时推送进入未读后，HTTP 消息页短暂落后时的水位保护宽限。
const PUSH_HTTP_GRACE_MS: i64 = 60_000;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// 统一秒/毫秒时间戳并过滤超过 120 秒陈旧或超前 10 秒以上的消息。
/// 缺失时间戳（<= 0）按当前时间处理，避免实时推送因缺字段被丢弃。
pub(crate) fn normalize_fresh_timestamp(raw_time: i64, now: i64) -> Option<i64> {
    if raw_time <= 0 {
        return Some(now);
    }
    let msg_time = if raw_time < 1_000_000_000_000 {
        raw_time.saturating_mul(1000)
    } else {
        raw_time
    };
    if msg_time > now + 10_000 || now.saturating_sub(msg_time) > 120_000 {
        None
    } else {
        Some(msg_time)
    }
}

/// 有界 FIFO 去重集：容量满时按最早插入顺序逐条淘汰，保留最近记录。
pub(crate) struct BoundedIdSet {
    max_len: usize,
    set: HashSet<String>,
    order: VecDeque<String>,
}

impl BoundedIdSet {
    pub(crate) fn new(max_len: usize) -> Self {
        Self {
            max_len: max_len.max(1),
            set: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    pub(crate) fn contains(&self, key: &str) -> bool {
        self.set.contains(key)
    }

    pub(crate) fn insert(&mut self, key: String) -> bool {
        if !self.set.insert(key.clone()) {
            return false;
        }
        self.order.push_back(key);
        while self.set.len() > self.max_len {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            } else {
                break;
            }
        }
        true
    }

    pub(crate) fn clear(&mut self) {
        self.set.clear();
        self.order.clear();
    }
}

/// 各 server 的发现时间戳错开量（0–9 分钟）：同一 hash 口径保证重启后结果稳定。
fn discover_jitter_ms(server_id: &str) -> i64 {
    let mut hash: u32 = 0;
    for byte in server_id.bytes() {
        hash = hash.wrapping_mul(31).wrapping_add(byte as u32);
    }
    i64::from(hash % 10) * (SMALL_DISCOVER_JITTER_MS / 10)
}

fn fresh_discover_at(server_id: &str) -> i64 {
    now_millis() - discover_jitter_ms(server_id)
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnreadRoomState {
    pub count: i64,
    pub big_count: i64,
    pub small_count: i64,
    pub latest_time: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PocketUnreadRoomState {
    pub count: i64,
    pub big_count: i64,
    pub small_count: i64,
    pub latest_time: i64,
}

/// 全量快照（与 `ipc-contract.d.ts` 的 `PocketUnreadBatch` 同形）。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketUnreadBatch {
    /// userId → 未读快照（只有 count > 0 的成员才出现）
    pub rooms: BTreeMap<String, UnreadRoomState>,
    pub closed_channels: Vec<Value>,
    /// 各频道最新一条消息（房间页左列预览）
    pub previews: Vec<Value>,
    /// 当前口袋身份的成员提醒偏好（userId → 偏好）
    pub alerts: BTreeMap<String, PocketRoomAlerts>,
}

/// 成员提醒偏好：大房间房主发言 / 小房间房主发言 / 个人开播。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomAlerts {
    pub room: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub small: Option<bool>,
    pub live: bool,
}

/// 设置页提醒管理列表的一行；name 由渲染层用成员名录补齐。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomAlertMember {
    pub user_id: i64,
    pub name: String,
    pub small_unlocked: bool,
}

/// 后台提醒订阅目标（大/小房间）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomAlertTarget {
    pub user_id: i64,
    pub kind: &'static str,
    pub server_id: String,
    pub channel_id: String,
    pub channel_name: String,
    /// 该频道消息提醒是否开启；未开启的频道后续可继续用于实时未读。
    pub notify_message: bool,
}

impl RoomAlertTarget {
    pub fn key(&self) -> String {
        format!("{}:{}", self.user_id, self.kind)
    }
}

/// 一条实时推送进入未读后的结果：立即计数、观看中暂存、忽略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushRecordOutcome {
    Ignored,
    Counted,
    Buffered,
}

#[derive(Clone, Debug)]
struct PendingViewedMessage {
    channel_id: String,
    mark: ReadMark,
    count: i64,
}

#[derive(Clone, Debug)]
struct ViewedRoom {
    user_id: i64,
    kind: String,
    pending: Option<PendingViewedMessage>,
}

/// 一键已读回执：房间数给提示文案用，频道数供排查 / 测试。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketMarkAllReadResult {
    /// 清掉未读的房间数（同一成员的大 / 小房间合并计一次）
    pub rooms: usize,
    /// 清掉未读的频道数（大 / 小房间各计一次，含无归属频道的孤儿计数）
    pub channels: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct StoredChannel {
    server_id: String,
    channel_id: String,
    resolved_at: i64,
    /// 连续探测失败次数（成功即清零）；达上限作废重解析
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fail_count: Option<u32>,
    /// 空占位来源：star-map = 关注成员映射里没有（短 TTL 重试）；缺省 = jump 结果（长 TTL）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    negative_source: Option<String>,
    /// 小房间门禁种类（发现时记录；变化要落盘广播）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gate: Option<String>,
    /// room/info 频道形态：0 主房间 / 1 小房间/额外频道
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_pocket_type: Option<i64>,
    /// room/info 访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pocket_access_mode: Option<i64>,
    /// room/info hasMsgBoard：false = 已关闭/无留言板
    #[serde(default, skip_serializing_if = "Option::is_none")]
    has_msg_board: Option<bool>,
    /// 小房间是否已关闭（hasMsgBoard=false）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closed: Option<bool>,
    /// room/info serverType：1 成员 server / 2 官方 server
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server_type: Option<i64>,
    /// room/info 频道名（server/detail 未取到时的兜底）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_name: Option<String>,
    /// room/info 频道背景 / 当前用户聊天背景 / 房间背景 / 气泡皮肤
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bg_img: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user_chat_config_bg_img: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    room_bg_img: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bubble_id: Option<String>,
}

/// 小房间频道对外形态（对齐渲染层 `PocketRoomChannel`）。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SmallChannelInfo {
    pub server_id: String,
    pub channel_id: String,
    /// room/info 的频道名（server/detail 未取到时的兜底）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_pocket_type: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pocket_access_mode: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed: Option<bool>,
    /// room/info 频道背景 / 当前用户聊天背景 / 房间背景 / 气泡皮肤
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg_img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_chat_config_bg_img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_bg_img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bubble_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ReadMark {
    msg_time: i64,
    msg_id_server: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ChannelUnread {
    count: i64,
    latest_time: i64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredUnread {
    /// 口袋身份 userId → { 成员 userId → 提醒偏好 }；同账号大小号各自独立。
    #[serde(default)]
    alerts_by_user_id: BTreeMap<String, BTreeMap<String, PocketRoomAlerts>>,
    #[serde(default)]
    channels: BTreeMap<String, StoredChannel>,
    #[serde(default)]
    read_marks: BTreeMap<String, ReadMark>,
    /// 触发锚：channelId → 上一轮预览的身份键
    #[serde(default)]
    seen_keys: BTreeMap<String, String>,
    #[serde(default)]
    unread_channels: BTreeMap<String, ChannelUnread>,
    /// 最近一条实时推送确认到的位置；HTTP 探测追平前保护推送计数。
    #[serde(default)]
    pushed_marks: BTreeMap<String, ReadMark>,
    #[serde(default)]
    last_probe_at: BTreeMap<String, i64>,
    /// 上一轮预览回包（左列预览用；不参与未读判定）
    #[serde(default)]
    previews: Vec<Value>,
    /// 小房间（暗号频道）归属：userId → 频道
    #[serde(default)]
    small_channels: BTreeMap<String, StoredChannel>,
    /// 频道归属反查缓存：channelId → { ownerId, resolvedAt }
    /// 正向归属终身复用；`ownerId = 0` 是负缓存（非成员房间），按 TTL 重试
    #[serde(default)]
    room_owners: BTreeMap<String, Value>,
    /// 各 server 上次主动发现小房间的时刻（serverId 为键，持久化后重启不重复全量枚举）
    #[serde(default)]
    small_discover_at: BTreeMap<String, i64>,
    /// 房间关闭中的历史频道：channelId → { serverId, rank, resolvedAt }
    #[serde(default)]
    closed_channel_map: BTreeMap<String, Value>,
    /// `mark_read` 对齐水位失败的频道：下一轮探测先对齐水位再计数，防止已读消息复活
    #[serde(default)]
    pending_align: BTreeSet<String>,
}

/// 小房间提醒的缓存资格：归属完整、未关闭、有留言板且本进程明确见过“无门禁”。
fn small_channel_alert_ready(channel: &StoredChannel) -> bool {
    !channel.channel_id.is_empty()
        && !channel.server_id.is_empty()
        && channel.closed != Some(true)
        && channel.has_msg_board != Some(false)
        && channel.gate.is_none()
}

fn target_channel_name(state: &StoredUnread, channel: &StoredChannel) -> String {
    channel
        .channel_name
        .clone()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| {
            state
                .room_owners
                .get(&channel.channel_id)
                .and_then(|owner| owner.get("channelName"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// 待探测频道：`preview_time` 只在首轮排序用（对齐 / 补探填 0）。
struct ProbeCandidate {
    channel_id: String,
    server_id: String,
    preview_key: String,
    preview_time: i64,
}

/// room/info 回包解析出的频道归属与元数据。
#[derive(Clone, Debug, Default)]
struct RoomOwnerMeta {
    channel_id: String,
    server_id: String,
    owner_id: i64,
    channel_name: Option<String>,
    owner_name: Option<String>,
    function_type: Option<String>,
    channel_pocket_type: Option<i64>,
    pocket_access_mode: Option<i64>,
    has_msg_board: Option<bool>,
    server_type: Option<i64>,
    bg_img: Option<String>,
    user_chat_config_bg_img: Option<String>,
    room_bg_img: Option<String>,
    bubble_id: Option<String>,
}

impl RoomOwnerMeta {
    fn from_value(channel_id: &str, info: &Value) -> Self {
        let resolved_channel = loose_text(info.get("channelId"));
        let text = |key: &str| {
            let value = loose_text(info.get(key));
            (!value.is_empty()).then_some(value)
        };
        Self {
            channel_id: if resolved_channel.is_empty() {
                channel_id.to_string()
            } else {
                resolved_channel
            },
            server_id: loose_text(info.get("serverId")),
            owner_id: info.get("ownerId").and_then(Value::as_i64).unwrap_or(0),
            channel_name: text("channelName"),
            owner_name: text("ownerName"),
            function_type: text("functionType"),
            channel_pocket_type: info.get("channelPocketType").and_then(Value::as_i64),
            pocket_access_mode: info.get("pocketAccessMode").and_then(Value::as_i64),
            has_msg_board: info.get("hasMsgBoard").and_then(Value::as_bool),
            server_type: info.get("serverType").and_then(Value::as_i64),
            bg_img: text("bgImg"),
            user_chat_config_bg_img: text("userChatConfigBgImg"),
            room_bg_img: text("roomBgImg"),
            bubble_id: text("bubbleId"),
        }
    }
}

/// 发现轮识别出的“可访问 / 门禁小房间”候选。
#[derive(Clone, Debug, Default)]
struct AccessibleSmallRoom {
    channel_id: String,
    channel_name: Option<String>,
    gate: Option<String>,
    channel_pocket_type: Option<i64>,
    pocket_access_mode: Option<i64>,
    has_msg_board: Option<bool>,
    closed: Option<bool>,
    server_type: Option<i64>,
    bg_img: Option<String>,
    user_chat_config_bg_img: Option<String>,
    room_bg_img: Option<String>,
    bubble_id: Option<String>,
}

/// 标记可访问（未被门禁拦下）的额外聊天频道：只认房主匹配且唯一的小房间。
fn mark_accessible_small_room(
    owner_key: &str,
    candidate: &PocketServerChannel,
    info: &RoomOwnerMeta,
    server_id: &str,
    official_ids: &HashSet<String>,
    accessible_candidates: &mut HashSet<String>,
    accessible: &mut HashMap<String, Option<AccessibleSmallRoom>>,
) {
    let candidate_function_type = candidate
        .channel_custom
        .as_ref()
        .and_then(|custom| custom.channel_function_type.as_deref())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let function_type = info.function_type.clone().or(candidate_function_type);
    let channel_pocket_type = info.channel_pocket_type.or_else(|| {
        candidate
            .channel_custom
            .as_ref()
            .and_then(|custom| custom.channel_pocket_type.as_deref())
            .and_then(|text| text.trim().parse::<i64>().ok())
    });
    let official_owner = official_ids.contains(owner_key);
    if function_type.as_deref() != Some("CHAT_CHANNEL")
        || info.channel_id != candidate.channel_id
        || info.owner_id <= 0
        || info.owner_id.to_string() != owner_key
        || (!info.server_id.is_empty() && info.server_id != server_id)
        || (info.server_type == Some(2) && !official_owner)
    {
        return;
    }
    if let Some(pocket_type) = channel_pocket_type
        && pocket_type != 1
    {
        return;
    }
    accessible_candidates.insert(candidate.channel_id.clone());
    let closed = if official_owner {
        Some(false)
    } else {
        info.has_msg_board.map(|has_msg_board| !has_msg_board)
    };
    let channel_name = info.channel_name.clone().or_else(|| {
        let name = candidate.channel_name.as_str();
        (!name.is_empty()).then(|| name.to_string())
    });
    let entry = AccessibleSmallRoom {
        channel_id: candidate.channel_id.clone(),
        channel_name,
        gate: None,
        channel_pocket_type,
        pocket_access_mode: info.pocket_access_mode,
        has_msg_board: info.has_msg_board,
        closed,
        server_type: info.server_type,
        bg_img: info.bg_img.clone(),
        user_chat_config_bg_img: info.user_chat_config_bg_img.clone(),
        room_bg_img: info.room_bg_img.clone(),
        bubble_id: info.bubble_id.clone(),
    };
    match accessible.get(owner_key) {
        None => {
            accessible.insert(owner_key.to_string(), Some(entry));
        }
        Some(Some(previous)) if previous.channel_id == entry.channel_id => {}
        _ => {
            accessible.insert(owner_key.to_string(), None);
        }
    }
}

/// 负缓存是否仍在有效期内：明确的负缓存有更长的 `expiresAt`，缺省按 30 分钟。
fn negative_cache_active(info: &Value, now: i64) -> bool {
    let expires_at = info
        .get("expiresAt")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| {
            info.get("resolvedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .saturating_add(EMPTY_CHANNEL_TTL_MS)
        });
    now <= expires_at
}

/// room/info 元数据是否像「大房间主频道」：小房间（pocketType=1）、明确非聊天频道、
/// 以及官方 server 的非主频道都不能顶替大房间归属；字段缺失时保持兼容、按可归属处理。
fn is_likely_big_room_channel(info: &RoomOwnerMeta) -> bool {
    if let Some(function_type) = info.function_type.as_deref()
        && function_type != "CHAT_CHANNEL"
    {
        return false;
    }
    if info.channel_pocket_type == Some(1) {
        return false;
    }
    if info.server_type == Some(2) && info.channel_pocket_type != Some(0) {
        return false;
    }
    true
}

/// 未读检测状态。
pub struct UnreadTracker {
    path: PathBuf,
    state: Mutex<StoredUnread>,
    /// 本进程内的探测时刻（不落盘：重启后补探一次反而更稳）
    probe_at: Mutex<HashMap<String, Instant>>,
    /// 本轮主动发现遇到过瞬态失败（500 / 网络）的 server（仅本进程内）：后台轮询仍等 5 分钟缩短间隔，
    /// 但用户点进该成员房间时允许 refresh_small_channel 立即重试，避免小房间入口被失败结果挡在门外。
    uncertain_discover_servers: Mutex<HashSet<String>>,
    /// 频道已读世代号：`mark_read` 递增，使在途探测回包作废（防止刚标完已读又复活）
    mark_epoch: Mutex<HashMap<String, u64>>,
    /// 暂无权限 / 门禁拒绝的频道冷却截止时刻（仅本进程内）：频道活着但当前账号进不去，
    /// 冷却期内跳过探测，避免每轮都去打必失败的接口
    access_denied_until: Mutex<HashMap<String, Instant>>,
    /// 本进程内的检测轮次：0 = 首轮（名额与并发放宽，按预览时间从新到旧）
    probe_round: AtomicUsize,
    ticking: Mutex<bool>,
    /// 当前是否仍是激活账号的未读状态：切走后的在途轮询只改旧内存，不落盘
    active: AtomicBool,
    /// 当前激活的口袋身份 userId（同账号可切大/小号）；用于提醒偏好分组
    identity: Mutex<String>,
    /// 本进程内实时推送消息 ID 去重（有界 FIFO，保留最近记录）。
    push_seen: Mutex<BoundedIdSet>,
    /// 当前窗口正在观看且已就绪的房间；推送先暂存，贴底确认后清零。
    viewing: Mutex<Option<ViewedRoom>>,
}

impl UnreadTracker {
    /// 从磁盘加载；坏档按空状态处理（与 Electron `SafeJSONFileSync` 的回退同口径）。
    pub fn load(data_dir: &Path) -> Self {
        Self::load_path(data_dir.join(UNREAD_FILE))
    }

    fn load_path(path: PathBuf) -> Self {
        let state = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<StoredUnread>(&text).ok())
            .unwrap_or_default();
        Self {
            path,
            state: Mutex::new(state),
            probe_at: Mutex::new(HashMap::new()),
            uncertain_discover_servers: Mutex::new(HashSet::new()),
            mark_epoch: Mutex::new(HashMap::new()),
            access_denied_until: Mutex::new(HashMap::new()),
            probe_round: AtomicUsize::new(0),
            ticking: Mutex::new(false),
            active: AtomicBool::new(true),
            identity: Mutex::new(String::new()),
            push_seen: Mutex::new(BoundedIdSet::new(8192)),
            viewing: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, StoredUnread> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 频道当前已读世代号（无记录 = 0）。
    fn current_epoch(&self, channel_id: &str) -> u64 {
        self.mark_epoch
            .lock()
            .ok()
            .and_then(|map| map.get(channel_id).copied())
            .unwrap_or(0)
    }

    /// 频道失效 / 换房 / 注销归属时同时清理仅活在内存里的运行时状态：
    /// 探测时刻、403 冷却与已读世代。世代号推进而非简单删除，使失效前已在途的旧探测回包必然作废。
    fn forget_channel_runtime(&self, channel_id: &str) {
        if channel_id.is_empty() {
            return;
        }
        if let Ok(mut map) = self.probe_at.lock() {
            map.remove(channel_id);
        }
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.remove(channel_id);
        }
        if let Ok(mut map) = self.mark_epoch.lock() {
            let epoch = map.entry(channel_id.to_string()).or_insert(0);
            *epoch = epoch.wrapping_add(1);
        }
    }

    /// 清掉某频道持久化运行时 + 对应内存态（频道失效 / 换成新频道时共用）。
    fn clear_channel_runtime_with_maps(&self, state: &mut StoredUnread, channel_id: &str) {
        clear_channel_runtime(state, channel_id);
        self.forget_channel_runtime(channel_id);
    }

    /// 快照：只有 count > 0 的成员出现。
    pub fn snapshot(&self) -> PocketUnreadBatch {
        let guard = self.lock();
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        PocketUnreadBatch {
            rooms: aggregate(&guard),
            closed_channels: closed_channel_list(&guard),
            previews: guard.previews.clone(),
            alerts: guard
                .alerts_by_user_id
                .get(&identity)
                .cloned()
                .unwrap_or_default(),
        }
    }

    fn persist(&self) {
        if !self.active.load(Ordering::SeqCst) {
            return;
        }
        let serialized = {
            let guard = self.lock();
            match serde_json::to_string(&*guard) {
                Ok(text) => text,
                Err(err) => {
                    log_line(&format!("[pocket-unread] 序列化失败: {err}"));
                    return;
                }
            }
        };
        // 原子写：tmp + rename
        let tmp = self.path.with_extension("json.tmp");
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::write(&tmp, serialized).is_err() {
            return;
        }
        let _ = std::fs::rename(&tmp, &self.path);
    }

    /// 剔除已不在关注列表里的成员（频道缓存、未读与水位一并清理）。
    /// 返回 `(快照是否变化, 是否需要落盘)`；`target_keys` 必须来自权威关注列表。
    fn prune_unfollowed(&self, target_keys: &HashSet<String>) -> (bool, bool) {
        let mut changed = false;
        let mut dirty = false;
        let mut guard = self.lock();
        let stale_users: Vec<String> = guard
            .channels
            .keys()
            .chain(guard.small_channels.keys())
            .filter(|user_id| !target_keys.contains(*user_id))
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        for user_id in stale_users {
            if let Some(ch) = guard.channels.remove(&user_id) {
                if !ch.channel_id.is_empty() {
                    if guard.unread_channels.contains_key(&ch.channel_id) {
                        changed = true;
                    }
                    self.clear_channel_runtime_with_maps(&mut guard, &ch.channel_id);
                }
                dirty = true;
            }
            if let Some(ch) = guard.small_channels.remove(&user_id) {
                if !ch.channel_id.is_empty() {
                    if guard.unread_channels.contains_key(&ch.channel_id) {
                        changed = true;
                    }
                    self.clear_channel_runtime_with_maps(&mut guard, &ch.channel_id);
                }
                dirty = true;
            }
        }
        (changed, dirty)
    }
}
