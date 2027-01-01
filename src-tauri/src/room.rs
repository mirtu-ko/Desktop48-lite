//! 房间域 HTTP 通道（对照 Electron `pocket-auth.ts` 的房间部分）。
//!
//! 覆盖频道解析、server 资料与频道列表、room/info 统一状态查询、历史 / 精华 / 末条消息、
//! 以及小房间暗号校验（发言与删帖位于 `room_send` 模块）。
//!
//! 核心缓存：room/info 5s 短缓存，server 资料与频道列表 5min。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::identity;
use crate::pocket::{Envelope, PocketAccount};

/// `room/info` 统一出口的观察者：只在回包仍是该频道当前缓存时通知（供未读门禁真相源同步）。
type RoomInspectListener = Arc<dyn Fn(&str, &RoomChannelState) + Send + Sync>;

const ORIGIN: &str = "https://pocketapi.48.cn";
const SERVER_JUMP_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/server/jump";
/// 删除自己发出的房间消息（走 HTTP，不走 QChat）。
pub const ROOM_MSG_DELETE_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/msg/delete";
const ROOM_INFO_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/room/info";
/// 关注成员 userId → serverId 映射（Android 聚聚 login 流程）。
const TEAM_STAR_SERVER_MAP_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/star/server/map/get";
/// team server 分区与列表（左列房间头像取 serverIcon）。
const TEAM_TAB_LIST_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/tab/list";
const TEAM_SERVER_LIST_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/server/list";
const ROOM_ANSWER_VERIFY_URL: &str =
    "https://pocketapi.48.cn/im/api/v1/team/channel/question/answer/verify";
const SEINE_SERVER_DETAIL_URL: &str = "https://pocketapi.48.cn/im/api/seine/server/detail";
const ROOM_MESSAGE_MEMBER_URL: &str =
    "https://pocketapi.48.cn/im/api/v1/team/message/list/homeowner";
const ROOM_MESSAGE_ALL_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/message/list/all";
const ROOM_ESSENCE_MESSAGE_URL: &str =
    "https://pocketapi.48.cn/im/api/v1/team/essence/message/list";
const ROOM_LAST_MESSAGE_URL: &str =
    "https://pocketapi.48.cn/im/api/v1/team/classic/last/message/get";

/// 消息分页条数（与前端 `ROOM_MESSAGE_LIMIT` 同值，供列表拉取与未读计数共用）
pub const ROOM_MESSAGE_LIMIT: i64 = 50;
/// `room/info` 原始回包短缓存：权限 / 门禁 / 题面 / 房主反查共用 5 秒，避免进房链路重复探测同一频道
const ROOM_INFO_TTL: Duration = Duration::from_secs(5);
/// 频道与 server 详情缓存（server/detail，渲染层与未读枚举共用）
const SERVER_CHANNEL_TTL: Duration = Duration::from_secs(5 * 60);
/// 关注成员 → serverId 映射缓存：空映射不缓存（接口异常 / 无映射时回退逐个 jump）
const STAR_SERVER_MAP_TTL: Duration = Duration::from_secs(5 * 60);
/// team server 分区 / 列表图标缓存
const SERVER_ICON_TTL: Duration = Duration::from_secs(5 * 60);
const SERVER_TAB_CONCURRENCY: usize = 3;

/// 账号接口地址越界校验用（与 `pocket.rs` 的 ORIGIN 一致）。
#[allow(dead_code)]
const _ORIGIN_CHECK: &str = ORIGIN;

/// 空频道占位多久后重试解析（成员开通 / 关闭房间不频繁，30 分钟足够；
/// 与 Electron `EMPTY_CHANNEL_TTL` 同值）
const EMPTY_CHANNEL_TTL: Duration = Duration::from_secs(30 * 60);
// 关注人数通常在个位数，逐个解析已足够快；不再手写并发池
// （Electron 用 RESOLVE_CONCURRENCY = 4 限制并发，这里顺序执行同样不会打爆出口限流）

/// 频道缓存的落盘形态：`server/jump` 的结果几乎不变，冷启动不该重跑一遍。
#[derive(serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredChannels {
    #[serde(default)]
    version: u32,
    /// userId → { serverId, channelId, resolvedAt（unix ms） }
    #[serde(default)]
    channels: HashMap<String, StoredChannelEntry>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredChannelEntry {
    server_id: String,
    channel_id: String,
    resolved_at: i64,
}

const CHANNEL_CACHE_VERSION: u32 = 1;
const CHANNEL_CACHE_FILE: &str = "pocket48-room-channels.json";
/// 落盘条目的最长信任期：超过就重解析（房间可能换过频道）
const STORED_CHANNEL_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// 频道自定义信息（seine 频道详情的 channelCustom）。
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketServerChannelCustom {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_pocket_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_function_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mina_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_type: Option<String>,
}

/// team server 下的频道：channelId + 服务端频道名 + 可用于过滤的元数据。
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketServerChannel {
    pub channel_id: String,
    pub channel_name: String,
    /// 0 = 系统频道，1 = 自定义频道；缺失 = 回包没给
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub channel_type: Option<i64>,
    /// 频道图标（seine GroupChannel.icon）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// 频道自定义元数据（类型 / 功能 / 图标）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_custom: Option<PocketServerChannelCustom>,
    /// 频道房主 userId（部分回包提供；缺失 = 无法据此归属）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<i64>,
}

/// team server 资料 + 频道列表（seine server/detail 的 chatServerInfo 与 channelInfoList）。
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketServerDetail {
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_default_icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_bg_wall_img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_owner_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fans_num: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guard_num: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guard_icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guard_name: Option<String>,
    /// 当前登录用户对该 server 的关注天数
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visitor_follow_days: Option<String>,
    /// 当前登录用户的连续守护天数
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visitor_card_month_days: Option<String>,
    pub channels: Vec<PocketServerChannel>,
}

/// 房间服务器图标（team/server/list 的 serverIcon）。
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomServerIcon {
    pub server_id: String,
    pub avatar: String,
}

#[derive(Clone)]
struct ChannelEntry {
    server_id: String,
    channel_id: String,
    resolved_at: Instant,
    /// 空占位来源：star-map = 关注成员映射里没有（短 TTL 重试）
    negative_source: Option<&'static str>,
}

/// 星图映射缓存里没有占位多久后重试：映射本身缓存 5 分钟，不能锁 30 分钟。
const STAR_MAP_MISS_TTL: Duration = Duration::from_secs(5 * 60);

/// 服务器列表回包解析出的 serverId → serverIcon。
type ServerIconMap = HashMap<String, String>;
/// 带写入时刻的图标映射（tab 级缓存）。
type TimedServerIconMap = (Instant, ServerIconMap);
/// 同一成员的在途 `server/jump` 合并表（会话代际 + userId）。
type RoomChannelKey = (u64, i64);
type RoomChannelInflightMap = HashMap<RoomChannelKey, Arc<RoomChannelInflight>>;

pub struct RoomCache {
    /// `room/info` 原始回包短缓存（channelId 为键）与同频道在途请求串行合并
    room_info: Mutex<HashMap<String, (Instant, Envelope)>>,
    room_info_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    room_info_generation: AtomicU64,
    /// 统一状态查询观察者（桥层注入 -> 未读小房间门禁 / 冷却同步）。
    inspect_listener: Mutex<Option<RoomInspectListener>>,
    /// `userId → 房间频道` 缓存（批量解析用）；空频道按 TTL 重试
    channels: Mutex<HashMap<i64, ChannelEntry>>,
    /// 落盘路径；`None` = 不持久化（单测 / 探针隔离目录）
    path: Option<PathBuf>,
    /// serverId → 完整 server/detail（频道名 / 图标 / 资料卡共用；TTL 5 分钟）
    server_details: Mutex<HashMap<String, (Instant, PocketServerDetail)>>,
    /// 同一 server 的在途详情请求串行合并：后到者拿到前者的缓存
    server_detail_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 关注成员 → serverId 映射缓存（空映射不缓存）
    star_server_map: Mutex<Option<(Instant, HashMap<String, String>)>>,
    star_server_map_lock: tokio::sync::Mutex<()>,
    star_map_generation: AtomicU64,
    /// team/tab/list 的分区 id
    server_tabs: Mutex<Option<(Instant, Vec<i64>)>>,
    server_tabs_lock: tokio::sync::Mutex<()>,
    /// 分区 tabId → (serverId → serverIcon)
    server_icons_by_tab: Mutex<HashMap<i64, TimedServerIconMap>>,
    server_icons_tab_locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
    /// serverId → serverIcon：server/detail 与 team/server/list 两个来源汇总
    server_icon_by_server: Mutex<HashMap<String, (Instant, String)>>,
    server_icon_generation: AtomicU64,
}

impl Default for RoomCache {
    fn default() -> Self {
        Self::new()
    }
}

impl RoomCache {
    pub fn new() -> Self {
        Self {
            room_info: Mutex::new(HashMap::new()),
            room_info_locks: Mutex::new(HashMap::new()),
            room_info_generation: AtomicU64::new(0),
            inspect_listener: Mutex::new(None),
            channels: Mutex::new(HashMap::new()),
            path: None,
            server_details: Mutex::new(HashMap::new()),
            server_detail_locks: Mutex::new(HashMap::new()),
            star_server_map: Mutex::new(None),
            star_server_map_lock: tokio::sync::Mutex::new(()),
            star_map_generation: AtomicU64::new(0),
            server_tabs: Mutex::new(None),
            server_tabs_lock: tokio::sync::Mutex::new(()),
            server_icons_by_tab: Mutex::new(HashMap::new()),
            server_icons_tab_locks: Mutex::new(HashMap::new()),
            server_icon_by_server: Mutex::new(HashMap::new()),
            server_icon_generation: AtomicU64::new(0),
        }
    }

    /// 带落盘：启动时把上次的频道映射读回内存，之后每次写入都原子落盘。
    ///
    /// 只缓存**有频道**的条目；空占位（没开过播的成员）不落盘，
    /// 那种信息随时会变，存下来只会让下次启动多猜一次。
    pub fn load(dir: &Path) -> Self {
        let cache = Self {
            path: Some(dir.join(CHANNEL_CACHE_FILE)),
            ..Self::new()
        };
        cache.restore();
        cache
    }

    fn restore(&self) {
        let Some(path) = &self.path else {
            return;
        };
        let Ok(text) = std::fs::read_to_string(path) else {
            return;
        };
        let Ok(stored) = serde_json::from_str::<StoredChannels>(&text) else {
            // 结构升级 / 文件损坏：当作没有缓存，下次写入会覆盖
            return;
        };
        if stored.version != CHANNEL_CACHE_VERSION {
            return;
        }
        let now_ms = now_millis();
        let mut restored = 0usize;
        if let Ok(mut guard) = self.channels.lock() {
            for (user_id, entry) in stored.channels {
                let Ok(user_id) = user_id.parse::<i64>() else {
                    continue;
                };
                if entry.channel_id.is_empty() {
                    continue;
                }
                let age_ms = now_ms.saturating_sub(entry.resolved_at);
                if age_ms < 0 || age_ms as u64 > STORED_CHANNEL_TTL.as_millis() as u64 {
                    continue;
                }
                // `resolved_at` 记的是「解析时刻」。把落盘的年龄折回去，
                // 让它在 `persist` 里算出的年龄与真实一致，寿命不因重启而重置。
                let restored_at = Instant::now()
                    .checked_sub(Duration::from_millis(age_ms as u64))
                    .unwrap_or_else(Instant::now);
                guard.insert(
                    user_id,
                    ChannelEntry {
                        server_id: entry.server_id,
                        channel_id: entry.channel_id,
                        resolved_at: restored_at,
                        negative_source: None,
                    },
                );
                restored += 1;
            }
        }
        if restored > 0 {
            crate::app_log::log_line(&format!(
                "[room] 频道缓存已恢复 {restored} 条（冷启动不再重解析）"
            ));
        }
    }

    /// 把当前有频道的条目原子写盘（tmp + rename）。失败只记日志，不影响功能。
    fn persist(&self) {
        let Some(path) = &self.path else {
            return;
        };
        let stored = {
            let Ok(guard) = self.channels.lock() else {
                return;
            };
            let now = Instant::now();
            let mut channels = HashMap::with_capacity(guard.len());
            for (user_id, entry) in guard.iter() {
                // 空占位不落盘；过期的也不落
                if entry.channel_id.is_empty() {
                    continue;
                }
                let age = now.saturating_duration_since(entry.resolved_at);
                if age > STORED_CHANNEL_TTL {
                    continue;
                }
                channels.insert(
                    user_id.to_string(),
                    StoredChannelEntry {
                        server_id: entry.server_id.clone(),
                        channel_id: entry.channel_id.clone(),
                        resolved_at: now_millis().saturating_sub(age.as_millis() as i64),
                    },
                );
            }
            StoredChannels {
                version: CHANNEL_CACHE_VERSION,
                channels,
            }
        };
        let Ok(text) = serde_json::to_string(&stored) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_err() {
            return;
        }
        if let Err(err) = std::fs::rename(&tmp, path) {
            crate::app_log::log_line(&format!("[room] 频道缓存落盘失败: {err}"));
        }
    }

    fn cached_channel(&self, user_id: i64) -> Option<ChannelEntry> {
        let guard = self.channels.lock().ok()?;
        let entry = guard.get(&user_id)?;
        // 有效频道与落盘口径一致按 STORED_CHANNEL_TTL 过期；空占位按来源使用短/长 TTL 重试
        if !entry.channel_id.is_empty() {
            (entry.resolved_at.elapsed() < STORED_CHANNEL_TTL).then(|| entry.clone())
        } else {
            let ttl = if entry.negative_source == Some("star-map") {
                STAR_MAP_MISS_TTL
            } else {
                EMPTY_CHANNEL_TTL
            };
            (entry.resolved_at.elapsed() < ttl).then(|| entry.clone())
        }
    }

    fn store_channel(&self, user_id: i64, server_id: String, channel_id: String) {
        if let Ok(mut guard) = self.channels.lock() {
            guard.insert(
                user_id,
                ChannelEntry {
                    server_id,
                    channel_id,
                    resolved_at: Instant::now(),
                    negative_source: None,
                },
            );
        }
        self.persist();
    }

    /// 作废单个成员的频道缓存（频道探测连续失败 / 换房重解析前调用），避免重解析拿到旧缓存。
    pub fn invalidate_channel(&self, user_id: i64) {
        let removed = self
            .channels
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(&user_id))
            .is_some();
        if removed {
            self.persist();
        }
    }

    /// 写入无房间空占位（star-map 来源用短 TTL 重试；其它空占位走默认长 TTL）。
    fn store_channel_placeholder(&self, user_id: i64, negative_source: Option<&'static str>) {
        if let Ok(mut guard) = self.channels.lock() {
            guard.insert(
                user_id,
                ChannelEntry {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: Instant::now(),
                    negative_source,
                },
            );
        }
    }

    fn server_detail_lock(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .server_detail_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn tab_icons_lock(&self, tab_id: i64) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .server_icons_tab_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(tab_id)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn cached_server_detail(&self, server_id: &str) -> Option<PocketServerDetail> {
        let guard = self.server_details.lock().ok()?;
        let (at, detail) = guard.get(server_id)?;
        (at.elapsed() < SERVER_CHANNEL_TTL).then(|| detail.clone())
    }

    fn store_server_detail(&self, detail: PocketServerDetail) {
        if let Ok(mut guard) = self.server_details.lock() {
            guard.insert(detail.server_id.clone(), (Instant::now(), detail));
        }
    }

    /// 从本地 `server/detail` 或 `room/info` 缓存读取频道名（只读内存，不触发网络）。
    pub fn cached_channel_name(&self, server_id: &str, channel_id: &str) -> Option<String> {
        let channel_id = channel_id.trim();
        if channel_id.is_empty() {
            return None;
        }
        let server_id = server_id.trim();
        if !server_id.is_empty()
            && let Some(detail) = self.cached_server_detail(server_id)
            && let Some(name) = detail
                .channels
                .iter()
                .find(|channel| channel.channel_id == channel_id)
                .map(|channel| channel.channel_name.trim())
                .filter(|name| !name.is_empty())
        {
            return Some(name.to_string());
        }
        self.cached_room_info(channel_id)
            .and_then(|envelope| envelope.content)
            .and_then(|content| {
                content
                    .get("channelInfo")
                    .and_then(|info| info.get("channelName"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
            })
    }

    fn server_icon_generation(&self) -> u64 {
        self.server_icon_generation.load(Ordering::SeqCst)
    }

    /// 记录单个 server 图标；空值 / 旧会话回包忽略，避免串号。
    fn remember_server_icon(&self, server_id: &str, avatar: &str, generation: u64) {
        if generation != self.server_icon_generation() {
            return;
        }
        let id = server_id.trim();
        let value = avatar.trim();
        if !id.is_empty()
            && !value.is_empty()
            && let Ok(mut guard) = self.server_icon_by_server.lock()
        {
            guard.insert(id.to_string(), (Instant::now(), value.to_string()));
        }
    }

    /// server/detail 也带 serverIcon；汇总进同一个 serverId 图标索引。
    fn remember_detail_icon(&self, detail: &PocketServerDetail, generation: u64) {
        if let Some(raw) = detail
            .server_icon
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| {
                detail
                    .server_default_icon
                    .as_deref()
                    .filter(|value| !value.trim().is_empty())
            })
        {
            self.remember_server_icon(&detail.server_id, raw, generation);
        }
    }

    fn cached_server_icon(&self, server_id: &str) -> Option<String> {
        let guard = self.server_icon_by_server.lock().ok()?;
        let (at, avatar) = guard.get(server_id)?;
        (at.elapsed() < SERVER_ICON_TTL).then(|| avatar.clone())
    }

    fn cached_star_server_map(&self) -> Option<HashMap<String, String>> {
        let guard = self.star_server_map.lock().ok()?;
        let (at, map) = guard.as_ref()?;
        (at.elapsed() < STAR_SERVER_MAP_TTL).then(|| map.clone())
    }

    fn store_star_server_map(&self, map: HashMap<String, String>) {
        if let Ok(mut guard) = self.star_server_map.lock() {
            *guard = Some((Instant::now(), map));
        }
    }

    /// 关注 / 取关后调用：下一次解析立即重拉映射，避免新关注成员被旧映射挡住。
    pub fn invalidate_star_server_map(&self) {
        self.star_map_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.star_server_map.lock() {
            *guard = None;
        }
    }

    fn cached_server_tabs(&self) -> Option<Vec<i64>> {
        let guard = self.server_tabs.lock().ok()?;
        let (at, ids) = guard.as_ref()?;
        (at.elapsed() < SERVER_ICON_TTL).then(|| ids.clone())
    }

    fn store_server_tabs(&self, ids: Vec<i64>) {
        if let Ok(mut guard) = self.server_tabs.lock() {
            *guard = Some((Instant::now(), ids));
        }
    }

    fn cached_server_tab_icons(&self, tab_id: i64) -> Option<HashMap<String, String>> {
        let guard = self.server_icons_by_tab.lock().ok()?;
        let (at, icons) = guard.get(&tab_id)?;
        (at.elapsed() < SERVER_ICON_TTL).then(|| icons.clone())
    }

    fn store_server_tab_icons(&self, tab_id: i64, icons: HashMap<String, String>) {
        if let Ok(mut guard) = self.server_icons_by_tab.lock() {
            guard.insert(tab_id, (Instant::now(), icons));
        }
    }

    fn room_info_lock(&self, channel_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .room_info_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(channel_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn cached_room_info(&self, channel_id: &str) -> Option<Envelope> {
        let guard = self.room_info.lock().ok()?;
        let (at, envelope) = guard.get(channel_id)?;
        (at.elapsed() < ROOM_INFO_TTL).then(|| envelope.clone())
    }

    /// 设置 / 清除统一状态查询观察者。
    pub fn set_inspect_listener(&self, listener: Option<RoomInspectListener>) {
        *self
            .inspect_listener
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = listener;
    }

    /// 回包是否仍是该频道缓存中的当前结果：force 刷新 / 失效作废的旧在途回包为 false，
    /// 不得用它改写门禁、冷却等进程级真相源。
    fn room_info_is_current(&self, channel_id: &str, envelope: &Envelope) -> bool {
        self.room_info
            .lock()
            .ok()
            .and_then(|guard| {
                guard
                    .get(channel_id)
                    .map(|(_, current)| current == envelope)
            })
            .unwrap_or(false)
    }

    fn notify_inspect(&self, channel_id: &str, envelope: &Envelope, state: &RoomChannelState) {
        if !self.room_info_is_current(channel_id, envelope) {
            return;
        }
        let listener = self
            .inspect_listener
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener(channel_id, state);
        }
    }

    /// 失效 `room/info` 短缓存：传 channelId 只清该频道，不传清全部。
    /// 同时推进世代号，使失效前发起、尚未返回的在途请求不得写回缓存。
    pub fn invalidate_room_info(&self, channel_id: Option<&str>) {
        self.room_info_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.room_info.lock() {
            match channel_id {
                Some(id) => {
                    guard.remove(id);
                }
                None => guard.clear(),
            }
        }
    }

    /// 登出 / 切号时清空账号维度的 room/info、服务器详情与图标缓存。
    pub fn clear_account_cache(&self) {
        self.invalidate_room_info(None);
        if let Ok(mut guard) = self.server_details.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.server_detail_locks.lock() {
            guard.clear();
        }
        self.star_map_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.star_server_map.lock() {
            *guard = None;
        }
        self.server_icon_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.server_tabs.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.server_icons_by_tab.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.server_icons_tab_locks.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.server_icon_by_server.lock() {
            guard.clear();
        }
    }
}

fn read_channel_text(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(|_| number.to_string()),
        _ => None,
    }
}

/// 只认明确的整数 / 整数字符串；null、空串、非数字不能变成 0。
fn parse_integer_value(value: Option<&Value>) -> Option<i64> {
    let integral = |number: f64| {
        (number.is_finite()
            && number.fract() == 0.0
            && number >= i64::MIN as f64
            && number <= i64::MAX as f64)
            .then_some(number as i64)
    };
    match value {
        Some(Value::Number(number)) => number.as_f64().and_then(integral),
        Some(Value::String(text)) => text.trim().parse::<f64>().ok().and_then(integral),
        _ => None,
    }
}

fn parse_positive_integer(value: Option<&Value>) -> Option<i64> {
    parse_integer_value(value).filter(|number| *number > 0)
}

/// 频道数字字段只认明确的数字 / 整数字符串；null、空串不能变成 0。
pub fn read_channel_number(value: Option<&Value>) -> Option<i64> {
    parse_integer_value(value)
}

fn parse_channel_custom(raw: Option<&Value>) -> Option<PocketServerChannelCustom> {
    let object = raw.and_then(Value::as_object)?;
    let custom = PocketServerChannelCustom {
        channel_pocket_type: read_channel_text(object.get("channelPocketType")),
        channel_function_type: read_channel_text(object.get("channelFunctionType")),
        channel_icon: read_channel_text(object.get("channelIcon")),
        channel_status: read_channel_text(object.get("channelStatus")),
        jump_path: read_channel_text(object.get("jumpPath")),
        mina_id: read_channel_text(object.get("minaId")),
        open_type: read_channel_text(object.get("openType")),
    };
    let has_value = [
        custom.channel_pocket_type.is_some(),
        custom.channel_function_type.is_some(),
        custom.channel_icon.is_some(),
        custom.channel_status.is_some(),
        custom.jump_path.is_some(),
        custom.mina_id.is_some(),
        custom.open_type.is_some(),
    ]
    .into_iter()
    .any(|present| present);
    has_value.then_some(custom)
}

fn parse_server_channel(item: &Value) -> Option<PocketServerChannel> {
    let object = item.as_object()?;
    let channel_id = loose_text(object.get("channelId"));
    if channel_id.is_empty() {
        return None;
    }
    Some(PocketServerChannel {
        channel_id,
        channel_name: loose_text(object.get("channelName")),
        channel_type: parse_integer_value(object.get("type")),
        icon: read_channel_text(object.get("icon")),
        channel_custom: parse_channel_custom(object.get("channelCustom")),
        owner_id: parse_positive_integer(object.get("ownerId")),
    })
}

/// 解析 team/star/server/map/get 回包：`content.userServerMap` 为 userId → serverId。
fn parse_star_server_map(content: Option<&Value>) -> HashMap<String, String> {
    let Some(map) = content
        .and_then(|value| value.get("userServerMap"))
        .and_then(Value::as_object)
    else {
        return HashMap::new();
    };
    let mut parsed = HashMap::new();
    for (raw_user_id, raw_server_id) in map {
        let user_id = raw_user_id.trim();
        if user_id.is_empty() {
            continue;
        }
        let server_id = match raw_server_id {
            Value::String(text) => text.trim().to_string(),
            Value::Number(number) => number.to_string(),
            _ => continue,
        };
        if !server_id.is_empty() {
            parsed.insert(user_id.to_string(), server_id);
        }
    }
    parsed
}

/// 解析 team/server/list 回包：优先 serverIcon，缺失时退 serverDefaultIcon。
fn parse_server_icons(content: Option<&Value>) -> HashMap<String, String> {
    let Some(content) = content else {
        return HashMap::new();
    };
    let raw_list = content
        .get("serverApiList")
        .and_then(Value::as_array)
        .or_else(|| content.get("userTeamServerList").and_then(Value::as_array));
    let Some(raw_list) = raw_list else {
        return HashMap::new();
    };
    let mut icons = HashMap::new();
    for item in raw_list {
        let Some(object) = item.as_object() else {
            continue;
        };
        let server_id = loose_text(object.get("serverId"));
        if server_id.is_empty() {
            continue;
        }
        let icon = ["serverIcon", "serverDefaultIcon"]
            .into_iter()
            .find_map(|key| {
                let Some(Value::String(text)) = object.get(key) else {
                    return None;
                };
                let trimmed = text.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            });
        if let Some(icon) = icon {
            icons.insert(server_id, icon);
        }
    }
    icons
}

/// 解析 team/tab/list 回包：只取合法正整数 tabId 并去重。
fn parse_server_tab_ids(content: Option<&Value>) -> Vec<i64> {
    let Some(list) = content
        .and_then(|value| value.get("serverTabList"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for item in list {
        let Some(object) = item.as_object() else {
            continue;
        };
        let Some(tab_id) = parse_positive_integer(object.get("tabId")) else {
            continue;
        };
        if seen.insert(tab_id) {
            ids.push(tab_id);
        }
    }
    ids
}

fn parse_server_info(server_id: &str, raw: Option<&Value>) -> PocketServerDetail {
    let object = raw.and_then(Value::as_object);
    let get = |key: &str| object.and_then(|map| map.get(key));
    PocketServerDetail {
        server_id: read_channel_text(get("serverId")).unwrap_or_else(|| server_id.to_string()),
        server_name: read_channel_text(get("serverName")),
        server_icon: read_channel_text(get("serverIcon")),
        server_default_icon: read_channel_text(get("serverDefaultIcon")),
        server_bg_wall_img: read_channel_text(get("serverBgWallImg")),
        server_owner: read_channel_text(get("serverOwner")),
        server_owner_name: read_channel_text(get("serverOwnerName")),
        fans_num: read_channel_text(get("fansNum")),
        guard_num: read_channel_text(get("guardNum")),
        guard_icon: read_channel_text(get("guardIcon")),
        guard_name: read_channel_text(get("guardName")),
        visitor_follow_days: None,
        visitor_card_month_days: None,
        channels: Vec::new(),
    }
}

fn parse_server_detail(server_id: &str, content: Option<&Value>) -> PocketServerDetail {
    let Some(content) = content else {
        return PocketServerDetail {
            server_id: server_id.to_string(),
            channels: Vec::new(),
            ..Default::default()
        };
    };
    let mut detail = parse_server_info(server_id, content.get("chatServerInfo"));
    if let Some(visitor) = content.get("visitorInfo").and_then(Value::as_object) {
        detail.visitor_follow_days = read_channel_text(visitor.get("visitorFollowDays"));
        detail.visitor_card_month_days = read_channel_text(visitor.get("visitorCardMonthDays"));
    }
    detail.channels = content
        .get("channelInfoList")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(parse_server_channel).collect())
        .unwrap_or_default();
    detail
}

fn is_auth_error(err: &str) -> bool {
    err.contains("登录已过期") || err.contains("登录状态已变更")
}

/// 关注成员 userId → serverId 映射（带缓存与并发合并）；未登录返回空对象。
pub async fn star_server_map(
    cache: &RoomCache,
    pocket: &PocketAccount,
) -> Result<HashMap<String, String>, String> {
    if pocket.token().is_none() {
        return Ok(HashMap::new());
    }
    if let Some(map) = cache.cached_star_server_map() {
        return Ok(map);
    }
    let _guard = cache.star_server_map_lock.lock().await;
    if let Some(map) = cache.cached_star_server_map() {
        return Ok(map);
    }
    let generation = cache.star_map_generation.load(Ordering::SeqCst);
    let map = fetch_star_server_map(pocket).await?;
    if !map.is_empty() && generation == cache.star_map_generation.load(Ordering::SeqCst) {
        cache.store_star_server_map(map.clone());
    }
    Ok(map)
}

async fn fetch_star_server_map(pocket: &PocketAccount) -> Result<HashMap<String, String>, String> {
    let Some(envelope) = pocket
        .post_room(TEAM_STAR_SERVER_MAP_URL, &json!({}))
        .await?
    else {
        return Ok(HashMap::new());
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取关注成员房间映射失败"));
    }
    Ok(parse_star_server_map(envelope.content.as_ref()))
}

/// team server 资料与全部频道（页签频道名 / 图标、频道资料卡与未读枚举共用）。
pub async fn server_detail(
    cache: &RoomCache,
    pocket: &PocketAccount,
    server_id: &str,
    force: bool,
) -> Result<PocketServerDetail, String> {
    if server_id.is_empty() || pocket.token().is_none() {
        return Ok(PocketServerDetail {
            server_id: server_id.to_string(),
            channels: Vec::new(),
            ..Default::default()
        });
    }
    let generation = cache.server_icon_generation();
    if !force && let Some(detail) = cache.cached_server_detail(server_id) {
        cache.remember_detail_icon(&detail, generation);
        return Ok(detail);
    }
    let lock = cache.server_detail_lock(server_id);
    let _guard = lock.lock().await;
    if !force && let Some(detail) = cache.cached_server_detail(server_id) {
        cache.remember_detail_icon(&detail, generation);
        return Ok(detail);
    }
    let detail = fetch_server_detail(pocket, server_id).await?;
    if generation == cache.server_icon_generation() {
        cache.store_server_detail(detail.clone());
    }
    cache.remember_detail_icon(&detail, generation);
    Ok(detail)
}

async fn fetch_server_detail(
    pocket: &PocketAccount,
    server_id: &str,
) -> Result<PocketServerDetail, String> {
    // seine 服务不认口袋48 身份：只对这条请求覆盖整套塞纳河48 特征头。
    let seine_headers = identity::seine_identity_headers(pocket.device_id());
    let seine_extra: Vec<(&str, &str)> = seine_headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let Some(envelope) = pocket
        .post_room_with_headers(
            SEINE_SERVER_DETAIL_URL,
            &json!({ "serverId": api_id(server_id) }),
            &seine_extra,
        )
        .await?
    else {
        return Ok(PocketServerDetail {
            server_id: server_id.to_string(),
            channels: Vec::new(),
            ..Default::default()
        });
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取频道列表失败"));
    }
    Ok(parse_server_detail(server_id, envelope.content.as_ref()))
}

/// 兼容旧调用方：只取 server 下的频道列表（与 [`server_detail`] 共用缓存）。
pub async fn server_channels(
    cache: &RoomCache,
    pocket: &PocketAccount,
    server_id: &str,
    force: bool,
) -> Result<Vec<PocketServerChannel>, String> {
    Ok(server_detail(cache, pocket, server_id, force)
        .await?
        .channels)
}

async fn fetch_server_tab_ids(pocket: &PocketAccount) -> Result<Vec<i64>, String> {
    let Some(envelope) = pocket.post_room(TEAM_TAB_LIST_URL, &json!({})).await? else {
        return Ok(Vec::new());
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取服务端分区失败"));
    }
    Ok(parse_server_tab_ids(envelope.content.as_ref()))
}

async fn server_tab_ids(cache: &RoomCache, pocket: &PocketAccount) -> Result<Vec<i64>, String> {
    if let Some(ids) = cache.cached_server_tabs() {
        return Ok(ids);
    }
    let _guard = cache.server_tabs_lock.lock().await;
    if let Some(ids) = cache.cached_server_tabs() {
        return Ok(ids);
    }
    let generation = cache.server_icon_generation();
    let ids = fetch_server_tab_ids(pocket).await?;
    if generation == cache.server_icon_generation() {
        cache.store_server_tabs(ids.clone());
    }
    Ok(ids)
}

async fn fetch_server_tab_icons(
    pocket: &PocketAccount,
    tab_id: i64,
) -> Result<HashMap<String, String>, String> {
    let Some(envelope) = pocket
        .post_room(TEAM_SERVER_LIST_URL, &json!({ "tabId": tab_id }))
        .await?
    else {
        return Ok(HashMap::new());
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取服务端列表失败"));
    }
    Ok(parse_server_icons(envelope.content.as_ref()))
}

async fn server_tab_icons(
    cache: &RoomCache,
    pocket: &PocketAccount,
    tab_id: i64,
) -> Result<HashMap<String, String>, String> {
    if let Some(icons) = cache.cached_server_tab_icons(tab_id) {
        return Ok(icons);
    }
    let lock = cache.tab_icons_lock(tab_id);
    let _guard = lock.lock().await;
    if let Some(icons) = cache.cached_server_tab_icons(tab_id) {
        return Ok(icons);
    }
    let generation = cache.server_icon_generation();
    let icons = fetch_server_tab_icons(pocket, tab_id).await?;
    if generation == cache.server_icon_generation() {
        cache.store_server_tab_icons(tab_id, icons.clone());
    }
    Ok(icons)
}

/// 拉取指定房间的服务器图标（serverId → serverIcon）。先用 server/detail 回填的图标直接命中，
/// 其余才查 tab 下 server 列表；找到即提前结束。单分区失败只记日志，登录过期上抛。
pub async fn room_server_icons(
    cache: &RoomCache,
    pocket: &PocketAccount,
    server_ids: &[String],
) -> Result<Vec<PocketRoomServerIcon>, String> {
    if pocket.token().is_none() {
        return Ok(Vec::new());
    }
    let mut targets: Vec<String> = Vec::new();
    for raw in server_ids {
        let server_id = raw.trim();
        if !server_id.is_empty() && !targets.iter().any(|item| item == server_id) {
            targets.push(server_id.to_string());
        }
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let generation = cache.server_icon_generation();
    let mut found: HashMap<String, String> = HashMap::new();
    let mut wanted: HashSet<String> = HashSet::new();
    for server_id in &targets {
        if let Some(avatar) = cache.cached_server_icon(server_id) {
            found.insert(server_id.clone(), avatar);
        } else {
            wanted.insert(server_id.clone());
        }
    }
    if !wanted.is_empty() {
        let tab_ids = server_tab_ids(cache, pocket).await?;
        let mut index = 0;
        while index < tab_ids.len() && !wanted.is_empty() {
            let end = (index + SERVER_TAB_CONCURRENCY).min(tab_ids.len());
            let batch = tab_ids[index..end].to_vec();
            index = end;
            let mut pages: Vec<Option<HashMap<String, String>>> = Vec::with_capacity(batch.len());
            for tab_id in batch {
                match server_tab_icons(cache, pocket, tab_id).await {
                    Ok(icons) => pages.push(Some(icons)),
                    Err(err) => {
                        if is_auth_error(&err) {
                            return Err(err);
                        }
                        crate::app_log::log_line(&format!(
                            "[pocket-auth] 拉取 team server 列表失败 tab={tab_id}: {err}"
                        ));
                        pages.push(None);
                    }
                }
            }
            for icons in pages.into_iter().flatten() {
                let current: Vec<String> = wanted.iter().cloned().collect();
                for server_id in current {
                    let Some(avatar) = icons
                        .get(&server_id)
                        .map(|value| value.trim())
                        .filter(|value| !value.is_empty())
                    else {
                        continue;
                    };
                    found.insert(server_id.clone(), avatar.to_string());
                    cache.remember_server_icon(&server_id, avatar, generation);
                    wanted.remove(&server_id);
                }
            }
        }
    }
    Ok(targets
        .into_iter()
        .filter_map(|server_id| {
            found
                .remove(&server_id)
                .map(|avatar| PocketRoomServerIcon { server_id, avatar })
        })
        .collect())
}

/// 当前毫秒时刻（落盘时间戳用）。
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct RoomChannelInflight {
    result: tokio::sync::watch::Sender<Option<Result<Value, String>>>,
}

fn room_channel_inflight() -> &'static Mutex<RoomChannelInflightMap> {
    static INFLIGHT: OnceLock<Mutex<RoomChannelInflightMap>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

struct RoomChannelGuard {
    key: RoomChannelKey,
    inflight: Arc<RoomChannelInflight>,
}

impl Drop for RoomChannelGuard {
    fn drop(&mut self) {
        let mut map = room_channel_inflight()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map
            .get(&self.key)
            .is_some_and(|current| Arc::ptr_eq(current, &self.inflight))
        {
            map.remove(&self.key);
        }
    }
}

async fn fetch_room_channel(pocket: &PocketAccount, user_id: i64) -> Result<Value, String> {
    let Some(envelope) = pocket
        .post_room(
            SERVER_JUMP_URL,
            &json!({ "starId": user_id, "targetType": 1 }),
        )
        .await?
    else {
        return Ok(json!({ "serverId": "", "channelId": "" }));
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取房间频道失败"));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    Ok(json!({
        "serverId": loose_text(content.get("serverId")),
        "channelId": loose_text(content.get("channelId")),
    }))
}

/// 房间频道（`{ serverId, channelId }`）。
///
/// 同一成员并发请求共用一次 `server/jump`（房间页 / 未读检测 / IPC 可能同时命中），
/// 失败不缓存，调用方各自处理错误；会话代际变化后旧请求不会串给新账号。
pub async fn room_channel(pocket: &PocketAccount, user_id: i64) -> Result<Value, String> {
    if pocket.token().is_none() {
        return Ok(json!({ "serverId": "", "channelId": "" }));
    }
    let key = (pocket.session_generation(), user_id);
    loop {
        enum Role {
            Owner(Arc<RoomChannelInflight>),
            Waiter(tokio::sync::watch::Receiver<Option<Result<Value, String>>>),
        }
        let role = {
            let mut map = room_channel_inflight()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(inflight) = map.get(&key) {
                Role::Waiter(inflight.result.subscribe())
            } else {
                let (result, _) = tokio::sync::watch::channel(None);
                let inflight = Arc::new(RoomChannelInflight { result });
                map.insert(key, inflight.clone());
                Role::Owner(inflight)
            }
        };
        match role {
            Role::Owner(inflight) => {
                let guard = RoomChannelGuard {
                    key,
                    inflight: inflight.clone(),
                };
                let result = fetch_room_channel(pocket, user_id).await;
                let _ = inflight.result.send(Some(result.clone()));
                drop(guard);
                return result;
            }
            Role::Waiter(mut receiver) => loop {
                if let Some(result) = receiver.borrow_and_update().clone() {
                    return result;
                }
                if receiver.changed().await.is_err() {
                    break;
                }
            },
        }
    }
}

/// 优先复用 `RoomCache` 频道缓存，未命中时再走 `room_channel`（带在途去重）并回填缓存。
/// 供 `unread` 模块与房间页共享频道解析结果，避免重复调用 `server/jump`。
pub async fn room_channel_cached(
    cache: &RoomCache,
    pocket: &PocketAccount,
    user_id: i64,
) -> Result<Value, String> {
    if pocket.token().is_none() {
        return Ok(json!({ "serverId": "", "channelId": "" }));
    }
    if let Some(entry) = cache
        .cached_channel(user_id)
        .filter(|entry| !entry.channel_id.is_empty() && !entry.server_id.is_empty())
    {
        return Ok(json!({
            "serverId": entry.server_id,
            "channelId": entry.channel_id,
        }));
    }
    let info = room_channel(pocket, user_id).await?;
    let server_id = info
        .get("serverId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let channel_id = info
        .get("channelId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !server_id.is_empty() && !channel_id.is_empty() {
        cache.store_channel(user_id, server_id, channel_id);
    }
    Ok(info)
}

/// 频道解析的并发度：与 `net.rs` 的单域名在途上限一致，再高只会排队。
const CHANNEL_FETCH_CONCURRENCY: usize = 5;

/// 批量解析关注成员的房间频道（`pocketGetRoomChannels`）。
///
/// 只解析未缓存或空占位过期的成员；单个失败记空占位按 TTL 重试，
/// 只有整批全失败且一个有效频道都没有才报错，避免一轮网络抖动清掉已缓存结果。
pub async fn room_channels_batch(
    cache: &RoomCache,
    pocket: &PocketAccount,
    user_ids: &[i64],
) -> Result<Value, String> {
    let mut ids: Vec<i64> = user_ids
        .iter()
        .copied()
        .filter(|id| *id > 0)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();

    let missing: Vec<i64> = ids
        .iter()
        .copied()
        .filter(|id| cache.cached_channel(*id).is_none())
        .collect();
    ids.sort_unstable();

    if !missing.is_empty() {
        // 一次取关注成员 → serverId 映射：映射非空时，不在映射里的成员直接写短 TTL 空占位，
        // 不再逐个 server/jump；映射为空或失败则回退原逻辑（不能因优化影响可用性）。
        let candidates = match star_server_map(cache, pocket).await {
            Ok(map) if !map.is_empty() => {
                let mut candidates = Vec::new();
                for user_id in &missing {
                    if map.contains_key(&user_id.to_string()) {
                        candidates.push(*user_id);
                    } else {
                        cache.store_channel_placeholder(*user_id, Some("star-map"));
                    }
                }
                candidates
            }
            Ok(_) => missing.clone(),
            Err(err) if is_auth_error(&err) => return Err(err),
            Err(err) => {
                crate::app_log::log_line(&format!(
                    "[pocket-unread] 获取关注成员房间映射失败，回退逐成员解析: {err}"
                ));
                missing.clone()
            }
        };
        let attempted = candidates.len();
        if attempted > 0 {
            // 并发解析，但**不无限并发**：`net.rs` 对单域名限制 5 req/s、在途 4，
            // 一次放几十个只会全挤在令牌桶前排队，还容易撞 429。并发度取在途上限。
            let results: Vec<(i64, Result<Value, String>)> = {
                use futures_util::StreamExt;
                futures_util::stream::iter(candidates.iter().copied())
                    .map(|user_id| async move { (user_id, room_channel(pocket, user_id).await) })
                    .buffer_unordered(CHANNEL_FETCH_CONCURRENCY)
                    .collect()
                    .await
            };

            let mut failed = 0usize;
            let mut first_error: Option<String> = None;
            for (user_id, result) in results {
                // 并发窗口内可能已被别的入口（IPC / 检测轮）填上有效频道，不覆盖新结果
                if cache
                    .cached_channel(user_id)
                    .map(|entry| !entry.channel_id.is_empty())
                    .unwrap_or(false)
                {
                    continue;
                }
                match result {
                    Ok(value) => {
                        let server_id = loose_text(value.get("serverId"));
                        let channel_id = loose_text(value.get("channelId"));
                        cache.store_channel(user_id, server_id, channel_id);
                    }
                    Err(err) => {
                        // 登录失效直接上抛，让上层整轮放弃
                        if is_auth_error(&err) {
                            return Err(err);
                        }
                        cache.store_channel(user_id, String::new(), String::new());
                        failed += 1;
                        if first_error.is_none() {
                            first_error = Some(err);
                        }
                    }
                }
            }
            let has_valid = ids.iter().any(|id| {
                cache
                    .cached_channel(*id)
                    .map(|entry| !entry.channel_id.is_empty())
                    .unwrap_or(false)
            });
            // 映射里明确没有的成员会计入 missing 但不进入候选，不能用 missing.len() 判断候选全失败。
            if failed == attempted && !has_valid {
                return Err(first_error.unwrap_or_else(|| "房间频道解析失败".to_string()));
            }
        }
    }

    let items: Vec<Value> = ids
        .iter()
        .map(|id| {
            let entry = cache.cached_channel(*id);
            json!({
                "userId": id,
                "channel": {
                    "serverId": entry.as_ref().map(|entry| entry.server_id.clone()).unwrap_or_default(),
                    "channelId": entry.as_ref().map(|entry| entry.channel_id.clone()).unwrap_or_default(),
                },
            })
        })
        .collect();
    Ok(Value::Array(items))
}

/// `room/info` 统一出口：5 秒短缓存 + 同频道在途请求合并。
/// 失败业务回包也缓存（门禁 / 频道不存在等），避免权限、门禁、题面、房主反查重复探测；
/// 登录失效 / 网络异常不缓存。换号或提交暗号成功会失效缓存。
async fn post_room_info(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
    force: bool,
) -> Result<Option<Envelope>, String> {
    if force {
        // 强制重查：先作废缓存并推进世代号，使此前在途请求的回包不得写回。
        cache.invalidate_room_info(Some(channel_id));
    } else if let Some(cached) = cache.cached_room_info(channel_id) {
        return Ok(Some(cached));
    }
    let lock = cache.room_info_lock(channel_id);
    let _guard = lock.lock().await;
    if !force && let Some(cached) = cache.cached_room_info(channel_id) {
        return Ok(Some(cached));
    }
    let generation = cache.room_info_generation.load(Ordering::SeqCst);
    let Some(envelope) = pocket
        .post_room(ROOM_INFO_URL, &json!({ "channelId": channel_id }))
        .await?
    else {
        return Ok(None);
    };
    if cache.room_info_generation.load(Ordering::SeqCst) == generation
        && let Ok(mut guard) = cache.room_info.lock()
    {
        guard.insert(channel_id.to_string(), (Instant::now(), envelope.clone()));
    }
    Ok(Some(envelope))
}

/// 统一解析 `room/info` 的 `channelInfo` + `userChatConfig`：房主反查与发言权限共用，
/// 大 / 小 / 官方频道一致输出 `channelName` / `ownerName` / `bgImg` / `userChatConfigBgImg` / `roomBgImg` / `bubbleId` 等元数据。
fn parse_room_info_channel_meta(
    channel_id: &str,
    channel_info: &Value,
    content: &Value,
) -> serde_json::Map<String, Value> {
    let info = channel_info.as_object();
    let get = |key: &str| info.and_then(|object| object.get(key));
    let resolved_id = match get("channelId") {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) if number.as_f64().is_some_and(|value| value.is_finite()) => {
            number.to_string()
        }
        _ => String::new(),
    };
    let mut meta = serde_json::Map::new();
    meta.insert(
        "channelId".to_string(),
        json!(if resolved_id.is_empty() {
            channel_id.to_string()
        } else {
            resolved_id
        }),
    );
    for (key, value) in [
        ("channelName", read_channel_text(get("channelName"))),
        ("serverId", read_channel_text(get("serverId"))),
        ("ownerName", read_channel_text(get("ownerName"))),
        ("bgImg", read_channel_text(get("bgImg"))),
        ("functionType", read_channel_text(get("functionType"))),
    ] {
        if let Some(value) = value {
            meta.insert(key.to_string(), json!(value));
        }
    }
    if let Some(owner_id) = parse_positive_integer(get("ownerId")) {
        meta.insert("ownerId".to_string(), json!(owner_id));
    }
    for (key, value) in [
        (
            "channelPocketType",
            read_channel_number(get("channelPocketType")),
        ),
        (
            "pocketAccessMode",
            read_channel_number(get("pocketAccessMode")),
        ),
        ("serverType", read_channel_number(get("serverType"))),
    ] {
        if let Some(value) = value {
            meta.insert(key.to_string(), json!(value));
        }
    }
    let has_msg_board = get("hasMsgBoard")
        .and_then(Value::as_f64)
        .map(|value| value > 0.0);
    meta.insert("hasMsgBoard".to_string(), json!(has_msg_board));
    let user_chat_config = content.get("userChatConfig").and_then(Value::as_object);
    let user_chat_get = |key: &str| user_chat_config.and_then(|object| object.get(key));
    if let Some(bg_img) = read_channel_text(user_chat_get("bgImg")) {
        meta.insert("userChatConfigBgImg".to_string(), json!(bg_img));
    }
    if let Some(room_bg) = read_channel_text(
        content
            .get("roomSetting")
            .and_then(Value::as_object)
            .and_then(|setting| setting.get("roomBg")),
    ) {
        meta.insert("roomBgImg".to_string(), json!(room_bg));
    }
    if let Some(bubble_id) = read_channel_text(user_chat_get("bubbleId")) {
        meta.insert("bubbleId".to_string(), json!(bubble_id));
    }
    meta
}

/// 频道归属反查（`room/info` → `channelInfo.ownerId`）。
///
/// 小房间发现靠它区分「普通频道」与「门禁小房间」：拿到正常回包 = 普通频道；
/// 回包被门禁拦下 = 可能是成员的小房间（见 [`RoomGate`]）。
pub async fn room_channel_owner(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
) -> Result<Value, RoomInfoError> {
    // 归属反查 / 未读自愈 / 小房间主动发现全部复用统一 room/info 出口：
    // 当前缓存回包会通过观察者同步门禁与 403 冷却，不再另走一条不会更新真相源的路径。
    match inspect_room_channel(cache, pocket, channel_id, false).await {
        Ok(RoomChannelState::Ok { meta, .. }) => {
            let mut meta = meta.as_object().cloned().unwrap_or_default();
            meta.entry("serverId".to_string())
                .or_insert_with(|| json!(""));
            meta.entry("ownerId".to_string())
                .or_insert_with(|| json!(0));
            Ok(Value::Object(meta))
        }
        // 未登录沿用旧反查的零归属占位；其余 Missing / Gated 都是可辨识错误。
        Ok(RoomChannelState::Missing { message }) if message == "未登录口袋48账号" => {
            Ok(json!({ "channelId": channel_id, "serverId": "", "ownerId": 0 }))
        }
        Ok(RoomChannelState::Missing { message }) => {
            let gate = classify_room_gate(None, &message);
            Err(RoomInfoError { message, gate })
        }
        Ok(RoomChannelState::Gated { gate, question }) => {
            let message = if gate.message.is_empty() && !question.is_null() {
                question.to_string()
            } else {
                gate.message.clone()
            };
            Err(RoomInfoError { message, gate })
        }
        Err(message) => Err(RoomInfoError::from(message)),
    }
}

/// 小房间的暗号问题（`room/info` 被暗号拦下时，回包 message 内嵌 JSON 信封）。
///
/// 正常回包 = 无门禁（或已通过），返回 `null`；被拦下返回问题；其余业务错误照常上抛。
pub async fn room_question(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
    force: bool,
) -> Result<Value, String> {
    if channel_id.is_empty() {
        return Ok(Value::Null);
    }
    let Some(envelope) = post_room_info(cache, pocket, channel_id, force).await? else {
        return Ok(Value::Null);
    };
    if !room_info_failed(&envelope) {
        return Ok(Value::Null);
    }
    let message = envelope.message.unwrap_or_default();
    match parse_question_envelope(&message) {
        Some(question) => Ok(question),
        None => Err(if message.is_empty() {
            "获取暗号问题失败".to_string()
        } else {
            message
        }),
    }
}

/// 解析 `room/info` 的拦截信封：message 是内嵌 JSON（如 `{"questionId":"596","question":"..."}`）。
pub fn parse_question_envelope(message: &str) -> Option<Value> {
    let trimmed = message.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    let question_id = parsed
        .get("questionId")
        .map(|value| loose_text(Some(value)))?;
    if question_id.is_empty() {
        return None;
    }
    Some(json!({
        "questionId": question_id,
        "question": parsed.get("question").map(|value| loose_text(Some(value))).unwrap_or_default(),
    }))
}

/// 小房间门禁类型（`room/info` 拦下时的业务原因，与渲染层 `PocketRoomGateKind` 同值）：
/// - `question`：暗号题（2001），可本地作答；
/// - `chicken-leg`：赠送门槛（纯文本），不可作答；
/// - `contribution`：贡献 / 守护门槛（2002 / 2003），不可作答，界面不必区分。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomGateKind {
    Question,
    ChickenLeg,
    Contribution,
    Unknown,
}

impl RoomGateKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Question => "question",
            Self::ChickenLeg => "chicken-leg",
            Self::Contribution => "contribution",
            Self::Unknown => "unknown",
        }
    }

    /// 已实测可能是成员小房间的门禁：只认暗号与赠送鸡腿。
    /// 贡献 / 守护与 unknown 不并入——认错会把别人的频道记成某位成员的小房间，比漏认糟。
    pub fn is_small_room(self) -> bool {
        matches!(self, Self::Question | Self::ChickenLeg)
    }
}

/// 一道门禁的定性结果；`message` 是服务端原文（`question` 为空：它的原文是 JSON 信封，题面另有通道）
#[derive(Debug, Clone)]
pub struct RoomGate {
    pub kind: RoomGateKind,
    pub status: Option<i64>,
    pub message: String,
}

impl RoomGate {
    /// 契约形态（`PocketRoomGate`；`status` 缺省时不出现）
    pub fn to_value(&self) -> Value {
        let mut value = json!({ "kind": self.kind.as_str(), "message": self.message });
        if let Some(status) = self.status {
            value["status"] = json!(status);
        }
        value
    }
}

/// `room/info` 业务失败：服务端原文 + 门禁定性。
///
/// 归属自愈要据此区分「被门禁挡住（频道是活的）」与「真的打不开」；
/// 渲染层要据此说清为什么进不去。
#[derive(Debug, Clone)]
pub struct RoomInfoError {
    pub message: String,
    pub gate: RoomGate,
}

impl std::fmt::Display for RoomInfoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for RoomInfoError {
    fn from(message: String) -> Self {
        let gate = classify_room_gate(None, &message);
        Self { message, gate }
    }
}

impl RoomInfoError {
    pub fn is_login_expired(&self) -> bool {
        self.message.contains("登录已过期")
    }

    /// 已实测可能是小房间的门禁（暗号 / 赠送鸡腿）
    pub fn small_room_gate(&self) -> Option<&RoomGate> {
        self.gate.kind.is_small_room().then_some(&self.gate)
    }
}

/// 赠送门槛的原文特征：服务端文案由 App 侧定义，可能存在改写，按关键字兜底
const CHICKEN_LEG_HINTS: [&str; 1] = ["鸡腿"];

/// 把 `room/info` 的失败回包定性成门禁：暗号信封 → 鸡腿文案 → 业务码 → unknown。
///
/// 文案必须先于码值：`room/info` 的 2002 不是贡献专属，鸡腿门槛也回 2002，
/// 先按码判会把赠送门槛误报成贡献。码值分不出贡献与守护，同归 `contribution`。
pub fn classify_room_gate(status: Option<i64>, message: &str) -> RoomGate {
    let raw = message.trim();
    if parse_question_envelope(raw).is_some() {
        return RoomGate {
            kind: RoomGateKind::Question,
            status,
            message: String::new(),
        };
    }
    let kind = if CHICKEN_LEG_HINTS.iter().any(|hint| raw.contains(hint)) {
        RoomGateKind::ChickenLeg
    } else if status == Some(2002) || status == Some(2003) {
        RoomGateKind::Contribution
    } else {
        RoomGateKind::Unknown
    };
    RoomGate {
        kind,
        status,
        message: raw.to_string(),
    }
}

/// 拉取小房间门禁（渲染层的锁态与提示文案都靠它）；正常回包 = `null`。
pub async fn room_gate(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
    force: bool,
) -> Result<Value, String> {
    if channel_id.is_empty() {
        return Ok(Value::Null);
    }
    let Some(envelope) = post_room_info(cache, pocket, channel_id, force).await? else {
        return Ok(Value::Null);
    };
    if !room_info_failed(&envelope) {
        return Ok(Value::Null);
    }
    let message = envelope.message.unwrap_or_default();
    Ok(classify_room_gate(envelope.status, &message).to_value())
}

/// 暗号提交结果（结构对齐 `ipc-contract.d.ts` 的 `PocketRoomAnswerResult`）。
pub fn answer_result_ok(via: &str) -> Value {
    json!({ "ok": true, "via": via })
}

pub fn answer_result_fail(reason: &str, message: &str) -> Value {
    json!({ "ok": false, "reason": reason, "message": message })
}

/// 提交小房间暗号：服务端校验通过才算解锁。
///
/// 端点 `im/api/v1/team/channel/question/answer/verify`，body `{ answer, questionId }`；
/// `questionId` 服务端声明为 long，纯数字串转数字。接口不可达时返回 `unverified`，
/// 不冒充「回答错误」。
pub async fn check_room_answer(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
    question_id: &str,
    answer: &str,
) -> Result<Value, String> {
    let trimmed = answer.trim();
    if trimmed.is_empty() {
        return Ok(answer_result_fail("wrong", "请输入暗号"));
    }
    if question_id.trim().is_empty() {
        return Ok(answer_result_fail("wrong", "未取到暗号问题，请稍后重试"));
    }
    let Some(envelope) = pocket
        .post_room(
            ROOM_ANSWER_VERIFY_URL,
            &json!({
                "answer": trimmed,
                "questionId": api_id(question_id),
            }),
        )
        .await?
    else {
        return Ok(answer_result_fail("wrong", "未登录口袋48账号"));
    };
    if envelope.success == Some(true) {
        // 暗号刚通过：作废 room/info 短缓存，下一次权限 / 门禁查询拿到解锁后的回包
        cache.invalidate_room_info(Some(channel_id));
        return Ok(answer_result_ok("server"));
    }
    if envelope.success == Some(false) {
        return Ok(answer_result_fail(
            "wrong",
            &envelope.message_or("回答错误"),
        ));
    }
    // success 字段缺失：按未通过处理，但不冒充「回答错误」
    Ok(answer_result_fail(
        "unverified",
        "暗号校验接口不可用，请稍后重试",
    ))
}

/// `room/info` 的失败判定：旧接口看 `success=false`，v2 信封只要带非 200 的 `status` 也算失败。
fn room_info_failed(envelope: &Envelope) -> bool {
    envelope.success == Some(false) || envelope.status.is_some_and(|status| status != 200)
}

/// `room/info` 统一状态契约（对照上游 `PocketRoomChannelState`）：
/// - `Ok`：频道可访问，携带通用元数据、发言/送礼权限与是否已关闭；
/// - `Gated`：被门禁或业务原因拦下（暗号 / 鸡腿 / 贡献 / 未知）；
/// - `Missing`：未登录、频道 ID 无效或服务端明确回「频道不存在」。
///
/// 权限、门禁、题面、房主反查与写前/推送前复核都经 [`inspect_room_channel`]，
/// 共用同一份 5 秒 `room/info` 短缓存，不再维护独立的权限缓存。
#[derive(Debug, Clone)]
pub enum RoomChannelState {
    Ok {
        meta: Value,
        permission: Value,
        closed: bool,
    },
    Gated {
        gate: RoomGate,
        question: Value,
    },
    Missing {
        message: String,
    },
}

impl RoomChannelState {
    pub fn to_value(&self) -> Value {
        match self {
            Self::Ok {
                meta,
                permission,
                closed,
            } => json!({
                "status": "ok",
                "meta": meta,
                "permission": permission,
                "closed": closed,
            }),
            Self::Gated { gate, question } => json!({
                "status": "gated",
                "gate": gate.to_value(),
                "question": question,
            }),
            Self::Missing { message } => json!({
                "status": "missing",
                "message": message,
            }),
        }
    }

    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

fn build_room_permission(meta: &serde_json::Map<String, Value>, content: &Value) -> Value {
    let mut permission = meta.clone();
    let user_function = content.get("userFunction").and_then(Value::as_object);
    let user_get = |key: &str| user_function.and_then(|object| object.get(key));
    permission.insert(
        "sendText".to_string(),
        // 字段缺失（协议变动）时按可发言处理：宁可让服务端拒绝，也不要误判成禁言把用户锁在外面
        json!(
            user_get("sendText")
                .and_then(Value::as_bool)
                .unwrap_or(true)
        ),
    );
    permission.insert(
        "sendGift".to_string(),
        // 送礼涉及扣费，口径相反：只有明确的 true 才展示入口，缺失 / 非布尔按不可送处理。
        json!(user_get("sendGift") == Some(&Value::Bool(true))),
    );
    permission.insert("cdTime".to_string(), json!(number_of(user_get("cdTime"))));
    let room_role = loose_text(content.get("roomRole"));
    permission.insert(
        "roomRole".to_string(),
        json!(if room_role.is_empty() {
            "0".to_string()
        } else {
            room_role
        }),
    );
    permission.insert(
        "followFlag".to_string(),
        json!(
            content
                .get("followFlag")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        ),
    );
    Value::Object(permission)
}

/// 房间频道统一状态查询（`room/info` 单出口）。
///
/// `force=true` 先失效短缓存与世代号再直读，旧的在途回包可返回给原调用方但不会写回；
/// 仅网络异常 / 凭证失效上抛，业务门禁与频道不存在以结构化联合态返回。
pub async fn inspect_room_channel(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
    force: bool,
) -> Result<RoomChannelState, String> {
    let channel_id = channel_id.trim();
    if channel_id.is_empty() {
        return Ok(RoomChannelState::Missing {
            message: "频道 ID 无效".to_string(),
        });
    }
    let Some(envelope) = post_room_info(cache, pocket, channel_id, force).await? else {
        return Ok(RoomChannelState::Missing {
            message: "未登录口袋48账号".to_string(),
        });
    };
    if room_info_failed(&envelope) {
        let raw = envelope.message.clone().unwrap_or_default();
        let raw_trimmed = raw.trim();
        let state = if raw_trimmed.contains("频道不存在") {
            RoomChannelState::Missing {
                message: if raw_trimmed.is_empty() {
                    "频道不存在".to_string()
                } else {
                    raw_trimmed.to_string()
                },
            }
        } else {
            let gate = classify_room_gate(envelope.status, &raw);
            let question = if gate.kind == RoomGateKind::Question {
                parse_question_envelope(&raw).unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            RoomChannelState::Gated { gate, question }
        };
        cache.notify_inspect(channel_id, &envelope, &state);
        return Ok(state);
    }
    let content = envelope.content.clone().unwrap_or_else(|| json!({}));
    let channel_info = content
        .get("channelInfo")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let meta = parse_room_info_channel_meta(channel_id, &channel_info, &content);
    let closed = meta.get("hasMsgBoard") == Some(&Value::Bool(false));
    let permission = build_room_permission(&meta, &content);
    let state = RoomChannelState::Ok {
        meta: Value::Object(meta),
        permission,
        closed,
    };
    cache.notify_inspect(channel_id, &envelope, &state);
    Ok(state)
}

/// 房间发言权限（`room/info` 的 `userFunction`）。
///
/// 判据只取 `sendText`：账号等级、身份组、房间设置、个人禁言都已被服务端合并进这个布尔值。
/// `hasMsgBoard` 是「房间是否已关闭」的唯一判据（关闭后 jump 会退到该 server 的直播频道）。
/// 与统一查询共用 5 秒短缓存；业务门禁 / 不存在以错误上抛，调用方按「未知」处理。
pub async fn room_permissions(
    cache: &RoomCache,
    pocket: &PocketAccount,
    channel_id: &str,
) -> Result<Value, String> {
    if channel_id.is_empty() {
        return Ok(Value::Null);
    }
    match inspect_room_channel(cache, pocket, channel_id, false).await? {
        RoomChannelState::Ok { permission, .. } => Ok(permission),
        RoomChannelState::Gated { gate, .. } => Err(if gate.message.is_empty() {
            "获取房间发言权限失败".to_string()
        } else {
            gate.message
        }),
        // 未登录沿用旧权限 IPC 的 null 语义；频道不存在 / 业务失败才上抛。
        RoomChannelState::Missing { message } if message == "未登录口袋48账号" => {
            Ok(Value::Null)
        }
        RoomChannelState::Missing { message } => Err(message),
    }
}

/// 房间消息接口的权限拒绝文案（与 Electron 侧 `ROOM_ACCESS_DENIED_CODE` 同口径，
/// 渲染层按文案识别 403 / 暂无权限并触发小房间重锁）。
pub fn is_room_access_denied_message(message: &str) -> bool {
    message.contains("暂无权限访问该频道")
        || message.contains("暂无权限")
        || message.contains("无权限")
        || message.contains("没有权限")
        || message.contains("HTTP 403")
}

fn room_message_error(message: &str, fallback: &str, status: Option<i64>) -> String {
    if status == Some(403) || is_room_access_denied_message(message) {
        return "暂无权限访问该频道".to_string();
    }
    if message.trim().is_empty() {
        return fallback.to_string();
    }
    message.to_string()
}

/// 房间消息（`scope` = member（仅房主）/ all（全员））。
pub async fn room_messages(
    pocket: &PocketAccount,
    channel_id: &str,
    server_id: &str,
    next_time: f64,
    scope: &str,
) -> Result<Value, String> {
    let url = if scope == "all" {
        ROOM_MESSAGE_ALL_URL
    } else {
        ROOM_MESSAGE_MEMBER_URL
    };
    let envelope = match pocket
        .post_room(
            url,
            &json!({
                "channelId": api_id(channel_id),
                "serverId": api_id(server_id),
                "nextTime": next_time,
                "limit": ROOM_MESSAGE_LIMIT,
            }),
        )
        .await
    {
        Ok(Some(envelope)) => envelope,
        Ok(None) => return Err("未登录口袋48账号".to_string()),
        Err(err) => return Err(room_message_error(&err, "获取房间消息失败", None)),
    };
    if room_info_failed(&envelope) {
        return Err(room_message_error(
            &envelope.message_or("获取房间消息失败"),
            "获取房间消息失败",
            envelope.status,
        ));
    }
    Ok(room_messages_payload(
        envelope.content.unwrap_or_else(|| json!({})),
    ))
}

/// 房间精华消息（房主 / 管理员挑选的房间级内容）。
pub async fn room_essence_messages(
    pocket: &PocketAccount,
    channel_id: &str,
    server_id: &str,
    next_time: f64,
) -> Result<Value, String> {
    let envelope = match pocket
        .post_room(
            ROOM_ESSENCE_MESSAGE_URL,
            &json!({
                "channelId": api_id(channel_id),
                "serverId": api_id(server_id),
                "nextTime": next_time,
                "limit": ROOM_MESSAGE_LIMIT,
            }),
        )
        .await
    {
        Ok(Some(envelope)) => envelope,
        Ok(None) => return Err("未登录口袋48账号".to_string()),
        Err(err) => return Err(room_message_error(&err, "获取精华消息失败", None)),
    };
    if room_info_failed(&envelope) {
        return Err(room_message_error(
            &envelope.message_or("获取精华消息失败"),
            "获取精华消息失败",
            envelope.status,
        ));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    let list = content
        .get("essenceMessageList")
        .or_else(|| content.get("message"))
        .or_else(|| content.get("messageList"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    Ok(json!({
        "messages": list,
        "nextTime": number_of(content.get("nextTime")),
    }))
}

/// 批量取各 server 下频道的最后一条消息（左侧列表预览）。
pub async fn room_last_messages(
    pocket: &PocketAccount,
    server_ids: &[String],
) -> Result<Value, String> {
    let ids: Vec<i64> = server_ids
        .iter()
        .filter_map(|id| id.trim().parse::<i64>().ok())
        .filter(|id| *id > 0)
        .collect();
    if ids.is_empty() {
        return Ok(json!([]));
    }
    let Some(envelope) = pocket
        // 参数名是 `serverIdList`（实测；写成 serverIds 服务端回「查询消息参数为空」）
        .post_room(ROOM_LAST_MESSAGE_URL, &json!({ "serverIdList": ids }))
        .await?
    else {
        return Err("未登录口袋48账号".to_string());
    };
    if envelope.success == Some(false) {
        return Err(envelope.message_or("获取房间预览失败"));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    let list = content
        .get("lastMsgList")
        .or_else(|| content.get("messageList"))
        .or_else(|| content.get("list"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    Ok(normalize_last_messages(&list))
}

fn room_messages_payload(content: Value) -> Value {
    let list = content
        .get("message")
        .or_else(|| content.get("messageList"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    json!({
        "messages": list,
        "nextTime": number_of(content.get("nextTime")),
    })
}

/// 末条消息归一：字段实测只回 4 个（msgidClient / msgTime 都拿不到），
/// 消息身份键实际恒退到 `0:正文`——未读检测只用它判断「是否来了新消息」。
fn normalize_last_messages(list: &Value) -> Value {
    let items: Vec<Value> = list
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|item| {
            let channel_id = loose_text(item.get("channelId"));
            if channel_id.is_empty() {
                return None;
            }
            // msgContent 也可能是对象：与 Electron 一样整体 JSON 化，保持身份键可比
            let msg_content = match item.get("msgContent") {
                Some(Value::String(text)) => text.clone(),
                Some(value) if !value.is_null() => value.to_string(),
                _ => String::new(),
            };
            let msg_time = number_of(item.get("msgTime"));
            // 身份键候选顺序与 Electron `toMessageId` 链一致
            let msg_id = [
                "msgidClient",
                "msgIdClient",
                "msgIdServer",
                "msgId",
                "messageId",
            ]
            .iter()
            .map(|key| loose_text(item.get(*key)))
            .find(|text| !text.is_empty())
            .unwrap_or_default();
            let msg_key = if msg_id.is_empty() {
                format!("{}:{msg_content}", msg_time as i64)
            } else {
                msg_id
            };
            Some(json!({
                "channelId": channel_id,
                "serverId": loose_text(item.get("serverId")),
                "starName": loose_text(item.get("starName")),
                "msgContent": msg_content,
                "msgKey": msg_key,
                "msgTime": msg_time,
                "unreadCount": item.get("unreadCount").and_then(Value::as_f64),
            }))
        })
        .collect();
    Value::Array(items)
}

/// `String(x)` 同口径：数字直出、字符串 trim、其余空。
pub fn loose_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}

fn number_of(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// 服务端声明的 ID 是 long：纯数字串转数字，其余原样透传（宁可让服务端报参数错误）。
fn api_id(raw: &str) -> Value {
    let trimmed = raw.trim();
    match trimmed.parse::<i64>() {
        Ok(number) => json!(number),
        Err(_) => json!(trimmed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "d48-room-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn gate_classification_prefers_text_over_status() {
        // 暗号：原文是 JSON 信封，message 归一为空串
        let gate = classify_room_gate(Some(2001), r#"{"questionId":"596","question":"?"}"#);
        assert_eq!(gate.kind, RoomGateKind::Question);
        assert!(gate.message.is_empty());
        assert!(gate.kind.is_small_room());

        // 鸡腿门槛也回 2002：文案必须先于码值，否则会被误报成贡献门槛
        let gate = classify_room_gate(Some(2002), "最近30天内赠送过鸡腿礼物");
        assert_eq!(gate.kind, RoomGateKind::ChickenLeg);
        assert!(gate.kind.is_small_room());

        // 贡献 / 守护同归 contribution，且不算小房间
        let gate = classify_room_gate(Some(2002), "需要贡献值达标");
        assert_eq!(gate.kind, RoomGateKind::Contribution);
        assert!(!gate.kind.is_small_room());
        assert_eq!(
            classify_room_gate(Some(2003), "").kind,
            RoomGateKind::Contribution
        );

        // 认不出来一律 unknown：宁可漏认，也不把别人的频道记成某位成员的小房间
        let gate = classify_room_gate(None, "频道不存在");
        assert_eq!(gate.kind, RoomGateKind::Unknown);
    }

    #[test]
    fn gate_value_omits_missing_status() {
        let gate = classify_room_gate(None, "最近30天内赠送过鸡腿礼物");
        let value = gate.to_value();
        assert_eq!(value["kind"], json!("chicken-leg"));
        assert!(value.get("status").is_none());
    }

    #[test]
    fn channel_cache_survives_restart() {
        let dir = tmp_dir("cache");
        let cache = RoomCache::load(&dir);
        cache.store_channel(101, "s1".into(), "c1".into());
        cache.store_channel(202, "s2".into(), "c2".into());
        // 空占位（没开过播的成员）不落盘
        cache.store_channel(303, String::new(), String::new());

        let reloaded = RoomCache::load(&dir);
        assert_eq!(reloaded.cached_channel(101).unwrap().channel_id, "c1");
        assert_eq!(reloaded.cached_channel(202).unwrap().server_id, "s2");
        // 空通道不恢复，下次仍会重新解析
        assert!(reloaded.cached_channel(303).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn channel_cache_ignores_corrupt_or_stale_file() {
        let dir = tmp_dir("corrupt");
        let path = dir.join(CHANNEL_CACHE_FILE);

        // 损坏的 JSON：当作没有缓存，不 panic
        std::fs::write(&path, "{not json").unwrap();
        assert!(RoomCache::load(&dir).cached_channel(101).is_none());

        // 版本不符：直接丢弃
        std::fs::write(
            &path,
            json!({
                "version": CHANNEL_CACHE_VERSION + 1,
                "channels": { "101": { "serverId": "s", "channelId": "c", "resolvedAt": now_millis() } }
            })
            .to_string(),
        )
        .unwrap();
        assert!(RoomCache::load(&dir).cached_channel(101).is_none());

        // 超过 TTL：丢弃（房间可能换过频道）
        let stale = now_millis() - (STORED_CHANNEL_TTL.as_millis() as i64) - 1000;
        std::fs::write(
            &path,
            json!({
                "version": CHANNEL_CACHE_VERSION,
                "channels": { "101": { "serverId": "s", "channelId": "c", "resolvedAt": stale } }
            })
            .to_string(),
        )
        .unwrap();
        assert!(RoomCache::load(&dir).cached_channel(101).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn api_id_converts_numeric_strings_only() {
        assert_eq!(api_id("16285946319"), json!(16285946319i64));
        assert_eq!(api_id(" 42 "), json!(42));
        // 非数字原样透传，不在本地编造
        assert_eq!(api_id("abc"), json!("abc"));
    }

    #[test]
    fn loose_text_and_number_follow_js() {
        assert_eq!(loose_text(Some(&json!("  x  "))), "x");
        assert_eq!(loose_text(Some(&json!(12))), "12");
        assert_eq!(loose_text(None), "");
        assert_eq!(number_of(Some(&json!("1795349506379"))), 1795349506379.0);
        assert_eq!(number_of(Some(&json!(0))), 0.0);
        assert_eq!(number_of(None), 0.0);
    }

    #[test]
    fn question_envelope_is_parsed_from_message() {
        // 被暗号拦下时 message 是内嵌 JSON 信封
        let envelope = r#"{"questionId":"596","question":"今天吃什么？"}"#;
        let parsed = parse_question_envelope(envelope).unwrap();
        assert_eq!(parsed["questionId"], "596");
        assert_eq!(parsed["question"], "今天吃什么？");
        // 普通业务错误不是信封
        assert!(parse_question_envelope("频道不存在").is_none());
        assert!(parse_question_envelope("").is_none());
        // 缺 questionId 也不算
        assert!(parse_question_envelope(r#"{"question":"x"}"#).is_none());
        // 数字型 questionId 也要接受（服务端声明为 long）
        let numeric = parse_question_envelope(r#"{"questionId":596,"question":"?"}"#).unwrap();
        assert_eq!(numeric["questionId"], "596");
    }

    #[test]
    fn last_messages_fall_back_to_content_key() {
        let list = json!([
            { "channelId": "20002", "serverId": "10001", "starName": "成员", "msgContent": "你好" },
            { "channelId": "", "msgContent": "无频道应丢弃" },
        ]);
        let normalized = normalize_last_messages(&list);
        let items = normalized.as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["channelId"], "20002");
        // 拿不到 msgidClient 时键退到 0:正文（与 Electron 同口径）
        assert_eq!(items[0]["msgKey"], "0:你好");
        assert!(items[0]["unreadCount"].is_null());
    }

    #[test]
    fn room_messages_payload_supports_both_shapes() {
        let a = room_messages_payload(json!({ "message": [1], "nextTime": "123" }));
        assert_eq!(a["nextTime"], 123.0);
        let b = room_messages_payload(json!({ "messageList": [2] }));
        assert_eq!(b["messages"].as_array().unwrap().len(), 1);
        assert_eq!(b["nextTime"], 0.0);
    }

    #[test]
    fn star_server_map_keeps_nonempty_string_and_number_values() {
        let map = parse_star_server_map(Some(&json!({
            "userServerMap": {
                "1": "s1",
                " 2 ": 2002,
                "3": "",
                "4": "  ",
                "": "s5",
                "5": null,
            }
        })));
        assert_eq!(
            map,
            HashMap::from([
                ("1".to_string(), "s1".to_string()),
                ("2".to_string(), "2002".to_string()),
            ])
        );
        assert!(parse_star_server_map(None).is_empty());
        assert!(parse_star_server_map(Some(&json!({}))).is_empty());
    }

    #[test]
    fn server_icons_and_tabs_are_parsed_safely() {
        let icons = parse_server_icons(Some(&json!({
            "serverApiList": [
                { "serverId": 2001, "serverIcon": " /icon/a.jpg " },
                { "serverId": "s2", "serverIcon": "", "serverDefaultIcon": "/icon/default.jpg" },
                { "serverId": "s3", "serverIcon": 123 },
                { "serverId": "", "serverIcon": "/icon/x.jpg" },
            ]
        })));
        assert_eq!(
            icons,
            HashMap::from([
                ("2001".to_string(), "/icon/a.jpg".to_string()),
                ("s2".to_string(), "/icon/default.jpg".to_string()),
            ])
        );
        let fallback = parse_server_icons(Some(&json!({
            "userTeamServerList": [{ "serverId": "s4", "serverIcon": "/icon/s4.jpg" }]
        })));
        assert_eq!(fallback.get("s4").map(String::as_str), Some("/icon/s4.jpg"));
        assert!(parse_server_icons(None).is_empty());

        let tabs = parse_server_tab_ids(Some(&json!({
            "serverTabList": [
                { "tabId": 1 },
                { "tabId": "2" },
                { "tabId": 1 },
                { "tabId": 1.5 },
                { "tabId": 0 },
                { "tabId": "abc" },
                null,
            ]
        })));
        assert_eq!(tabs, vec![1, 2]);
        assert!(parse_server_tab_ids(None).is_empty());
    }

    #[test]
    fn server_detail_parses_chat_info_visitor_info_and_channels() {
        let detail = parse_server_detail(
            "fallback",
            Some(&json!({
                "chatServerInfo": {
                    "serverId": 1213763,
                    "serverName": " Team SII ",
                    "serverIcon": "/server-icon.png",
                    "serverDefaultIcon": "/default.png",
                    "serverBgWallImg": "/bg.jpg",
                    "serverOwner": 63,
                    "serverOwnerName": " 袋王 ",
                    "fansNum": 9867,
                    "guardNum": 4,
                    "guardIcon": "/guard.png",
                    "guardName": "守护",
                },
                "visitorInfo": {
                    "visitorFollowDays": 61,
                    "visitorCardMonthDays": 0,
                },
                "channelInfoList": [
                    {
                        "channelId": 101,
                        "channelName": "主频道",
                        "type": 1,
                        "icon": "/channel.png",
                        "ownerId": 10001,
                        "channelCustom": { "channelIcon": "/custom.png", "channelFunctionType": "CHAT_CHANNEL" },
                    },
                    { "channelId": "102", "channelName": "系统频道", "type": 0, "ownerId": 0 },
                    { "channelId": "", "channelName": "空频道" },
                ],
            })),
        );
        let value = serde_json::to_value(&detail).unwrap();
        assert_eq!(value["serverId"], "1213763");
        assert_eq!(value["serverName"], "Team SII");
        assert_eq!(value["serverIcon"], "/server-icon.png");
        assert_eq!(value["serverOwner"], "63");
        assert_eq!(value["fansNum"], "9867");
        assert_eq!(value["guardNum"], "4");
        assert_eq!(value["visitorFollowDays"], "61");
        assert_eq!(value["visitorCardMonthDays"], "0");
        assert_eq!(value["channels"].as_array().unwrap().len(), 2);
        assert_eq!(value["channels"][0]["channelId"], "101");
        assert_eq!(value["channels"][0]["type"], 1);
        assert_eq!(value["channels"][0]["ownerId"], 10001);
        assert_eq!(value["channels"][0]["icon"], "/channel.png");
        assert_eq!(
            value["channels"][0]["channelCustom"]["channelIcon"],
            "/custom.png"
        );
        assert_eq!(value["channels"][1]["channelId"], "102");
        assert_eq!(value["channels"][1]["type"], 0);
        assert!(value["channels"][1].get("ownerId").is_none());
        assert!(value["channels"][1].get("icon").is_none());
        assert!(value["channels"][1].get("channelCustom").is_none());

        // 只有频道列表的旧回包也要兼容
        let legacy = parse_server_detail("s-old", Some(&json!({ "channelInfoList": [] })));
        assert_eq!(legacy.server_id, "s-old");
        assert!(legacy.server_name.is_none());
        assert!(legacy.channels.is_empty());
    }

    #[test]
    fn room_cache_icon_and_star_map_invalidate_by_generation() {
        let cache = RoomCache::new();
        let generation = cache.server_icon_generation();
        cache.remember_server_icon("s1", "  /icon.jpg  ", generation);
        assert_eq!(cache.cached_server_icon("s1").as_deref(), Some("/icon.jpg"));
        // 空值不写缓存，旧世代回包被忽略
        cache.remember_server_icon("s2", "  ", generation);
        assert!(cache.cached_server_icon("s2").is_none());
        cache.clear_account_cache();
        assert!(cache.cached_server_icon("s1").is_none());
        cache.remember_server_icon("s1", "/stale.jpg", generation);
        assert!(cache.cached_server_icon("s1").is_none());
        cache.remember_server_icon("s1", "/fresh.jpg", cache.server_icon_generation());
        assert_eq!(
            cache.cached_server_icon("s1").as_deref(),
            Some("/fresh.jpg")
        );

        let detail = parse_server_detail(
            "s3",
            Some(&json!({
                "chatServerInfo": { "serverDefaultIcon": "/default.jpg" }
            })),
        );
        cache.remember_detail_icon(&detail, cache.server_icon_generation());
        assert_eq!(
            cache.cached_server_icon("s3").as_deref(),
            Some("/default.jpg")
        );

        let map = HashMap::from([("1".to_string(), "s1".to_string())]);
        cache.store_star_server_map(map.clone());
        assert_eq!(cache.cached_star_server_map(), Some(map));
        cache.invalidate_star_server_map();
        assert!(cache.cached_star_server_map().is_none());
    }

    #[test]
    fn room_info_channel_meta_is_parsed_uniformly_for_owner_and_permissions() {
        let content = json!({
            "channelInfo": {
                "channelId": 7079270,
                "channelName": " 汗蒸房🧖 ",
                "serverId": "s1",
                "ownerId": "1",
                "ownerName": " 成员甲 ",
                "bgImg": "/channel-bg.png",
                "functionType": "CHAT_CHANNEL",
                "channelPocketType": 1,
                "pocketAccessMode": 2,
                "hasMsgBoard": 1,
                "serverType": 1,
            },
            "userChatConfig": { "bgImg": "/user-bg.png", "bubbleId": 12 },
            "roomSetting": { "roomBg": "/room-bg.png" },
            "userFunction": { "sendText": false, "sendGift": true, "cdTime": 30 },
        });
        let cache = RoomCache::new();
        {
            let mut guard = cache.room_info.lock().unwrap();
            guard.insert(
                "7079270".to_string(),
                (
                    Instant::now(),
                    Envelope {
                        status: Some(200),
                        success: Some(true),
                        message: None,
                        content: Some(content),
                    },
                ),
            );
        }
        let dir = tmp_dir("meta");
        let pocket = PocketAccount::load(
            dir.clone(),
            "0123456789abcdef".to_string(),
            reqwest::Client::new(),
            Box::new(crate::pocket::MemoryVault::default()),
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (permission, owner) = runtime.block_on(async {
            (
                room_permissions(&cache, &pocket, "7079270").await.unwrap(),
                room_channel_owner(&cache, &pocket, "7079270")
                    .await
                    .unwrap(),
            )
        });
        for value in [&permission, &owner] {
            assert_eq!(value["channelId"], "7079270");
            assert_eq!(value["channelName"], "汗蒸房🧖");
            assert_eq!(value["serverId"], "s1");
            assert_eq!(value["ownerId"], 1);
            assert_eq!(value["ownerName"], "成员甲");
            assert_eq!(value["bgImg"], "/channel-bg.png");
            assert_eq!(value["userChatConfigBgImg"], "/user-bg.png");
            assert_eq!(value["roomBgImg"], "/room-bg.png");
            assert_eq!(value["bubbleId"], "12");
            assert_eq!(value["hasMsgBoard"], true);
            assert_eq!(value["channelPocketType"], 1);
            assert_eq!(value["pocketAccessMode"], 2);
            assert_eq!(value["functionType"], "CHAT_CHANNEL");
            assert_eq!(value["serverType"], 1);
        }
        assert_eq!(permission["sendText"], false);
        assert_eq!(permission["sendGift"], true);
        assert_eq!(permission["cdTime"], 30.0);

        // 回包缺字段时保持兼容：channelId 回退入参，owner/server 给默认值，hasMsgBoard=null
        let fallback = Value::Object(parse_room_info_channel_meta(
            "fallback",
            &json!({ "channelId": "  " }),
            &json!({}),
        ));
        assert_eq!(fallback["channelId"], "fallback");
        assert!(fallback.get("ownerId").is_none());
        assert!(fallback.get("serverId").is_none());
        assert!(fallback["hasMsgBoard"].is_null());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn room_info_short_cache_invalidates_by_channel_or_account() {
        let cache = RoomCache::new();
        let envelope = Envelope {
            status: Some(200),
            success: Some(true),
            message: None,
            content: Some(json!({ "channelInfo": { "channelId": "c1" } })),
        };
        {
            let mut guard = cache.room_info.lock().unwrap();
            guard.insert("c1".to_string(), (Instant::now(), envelope.clone()));
            guard.insert("c2".to_string(), (Instant::now(), envelope));
        }
        assert!(cache.cached_room_info("c1").is_some());
        cache.invalidate_room_info(Some("c1"));
        assert!(cache.cached_room_info("c1").is_none());
        assert!(cache.cached_room_info("c2").is_some());
        cache.clear_account_cache();
        assert!(cache.cached_room_info("c2").is_none());
    }

    #[test]
    fn cached_channel_uses_short_ttl_for_star_map_placeholders() {
        let cache = RoomCache::new();
        let six_minutes_ago = Instant::now() - Duration::from_secs(6 * 60);
        {
            let mut guard = cache.channels.lock().unwrap();
            guard.insert(
                1,
                ChannelEntry {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: six_minutes_ago,
                    negative_source: Some("star-map"),
                },
            );
            guard.insert(
                2,
                ChannelEntry {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: six_minutes_ago,
                    negative_source: None,
                },
            );
            guard.insert(
                3,
                ChannelEntry {
                    server_id: "s3".to_string(),
                    channel_id: "c3".to_string(),
                    resolved_at: six_minutes_ago,
                    negative_source: None,
                },
            );
        }
        assert!(
            cache.cached_channel(1).is_none(),
            "star-map 空占位 5 分钟后应重试"
        );
        assert!(
            cache.cached_channel(2).is_some(),
            "普通空占位按 30 分钟 TTL"
        );
        assert_eq!(cache.cached_channel(3).unwrap().channel_id, "c3");
    }

    #[test]
    fn inspect_listener_only_observes_current_cached_envelope() {
        let cache = RoomCache::new();
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        cache.set_inspect_listener(Some(Arc::new(move |channel_id, state| {
            let status = match state {
                RoomChannelState::Ok { .. } => "ok",
                RoomChannelState::Gated { .. } => "gated",
                RoomChannelState::Missing { .. } => "missing",
            };
            sink.lock().unwrap().push(format!("{channel_id}:{status}"));
        })));
        let old = Envelope {
            status: Some(200),
            success: Some(true),
            message: None,
            content: Some(json!({ "channelInfo": { "channelName": "旧" } })),
        };
        let new = Envelope {
            content: Some(json!({ "channelInfo": { "channelName": "新" } })),
            ..old.clone()
        };
        {
            let mut guard = cache.room_info.lock().unwrap();
            guard.insert("c1".to_string(), (Instant::now(), old.clone()));
        }
        let state = RoomChannelState::Ok {
            meta: json!({}),
            permission: json!({}),
            closed: false,
        };
        cache.notify_inspect("c1", &old, &state);
        assert_eq!(*seen.lock().unwrap(), vec!["c1:ok"]);

        // 被 force 刷新替换后，旧在途回包不再是当前缓存：不得通知门禁真相源。
        {
            let mut guard = cache.room_info.lock().unwrap();
            guard.insert("c1".to_string(), (Instant::now(), new.clone()));
        }
        cache.notify_inspect("c1", &old, &state);
        assert_eq!(seen.lock().unwrap().len(), 1);
        cache.notify_inspect("c1", &new, &state);
        assert_eq!(seen.lock().unwrap().len(), 2);

        // 失效缓存后任何在途回包都不得再改写门禁 / 冷却。
        cache.invalidate_room_info(Some("c1"));
        cache.notify_inspect("c1", &new, &state);
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn invalidate_channel_removes_memory_and_persisted_entry() {
        let dir = tmp_dir("invalidate-channel");
        let cache = RoomCache::load(&dir);
        cache.store_channel(101, "s1".into(), "c1".into());
        cache.store_channel(202, "s2".into(), "c2".into());
        assert_eq!(cache.cached_channel(101).unwrap().channel_id, "c1");

        cache.invalidate_channel(101);
        assert!(cache.cached_channel(101).is_none());
        assert_eq!(cache.cached_channel(202).unwrap().channel_id, "c2");

        let reloaded = RoomCache::load(&dir);
        assert!(reloaded.cached_channel(101).is_none());
        assert_eq!(reloaded.cached_channel(202).unwrap().channel_id, "c2");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
