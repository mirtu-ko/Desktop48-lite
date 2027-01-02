//! 房间未读检测（关注成员的大房间 + 小房间/暗号频道）。
//!
//! 每轮：解析关注成员的房间频道 → 批量拉各 server 最新一条做触发锚 → 对触发的频道
//! 拉一页消息按已读水位数未读；水位只在首见锚定与 `mark_read` 时推进，检测轮绝不推进。
//! 小房间靠 `server/detail` 枚举 + `room/info` 门禁试探发现（30 分钟一轮），探测降频到
//! 每 5 轮一次；大房间与小房间各自维护已读水位，`mark_read` 按 target 分开清零。
//!
//! 持久化 `<dataDir>/pocket48-unread/<accountId>.json`（与旧 Tauri 同格式，camelCase 字段；
//! 坏档按空状态回退）。旧版单文件 `pocket48-unread.json` 在首个激活账号挂载时迁入。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::fsutil::{restrict_directory, write_private_atomic};
use crate::net::NetGate;
use crate::room_read::{
    self, RoomGateKind, RoomInfoError, RoomLastMessage, RoomMessage, ServerChannel,
};

/// 轮询间隔（前端定时器按此调用 tick）。
pub const POLL_INTERVAL: Duration = Duration::from_secs(60);
/// 常态轮最多探测的频道数：关注多时按上次探测时刻轮转摊平。
const MAX_MESSAGE_PROBES: usize = 12;
/// 首轮名额：与常态同档（对齐 v0.2.7 首轮只探一页的节奏）。
/// 启动轮若一次放出 60 个探测，会占满 pocketapi 共享限流桶，房间页首屏消息要等数秒。
const BOOT_MAX_MESSAGE_PROBES: usize = MAX_MESSAGE_PROBES;
/// 探测并发（对齐 v0.2.7 的 3 路并发，不再逐频道串行等整轮 RTT）。
const PROBE_CONCURRENCY: usize = 3;
/// 有未读却超过这么久没探测过的频道强制补探一次（频道停更后触发锚会冻住）。
const STALE_UNREAD_PROBE_MS: i64 = 30 * 60 * 1000;
/// 频道归属定期复核间隔：成员换房后校正旧频道。
const CHANNEL_RECHECK_TTL_MS: i64 = 60 * 60 * 1000;
const CHANNEL_RECHECK_PER_TICK: usize = 2;
/// 连续探测失败达上限即作废频道缓存、下轮重解析。
const CHANNEL_FAIL_LIMIT: u32 = 3;
/// 「暂无权限」/ 门禁拒绝的频道：冷却期内跳过探测（频道活着但当前账号进不去）。
const ACCESS_DENIED_COOLDOWN: Duration = Duration::from_secs(30 * 60);
/// 小房间探测轮次间隔：每 N 轮（≈5 分钟）才探一次，大房间每轮照常。
const SMALL_PROBE_EVERY_ROUNDS: usize = 5;
/// 小房间主动发现间隔：同一 server 两次「拉频道列表 + 试门禁」的最小间隔。
const SMALL_DISCOVER_TTL_MS: i64 = 30 * 60 * 1000;
/// 非聊天频道功能类型：不是聊天频道，不能当成员小房间。
const NON_CHAT_CHANNEL_FUNCTION_TYPES: [&str; 3] = ["H5_INFO", "ANSWER_INFO", "USER_LIVE"];
/// star-map 里没有的成员，空占位按短 TTL 重试；解析失败按长 TTL。
const STAR_MAP_MISS_TTL_MS: i64 = 5 * 60 * 1000;
const EMPTY_TTL_MS: i64 = 30 * 60 * 1000;
/// 官方系统账号不计入未读。
const OFFICIAL_POCKET_USER_ID: &str = "121569667";
const UNREAD_DIR: &str = "pocket48-unread";
const UNREAD_FILE: &str = "pocket48-unread.json";
/// 实时推送进入未读后，HTTP 消息页短暂落后时的水位保护宽限。
const PUSH_HTTP_GRACE_MS: i64 = 60_000;

/// 统一秒/毫秒时间戳并过滤超过 120 秒陈旧或超前 10 秒以上的消息。
pub fn normalize_fresh_timestamp(raw_time: i64, now: i64) -> Option<i64> {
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
pub struct BoundedIdSet {
    max_len: usize,
    set: HashSet<String>,
    order: VecDeque<String>,
}

impl BoundedIdSet {
    pub fn new(max_len: usize) -> Self {
        Self {
            max_len: max_len.max(1),
            set: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.set.contains(key)
    }

    pub fn insert(&mut self, key: String) -> bool {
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

    pub fn clear(&mut self) {
        self.set.clear();
        self.order.clear();
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// 一个成员房间的未读快照（`count = bigCount + smallCount`）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnreadRoomState {
    pub count: i64,
    pub big_count: i64,
    pub small_count: i64,
    pub latest_time: i64,
    /// 成员主房间频道（用于把预览与房间列表对上；不参与旧文件持久化）。
    #[serde(default)]
    pub channel_id: String,
}

/// 关闭过的房间频道快照线索（channelId → serverId）；房间页用来判断左列已关闭状态。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClosedChannelInfo {
    pub channel_id: String,
    pub server_id: String,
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

/// 设置页提醒管理列表的一行；name 由渲染层或后端成员名录补齐。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomAlertMember {
    pub user_id: i64,
    pub name: String,
    pub small_unlocked: bool,
}

/// 后台提醒与实时未读订阅目标（大/小房间）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomAlertTarget {
    pub user_id: i64,
    pub kind: &'static str,
    pub server_id: String,
    pub channel_id: String,
    pub channel_name: String,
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

/// 全量未读快照（`rooms` 只含 `count > 0` 的成员）。
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnreadBatch {
    pub rooms: BTreeMap<String, UnreadRoomState>,
    pub previews: Vec<RoomLastMessage>,
    pub closed_channels: Vec<ClosedChannelInfo>,
    #[serde(default)]
    pub alerts: BTreeMap<String, PocketRoomAlerts>,
}

/// 一键已读结果：清掉的房间数（成员维度）与频道数。
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarkAllReadResult {
    pub rooms: usize,
    pub channels: usize,
}

/// 已读水位：渲染层用它定位「未读分割线」。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadMark {
    pub msg_time: i64,
    pub msg_id_server: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct StoredChannel {
    server_id: String,
    channel_id: String,
    resolved_at: i64,
    /// 连续探测失败次数（成功即清零）；达上限作废重解析。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fail_count: Option<u32>,
    /// 空占位来源：star-map = 关注成员映射里没有（短 TTL 重试）；缺省 = 解析失败（长 TTL）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    negative_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gate: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ChannelUnread {
    count: i64,
    latest_time: i64,
}

/// 频道归属反查缓存：`owner_id = 0` 是负缓存（非成员房间），按 TTL 重试。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct RoomOwnerCache {
    #[serde(default)]
    owner_id: i64,
    #[serde(default)]
    resolved_at: i64,
}

/// 房间关闭中的历史频道：定期复核，房间重开后作废。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ClosedChannel {
    #[serde(default)]
    server_id: String,
    #[serde(default)]
    resolved_at: i64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredUnread {
    /// 口袋身份 userId → { 成员 userId → 提醒偏好 }；同账号大小号各自独立。
    #[serde(default)]
    alerts_by_user_id: BTreeMap<String, BTreeMap<String, PocketRoomAlerts>>,
    #[serde(default)]
    channels: BTreeMap<String, StoredChannel>,
    /// 小房间（暗号 / 门禁频道）归属：userId → 频道。
    #[serde(default)]
    small_channels: BTreeMap<String, StoredChannel>,
    /// 已知频道名称缓存：channelId → channelName（供后台通知标题使用）。
    #[serde(default)]
    channel_names: BTreeMap<String, String>,
    /// 小房间关闭标记：channelId → closed。
    #[serde(default)]
    small_channel_closed: BTreeMap<String, bool>,
    /// 频道归属反查缓存：channelId → { ownerId, resolvedAt }。
    #[serde(default)]
    room_owners: BTreeMap<String, RoomOwnerCache>,
    /// 关闭中的历史频道：channelId → { serverId, resolvedAt }。
    #[serde(default)]
    closed_channel_map: BTreeMap<String, ClosedChannel>,
    #[serde(default)]
    read_marks: BTreeMap<String, ReadMark>,
    /// 最近一条实时推送确认到的位置；HTTP 探测追平前保护推送计数。
    #[serde(default)]
    pushed_marks: BTreeMap<String, ReadMark>,
    /// 触发锚：channelId → 上一轮预览的身份键。
    #[serde(default)]
    seen_keys: BTreeMap<String, String>,
    #[serde(default)]
    unread_channels: BTreeMap<String, ChannelUnread>,
    #[serde(default)]
    last_probe_at: BTreeMap<String, i64>,
    /// 上一轮预览回包（左列预览用；不参与未读判定）。
    #[serde(default)]
    previews: Vec<RoomLastMessage>,
    /// `mark_read` 对齐水位失败的频道：下一轮探测先对齐水位再计数。
    #[serde(default)]
    pending_align: std::collections::BTreeSet<String>,
}

fn small_channel_alert_ready(state: &StoredUnread, channel: &StoredChannel) -> bool {
    !channel.channel_id.is_empty()
        && !channel.server_id.is_empty()
        && channel.gate.is_none()
        && !state
            .small_channel_closed
            .get(&channel.channel_id)
            .copied()
            .unwrap_or(false)
}

struct ProbeCandidate {
    channel_id: String,
    server_id: String,
    preview_key: String,
    preview_time: i64,
}

/// 单个账号的未读检测状态。
struct UnreadTracker {
    path: PathBuf,
    state: Mutex<StoredUnread>,
    /// 本进程内的探测时刻（不落盘：重启后补探一次反而更稳）。
    probe_at: Mutex<HashMap<String, Instant>>,
    /// 本进程内的 `serverId → 上次小房间枚举时刻`（不落盘：重启后重发现更稳）。
    small_discover_at: Mutex<HashMap<String, Instant>>,
    /// 「暂无权限」/ 门禁拒绝的频道冷却截止时刻（仅本进程内）。
    access_denied_until: Mutex<HashMap<String, Instant>>,
    /// 频道已读世代号：`mark_read` 递增，使在途探测回包作废。
    mark_epoch: Mutex<HashMap<String, u64>>,
    /// 本进程内的检测轮次：0 = 首轮（名额放宽，按预览时间从新到旧）。
    probe_round: AtomicUsize,
    ticking: Mutex<bool>,
    /// 当前是否仍是激活账号的未读状态：切走后的在途轮询只改旧内存，不落盘。
    active: AtomicBool,
    /// 当前激活的口袋身份 userId（同账号可切大/小号）；用于提醒偏好分组。
    identity: Mutex<String>,
    /// 本进程内实时推送消息 ID 去重。
    push_seen: Mutex<BoundedIdSet>,
    /// 当前窗口正在观看且已就绪的房间；推送先暂存，贴底确认后清零。
    viewing: Mutex<Option<ViewedRoom>>,
}

type ProbeCallResult =
    Result<Result<room_read::RoomMessagePage, String>, tokio::time::error::Elapsed>;

async fn probe_request(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    candidate: &ProbeCandidate,
) -> ProbeCallResult {
    tokio::time::timeout(
        Duration::from_secs(30),
        room_read::room_messages(
            client,
            gate,
            device_id,
            token,
            &candidate.channel_id,
            &candidate.server_id,
            "homeowner",
            0,
        ),
    )
    .await
}

impl UnreadTracker {
    fn load_path(path: PathBuf) -> Self {
        let state = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<StoredUnread>(&text).ok())
            .unwrap_or_default();
        Self {
            path,
            state: Mutex::new(state),
            probe_at: Mutex::new(HashMap::new()),
            small_discover_at: Mutex::new(HashMap::new()),
            access_denied_until: Mutex::new(HashMap::new()),
            mark_epoch: Mutex::new(HashMap::new()),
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

    fn current_epoch(&self, channel_id: &str) -> u64 {
        self.mark_epoch
            .lock()
            .ok()
            .and_then(|map| map.get(channel_id).copied())
            .unwrap_or(0)
    }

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

    fn snapshot(&self) -> UnreadBatch {
        let guard = self.lock();
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        UnreadBatch {
            rooms: aggregate(&guard),
            previews: guard.previews.clone(),
            closed_channels: guard
                .closed_channel_map
                .iter()
                .map(|(channel_id, info)| ClosedChannelInfo {
                    channel_id: channel_id.clone(),
                    server_id: info.server_id.clone(),
                })
                .collect(),
            alerts: guard
                .alerts_by_user_id
                .get(&identity)
                .cloned()
                .unwrap_or_default(),
        }
    }

    fn persist(&self) {
        if self.path.as_os_str().is_empty() || !self.active.load(Ordering::SeqCst) {
            return;
        }
        let serialized = {
            let guard = self.lock();
            match serde_json::to_string(&*guard) {
                Ok(text) => text,
                Err(err) => {
                    crate::app_log_line!("[unread] 序列化失败: {err}");
                    return;
                }
            }
        };
        let dir_ok = self
            .path
            .parent()
            .map(|parent| fs::create_dir_all(parent).is_ok() && restrict_directory(parent).is_ok())
            .unwrap_or(true);
        if !dir_ok {
            crate::app_log_line!("[unread] 创建未读目录失败: {}", self.path.display());
            return;
        }
        if let Err(err) =
            write_private_atomic(&self.path, serialized.as_bytes(), "unread", "未读状态")
        {
            crate::app_log_line!("[unread] 写入未读状态失败: {err}");
        }
    }

    /// 清空账号相关未读（登出 / token 失效）：清计数、水位、触发锚与预览；频道缓存与账号无关，保留。
    fn clear_account_unread(&self) -> bool {
        if let Ok(mut map) = self.mark_epoch.lock() {
            map.clear();
        }
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.clear();
        }
        if let Ok(mut seen) = self.push_seen.lock() {
            seen.clear();
        }
        self.clear_viewing_state();
        self.probe_round.store(0, Ordering::Relaxed);
        let changed = {
            let mut guard = self.lock();
            let had = !guard.unread_channels.is_empty()
                || !guard.read_marks.is_empty()
                || !guard.pushed_marks.is_empty()
                || !guard.seen_keys.is_empty()
                || !guard.pending_align.is_empty()
                || !guard.previews.is_empty();
            guard.unread_channels.clear();
            guard.read_marks.clear();
            guard.pushed_marks.clear();
            guard.seen_keys.clear();
            guard.pending_align.clear();
            guard.previews.clear();
            had
        };
        if changed {
            self.persist();
        }
        changed
    }

    /// 剔除已不在关注列表里的成员（频道缓存、未读与水位一并清理）。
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
            if let Some(channel) = guard.channels.remove(&user_id) {
                if !channel.channel_id.is_empty() {
                    if guard.unread_channels.contains_key(&channel.channel_id) {
                        changed = true;
                    }
                    clear_channel_runtime(&mut guard, &channel.channel_id);
                }
                dirty = true;
            }
            if let Some(channel) = guard.small_channels.remove(&user_id) {
                if !channel.channel_id.is_empty() {
                    if guard.unread_channels.contains_key(&channel.channel_id) {
                        changed = true;
                    }
                    clear_channel_runtime(&mut guard, &channel.channel_id);
                }
                dirty = true;
            }
        }
        (changed, dirty)
    }

    /// 暂无权限 / 门禁拒绝的频道在冷却期内跳过探测。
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
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.insert(
                channel_id.to_string(),
                Instant::now() + ACCESS_DENIED_COOLDOWN,
            );
        }
    }

    fn clear_access_denied(&self, channel_id: &str) {
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.remove(channel_id);
        }
    }

    /// 作废某频道的关闭登记（反查证明它只是打不开、不是关闭）。
    fn forget_closed(&self, channel_id: &str) -> bool {
        self.lock().closed_channel_map.remove(channel_id).is_some()
    }

    /// 成员的小房间频道（未发现 / 已作废时为 `None`）。
    pub fn small_channel(&self, user_id: i64) -> Option<(String, String)> {
        self.lock()
            .small_channels
            .get(&user_id.to_string())
            .filter(|channel| !channel.channel_id.is_empty())
            .map(|channel| (channel.server_id.clone(), channel.channel_id.clone()))
    }

    /// 作废成员的小房间归属：清掉该频道运行态并放开 server 的发现间隔，让下一轮立刻重找。
    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        let removed = {
            let mut guard = self.lock();
            let removed = guard.small_channels.remove(&user_id.to_string());
            if let Some(channel) = &removed {
                clear_channel_runtime(&mut guard, &channel.channel_id);
            }
            removed
        };
        match removed {
            Some(channel) => {
                if let Ok(mut map) = self.small_discover_at.lock() {
                    map.remove(&channel.server_id);
                }
                self.persist();
                true
            }
            None => false,
        }
    }

    /// 重新发现成员的小房间并返回结果；`force = false` 走 server 级 30 分钟间隔。
    pub async fn refresh_small_channel(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        user_id: i64,
        force: bool,
    ) -> Result<Option<(String, String)>, String> {
        self.discover_small_channels(client, gate, device_id, token, Some(user_id), force)
            .await?;
        Ok(self.small_channel(user_id))
    }

    /// 主动发现小房间（门禁频道）：枚举 server 频道元数据，逐个 `room/info` 试探。
    ///
    /// 只枚举「一个 server 下只有一个关注成员」或频道自带 ownerId 的情况，多成员共用时不猜。
    pub async fn discover_small_channels(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        targets: Option<i64>,
        force: bool,
    ) -> Result<bool, String> {
        struct DiscoverEntry {
            server_id: String,
            owners: Vec<String>,
            target_owners: Vec<String>,
            main_channels: HashSet<String>,
        }
        let target_key = targets.map(|id| id.to_string());
        let grouped: Vec<DiscoverEntry> = {
            let guard = self.lock();
            let mut owners_by_server: HashMap<String, Vec<String>> = HashMap::new();
            for (user_id, channel) in &guard.channels {
                if channel.server_id.is_empty() || channel.channel_id.is_empty() {
                    continue;
                }
                owners_by_server
                    .entry(channel.server_id.clone())
                    .or_default()
                    .push(user_id.clone());
            }
            let mut by_server: Vec<DiscoverEntry> = Vec::new();
            let mut index: HashMap<String, usize> = HashMap::new();
            for (user_id, channel) in &guard.channels {
                if channel.server_id.is_empty() || channel.channel_id.is_empty() {
                    continue;
                }
                if let Some(target) = &target_key
                    && user_id != target
                {
                    continue;
                }
                let entry_index = match index.get(&channel.server_id) {
                    Some(index) => *index,
                    None => {
                        let owners = owners_by_server
                            .get(&channel.server_id)
                            .cloned()
                            .unwrap_or_default();
                        let mut main_channels = HashSet::new();
                        for owner in &owners {
                            if let Some(main) = guard
                                .channels
                                .get(owner)
                                .map(|item| item.channel_id.clone())
                                .filter(|channel_id| !channel_id.is_empty())
                            {
                                main_channels.insert(main);
                            }
                        }
                        let position = by_server.len();
                        index.insert(channel.server_id.clone(), position);
                        by_server.push(DiscoverEntry {
                            server_id: channel.server_id.clone(),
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
            by_server
        };

        let pending: Vec<DiscoverEntry> = grouped
            .into_iter()
            .filter(|entry| {
                if force {
                    return true;
                }
                !self
                    .small_discover_at
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&entry.server_id).copied())
                    .map(|at| at.elapsed().as_millis() as i64 <= SMALL_DISCOVER_TTL_MS)
                    .unwrap_or(false)
            })
            .collect();

        let mut dirty = false;
        for entry in pending {
            let DiscoverEntry {
                server_id,
                owners,
                target_owners,
                main_channels,
            } = entry;
            if let Ok(mut map) = self.small_discover_at.lock() {
                map.insert(server_id.clone(), Instant::now());
            }
            let detail = match room_read::server_detail(client, gate, device_id, token, &server_id)
                .await
            {
                Ok(detail) => detail,
                Err(err) => {
                    if let Ok(mut map) = self.small_discover_at.lock() {
                        map.remove(&server_id);
                    }
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    crate::app_log_line!(
                        "[unread] 小房间枚举失败（下轮重试）成员={} server={server_id}: {err}",
                        target_owners.join("+")
                    );
                    continue;
                }
            };
            let list = detail.channels;
            if list.is_empty() {
                crate::app_log_line!(
                    "[unread] 小房间枚举拿到空频道列表（server 可能不属于当前账号） {} {server_id}",
                    target_owners.join("+")
                );
                continue;
            }
            let mut found: HashMap<String, (String, Option<String>, Option<String>)> =
                HashMap::new();
            for candidate in &list {
                if candidate.channel_id.is_empty() || main_channels.contains(&candidate.channel_id)
                {
                    continue;
                }
                if !is_room_probe_candidate(candidate) {
                    continue;
                }
                let candidate_owner = candidate.owner_id.map(|id| id.to_string());
                if let Some(owner) = &candidate_owner
                    && !owners.contains(owner)
                {
                    continue;
                }
                if owners.len() > 1 && candidate_owner.is_none() {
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
                let candidate_name = (!candidate.channel_name.trim().is_empty())
                    .then(|| candidate.channel_name.trim().to_string());
                match room_read::room_channel_owner(
                    client,
                    gate,
                    device_id,
                    token,
                    &candidate.channel_id,
                )
                .await
                {
                    Ok(info) => {
                        if info.owner_id > 0 && info.owner_id.to_string() == owner_key {
                            found.insert(
                                owner_key,
                                (candidate.channel_id.clone(), None, candidate_name),
                            );
                            if found.len() >= target_owners.len() {
                                break;
                            }
                        }
                    }
                    Err(err) => {
                        if err.is_login_expired() {
                            return Err(err.to_string());
                        }
                        if let Some(room_gate) = err.small_room_gate() {
                            found.insert(
                                owner_key,
                                (
                                    candidate.channel_id.clone(),
                                    Some(room_gate.kind.as_str().to_string()),
                                    candidate_name,
                                ),
                            );
                            if found.len() >= target_owners.len() {
                                break;
                            }
                        }
                    }
                }
            }

            let list_ids: HashSet<&str> =
                list.iter().map(|item| item.channel_id.as_str()).collect();
            let mut invalidated = false;
            {
                let mut guard = self.lock();
                for (owner_key, (channel_id, gate_kind, ch_name)) in &found {
                    if let Some(name) = ch_name {
                        guard.channel_names.insert(channel_id.clone(), name.clone());
                    }
                    let existing = guard.small_channels.get(owner_key).cloned();
                    if let Some(existing_ref) = &existing
                        && existing_ref.channel_id == *channel_id
                    {
                        if existing_ref.gate != *gate_kind {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.gate = gate_kind.clone();
                            }
                            dirty = true;
                        }
                        continue;
                    }
                    let previous = existing
                        .map(|item| item.channel_id)
                        .filter(|channel_id| !channel_id.is_empty());
                    if let Some(previous) = previous {
                        clear_channel_runtime(&mut guard, &previous);
                        self.forget_channel_runtime(&previous);
                    }
                    guard.small_channels.insert(
                        owner_key.clone(),
                        StoredChannel {
                            server_id: server_id.clone(),
                            channel_id: channel_id.clone(),
                            resolved_at: now_millis(),
                            fail_count: None,
                            negative_source: None,
                            gate: gate_kind.clone(),
                        },
                    );
                    dirty = true;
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
                    if !stale.is_empty() && !list_ids.contains(stale.as_str()) {
                        guard.small_channels.remove(owner_key);
                        clear_channel_runtime(&mut guard, &stale);
                        dirty = true;
                        invalidated = true;
                    }
                }
            }
            if invalidated && let Ok(mut map) = self.small_discover_at.lock() {
                map.insert(server_id.clone(), Instant::now());
            }
        }
        if dirty {
            self.persist();
        }
        Ok(dirty)
    }

    /// 频道归属自愈：把预览里出现、归属表里没有的频道补上（大房间 / 小房间 / 关闭登记）。
    async fn heal_channel_owners(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        previews: &[RoomLastMessage],
        followed_ids: &[i64],
    ) -> Result<bool, String> {
        let now = now_millis();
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
        let mut to_resolve: Vec<String> = Vec::new();
        {
            let guard = self.lock();
            for preview in previews {
                let channel_id = preview.channel_id.trim();
                if channel_id.is_empty() || attributed.contains(channel_id) {
                    continue;
                }
                if to_resolve.iter().any(|item| item == channel_id) {
                    continue;
                }
                let closed_recently = guard
                    .closed_channel_map
                    .get(channel_id)
                    .map(|info| now - info.resolved_at <= EMPTY_TTL_MS)
                    .unwrap_or(false);
                if closed_recently {
                    continue;
                }
                match guard.room_owners.get(channel_id) {
                    None => to_resolve.push(channel_id.to_string()),
                    Some(info) => {
                        let negative = info.owner_id == 0;
                        if negative && now - info.resolved_at > EMPTY_TTL_MS {
                            to_resolve.push(channel_id.to_string());
                        }
                    }
                }
            }
            for (channel_id, info) in &guard.closed_channel_map {
                if to_resolve.iter().any(|item| item == channel_id) {
                    continue;
                }
                if now - info.resolved_at > EMPTY_TTL_MS {
                    to_resolve.push(channel_id.clone());
                }
            }
        }
        if to_resolve.is_empty() {
            return Ok(false);
        }
        let mut server_by_channel: HashMap<String, String> = HashMap::new();
        for preview in previews {
            if !preview.channel_id.is_empty() && !preview.server_id.is_empty() {
                server_by_channel.insert(preview.channel_id.clone(), preview.server_id.clone());
            }
        }
        {
            let guard = self.lock();
            for (channel_id, info) in &guard.closed_channel_map {
                if !info.server_id.is_empty() && !server_by_channel.contains_key(channel_id) {
                    server_by_channel.insert(channel_id.clone(), info.server_id.clone());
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
            match room_read::server_detail(client, gate, device_id, token, server_id).await {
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
                    crate::app_log_line!(
                        "[unread] 频道元数据拉取失败，自愈保持逐个探测 server={server_id}: {err}"
                    );
                }
            }
        }
        let mut dirty = false;
        if !non_room_channels.is_empty() {
            let mut guard = self.lock();
            let mut filtered = Vec::with_capacity(to_resolve.len());
            for channel_id in to_resolve {
                if non_room_channels.contains(&channel_id) {
                    guard.room_owners.insert(
                        channel_id.clone(),
                        RoomOwnerCache {
                            owner_id: 0,
                            resolved_at: now_millis(),
                        },
                    );
                    guard.closed_channel_map.remove(&channel_id);
                    dirty = true;
                } else {
                    filtered.push(channel_id);
                }
            }
            drop(guard);
            to_resolve = filtered;
        }
        for channel_id in to_resolve {
            let from_response = previews
                .iter()
                .find(|item| item.channel_id == channel_id)
                .map(|item| item.server_id.clone())
                .unwrap_or_default();
            match room_read::room_channel_owner(client, gate, device_id, token, &channel_id).await {
                Ok(info) => {
                    let mut guard = self.lock();
                    guard.closed_channel_map.remove(&channel_id);
                    guard.room_owners.insert(
                        channel_id.clone(),
                        RoomOwnerCache {
                            owner_id: info.owner_id,
                            resolved_at: now_millis(),
                        },
                    );
                    dirty = true;
                    if info.owner_id > 0 && followed_ids.contains(&info.owner_id) {
                        let owner_key = info.owner_id.to_string();
                        let needs = guard
                            .channels
                            .get(&owner_key)
                            .map(|channel| channel.channel_id.is_empty())
                            .unwrap_or(true);
                        if needs {
                            guard.channels.insert(
                                owner_key,
                                StoredChannel {
                                    server_id: if info.server_id.is_empty() {
                                        from_response.clone()
                                    } else {
                                        info.server_id
                                    },
                                    channel_id: channel_id.clone(),
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: None,
                                },
                            );
                        }
                    }
                }
                Err(err) => {
                    if err.is_login_expired() {
                        return Err(err.to_string());
                    }
                    if is_access_denied(&err) && self.forget_closed(&channel_id) {
                        dirty = true;
                    }
                    if err.small_room_gate().is_some() {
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
                                owner,
                                StoredChannel {
                                    server_id: from_response.clone(),
                                    channel_id: channel_id.clone(),
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: None,
                                },
                            );
                        } else {
                            guard.room_owners.insert(
                                channel_id.clone(),
                                RoomOwnerCache {
                                    owner_id: 0,
                                    resolved_at: now_millis(),
                                },
                            );
                        }
                        dirty = true;
                    } else if err.message.contains("关闭") {
                        let mut guard = self.lock();
                        if !from_response.is_empty() {
                            guard.closed_channel_map.insert(
                                channel_id.clone(),
                                ClosedChannel {
                                    server_id: from_response.clone(),
                                    resolved_at: now_millis(),
                                },
                            );
                            dirty = true;
                        }
                    } else if err.message.contains("频道不存在") {
                        let mut guard = self.lock();
                        guard.closed_channel_map.remove(&channel_id);
                        guard.room_owners.insert(
                            channel_id.clone(),
                            RoomOwnerCache {
                                owner_id: 0,
                                resolved_at: now_millis(),
                            },
                        );
                        dirty = true;
                    } else {
                        crate::app_log_line!(
                            "[unread] 频道归属反查失败（下轮重试）{channel_id}: {err}"
                        );
                    }
                }
            }
        }
        if dirty {
            self.persist();
        }
        Ok(dirty)
    }

    /// 一轮检测；返回快照是否变化。`followed_loaded = false` 时跳过差集清理，
    /// 避免关注列表拉取失败误清缓存与水位。
    #[allow(clippy::too_many_arguments)]
    async fn tick(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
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
        self.tick_inner(
            client,
            gate,
            device_id,
            token,
            followed_ids,
            followed_loaded,
            blocked_ids,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn tick_inner(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        const RESOLVE_FAIL_LIMIT: u32 = 3;
        let blocked: HashSet<i64> = blocked_ids.iter().copied().collect();
        let targets: Vec<i64> = followed_ids
            .iter()
            .copied()
            .filter(|id| !blocked.contains(id))
            .collect();
        let target_keys: HashSet<String> = targets.iter().map(i64::to_string).collect();

        let mut changed = false;
        let mut dirty = false;

        // 0) 剔除已取关或已屏蔽成员（仅在权威列表载入时执行）。
        if followed_loaded {
            let (pruned_changed, pruned_dirty) = self.prune_unfollowed(&target_keys);
            changed |= pruned_changed;
            dirty |= pruned_dirty;
        }

        // 1) 确保关注成员的频道已解析。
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
                            EMPTY_TTL_MS
                        };
                        !(channel.resolved_at > 0 && now - channel.resolved_at < ttl)
                    })
                    .unwrap_or(true)
            })
            .collect();
        if !missing.is_empty() {
            let candidates = match room_read::star_server_map(client, gate, device_id, token).await
            {
                Ok(map) if !map.is_empty() => {
                    let mut candidates = Vec::new();
                    for user_id in &missing {
                        if map.contains_key(&user_id.to_string()) {
                            candidates.push(*user_id);
                        } else {
                            let key = user_id.to_string();
                            let needs = self
                                .lock()
                                .channels
                                .get(&key)
                                .map(|channel| channel.channel_id.is_empty())
                                .unwrap_or(true);
                            if needs {
                                let mut guard = self.lock();
                                guard.channels.insert(
                                    key,
                                    StoredChannel {
                                        server_id: String::new(),
                                        channel_id: String::new(),
                                        resolved_at: now_millis(),
                                        fail_count: None,
                                        negative_source: Some("star-map".to_string()),
                                        gate: None,
                                    },
                                );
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
                    crate::app_log_line!(
                        "[unread] 获取关注成员房间映射失败，回退逐成员解析: {err}"
                    );
                    missing
                }
            };
            for user_id in candidates {
                let already_resolved = self
                    .lock()
                    .channels
                    .get(&user_id.to_string())
                    .map(|channel| !channel.channel_id.is_empty())
                    .unwrap_or(false);
                if already_resolved {
                    continue;
                }
                let key = user_id.to_string();
                match room_read::room_channel(client, gate, device_id, token, user_id).await {
                    Ok(channel) => {
                        let already_resolved = self
                            .lock()
                            .channels
                            .get(&key)
                            .map(|entry| !entry.channel_id.is_empty())
                            .unwrap_or(false);
                        if already_resolved {
                            continue;
                        }
                        let mut guard = self.lock();
                        let _ = guard.channels.insert(
                            key,
                            StoredChannel {
                                server_id: channel.server_id,
                                channel_id: channel.channel_id,
                                resolved_at: now_millis(),
                                fail_count: None,
                                negative_source: None,
                                gate: None,
                            },
                        );
                        dirty = true;
                    }
                    Err(err) => {
                        if err.contains("登录已过期") || err.contains("登录状态已变更")
                        {
                            return Err(err);
                        }
                        crate::app_log_line!(
                            "[unread] 频道解析失败（下轮再试）user={user_id}: {err}"
                        );
                        let mut guard = self.lock();
                        match guard.channels.get_mut(&key) {
                            Some(entry) => {
                                let count = entry.fail_count.unwrap_or(0) + 1;
                                entry.fail_count = Some(count);
                                entry.negative_source = None;
                                if count >= RESOLVE_FAIL_LIMIT {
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
                                    },
                                );
                                dirty = true;
                            }
                        }
                    }
                }
            }
        }

        // 2) 归属表（覆盖大房间与小房间）：channelId → (userId, serverId)；server 去重列表。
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

        // 3) 批量预览：谁有新消息（只作触发，不参与计数）。
        let previews =
            room_read::room_last_messages(client, gate, device_id, token, &server_ids).await?;
        let mut pending: Vec<ProbeCandidate> = Vec::new();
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
                if !owner.contains_key(&item.channel_id) {
                    continue;
                }
                let server_id = if !item.server_id.is_empty() {
                    item.server_id.clone()
                } else {
                    server_of.get(&item.channel_id).cloned().unwrap_or_default()
                };
                if server_id.is_empty() {
                    continue;
                }
                let needs_align = guard.pending_align.contains(&item.channel_id);
                match guard.seen_keys.get(&item.channel_id) {
                    Some(seen) if seen == &item.msg_key && !needs_align => {}
                    _ => pending.push(ProbeCandidate {
                        channel_id: item.channel_id.clone(),
                        server_id,
                        preview_key: item.msg_key.clone(),
                        preview_time: item.msg_time,
                    }),
                }
            }
        }

        // 4) 补探：挂起水位对齐或久未探测的未读频道重算一次。
        {
            let fresh_probes: HashSet<String> = self
                .probe_at
                .lock()
                .ok()
                .map(|map| {
                    map.iter()
                        .filter(|(_, at)| {
                            at.elapsed() < Duration::from_millis(STALE_UNREAD_PROBE_MS as u64)
                        })
                        .map(|(channel_id, _)| channel_id.clone())
                        .collect()
                })
                .unwrap_or_default();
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
                if entry.count <= 0
                    || pending.iter().any(|item| item.channel_id == *channel_id)
                    || fresh_probes.contains(channel_id)
                {
                    continue;
                }
                if let Some(server_id) = server_of.get(channel_id) {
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

        // 4.5) 归属自愈：把预览里出现但归属表没有的频道补上（大房间 / 小房间 / 关闭登记）。
        match self
            .heal_channel_owners(client, gate, device_id, token, &previews, followed_ids)
            .await
        {
            Ok(healed) => changed |= healed,
            Err(err) => {
                if err.contains("登录已过期") || err.contains("登录状态已变更") {
                    return Err(err);
                }
                crate::app_log_line!("[unread] 频道归属自愈失败（下一轮再试）: {err}");
            }
        }

        // 4.6) 定期复核：成员换房后校正旧频道缓存。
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
            match room_read::room_channel(client, gate, device_id, token, user_id_num).await {
                Ok(fresh) => {
                    if self.reconcile_channel(user_id_num, &fresh.server_id, &fresh.channel_id) {
                        changed = true;
                        dirty = true;
                    }
                }
                Err(err) => {
                    if err.contains("登录已过期") {
                        return Err(err);
                    }
                    crate::app_log_line!(
                        "[unread] 频道归属定期复核失败（按 TTL 再试）user={user_id}: {err}"
                    );
                }
            }
            let mut guard = self.lock();
            if let Some(entry) = guard.channels.get_mut(&user_id)
                && entry.channel_id == channel.channel_id
            {
                entry.resolved_at = now_millis();
            }
        }

        // 5) 计数：首轮 60 个（按预览时间从新到旧），常态 12 个（最久未探测优先）。
        // 暂无权限的频道先排掉：探测必然失败，冷却期内白花一轮接口预算。
        pending.retain(|item| !self.access_denied(&item.channel_id));
        let round = self.probe_round.load(Ordering::Relaxed);
        let boot_round = round == 0;
        // 小房间降频：非小房间轮次把已探过的小房间摘掉（不推进 seen_key，留给下轮）。
        // 从没探过（刚发现）或水位对齐挂起的小房间不降频：它们要尽快锚定 / 补对齐。
        if !round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) {
            let (small_ids, align_pending): (HashSet<String>, std::collections::BTreeSet<String>) = {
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
                    .ok()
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
        if boot_round {
            pending.sort_by_key(|item| std::cmp::Reverse(item.preview_time));
        } else {
            let elapsed: HashMap<String, u128> = self
                .probe_at
                .lock()
                .ok()
                .map(|map| {
                    map.iter()
                        .map(|(channel_id, at)| (channel_id.clone(), at.elapsed().as_millis()))
                        .collect()
                })
                .unwrap_or_default();
            pending.sort_by(|left, right| {
                let left_at = elapsed.get(&left.channel_id).copied().unwrap_or(u128::MAX);
                let right_at = elapsed.get(&right.channel_id).copied().unwrap_or(u128::MAX);
                right_at.cmp(&left_at)
            });
        }
        pending.truncate(probe_limit);
        let main_probe_count = pending.len();
        let (probe_changed, probe_dirty) = self
            .probe_candidates(client, gate, device_id, token, &pending)
            .await?;
        changed |= probe_changed;
        dirty |= probe_dirty;

        // 首轮收尾：本轮才解析出来、预览里还没有条目的频道也锚定一次。
        if boot_round && main_probe_count < BOOT_MAX_MESSAGE_PROBES {
            let known: HashSet<String> = owner.keys().cloned().collect();
            let tail_budget = BOOT_MAX_MESSAGE_PROBES.saturating_sub(main_probe_count);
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
                    .take(tail_budget)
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
                    .probe_candidates(client, gate, device_id, token, &tail)
                    .await?;
                changed |= tail_changed;
                dirty |= tail_dirty;
            }
        }
        if changed || previews_changed || dirty {
            self.persist();
        }
        Ok(changed || previews_changed)
    }

    /// 拉取一组频道的消息列表并写回计数；被名额挤掉的不推进触发锚。
    ///
    /// 按 3 路并发请求（对齐 v0.2.7），结果仍按候选顺序逐个落账；单路失败只影响自己。
    async fn probe_candidates(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        candidates: &[ProbeCandidate],
    ) -> Result<(bool, bool), String> {
        let mut changed = false;
        let mut dirty = false;
        for chunk in candidates.chunks(PROBE_CONCURRENCY) {
            let epochs: Vec<u64> = chunk
                .iter()
                .map(|candidate| self.current_epoch(&candidate.channel_id))
                .collect();
            let results: Vec<ProbeCallResult> = match chunk {
                [a] => vec![probe_request(client, gate, device_id, token, a).await],
                [a, b] => {
                    let (left, right) = tokio::join!(
                        probe_request(client, gate, device_id, token, a),
                        probe_request(client, gate, device_id, token, b),
                    );
                    vec![left, right]
                }
                _ => {
                    let (first, second, third) = tokio::join!(
                        probe_request(client, gate, device_id, token, &chunk[0]),
                        probe_request(client, gate, device_id, token, &chunk[1]),
                        probe_request(client, gate, device_id, token, &chunk[2]),
                    );
                    vec![first, second, third]
                }
            };
            for ((candidate, result), epoch) in chunk.iter().zip(results).zip(epochs) {
                match result {
                    Ok(Ok(page)) => {
                        // 探测在途期间发生过 mark_read：本轮结果基于旧水位，放弃写回。
                        if self.current_epoch(&candidate.channel_id) == epoch {
                            changed |= self.apply_probe(&candidate.channel_id, &page.messages);
                            if !candidate.preview_key.is_empty() {
                                let mut guard = self.lock();
                                if guard.seen_keys.get(&candidate.channel_id)
                                    != Some(&candidate.preview_key)
                                {
                                    guard.seen_keys.insert(
                                        candidate.channel_id.clone(),
                                        candidate.preview_key.clone(),
                                    );
                                    dirty = true;
                                }
                            }
                        }
                        self.clear_channel_failure(&candidate.channel_id);
                        self.clear_access_denied(&candidate.channel_id);
                    }
                    Ok(Err(err)) => {
                        if err.contains("登录已过期") || err.contains("登录状态已变更")
                        {
                            return Err(err);
                        }
                        if err.contains("频道不存在") || err.contains("已关闭") {
                            self.note_channel_failure(&candidate.channel_id);
                            dirty = true;
                        }
                        // 暂无权限 / 门禁拒绝：频道还活着，拉长重试间隔，别每轮都打。
                        if err.contains("暂无权限")
                            || err.contains("无权限")
                            || err.contains("没有权限")
                        {
                            self.note_access_denied(&candidate.channel_id);
                        }
                        crate::app_log_line!(
                            "[unread] 频道 {} 探测失败（下一轮再试）: {err}",
                            candidate.channel_id
                        );
                    }
                    Err(_) => {
                        crate::app_log_line!("[unread] 频道 {} 探测超时", candidate.channel_id);
                    }
                }
                if let Ok(mut map) = self.probe_at.lock() {
                    map.insert(candidate.channel_id.clone(), Instant::now());
                }
                {
                    let mut guard = self.lock();
                    guard
                        .last_probe_at
                        .insert(candidate.channel_id.clone(), now_millis());
                }
            }
        }
        Ok((changed, dirty))
    }

    /// 应用一次探测结果：数出比水位更新的条数并写入未读。
    fn apply_probe(&self, channel_id: &str, messages: &[RoomMessage]) -> bool {
        let countable: Vec<&RoomMessage> = messages
            .iter()
            .filter(|message| message.user_id != OFFICIAL_POCKET_USER_ID)
            .collect();
        let mut guard = self.lock();
        let was_pending_align = guard.pending_align.remove(channel_id);
        if (was_pending_align || !guard.read_marks.contains_key(channel_id))
            && let Some(newest) = countable.first()
        {
            let candidate = ReadMark {
                msg_time: newest.msg_time_ms,
                msg_id_server: newest.msg_id_server.clone(),
            };
            let existing = guard.read_marks.get(channel_id).cloned();
            if let Some(merged) = pick_newer_mark(existing, Some(candidate)) {
                guard.read_marks.insert(channel_id.to_string(), merged);
            }
        }
        let mark = guard
            .read_marks
            .get(channel_id)
            .cloned()
            .unwrap_or_default();
        let (mut count, mut latest_time) = count_newer(&countable, &mark);
        if let Some(pushed) = guard.pushed_marks.get(channel_id).cloned() {
            let caught_up = latest_time >= pushed.msg_time
                || (!pushed.msg_id_server.is_empty()
                    && countable
                        .iter()
                        .any(|msg| msg.msg_id_server == pushed.msg_id_server));
            if caught_up || now_millis().saturating_sub(pushed.msg_time) > PUSH_HTTP_GRACE_MS {
                guard.pushed_marks.remove(channel_id);
            } else if let Some(prev) = guard.unread_channels.get(channel_id) {
                count = count.max(prev.count);
                latest_time = latest_time.max(prev.latest_time);
            }
        }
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

    fn clear_channel_failure(&self, channel_id: &str) -> bool {
        let mut guard = self.lock();
        let mut touched = false;
        for channel in guard.channels.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        for channel in guard.small_channels.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        touched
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
        clear_channel_runtime(&mut guard, &channel.channel_id);
        guard.channels.insert(
            user_id,
            StoredChannel {
                server_id: String::new(),
                channel_id: String::new(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,
            },
        );
        true
    }

    fn reconcile_channel(&self, user_id: i64, server_id: &str, channel_id: &str) -> bool {
        let server_id = server_id.trim();
        let channel_id = channel_id.trim();
        let mut guard = self.lock();
        let key = user_id.to_string();
        let Some(stored) = guard.channels.get(&key).cloned() else {
            return false;
        };
        if server_id.is_empty() || channel_id.is_empty() {
            if stored.channel_id.is_empty() {
                return false;
            }
            clear_channel_runtime(&mut guard, &stored.channel_id);
            guard.channels.insert(
                key,
                StoredChannel {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: now_millis(),
                    fail_count: None,
                    negative_source: None,
                    gate: None,
                },
            );
            return true;
        }
        if stored.channel_id == channel_id && stored.server_id == server_id {
            return false;
        }
        if !stored.channel_id.is_empty() {
            clear_channel_runtime(&mut guard, &stored.channel_id);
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
            },
        );
        true
    }

    /// 标记已读：返回**清零前**的旧水位（供渲染层画未读分割线）。
    #[allow(clippy::too_many_arguments)]
    async fn mark_read(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        user_id: i64,
        target: &str,
    ) -> Result<Option<ReadMark>, String> {
        let channel = {
            let guard = self.lock();
            let entry = if target == "small" {
                guard.small_channels.get(&user_id.to_string())
            } else {
                guard.channels.get(&user_id.to_string())
            };
            entry
                .filter(|channel| !channel.channel_id.is_empty())
                .cloned()
        };
        let Some(channel) = channel else {
            return Ok(None);
        };
        // 先递增世代号：在途探测回包落地后必须作废，否则刚标完的角标又会复活。
        let epoch = if let Ok(mut map) = self.mark_epoch.lock() {
            let entry = map.entry(channel.channel_id.clone()).or_insert(0);
            *entry += 1;
            *entry
        } else {
            0
        };
        let previous = {
            let guard = self.lock();
            guard
                .read_marks
                .get(&channel.channel_id)
                .cloned()
                .map(|mark| ReadMark {
                    msg_time: mark.msg_time,
                    msg_id_server: if mark.msg_id_server == "0" {
                        String::new()
                    } else {
                        mark.msg_id_server
                    },
                })
        };
        let kind = if target == "small" { "small" } else { "room" };
        let viewed_mark = self.take_viewed_mark(user_id, kind, &channel.channel_id);
        let had_unread = {
            let mut guard = self.lock();
            let had = guard
                .unread_channels
                .get(&channel.channel_id)
                .map(|entry| entry.count > 0)
                .unwrap_or(false)
                || viewed_mark.is_some();
            guard.unread_channels.remove(&channel.channel_id);
            let pushed_mark = guard.pushed_marks.remove(&channel.channel_id);
            let existing_mark = guard.read_marks.get(&channel.channel_id).cloned();
            if let Some(best) =
                pick_newer_mark(pick_newer_mark(existing_mark, pushed_mark), viewed_mark)
            {
                guard.read_marks.insert(channel.channel_id.clone(), best);
            }
            had
        };
        self.persist();
        if !had_unread {
            return Ok(previous);
        }
        // 把水位推到当下：拉一页最新消息，与本地已推进的推送/观看水位取最大，避免旧 HTTP 页倒退水位。
        match room_read::room_messages(
            client,
            gate,
            device_id,
            token,
            &channel.channel_id,
            &channel.server_id,
            "homeowner",
            0,
        )
        .await
        {
            Ok(page) => {
                if !self.active.load(Ordering::Acquire)
                    || self.current_epoch(&channel.channel_id) != epoch
                {
                    return Ok(previous);
                }
                let http_mark = match page.messages.first() {
                    Some(message) => ReadMark {
                        msg_time: message.msg_time_ms,
                        msg_id_server: message.msg_id_server.clone(),
                    },
                    None => ReadMark {
                        msg_time: now_millis(),
                        msg_id_server: String::new(),
                    },
                };
                {
                    let mut guard = self.lock();
                    if !self.active.load(Ordering::Acquire)
                        || self.current_epoch(&channel.channel_id) != epoch
                    {
                        return Ok(previous);
                    }
                    let existing = guard.read_marks.get(&channel.channel_id).cloned();
                    if let Some(merged) = pick_newer_mark(existing, Some(http_mark)) {
                        guard.read_marks.insert(channel.channel_id.clone(), merged);
                    }
                    guard.pending_align.remove(&channel.channel_id);
                }
                self.persist();
            }
            Err(err) => {
                if !self.active.load(Ordering::Acquire)
                    || self.current_epoch(&channel.channel_id) != epoch
                {
                    return Ok(previous);
                }
                // 对齐失败挂起：下一轮检测先对齐水位再计数，免得刚读过的消息被当成未读复活。
                {
                    let mut guard = self.lock();
                    guard.pending_align.insert(channel.channel_id.clone());
                }
                self.persist();
                crate::app_log_line!(
                    "[unread] 已读水位对齐失败（挂起，下一轮重试）channel={}: {err}",
                    channel.channel_id
                );
            }
        }
        Ok(previous)
    }

    /// 一键清空当前账号所有房间未读，并逐频道对齐已读水位（失败挂起下一轮补对齐）。
    pub async fn mark_all_read(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
    ) -> Result<MarkAllReadResult, String> {
        // 先结算当前正在观看房间的暂存缓冲，避免一键已读 2 秒后被 viewing.pending 刷回角标。
        let viewed_pending = self.take_any_viewed_mark();
        let (rooms, targets) = {
            let mut guard = self.lock();
            let mut channels_by_id: HashMap<String, StoredChannel> = HashMap::new();
            for channel in guard.channels.values().chain(guard.small_channels.values()) {
                if !channel.channel_id.is_empty() {
                    channels_by_id.insert(channel.channel_id.clone(), channel.clone());
                }
            }
            let mut target_ids: HashSet<String> = guard
                .unread_channels
                .iter()
                .filter(|(_, entry)| entry.count > 0)
                .map(|(channel_id, _)| channel_id.clone())
                .collect();
            if let Some((ref channel_id, _)) = viewed_pending {
                target_ids.insert(channel_id.clone());
            }
            let targets: Vec<(String, Option<StoredChannel>)> = target_ids
                .into_iter()
                .map(|channel_id| {
                    let ch = channels_by_id.get(&channel_id).cloned();
                    (channel_id, ch)
                })
                .collect();
            if targets.is_empty() {
                return Ok(MarkAllReadResult::default());
            }
            let mut rooms = aggregate(&guard)
                .values()
                .filter(|entry| entry.count > 0)
                .count();
            if rooms == 0 && viewed_pending.is_some() {
                rooms = 1;
            }
            for (channel_id, _) in &targets {
                guard.unread_channels.remove(channel_id);
                let pushed_mark = guard.pushed_marks.remove(channel_id);
                let existing_mark = guard.read_marks.get(channel_id).cloned();
                let viewed_mark = viewed_pending
                    .as_ref()
                    .filter(|(cid, _)| cid == channel_id)
                    .map(|(_, mark)| mark.clone());
                if let Some(best) =
                    pick_newer_mark(pick_newer_mark(existing_mark, pushed_mark), viewed_mark)
                {
                    guard.read_marks.insert(channel_id.clone(), best);
                }
            }
            (rooms, targets)
        };
        let channels = targets.len();
        let mut epochs = HashMap::with_capacity(targets.len());
        if let Ok(mut map) = self.mark_epoch.lock() {
            for (channel_id, _) in &targets {
                let entry = map.entry(channel_id.clone()).or_insert(0);
                *entry += 1;
                epochs.insert(channel_id.clone(), *entry);
            }
        }
        self.persist();
        for (channel_id, channel) in targets {
            if !self.active.load(Ordering::Acquire) {
                break;
            }
            let expected_epoch = epochs.get(&channel_id).copied().unwrap_or(0);
            let Some(channel) = channel else {
                if self.current_epoch(&channel_id) == expected_epoch {
                    self.lock().pending_align.insert(channel_id);
                    self.persist();
                }
                continue;
            };
            match room_read::room_messages(
                client,
                gate,
                device_id,
                token,
                &channel.channel_id,
                &channel.server_id,
                "homeowner",
                0,
            )
            .await
            {
                Ok(page) => {
                    if !self.active.load(Ordering::Acquire)
                        || self.current_epoch(&channel.channel_id) != expected_epoch
                    {
                        continue;
                    }
                    let http_mark = match page.messages.first() {
                        Some(message) => ReadMark {
                            msg_time: message.msg_time_ms,
                            msg_id_server: message.msg_id_server.clone(),
                        },
                        None => ReadMark {
                            msg_time: now_millis(),
                            msg_id_server: String::new(),
                        },
                    };
                    {
                        let mut guard = self.lock();
                        if !self.active.load(Ordering::Acquire)
                            || self.current_epoch(&channel.channel_id) != expected_epoch
                        {
                            continue;
                        }
                        let existing = guard.read_marks.get(&channel.channel_id).cloned();
                        if let Some(merged) = pick_newer_mark(existing, Some(http_mark)) {
                            guard.read_marks.insert(channel.channel_id.clone(), merged);
                        }
                        guard.seen_keys.remove(&channel.channel_id);
                        guard.pending_align.remove(&channel.channel_id);
                    }
                    self.persist();
                }
                Err(err) => {
                    if !self.active.load(Ordering::Acquire)
                        || self.current_epoch(&channel.channel_id) != expected_epoch
                    {
                        continue;
                    }
                    {
                        let mut guard = self.lock();
                        guard.pending_align.insert(channel.channel_id.clone());
                    }
                    self.persist();
                    crate::app_log_line!(
                        "[unread] 一键已读后对齐水位失败（下一轮补对齐）channel={}: {err}",
                        channel.channel_id
                    );
                }
            }
        }
        Ok(MarkAllReadResult { rooms, channels })
    }
}

fn clear_channel_runtime(state: &mut StoredUnread, channel_id: &str) {
    state.unread_channels.remove(channel_id);
    state.read_marks.remove(channel_id);
    state.pushed_marks.remove(channel_id);
    state.seen_keys.remove(channel_id);
    state.pending_align.remove(channel_id);
    state.last_probe_at.remove(channel_id);
}

impl UnreadTracker {
    fn set_active_identity(&self, identity: &str) {
        let trimmed = identity.trim().to_string();
        let changed = {
            let mut guard = self
                .identity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let was_different = !guard.is_empty() && !trimmed.is_empty() && *guard != trimmed;
            *guard = trimmed;
            was_different
        };
        if changed {
            self.clear_account_unread();
        }
    }

    fn set_room_alerts(&self, user_id: i64, prefs: PocketRoomAlerts) -> Result<(), String> {
        if user_id <= 0 {
            return Err("提醒设置无效".to_string());
        }
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if identity.is_empty() {
            return Err("请先登录口袋48账号".to_string());
        }
        let keep = prefs.room || prefs.live || prefs.small == Some(true);
        {
            let mut guard = self.lock();
            if prefs.small == Some(true) {
                let already_enabled = guard
                    .alerts_by_user_id
                    .get(&identity)
                    .and_then(|group| group.get(&user_id.to_string()))
                    .is_some_and(|old| old.small == Some(true));
                if !already_enabled
                    && !guard
                        .small_channels
                        .get(&user_id.to_string())
                        .is_some_and(|ch| small_channel_alert_ready(&guard, ch))
                {
                    return Err("请先解锁该成员的小房间".to_string());
                }
            }
            if keep {
                guard
                    .alerts_by_user_id
                    .entry(identity.clone())
                    .or_default()
                    .insert(user_id.to_string(), prefs);
            } else if let Some(group) = guard.alerts_by_user_id.get_mut(&identity) {
                group.remove(&user_id.to_string());
                if group.is_empty() {
                    guard.alerts_by_user_id.remove(&identity);
                }
            }
        }
        self.persist();
        Ok(())
    }

    fn room_alert_preferences(&self, user_id: i64) -> Option<PocketRoomAlerts> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        self.lock()
            .alerts_by_user_id
            .get(&identity)
            .and_then(|group| group.get(&user_id.to_string()))
            .cloned()
    }

    fn small_alert_channel(&self, user_id: i64) -> Option<(String, String)> {
        let guard = self.lock();
        let channel = guard.small_channels.get(&user_id.to_string())?;
        small_channel_alert_ready(&guard, channel)
            .then(|| (channel.server_id.clone(), channel.channel_id.clone()))
    }

    fn room_alert_members(&self) -> Vec<PocketRoomAlertMember> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let Some(alerts) = guard.alerts_by_user_id.get(&identity) else {
            return Vec::new();
        };
        alerts
            .iter()
            .filter(|(_, prefs)| prefs.room || prefs.live || prefs.small == Some(true))
            .filter_map(|(key, _)| {
                let user_id = key.parse::<i64>().ok()?;
                let small_unlocked = guard
                    .small_channels
                    .get(key)
                    .is_some_and(|ch| small_channel_alert_ready(&guard, ch));
                Some(PocketRoomAlertMember {
                    user_id,
                    name: String::new(),
                    small_unlocked,
                })
            })
            .collect()
    }

    fn live_alert_user_ids(&self) -> Vec<i64> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let mut ids: Vec<i64> = guard
            .alerts_by_user_id
            .get(&identity)
            .into_iter()
            .flat_map(|alerts| alerts.iter())
            .filter(|(_, prefs)| prefs.live)
            .filter_map(|(key, _)| key.parse::<i64>().ok())
            .collect();
        ids.sort_unstable();
        ids
    }

    fn push_targets(&self) -> Vec<RoomAlertTarget> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let prefs = guard.alerts_by_user_id.get(&identity);
        let mut targets = Vec::new();
        for (key, channel) in &guard.channels {
            let Ok(user_id) = key.parse::<i64>() else {
                continue;
            };
            if channel.channel_id.is_empty()
                || channel.server_id.is_empty()
                || guard.closed_channel_map.contains_key(&channel.channel_id)
            {
                continue;
            }
            targets.push(RoomAlertTarget {
                user_id,
                kind: "room",
                server_id: channel.server_id.clone(),
                channel_id: channel.channel_id.clone(),
                channel_name: guard
                    .channel_names
                    .get(&channel.channel_id)
                    .cloned()
                    .unwrap_or_default(),
                notify_message: prefs
                    .and_then(|group| group.get(key))
                    .is_some_and(|item| item.room),
            });
        }
        for (key, channel) in &guard.small_channels {
            let Ok(user_id) = key.parse::<i64>() else {
                continue;
            };
            if !small_channel_alert_ready(&guard, channel) {
                continue;
            }
            targets.push(RoomAlertTarget {
                user_id,
                kind: "small",
                server_id: channel.server_id.clone(),
                channel_id: channel.channel_id.clone(),
                channel_name: guard
                    .channel_names
                    .get(&channel.channel_id)
                    .cloned()
                    .unwrap_or_default(),
                notify_message: prefs
                    .and_then(|group| group.get(key))
                    .is_some_and(|item| item.small == Some(true)),
            });
        }
        targets.sort_by(|a, b| {
            b.notify_message
                .cmp(&a.notify_message)
                .then_with(|| a.key().cmp(&b.key()))
        });
        targets
    }

    fn remember_channel_name(&self, channel_id: &str, name: &str) -> bool {
        let channel_id = channel_id.trim();
        let name = name.trim();
        if channel_id.is_empty() || name.is_empty() {
            return false;
        }
        let changed = {
            let mut guard = self.lock();
            if guard.channel_names.get(channel_id).map(String::as_str) == Some(name) {
                false
            } else {
                guard
                    .channel_names
                    .insert(channel_id.to_string(), name.to_string());
                true
            }
        };
        if changed {
            self.persist();
        }
        changed
    }

    fn sync_small_channel_state(
        &self,
        user_id: Option<i64>,
        server_id: &str,
        channel_id: &str,
        channel_name: &str,
        gate: Option<&str>,
        closed: Option<bool>,
    ) {
        let channel_id = channel_id.trim();
        if channel_id.is_empty() {
            return;
        }
        let mut dirty = false;
        {
            let mut guard = self.lock();
            if !channel_name.trim().is_empty() {
                let name = channel_name.trim().to_string();
                if guard.channel_names.get(channel_id) != Some(&name) {
                    guard.channel_names.insert(channel_id.to_string(), name);
                    dirty = true;
                }
            }
            if let Some(is_closed) = closed
                && guard.small_channel_closed.get(channel_id).copied() != Some(is_closed)
            {
                guard
                    .small_channel_closed
                    .insert(channel_id.to_string(), is_closed);
                dirty = true;
            }
            let gate_val = gate.filter(|g| !g.is_empty()).map(str::to_string);
            let mut matched = false;
            for entry in guard.small_channels.values_mut() {
                if entry.channel_id == channel_id {
                    matched = true;
                    if entry.gate != gate_val {
                        entry.gate = gate_val.clone();
                        dirty = true;
                    }
                    if !server_id.trim().is_empty() && entry.server_id.is_empty() {
                        entry.server_id = server_id.trim().to_string();
                        dirty = true;
                    }
                }
            }
            if !matched
                && let Some(uid) = user_id.filter(|id| *id > 0)
                && !server_id.trim().is_empty()
            {
                let key = uid.to_string();
                let is_main = guard
                    .channels
                    .get(&key)
                    .is_some_and(|ch| ch.channel_id == channel_id);
                if !is_main {
                    guard.small_channels.insert(
                        key,
                        StoredChannel {
                            server_id: server_id.trim().to_string(),
                            channel_id: channel_id.to_string(),
                            resolved_at: now_millis(),
                            fail_count: None,
                            negative_source: None,
                            gate: gate_val,
                        },
                    );
                    dirty = true;
                }
            }
        }
        if dirty {
            self.persist();
        }
    }

    fn record_push_message(
        &self,
        channel_id: &str,
        sender_user_id: i64,
        msg_id_server: &str,
        msg_id_client: &str,
        raw_time: i64,
    ) -> PushRecordOutcome {
        if channel_id.is_empty()
            || sender_user_id <= 0
            || sender_user_id.to_string() == OFFICIAL_POCKET_USER_ID
        {
            return PushRecordOutcome::Ignored;
        }
        let now = now_millis();
        let Some(msg_time) = normalize_fresh_timestamp(raw_time, now) else {
            return PushRecordOutcome::Ignored;
        };
        let msg_id_server = match msg_id_server.trim() {
            "0" => "",
            id => id,
        };
        let msg_id_client = match msg_id_client.trim() {
            "0" => "",
            id => id,
        };
        if msg_id_server.is_empty() && msg_id_client.is_empty() {
            return PushRecordOutcome::Ignored;
        }
        let sender_key = sender_user_id.to_string();
        let ids: Vec<String> = [("s", msg_id_server), ("c", msg_id_client)]
            .into_iter()
            .filter(|(_, id)| !id.is_empty())
            .map(|(kind, id)| format!("{channel_id}:{kind}:{id}"))
            .collect();
        let kind = {
            let guard = self.lock();
            let big = guard.channels.get(&sender_key).is_some_and(|channel| {
                channel.channel_id == channel_id
                    && !guard.closed_channel_map.contains_key(channel_id)
            });
            let small = guard
                .small_channels
                .get(&sender_key)
                .is_some_and(|channel| {
                    channel.channel_id == channel_id && small_channel_alert_ready(&guard, channel)
                });
            if big {
                "room"
            } else if small {
                "small"
            } else {
                return PushRecordOutcome::Ignored;
            }
        };
        {
            let Ok(mut seen) = self.push_seen.lock() else {
                return PushRecordOutcome::Ignored;
            };
            if ids.iter().any(|id| seen.contains(id)) {
                return PushRecordOutcome::Ignored;
            }
            for id in &ids {
                seen.insert(id.clone());
            }
        }
        let pushed = ReadMark {
            msg_time,
            msg_id_server: msg_id_server.to_string(),
        };
        {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(room) = viewing.as_mut()
                && room.user_id == sender_user_id
                && room.kind == kind
            {
                let entry = room.pending.get_or_insert_with(|| PendingViewedMessage {
                    channel_id: channel_id.to_string(),
                    mark: pushed.clone(),
                    count: 0,
                });
                if entry.channel_id != channel_id {
                    *entry = PendingViewedMessage {
                        channel_id: channel_id.to_string(),
                        mark: pushed.clone(),
                        count: 0,
                    };
                }
                entry.count = (entry.count + 1).min(room_read::ROOM_MESSAGE_LIMIT);
                if pushed.msg_time > entry.mark.msg_time
                    || (pushed.msg_time == entry.mark.msg_time
                        && pushed.msg_id_server > entry.mark.msg_id_server)
                {
                    entry.mark = pushed;
                }
                if let Ok(mut epochs) = self.mark_epoch.lock() {
                    *epochs.entry(channel_id.to_string()).or_insert(0) += 1;
                }
                return PushRecordOutcome::Buffered;
            }
        }
        if self.add_pushed_unread(sender_user_id, kind, channel_id, pushed, 1) {
            PushRecordOutcome::Counted
        } else {
            PushRecordOutcome::Ignored
        }
    }

    fn add_pushed_unread(
        &self,
        user_id: i64,
        kind: &str,
        channel_id: &str,
        pushed: ReadMark,
        count: i64,
    ) -> bool {
        let user_key = user_id.to_string();
        let mut guard = self.lock();
        let channel_ok = if kind == "small" {
            guard.small_channels.get(&user_key).is_some_and(|channel| {
                channel.channel_id == channel_id && small_channel_alert_ready(&guard, channel)
            })
        } else {
            guard.channels.get(&user_key).is_some_and(|channel| {
                channel.channel_id == channel_id
                    && !guard.closed_channel_map.contains_key(channel_id)
            })
        };
        if !channel_ok || guard.pending_align.contains(channel_id) {
            return false;
        }
        let mark = guard.read_marks.get(channel_id).cloned().or_else(|| {
            let mark = ReadMark {
                msg_time: pushed.msg_time.saturating_sub(1),
                msg_id_server: String::new(),
            };
            guard
                .read_marks
                .insert(channel_id.to_string(), mark.clone());
            Some(mark)
        });
        let Some(mark) = mark else {
            return false;
        };
        let pushed_id = pushed.msg_id_server.as_str();
        let same_time = pushed.msg_time == mark.msg_time;
        if pushed.msg_time < mark.msg_time
            || (same_time
                && (pushed_id.is_empty()
                    || mark.msg_id_server.is_empty()
                    || pushed_id == mark.msg_id_server))
        {
            return false;
        }
        if let Ok(mut epochs) = self.mark_epoch.lock() {
            *epochs.entry(channel_id.to_string()).or_insert(0) += 1;
        }
        let entry = guard
            .unread_channels
            .entry(channel_id.to_string())
            .or_insert(ChannelUnread {
                count: 0,
                latest_time: 0,
            });
        entry.count = entry
            .count
            .saturating_add(count)
            .min(room_read::ROOM_MESSAGE_LIMIT);
        if pushed.msg_time >= entry.latest_time {
            entry.latest_time = pushed.msg_time;
            guard.pushed_marks.insert(channel_id.to_string(), pushed);
        }
        drop(guard);
        self.persist();
        true
    }

    fn set_viewing(&self, user_id: Option<i64>, kind: &str) -> bool {
        let kind = if kind == "small" { "small" } else { "room" };
        let previous = {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let same = match (viewing.as_ref(), user_id) {
                (Some(room), Some(id)) => room.user_id == id && room.kind == kind,
                (None, None) => true,
                _ => false,
            };
            if same {
                return false;
            }
            let next = user_id.map(|id| ViewedRoom {
                user_id: id,
                kind: kind.to_string(),
                pending: None,
            });
            std::mem::replace(&mut *viewing, next)
        };
        let Some(old) = previous else {
            return false;
        };
        let Some(pending) = old.pending else {
            return false;
        };
        self.add_pushed_unread(
            old.user_id,
            &old.kind,
            &pending.channel_id,
            pending.mark,
            pending.count,
        )
    }

    fn flush_viewing(&self) -> bool {
        let (user_id, kind, pending) = {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(room) = viewing.as_mut() else {
                return false;
            };
            let Some(pending) = room.pending.take() else {
                return false;
            };
            (room.user_id, room.kind.clone(), pending)
        };
        self.add_pushed_unread(
            user_id,
            &kind,
            &pending.channel_id,
            pending.mark,
            pending.count,
        )
    }

    fn take_viewed_mark(&self, user_id: i64, kind: &str, channel_id: &str) -> Option<ReadMark> {
        let mut viewing = self
            .viewing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let room = viewing.as_mut()?;
        if room.user_id != user_id || room.kind != kind {
            return None;
        }
        let pending = room.pending.as_ref()?;
        if pending.channel_id != channel_id {
            return None;
        }
        room.pending.take().map(|item| item.mark)
    }

    fn take_any_viewed_mark(&self) -> Option<(String, ReadMark)> {
        let mut viewing = self
            .viewing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let room = viewing.as_mut()?;
        room.pending.take().map(|item| (item.channel_id, item.mark))
    }

    fn clear_viewing_state(&self) {
        if let Ok(mut viewing) = self.viewing.lock() {
            *viewing = None;
        }
    }
}

/// 合并两条已读水位，始终保留更新的水位（避免较旧的 HTTP 页覆盖领先的推送/观看水位）。
fn pick_newer_mark(current: Option<ReadMark>, candidate: Option<ReadMark>) -> Option<ReadMark> {
    match (current, candidate) {
        (None, None) => None,
        (Some(mark), None) | (None, Some(mark)) => Some(mark),
        (Some(left), Some(right)) => {
            let candidate_is_newer = right.msg_time > left.msg_time
                || (right.msg_time == left.msg_time
                    && has_newer_msg_id(&right.msg_id_server, &left.msg_id_server));
            Some(if candidate_is_newer { right } else { left })
        }
    }
}

fn has_newer_msg_id(candidate: &str, current: &str) -> bool {
    let candidate = candidate.trim();
    let current = current.trim();
    if candidate.is_empty() || candidate == "0" {
        return false;
    }
    if current.is_empty() || current == "0" {
        return true;
    }
    if candidate.bytes().all(|b| b.is_ascii_digit()) && current.bytes().all(|b| b.is_ascii_digit())
    {
        let candidate = candidate.trim_start_matches('0');
        let current = current.trim_start_matches('0');
        return (candidate.len(), candidate) > (current.len(), current);
    }
    candidate > current
}

/// 数出比已读水位更新的条数（列表按时间倒序，最新在前）。
///
/// 优先按 `msgIdServer` 定位水位那条：找到则其前面的都是未读；找不到时只统计时间或
/// server id 比水位更新的消息，避免落后的 HTTP 页把已读消息重新计入。没有 id 时按时间比较。
fn count_newer(messages: &[&RoomMessage], mark: &ReadMark) -> (i64, i64) {
    if messages.is_empty() {
        return (0, 0);
    }
    let latest = messages[0].msg_time_ms;
    let limit = room_read::ROOM_MESSAGE_LIMIT;
    let mark_id = mark.msg_id_server.trim();
    let use_id =
        !mark_id.is_empty() && mark_id != "0" && !messages[0].msg_id_server.trim().is_empty();
    if use_id {
        if let Some(index) = messages
            .iter()
            .position(|message| message.msg_id_server.trim() == mark_id)
        {
            return (index as i64, latest);
        }
        let newer = messages
            .iter()
            .filter(|message| {
                message.msg_time_ms > mark.msg_time
                    || (message.msg_time_ms == mark.msg_time
                        && has_newer_msg_id(&message.msg_id_server, mark_id))
            })
            .count() as i64;
        return (newer.min(limit), latest);
    }
    let newer = messages
        .iter()
        .filter(|message| message.msg_time_ms > mark.msg_time)
        .count() as i64;
    (newer.min(limit), latest)
}

/// 按频道归属聚合为「成员 → 未读快照」（大房间与小房间分别计入 `big_count` / `small_count`）。
fn aggregate(state: &StoredUnread) -> BTreeMap<String, UnreadRoomState> {
    // channelId → (userId, isSmall)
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
        // 预览对齐优先挂在主房间频道上；只有小房间有未读时退回小房间频道。
        if entry.channel_id.is_empty() || !*is_small {
            entry.channel_id = channel_id.clone();
        }
    }
    out
}

/// 非聊天频道 / 系统频道不是成员小房间；元数据缺失或值不认识时保留探测。
fn is_room_probe_candidate(candidate: &ServerChannel) -> bool {
    if candidate.channel_type == Some(0) {
        return false;
    }
    if NON_CHAT_CHANNEL_FUNCTION_TYPES.contains(&candidate.function_type.as_str()) {
        return false;
    }
    true
}

/// 反查失败是否说明「房间还在、只是进不去」（门禁或暂无权限）。
fn is_access_denied(err: &RoomInfoError) -> bool {
    if !matches!(err.gate.kind, RoomGateKind::Unknown) {
        return true;
    }
    let message = err.message.trim();
    message.contains("权限") || message.contains("无权")
}

/// 小房间降频判据：小房间轮次才探；从没探过或水位对齐挂起的例外。
fn should_probe_small(round: usize, probed_before: bool, align_pending: bool) -> bool {
    round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) || align_pending || !probed_before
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

/// 多账号未读门面：每个账号独立文件（`pocket48-unread/<accountId>.json`），
/// 同一时间只持有当前激活账号的 `UnreadTracker`。
pub struct UnreadStore {
    dir: PathBuf,
    current: Mutex<CurrentUnread>,
}

struct CurrentUnread {
    account_id: Option<String>,
    account: Option<Arc<UnreadTracker>>,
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
            .join(UNREAD_DIR)
            .join(format!("{}.json", sanitize_account_id(account_id)))
    }

    fn load_account(&self, account_id: &str) -> Arc<UnreadTracker> {
        let path = self.account_path(account_id);
        if let Some(parent) = path.parent()
            && fs::create_dir_all(parent).is_ok()
        {
            let _ = restrict_directory(parent);
        }
        // 旧版单文件在首个激活账号挂载时迁入该账号文件；目标已存在时以目标为准。
        if !path.exists() && !self.dir.as_os_str().is_empty() {
            let legacy = self.dir.join(UNREAD_FILE);
            if let Ok(text) = fs::read_to_string(&legacy)
                && serde_json::from_str::<StoredUnread>(&text).is_ok()
                && write_private_atomic(&path, text.as_bytes(), "unread", "未读状态").is_ok()
            {
                let _ = fs::remove_file(&legacy);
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
    pub fn set_active_account(&self, account_id: Option<String>) {
        self.set_active_account_with_identity(account_id, None);
    }

    /// 设置当前未读所属账号与口袋身份 userId（大/小号切换会更新 identity）。
    pub fn set_active_account_with_identity(
        &self,
        account_id: Option<String>,
        identity: Option<String>,
    ) {
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = account_id.filter(|id| !id.is_empty());
        let next_identity = identity.unwrap_or_default();
        if state.account_id == next && (next.is_none() || state.account.is_some()) {
            if let Some(account) = &state.account
                && !next_identity.is_empty()
            {
                account.set_active_identity(&next_identity);
            }
            return;
        }
        if let Some(old) = state.account.take() {
            old.active.store(false, Ordering::SeqCst);
            old.clear_viewing_state();
        }
        if let Some(id) = next {
            let account = self.load_account(&id);
            account.set_active_identity(&next_identity);
            state.account_id = Some(id);
            state.account = Some(account);
        } else {
            state.account_id = None;
            state.account = None;
        }
    }

    pub fn set_active_identity(&self, identity: &str) {
        if let Some(account) = self.current_account() {
            account.set_active_identity(identity);
        }
    }

    pub fn remove_account_unread(&self, account_id: &str) {
        if account_id.is_empty() {
            return;
        }
        let path = self.account_path(account_id);
        let _ = fs::remove_file(&path);
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.account_id.as_deref() == Some(account_id) {
            if let Some(old) = state.account.take() {
                old.active.store(false, Ordering::SeqCst);
                old.clear_viewing_state();
            }
            state.account_id = None;
        }
    }

    pub fn set_room_alerts(&self, user_id: i64, prefs: PocketRoomAlerts) -> Result<(), String> {
        let account = self
            .current_account()
            .ok_or_else(|| "请先登录口袋48账号".to_string())?;
        account.set_room_alerts(user_id, prefs)
    }

    pub fn room_alert_preferences(&self, user_id: i64) -> Option<PocketRoomAlerts> {
        self.current_account()
            .and_then(|account| account.room_alert_preferences(user_id))
    }

    pub fn small_alert_channel(&self, user_id: i64) -> Option<(String, String)> {
        self.current_account()
            .and_then(|account| account.small_alert_channel(user_id))
    }

    pub fn room_alert_members(&self) -> Vec<PocketRoomAlertMember> {
        self.current_account()
            .map(|account| account.room_alert_members())
            .unwrap_or_default()
    }

    pub fn live_alert_user_ids(&self) -> Vec<i64> {
        self.current_account()
            .map(|account| account.live_alert_user_ids())
            .unwrap_or_default()
    }

    pub fn push_targets(&self) -> Vec<RoomAlertTarget> {
        self.current_account()
            .map(|account| account.push_targets())
            .unwrap_or_default()
    }

    pub fn alert_targets(&self) -> Vec<RoomAlertTarget> {
        self.push_targets()
            .into_iter()
            .filter(|target| target.notify_message)
            .collect()
    }

    pub fn remember_channel_name(&self, channel_id: &str, name: &str) -> bool {
        self.current_account()
            .is_some_and(|account| account.remember_channel_name(channel_id, name))
    }

    pub fn sync_small_channel_state(
        &self,
        user_id: Option<i64>,
        server_id: &str,
        channel_id: &str,
        channel_name: &str,
        gate: Option<&str>,
        closed: Option<bool>,
    ) {
        if let Some(account) = self.current_account() {
            account.sync_small_channel_state(
                user_id,
                server_id,
                channel_id,
                channel_name,
                gate,
                closed,
            );
        }
    }

    pub fn record_push_message(
        &self,
        channel_id: &str,
        sender_user_id: i64,
        msg_id_server: &str,
        msg_id_client: &str,
        raw_time: i64,
    ) -> PushRecordOutcome {
        self.current_account()
            .map(|account| {
                account.record_push_message(
                    channel_id,
                    sender_user_id,
                    msg_id_server,
                    msg_id_client,
                    raw_time,
                )
            })
            .unwrap_or(PushRecordOutcome::Ignored)
    }

    pub fn set_viewing(&self, user_id: Option<i64>, kind: &str) -> bool {
        self.current_account()
            .is_some_and(|account| account.set_viewing(user_id, kind))
    }

    pub fn flush_viewing(&self) -> bool {
        self.current_account()
            .is_some_and(|account| account.flush_viewing())
    }

    pub fn current_account_id(&self) -> Option<String> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account_id
            .clone()
    }

    pub fn snapshot(&self) -> UnreadBatch {
        self.current_account()
            .map(|account| account.snapshot())
            .unwrap_or_default()
    }

    pub fn clear_account_unread(&self) -> bool {
        self.current_account()
            .map(|account| account.clear_account_unread())
            .unwrap_or(false)
    }

    /// 当前账号已发现的成员小房间频道。
    pub fn small_channel(&self, user_id: i64) -> Option<(String, String)> {
        self.current_account()
            .and_then(|account| account.small_channel(user_id))
    }

    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        self.current_account()
            .map(|account| account.invalidate_small_channel(user_id))
            .unwrap_or(false)
    }

    /// 按需发现某个成员的小房间频道（`force = false` 走 server 级 30 分钟间隔）。
    pub async fn refresh_small_channel(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        user_id: i64,
        force: bool,
    ) -> Result<Option<(String, String)>, String> {
        let Some(account) = self.current_account() else {
            return Ok(None);
        };
        account
            .refresh_small_channel(client, gate, device_id, token, user_id, force)
            .await
    }

    /// 一轮检测：关注 = 口袋关注 ∪ 本地关注 − 屏蔽（拉取失败时保留缓存只更新现有）。
    pub async fn tick(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        local_followed: &[i64],
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        let Some(account) = self.current_account() else {
            return Ok(false);
        };
        let (pocket_ids, followed_loaded) =
            match room_read::followed_ids(client, gate, device_id, token).await {
                Ok(ids) => (ids, true),
                Err(err) => {
                    crate::app_log_line!("[unread] 关注列表拉取失败，本轮不清缓存: {err}");
                    (Vec::new(), false)
                }
            };
        let mut followed: Vec<i64> = pocket_ids;
        for id in local_followed {
            if !followed.contains(id) {
                followed.push(*id);
            }
        }
        let changed = account
            .tick(
                client,
                gate,
                device_id,
                token,
                &followed,
                followed_loaded,
                blocked_ids,
            )
            .await?;
        // 小房间发现排在计数之后：它要读 channels 里已解析的大房间，新频道纳入下一轮计数。
        // 失败只记日志——小房间拿不到不该影响大房间未读。
        let discovered = match account
            .discover_small_channels(client, gate, device_id, token, None, false)
            .await
        {
            Ok(dirty) => dirty,
            Err(err) => {
                crate::app_log_line!("[unread] 小房间枚举失败（下一轮再试）: {err}");
                false
            }
        };
        Ok(changed || discovered)
    }

    /// 一键已读当前账号所有房间未读，并逐频道对齐水位。
    pub async fn mark_all_read(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
    ) -> Result<MarkAllReadResult, String> {
        let Some(account) = self.current_account() else {
            return Ok(MarkAllReadResult::default());
        };
        account.mark_all_read(client, gate, device_id, token).await
    }

    /// 标记成员主房间已读；返回清零前的旧水位（无频道 / 无水位时为 `None`）。
    #[allow(clippy::too_many_arguments)]
    pub async fn mark_read(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        user_id: i64,
        target: &str,
    ) -> Result<Option<ReadMark>, String> {
        let Some(account) = self.current_account() else {
            return Ok(None);
        };
        account
            .mark_read(client, gate, device_id, token, user_id, target)
            .await
    }
}

/// 固定某一时刻的未读跟踪器，供后台提醒 tick 在切号后仍只写原账号。
#[derive(Clone)]
pub(crate) struct PinnedUnread {
    tracker: Arc<UnreadTracker>,
}

impl UnreadStore {
    pub(crate) fn pin_current(&self) -> Option<PinnedUnread> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account
            .clone()
            .map(|tracker| PinnedUnread { tracker })
    }
}

impl PinnedUnread {
    pub(crate) fn push_targets(&self) -> Vec<RoomAlertTarget> {
        self.tracker.push_targets()
    }

    pub(crate) fn live_alert_user_ids(&self) -> Vec<i64> {
        self.tracker.live_alert_user_ids()
    }

    pub(crate) fn remember_channel_name(&self, channel_id: &str, name: &str) -> bool {
        self.tracker.remember_channel_name(channel_id, name)
    }

    pub(crate) fn record_push_message(
        &self,
        channel_id: &str,
        sender_user_id: i64,
        msg_id_server: &str,
        msg_id_client: &str,
        raw_time: i64,
    ) -> PushRecordOutcome {
        self.tracker.record_push_message(
            channel_id,
            sender_user_id,
            msg_id_server,
            msg_id_client,
            raw_time,
        )
    }

    pub(crate) fn flush_viewing(&self) -> bool {
        self.tracker.flush_viewing()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(id: &str, time: i64, user: &str) -> RoomMessage {
        RoomMessage {
            id: id.to_string(),
            user_id: user.to_string(),
            msg_id_server: id.to_string(),
            msg_time_ms: time,
            ..RoomMessage::default()
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("d48-unread-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tracker_with(channels: &[(&str, &str, &str)], marks: &[(&str, i64, &str)]) -> UnreadTracker {
        let dir = temp_dir("tracker");
        let tracker = UnreadTracker::load_path(dir.join("state.json"));
        {
            let mut guard = tracker.lock();
            for (user_id, server_id, channel_id) in channels {
                guard.channels.insert(
                    (*user_id).to_string(),
                    StoredChannel {
                        server_id: (*server_id).to_string(),
                        channel_id: (*channel_id).to_string(),
                        resolved_at: 1,
                        fail_count: None,
                        negative_source: None,
                        gate: None,
                    },
                );
            }
            for (channel_id, time, id) in marks {
                guard.read_marks.insert(
                    (*channel_id).to_string(),
                    ReadMark {
                        msg_time: *time,
                        msg_id_server: (*id).to_string(),
                    },
                );
            }
        }
        tracker
    }

    #[test]
    fn count_newer_uses_id_then_time_and_caps() {
        let messages = [
            message("m3", 300, "1"),
            message("m2", 200, "1"),
            message("m1", 100, "1"),
        ];
        let refs: Vec<&RoomMessage> = messages.iter().collect();
        let mark = ReadMark {
            msg_time: 0,
            msg_id_server: "m1".to_string(),
        };
        assert_eq!(count_newer(&refs, &mark), (2, 300));
        // 水位不在本页：整页都算新的，封顶一页条数。
        let mark = ReadMark {
            msg_time: 0,
            msg_id_server: "old".to_string(),
        };
        assert_eq!(count_newer(&refs, &mark), (3, 300));
        // 没有 id 时退回按时间比较。
        let mark = ReadMark {
            msg_time: 150,
            msg_id_server: String::new(),
        };
        assert_eq!(count_newer(&refs, &mark), (2, 300));
        // 水位不在旧页里且比旧页新时，不能把整页旧消息重新算成未读。
        let mark = ReadMark {
            msg_time: 300,
            msg_id_server: "m4".to_string(),
        };
        assert_eq!(count_newer(&refs, &mark), (0, 300));
        assert_eq!(count_newer(&[], &ReadMark::default()), (0, 0));
    }

    #[test]
    fn apply_probe_anchors_first_seen_then_counts_newer() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[]);
        let first_page = [message("m2", 200, "9"), message("m1", 100, "9")];
        // 首见：锚定到最新一条，不产生未读。
        assert!(!tracker.apply_probe("c1", &first_page));
        assert_eq!(tracker.snapshot().rooms.len(), 0);
        assert_eq!(
            tracker.lock().read_marks["c1"],
            ReadMark {
                msg_time: 200,
                msg_id_server: "m2".to_string()
            }
        );
        // 新来两条：比水位新 2 条。
        let next_page = [
            message("m4", 400, "9"),
            message("m3", 300, "9"),
            message("m2", 200, "9"),
        ];
        assert!(tracker.apply_probe("c1", &next_page));
        let rooms = tracker.snapshot().rooms;
        assert_eq!(rooms["63"].count, 2);
        assert_eq!(rooms["63"].big_count, 2);
        assert_eq!(rooms["63"].small_count, 0);
        assert_eq!(rooms["63"].latest_time, 400);
        // 水位不变：再次探测不会推进已读水位。
        assert!(!tracker.apply_probe("c1", &next_page));
        assert_eq!(tracker.snapshot().rooms["63"].count, 2);
    }

    #[test]
    fn apply_probe_keeps_latest_time_across_older_pages() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[("c1", 100, "m1")]);
        let page = [message("m3", 300, "9"), message("m1", 100, "9")];
        tracker.apply_probe("c1", &page);
        let rooms = tracker.snapshot().rooms;
        assert_eq!(rooms["63"].count, 1);
        assert_eq!(rooms["63"].latest_time, 300);
    }

    #[test]
    fn apply_probe_does_not_regress_mark_when_alignment_is_pending() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[("c1", 200, "m2")]);
        tracker.lock().pending_align.insert("c1".to_string());
        let stale = [message("m1", 200, "9"), message("m0", 100, "9")];
        assert!(!tracker.apply_probe("c1", &stale));
        assert_eq!(
            tracker.lock().read_marks["c1"],
            ReadMark {
                msg_time: 200,
                msg_id_server: "m2".to_string(),
            }
        );
        let caught_up = [message("m2", 200, "9"), message("m1", 200, "9")];
        assert!(!tracker.apply_probe("c1", &caught_up));
        assert!(tracker.snapshot().rooms.is_empty());
    }

    #[test]
    fn tracker_persists_reloads_and_clears_while_keeping_channels() {
        let dir = temp_dir("persist");
        let path = dir.join("acc.json");
        let tracker = UnreadTracker::load_path(path.clone());
        {
            let mut guard = tracker.lock();
            guard.channels.insert(
                "63".to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: "c1".to_string(),
                    resolved_at: 1,
                    fail_count: None,
                    negative_source: None,
                    gate: None,
                },
            );
            guard.unread_channels.insert(
                "c1".to_string(),
                ChannelUnread {
                    count: 5,
                    latest_time: 1,
                },
            );
        }
        tracker.persist();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let reloaded = UnreadTracker::load_path(path);
        assert_eq!(reloaded.snapshot().rooms["63"].count, 5);
        assert!(reloaded.clear_account_unread());
        assert!(reloaded.snapshot().rooms.is_empty());
        assert!(reloaded.lock().channels.contains_key("63"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_file_falls_back_to_empty() {
        let dir = temp_dir("bad");
        let path = dir.join("bad.json");
        fs::write(&path, "{ broken").unwrap();
        let tracker = UnreadTracker::load_path(path);
        assert!(tracker.snapshot().rooms.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_unfollowed_clears_channels_and_keeps_followed() {
        let tracker = tracker_with(&[("63", "1", "c1"), ("64", "2", "c2")], &[]);
        {
            let mut guard = tracker.lock();
            guard.unread_channels.insert(
                "c1".to_string(),
                ChannelUnread {
                    count: 2,
                    latest_time: 1,
                },
            );
            guard.unread_channels.insert(
                "c2".to_string(),
                ChannelUnread {
                    count: 1,
                    latest_time: 1,
                },
            );
            guard.seen_keys.insert("c1".to_string(), "k1".to_string());
        }
        let targets: HashSet<String> = ["63".to_string()].into_iter().collect();
        let (changed, dirty) = tracker.prune_unfollowed(&targets);
        assert!(changed);
        assert!(dirty);
        let snapshot = tracker.snapshot();
        assert!(snapshot.rooms.contains_key("63"));
        assert!(!snapshot.rooms.contains_key("64"));
        let guard = tracker.lock();
        assert!(guard.channels.contains_key("63"));
        assert!(!guard.channels.contains_key("64"));
        assert!(!guard.seen_keys.contains_key("c2"));
    }

    #[test]
    fn reconcile_moves_unread_to_new_channel() {
        let tracker = tracker_with(&[("63", "1", "old")], &[("old", 100, "m1")]);
        {
            let mut guard = tracker.lock();
            guard.unread_channels.insert(
                "old".to_string(),
                ChannelUnread {
                    count: 2,
                    latest_time: 200,
                },
            );
            guard.seen_keys.insert("old".to_string(), "k".to_string());
        }
        assert!(tracker.reconcile_channel(63, "1", "new"));
        {
            let guard = tracker.lock();
            assert_eq!(guard.channels["63"].channel_id, "new");
            assert!(!guard.unread_channels.contains_key("old"));
            assert!(!guard.read_marks.contains_key("old"));
            assert!(!guard.seen_keys.contains_key("old"));
        }
        assert!(!tracker.reconcile_channel(63, "1", "new"));
        // 未知成员不写入。
        assert!(!tracker.reconcile_channel(99, "1", "x"));
    }

    #[test]
    fn aggregate_only_reports_positive_counts() {
        let tracker = tracker_with(&[("63", "1", "c1"), ("64", "2", "c2")], &[]);
        {
            let mut guard = tracker.lock();
            guard.unread_channels.insert(
                "c1".to_string(),
                ChannelUnread {
                    count: 3,
                    latest_time: 50,
                },
            );
            guard.unread_channels.insert(
                "c2".to_string(),
                ChannelUnread {
                    count: 0,
                    latest_time: 60,
                },
            );
        }
        let rooms = tracker.snapshot().rooms;
        assert_eq!(rooms.len(), 1);
        assert_eq!(rooms["63"].count, 3);
        assert_eq!(rooms["63"].latest_time, 50);
    }

    #[test]
    fn channel_failure_invalidates_after_limit() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[]);
        assert!(tracker.note_channel_failure("c1"));
        assert!(tracker.note_channel_failure("c1"));
        assert_eq!(tracker.lock().channels["63"].fail_count, Some(2));
        assert!(tracker.note_channel_failure("c1"));
        let guard = tracker.lock();
        assert_eq!(guard.channels["63"].channel_id, "");
        assert_eq!(guard.channels["63"].resolved_at, 0);
    }

    #[test]
    fn unread_store_isolates_accounts_and_migrates_legacy_file() {
        let dir = temp_dir("store");
        let legacy = json!({
            "channels": { "63": { "serverId": "1", "channelId": "c-a", "resolvedAt": 1 } },
            "readMarks": { "c-a": { "msgTime": 1, "msgIdServer": "m" } },
            "seenKeys": { "c-a": "k" },
            "unreadChannels": { "c-a": { "count": 2, "latestTime": 5 } },
        });
        let legacy_path = dir.join(UNREAD_FILE);
        fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

        let store = UnreadStore::load(&dir);
        assert_eq!(store.current_account_id(), None);
        store.set_active_account(Some("acc".to_string()));
        assert!(!legacy_path.exists(), "旧版单文件应迁入首个激活账号");
        let acc_path = dir.join("pocket48-unread/acc.json");
        assert!(acc_path.exists());
        assert_eq!(store.snapshot().rooms["63"].count, 2);

        // 另一个账号有自己的空文件，不受 acc 的数据影响。
        store.set_active_account(Some("b".to_string()));
        assert!(store.snapshot().rooms.is_empty());
        // 切回原账号仍读得到自己的持久化状态。
        store.set_active_account(Some("acc".to_string()));
        assert_eq!(store.snapshot().rooms["63"].count, 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mark_read_without_channel_is_noop() {
        let dir = temp_dir("mark-none");
        let store = UnreadStore::load(&dir);
        store.set_active_account(Some("acc".to_string()));
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let mark = store
            .mark_read(&client, &gate, "device", "token", 63, "room")
            .await
            .unwrap();
        assert!(mark.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_account_unread_drops_previews_and_watermarks() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[("c1", 100, "m1")]);
        {
            let mut guard = tracker.lock();
            guard.previews.push(RoomLastMessage {
                channel_id: "c1".to_string(),
                msg_content: "预览".to_string(),
                msg_key: "k".to_string(),
                ..RoomLastMessage::default()
            });
            guard.seen_keys.insert("c1".to_string(), "k".to_string());
            guard.pending_align.insert("c1".to_string());
        }
        assert!(tracker.snapshot().previews.len() == 1);
        assert!(tracker.clear_account_unread());
        let snapshot = tracker.snapshot();
        assert!(snapshot.previews.is_empty());
        assert!(snapshot.rooms.is_empty());
        assert!(tracker.lock().read_marks.is_empty());
        assert!(tracker.lock().seen_keys.is_empty());
        assert!(tracker.lock().channels.contains_key("63"));
    }

    fn stored_channel(server_id: &str, channel_id: &str) -> StoredChannel {
        StoredChannel {
            server_id: server_id.to_string(),
            channel_id: channel_id.to_string(),
            resolved_at: 1,
            fail_count: None,
            negative_source: None,
            gate: None,
        }
    }

    #[test]
    fn aggregate_splits_big_and_small_counts() {
        let tracker = tracker_with(&[("63", "1", "big")], &[]);
        {
            let mut guard = tracker.lock();
            guard
                .small_channels
                .insert("63".to_string(), stored_channel("1", "small"));
            guard.unread_channels.insert(
                "big".to_string(),
                ChannelUnread {
                    count: 2,
                    latest_time: 100,
                },
            );
            guard.unread_channels.insert(
                "small".to_string(),
                ChannelUnread {
                    count: 3,
                    latest_time: 200,
                },
            );
        }
        let rooms = tracker.snapshot().rooms;
        assert_eq!(rooms["63"].count, 5);
        assert_eq!(rooms["63"].big_count, 2);
        assert_eq!(rooms["63"].small_count, 3);
        assert_eq!(rooms["63"].latest_time, 200);
        // 有主房间时预览对齐挂在主房间频道上。
        assert_eq!(rooms["63"].channel_id, "big");

        // 只有小房间有未读时退回小房间频道。
        tracker.lock().unread_channels.remove("big");
        let rooms = tracker.snapshot().rooms;
        assert_eq!(rooms["63"].count, 3);
        assert_eq!(rooms["63"].big_count, 0);
        assert_eq!(rooms["63"].small_count, 3);
        assert_eq!(rooms["63"].channel_id, "small");
    }

    #[test]
    fn prune_unfollowed_clears_small_channels_too() {
        let tracker = tracker_with(&[("63", "1", "c1")], &[]);
        {
            let mut guard = tracker.lock();
            guard
                .small_channels
                .insert("64".to_string(), stored_channel("2", "c-small"));
            guard.unread_channels.insert(
                "c-small".to_string(),
                ChannelUnread {
                    count: 1,
                    latest_time: 1,
                },
            );
            guard.read_marks.insert(
                "c-small".to_string(),
                ReadMark {
                    msg_time: 1,
                    msg_id_server: "m".to_string(),
                },
            );
            guard
                .seen_keys
                .insert("c-small".to_string(), "k".to_string());
        }
        let targets: HashSet<String> = ["63".to_string()].into_iter().collect();
        let (changed, dirty) = tracker.prune_unfollowed(&targets);
        assert!(changed);
        assert!(dirty);
        let guard = tracker.lock();
        assert!(!guard.small_channels.contains_key("64"));
        assert!(!guard.unread_channels.contains_key("c-small"));
        assert!(!guard.read_marks.contains_key("c-small"));
        assert!(!guard.seen_keys.contains_key("c-small"));
    }

    #[test]
    fn small_channel_lookup_and_invalidation_clear_runtime() {
        let tracker = tracker_with(&[], &[]);
        {
            let mut guard = tracker.lock();
            guard
                .small_channels
                .insert("63".to_string(), stored_channel("1", "c-small"));
            guard.unread_channels.insert(
                "c-small".to_string(),
                ChannelUnread {
                    count: 4,
                    latest_time: 10,
                },
            );
            guard
                .seen_keys
                .insert("c-small".to_string(), "k".to_string());
        }
        assert_eq!(
            tracker.small_channel(63),
            Some(("1".to_string(), "c-small".to_string()))
        );
        assert_eq!(tracker.small_channel(99), None);
        assert!(tracker.invalidate_small_channel(63));
        assert!(!tracker.invalidate_small_channel(63));
        let guard = tracker.lock();
        assert!(guard.small_channels.is_empty());
        assert!(!guard.unread_channels.contains_key("c-small"));
        assert!(!guard.seen_keys.contains_key("c-small"));
    }

    #[test]
    fn room_probe_candidate_excludes_system_and_non_chat_channels() {
        let channel = |channel_type: Option<i64>, function_type: &str| ServerChannel {
            channel_id: "c1".to_string(),
            channel_name: "频道".to_string(),
            channel_type,
            function_type: function_type.to_string(),
            icon: String::new(),
            owner_id: None,
            channel_custom: String::new(),
        };
        assert!(!is_room_probe_candidate(&channel(Some(0), "")));
        assert!(!is_room_probe_candidate(&channel(Some(1), "H5_INFO")));
        assert!(!is_room_probe_candidate(&channel(Some(1), "ANSWER_INFO")));
        assert!(!is_room_probe_candidate(&channel(Some(1), "USER_LIVE")));
        assert!(is_room_probe_candidate(&channel(Some(1), "CHAT_CHANNEL")));
        assert!(is_room_probe_candidate(&channel(None, "")));
        assert!(is_room_probe_candidate(&channel(Some(1), "UNKNOWN_FUTURE")));
    }

    #[test]
    fn small_rooms_probe_only_on_small_rounds() {
        assert!(should_probe_small(0, true, false));
        assert!(should_probe_small(5, true, false));
        for round in 1..5 {
            assert!(!should_probe_small(round, true, false));
        }
        assert!(should_probe_small(3, false, false));
        assert!(should_probe_small(3, true, true));
    }

    fn info_error(message: &str, kind: RoomGateKind, status: Option<i64>) -> RoomInfoError {
        RoomInfoError {
            message: message.to_string(),
            status,
            gate: room_read::RoomGate {
                kind,
                status,
                message: message.to_string(),
            },
        }
    }

    #[test]
    fn access_denied_does_not_count_as_closed() {
        for err in [
            info_error("暂无权限访问该频道", RoomGateKind::Unknown, None),
            info_error("", RoomGateKind::Question, None),
            info_error("需赠送鸡腿", RoomGateKind::ChickenLeg, None),
            info_error("获取房间归属失败", RoomGateKind::Contribution, Some(2002)),
        ] {
            assert!(is_access_denied(&err), "{} 不该算关闭", err.message);
        }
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
        let tracker = tracker_with(&[], &[]);
        tracker.lock().closed_channel_map.insert(
            "41128503".to_string(),
            ClosedChannel {
                server_id: "28889369".to_string(),
                resolved_at: 1,
            },
        );
        assert!(tracker.forget_closed("41128503"));
        assert!(tracker.lock().closed_channel_map.is_empty());
        assert!(!tracker.forget_closed("41128503"));
    }

    #[test]
    fn old_file_with_small_fields_migrates_intact() {
        let dir = temp_dir("small-old");
        let legacy = json!({
            "channels": { "63": { "serverId": "1", "channelId": "big", "resolvedAt": 1 } },
            "smallChannels": { "63": { "serverId": "1", "channelId": "small", "resolvedAt": 1, "gate": "question" } },
            "roomOwners": { "x": { "ownerId": 0, "resolvedAt": 5 } },
            "closedChannelMap": { "closed": { "serverId": "2", "resolvedAt": 6 } },
            "readMarks": { "small": { "msgTime": 100, "msgIdServer": "m1" } },
            "unreadChannels": {
                "big": { "count": 2, "latestTime": 150 },
                "small": { "count": 3, "latestTime": 200 }
            },
            "previews": [{ "channelId": "big", "msgContent": "旧预览" }]
        });
        let path = dir.join(UNREAD_FILE);
        fs::write(&path, serde_json::to_string(&legacy).unwrap()).unwrap();
        let store = UnreadStore::load(&dir);
        store.set_active_account(Some("acc".to_string()));
        let snapshot = store.snapshot();
        assert_eq!(snapshot.rooms["63"].count, 5);
        assert_eq!(snapshot.rooms["63"].big_count, 2);
        assert_eq!(snapshot.rooms["63"].small_count, 3);
        assert_eq!(snapshot.previews[0].msg_content, "旧预览");
        let account = store.current_account().unwrap();
        {
            let guard = account.lock();
            assert_eq!(guard.small_channels["63"].gate.as_deref(), Some("question"));
            assert_eq!(guard.room_owners["x"].owner_id, 0);
            assert_eq!(guard.closed_channel_map["closed"].server_id, "2");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mark_read_small_targets_small_channel_and_returns_old_watermark() {
        let tracker = tracker_with(&[], &[]);
        {
            let mut guard = tracker.lock();
            guard
                .small_channels
                .insert("63".to_string(), stored_channel("1", "c-small"));
            guard.read_marks.insert(
                "c-small".to_string(),
                ReadMark {
                    msg_time: 500,
                    msg_id_server: "m-old".to_string(),
                },
            );
        }
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let mark = tracker
            .mark_read(&client, &gate, "device", "token", 63, "small")
            .await
            .unwrap();
        assert_eq!(
            mark,
            Some(ReadMark {
                msg_time: 500,
                msg_id_server: "m-old".to_string(),
            })
        );
        // 没有主房间频道时 "room" 不会误取小房间的频道。
        let room = tracker
            .mark_read(&client, &gate, "device", "token", 63, "room")
            .await
            .unwrap();
        assert!(room.is_none());
    }

    #[test]
    fn room_alerts_preferences_and_members_reflect_small_unlock_state() {
        let dir = temp_dir("alerts-prefs");
        let store = UnreadStore::load(&dir);
        store.set_active_account_with_identity(Some("acc1".to_string()), Some("1001".to_string()));
        {
            let account = store.current_account().unwrap();
            account
                .lock()
                .channels
                .insert("63".to_string(), stored_channel("srv1", "big-63"));
        }
        store.remember_channel_name("big-63", "小鞠的大房间");
        store
            .set_room_alerts(
                63,
                PocketRoomAlerts {
                    room: true,
                    small: Some(false),
                    live: true,
                },
            )
            .unwrap();

        let snap = store.snapshot();
        assert_eq!(
            snap.alerts.get("63"),
            Some(&PocketRoomAlerts {
                room: true,
                small: Some(false),
                live: true,
            })
        );
        assert_eq!(store.live_alert_user_ids(), vec![63]);

        // 小房间尚未解锁时 smallUnlocked = false
        {
            let account = store.current_account().unwrap();
            let mut ch = stored_channel("srv1", "small-63");
            ch.gate = Some("question".to_string());
            account.lock().small_channels.insert("63".to_string(), ch);
        }
        let members = store.room_alert_members();
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].user_id, 63);
        assert!(!members[0].small_unlocked);

        // 同步小房间为已解锁（gate = None）后 smallUnlocked = true，且 push_targets 包含大小房间
        store.sync_small_channel_state(Some(63), "srv1", "small-63", "秘密基地", None, Some(false));
        let members = store.room_alert_members();
        assert!(members[0].small_unlocked);
        let targets = store.push_targets();
        assert_eq!(targets.len(), 2);
        assert!(
            targets
                .iter()
                .any(|t| t.kind == "room" && t.notify_message && t.channel_name == "小鞠的大房间")
        );
        assert!(
            targets
                .iter()
                .any(|t| t.kind == "small" && !t.notify_message && t.channel_name == "秘密基地")
        );

        // 首次锚定后收到推送计入未读；同一账号条目切换关联小号（identity 变化）时清空旧水位与未读计数
        let t0 = now_millis();
        store.current_account().unwrap().apply_probe(
            "big-63",
            &[RoomMessage {
                msg_id_server: "m0".to_string(),
                msg_time_ms: t0 - 5000,
                kind: "text".to_string(),
                text: "锚点".to_string(),
                ..Default::default()
            }],
        );
        store.record_push_message("big-63", 63, "m-1", "c-1", t0);
        assert_eq!(store.snapshot().rooms["63"].big_count, 1);
        store.set_active_account_with_identity(Some("acc1".to_string()), Some("1002".to_string()));
        assert!(store.snapshot().rooms.is_empty());

        store.remove_account_unread("acc1");
        assert!(!dir.join(UNREAD_DIR).join("acc1.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_message_respects_viewing_buffer_and_http_grace_window() {
        let dir = temp_dir("push-grace");
        let store = UnreadStore::load(&dir);
        store.set_active_account(Some("acc".to_string()));
        {
            let account = store.current_account().unwrap();
            account
                .lock()
                .channels
                .insert("63".to_string(), stored_channel("srv1", "big-63"));
        }
        let t0 = now_millis();

        // 首次锚定水位
        let anchor = RoomMessage {
            msg_id_server: "m0".to_string(),
            msg_time_ms: t0 - 10_000,
            kind: "text".to_string(),
            text: "锚点".to_string(),
            ..Default::default()
        };
        let account = store.current_account().unwrap();
        account.apply_probe("big-63", std::slice::from_ref(&anchor));

        // 正在观看该房间：推送进入 viewing 缓冲，不立刻计入未读
        store.set_viewing(Some(63), "room");
        let outcome = store.record_push_message("big-63", 63, "m1", "c1", t0 - 1000);
        assert_eq!(outcome, PushRecordOutcome::Buffered);
        assert!(!store.snapshot().rooms.contains_key("63"));

        // 超时冲刷后落入未读计数
        assert!(store.flush_viewing());
        assert_eq!(store.snapshot().rooms["63"].big_count, 1);

        // 刚收到实时推送的宽限期内，HTTP 旧回包不能把未读清回 0
        store.set_viewing(None, "room");
        let outcome2 = store.record_push_message("big-63", 63, "m2", "c2", t0);
        assert_eq!(outcome2, PushRecordOutcome::Counted);
        assert_eq!(store.snapshot().rooms["63"].big_count, 2);
        assert!(!account.apply_probe("big-63", &[anchor]));
        assert_eq!(store.snapshot().rooms["63"].big_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pinned_unread_session_stays_on_original_account() {
        let dir = temp_dir("pin");
        let store = UnreadStore::load(&dir);
        store.set_active_account_with_identity(Some("acc1".to_string()), Some("1001".to_string()));
        {
            let account = store.current_account().unwrap();
            account
                .lock()
                .channels
                .insert("63".to_string(), stored_channel("srv1", "big-63"));
        }
        let pinned = store.pin_current().unwrap();
        store.set_active_account_with_identity(Some("acc2".to_string()), Some("1002".to_string()));
        assert_eq!(
            pinned.record_push_message("big-63", 63, "m1", "c1", now_millis()),
            PushRecordOutcome::Counted
        );
        assert!(store.snapshot().rooms.is_empty());

        store.set_active_account_with_identity(Some("acc1".to_string()), Some("1001".to_string()));
        assert!(store.snapshot().rooms.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
