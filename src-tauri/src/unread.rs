//! 房间未读检测（对照 Electron `pocket-unread.ts`）。状态归 Rust，渲染层只做镜像。
//!
//! 每 60s 一轮：先批量预览各频道最新一条（`msgKey` 变化即触发），再对触发的频道拉一页消息
//! 数出「比已读水位更新」的条数。水位只在首见锚定与 `markRead` 时推进，检测轮绝不推进。
//!
//! 持久化 `pocket48-unread/<accountId>.json`（原子写 + 坏档回退）：频道解析结果与水位一并落盘；
//! 旧版单文件 `pocket48-unread.json` 在首个激活账号挂载时迁移。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::app_log::{log_line, perf_log};
use crate::pocket::PocketAccount;
use crate::room::{
    PocketServerChannel, ROOM_MESSAGE_LIMIT, RoomGateKind, RoomInfoError, loose_text, room_channel,
    room_last_messages, room_messages,
};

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

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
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
    /// room/info 频道背景 / 当前用户聊天背景 / 气泡皮肤
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bg_img: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user_chat_config_bg_img: Option<String>,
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
    /// room/info 频道背景 / 当前用户聊天背景 / 气泡皮肤
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg_img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_chat_config_bg_img: Option<String>,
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
    #[serde(default)]
    channels: BTreeMap<String, StoredChannel>,
    #[serde(default)]
    read_marks: BTreeMap<String, ReadMark>,
    /// 触发锚：channelId → 上一轮预览的身份键
    #[serde(default)]
    seen_keys: BTreeMap<String, String>,
    #[serde(default)]
    unread_channels: BTreeMap<String, ChannelUnread>,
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
        PocketUnreadBatch {
            rooms: aggregate(&guard),
            closed_channels: closed_channel_list(&guard),
            previews: guard.previews.clone(),
        }
    }

    /// 频道归属自愈：把 `lastMsgList` 里出现、但归属表里没有的频道补上。
    ///
    /// 正常回包补齐大房间；带 `questionId` 信封的归为小房间；报「关闭」记进关闭集；
    /// 报「频道不存在」进负缓存（按 TTL 重试）。已关闭频道到期也要复核——
    /// 房间重开后旧频道会从 `lastMsgList` 消失，只等未知列表的话「已关闭」标记会永久残留。
    pub async fn heal_channel_owners(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        last_messages: &[Value],
        followed_ids: &[i64],
    ) -> Result<bool, String> {
        const EMPTY_TTL: i64 = 30 * 60 * 1000;
        let now = now_millis();

        // 归属表：已登记的大房间与小房间频道
        let attributed: HashSet<String> = {
            let guard = self.lock();
            guard
                .channels
                .values()
                .chain(guard.small_channels.values())
                .filter(|channel| !channel.channel_id.is_empty())
                .map(|channel| channel.channel_id.clone())
                .collect()
        };

        // 候选：未知频道 + 到期的关闭记录
        let mut to_resolve: Vec<String> = Vec::new();
        {
            let guard = self.lock();
            for message in last_messages {
                let channel_id = loose_text(message.get("channelId"));
                if channel_id.is_empty() || attributed.contains(&channel_id) {
                    continue;
                }
                if to_resolve.contains(&channel_id) {
                    continue;
                }
                let closed_recently = guard
                    .closed_channel_map
                    .get(&channel_id)
                    .and_then(|info| info.get("resolvedAt").and_then(Value::as_i64))
                    .map(|at| now - at <= EMPTY_TTL)
                    .unwrap_or(false);
                if closed_recently {
                    continue;
                }
                let cached = guard.room_owners.get(&channel_id);
                match cached {
                    None => to_resolve.push(channel_id),
                    Some(info) => {
                        // 正向归属终身复用；负缓存按 TTL 重试（明确的负缓存有更长的 expiresAt）
                        let owner = info.get("ownerId").and_then(Value::as_i64).unwrap_or(0);
                        if owner == 0 && !negative_cache_active(info, now) {
                            to_resolve.push(channel_id);
                        }
                    }
                }
            }
            // 到期的关闭记录（房间可能已重开）
            for channel_id in guard.closed_channel_map.keys() {
                if to_resolve.contains(channel_id) {
                    continue;
                }
                let at = guard
                    .closed_channel_map
                    .get(channel_id)
                    .and_then(|info| info.get("resolvedAt").and_then(Value::as_i64))
                    .unwrap_or(0);
                if now - at > EMPTY_TTL {
                    to_resolve.push(channel_id.clone());
                }
            }
        }

        if to_resolve.is_empty() {
            return Ok(false);
        }
        // 频道归属反查前，先用 server/detail 的频道元数据排除系统 / 非聊天频道：
        // 这些频道不该逐个打 room/info 反查房主。
        let mut server_by_channel: HashMap<String, String> = HashMap::new();
        for message in last_messages {
            let channel_id = loose_text(message.get("channelId"));
            let server_id = loose_text(message.get("serverId"));
            if !channel_id.is_empty() && !server_id.is_empty() {
                server_by_channel.insert(channel_id, server_id);
            }
        }
        {
            let guard = self.lock();
            for (channel_id, info) in &guard.closed_channel_map {
                let server_id = loose_text(info.get("serverId"));
                if !server_id.is_empty() && !server_by_channel.contains_key(channel_id) {
                    server_by_channel.insert(channel_id.clone(), server_id);
                }
            }
        }
        let mut server_ids: Vec<String> = Vec::new();
        for channel_id in &to_resolve {
            if let Some(server_id) = server_by_channel.get(channel_id)
                && !server_ids.contains(server_id)
            {
                server_ids.push(server_id.clone());
            }
        }
        let mut non_room_channels: HashSet<String> = HashSet::new();
        for server_id in &server_ids {
            match crate::room::server_detail(cache, pocket, server_id, false).await {
                Ok(detail) => {
                    for channel in detail.channels {
                        if !channel.channel_id.is_empty() && !is_room_probe_candidate(&channel) {
                            non_room_channels.insert(channel.channel_id);
                        }
                    }
                }
                Err(err) => {
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    // 元数据失败不影响自愈：退回逐个 room/info 探测
                    log_line(&format!(
                        "[pocket-unread] 频道元数据拉取失败，自愈保持逐个探测 server={server_id}: {err}"
                    ));
                }
            }
        }
        let mut dirty = false;
        if !non_room_channels.is_empty() {
            let mut guard = self.lock();
            let mut filtered = Vec::with_capacity(to_resolve.len());
            for channel_id in to_resolve {
                if non_room_channels.contains(&channel_id) {
                    // 系统频道 / 明确非聊天频道不是成员小房间：记负缓存，避免下轮再为它拉元数据并反查
                    guard.room_owners.insert(
                        channel_id.clone(),
                        json!({
                            "ownerId": 0,
                            "resolvedAt": now_millis(),
                            "expiresAt": now_millis() + NEGATIVE_CHANNEL_TTL_MS,
                        }),
                    );
                    guard.closed_channel_map.remove(&channel_id);
                    dirty = true;
                    log_line(&format!(
                        "[pocket-unread] 频道非聊天类型（元数据排除），跳过房主反查并记负缓存 {channel_id}"
                    ));
                } else {
                    filtered.push(channel_id);
                }
            }
            drop(guard);
            to_resolve = filtered;
        }
        if !to_resolve.is_empty() {
            log_line(&format!(
                "[pocket-unread] 未归属频道自愈：{}",
                to_resolve.join(",")
            ));
        }

        for channel_id in to_resolve {
            let from_response = last_messages
                .iter()
                .find(|item| loose_text(item.get("channelId")) == channel_id)
                .map(|item| loose_text(item.get("serverId")))
                .unwrap_or_default();
            match crate::room::room_channel_owner(cache, pocket, &channel_id).await {
                Ok(info) => {
                    let meta = RoomOwnerMeta::from_value(&channel_id, &info);
                    let owner_id = meta.owner_id;
                    let server_id = loose_text(info.get("serverId"));
                    let mut owner_entry = json!({
                        "ownerId": owner_id,
                        "resolvedAt": now_millis(),
                    });
                    if let Some(object) = owner_entry.as_object_mut() {
                        for key in [
                            "channelName",
                            "functionType",
                            "channelPocketType",
                            "pocketAccessMode",
                            "hasMsgBoard",
                            "serverType",
                            "bgImg",
                            "userChatConfigBgImg",
                            "bubbleId",
                        ] {
                            if let Some(value) = info.get(key).filter(|value| !value.is_null()) {
                                object.insert(key.to_string(), value.clone());
                            }
                        }
                        if let Some(owner_name) = &meta.owner_name {
                            object.insert("ownerName".to_string(), json!(owner_name));
                        }
                    }
                    let mut guard = self.lock();
                    // 复核时房间已重开：关闭集合里的旧记录作废
                    guard.closed_channel_map.remove(&channel_id);
                    guard.room_owners.insert(channel_id.clone(), owner_entry);
                    dirty = true;
                    if owner_id > 0 && followed_ids.contains(&owner_id) {
                        let owner_key = owner_id.to_string();
                        // 必须也允许补空占位：owner 解析失败时 channels 里已存在
                        // channelId = ''，只补「不存在」的 key 会让自愈被旧占位永久挡住
                        let needs = guard
                            .channels
                            .get(&owner_key)
                            .map(|channel| channel.channel_id.is_empty())
                            .unwrap_or(true);
                        if needs {
                            // room/info 的频道元数据也要约束大房间归属：小房间 / 非聊天频道 / 官方副频道不能顶替大房间
                            if !is_likely_big_room_channel(&meta) {
                                log_line(&format!(
                                    "[pocket-unread] 频道不是主房间，跳过归属补全 owner={owner_id} channel={channel_id} pocketType={:?} functionType={:?} serverType={:?}",
                                    meta.channel_pocket_type, meta.function_type, meta.server_type
                                ));
                            } else {
                                guard.channels.insert(
                                    owner_key,
                                    StoredChannel {
                                        server_id: if server_id.is_empty() {
                                            from_response.clone()
                                        } else {
                                            server_id
                                        },
                                        channel_id: channel_id.clone(),
                                        resolved_at: now_millis(),
                                        fail_count: None,
                                        negative_source: None,
                                        gate: None,
                                        channel_name: meta.channel_name.clone(),
                                        channel_pocket_type: meta.channel_pocket_type,
                                        pocket_access_mode: meta.pocket_access_mode,
                                        has_msg_board: meta.has_msg_board,
                                        server_type: meta.server_type,
                                        ..Default::default()
                                    },
                                );
                                log_line(&format!(
                                    "[pocket-unread] 频道归属补全 owner={owner_id} channel={channel_id}"
                                ));
                            }
                        }
                    }
                }
                Err(err) => {
                    if err.is_login_expired() {
                        return Err(err.to_string());
                    }
                    // 房间还在、只是打不开（门禁 / 暂无权限）：这不是「已关闭」的证据。
                    // 早期把这类结果当成关闭登记过（例如小房间后来加了权限），
                    // 不清掉的话渲染层会把该成员的房间一直标成「已关闭」。
                    if is_access_denied(&err) && self.forget_closed(&channel_id) {
                        dirty = true;
                        log_line(&format!(
                            "[pocket-unread] 频道 {channel_id} 只是打不开（{}），清掉关闭登记",
                            err.message
                        ));
                    }
                    if let Some(gate) = err.small_room_gate() {
                        // 门禁拦下 = 成员的小房间（拿不到 ownerId 的不只暗号：
                        // 赠送鸡腿 / 贡献 / 守护同样拦）：
                        // 按「同 server 的唯一关注成员」归属，多成员时不猜
                        let gate_kind = gate.kind.as_str();
                        let mut guard = self.lock();
                        let owners: Vec<String> = guard
                            .channels
                            .iter()
                            .filter(|(_, channel)| {
                                !channel.channel_id.is_empty() && channel.server_id == from_response
                            })
                            .map(|(user_id, _)| user_id.clone())
                            .collect();
                        if owners.len() == 1 && !guard.small_channels.contains_key(&owners[0]) {
                            let owner = owners[0].clone();
                            guard.small_channels.insert(
                                owner.clone(),
                                StoredChannel {
                                    server_id: from_response.clone(),
                                    channel_id: channel_id.clone(),
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: Some(gate_kind.to_string()),
                                    ..Default::default()
                                },
                            );
                            log_line(&format!(
                                "[pocket-unread] 小房间归属补全 user={owner} channel={channel_id} gate={gate_kind}"
                            ));
                        } else {
                            // 归属不唯一或已登记：记负缓存，避免每轮重打
                            guard.room_owners.insert(
                                channel_id.clone(),
                                json!({ "ownerId": 0, "resolvedAt": now_millis() }),
                            );
                        }
                        dirty = true;
                    } else if err.message.contains("关闭") {
                        // 房间关闭中：登记后供渲染层恢复按日期查看
                        let mut guard = self.lock();
                        if !from_response.is_empty() {
                            guard.closed_channel_map.insert(
                                channel_id.clone(),
                                json!({
                                    "serverId": from_response,
                                    "resolvedAt": now_millis(),
                                }),
                            );
                            dirty = true;
                        }
                        log_line(&format!(
                            "[pocket-unread] 房间已关闭，登记历史频道 {channel_id}"
                        ));
                    } else if err.message.contains("频道不存在") {
                        // 翻牌 / 礼物回复等非成员房间：明确负缓存按 6 小时 TTL 重试
                        let mut guard = self.lock();
                        guard.closed_channel_map.remove(&channel_id);
                        guard.room_owners.insert(
                            channel_id.clone(),
                            json!({
                                "ownerId": 0,
                                "resolvedAt": now_millis(),
                                "expiresAt": now_millis() + NEGATIVE_CHANNEL_TTL_MS,
                            }),
                        );
                        dirty = true;
                    } else {
                        // 网络类失败不记缓存，下轮重试
                        log_line(&format!(
                            "[pocket-unread] 频道归属反查失败（下轮重试）{channel_id}: {err}"
                        ));
                    }
                }
            }
        }
        if dirty {
            self.persist();
        }
        Ok(dirty)
    }

    /// 作废某频道的关闭登记（反查证明它只是打不开、不是关闭）。返回是否真的删掉了。
    fn forget_closed(&self, channel_id: &str) -> bool {
        self.lock().closed_channel_map.remove(channel_id).is_some()
    }

    /// 用实时解析结果校正大房间频道缓存（`server/jump` 才是权威，缓存只为省重解析）。
    ///
    /// 成员换房后 `channel_id` 会变，旧频道仍能读到历史消息、探测不失败，未读就一直算在它头上。
    /// 解析回空 = 房间已关闭，同样按失效处理。返回是否有变化（决定落盘与广播）。
    pub fn reconcile_channel(&self, user_id: i64, server_id: &str, channel_id: &str) -> bool {
        let server_id = server_id.trim();
        let channel_id = channel_id.trim();
        let mut guard = self.lock();
        let key = user_id.to_string();
        let Some(stored) = guard.channels.get(&key).cloned() else {
            // 未登记（未关注成员 / 临时房间）：没有缓存与未读可校正。
            // 别顺手写一条进去——下一轮 ensureChannels 会把它当「已取关」删掉
            return false;
        };
        if server_id.is_empty() || channel_id.is_empty() {
            // 解析成功但没有频道：房间已关闭 / 已不存在
            if stored.channel_id.is_empty() {
                return false;
            }
            self.clear_channel_runtime_with_maps(&mut guard, &stored.channel_id);
            guard.channels.insert(
                key,
                StoredChannel {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: now_millis(),
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            drop(guard);
            self.persist();
            log_line(&format!(
                "[pocket-unread] 房间已不存在，清掉频道缓存与未读 user={user_id} channel={}",
                stored.channel_id
            ));
            return true;
        }
        if stored.channel_id == channel_id && stored.server_id == server_id {
            return false;
        }
        if !stored.channel_id.is_empty() {
            self.clear_channel_runtime_with_maps(&mut guard, &stored.channel_id);
        }
        guard.channels.insert(
            key,
            StoredChannel {
                server_id: server_id.to_string(),
                channel_id: channel_id.to_string(),
                resolved_at: now_millis(),
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        drop(guard);
        self.persist();
        log_line(&format!(
            "[pocket-unread] 房间频道已变更，未读改挂新频道 user={user_id} {} -> {channel_id}",
            stored.channel_id
        ));
        true
    }

    /// 暂无权限 / 门禁拒绝的频道在冷却期内跳过探测（频道本身活着，只是当前账号进不去）。
    fn access_denied(&self, channel_id: &str) -> bool {
        let Ok(mut map) = self.access_denied_until.lock() else {
            return false;
        };
        match map.get(channel_id) {
            Some(until) if *until > Instant::now() => true,
            Some(_) => {
                map.remove(channel_id);
                false
            }
            None => false,
        }
    }

    fn note_access_denied(&self, channel_id: &str) {
        self.note_access_denied_for(channel_id, ACCESS_DENIED_COOLDOWN);
    }

    fn note_access_denied_for(&self, channel_id: &str, duration: Duration) {
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.insert(channel_id.to_string(), Instant::now() + duration);
        }
    }

    fn clear_access_denied(&self, channel_id: &str) {
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.remove(channel_id);
        }
    }

    /// 写入某 server 的小房间发现时间戳；返回是否真的发生了变化。
    fn set_discover_at(&self, server_id: &str, at: i64) -> bool {
        let mut guard = self.lock();
        if guard.small_discover_at.get(server_id).copied() == Some(at) {
            return false;
        }
        guard.small_discover_at.insert(server_id.to_string(), at);
        true
    }

    fn clear_discover_at(&self, server_id: &str) -> bool {
        self.lock().small_discover_at.remove(server_id).is_some()
    }

    fn set_discover_uncertain(&self, server_id: &str, uncertain: bool) {
        if let Ok(mut set) = self.uncertain_discover_servers.lock() {
            if uncertain {
                set.insert(server_id.to_string());
            } else {
                set.remove(server_id);
            }
        }
    }

    fn is_small_channel_id(&self, channel_id: &str) -> bool {
        self.lock()
            .small_channels
            .values()
            .any(|channel| channel.channel_id == channel_id)
    }

    /// 该小房间是否已关闭（hasMsgBoard=false）：关闭期间不再探测消息未读，等发现轮复核重开
    fn is_closed_small_channel_id(&self, channel_id: &str) -> bool {
        self.lock()
            .small_channels
            .values()
            .any(|channel| channel.channel_id == channel_id && channel.closed == Some(true))
    }

    /// 探测失败累计：大房间连续失败达上限即作废（旧频道不再终身复用）。
    fn note_channel_failure(&self, channel_id: &str) -> bool {
        let mut guard = self.lock();
        let hit = guard
            .channels
            .iter()
            .find(|(_, channel)| channel.channel_id == channel_id)
            .map(|(user_id, channel)| (user_id.clone(), channel.clone()));
        let Some((user_id, channel)) = hit else {
            return false;
        };
        let count = channel.fail_count.unwrap_or(0) + 1;
        if count < CHANNEL_FAIL_LIMIT {
            if let Some(entry) = guard.channels.get_mut(&user_id) {
                entry.fail_count = Some(count);
            }
            return true;
        }
        // 作废重解析：置空占位且 resolved_at = 0，下一轮立即重解析，不必等占位 TTL
        self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
        guard.channels.insert(
            user_id.clone(),
            StoredChannel {
                server_id: String::new(),
                channel_id: String::new(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        drop(guard);
        self.persist();
        log_line(&format!(
            "[pocket-unread] 大房间频道连续探测失败，作废重解析 user={user_id} channel={}",
            channel.channel_id
        ));
        true
    }

    /// 探测成功即清零失败计数。
    fn clear_channel_failure(&self, channel_id: &str) -> bool {
        let mut guard = self.lock();
        let mut touched = false;
        // 分两次借用：同一个 guard 上不能同时可变借两个字段的迭代器
        let channels = &mut guard.channels;
        for channel in channels.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        let small = &mut guard.small_channels;
        for channel in small.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        touched
    }

    /// 成员的小房间频道（未发现 / 已作废时为 `None`）。
    pub fn small_channel(&self, user_id: i64) -> Option<SmallChannelInfo> {
        let guard = self.lock();
        let channel = guard.small_channels.get(&user_id.to_string())?;
        if channel.channel_id.is_empty() {
            return None;
        }
        Some(SmallChannelInfo {
            server_id: channel.server_id.clone(),
            channel_id: channel.channel_id.clone(),
            channel_name: channel.channel_name.clone(),
            channel_pocket_type: channel.channel_pocket_type,
            pocket_access_mode: channel.pocket_access_mode,
            closed: channel.closed,
            bg_img: channel.bg_img.clone(),
            user_chat_config_bg_img: channel.user_chat_config_bg_img.clone(),
            bubble_id: channel.bubble_id.clone(),
        })
    }

    /// 作废成员的小房间归属（房主更新小房间后旧频道会失效）。
    ///
    /// 清掉该频道的未读 / 水位 / 触发锚，并放开该 server 的发现间隔让下一轮立刻重找；
    /// 大房间不动。
    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        let removed = {
            let mut guard = self.lock();
            let removed = guard.small_channels.remove(&user_id.to_string());
            if let Some(channel) = &removed {
                self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
                guard.small_discover_at.remove(&channel.server_id);
            }
            removed
        };
        match removed {
            Some(channel) => {
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 作废小房间归属 user={user_id} channel={}",
                    channel.channel_id
                ));
                true
            }
            None => false,
        }
    }

    /// 同步小房间门禁定性（`None` = 无门禁）：只更新已发现的小房间条目，
    /// 门禁解除时一并清掉该频道的权限拒绝冷却。
    pub fn sync_small_channel_gate(&self, channel_id: &str, gate: Option<&str>) {
        if channel_id.is_empty() {
            return;
        }
        let mut changed = false;
        {
            let mut guard = self.lock();
            for channel in guard.small_channels.values_mut() {
                if channel.channel_id != channel_id {
                    continue;
                }
                match gate {
                    None => {
                        if channel.gate.is_some() {
                            channel.gate = None;
                            changed = true;
                        }
                    }
                    Some(kind) => {
                        if channel.gate.as_deref() != Some(kind) {
                            channel.gate = Some(kind.to_string());
                            changed = true;
                        }
                    }
                }
            }
        }
        if gate.is_none() {
            self.clear_access_denied(channel_id);
        }
        if changed {
            self.persist();
            log_line(&format!(
                "[pocket-unread] 小房间门禁已同步 channel={channel_id} gate={}",
                gate.unwrap_or("none")
            ));
        }
    }

    /// 标记小房间频道暂无权限（403 / 权限拒绝）：冷却期内跳过探测。
    pub fn mark_small_channel_access_denied(&self, channel_id: &str) {
        if channel_id.is_empty() {
            return;
        }
        self.note_access_denied(channel_id);
    }

    /// 重新发现成员的小房间并返回结果。
    ///
    /// `force = false` 走 server 级间隔（反复选中同一成员不会反复打接口）；
    /// `force = true` 用于频道刚失效——立刻枚举，不等检测轮。
    pub async fn refresh_small_channel(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        user_id: i64,
        force: bool,
        official_ids: &[i64],
    ) -> Result<Option<SmallChannelInfo>, String> {
        if !pocket.authorized() {
            return Ok(None);
        }
        // 临时房间 / 未关注成员没有大房间缓存：临时解析一次参与本轮枚举，不写入关注频道缓存
        let needs_extra = self
            .lock()
            .channels
            .get(&user_id.to_string())
            .map(|channel| channel.channel_id.is_empty())
            .unwrap_or(true);
        let mut extra_channel: Option<(i64, String, String)> = None;
        if needs_extra {
            match crate::room::room_channel(pocket, user_id).await {
                Ok(channel) => {
                    let server_id = loose_text(channel.get("serverId"));
                    let channel_id = loose_text(channel.get("channelId"));
                    if !server_id.is_empty() && !channel_id.is_empty() {
                        extra_channel = Some((user_id, server_id, channel_id));
                    }
                }
                Err(err) => {
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    log_line(&format!(
                        "[pocket-unread] 临时成员大房间解析失败，跳过小房间发现 user={user_id}: {err}"
                    ));
                }
            }
        }
        self.discover_small_channels(
            pocket,
            cache,
            Some(user_id),
            force,
            official_ids,
            extra_channel.as_ref(),
        )
        .await?;
        Ok(self.small_channel(user_id))
    }

    /// 主动发现小房间（门禁频道）。
    ///
    /// 用 `server/detail` 枚举该 server 的全部频道，逐个 `room/info` 试探：正常回包是普通频道
    /// 或已解锁小房间，被暗号 / 赠送鸡腿门禁拦下即小房间（未通过门禁的账号拿不到 `channelInfo`）。
    /// 只枚举「一个 server 下只有一个关注成员」的情况，多成员共用时无法归属。
    #[allow(clippy::too_many_arguments)]
    pub async fn discover_small_channels(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        targets: Option<i64>,
        force: bool,
        official_ids: &[i64],
        extra_channel: Option<&(i64, String, String)>,
    ) -> Result<bool, String> {
        struct DiscoverEntry {
            server_id: String,
            owners: Vec<String>,
            target_owners: Vec<String>,
            main_channels: HashSet<String>,
        }
        let target_key = targets.map(|id| id.to_string());
        let now = now_millis();
        let official_set: HashSet<String> = official_ids.iter().map(i64::to_string).collect();
        let previews: Vec<Value> = self.lock().previews.clone();
        let uncertain_servers: HashSet<String> = self
            .uncertain_discover_servers
            .lock()
            .map(|set| set.clone())
            .unwrap_or_default();
        let (grouped, checked_map, small_channel_keys): (
            Vec<DiscoverEntry>,
            BTreeMap<String, i64>,
            HashSet<String>,
        ) = {
            let guard = self.lock();
            // 临时房间 / 未进入关注名单的成员：用本轮临时解析的大房间频道参与枚举，不写入 channels
            let mut channels: BTreeMap<String, (String, String)> = guard
                .channels
                .iter()
                .filter(|(_, channel)| {
                    !channel.server_id.is_empty() && !channel.channel_id.is_empty()
                })
                .map(|(user_id, channel)| {
                    (
                        user_id.clone(),
                        (channel.server_id.clone(), channel.channel_id.clone()),
                    )
                })
                .collect();
            if let Some((extra_user_id, server_id, channel_id)) = extra_channel {
                channels
                    .entry(extra_user_id.to_string())
                    .or_insert_with(|| (server_id.clone(), channel_id.clone()));
            }
            let mut owners_by_server: HashMap<String, Vec<String>> = HashMap::new();
            for (user_id, (server_id, _)) in &channels {
                owners_by_server
                    .entry(server_id.clone())
                    .or_default()
                    .push(user_id.clone());
            }
            let mut by_server: Vec<DiscoverEntry> = Vec::new();
            let mut index: HashMap<String, usize> = HashMap::new();
            for (user_id, (server_id, _)) in &channels {
                if let Some(target) = &target_key
                    && user_id != target
                {
                    continue;
                }
                let entry_index = match index.get(server_id) {
                    Some(index) => *index,
                    None => {
                        let owners = owners_by_server.get(server_id).cloned().unwrap_or_default();
                        let mut main_channels = HashSet::new();
                        for owner in &owners {
                            if let Some((_, main)) = channels.get(owner)
                                && !main.is_empty()
                            {
                                main_channels.insert(main.clone());
                            }
                        }
                        let position = by_server.len();
                        index.insert(server_id.clone(), position);
                        by_server.push(DiscoverEntry {
                            server_id: server_id.clone(),
                            owners,
                            target_owners: Vec::new(),
                            main_channels,
                        });
                        position
                    }
                };
                let entry = &mut by_server[entry_index];
                if !entry.target_owners.contains(user_id) {
                    entry.target_owners.push(user_id.clone());
                }
            }
            (
                by_server,
                guard.small_discover_at.clone(),
                guard.small_channels.keys().cloned().collect(),
            )
        };

        let eligible: Vec<DiscoverEntry> = grouped
            .into_iter()
            .filter(|entry| {
                if force {
                    return true;
                }
                // 用户点选成员（targets）触发的发现：若上次是瞬态失败，绕过 5 分钟间隔立即重试
                let user_retry = targets.is_some() && uncertain_servers.contains(&entry.server_id);
                if user_retry {
                    return true;
                }
                // 官方账号副频道以前被误排除，可能留下「刚枚举过但没记录」的缓存：
                // 点选官方账号且尚无小房间记录时绕过一次间隔
                let official_unresolved = targets.is_some()
                    && entry.target_owners.iter().any(|owner| {
                        target_key.as_deref() == Some(owner.as_str())
                            && official_set.contains(owner)
                            && !small_channel_keys.contains(owner)
                    });
                if official_unresolved {
                    return true;
                }
                !checked_map
                    .get(&entry.server_id)
                    .map(|checked_at| now - *checked_at <= SMALL_DISCOVER_TTL_MS)
                    .unwrap_or(false)
            })
            .collect();
        if eligible.len() > MAX_DISCOVER_SERVERS_PER_ROUND {
            log_line(&format!(
                "[pocket-unread] 小房间枚举本轮达上限，其余顺延下一轮 {} -> {}",
                eligible.len(),
                MAX_DISCOVER_SERVERS_PER_ROUND
            ));
        }
        let pending: Vec<DiscoverEntry> = eligible
            .into_iter()
            .take(MAX_DISCOVER_SERVERS_PER_ROUND)
            .collect();

        let mut dirty = false;
        let mut timestamps_changed = false;
        for entry in pending {
            let DiscoverEntry {
                server_id,
                owners,
                target_owners,
                main_channels,
            } = entry;
            if self.set_discover_at(&server_id, fresh_discover_at(&server_id)) {
                timestamps_changed = true;
            }
            let detail = match crate::room::server_detail(cache, pocket, &server_id, force).await {
                Ok(detail) => detail,
                Err(err) => {
                    if self.clear_discover_at(&server_id) {
                        timestamps_changed = true;
                    }
                    self.set_discover_uncertain(&server_id, false);
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    log_line(&format!(
                        "[pocket-unread] 小房间枚举失败（下轮重试）成员={} server={server_id}: {err}",
                        target_owners.join("+")
                    ));
                    continue;
                }
            };
            let mut list = detail.channels;
            let display_owner = target_owners.join("+");
            if list.is_empty() {
                // server/detail 对未加入 / 受限 server 可能回空频道列表，退回复用预览回包里同 server 的频道：
                // 至少能把「有新消息的门禁频道」探测出来，不至于整个 server 永远无法发现小房间
                let mut fallback: Vec<PocketServerChannel> = Vec::new();
                let mut seen_fallback = HashSet::new();
                for item in &previews {
                    if loose_text(item.get("serverId")) != server_id {
                        continue;
                    }
                    let channel_id = loose_text(item.get("channelId"));
                    if channel_id.is_empty()
                        || main_channels.contains(&channel_id)
                        || !seen_fallback.insert(channel_id.clone())
                    {
                        continue;
                    }
                    fallback.push(PocketServerChannel {
                        channel_id,
                        channel_name: loose_text(item.get("starName")),
                        ..Default::default()
                    });
                }
                if !fallback.is_empty() {
                    log_line(&format!(
                        "[pocket-unread] 频道列表为空，改用预览回包兜底候选 {display_owner} {server_id} {} 个",
                        fallback.len()
                    ));
                    list = fallback;
                }
            }
            if list.is_empty() {
                log_line(&format!(
                    "[pocket-unread] 小房间枚举拿到空频道列表（server 可能不属于当前账号） {display_owner} {server_id}"
                ));
                continue;
            }
            let mut found: HashMap<String, AccessibleSmallRoom> = HashMap::new();
            let mut normal_candidates: HashSet<String> = HashSet::new();
            let mut accessible_candidates: HashSet<String> = HashSet::new();
            let mut accessible: HashMap<String, Option<AccessibleSmallRoom>> = HashMap::new();
            let mut unprobed_shared = false;
            let mut uncertain = false;
            for candidate in &list {
                if candidate.channel_id.is_empty() || main_channels.contains(&candidate.channel_id)
                {
                    continue;
                }
                if !is_room_probe_candidate(candidate) {
                    log_line(&format!(
                        "[pocket-unread] 候选非聊天频道，跳过 room/info 探测 {} type={:?}",
                        candidate.channel_id, candidate.channel_type
                    ));
                    continue;
                }
                let candidate_owner = candidate
                    .owner_id
                    .filter(|id| *id > 0)
                    .map(|id| id.to_string());
                if let Some(owner) = &candidate_owner
                    && !owners.contains(owner)
                {
                    log_line(&format!(
                        "[pocket-unread] 候选属于未关注成员，跳过 room/info 探测 {} owner={owner}",
                        candidate.channel_id
                    ));
                    continue;
                }
                if owners.len() > 1 && candidate_owner.is_none() {
                    if !unprobed_shared {
                        log_line(&format!(
                            "[pocket-unread] server 下有多个关注成员且频道缺 ownerId，无法归属，跳过候选探测 {server_id} {}",
                            owners.join("+")
                        ));
                        unprobed_shared = true;
                    }
                    continue;
                }
                let owner_key =
                    candidate_owner.unwrap_or_else(|| owners.first().cloned().unwrap_or_default());
                if owner_key.is_empty()
                    || !target_owners.contains(&owner_key)
                    || found.contains_key(&owner_key)
                {
                    continue;
                }
                // 同一轮 heal 刚探过的结果直接复用，避免重复打 room/info：
                // 关闭历史频道 / 负缓存（非成员或频道不存在）跳过，刚正常回包过的补进 normalCandidates
                if self
                    .lock()
                    .closed_channel_map
                    .contains_key(&candidate.channel_id)
                {
                    log_line(&format!(
                        "[pocket-unread] 候选已登记为关闭历史频道，跳过 room/info 探测 {}",
                        candidate.channel_id
                    ));
                    continue;
                }
                let cached_owner = self.lock().room_owners.get(&candidate.channel_id).cloned();
                if let Some(info) = cached_owner {
                    let owner = info.get("ownerId").and_then(Value::as_i64).unwrap_or(0);
                    let resolved_at = info.get("resolvedAt").and_then(Value::as_i64).unwrap_or(0);
                    if owner == 0 && negative_cache_active(&info, now) {
                        log_line(&format!(
                            "[pocket-unread] 候选命中负缓存，跳过 room/info 探测 {}",
                            candidate.channel_id
                        ));
                        continue;
                    }
                    if owner > 0 && now.saturating_sub(resolved_at) < 5_000 {
                        normal_candidates.insert(candidate.channel_id.clone());
                        let mut meta = RoomOwnerMeta::from_value(&candidate.channel_id, &info);
                        meta.channel_id = candidate.channel_id.clone();
                        meta.server_id = server_id.clone();
                        mark_accessible_small_room(
                            &owner_key,
                            candidate,
                            &meta,
                            &server_id,
                            &official_set,
                            &mut accessible_candidates,
                            &mut accessible,
                        );
                        continue;
                    }
                }
                let candidate_name = if candidate.channel_name.is_empty() {
                    "无名字"
                } else {
                    candidate.channel_name.as_str()
                };
                match crate::room::room_channel_owner(cache, pocket, &candidate.channel_id).await {
                    Ok(info) => {
                        normal_candidates.insert(candidate.channel_id.clone());
                        let meta = RoomOwnerMeta::from_value(&candidate.channel_id, &info);
                        mark_accessible_small_room(
                            &owner_key,
                            candidate,
                            &meta,
                            &server_id,
                            &official_set,
                            &mut accessible_candidates,
                            &mut accessible,
                        );
                        log_line(&format!(
                            "[pocket-unread] 候选非小房间：room/info 正常回包 {} {candidate_name} owner={}",
                            candidate.channel_id, meta.owner_id
                        ));
                    }
                    Err(err) => {
                        if err.is_login_expired() {
                            return Err(err.to_string());
                        }
                        if let Some(gate) = err.small_room_gate() {
                            found.insert(
                                owner_key.clone(),
                                AccessibleSmallRoom {
                                    channel_id: candidate.channel_id.clone(),
                                    channel_name: (!candidate.channel_name.is_empty())
                                        .then(|| candidate.channel_name.clone()),
                                    gate: Some(gate.kind.as_str().to_string()),
                                    ..Default::default()
                                },
                            );
                            log_line(&format!(
                                "[pocket-unread] 候选命中小房间 {} {candidate_name} gate={}",
                                candidate.channel_id,
                                gate.kind.as_str()
                            ));
                            if found.len() >= target_owners.len() {
                                break;
                            }
                            continue;
                        }
                        // 瞬态服务端错误（500 / 网络）不能当成「这个频道不是小房间」：标记本轮不确定，
                        // 结束时不占用 30 分钟发现间隔，缩短重试避免漏掉新小房间
                        let message = err.message.trim();
                        let definitive = !matches!(err.gate.kind, RoomGateKind::Unknown)
                            || message.contains("频道不存在")
                            || message.contains("关闭");
                        if !definitive {
                            uncertain = true;
                            let short: String = message.chars().take(80).collect();
                            log_line(&format!(
                                "[pocket-unread] 候选探测瞬态失败（缩短重试） {} {candidate_name} {short}",
                                candidate.channel_id
                            ));
                            continue;
                        }
                        let short: String = message.chars().take(80).collect();
                        log_line(&format!(
                            "[pocket-unread] 候选不可用（跳过） {} {candidate_name} {short}",
                            candidate.channel_id
                        ));
                    }
                }
            }

            for (owner_key, item) in accessible {
                if let Some(item) = item
                    && !found.contains_key(&owner_key)
                {
                    found.insert(owner_key, item);
                }
            }
            let list_ids: HashSet<&str> =
                list.iter().map(|item| item.channel_id.as_str()).collect();
            let mut invalidated = false;
            {
                let mut guard = self.lock();
                for (owner_key, item) in &found {
                    let existing = guard.small_channels.get(owner_key).cloned();
                    if let Some(existing_ref) = &existing
                        && existing_ref.channel_id == item.channel_id
                    {
                        let mut changed = false;
                        // 门禁种类可能变（暗号 / 鸡腿之间互转，或变为已解锁 / 已关闭）
                        if existing_ref.gate != item.gate {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.gate = item.gate.clone();
                            }
                            changed = true;
                            log_line(&format!(
                                "[pocket-unread] 小房间门禁变化 {owner_key} {} {:?}",
                                item.channel_id, item.gate
                            ));
                        }
                        if let Some(closed) = item.closed
                            && existing_ref.closed != Some(closed)
                        {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.closed = Some(closed);
                            }
                            changed = true;
                            if closed {
                                guard.unread_channels.remove(&item.channel_id);
                            }
                            log_line(&format!(
                                "[pocket-unread] 小房间关闭状态变化 {owner_key} {} closed={closed}",
                                item.channel_id
                            ));
                        } else if item.closed.is_none()
                            && item.gate.is_some()
                            && existing_ref.closed.is_some()
                        {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.closed = None;
                            }
                            changed = true;
                            log_line(&format!(
                                "[pocket-unread] 小房间门禁重新生效，清除旧关闭状态 {owner_key} {} {:?}",
                                item.channel_id, item.gate
                            ));
                        }
                        if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                            if let Some(channel_name) = &item.channel_name
                                && entry.channel_name.as_ref() != Some(channel_name)
                            {
                                entry.channel_name = Some(channel_name.clone());
                                changed = true;
                            }
                            if let Some(channel_pocket_type) = item.channel_pocket_type
                                && entry.channel_pocket_type != Some(channel_pocket_type)
                            {
                                entry.channel_pocket_type = Some(channel_pocket_type);
                                changed = true;
                            }
                            if let Some(pocket_access_mode) = item.pocket_access_mode
                                && entry.pocket_access_mode != Some(pocket_access_mode)
                            {
                                entry.pocket_access_mode = Some(pocket_access_mode);
                                changed = true;
                            }
                            if let Some(has_msg_board) = item.has_msg_board
                                && entry.has_msg_board != Some(has_msg_board)
                            {
                                entry.has_msg_board = Some(has_msg_board);
                                changed = true;
                            }
                            if let Some(server_type) = item.server_type
                                && entry.server_type != Some(server_type)
                            {
                                entry.server_type = Some(server_type);
                                changed = true;
                            }
                            if let Some(bg_img) = &item.bg_img
                                && entry.bg_img.as_ref() != Some(bg_img)
                            {
                                entry.bg_img = Some(bg_img.clone());
                                changed = true;
                            }
                            if let Some(bg_img) = &item.user_chat_config_bg_img
                                && entry.user_chat_config_bg_img.as_ref() != Some(bg_img)
                            {
                                entry.user_chat_config_bg_img = Some(bg_img.clone());
                                changed = true;
                            }
                            if let Some(bubble_id) = &item.bubble_id
                                && entry.bubble_id.as_ref() != Some(bubble_id)
                            {
                                entry.bubble_id = Some(bubble_id.clone());
                                changed = true;
                            }
                        }
                        if changed {
                            dirty = true;
                        }
                        continue;
                    }
                    let previous = existing
                        .map(|item| item.channel_id)
                        .filter(|channel_id| !channel_id.is_empty());
                    if let Some(previous) = previous {
                        self.clear_channel_runtime_with_maps(&mut guard, &previous);
                    }
                    guard.small_channels.insert(
                        owner_key.clone(),
                        StoredChannel {
                            server_id: server_id.clone(),
                            channel_id: item.channel_id.clone(),
                            resolved_at: now_millis(),
                            fail_count: None,
                            negative_source: None,
                            gate: item.gate.clone(),
                            channel_pocket_type: item.channel_pocket_type,
                            pocket_access_mode: item.pocket_access_mode,
                            has_msg_board: item.has_msg_board,
                            closed: item.closed,
                            server_type: item.server_type,
                            channel_name: item.channel_name.clone(),
                            bg_img: item.bg_img.clone(),
                            user_chat_config_bg_img: item.user_chat_config_bg_img.clone(),
                            bubble_id: item.bubble_id.clone(),
                        },
                    );
                    dirty = true;
                    log_line(&format!(
                        "[pocket-unread] 小房间主动发现 {owner_key} -> {} gate={:?}",
                        item.channel_id, item.gate
                    ));
                }
                // 旧频道已不在 server 的频道列表里 = 确实被删了（房主「只删不建」）。
                for owner_key in &target_owners {
                    if found.contains_key(owner_key) {
                        continue;
                    }
                    let stale = guard
                        .small_channels
                        .get(owner_key)
                        .map(|channel| channel.channel_id.clone())
                        .unwrap_or_default();
                    if stale.is_empty() {
                        continue;
                    }
                    if !list_ids.contains(stale.as_str()) {
                        guard.small_channels.remove(owner_key);
                        self.clear_channel_runtime_with_maps(&mut guard, &stale);
                        dirty = true;
                        invalidated = true;
                        log_line(&format!(
                            "[pocket-unread] 小房间已不存在（列表中已无该频道），作废旧记录 {owner_key} {stale}"
                        ));
                    } else if normal_candidates.contains(&stale)
                        && !accessible_candidates.contains(&stale)
                    {
                        // 频道还在列表里但 room/info 正常回包且不是可归属聊天频道 = 不再是小房间，旧归属一并作废
                        guard.small_channels.remove(owner_key);
                        self.clear_channel_runtime_with_maps(&mut guard, &stale);
                        dirty = true;
                        invalidated = true;
                        log_line(&format!(
                            "[pocket-unread] 小房间已不是可归属聊天频道，作废旧记录 {owner_key} {stale}"
                        ));
                    }
                }
            }
            // 作废会放开该 server 的发现间隔（为了尽快重找），这里重新占用：
            // 已经枚举过一遍且确认没有，不必下一轮再打一次。
            if invalidated && self.set_discover_at(&server_id, fresh_discover_at(&server_id)) {
                timestamps_changed = true;
            }
            if uncertain {
                // 瞬态失败不按整轮 TTL 锁死：把上次枚举时刻往前拨，5 分钟后重试
                if self.set_discover_at(
                    &server_id,
                    now_millis() - SMALL_DISCOVER_TTL_MS + SMALL_DISCOVER_RETRY_MS,
                ) {
                    timestamps_changed = true;
                }
                self.set_discover_uncertain(&server_id, true);
                log_line(&format!(
                    "[pocket-unread] 候选探测存在瞬态失败，缩短该 server 的重试间隔 {display_owner} {server_id}"
                ));
            } else {
                self.set_discover_uncertain(&server_id, false);
                if found.is_empty() && !invalidated {
                    log_line(&format!(
                        "[pocket-unread] 该 server 未发现小房间（列表里没有要求暗号 / 赠送鸡腿的频道） {display_owner} {server_id}"
                    ));
                }
            }
        }

        if dirty || timestamps_changed {
            self.persist();
        }
        Ok(dirty || timestamps_changed)
    }

    /// 标记已读：拉一页最新消息取水位（对齐到「此刻」），并清零该成员未读。
    pub async fn mark_read(
        &self,
        pocket: &PocketAccount,
        user_id: i64,
        target: &str,
    ) -> Result<Option<Value>, String> {
        // 目标频道：小房间走 small_channels，大房间走 channels（与 Electron 同口径）
        let channel = {
            let guard = self.lock();
            let key = user_id.to_string();
            let entry = if target == "small" {
                guard.small_channels.get(&key)
            } else {
                guard.channels.get(&key)
            };
            entry
                .filter(|channel| !channel.channel_id.is_empty())
                .cloned()
        };
        // 频道不存在（如小房间还没被归属自愈发现）：无从对齐，无事可做
        let Some(channel) = channel else {
            return Ok(None);
        };

        // 先递增世代号（无论当前有没有未读）：此刻可能正好有一轮探测在途，
        // 它按旧水位算出的回包落地后必须作废，否则刚标完已读的角标又会复活
        if let Ok(mut map) = self.mark_epoch.lock() {
            *map.entry(channel.channel_id.clone()).or_insert(0) += 1;
        }

        // **先取旧水位**：渲染层要用它裁「分割线」——分割线画在旧水位那条之后。
        // 拿新水位返回的话分割线永远落在列表末尾（等于画不出来）。
        let previous = {
            let guard = self.lock();
            guard.read_marks.get(&channel.channel_id).cloned()
        };
        let prev_value = previous.map(|mark| {
            json!({
                "msgTime": mark.msg_time,
                // 落盘的占位 id "0" 归一成空串
                "msgIdServer": if mark.msg_id_server == "0" { String::new() } else { mark.msg_id_server },
            })
        });

        // 清零该频道计数（另一路保留），立即重建快照
        let had_unread = {
            let mut guard = self.lock();
            let had = guard
                .unread_channels
                .get(&channel.channel_id)
                .map(|entry| entry.count > 0)
                .unwrap_or(false);
            guard.unread_channels.remove(&channel.channel_id);
            had
        };
        self.persist();
        if !had_unread {
            // 本就没未读：不必再拉一页列表，水位还在原处，新消息照常由检测轮数出来
            return Ok(prev_value);
        }

        // 把水位推到「当下」：拉一页最新消息，取最新一条
        match room_messages(
            pocket,
            &channel.channel_id,
            &channel.server_id,
            0.0,
            "member",
        )
        .await
        {
            Ok(messages) => {
                let newest = messages
                    .get("messages")
                    .and_then(Value::as_array)
                    .and_then(|list| list.first())
                    .cloned();
                {
                    let mut guard = self.lock();
                    apply_read_alignment(&mut guard, &channel.channel_id, newest.as_ref());
                }
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 已读：user={user_id} channel={}",
                    channel.channel_id
                ));
            }
            Err(err) => {
                // 对齐失败挂起：下一轮检测先对齐水位再计数，免得刚读过的消息被当成未读复活
                {
                    let mut guard = self.lock();
                    guard.pending_align.insert(channel.channel_id.clone());
                }
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 已读水位对齐失败（挂起，下一轮重试）channel={}: {err}",
                    channel.channel_id
                ));
            }
        }
        Ok(prev_value)
    }

    /// 单频道水位对齐：拉一页最新消息，把水位推到当下并失效预览触发锚。
    async fn align_read_mark(
        &self,
        pocket: &PocketAccount,
        channel: &StoredChannel,
    ) -> Result<(), String> {
        let messages = room_messages(
            pocket,
            &channel.channel_id,
            &channel.server_id,
            0.0,
            "member",
        )
        .await?;
        let newest = messages
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|list| list.first())
            .cloned();
        {
            let mut guard = self.lock();
            if let Some(newest) = newest.as_ref() {
                apply_read_alignment(&mut guard, &channel.channel_id, Some(newest));
            } else {
                // 请求成功但频道暂无房主发言：不必下一轮强行挂起，只失效触发锚。
                guard.seen_keys.remove(&channel.channel_id);
                guard.pending_align.remove(&channel.channel_id);
            }
        }
        if let Ok(mut map) = self.probe_at.lock() {
            map.insert(channel.channel_id.clone(), Instant::now());
        }
        self.persist();
        log_line(&format!(
            "[pocket-unread] 一键已读水位对齐完成 channel={} -> {}",
            channel.channel_id,
            newest
                .as_ref()
                .and_then(|message| message.get("msgTime"))
                .and_then(Value::as_f64)
                .map(|time| time.to_string())
                .unwrap_or_else(|| "-".to_string())
        ));
        Ok(())
    }

    /// 频道已删除（小房间被房主更新）：作废对应小房间归属，避免把水位对齐挂在死频道上。
    fn drop_small_channel_by_channel_id(&self, channel_id: &str) -> bool {
        let removed = {
            let mut guard = self.lock();
            let owner_key = guard
                .small_channels
                .iter()
                .find(|(_, channel)| channel.channel_id == channel_id)
                .map(|(key, _)| key.clone());
            match owner_key {
                Some(key) => {
                    let channel = guard.small_channels.remove(&key);
                    if let Some(channel) = &channel {
                        self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
                        guard.small_discover_at.remove(&channel.server_id);
                    }
                    channel
                }
                None => None,
            }
        };
        match removed {
            Some(channel) => {
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 一键已读发现小房间已删除，作废归属 channel={}",
                    channel.channel_id
                ));
                true
            }
            None => false,
        }
    }

    /// 一键已读：一次清零所有有未读的频道并落盘，再按并发上限逐频道对齐水位。
    ///
    /// `on_cleared` 在清零落盘后、对齐开始前调用，让界面与系统角标立即同步消失；
    /// 对齐失败的频道进入 `pending_align`，下一轮检测先对齐水位再计数，不会「已读复活」。
    pub async fn mark_all_read<F: FnOnce()>(
        &self,
        pocket: &PocketAccount,
        on_cleared: F,
    ) -> Result<PocketMarkAllReadResult, String> {
        let (rooms, targets) = {
            let mut guard = self.lock();
            clear_all_unread(&mut guard)
        };
        if targets.is_empty() {
            return Ok(PocketMarkAllReadResult::default());
        }
        let channels = targets.len();
        if let Ok(mut map) = self.mark_epoch.lock() {
            for (channel_id, _) in &targets {
                *map.entry(channel_id.clone()).or_insert(0) += 1;
            }
        }
        self.persist();
        on_cleared();
        let auth_expired = Arc::new(AtomicBool::new(false));
        let _ = futures_util::stream::iter(targets.into_iter().map(|(channel_id, channel)| {
            let auth_expired = Arc::clone(&auth_expired);
            async move {
                let Some(channel) = channel else {
                    return;
                };
                if auth_expired.load(Ordering::Relaxed) {
                    self.lock().pending_align.insert(channel_id);
                    self.persist();
                    return;
                }
                match self.align_read_mark(pocket, &channel).await {
                    Ok(()) => {}
                    Err(err) => {
                        // 登录过期只影响水位对齐（计数已清零）：不让整批已读报失败，
                        // 挂起后下一轮先对齐水位；后续频道不再白打接口。
                        if err.contains("登录已过期") {
                            auth_expired.store(true, Ordering::Relaxed);
                        }
                        if !(err.contains("频道不存在")
                            && self.drop_small_channel_by_channel_id(&channel_id))
                        {
                            self.lock().pending_align.insert(channel_id.clone());
                            self.persist();
                            log_line(&format!(
                                "[pocket-unread] 一键已读后对齐水位失败（下一轮补对齐）{channel_id}: {err}"
                            ));
                        }
                    }
                }
            }
        }))
        .buffer_unordered(3)
        .collect::<Vec<_>>()
        .await;
        Ok(PocketMarkAllReadResult { rooms, channels })
    }

    /// 清空账号相关未读（登出 / token 失效）：清未读计数、水位、触发锚与预览；
    /// 频道归属与账号无关，保留。
    pub fn clear_account_unread(&self) -> bool {
        // 世代号随账号清空：换号后旧频道的在途探测更不该影响新账号的角标
        if let Ok(mut map) = self.mark_epoch.lock() {
            map.clear();
        }
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.clear();
        }
        if let Ok(mut set) = self.uncertain_discover_servers.lock() {
            set.clear();
        }
        // 新账号的首轮同样享受首轮名额与并发（探测时刻刚清空，轮转没有依据）。
        self.probe_round.store(0, Ordering::Relaxed);
        let changed = {
            let mut guard = self.lock();
            let had = !guard.unread_channels.is_empty()
                || !guard.read_marks.is_empty()
                || !guard.seen_keys.is_empty()
                || !guard.previews.is_empty()
                || !guard.small_discover_at.is_empty();
            guard.unread_channels.clear();
            guard.read_marks.clear();
            guard.seen_keys.clear();
            guard.pending_align.clear();
            guard.small_discover_at.clear();
            // 预览是上一个账号的房间进度，留着会在登出后继续显示。
            guard.previews.clear();
            had
        };
        if changed {
            self.persist();
        }
        changed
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

    /// 一轮检测；返回快照是否变化。
    /// `followed_loaded` 为 `false` 时跳过差集清理，避免拉取失败误清缓存与水位。
    pub async fn tick(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        {
            let mut ticking = self
                .ticking
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if *ticking {
                return Ok(false);
            }
            *ticking = true;
        }
        struct TickGuard<'a>(&'a Mutex<bool>);
        impl Drop for TickGuard<'_> {
            fn drop(&mut self) {
                let mut ticking = self
                    .0
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *ticking = false;
            }
        }
        let _guard = TickGuard(&self.ticking);
        self.tick_inner(pocket, cache, followed_ids, followed_loaded, blocked_ids)
            .await
    }

    async fn tick_inner(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        const EMPTY_TTL: i64 = 30 * 60 * 1000;
        /// 连续解析失败达上限后按 `EMPTY_TTL` 退避。
        const RESOLVE_FAIL_LIMIT: u32 = 3;
        // 凭证还在后台装载时既不算「已登录」也不能清空：等它读完再决定。
        if !pocket.is_loaded() {
            return Ok(false);
        }
        if !pocket.authorized() {
            return Ok(self.clear_account_unread());
        }
        let blocked: HashSet<i64> = blocked_ids.iter().copied().collect();
        let targets: Vec<i64> = followed_ids
            .iter()
            .copied()
            .filter(|id| !blocked.contains(id))
            .collect();
        let target_keys: HashSet<String> = targets.iter().map(i64::to_string).collect();

        let started_at = Instant::now();
        let mut phase_at = started_at;
        let mut lap = || {
            let now = Instant::now();
            let elapsed = now.duration_since(phase_at).as_millis();
            phase_at = now;
            elapsed
        };
        let mut changed = false;
        let mut dirty = false;

        // 0) 剔除已取关或已屏蔽成员（仅在权威列表载入时执行）
        if followed_loaded {
            let (pruned_changed, pruned_dirty) = self.prune_unfollowed(&target_keys);
            changed |= pruned_changed;
            dirty |= pruned_dirty;
        }

        // 1) 确保关注成员的频道已解析（有效缓存命中不打接口；空占位按来源 TTL 重试；
        //    有关注成员映射时先筛掉无房间成员，避免逐个 server/jump；单条失败不中断整轮）
        let now = now_millis();
        let missing: Vec<i64> = targets
            .iter()
            .copied()
            .filter(|user_id| {
                let guard = self.lock();
                guard
                    .channels
                    .get(&user_id.to_string())
                    .map(|channel| {
                        if !channel.channel_id.is_empty() {
                            return false;
                        }
                        let ttl = if channel.negative_source.as_deref() == Some("star-map") {
                            STAR_MAP_MISS_TTL_MS
                        } else {
                            EMPTY_TTL
                        };
                        !(channel.resolved_at > 0 && now - channel.resolved_at < ttl)
                    })
                    .unwrap_or(true)
            })
            .collect();
        if !missing.is_empty() {
            let candidates = match crate::room::star_server_map(cache, pocket).await {
                Ok(map) if !map.is_empty() => {
                    let mut candidates = Vec::new();
                    for user_id in &missing {
                        if map.contains_key(&user_id.to_string()) {
                            candidates.push(*user_id);
                        } else {
                            let (changed, logged) = {
                                let mut guard = self.lock();
                                renew_star_map_miss(&mut guard.channels, *user_id)
                            };
                            if logged {
                                log_line(&format!(
                                    "[pocket-unread] 成员不在 server 映射中，按短 TTL 无房间占位 {user_id}"
                                ));
                            }
                            if changed {
                                dirty = true;
                            }
                        }
                    }
                    candidates
                }
                Ok(_) => missing,
                Err(err) if err.contains("登录已过期") || err.contains("登录状态已变更") =>
                {
                    return Err(err);
                }
                Err(err) => {
                    log_line(&format!(
                        "[pocket-unread] 获取关注成员房间映射失败，回退逐成员解析: {err}"
                    ));
                    missing
                }
            };
            // 串行逐个 server/jump 在首轮（无缓存）会把几十个成员的 RTT 累加；
            // 按域名在途上限并发解析，结果统一回到本任务里写状态，锁不跨 await。
            let pending: Vec<i64> = candidates
                .into_iter()
                .filter(|user_id| {
                    // 进入队列前先复核：并发窗口 / 别的入口可能已经填上有效频道
                    let guard = self.lock();
                    !guard
                        .channels
                        .get(&user_id.to_string())
                        .map(|channel| !channel.channel_id.is_empty())
                        .unwrap_or(false)
                })
                .collect();
            if !pending.is_empty() {
                let results: Vec<(i64, Result<Value, String>)> = {
                    use futures_util::StreamExt;
                    futures_util::stream::iter(pending)
                        .map(|user_id| async move {
                            let result = room_channel(pocket, user_id).await;
                            (user_id, result)
                        })
                        .buffer_unordered(CHANNEL_RESOLVE_CONCURRENCY)
                        .collect()
                        .await
                };
                let mut auth_error: Option<String> = None;
                for (user_id, result) in results {
                    match result {
                        Ok(channel) => {
                            let mut guard = self.lock();
                            // 并发窗口内可能已被别的入口填上有效频道，不覆盖新结果
                            if guard
                                .channels
                                .get(&user_id.to_string())
                                .map(|channel| !channel.channel_id.is_empty())
                                .unwrap_or(false)
                            {
                                continue;
                            }
                            let server_id = channel
                                .get("serverId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let channel_id = channel
                                .get("channelId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            guard.channels.insert(
                                user_id.to_string(),
                                StoredChannel {
                                    server_id,
                                    channel_id,
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: None,

                                    ..Default::default()
                                },
                            );
                            dirty = true;
                        }
                        Err(err) => {
                            if err.contains("登录已过期") || err.contains("登录状态已变更")
                            {
                                auth_error.get_or_insert(err);
                                continue;
                            }
                            log_line(&format!(
                                "[pocket-unread] 频道解析失败（下轮再试）user={user_id}: {err}"
                            ));
                            // 连续失败达上限后写入 resolved_at 按 EMPTY_TTL 退避
                            let mut guard = self.lock();
                            let key = user_id.to_string();
                            match guard.channels.get_mut(&key) {
                                Some(entry) => {
                                    let count = entry.fail_count.unwrap_or(0) + 1;
                                    entry.fail_count = Some(count);
                                    entry.negative_source = None;
                                    if count >= RESOLVE_FAIL_LIMIT {
                                        // 写 resolved_at：下次重试要等 EMPTY_TTL
                                        entry.resolved_at = now_millis();
                                        dirty = true;
                                    }
                                }
                                None => {
                                    guard.channels.insert(
                                        key,
                                        StoredChannel {
                                            server_id: String::new(),
                                            channel_id: String::new(),
                                            resolved_at: 0,
                                            fail_count: Some(1),
                                            negative_source: None,
                                            gate: None,

                                            ..Default::default()
                                        },
                                    );
                                    dirty = true;
                                }
                            }
                        }
                    }
                }
                if let Some(err) = auth_error {
                    return Err(err);
                }
            }
        }

        let resolve_ms = lap();

        // 2) 归属表（覆盖大房间与小房间）：channelId → (userId, serverId)
        let (server_ids, owner, server_of) = {
            let guard = self.lock();
            let mut servers: Vec<String> = Vec::new();
            let mut owner = HashMap::new();
            let mut server_of = HashMap::new();
            for (user_id, channel) in guard.channels.iter().chain(guard.small_channels.iter()) {
                if channel.channel_id.is_empty() {
                    continue;
                }
                if !channel.server_id.is_empty() && !servers.contains(&channel.server_id) {
                    servers.push(channel.server_id.clone());
                }
                owner.insert(channel.channel_id.clone(), user_id.clone());
                server_of.insert(channel.channel_id.clone(), channel.server_id.clone());
            }
            (servers, owner, server_of)
        };
        if server_ids.is_empty() {
            if dirty {
                self.persist();
            }
            return Ok(changed);
        }

        // 3) 批量预览：谁有新消息（只作触发，不参与计数）
        let previews = room_last_messages(pocket, &server_ids).await?;
        let previews = previews.as_array().cloned().unwrap_or_default();
        let preview_ms = lap();
        let mut pending: Vec<ProbeCandidate> = Vec::new();
        let mut preview_keys: HashMap<String, String> = HashMap::new();
        let previews_changed = {
            let mut guard = self.lock();
            let diff = guard.previews != previews;
            if diff {
                guard.previews = previews.clone();
            }
            diff
        };
        {
            let guard = self.lock();
            for item in &previews {
                let channel_id = item
                    .get("channelId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if !owner.contains_key(&channel_id) {
                    continue;
                }
                let msg_key = item
                    .get("msgKey")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let server_id = item
                    .get("serverId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .filter(|text| !text.is_empty())
                    .or_else(|| server_of.get(&channel_id).cloned())
                    .unwrap_or_default();
                if server_id.is_empty() {
                    continue;
                }
                preview_keys.insert(channel_id.clone(), msg_key.clone());
                let needs_align = guard.pending_align.contains(&channel_id);
                match guard.seen_keys.get(&channel_id) {
                    Some(seen) if seen == &msg_key && !needs_align => {}
                    _ => pending.push(ProbeCandidate {
                        channel_id,
                        server_id,
                        preview_key: msg_key.clone(),
                        preview_time: item.get("msgTime").and_then(Value::as_f64).unwrap_or(0.0)
                            as i64,
                    }),
                }
            }
        }

        // 4) 补探：有未读又久未探测、或挂起水位对齐的频道重算一次
        {
            let guard = self.lock();
            let mut extra = Vec::new();
            for channel_id in &guard.pending_align {
                if !pending.iter().any(|item| item.channel_id == *channel_id)
                    && let Some(server_id) = server_of.get(channel_id)
                {
                    extra.push(ProbeCandidate {
                        channel_id: channel_id.clone(),
                        server_id: server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    });
                }
            }
            for (channel_id, entry) in &guard.unread_channels {
                if entry.count <= 0 || pending.iter().any(|item| item.channel_id == *channel_id) {
                    continue;
                }
                let stale = self
                    .probe_at
                    .lock()
                    .map(|map| {
                        map.get(channel_id)
                            .map(|at| at.elapsed().as_millis() as i64 > STALE_UNREAD_PROBE_MS)
                            .unwrap_or(true)
                    })
                    .unwrap_or(false);
                if stale && let Some(server_id) = server_of.get(channel_id) {
                    extra.push(ProbeCandidate {
                        channel_id: channel_id.clone(),
                        server_id: server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    });
                }
            }
            pending.extend(extra);
        }

        // 4.5) 归属自愈：把预览里出现但归属表没有的频道补上
        //      （大房间 / 小房间 / 关闭中的历史频道三种结果）
        let mut healed = false;
        match self
            .heal_channel_owners(pocket, cache, &previews, followed_ids)
            .await
        {
            Ok(changed) => healed = changed,
            Err(err) => {
                if err.contains("登录已过期") {
                    return Err(err);
                }
                log_line(&format!(
                    "[pocket-unread] 频道归属自愈失败（下一轮再试）: {err}"
                ));
            }
        }
        if healed {
            changed = true;
        }
        let heal_ms = lap();

        // 4.6) 定期复核：成员换房后旧频道若没有未读，补探永远轮不到它，缓存终生不校正。
        //      每轮只复核最久未复核的几个，失败保留缓存并把 resolvedAt 顺延，不形成重试风暴。
        {
            let recheck: Vec<(String, StoredChannel)> = {
                let guard = self.lock();
                let cutoff = now_millis() - CHANNEL_RECHECK_TTL_MS;
                let mut list: Vec<(String, StoredChannel)> = guard
                    .channels
                    .iter()
                    .filter(|(_, channel)| {
                        !channel.channel_id.is_empty() && channel.resolved_at <= cutoff
                    })
                    .map(|(user_id, channel)| (user_id.clone(), channel.clone()))
                    .collect();
                list.sort_by_key(|(_, channel)| channel.resolved_at);
                list.truncate(CHANNEL_RECHECK_PER_TICK);
                list
            };
            for (user_id, channel) in recheck {
                let user_id_num: i64 = user_id.parse().unwrap_or(0);
                if user_id_num <= 0 {
                    continue;
                }
                match room_channel(pocket, user_id_num).await {
                    Ok(fresh) => {
                        let server_id = loose_text(fresh.get("serverId"));
                        let channel_id = loose_text(fresh.get("channelId"));
                        if self.reconcile_channel(user_id_num, &server_id, &channel_id) {
                            changed = true;
                        }
                    }
                    Err(err) => {
                        if err.contains("登录已过期") {
                            return Err(err);
                        }
                        log_line(&format!(
                            "[pocket-unread] 频道归属定期复核失败（按 TTL 再试）user={user_id}: {err}"
                        ));
                    }
                }
                // 复核结果无变化时也推后 resolved_at，避免同一批成员每轮重试
                let mut guard = self.lock();
                if let Some(entry) = guard.channels.get_mut(&user_id)
                    && entry.channel_id == channel.channel_id
                {
                    entry.resolved_at = now_millis();
                }
            }
        }

        let recheck_ms = lap();

        // 5) 计数：首轮 60 个（并发 6），常态 12 个（并发 3）
        // 暂无权限的频道先排掉：探测必然失败，冷却期内白花一轮接口预算
        pending.retain(|item| !self.access_denied(&item.channel_id));
        let round = self.probe_round.load(Ordering::Relaxed);
        let boot_round = round == 0;
        // 小房间降频：非小房间轮次把已探过的小房间从队列摘掉（不推进 seen_key，留给下轮）。
        // 从没探过（刚发现）或水位对齐挂起的小房间不降频：它们要尽快锚定 / 补对齐。
        if !round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) {
            let (small_ids, align_pending): (HashSet<String>, BTreeSet<String>) = {
                let guard = self.lock();
                (
                    guard
                        .small_channels
                        .values()
                        .map(|channel| channel.channel_id.clone())
                        .filter(|channel_id| !channel_id.is_empty())
                        .collect(),
                    guard.pending_align.clone(),
                )
            };
            if !small_ids.is_empty() {
                let probed: HashSet<String> = self
                    .probe_at
                    .lock()
                    .map(|map| map.keys().cloned().collect())
                    .unwrap_or_default();
                pending.retain(|item| {
                    !small_ids.contains(&item.channel_id)
                        || should_probe_small(
                            round,
                            probed.contains(&item.channel_id),
                            align_pending.contains(&item.channel_id),
                        )
                });
            }
        }
        self.probe_round.fetch_add(1, Ordering::Relaxed);
        let probe_limit = if boot_round {
            BOOT_MAX_MESSAGE_PROBES
        } else {
            MAX_MESSAGE_PROBES
        };
        pending.sort_by(|a, b| {
            if boot_round {
                // 首轮没有探测时刻可轮转：按预览时间从新到旧，先点亮最上面的几行
                b.preview_time.cmp(&a.preview_time)
            } else {
                let a_at = self
                    .probe_at
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&a.channel_id).copied())
                    .map(|at| at.elapsed().as_millis())
                    .unwrap_or(u128::MAX);
                let b_at = self
                    .probe_at
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&b.channel_id).copied())
                    .map(|at| at.elapsed().as_millis())
                    .unwrap_or(u128::MAX);
                b_at.cmp(&a_at)
            }
        });
        pending.truncate(probe_limit);
        let concurrency = if boot_round {
            BOOT_PROBE_CONCURRENCY
        } else {
            PROBE_CONCURRENCY
        };
        let (probe_changed, probe_dirty) =
            self.probe_candidates(pocket, &pending, concurrency).await?;
        changed |= probe_changed;
        dirty |= probe_dirty;

        // 首轮收尾：本轮才被发现 / 自愈出来的频道还没探过（小房间通常没有预览条目，
        // 触发锚永远等不到），趁首轮名额宽裕一并锚定。
        if boot_round {
            let known: HashSet<String> = owner.keys().cloned().collect();
            let tail: Vec<ProbeCandidate> = {
                let guard = self.lock();
                guard
                    .channels
                    .values()
                    .chain(guard.small_channels.values())
                    .filter(|channel| {
                        !channel.channel_id.is_empty() && !known.contains(&channel.channel_id)
                    })
                    .filter(|channel| !self.access_denied(&channel.channel_id))
                    .take(BOOT_MAX_MESSAGE_PROBES)
                    .map(|channel| ProbeCandidate {
                        channel_id: channel.channel_id.clone(),
                        server_id: channel.server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    })
                    .collect()
            };
            if !tail.is_empty() {
                let (tail_changed, tail_dirty) = self
                    .probe_candidates(pocket, &tail, BOOT_PROBE_CONCURRENCY)
                    .await?;
                changed |= tail_changed;
                dirty |= tail_dirty;
            }
        }
        let probe_ms = lap();
        let probe_count = pending.len();
        let persist_started = Instant::now();
        if changed || previews_changed || dirty {
            self.persist();
        }
        perf_log(
            "room-unread",
            json!({
                "totalMs": started_at.elapsed().as_millis() as u64,
                "resolveMs": resolve_ms as u64,
                "previewMs": preview_ms as u64,
                "probeMs": probe_ms as u64,
                "healMs": heal_ms as u64,
                "recheckMs": recheck_ms as u64,
                "persistMs": persist_started.elapsed().as_millis() as u64,
                "servers": server_ids.len(),
                "previews": previews.len(),
                "probes": probe_count,
                "unread": self.snapshot().rooms.values().map(|room| room.count).sum::<i64>(),
            }),
        );
        Ok(changed || previews_changed)
    }

    /// 并发拉取一组频道的消息列表并写回计数；被名额挤掉的不推进触发锚。
    async fn probe_candidates(
        &self,
        pocket: &PocketAccount,
        candidates: &[ProbeCandidate],
        concurrency: usize,
    ) -> Result<(bool, bool), String> {
        use futures_util::StreamExt;

        let owned: Vec<(String, String, String)> = candidates
            .iter()
            .filter(|candidate| !self.is_closed_small_channel_id(&candidate.channel_id))
            .map(|candidate| {
                (
                    candidate.channel_id.clone(),
                    candidate.server_id.clone(),
                    candidate.preview_key.clone(),
                )
            })
            .collect();
        let results = futures_util::stream::iter(owned.into_iter().map(
            |(channel_id, server_id, preview_key)| async move {
                let result = tokio::time::timeout(
                    Duration::from_secs(30),
                    room_messages(pocket, &channel_id, &server_id, 0.0, "member"),
                )
                .await;
                (channel_id, preview_key, result)
            },
        ))
        .buffer_unordered(concurrency.max(1))
        .collect::<Vec<_>>()
        .await;

        let mut changed = false;
        let mut dirty = false;
        for (channel_id, preview_key, result) in results {
            let epoch = self.current_epoch(&channel_id);
            match result {
                Ok(Ok(messages)) => {
                    // 探测在途期间发生过 mark_read：本轮结果基于旧水位，放弃写回
                    if self.current_epoch(&channel_id) == epoch {
                        changed |= self.apply_probe(&channel_id, &messages);
                        // 探测成功后落盘触发锚，下一轮预览未变时不再重复拉消息
                        if !preview_key.is_empty() {
                            let mut guard = self.lock();
                            if guard.seen_keys.get(&channel_id) != Some(&preview_key) {
                                guard.seen_keys.insert(channel_id.clone(), preview_key);
                                dirty = true;
                            }
                        }
                    }
                    // 探测成功即清零失败计数（否则跨场累计会误判成换房）
                    self.clear_channel_failure(&channel_id);
                    self.clear_access_denied(&channel_id);
                }
                Ok(Err(err)) => {
                    if err.contains("登录已过期") {
                        return Err(err);
                    }
                    let message = single_line_error(&err);
                    // 暂无权限 / 门禁拒绝：不是频道坏了，拉长重试间隔，别每轮都打
                    if is_permission_denied_message(&err) {
                        self.note_access_denied(&channel_id);
                        log_line(&format!(
                            "[pocket-unread] 暂无权限访问频道，进入冷却 {channel_id}: {message}"
                        ));
                    } else if self.is_small_channel_id(&channel_id) {
                        // 小房间（门禁频道）走短冷却重试，不参与大房间失败计数
                        self.note_access_denied_for(&channel_id, SMALL_CHANNEL_ERROR_COOLDOWN);
                        log_line(&format!(
                            "[pocket-unread] 拉取小房间消息失败，短冷却重试 {channel_id}: {message}"
                        ));
                    } else {
                        // 大房间：成员换房 / 关房后旧频道会一直失败，连续失败达上限即作废重解析
                        if self.note_channel_failure(&channel_id) {
                            dirty = true;
                        }
                        log_line(&format!(
                            "[pocket-unread] 拉取房间消息失败（下一轮重试） {channel_id}: {message}"
                        ));
                    }
                }
                Err(_) => {
                    log_line(&format!("[pocket-unread] 频道 {channel_id} 探测超时"));
                }
            }
            if let Ok(mut map) = self.probe_at.lock() {
                map.insert(channel_id, Instant::now());
            }
        }
        Ok((changed, dirty))
    }

    /// 应用一次探测结果：数出比水位更新的条数并写入未读。
    fn apply_probe(&self, channel_id: &str, payload: &Value) -> bool {
        let messages: Vec<Value> = payload
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        // 官方系统账号不计入未读
        let countable: Vec<&Value> = messages
            .iter()
            .filter(|message| {
                message
                    .get("userId")
                    .map(|value| match value {
                        Value::String(text) => text != OFFICIAL_POCKET_USER_ID,
                        Value::Number(number) => number.to_string() != OFFICIAL_POCKET_USER_ID,
                        _ => true,
                    })
                    .unwrap_or(true)
            })
            .collect();
        let mut guard = self.lock();
        // 上次 mark_read 对齐水位失败被挂起：先把水位锚到最新一条，再按正常流程计数（通常归零）
        let was_pending_align = guard.pending_align.remove(channel_id);
        // 首见锚定或挂起对齐：把水位锚到最新一条
        if (was_pending_align || !guard.read_marks.contains_key(channel_id))
            && let Some(newest) = countable.first()
        {
            guard.read_marks.insert(
                channel_id.to_string(),
                ReadMark {
                    msg_time: newest.get("msgTime").and_then(Value::as_f64).unwrap_or(0.0) as i64,
                    msg_id_server: text_of(newest.get("msgIdServer")),
                },
            );
        }
        let mark = guard
            .read_marks
            .get(channel_id)
            .cloned()
            .unwrap_or_default();
        let (count, latest_time) = count_newer(&countable, &mark);
        let before = guard.unread_channels.get(channel_id).cloned();
        let after = if count > 0 {
            Some(ChannelUnread { count, latest_time })
        } else {
            None
        };
        let changed = before != after;
        match after {
            Some(entry) => {
                guard.unread_channels.insert(channel_id.to_string(), entry);
            }
            None => {
                guard.unread_channels.remove(channel_id);
            }
        }
        changed
    }
}

/// 已确认的非聊天频道功能类型（H5 信息 / 问答 / 用户直播，不是聊天频道）。
const NON_CHAT_CHANNEL_FUNCTION_TYPES: [&str; 3] = ["H5_INFO", "ANSWER_INFO", "USER_LIVE"];

/// seine 频道元数据可提前排除的非房间频道：系统频道（type=0）或已知非聊天功能。
/// 元数据缺失或值不认识时一律保留探测，宁可多探一次 room/info，也不要漏掉小房间。
fn is_room_probe_candidate(candidate: &PocketServerChannel) -> bool {
    if candidate.channel_type == Some(0) {
        return false;
    }
    if let Some(function_type) = candidate
        .channel_custom
        .as_ref()
        .and_then(|custom| custom.channel_function_type.as_deref())
        && NON_CHAT_CHANNEL_FUNCTION_TYPES.contains(&function_type)
    {
        return false;
    }
    true
}

/// 反查失败是否说明「房间还在、只是进不去」。
///
/// 门禁（暗号 / 鸡腿 / 贡献 / 守护）与「暂无权限」都说明频道本身还在——房间真的关闭时
/// `room/info` 回的是「关闭」原文。这种失败不能算关闭，历史登记必须作废，否则「已关闭」
/// 标签会跟着成员一直显示（重启也不消失，因为关闭记录是落盘的）。
fn is_access_denied(err: &RoomInfoError) -> bool {
    if !matches!(err.gate.kind, RoomGateKind::Unknown) {
        return true;
    }
    let message = err.message.trim();
    message.contains("权限") || message.contains("无权")
}

/// 探测接口返回的原始错误是否属于「暂无权限 / 门禁拒绝」。
fn is_permission_denied_message(message: &str) -> bool {
    let gate = crate::room::classify_room_gate(None, message);
    !matches!(gate.kind, RoomGateKind::Unknown)
        || message.contains("暂无权限")
        || message.contains("无权限")
        || message.contains("没有权限")
}

fn single_line_error(message: &str) -> String {
    message.replace(['\r', '\n'], " ").trim().to_string()
}

/// 成员不在关注映射里：写入 / 续期短 TTL 空占位。
/// 返回 `(需要落盘, 需要打日志)`；已有同源 star-map 空占位只推进内存 resolvedAt，不重复日志与落盘。
fn renew_star_map_miss(
    channels: &mut BTreeMap<String, StoredChannel>,
    user_id: i64,
) -> (bool, bool) {
    let key = user_id.to_string();
    let existing = channels.get(&key);
    if existing
        .map(|channel| !channel.channel_id.is_empty())
        .unwrap_or(false)
    {
        return (false, false);
    }
    let already_miss =
        existing.and_then(|channel| channel.negative_source.as_deref()) == Some("star-map");
    channels.insert(
        key,
        StoredChannel {
            server_id: String::new(),
            channel_id: String::new(),
            resolved_at: now_millis(),
            fail_count: None,
            negative_source: Some("star-map".to_string()),
            gate: None,

            ..Default::default()
        },
    );
    (!already_miss, !already_miss)
}

/// 小房间降频的判据：本轮要不要探一个小房间。
///
/// 只在「小房间轮次」（每 `SMALL_PROBE_EVERY_ROUNDS` 轮一个）才探；但从没探过（刚发现，
/// 还没有触发锚可依靠）或水位对齐挂起的例外——它们要尽快锚定，不能陪跑 4 轮。
fn should_probe_small(round: usize, probed_before: bool, align_pending: bool) -> bool {
    round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) || align_pending || !probed_before
}

/// 关闭频道的快照形态（渲染层据此标记左列并恢复按日期查看）。
fn closed_channel_list(state: &StoredUnread) -> Vec<Value> {
    state
        .closed_channel_map
        .iter()
        .map(|(channel_id, info)| {
            json!({
                "channelId": channel_id,
                "serverId": info.get("serverId").cloned().unwrap_or(json!("")),
            })
        })
        .collect()
}

/// 一键已读的同步部分：统计有未读的房间数、取出待对齐频道的归属并一次性清空全部未读计数。
fn clear_all_unread(guard: &mut StoredUnread) -> (usize, Vec<(String, Option<StoredChannel>)>) {
    let mut channels_by_id: HashMap<String, StoredChannel> = HashMap::new();
    for channel in guard.channels.values().chain(guard.small_channels.values()) {
        if !channel.channel_id.is_empty() {
            channels_by_id.insert(channel.channel_id.clone(), channel.clone());
        }
    }
    let targets: Vec<(String, Option<StoredChannel>)> = guard
        .unread_channels
        .iter()
        .filter(|(_, entry)| entry.count > 0)
        .map(|(channel_id, _)| (channel_id.clone(), channels_by_id.get(channel_id).cloned()))
        .collect();
    if targets.is_empty() {
        return (0, targets);
    }
    let rooms = aggregate(guard)
        .values()
        .filter(|entry| entry.count > 0)
        .count();
    for (channel_id, _) in &targets {
        guard.unread_channels.remove(channel_id);
    }
    (rooms, targets)
}

/// 已读水位对齐成功后的落盘变更：更新水位、解除挂起并失效该频道的预览触发锚。
///
/// 预览接口 `msgTime` 恒为 0 时，同文新消息会得到相同的 `msgKey`；不清 `seen_keys`
/// 下一轮比对会认为预览没变而跳过探测，导致新消息一直不计未读。
fn apply_read_alignment(state: &mut StoredUnread, channel_id: &str, newest: Option<&Value>) {
    let mark = match newest {
        Some(message) => ReadMark {
            msg_time: message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64,
            msg_id_server: loose_text(message.get("msgIdServer")),
        },
        None => ReadMark {
            msg_time: now_millis(),
            msg_id_server: String::new(),
        },
    };
    state.read_marks.insert(channel_id.to_string(), mark);
    state.seen_keys.remove(channel_id);
    state.pending_align.remove(channel_id);
}

/// 清掉某频道的未读 / 水位 / 触发锚：频道失效或换成新频道时调用，大房间不走这里。
fn clear_channel_runtime(state: &mut StoredUnread, channel_id: &str) {
    state.unread_channels.remove(channel_id);
    state.read_marks.remove(channel_id);
    state.seen_keys.remove(channel_id);
    state.pending_align.remove(channel_id);
    state.probe_at_placeholder(channel_id);
}

impl StoredUnread {
    /// `last_probe_at` 是落盘字段，探测时刻另有一份内存表；这里只清落盘那份。
    fn probe_at_placeholder(&mut self, channel_id: &str) {
        self.last_probe_at.remove(channel_id);
    }
}

/// 数出比已读水位更新的条数（列表按 msgTime 倒序，最新在前）。
///
/// 优先按消息 id 定位水位那条：找到了，它前面的就是未读；找不到说明水位那条已沉到
/// 本页之外，整页都比它新 —— 条数封顶 `ROOM_MESSAGE_LIMIT`（渲染层据此显示 50+）。
fn count_newer(messages: &[&Value], mark: &ReadMark) -> (i64, i64) {
    if messages.is_empty() {
        return (0, 0);
    }
    let latest = messages
        .first()
        .map(|message| {
            message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64
        })
        .unwrap_or(0);
    let mark_id = mark.msg_id_server.trim();
    let use_id = !mark_id.is_empty()
        && mark_id != "0"
        && !text_of(messages[0].get("msgIdServer")).is_empty();
    if use_id {
        let index = messages
            .iter()
            .position(|message| text_of(message.get("msgIdServer")) == mark_id);
        let count = match index {
            Some(index) => index as i64,
            None => messages.len().min(ROOM_MESSAGE_LIMIT as usize) as i64,
        };
        return (count, latest);
    }
    let newer = messages
        .iter()
        .filter(|message| {
            (message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64)
                > mark.msg_time
        })
        .count() as i64;
    (newer.min(ROOM_MESSAGE_LIMIT), latest)
}

/// 按频道归属聚合为「成员 → 未读快照」（大房间与小房间分别计入 `big_count` / `small_count`）。
fn aggregate(state: &StoredUnread) -> BTreeMap<String, UnreadRoomState> {
    // channelId → (userId, is_small)
    let mut owner: HashMap<&str, (&str, bool)> = HashMap::new();
    for (user_id, channel) in &state.channels {
        if !channel.channel_id.is_empty() {
            owner.insert(channel.channel_id.as_str(), (user_id.as_str(), false));
        }
    }
    for (user_id, channel) in &state.small_channels {
        if !channel.channel_id.is_empty() {
            owner.insert(channel.channel_id.as_str(), (user_id.as_str(), true));
        }
    }
    let mut out: BTreeMap<String, UnreadRoomState> = BTreeMap::new();
    for (channel_id, unread) in &state.unread_channels {
        if unread.count <= 0 {
            continue;
        }
        let Some((user_id, is_small)) = owner.get(channel_id.as_str()) else {
            continue;
        };
        let entry = out.entry((*user_id).to_string()).or_default();
        entry.count += unread.count;
        if *is_small {
            entry.small_count += unread.count;
        } else {
            entry.big_count += unread.count;
        }
        entry.latest_time = entry.latest_time.max(unread.latest_time);
    }
    out
}

fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}

/// 多账号未读门面：每个账号独立文件（`pocket48-unread/<accountId>.json`），
/// 同一时间只持有当前激活账号的 `UnreadTracker`；切走后的旧 tracker 标记 inactive，
/// 在途轮询只改旧对象、不落盘，避免旧账号回包污染新账号角标。
pub struct UnreadStore {
    dir: PathBuf,
    current: Mutex<CurrentUnread>,
}

struct CurrentUnread {
    account_id: Option<String>,
    account: Option<Arc<UnreadTracker>>,
}

fn sanitize_account_id(account_id: &str) -> String {
    account_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

impl UnreadStore {
    pub fn load(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.to_path_buf(),
            current: Mutex::new(CurrentUnread {
                account_id: None,
                account: None,
            }),
        }
    }

    fn account_path(&self, account_id: &str) -> PathBuf {
        self.dir
            .join("pocket48-unread")
            .join(format!("{}.json", sanitize_account_id(account_id)))
    }

    fn load_account(&self, account_id: &str) -> Arc<UnreadTracker> {
        let path = self.account_path(account_id);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // 旧版单文件在首个激活账号挂载时迁入该账号文件；目标已存在时以目标为准。
        if !path.exists() {
            let legacy = self.dir.join(UNREAD_FILE);
            if let Ok(text) = std::fs::read_to_string(&legacy)
                && serde_json::from_str::<StoredUnread>(&text).is_ok()
                && std::fs::write(&path, text).is_ok()
            {
                let _ = std::fs::remove_file(&legacy);
                log_line("[pocket-unread] 旧版未读文件已迁移到当前账号");
            }
        }
        Arc::new(UnreadTracker::load_path(path))
    }

    fn current_account(&self) -> Option<Arc<UnreadTracker>> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account
            .clone()
    }

    /// 设置当前未读所属账号（`None` = 未登录 / 游客态）。
    ///
    /// `clear_unread` 用于同一条目内大/小号原地切换：清未读 / 水位 / 触发锚，保留频道解析缓存。
    pub fn set_active_account(&self, account_id: Option<String>, force: bool, clear_unread: bool) {
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = account_id.filter(|id| !id.is_empty());
        if !force
            && !clear_unread
            && state.account_id == next
            && (next.is_none() || state.account.is_some())
        {
            return;
        }
        if let Some(old) = state.account.take() {
            old.active.store(false, Ordering::SeqCst);
        }
        if let Some(id) = next {
            let account = self.load_account(&id);
            if clear_unread {
                account.clear_account_unread();
            }
            state.account_id = Some(id);
            state.account = Some(account);
        } else {
            state.account_id = None;
            state.account = None;
        }
    }

    /// 当前激活账号 id（测试 / 桥层自查用）。
    pub fn current_account_id(&self) -> Option<String> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account_id
            .clone()
    }

    /// 账号条目被移除后删掉它的未读文件（当前账号则同时取消挂载）。
    pub fn remove_account_unread(&self, account_id: &str) {
        if account_id.is_empty() {
            return;
        }
        let path = self.account_path(account_id);
        if let Err(err) = std::fs::remove_file(&path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            log_line(&format!(
                "[pocket-unread] 删除账号未读文件失败 {account_id}: {err}"
            ));
        }
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.account_id.as_deref() == Some(account_id) {
            if let Some(old) = state.account.take() {
                old.active.store(false, Ordering::SeqCst);
            }
            state.account_id = None;
        }
    }

    pub fn snapshot(&self) -> PocketUnreadBatch {
        self.current_account()
            .map(|account| account.snapshot())
            .unwrap_or_default()
    }

    pub fn clear_account_unread(&self) -> bool {
        self.current_account()
            .map(|account| account.clear_account_unread())
            .unwrap_or(false)
    }

    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        self.current_account()
            .map(|account| account.invalidate_small_channel(user_id))
            .unwrap_or(false)
    }

    pub fn sync_small_channel_gate(&self, channel_id: &str, gate: Option<&str>) {
        if let Some(account) = self.current_account() {
            account.sync_small_channel_gate(channel_id, gate);
        }
    }

    pub fn mark_small_channel_access_denied(&self, channel_id: &str) {
        if let Some(account) = self.current_account() {
            account.mark_small_channel_access_denied(channel_id);
        }
    }

    pub async fn refresh_small_channel(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        user_id: i64,
        force: bool,
        official_ids: &[i64],
    ) -> Result<Option<SmallChannelInfo>, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .refresh_small_channel(pocket, cache, user_id, force, official_ids)
                    .await
            }
            None => Ok(None),
        }
    }

    pub async fn discover_small_channels(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        targets: Option<i64>,
        force: bool,
        official_ids: &[i64],
        extra_channel: Option<&(i64, String, String)>,
    ) -> Result<bool, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .discover_small_channels(
                        pocket,
                        cache,
                        targets,
                        force,
                        official_ids,
                        extra_channel,
                    )
                    .await
            }
            None => Ok(false),
        }
    }

    pub async fn mark_read(
        &self,
        pocket: &PocketAccount,
        user_id: i64,
        target: &str,
    ) -> Result<Option<Value>, String> {
        match self.current_account() {
            Some(account) => account.mark_read(pocket, user_id, target).await,
            None => Ok(None),
        }
    }

    pub async fn mark_all_read<F: FnOnce()>(
        &self,
        pocket: &PocketAccount,
        on_cleared: F,
    ) -> Result<PocketMarkAllReadResult, String> {
        match self.current_account() {
            Some(account) => account.mark_all_read(pocket, on_cleared).await,
            None => Ok(PocketMarkAllReadResult::default()),
        }
    }

    pub async fn tick(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .tick(pocket, cache, followed_ids, followed_loaded, blocked_ids)
                    .await
            }
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, time: i64, user: &str) -> Value {
        json!({ "msgIdServer": id, "msgTime": time, "userId": user })
    }

    #[test]
    fn count_newer_uses_id_when_available() {
        let list = [
            message("m3", 300, "u1"),
            message("m2", 200, "u1"),
            message("m1", 100, "u1"),
        ];
        let refs: Vec<&Value> = list.iter().collect();
        let mark = ReadMark {
            msg_time: 200,
            msg_id_server: "m2".to_string(),
        };
        assert_eq!(count_newer(&refs, &mark).0, 1, "m3 比 m2 新");
    }

    #[test]
    fn count_newer_falls_back_to_time_and_caps() {
        let list: Vec<Value> = (0..60)
            .map(|index| message("", 1000 - index, "u1"))
            .collect();
        let refs: Vec<&Value> = list.iter().collect();
        let mark = ReadMark {
            msg_time: 0,
            msg_id_server: String::new(),
        };
        // 无 id 时按时刻比较，并封顶在 ROOM_MESSAGE_LIMIT
        assert_eq!(count_newer(&refs, &mark).0, ROOM_MESSAGE_LIMIT);
    }

    #[test]
    fn count_newer_caps_when_mark_is_off_page() {
        let list = [message("m3", 300, "u1"), message("m2", 200, "u1")];
        let refs: Vec<&Value> = list.iter().collect();
        let mark = ReadMark {
            msg_time: 1,
            msg_id_server: "m1".to_string(),
        };
        // 水位那条沉到本页之外：整页都算未读
        assert_eq!(count_newer(&refs, &mark).0, 2);
    }

    #[test]
    fn prune_unfollowed_clears_channels_but_keeps_followed() {
        let dir = std::env::temp_dir().join(format!(
            "d48-prune-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            for (user, channel) in [("63", "c-keep"), ("64", "c-drop")] {
                guard.channels.insert(
                    user.to_string(),
                    StoredChannel {
                        server_id: "1".to_string(),
                        channel_id: channel.to_string(),
                        resolved_at: 1,
                        fail_count: None,
                        negative_source: None,
                        gate: None,

                        ..Default::default()
                    },
                );
            }
            guard.small_channels.insert(
                "65".to_string(),
                StoredChannel {
                    server_id: "2".to_string(),
                    channel_id: "c-small".to_string(),
                    resolved_at: 1,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            for channel in ["c-keep", "c-drop", "c-small"] {
                guard.unread_channels.insert(
                    channel.to_string(),
                    ChannelUnread {
                        count: 1,
                        latest_time: 1,
                    },
                );
                guard.read_marks.insert(
                    channel.to_string(),
                    ReadMark {
                        msg_time: 1,
                        msg_id_server: "m".to_string(),
                    },
                );
                guard.seen_keys.insert(channel.to_string(), "k".to_string());
            }
        }

        let keep: HashSet<String> = ["63".to_string()].into_iter().collect();
        let (changed, dirty) = tracker.prune_unfollowed(&keep);
        assert!(changed, "被摘掉的频道有未读，快照应变化");
        assert!(dirty, "缓存变了就要落盘");
        {
            let guard = tracker.lock();
            assert!(guard.channels.contains_key("63"));
            assert!(!guard.channels.contains_key("64"));
            assert!(!guard.small_channels.contains_key("65"));
            assert!(guard.unread_channels.contains_key("c-keep"));
            for channel in ["c-drop", "c-small"] {
                assert!(!guard.unread_channels.contains_key(channel));
                assert!(!guard.read_marks.contains_key(channel));
                assert!(!guard.seen_keys.contains_key(channel));
            }
        }
        // 没有可摘的：既不算变化也不写盘
        let (changed, dirty) = tracker.prune_unfollowed(&keep);
        assert!(!changed && !dirty);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn aggregate_only_reports_positive_counts() {
        let mut state = StoredUnread::default();
        state.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1213763".to_string(),
                channel_id: "1361347".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        state.unread_channels.insert(
            "1361347".to_string(),
            ChannelUnread {
                count: 3,
                latest_time: 500,
            },
        );
        state.unread_channels.insert(
            "unowned".to_string(),
            ChannelUnread {
                count: 9,
                latest_time: 600,
            },
        );
        let rooms = aggregate(&state);
        assert_eq!(rooms.len(), 1, "无归属频道不进快照");
        assert_eq!(rooms["63"].count, 3);
        assert_eq!(rooms["63"].big_count, 3);
        assert_eq!(rooms["63"].small_count, 0);
        assert_eq!(rooms["63"].latest_time, 500);
    }

    #[test]
    fn reconcile_moves_unread_to_new_channel() {
        let dir = std::env::temp_dir().join(format!(
            "d48-reconcile-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "old".to_string(),
                    resolved_at: 0,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.unread_channels.insert(
                "old".to_string(),
                ChannelUnread {
                    count: 5,
                    latest_time: 1,
                },
            );
        }
        // 换成新频道：未读要从旧频道摘掉
        assert!(tracker.reconcile_channel(63, "1", "new"));
        {
            let guard = tracker.lock();
            assert_eq!(guard.channels["63"].channel_id, "new");
            assert!(!guard.unread_channels.contains_key("old"));
        }
        // 同一频道再校正：无变化
        assert!(!tracker.reconcile_channel(63, "1", "new"));
        // 未登记成员：不写缓存（否则会被 ensureChannels 当「已取关」删掉）
        assert!(!tracker.reconcile_channel(999, "1", "x"));
        assert!(!tracker.lock().channels.contains_key("999"));
        // 解析回空 = 房间关闭：清空占位并清未读
        tracker.lock().unread_channels.insert(
            "new".to_string(),
            ChannelUnread {
                count: 2,
                latest_time: 2,
            },
        );
        assert!(tracker.reconcile_channel(63, "", ""));
        {
            let guard = tracker.lock();
            assert!(guard.channels["63"].channel_id.is_empty());
            assert!(guard.unread_channels.is_empty());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn channel_failure_invalidates_after_limit() {
        let dir = std::env::temp_dir().join(format!(
            "d48-fail-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        tracker.lock().channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "ch".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        // 前两次只累计，不清空
        for _ in 0..CHANNEL_FAIL_LIMIT - 1 {
            assert!(tracker.note_channel_failure("ch"));
            assert_eq!(tracker.lock().channels["63"].channel_id, "ch");
        }
        // 达上限即作废：置空占位 + resolved_at = 0
        assert!(tracker.note_channel_failure("ch"));
        {
            let guard = tracker.lock();
            assert!(guard.channels["63"].channel_id.is_empty());
            assert_eq!(guard.channels["63"].resolved_at, 0);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mark_read_returns_previous_watermark_for_divider() {
        // 分割线要画在「旧水位那条之后」：mark_read 必须返回**旧**水位，不是新的
        let dir = std::env::temp_dir().join(format!(
            "d48-mark-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "ch".to_string(),
                    resolved_at: 0,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.read_marks.insert(
                "ch".to_string(),
                ReadMark {
                    msg_time: 1000,
                    msg_id_server: "m-old".to_string(),
                },
            );
        }
        // 没有未读时直接返回旧水位，不发网络请求
        let pocket = crate::pocket::PocketAccount::load(
            dir.clone(),
            "0123456789abcdef".to_string(),
            reqwest::Client::new(),
            Box::new(crate::pocket::MemoryVault::default()),
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let value = runtime
            .block_on(tracker.mark_read(&pocket, 63, "room"))
            .unwrap()
            .unwrap();
        assert_eq!(value["msgIdServer"], "m-old");
        assert_eq!(value["msgTime"], 1000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mark_read_ignores_placeholder_id() {
        let dir = std::env::temp_dir().join(format!(
            "d48-mark0-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "ch".to_string(),
                    resolved_at: 0,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.read_marks.insert(
                "ch".to_string(),
                ReadMark {
                    msg_time: 5,
                    msg_id_server: "0".to_string(),
                },
            );
        }
        let pocket = crate::pocket::PocketAccount::load(
            dir.clone(),
            "0123456789abcdef".to_string(),
            reqwest::Client::new(),
            Box::new(crate::pocket::MemoryVault::default()),
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let value = runtime
            .block_on(tracker.mark_read(&pocket, 63, "room"))
            .unwrap()
            .unwrap();
        // 占位 id '0' 归一成空串（渲染层据此退回按时刻定位）
        assert_eq!(value["msgIdServer"], "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracker_persists_and_reloads() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "2".to_string(),
                    resolved_at: 0,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.unread_channels.insert(
                "2".to_string(),
                ChannelUnread {
                    count: 5,
                    latest_time: 1,
                },
            );
        }
        tracker.persist();
        let reloaded = UnreadTracker::load(&dir);
        assert_eq!(reloaded.snapshot().rooms["63"].count, 5);
        // 清空账号未读：频道缓存保留
        assert!(reloaded.clear_account_unread());
        assert!(reloaded.snapshot().rooms.is_empty());
        let guard = reloaded.lock();
        assert!(guard.channels.contains_key("63"));
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn logout_clears_previews_but_keeps_channel_cache() {
        // 登出后房间页左列不能还显示上一个账号的预览
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-logout-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "2".to_string(),
                    resolved_at: 0,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.unread_channels.insert(
                "2".to_string(),
                ChannelUnread {
                    count: 5,
                    latest_time: 1,
                },
            );
            guard.previews = vec![serde_json::json!({ "channelId": "2", "text": "hi" })];
            guard
                .read_marks
                .insert("2".to_string(), ReadMark::default());
        }
        tracker.persist();

        let reloaded = UnreadTracker::load(&dir);
        assert!(reloaded.clear_account_unread());
        let snapshot = reloaded.snapshot();
        assert!(snapshot.rooms.is_empty(), "登出后不该还有未读");
        assert!(snapshot.previews.is_empty(), "登出后不该还有房间预览");
        // 频道归属与账号无关，保留下来省一次反查
        assert!(reloaded.lock().channels.contains_key("63"));
        // 重复调用是幂等的：没东西可清就返回 false
        assert!(!reloaded.clear_account_unread());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_file_falls_back_to_empty() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-bad-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(UNREAD_FILE), "{ broken").unwrap();
        let tracker = UnreadTracker::load(&dir);
        assert!(tracker.snapshot().rooms.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn small_rooms_probe_only_on_small_rounds() {
        // 已探过的小房间：小房间轮次探，其余轮次跳过
        assert!(should_probe_small(0, true, false), "首轮就是小房间轮次");
        assert!(should_probe_small(5, true, false));
        for round in 1..5 {
            assert!(!should_probe_small(round, true, false), "第 {round} 轮降频");
        }
        // 从没探过（刚发现）/ 水位对齐挂起：不降频，马上要锚定
        assert!(
            should_probe_small(3, false, false),
            "刚发现的小房间不等 5 轮"
        );
        assert!(
            should_probe_small(3, true, true),
            "挂起对齐的小房间要尽快补"
        );
    }

    fn info_error(message: &str, kind: RoomGateKind, status: Option<i64>) -> RoomInfoError {
        RoomInfoError {
            message: message.to_string(),
            gate: crate::room::RoomGate {
                kind,
                status,
                message: message.to_string(),
            },
        }
    }

    #[test]
    fn access_denied_does_not_count_as_closed() {
        // 「暂无权限」和各类门禁都证明房间还在，不能当「已关闭」
        for err in [
            info_error("暂无权限访问该频道", RoomGateKind::Unknown, None),
            info_error("", RoomGateKind::Question, None),
            info_error("需赠送鸡腿", RoomGateKind::ChickenLeg, None),
            info_error("获取房间归属失败", RoomGateKind::Contribution, Some(2002)),
        ] {
            assert!(is_access_denied(&err), "{} 不该算关闭", err.message);
        }
    }

    #[test]
    fn real_closure_and_network_errors_keep_the_record() {
        for err in [
            info_error("该房间已关闭", RoomGateKind::Unknown, None),
            info_error("频道不存在", RoomGateKind::Unknown, None),
            info_error("请求超时", RoomGateKind::Unknown, None),
        ] {
            assert!(!is_access_denied(&err), "{} 不该被当成无权限", err.message);
        }
    }

    #[test]
    fn forget_closed_drops_the_stale_record() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-forget-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.closed_channel_map.insert(
                "41128503".to_string(),
                json!({ "serverId": "28889369", "resolvedAt": 1 }),
            );
        }
        assert!(tracker.forget_closed("41128503"));
        assert!(
            tracker.lock().closed_channel_map.is_empty(),
            "无权限的脏登记要清掉"
        );
        assert!(!tracker.forget_closed("41128503"), "重复清理是幂等的");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unread_store_isolates_accounts_and_migrates_legacy_file() {
        let dir = crate::test_temp::TempDir::with_tag("d48-unread-store", "isolation");
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = serde_json::json!({
            "channels": { "63": { "serverId": "1", "channelId": "c-a", "resolvedAt": 1 } },
            "readMarks": { "c-a": { "msgTime": 1, "msgIdServer": "m" } },
            "seenKeys": { "c-a": "k" },
            "unreadChannels": { "c-a": { "count": 2, "latestTime": 5 } },
        });
        let legacy_path = dir.join(UNREAD_FILE);
        std::fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

        let store = UnreadStore::load(&dir);
        assert_eq!(store.current_account_id(), None);
        store.set_active_account(Some("acc".to_string()), true, false);
        assert!(!legacy_path.exists(), "旧版单文件应迁入首个激活账号");
        let acc_path = dir.join("pocket48-unread/acc.json");
        assert!(acc_path.exists());
        {
            let account = store.current_account().unwrap();
            let guard = account.lock();
            assert_eq!(guard.channels["63"].channel_id, "c-a");
            assert_eq!(guard.unread_channels["c-a"].count, 2);
        }

        // 另一个账号有自己的空文件，不受 acc 的数据影响
        store.set_active_account(Some("b".to_string()), true, false);
        {
            let account = store.current_account().unwrap();
            assert!(account.lock().channels.is_empty());
            let mut guard = account.lock();
            guard.channels.insert(
                "64".to_string(),
                StoredChannel {
                    server_id: "2".to_string(),
                    channel_id: "c-b".to_string(),
                    resolved_at: 1,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            guard.unread_channels.insert(
                "c-b".to_string(),
                ChannelUnread {
                    count: 1,
                    latest_time: 1,
                },
            );
            drop(guard);
            account.persist();
        }
        let b_path = dir.join("pocket48-unread/b.json");
        assert!(b_path.exists());
        let b_old = store.current_account().unwrap();
        // 切走后旧 tracker 的在途写入不得落盘
        store.set_active_account(Some("acc".to_string()), true, false);
        {
            let mut guard = b_old.lock();
            guard
                .unread_channels
                .get_mut("c-b")
                .expect("b 的未读应存在")
                .count = 99;
        }
        b_old.persist();
        let stored_b: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&b_path).unwrap()).unwrap();
        assert_eq!(stored_b["unreadChannels"]["c-b"]["count"], 1);

        // 切回 acc 时换身份清未读，但保留频道缓存
        store.set_active_account(Some("acc".to_string()), true, true);
        let account = store.current_account().unwrap();
        let guard = account.lock();
        assert!(guard.channels.contains_key("63"), "频道解析缓存应保留");
        assert!(guard.unread_channels.is_empty(), "旧身份未读应清空");
        assert!(guard.read_marks.is_empty());
        assert!(guard.seen_keys.is_empty());
        assert!(guard.previews.is_empty());
        drop(guard);

        // 移除当前账号未读文件并卸载挂载
        store.set_active_account(Some("b".to_string()), true, false);
        store.remove_account_unread("b");
        assert!(!b_path.exists());
        assert_eq!(store.current_account_id(), None);
        assert!(store.current_account().is_none());
    }

    #[test]
    fn accessible_small_room_classification_handles_chat_official_and_uniqueness() {
        let candidate = |id: &str| PocketServerChannel {
            channel_id: id.to_string(),
            channel_name: "频道".to_string(),
            channel_type: Some(1),
            icon: None,
            channel_custom: Some(crate::room::PocketServerChannelCustom {
                channel_function_type: Some("CHAT_CHANNEL".to_string()),
                ..Default::default()
            }),
            owner_id: Some(1),
        };
        let base = RoomOwnerMeta {
            channel_id: "c2".to_string(),
            server_id: "s1".to_string(),
            owner_id: 1,
            channel_name: Some("meta 名称".to_string()),
            function_type: Some("CHAT_CHANNEL".to_string()),
            channel_pocket_type: Some(1),
            pocket_access_mode: Some(0),
            has_msg_board: Some(true),
            server_type: Some(1),
            bg_img: Some("/bg.png".to_string()),
            user_chat_config_bg_img: Some("/user-bg.png".to_string()),
            bubble_id: Some("12".to_string()),
            ..Default::default()
        };
        let mut candidates = HashSet::new();
        let mut accessible = HashMap::new();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &base,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        assert!(candidates.contains("c2"));
        let entry = accessible["1"].as_ref().unwrap();
        assert_eq!(entry.channel_pocket_type, Some(1));
        assert_eq!(entry.closed, Some(false));
        assert_eq!(entry.channel_name.as_deref(), Some("meta 名称"));
        assert_eq!(entry.bg_img.as_deref(), Some("/bg.png"));
        assert_eq!(
            entry.user_chat_config_bg_img.as_deref(),
            Some("/user-bg.png")
        );
        assert_eq!(entry.bubble_id.as_deref(), Some("12"));

        // hasMsgBoard=false -> 已关闭
        let mut closed = base.clone();
        closed.has_msg_board = Some(false);
        let mut candidates = HashSet::new();
        let mut accessible = HashMap::new();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &closed,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        assert_eq!(accessible["1"].as_ref().unwrap().closed, Some(true));

        // 官方 server (serverType=2) 的额外频道只对官方账号本人放行，且 hasMsgBoard=0 不算关闭
        let mut official = base.clone();
        official.server_type = Some(2);
        official.has_msg_board = Some(false);
        let mut candidates = HashSet::new();
        let mut accessible = HashMap::new();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &official,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        assert!(
            accessible.is_empty(),
            "非官方账号不应认领官方 server 副频道"
        );
        let officials: HashSet<String> = ["1".to_string()].into_iter().collect();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &official,
            "s1",
            &officials,
            &mut candidates,
            &mut accessible,
        );
        assert_eq!(accessible["1"].as_ref().unwrap().closed, Some(false));

        // 非聊天 / 主房间类型 / 房主不匹配都不算小房间
        for bad in [
            RoomOwnerMeta {
                function_type: Some("H5_INFO".to_string()),
                ..base.clone()
            },
            RoomOwnerMeta {
                channel_pocket_type: Some(0),
                ..base.clone()
            },
            RoomOwnerMeta {
                owner_id: 2,
                ..base.clone()
            },
            RoomOwnerMeta {
                server_id: "s2".to_string(),
                ..base.clone()
            },
        ] {
            let mut candidates = HashSet::new();
            let mut accessible = HashMap::new();
            mark_accessible_small_room(
                "1",
                &candidate("c2"),
                &bad,
                "s1",
                &HashSet::new(),
                &mut candidates,
                &mut accessible,
            );
            assert!(accessible.is_empty());
        }

        // 同房主的多个额外聊天频道无法唯一归属 -> 置 None
        let mut candidates = HashSet::new();
        let mut accessible = HashMap::new();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &base,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        let second = RoomOwnerMeta {
            channel_id: "c3".to_string(),
            ..base
        };
        mark_accessible_small_room(
            "1",
            &candidate("c3"),
            &second,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        assert!(accessible["1"].is_none());
    }

    #[test]
    fn negative_cache_ttl_prefers_explicit_expiry() {
        let now = 1_000_000_000i64;
        assert!(negative_cache_active(
            &json!({ "resolvedAt": now - 29 * 60 * 1000 }),
            now
        ));
        assert!(!negative_cache_active(
            &json!({ "resolvedAt": now - 31 * 60 * 1000 }),
            now
        ));
        assert!(negative_cache_active(
            &json!({
                "resolvedAt": now - 31 * 60 * 1000,
                "expiresAt": now + 5 * 60 * 60 * 1000,
            }),
            now
        ));
    }

    #[test]
    fn room_owner_meta_reads_extended_fields() {
        let meta = RoomOwnerMeta::from_value(
            "c2",
            &json!({
                "channelId": "c2",
                "serverId": "s1",
                "ownerId": 1,
                "channelName": "频道名",
                "ownerName": "成员甲",
                "functionType": "CHAT_CHANNEL",
                "channelPocketType": 1,
                "pocketAccessMode": 2,
                "hasMsgBoard": false,
                "serverType": 1,
                "bgImg": "/bg.png",
                "userChatConfigBgImg": "/user-bg.png",
                "bubbleId": "12",
            }),
        );
        assert_eq!(meta.owner_id, 1);
        assert_eq!(meta.channel_name.as_deref(), Some("频道名"));
        assert_eq!(meta.owner_name.as_deref(), Some("成员甲"));
        assert_eq!(meta.function_type.as_deref(), Some("CHAT_CHANNEL"));
        assert_eq!(meta.channel_pocket_type, Some(1));
        assert_eq!(meta.pocket_access_mode, Some(2));
        assert_eq!(meta.has_msg_board, Some(false));
        assert_eq!(meta.server_type, Some(1));
        assert_eq!(meta.bg_img.as_deref(), Some("/bg.png"));
        assert_eq!(
            meta.user_chat_config_bg_img.as_deref(),
            Some("/user-bg.png")
        );
        assert_eq!(meta.bubble_id.as_deref(), Some("12"));
    }

    #[test]
    fn likely_big_room_channel_rejects_small_non_chat_and_official_extra() {
        let base = RoomOwnerMeta {
            function_type: Some("CHAT_CHANNEL".to_string()),
            channel_pocket_type: Some(0),
            server_type: Some(1),
            ..Default::default()
        };
        assert!(is_likely_big_room_channel(&base));
        assert!(is_likely_big_room_channel(&RoomOwnerMeta::default()));
        assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
            channel_pocket_type: Some(1),
            ..base.clone()
        }));
        assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
            function_type: Some("USER_LIVE".to_string()),
            ..base.clone()
        }));
        assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
            server_type: Some(2),
            channel_pocket_type: None,
            ..base.clone()
        }));
        assert!(is_likely_big_room_channel(&RoomOwnerMeta {
            server_type: Some(2),
            channel_pocket_type: Some(0),
            ..base
        }));
    }

    #[test]
    fn small_channel_info_exposes_metadata_fields() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-meta-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        tracker.lock().small_channels.insert(
            "1".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "c2".to_string(),
                resolved_at: 1,
                channel_name: Some("小房间".to_string()),
                bg_img: Some("/bg.png".to_string()),
                user_chat_config_bg_img: Some("/user-bg.png".to_string()),
                bubble_id: Some("12".to_string()),
                ..Default::default()
            },
        );
        let info = tracker.small_channel(1).unwrap();
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["channelName"], "小房间");
        assert_eq!(value["bgImg"], "/bg.png");
        assert_eq!(value["userChatConfigBgImg"], "/user-bg.png");
        assert_eq!(value["bubbleId"], "12");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn room_probe_candidate_excludes_system_and_non_chat_channels() {
        let custom = |function_type: Option<&str>| {
            function_type.map(|value| crate::room::PocketServerChannelCustom {
                channel_function_type: Some(value.to_string()),
                ..Default::default()
            })
        };
        let candidate =
            |channel_type: Option<i64>, function_type: Option<&str>| PocketServerChannel {
                channel_id: "c1".to_string(),
                channel_name: "频道".to_string(),
                channel_type,
                icon: None,
                channel_custom: custom(function_type),
                owner_id: None,
            };
        assert!(!is_room_probe_candidate(&candidate(Some(0), None)));
        assert!(!is_room_probe_candidate(&candidate(
            Some(1),
            Some("H5_INFO")
        )));
        assert!(!is_room_probe_candidate(&candidate(
            Some(1),
            Some("ANSWER_INFO")
        )));
        assert!(!is_room_probe_candidate(&candidate(
            Some(1),
            Some("USER_LIVE")
        )));
        assert!(is_room_probe_candidate(&candidate(
            Some(1),
            Some("CHAT_CHANNEL")
        )));
        assert!(is_room_probe_candidate(&candidate(None, None)));
        assert!(is_room_probe_candidate(&candidate(
            Some(1),
            Some("UNKNOWN_FUTURE")
        )));
    }
    #[test]
    fn clear_all_unread_counts_rooms_and_channels_then_clears() {
        let mut state = StoredUnread::default();
        state.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "ch-big".to_string(),
                resolved_at: 1,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        state.small_channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "ch-small".to_string(),
                resolved_at: 1,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        state.unread_channels.insert(
            "ch-big".to_string(),
            ChannelUnread {
                count: 2,
                latest_time: 10,
            },
        );
        state.unread_channels.insert(
            "ch-small".to_string(),
            ChannelUnread {
                count: 1,
                latest_time: 20,
            },
        );
        // 无归属的孤儿计数仍要清掉并计入频道数，但不产生房间数。
        state.unread_channels.insert(
            "ch-orphan".to_string(),
            ChannelUnread {
                count: 3,
                latest_time: 30,
            },
        );
        let (rooms, targets) = clear_all_unread(&mut state);
        assert_eq!(rooms, 1, "同一成员的大 / 小房间合并为一个房间");
        assert_eq!(targets.len(), 3);
        assert!(state.unread_channels.is_empty());
        assert!(
            targets
                .iter()
                .any(|(id, channel)| id == "ch-big" && channel.is_some())
        );
        assert!(
            targets
                .iter()
                .any(|(id, channel)| id == "ch-small" && channel.is_some())
        );
        assert!(
            targets
                .iter()
                .any(|(id, channel)| id == "ch-orphan" && channel.is_none())
        );
        // 空状态幂等
        let (rooms, targets) = clear_all_unread(&mut state);
        assert_eq!(rooms, 0);
        assert!(targets.is_empty());
    }

    #[test]
    fn discover_timestamps_persist_and_clear_on_account_reset() {
        let dir = crate::test_temp::TempDir::with_tag("d48-unread-discover", "persist");
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        let at = fresh_discover_at("1213763");
        assert!(tracker.set_discover_at("1213763", at));
        assert!(
            !tracker.set_discover_at("1213763", at),
            "同值重复写入不算变化"
        );
        tracker.set_discover_uncertain("1213763", true);
        tracker.persist();

        let reloaded = UnreadTracker::load(&dir);
        assert_eq!(reloaded.lock().small_discover_at.get("1213763"), Some(&at));
        assert!(reloaded.clear_account_unread());
        assert!(reloaded.lock().small_discover_at.is_empty());
        assert!(
            reloaded
                .uncertain_discover_servers
                .lock()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn discover_jitter_is_deterministic_and_bounded() {
        let first = discover_jitter_ms("1213763");
        let second = discover_jitter_ms("1213763");
        assert_eq!(first, second);
        for server_id in ["1", "1213763", "28889369", "abc"] {
            let jitter = discover_jitter_ms(server_id);
            assert!((0..SMALL_DISCOVER_JITTER_MS).contains(&jitter));
            assert_eq!(jitter % (SMALL_DISCOVER_JITTER_MS / 10), 0);
        }
    }

    #[test]
    fn permission_denied_classification_covers_gates_and_text() {
        assert!(is_permission_denied_message("暂无权限访问该频道"));
        assert!(is_permission_denied_message("无权限"));
        assert!(is_permission_denied_message(
            r#"{"questionId":"9","question":"暗号"}"#
        ));
        assert!(is_permission_denied_message("最近30天内赠送过鸡腿礼物"));
        assert!(!is_permission_denied_message("服务器异常，请重试"));
        assert!(!is_permission_denied_message("频道不存在"));
        assert_eq!(single_line_error("第一行\n第二行"), "第一行 第二行");
    }

    #[test]
    fn star_map_miss_placeholder_renewal_does_not_mark_dirty() {
        let mut channels = BTreeMap::new();
        let old = now_millis() - 6 * 60 * 1000;
        channels.insert(
            "2".to_string(),
            StoredChannel {
                server_id: String::new(),
                channel_id: String::new(),
                resolved_at: old,
                fail_count: None,
                negative_source: Some("star-map".to_string()),
                gate: None,

                ..Default::default()
            },
        );
        // 同源空占位续期：推进内存 resolvedAt，但不需要落盘/重复日志
        let (dirty, logged) = renew_star_map_miss(&mut channels, 2);
        assert!(!dirty && !logged);
        assert!(channels["2"].resolved_at > old);
        // 首次写入新占位仍要落盘与日志
        let (dirty, logged) = renew_star_map_miss(&mut channels, 3);
        assert!(dirty && logged);
        assert_eq!(channels["3"].channel_id, "");
        // 已有有效频道不被空占位覆盖
        channels.get_mut("2").unwrap().channel_id = "c2".to_string();
        let (dirty, logged) = renew_star_map_miss(&mut channels, 2);
        assert!(!dirty && !logged);
        assert_eq!(channels["2"].channel_id, "c2");
    }

    #[test]
    fn read_alignment_invalidates_preview_anchor() {
        let mut state = StoredUnread::default();
        state.pending_align.insert("ch".to_string());
        state.seen_keys.insert("ch".to_string(), "same".to_string());
        let newest = message("m2", 1_000_000, "u1");
        apply_read_alignment(&mut state, "ch", Some(&newest));
        assert_eq!(state.read_marks["ch"].msg_time, 1_000_000);
        assert_eq!(state.read_marks["ch"].msg_id_server, "m2");
        assert!(!state.seen_keys.contains_key("ch"));
        assert!(!state.pending_align.contains("ch"));

        // 没有房主发言时只清锚与挂起，水位回落到当前时刻。
        state.seen_keys.insert("ch".to_string(), "same".to_string());
        apply_read_alignment(&mut state, "ch", None);
        assert!(!state.seen_keys.contains_key("ch"));
        assert!(state.read_marks["ch"].msg_time > 0);
    }

    #[test]
    fn invalidating_small_channel_clears_runtime_probe_cooldown_and_advances_epoch() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-runtime-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.small_channels.insert(
                "9".to_string(),
                StoredChannel {
                    server_id: "srv".to_string(),
                    channel_id: "ch".to_string(),
                    resolved_at: 1,
                    fail_count: None,
                    negative_source: None,
                    gate: Some("question".to_string()),

                    ..Default::default()
                },
            );
            guard.unread_channels.insert(
                "ch".to_string(),
                ChannelUnread {
                    count: 3,
                    latest_time: 10,
                },
            );
        }
        tracker
            .probe_at
            .lock()
            .unwrap()
            .insert("ch".to_string(), Instant::now());
        tracker
            .access_denied_until
            .lock()
            .unwrap()
            .insert("ch".to_string(), Instant::now() + Duration::from_secs(600));
        tracker
            .mark_epoch
            .lock()
            .unwrap()
            .insert("ch".to_string(), 0);
        assert!(tracker.access_denied("ch"));

        assert!(tracker.invalidate_small_channel(9));
        assert!(tracker.snapshot().rooms.is_empty());
        assert!(!tracker.probe_at.lock().unwrap().contains_key("ch"));
        assert!(
            !tracker
                .access_denied_until
                .lock()
                .unwrap()
                .contains_key("ch")
        );
        assert!(!tracker.access_denied("ch"));
        assert_eq!(tracker.current_epoch("ch"), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gate_sync_updates_small_channel_and_clearing_gate_releases_access_cooldown() {
        let dir = std::env::temp_dir().join(format!(
            "d48-unread-gate-sync-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let tracker = UnreadTracker::load(&dir);
        {
            let mut guard = tracker.lock();
            guard.small_channels.insert(
                "9".to_string(),
                StoredChannel {
                    server_id: "srv".to_string(),
                    channel_id: "ch".to_string(),
                    closed: Some(false),
                    ..Default::default()
                },
            );
        }
        tracker.mark_small_channel_access_denied("ch");
        assert!(tracker.access_denied("ch"));

        tracker.sync_small_channel_gate("ch", Some("chicken-leg"));
        assert_eq!(
            tracker.lock().small_channels["9"].gate.as_deref(),
            Some("chicken-leg")
        );
        // 仍是明确门禁：不清权限拒绝冷却。
        assert!(tracker.access_denied("ch"));

        tracker.sync_small_channel_gate("ch", None);
        assert!(tracker.lock().small_channels["9"].gate.is_none());
        assert!(!tracker.access_denied("ch"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
