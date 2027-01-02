//! Desktop48 Native 的 NSH 原生后端：只做 nshm 适配与数据目录装配，领域逻辑全部在 `desktop48-core`。
//!
//! - `open_state` 走 `desktop48_core::production::open`：数据目录权限、独占锁、首次接管备份、
//!   损坏保护与外部修改检测都在 core；
//! - token、受保护流地址与上游 secret 保留在 Rust，不进入任何 DTO；
//! - 每个方法的业务规则（直播/公演/专辑解析、成员匹配、录制任务、会话与发送）
//!   都委托给 `desktop48-core::live` / `shows` / `albums` / `members` / `account` /
//!   `recording_tasks` / `room_session`。

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use desktop48_core::account::{self, AccountStore, StoredSession};
use desktop48_core::api::PocketApi;
use desktop48_core::bilibili_danmaku::{DanmakuBatch, DanmakuSessions};
use desktop48_core::bilibili_live::BilibiliLive;
use desktop48_core::bilibili_rooms::BilibiliRoomCache;
use desktop48_core::database::DatabaseHealth;
use desktop48_core::diagnose;
use desktop48_core::download_tasks::DownloadTasks;
use desktop48_core::fsutil;
use desktop48_core::media::MediaServer;
use desktop48_core::nim::ChatMessage;
use desktop48_core::nim_chatroom::{
    ChatroomEvent, ChatroomOptions, ChatroomSender, NimChatroomClient,
};
use desktop48_core::pocket_auth;
use desktop48_core::pocket_auth::PocketActionError;
use desktop48_core::power;
use desktop48_core::production::{self, ProductionData, Takeover};
use desktop48_core::recording_tasks::RecordingTasks;
use desktop48_core::remote_config::{self, RemoteConfigStore};
use desktop48_core::room_alerts::RoomAlertRuntime;
use desktop48_core::room_read::RoomCache;
use desktop48_core::room_send;
use desktop48_core::room_session::{RoomSession, SentRoomMessage};
use desktop48_core::unread::{PocketRoomAlerts, UnreadStore};
use desktop48_core::{
    albums, identity, live, members, net, pocket_bubble_skin, pocket_capture, pocket_entry_effect,
    pocket_fanpai, pocket_gift, pocket_gift_effect, pocket_message, room_qchat_dev, room_read,
    shows, videos,
};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::dto::*;
use crate::paths;

struct LiveChatRoom {
    live_id: String,
    client: Arc<NimChatroomClient>,
    events: tokio::sync::mpsc::UnboundedReceiver<ChatroomEvent>,
    injected: Vec<LiveChatMessage>,
    status: String,
    connected: bool,
    notices: Vec<String>,
}

#[derive(Default)]
struct LiveChatRooms {
    rooms: HashMap<String, LiveChatRoom>,
}

impl LiveChatRooms {
    fn disconnect(&mut self, chatroom_id: &str) {
        if let Some(room) = self.rooms.remove(chatroom_id) {
            room.client.destroy();
        }
    }

    fn disconnect_all(&mut self) {
        for (_, room) in self.rooms.drain() {
            room.client.destroy();
        }
    }
}

/// 房间读取的会话材料：API 客户端、令牌与两个房间缓存。
struct RoomAuthBundle {
    api: Arc<PocketApi>,
    token: String,
    cache: Arc<RoomCache>,
    icons: Arc<ServerIconCache>,
}

struct BackendState {
    production: ProductionData,
    api: Arc<PocketApi>,
    media: Arc<MediaServer>,
}

/// 口袋私信/翻牌请求材料：API 客户端、账号存储与请求开始时 token。
type PocketAuthWithAccount = (Arc<PocketApi>, Arc<Mutex<AccountStore>>, String);

/// 口袋送礼请求材料：API 客户端、账号存储、数据目录与请求开始时 token。
type GiftParts = (Arc<PocketApi>, Arc<Mutex<AccountStore>>, String, String);

impl Drop for BackendState {
    fn drop(&mut self) {
        self.media.cleanup();
        if let Err(error) = self.production.database().flush() {
            desktop48_core::app_log_line!("[desktop48-native] 退出前刷新数据目录失败: {error}");
        }
        desktop48_core::app_log::flush();
    }
}

/// 测试兜底数据目录的清理守卫：字段声明在最后，确保在数据库等句柄释放后再删除。
struct EphemeralDataDir {
    dir: PathBuf,
}

impl Drop for EphemeralDataDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 房间服务器图标缓存有效期（与旧版 SERVER_ICON_TTL=6 小时一致）。
const SERVER_ICON_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const SERVER_ICON_CACHE_MAX: usize = 400;
const SERVER_ICON_CACHE_VERSION: u32 = 1;
const SERVER_ICON_CACHE_FILE: &str = "pocket48-room-icons.json";

struct CachedServerIcon {
    icon: String,
    at_ms: i64,
}

/// 房间服务器图标缓存（serverId → 图标与获取时刻），带落盘：
/// 刷新 / 重启后仍能在有效期内直接给出正确头像，不必等分区列表回包。
struct ServerIconCache {
    icons: Mutex<HashMap<String, CachedServerIcon>>,
    path: Option<PathBuf>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredServerIcons {
    version: u32,
    icons: HashMap<String, StoredServerIcon>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredServerIcon {
    icon: String,
    at: i64,
}

impl ServerIconCache {
    fn new() -> Self {
        Self {
            icons: Mutex::new(HashMap::new()),
            path: None,
        }
    }

    fn load(dir: &Path) -> Self {
        let cache = Self {
            path: Some(dir.join(SERVER_ICON_CACHE_FILE)),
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
        let Ok(stored) = serde_json::from_str::<StoredServerIcons>(&text) else {
            return;
        };
        if stored.version != SERVER_ICON_CACHE_VERSION {
            return;
        }
        let mut icons = self
            .icons
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (server_id, entry) in stored.icons {
            // 与原版 parse 一致：只要 at > 0 就保留（过期也用于首帧），由 cached 决定是否回源。
            if entry.icon.is_empty() || entry.at <= 0 {
                continue;
            }
            icons.insert(
                server_id,
                CachedServerIcon {
                    icon: entry.icon,
                    at_ms: entry.at,
                },
            );
        }
    }

    fn cached(&self, server_id: &str, now_ms: i64) -> Option<String> {
        let icons = self
            .icons
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = icons.get(server_id)?;
        (now_ms >= entry.at_ms && now_ms - entry.at_ms < SERVER_ICON_TTL_MS)
            .then(|| entry.icon.clone())
    }

    /// 任意年龄的缓存图标：只用于首帧同步显示，是否过期由 `cached` 决定是否回源。
    fn latest(&self, server_id: &str) -> Option<String> {
        self.icons
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(server_id)
            .map(|entry| entry.icon.clone())
    }

    fn remember(&self, server_id: &str, icon: &str, at_ms: i64) {
        if server_id.trim().is_empty() || icon.trim().is_empty() {
            return;
        }
        {
            let mut icons = self
                .icons
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            icons.insert(
                server_id.to_string(),
                CachedServerIcon {
                    icon: icon.to_string(),
                    at_ms,
                },
            );
        }
        self.persist();
    }

    fn persist(&self) {
        let Some(path) = &self.path else {
            return;
        };
        let icons: HashMap<String, StoredServerIcon> = {
            let mut entries: Vec<(String, StoredServerIcon)> = self
                .icons
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .iter()
                .filter(|(_, entry)| !entry.icon.is_empty())
                .map(|(server_id, entry)| {
                    (
                        server_id.clone(),
                        StoredServerIcon {
                            icon: entry.icon.clone(),
                            at: entry.at_ms,
                        },
                    )
                })
                .collect();
            // 与原版一致：最多保留 400 条最新条目，过期条目仍留作下次首帧兜底。
            entries.sort_by(|left, right| {
                right
                    .1
                    .at
                    .cmp(&left.1.at)
                    .then_with(|| left.0.cmp(&right.0))
            });
            entries.truncate(SERVER_ICON_CACHE_MAX);
            entries.into_iter().collect()
        };
        let stored = StoredServerIcons {
            version: SERVER_ICON_CACHE_VERSION,
            icons,
        };
        let Ok(text) = serde_json::to_string(&stored) else {
            return;
        };
        // 写盘失败只退化为下次回源，不影响读取流程。
        let _ = fsutil::write_private_atomic(path, text.as_bytes(), "room-icons", "房间图标缓存");
    }
}

/// Typed native backend for the Desktop48 Native NSH app.
#[class]
pub struct Desktop48Backend {
    data_dir: String,
    import_legacy: bool,
    state: Result<BackendState, String>,
    recordings: RecordingTasks,
    downloads: DownloadTasks,
    account: Arc<Mutex<AccountStore>>,
    rooms: Arc<RoomSession>,
    room_cache: Arc<RoomCache>,
    unread: Arc<UnreadStore>,
    room_alerts: Arc<RoomAlertRuntime>,
    remote_config: Arc<RemoteConfigStore>,
    allow_remote_config_fetch: bool,
    live_chats: Arc<Mutex<LiveChatRooms>>,
    server_icons: Arc<ServerIconCache>,
    bilibili_http: reqwest::Client,
    bilibili_rooms: Arc<BilibiliRoomCache>,
    bilibili_live: BilibiliLive,
    danmaku_sessions: Arc<DanmakuSessions>,
    danmaku_queues: Arc<Mutex<HashMap<String, VecDeque<DanmakuBatch>>>>,
    ephemeral_data_dir: Option<EphemeralDataDir>,
}

#[class]
impl Desktop48Backend {
    /// Open the NSH data directory with production semantics.
    ///
    /// The data directory is tightened to 0700 / 0600, locked for this instance,
    /// backed up once on first takeover, and loaded with corruption protection.
    pub fn new() -> Self {
        match paths::resolve_data_dir() {
            Ok(resolved) => {
                Self::from_path(resolved.dir, resolved.import_legacy, resolved.ephemeral)
            }
            Err(error) => Self::failed(String::new(), error),
        }
    }

    /// Open an explicit data directory without legacy Electron import.
    /// Intended for diagnostics and tests.
    pub fn open_at(data_dir: String) -> Self {
        Self::from_path(PathBuf::from(data_dir), false, false)
    }

    /// Current snapshot; after a write this reflects the already-persisted state.
    pub fn snapshot(&self) -> Snapshot {
        match self.state.as_ref() {
            Ok(state) => build_snapshot(state),
            Err(error) => self.error_snapshot(error.clone()),
        }
    }

    /// Reopen the data directory from disk. The returned snapshot is the new state.
    pub fn reload(&mut self) -> Snapshot {
        if self.data_dir.is_empty() {
            // Resolution itself failed (for example NSH gave no data dir); retry it.
            return Self::new().snapshot();
        }
        self.reopen();
        self.snapshot()
    }

    /// Restore `database.json` / `user-flags.json` from one backup under `backups/`.
    /// The current data is saved as `backups/pre-restore-<UTC>` before overwriting.
    pub fn restore_backup(&mut self, name: String) -> Result<Snapshot, String> {
        {
            let state = self.state.as_mut().map_err(|error| error.clone())?;
            state.production.restore_backup(&name)?;
        }
        Ok(self.snapshot())
    }

    /// Follow or unfollow one real member (or official account) in the data directory.
    pub fn set_followed(&mut self, user_id: i64, followed: bool) -> Result<(), String> {
        let result = {
            let state = self.state.as_mut().map_err(|error| error.clone())?;
            let database = state.production.database();
            if database.member_info(user_id).is_none() && !database.official_exists(user_id) {
                return Err(format!("成员 {user_id} 不存在"));
            }
            if followed {
                state
                    .production
                    .database()
                    .add_member_flag("followed", user_id)?;
            } else {
                state
                    .production
                    .database()
                    .remove_member_flag("followed", user_id)?;
            }
            state.production.database().flush()
        };
        if let Err(error) = result {
            // A failed flush may leave memory ahead of disk; reopen from disk.
            self.reopen();
            return Err(error);
        }
        Ok(())
    }

    /// Block or unblock one real member (or official account) in the data directory.
    pub fn set_blocked(&mut self, user_id: i64, blocked: bool) -> Result<(), String> {
        let result = {
            let state = self.state.as_mut().map_err(|error| error.clone())?;
            let database = state.production.database();
            if database.member_info(user_id).is_none() && !database.official_exists(user_id) {
                return Err(format!("成员 {user_id} 不存在"));
            }
            if blocked {
                state
                    .production
                    .database()
                    .add_member_flag("blocked", user_id)?;
            } else {
                state
                    .production
                    .database()
                    .remove_member_flag("blocked", user_id)?;
            }
            state.production.database().flush()
        };
        if let Err(error) = result {
            self.reopen();
            return Err(error);
        }
        Ok(())
    }

    /// Persist one validated setting into the data directory `database.json`.
    pub fn set_config(&mut self, key: String, value: String) -> Result<(), String> {
        self.state
            .as_mut()
            .map_err(|error| error.clone())?
            .production
            .database()
            .set_config(&key, &value)
    }

    /// 播放期间按 owner 持有防休眠租约（平台实现见 `desktop48_core::power`）。
    pub fn set_prevent_sleep(&self, owner: String, enabled: bool) -> Result<bool, String> {
        power::set_prevent_sleep(&owner, enabled)
    }

    /// 当前原生扩展是否为调试构建（用于控制开发设置分组与调试快捷键）。
    pub fn is_debug_build(&self) -> bool {
        cfg!(debug_assertions)
    }

    /// Fetch one real Pocket live-list page (public endpoint, no account token).
    /// `next` is the cursor from the previous page; pass `"0"` for the first page.
    pub async fn fetch_live_feed(
        this: Instance<Desktop48Backend>,
        next: String,
    ) -> Result<LiveFeed, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(live::fetch_live_feed_page(&api, false, &next).await?.into())
    }

    /// Fetch one real recorded-live (回放) page; `next = "0"` starts at the newest page.
    /// `user_id` / `team_id` / `group_id` follow the archive cascader: unselected levels stay `"0"`.
    pub async fn fetch_live_playbacks(
        this: Instance<Desktop48Backend>,
        next: String,
        user_id: String,
        team_id: String,
        group_id: String,
    ) -> Result<LiveFeed, String> {
        let api = this.with(|backend| backend.api())?;
        let filter = live::LiveFeedFilter::new(user_id, team_id, group_id);
        Ok(
            live::fetch_live_feed_page_filtered(&api, true, &next, &filter)
                .await?
                .into(),
        )
    }

    /// Resolve a real recorded-live VOD address (validated against stream hosts).
    pub async fn prepare_live_replay(
        this: Instance<Desktop48Backend>,
        live_id: String,
        date_prefix: String,
    ) -> Result<LiveReplay, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(live::fetch_live_replay(&api, &live_id, &date_prefix)
            .await?
            .into())
    }

    /// Prepare a replay in one upstream request: safe detail plus validated public VOD address.
    pub async fn prepare_live_replay_bundle(
        this: Instance<Desktop48Backend>,
        live_id: String,
        date_prefix: String,
    ) -> Result<LiveReplayBundle, String> {
        let api = this.with(|backend| backend.api())?;
        let (detail, replay) =
            live::fetch_live_detail_and_replay(&api, &live_id, &date_prefix).await?;
        let mut bundle = LiveReplayBundle {
            detail: detail.into(),
            ..LiveReplayBundle::default()
        };
        match replay {
            Ok(replay) => bundle.replay = replay.into(),
            Err(message) => bundle.error = message,
        }
        Ok(bundle)
    }

    /// Fetch real detail for one live room; the protected stream URL stays in Rust.
    pub async fn fetch_live_detail(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LiveDetail, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(live::fetch_live_detail(&api, &live_id).await?.into())
    }

    /// Prepare a real local HTTP-FLV playback session for a live room.
    /// The upstream protected RTMP URL never leaves Rust.
    pub async fn prepare_live_playback(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LivePlayback, String> {
        let api = this.with(|backend| backend.api())?;
        let media = this.with(|backend| backend.media())?;
        let stream = live::fetch_live_stream(&api, &live_id).await?;
        if stream.stream_path.is_empty() {
            return Err("真实详情没有返回可用的直播流地址（可能尚未开播或已下播）".to_string());
        }
        media.start()?;
        let session = media.create_session(&stream.live_id, &stream.stream_path)?;
        Ok(LivePlayback {
            live_id: stream.live_id,
            local_url: session.url,
        })
    }

    /// Prepare a live room in one upstream request: safe detail plus local HTTP-FLV session.
    /// The protected RTMP URL never leaves Rust.
    pub async fn prepare_live_playback_bundle(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LivePlaybackBundle, String> {
        let api = this.with(|backend| backend.api())?;
        let media = this.with(|backend| {
            backend
                .state
                .as_ref()
                .map(|state| state.media.clone())
                .map_err(|error| error.clone())
        })?;
        let (detail, stream) = live::fetch_live_detail_and_stream(&api, &live_id).await?;
        let detail: LiveDetail = detail.into();
        let stream_changed = !media.session_matches(&stream.live_id, &stream.stream_path);
        let mut playback = LivePlayback::default();
        let mut error = String::new();
        if !stream.stream_path.is_empty() {
            if !stream_changed && let Some(local_url) = media.session_url(&stream.live_id) {
                playback = LivePlayback {
                    live_id: stream.live_id,
                    local_url,
                };
            } else {
                match media
                    .start()
                    .and_then(|_| media.create_session(&stream.live_id, &stream.stream_path))
                {
                    Ok(session) => {
                        playback = LivePlayback {
                            live_id: stream.live_id,
                            local_url: session.url,
                        };
                    }
                    Err(message) => error = message,
                }
            }
        }
        Ok(LivePlaybackBundle {
            detail,
            playback,
            error,
            stream_changed,
        })
    }

    /// Start recording a real live stream to an FLV file in the data directory.
    pub async fn start_recording(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<Recording, String> {
        let (api, recordings, directory) = this.with(|backend| -> Result<_, String> {
            let state = backend.state.as_ref().map_err(|error| error.clone())?;
            let directory = backend.resolve_download_directory()?;
            Ok((state.api.clone(), backend.recordings.clone(), directory))
        })?;
        if live_id.trim().is_empty() {
            return Err("直播 liveId 不能为空".to_string());
        }
        let live_id = live_id.trim().to_string();
        if let Some(existing) = recordings.status(&live_id)
            && existing.state == "recording"
        {
            return Ok(existing.into());
        }
        let stream = live::fetch_live_stream(&api, &live_id).await?;
        if stream.stream_path.is_empty() {
            return Err("真实详情没有返回可录制的直播流地址".to_string());
        }
        Ok(recordings
            .start_in_dir(&stream.live_id, &stream.stream_path, &directory)?
            .into())
    }

    /// Start recording with the original-style display filename (`主播名 YYYYMMDDHHmm.flv`).
    pub async fn start_recording_named(
        this: Instance<Desktop48Backend>,
        live_id: String,
        filename: String,
    ) -> Result<Recording, String> {
        let (api, recordings, directory) = this.with(|backend| -> Result<_, String> {
            let state = backend.state.as_ref().map_err(|error| error.clone())?;
            let directory = backend.resolve_download_directory()?;
            Ok((state.api.clone(), backend.recordings.clone(), directory))
        })?;
        if live_id.trim().is_empty() {
            return Err("直播 liveId 不能为空".to_string());
        }
        let live_id = live_id.trim().to_string();
        if let Some(existing) = recordings.status(&live_id)
            && existing.state == "recording"
        {
            return Ok(existing.into());
        }
        let stream = live::fetch_live_stream(&api, &live_id).await?;
        if stream.stream_path.is_empty() {
            return Err("真实详情没有返回可录制的直播流地址".to_string());
        }
        Ok(recordings
            .start_named_in_dir(
                &stream.live_id,
                &stream.stream_path,
                &directory,
                Some(&filename),
            )?
            .into())
    }

    /// All recording tasks known to this data directory, newest first.
    pub fn list_recordings(&self) -> Vec<Recording> {
        self.recordings
            .list()
            .into_iter()
            .map(Recording::from)
            .collect()
    }

    /// Resolve a catalogued recording to its absolute path inside this data directory.
    /// Never accepts path separators, traversal or symlinks.
    pub fn recording_file_path(&self, file_name: String) -> Result<String, String> {
        self.recordings
            .file_path(&file_name)
            .map(|path| path.to_string_lossy().into_owned())
    }

    /// Delete one finished/failed/interrupted recording from this data directory.
    pub fn delete_recording(&mut self, file_name: String) -> Result<Vec<Recording>, String> {
        Ok(self
            .recordings
            .delete(&file_name)?
            .into_iter()
            .map(Recording::from)
            .collect())
    }

    /// Current recording state for one live room, if this session started one.
    pub fn recording_status(&self, live_id: String) -> Option<Recording> {
        self.recordings.status(&live_id).map(Recording::from)
    }

    /// Request cancellation of a recording and return its state immediately.
    pub fn stop_recording(&mut self, live_id: String) -> Result<Recording, String> {
        Ok(self.recordings.stop(&live_id)?.into())
    }

    /// 开始一个回放下载任务（HLS → MP4）；下载目录来自设置项或系统下载目录。
    pub fn start_download_task(
        &self,
        live_id: String,
        url: String,
        filename: String,
    ) -> Result<MediaTask, String> {
        let directory = self.resolve_download_directory()?;
        let gate = self
            .state
            .as_ref()
            .map_err(|error| error.clone())?
            .api
            .gate
            .clone();
        let task = self
            .downloads
            .start(&live_id, &url, &filename, &directory, gate)?;
        Ok(media_task_from_download(task))
    }

    /// 任务中心：合并直播录制与回放下载任务，按开始时间倒序。
    pub fn list_media_tasks(&self) -> Vec<MediaTask> {
        let recording_dir = Path::new(&self.data_dir).join("recordings");
        let mut tasks: Vec<MediaTask> = self
            .recordings
            .list()
            .into_iter()
            .map(|recording| {
                let save_directory = if recording.save_directory.trim().is_empty() {
                    recording_dir.to_string_lossy().into_owned()
                } else {
                    recording.save_directory.clone()
                };
                let file_path = self
                    .recordings
                    .file_path(&recording.file_name)
                    .map(|path| path.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| {
                        Path::new(&save_directory)
                            .join(&recording.file_name)
                            .to_string_lossy()
                            .into_owned()
                    });
                MediaTask {
                    live_id: recording.live_id,
                    kind: "record".to_string(),
                    file_name: recording.file_name,
                    file_path,
                    save_directory,
                    state: match recording.state.as_str() {
                        "recording" => "running".to_string(),
                        other => other.to_string(),
                    },
                    elapsed: desktop48_core::hls::format_elapsed(
                        (recording.elapsed_ms.max(0) as f64) / 1000.0,
                    ),
                    bytes: recording.bytes,
                    started_at_ms: recording.started_at_ms,
                    error: recording.error,
                }
            })
            .collect();
        tasks.extend(
            self.downloads
                .list()
                .into_iter()
                .map(media_task_from_download),
        );
        tasks.sort_by_key(|task| -task.started_at_ms);
        tasks
    }

    /// 停止任务中心里的一条下载 / 录制任务，返回最新任务列表。
    pub fn stop_media_task(&self, kind: String, live_id: String) -> Result<Vec<MediaTask>, String> {
        match kind.trim() {
            "record" => {
                self.recordings.stop(&live_id)?;
            }
            "download" => {
                self.downloads.stop(&live_id)?;
            }
            _ => return Err(format!("未知任务类型: {kind}")),
        }
        Ok(self.list_media_tasks())
    }

    /// 移除任务中心里的一条已结束任务（保留落盘文件），返回最新任务列表。
    pub fn remove_media_task(
        &self,
        kind: String,
        live_id: String,
    ) -> Result<Vec<MediaTask>, String> {
        match kind.trim() {
            "record" => {
                self.recordings.forget(&live_id)?;
            }
            "download" => {
                self.downloads.remove(&live_id)?;
            }
            _ => return Err(format!("未知任务类型: {kind}")),
        }
        Ok(self.list_media_tasks())
    }

    /// Current account state (safe DTO only; token never leaves Rust).
    pub fn account_snapshot(&self) -> Account {
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        account_from_store(&store, String::new())
    }

    /// Request a real Pocket login SMS for the given mobile/area.
    pub async fn send_login_sms(
        this: Instance<Desktop48Backend>,
        mobile: String,
        area: String,
        answer: Option<String>,
    ) -> Result<SmsResult, String> {
        let api = this.with(|backend| backend.api())?;
        let result = pocket_auth::send_sms(
            &api.client,
            &api.gate,
            &api.device_id,
            &mobile,
            &area,
            answer.as_deref(),
        )
        .await?;
        Ok(SmsResult {
            need_captcha: result.need_captcha,
            question: result.question,
            options: result.options,
            message: result.message,
        })
    }

    /// Real Pocket SMS-code login. The resulting token is never exposed in DTOs.
    pub async fn login_with_sms(
        this: Instance<Desktop48Backend>,
        mobile: String,
        code: String,
        area: String,
    ) -> Result<Account, String> {
        let (api, store, unread, room_cache, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let outcome = pocket_auth::login_by_code(
            &api.client,
            &api.gate,
            &api.device_id,
            &mobile,
            &code,
            &area,
        )
        .await?;
        let mut session = StoredSession {
            token: outcome.token,
            mobile: mobile.trim().to_string(),
            area: pocket_auth::normalize_area(&area),
            profile: "pocket48".to_string(),
            saved_at_ms: now_ms(),
            ..Default::default()
        };
        account::apply_profile(&mut session, &outcome.profile);
        let (key, identity) = {
            let mut store = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.set_login(session)?;
            (account_unread_key(&store), account_user_identity(&store))
        };
        room_alerts.reset();
        unread.set_active_account_with_identity(key, identity);
        room_cache.clear_account_caches();
        let store = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(&store, String::new()))
    }

    /// Check the saved token against `user/info/reload` and refresh profile fields.
    /// Explicit server rejection clears the local session; network failure keeps it.
    pub async fn refresh_account(this: Instance<Desktop48Backend>) -> Result<Account, String> {
        let (api, store, rooms, unread, room_cache) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.rooms.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                ))
            })?;
        let existing = {
            let state = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state
                .session()
                .cloned()
                .ok_or_else(|| "尚未登录账号".to_string())?
        };
        match pocket_auth::reload_profile(&api.client, &api.gate, &api.device_id, &existing.token)
            .await
        {
            Ok(profile) => {
                let (account, key, identity) = {
                    let mut state = store
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.apply_refresh(&existing, &profile)?;
                    (
                        account_from_store(&state, "登录状态已通过服务器校验".to_string()),
                        account_unread_key(&state),
                        account_user_identity(&state),
                    )
                };
                unread.set_active_account_with_identity(key, identity);
                Ok(account)
            }
            Err(pocket_auth::ProfileReloadError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                Err(message)
            }
            Err(pocket_auth::ProfileReloadError::Transport(message)) => {
                Err(format!("校验登录状态失败（已保留本地会话）：{message}"))
            }
        }
    }

    /// Clear the local session. Does not touch the data directory database or Tauri files.
    pub fn logout_account(&mut self) -> Result<Account, String> {
        self.account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .logout_active()?;
        self.after_account_changed();
        self.unread.set_active_account_with_identity(None, None);
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(
            &store,
            "已退出登录，本地会话已清除".to_string(),
        ))
    }

    /// Every saved Pocket account (never includes tokens).
    pub fn list_accounts(&self) -> Vec<AccountEntry> {
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        store
            .list_accounts()
            .into_iter()
            .map(AccountEntry::from)
            .collect()
    }

    /// Switch to another saved account. Keeps the previous account saved.
    pub fn switch_account(&mut self, id: String) -> Result<Account, String> {
        let (account, key, identity) = {
            let mut store = self
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.switch_account(&id)?;
            (
                account_from_store(&store, String::new()),
                account_unread_key(&store),
                account_user_identity(&store),
            )
        };
        self.after_account_changed();
        self.unread.set_active_account_with_identity(key, identity);
        Ok(account)
    }

    /// Signed out of the active account but keep every saved account.
    pub fn switch_to_guest(&mut self) -> Result<Account, String> {
        {
            let mut store = self
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.switch_to_guest()?;
        }
        self.after_account_changed();
        self.unread.set_active_account_with_identity(None, None);
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(&store, String::new()))
    }

    /// Remove one saved account; removing the active account also clears the session.
    pub fn remove_account(&mut self, id: String) -> Result<Account, String> {
        let (account, key, identity, removed_unread_key) = {
            let mut store = self
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let removed_key = store
                .list_accounts()
                .into_iter()
                .find(|entry| entry.id == id)
                .map(|entry| entry.user_id.trim().to_string())
                .filter(|uid| !uid.is_empty());
            store.remove_account(&id)?;
            (
                account_from_store(&store, String::new()),
                account_unread_key(&store),
                account_user_identity(&store),
                removed_key,
            )
        };
        if let Some(removed_key) = removed_unread_key {
            self.unread.remove_account_unread(&removed_key);
        }
        if key.is_none() {
            self.after_account_changed();
        } else {
            self.room_cache.clear_account_caches();
        }
        self.unread.set_active_account_with_identity(key, identity);
        Ok(account)
    }

    /// Real Pocket password login (password is AES encrypted before it leaves Rust).
    pub async fn login_with_password(
        this: Instance<Desktop48Backend>,
        mobile: String,
        password: String,
    ) -> Result<Account, String> {
        let (api, store, unread, room_cache, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let outcome = pocket_auth::login_by_password(
            &api.client,
            &api.gate,
            &api.device_id,
            &mobile,
            &password,
        )
        .await?;
        let mut session = StoredSession {
            token: outcome.token,
            mobile: mobile.trim().to_string(),
            area: "86".to_string(),
            profile: "pocket48".to_string(),
            saved_at_ms: now_ms(),
            ..Default::default()
        };
        account::apply_profile(&mut session, &outcome.profile);
        let (key, identity) = {
            let mut store = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.set_login(session)?;
            (account_unread_key(&store), account_user_identity(&store))
        };
        room_alerts.reset();
        unread.set_active_account_with_identity(key, identity);
        room_cache.clear_account_caches();
        let store = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(&store, String::new()))
    }

    /// 丝瓜账号 OAuth code 登录（code 来自官方授权页，密码只在官方页面内输入）。
    pub async fn login_with_sigua_code(
        this: Instance<Desktop48Backend>,
        code: String,
    ) -> Result<Account, String> {
        let (api, store, unread, room_cache, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let outcome =
            pocket_auth::login_by_sigua_code(&api.client, &api.gate, &api.device_id, &code).await?;
        let mut session = StoredSession {
            token: outcome.token,
            mobile: String::new(),
            area: "86".to_string(),
            profile: "pocket48".to_string(),
            saved_at_ms: now_ms(),
            ..Default::default()
        };
        account::apply_profile(&mut session, &outcome.profile);
        let (key, identity) = {
            let mut store = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.set_login(session)?;
            (account_unread_key(&store), account_user_identity(&store))
        };
        room_alerts.reset();
        unread.set_active_account_with_identity(key, identity);
        room_cache.clear_account_caches();
        let store = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(&store, String::new()))
    }

    /// Real Pocket login using a pasted token.
    pub async fn login_with_token(
        this: Instance<Desktop48Backend>,
        token: String,
        mobile: Option<String>,
    ) -> Result<Account, String> {
        let (api, store, unread, room_cache, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let outcome =
            pocket_auth::login_by_token(&api.client, &api.gate, &api.device_id, &token).await?;
        let mut session = StoredSession {
            token: outcome.token,
            mobile: mobile.unwrap_or_default().trim().to_string(),
            area: "86".to_string(),
            profile: "pocket48".to_string(),
            saved_at_ms: now_ms(),
            ..Default::default()
        };
        account::apply_profile(&mut session, &outcome.profile);
        let (key, identity) = {
            let mut store = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.set_login(session)?;
            (account_unread_key(&store), account_user_identity(&store))
        };
        room_alerts.reset();
        unread.set_active_account_with_identity(key, identity);
        room_cache.clear_account_caches();
        let store = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(account_from_store(&store, String::new()))
    }

    /// Validate the active login against the Pocket server and return profile stats.
    pub async fn verify_login(this: Instance<Desktop48Backend>) -> Result<VerifyResult, String> {
        let (api, store, rooms, unread, room_cache) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.rooms.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                ))
            })?;
        let existing = {
            let state = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.session().cloned()
        };
        let Some(existing) = existing else {
            return Ok(VerifyResult {
                valid: false,
                message: "未登录口袋48账号".to_string(),
                ..Default::default()
            });
        };
        match pocket_auth::verify_login(&api.client, &api.gate, &api.device_id, &existing.token)
            .await
        {
            Ok(result) => {
                if result.valid && !result.nickname.is_empty() {
                    let profile = pocket_auth::PocketProfile {
                        nickname: result.nickname.clone(),
                        user_id: result.user_id.clone(),
                        ..Default::default()
                    };
                    if let Ok(mut state) = store.lock() {
                        let _ = state.apply_refresh(&existing, &profile);
                        let key = account_unread_key(&state);
                        let id = account_user_identity(&state);
                        unread.set_active_account_with_identity(key, id);
                    }
                }
                Ok(result.into())
            }
            Err(pocket_auth::ProfileReloadError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                Ok(VerifyResult {
                    valid: false,
                    message,
                    ..Default::default()
                })
            }
            Err(pocket_auth::ProfileReloadError::Transport(message)) => {
                Err(format!("校验登录状态失败（已保留本地会话）：{message}"))
            }
        }
    }

    /// Daily Pocket check-in for the active account.
    pub async fn check_in(this: Instance<Desktop48Backend>) -> Result<CheckInResult, String> {
        let (api, store, rooms, unread, room_cache) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.rooms.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                ))
            })?;
        let token = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .token()?;
        match pocket_auth::check_in(&api.client, &api.gate, &api.device_id, &token).await {
            Ok(result) => Ok(result.into()),
            Err(PocketActionError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                Err(message)
            }
            Err(PocketActionError::Failed(message)) => Err(message),
            Err(PocketActionError::Transport(message)) => Err(message),
        }
    }

    /// Linked primary/sub accounts of the active Pocket account.
    pub async fn linked_accounts(
        this: Instance<Desktop48Backend>,
    ) -> Result<LinkedAccountList, String> {
        let (api, store, rooms, unread, room_cache) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.rooms.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                ))
            })?;
        let session = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .session()
            .cloned()
            .ok_or_else(|| "未登录口袋48账号".to_string())?;
        match pocket_auth::linked_accounts(
            &api.client,
            &api.gate,
            &api.device_id,
            &session.token,
            &session.user_id,
            &session.nickname,
            &session.avatar,
        )
        .await
        {
            Ok(list) => Ok(list.into()),
            Err(PocketActionError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                Err(message)
            }
            Err(PocketActionError::Failed(message)) => Err(message),
            Err(PocketActionError::Transport(message)) => Err(message),
        }
    }

    /// Switch to a linked primary/sub account under the same Pocket login.
    pub async fn switch_linked_account(
        this: Instance<Desktop48Backend>,
        user_id: String,
    ) -> Result<Account, String> {
        let (api, store, rooms, unread, room_cache) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.rooms.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                ))
            })?;
        let session = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .session()
            .cloned()
            .ok_or_else(|| "未登录口袋48账号".to_string())?;
        let list = match pocket_auth::linked_accounts(
            &api.client,
            &api.gate,
            &api.device_id,
            &session.token,
            &session.user_id,
            &session.nickname,
            &session.avatar,
        )
        .await
        {
            Ok(list) => list,
            Err(PocketActionError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                return Err(message);
            }
            Err(PocketActionError::Failed(message)) => return Err(message),
            Err(PocketActionError::Transport(message)) => return Err(message),
        };
        let target = list
            .accounts
            .iter()
            .find(|item| item.user_id == user_id.trim())
            .cloned()
            .ok_or_else(|| "该账号未绑定到当前口袋48账号".to_string())?;
        if target.user_id == session.user_id {
            let store = store
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            return Ok(account_from_store(&store, String::new()));
        }
        match pocket_auth::switch_linked_account(
            &api.client,
            &api.gate,
            &api.device_id,
            &session.token,
            &target,
        )
        .await
        {
            Ok(result) => {
                let mut next = StoredSession {
                    token: result.token,
                    mobile: session.mobile.clone(),
                    area: session.area.clone(),
                    profile: session.profile.clone(),
                    nickname: if result.profile.nickname.trim().is_empty() {
                        target.nickname.clone()
                    } else {
                        result.profile.nickname.clone()
                    },
                    avatar: if result.profile.avatar.trim().is_empty() {
                        target.avatar.clone()
                    } else {
                        result.profile.avatar.clone()
                    },
                    user_id: if result.user_id.trim().is_empty() {
                        target.user_id.clone()
                    } else {
                        result.user_id.clone()
                    },
                    saved_at_ms: now_ms(),
                    ..Default::default()
                };
                if next.nickname.trim().is_empty() {
                    next.nickname = target.nickname.clone();
                }
                let (account, key, identity) = {
                    let mut store = store
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    store.adopt_session(next, Some(&session.token))?;
                    (
                        account_from_store(&store, String::new()),
                        account_unread_key(&store),
                        account_user_identity(&store),
                    )
                };
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(key, identity);
                Ok(account)
            }
            Err(PocketActionError::Invalid(message)) => {
                store
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .expire_active()?;
                identity::clear_post_key();
                identity::clear_im_key();
                rooms.reset();
                this.with(|backend| {
                    backend.room_alerts.reset();
                    backend
                        .live_chats
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .disconnect_all();
                });
                room_cache.clear_account_caches();
                unread.set_active_account_with_identity(None, None);
                Err(message)
            }
            Err(PocketActionError::Failed(message)) => Err(message),
            Err(PocketActionError::Transport(message)) => Err(message),
        }
    }

    /// B 站 Cookie 保存状态（不返回 Cookie 内容）。
    pub fn bilibili_cookie_status(&self) -> BilibiliCookieStatus {
        self.bilibili_live.cookie_status().into()
    }

    /// Save a normalized B 站 Cookie for live stream resolution.
    pub fn save_bilibili_cookie(&self, cookie: String) -> Result<BilibiliCookieStatus, String> {
        let status = self.bilibili_live.save_cookie(&cookie)?;
        self.bilibili_live.mark_cookie_changed();
        Ok(status.into())
    }

    /// Remove the saved B 站 Cookie.
    pub fn clear_bilibili_cookie(&self) -> Result<BilibiliCookieStatus, String> {
        let status = self.bilibili_live.clear_cookie()?;
        self.bilibili_live.mark_cookie_changed();
        Ok(status.into())
    }

    /// Validate the saved B 站 Cookie against `api.bilibili.com/x/web-interface/nav`.
    pub async fn validate_bilibili_cookie(
        this: Instance<Desktop48Backend>,
    ) -> BilibiliCookieValidation {
        let (live, http) =
            this.with(|backend| (backend.bilibili_live.clone(), backend.bilibili_http.clone()));
        live.validate_cookie(&http).await.into()
    }

    /// 生成 B 站扫码登录二维码（svg 字符串）。
    pub async fn bilibili_login_qr_create(
        this: Instance<Desktop48Backend>,
    ) -> Result<BilibiliLoginQr, String> {
        let (live, http) =
            this.with(|backend| (backend.bilibili_live.clone(), backend.bilibili_http.clone()));
        live.create_login_qr(&http).await.map(Into::into)
    }

    /// 轮询 B 站扫码登录；成功后保存 Cookie 并刷新缓存。
    pub async fn bilibili_login_qr_poll(
        this: Instance<Desktop48Backend>,
        qrcode_key: String,
    ) -> Result<BilibiliLoginPoll, String> {
        let (live, http) =
            this.with(|backend| (backend.bilibili_live.clone(), backend.bilibili_http.clone()));
        let poll = live.poll_login_qr(&http, &qrcode_key).await?;
        let status = if let Some(cookie) = poll.cookie {
            let saved = live.save_cookie(&cookie)?;
            live.mark_cookie_changed();
            Some(saved.into())
        } else {
            None
        };
        Ok(BilibiliLoginPoll {
            state: poll.state,
            message: poll.message,
            status,
        })
    }

    /// B 站图床代理（带 B 站 Referer 取图并转 data URL，绕开 WebView 直连 403）。
    pub async fn bilibili_image_data_url(
        this: Instance<Desktop48Backend>,
        url: String,
    ) -> Result<String, String> {
        let http = this.with(|backend| backend.bilibili_http.clone());
        net::fetch_bilibili_image_data_url(&http, &url).await
    }

    /// 拉取五个团体官方直播间信息（公演匹配 B 站直播间与弹幕用）。
    pub async fn bilibili_room_infos(
        this: Instance<Desktop48Backend>,
        force: Option<bool>,
    ) -> Vec<BilibiliRoomInfo> {
        let (cache, http) = this.with(|backend| {
            (
                backend.bilibili_rooms.clone(),
                backend.bilibili_http.clone(),
            )
        });
        cache
            .room_infos(&http, force.unwrap_or(false))
            .await
            .into_iter()
            .map(BilibiliRoomInfo::from)
            .collect()
    }

    /// B 站「关注的直播」（只保留正在开播的房间）。
    pub async fn get_bilibili_followed_live_rooms(
        this: Instance<Desktop48Backend>,
        force: Option<bool>,
    ) -> Result<Vec<BilibiliFollowedRoom>, String> {
        let (live, http) =
            this.with(|backend| (backend.bilibili_live.clone(), backend.bilibili_http.clone()));
        live.followed_rooms(&http, force.unwrap_or(false))
            .await
            .map(|rooms| rooms.into_iter().map(BilibiliFollowedRoom::from).collect())
            .map_err(|error| error.message)
    }

    /// 解析 B 站直播流并登记本地 HTTP-FLV 会话。
    pub async fn create_bilibili_live_stream(
        this: Instance<Desktop48Backend>,
        room_id: u64,
        live_id: String,
        force_refresh: Option<bool>,
        qn: Option<u32>,
    ) -> CreateBilibiliLiveStreamResult {
        if live_id.trim().is_empty() {
            return CreateBilibiliLiveStreamResult {
                ok: false,
                session: None,
                error: Some(BilibiliLiveErrorInfo {
                    code: "invalid_request".to_string(),
                    message: "无效的直播标识".to_string(),
                    retry_at: None,
                }),
            };
        }
        let (live, http, media) = this.with(|backend| {
            (
                backend.bilibili_live.clone(),
                backend.bilibili_http.clone(),
                backend.state.as_ref().map(|state| state.media.clone()).ok(),
            )
        });
        let stream = match live
            .resolve_stream(&http, room_id, qn, force_refresh.unwrap_or(false))
            .await
        {
            Ok(stream) => stream,
            Err(error) => {
                return CreateBilibiliLiveStreamResult {
                    ok: false,
                    session: None,
                    error: Some(error.into()),
                };
            }
        };
        let Some(media) = media else {
            return CreateBilibiliLiveStreamResult {
                ok: false,
                session: None,
                error: Some(BilibiliLiveErrorInfo {
                    code: "internal".to_string(),
                    message: "本地流媒体服务尚未启动".to_string(),
                    retry_at: None,
                }),
            };
        };
        if let Err(error) = media.start() {
            return CreateBilibiliLiveStreamResult {
                ok: false,
                session: None,
                error: Some(BilibiliLiveErrorInfo {
                    code: "internal".to_string(),
                    message: error,
                    retry_at: None,
                }),
            };
        }
        match media.create_bilibili_session(&live_id, &stream) {
            Ok(session) => CreateBilibiliLiveStreamResult {
                ok: true,
                session: Some(session.into()),
                error: None,
            },
            Err(message) => CreateBilibiliLiveStreamResult {
                ok: false,
                session: None,
                error: Some(BilibiliLiveErrorInfo {
                    code: "internal".to_string(),
                    message,
                    retry_at: None,
                }),
            },
        }
    }

    /// 停止并移除某场直播的本地转流会话。
    pub fn stop_live_stream(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<(), String> {
        let media = this.with(|backend| backend.media())?;
        media.stop_session(&live_id);
        Ok(())
    }

    /// 本地播放器静态运行时基址；首次调用会启动仅监听 127.0.0.1 的媒体服务。
    pub fn player_asset_base_url(this: Instance<Desktop48Backend>) -> Result<String, String> {
        let media = this.with(|backend| backend.media())?;
        media.player_assets_base_url()
    }

    /// 开始 B 站房间弹幕会话（同房间多窗口共享连接，按订阅者排队）。
    pub async fn bilibili_danmaku_start(
        this: Instance<Desktop48Backend>,
        room_id: u64,
        subscriber: String,
    ) -> bool {
        if room_id == 0 || subscriber.trim().is_empty() {
            return false;
        }
        let (sessions, queues, http, live) = this.with(|backend| {
            (
                backend.danmaku_sessions.clone(),
                backend.danmaku_queues.clone(),
                backend.bilibili_http.clone(),
                backend.bilibili_live.clone(),
            )
        });
        let key = format!("{room_id}:{subscriber}");
        let queue_target = queues.clone();
        let result = sessions
            .start(room_id, &subscriber, http, live, move |batch| {
                let mut guard = queue_target
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let queue = guard.entry(key.clone()).or_default();
                if queue.len() >= 64 {
                    queue.pop_front();
                }
                queue.push_back(batch);
            })
            .await;
        match result {
            Ok(()) => true,
            Err(error) => {
                desktop48_core::app_log_line!("[danmaku] B 站房间 {room_id} 握手失败: {error}");
                false
            }
        }
    }

    /// 拉取订阅者待消费的 B 站弹幕（批量合并）。
    pub fn bilibili_danmaku_poll(&self, room_id: u64, subscriber: String) -> BilibiliDanmakuBatch {
        let key = format!("{room_id}:{subscriber}");
        let mut items = Vec::new();
        if let Ok(mut guard) = self.danmaku_queues.lock()
            && let Some(queue) = guard.get_mut(&key)
        {
            for batch in queue.drain(..) {
                for item in batch.items {
                    items.push(BilibiliDanmakuItem {
                        text: item.text,
                        username: item.username,
                        user_id: item.user_id,
                        emots: item.emots.map(|emots| {
                            emots
                                .into_iter()
                                .map(|(name, emote)| BilibiliDanmakuEmote {
                                    name,
                                    url: emote.url,
                                    width: emote.width,
                                    height: emote.height,
                                })
                                .collect()
                        }),
                    });
                }
            }
        }
        BilibiliDanmakuBatch { room_id, items }
    }

    /// 停止某窗口对 B 站房间弹幕的订阅。
    pub fn bilibili_danmaku_stop(&self, room_id: u64, subscriber: String) {
        let key = format!("{room_id}:{subscriber}");
        if let Ok(mut guard) = self.danmaku_queues.lock() {
            guard.remove(&key);
        }
        self.danmaku_sessions.stop(room_id, &subscriber);
    }

    /// 打开系统目录选择框；返回绝对路径，取消时返回空字符串。
    pub async fn pick_directory(
        this: Instance<Desktop48Backend>,
        default_path: Option<String>,
    ) -> String {
        let _ = &this;
        let mut dialog = rfd::AsyncFileDialog::new().set_title("选择文件夹");
        if let Some(path) = default_path.filter(|path| !path.trim().is_empty()) {
            dialog = dialog.set_directory(path);
        }
        dialog
            .pick_folder()
            .await
            .map(|handle| handle.path().to_string_lossy().to_string())
            .unwrap_or_default()
    }

    /// Diagnose connectivity to the Pocket API and media endpoints.
    pub async fn net_diagnose(
        this: Instance<Desktop48Backend>,
    ) -> Result<Vec<DiagnoseItem>, String> {
        let api = this.with(|backend| backend.api())?;
        let items = diagnose::diagnose_targets(&api).await?;
        Ok(items.into_iter().map(DiagnoseItem::from).collect())
    }

    /// Clear room/unread/live-chat/dress-up state after the active account changed.
    fn after_account_changed(&mut self) {
        identity::clear_post_key();
        identity::clear_im_key();
        pocket_auth::clear_dress_up_cache();
        pocket_bubble_skin::reset_room_bubble_skin_cache();
        self.rooms.reset();
        self.room_alerts.reset();
        self.live_chats
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .disconnect_all();
        self.room_cache.clear_account_caches();
    }

    fn room_auth(this: Instance<Desktop48Backend>) -> Result<(Arc<PocketApi>, String), String> {
        this.with(|backend| -> Result<_, String> {
            let api = backend.api()?;
            let token = backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()?;
            Ok((api, token))
        })
    }

    fn room_auth_with_cache(
        this: Instance<Desktop48Backend>,
    ) -> Result<(Arc<PocketApi>, String, Arc<RoomCache>), String> {
        this.with(|backend| -> Result<_, String> {
            let api = backend.api()?;
            let token = backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()?;
            Ok((api, token, backend.room_cache.clone()))
        })
    }

    fn room_auth_with_icons(this: Instance<Desktop48Backend>) -> Result<RoomAuthBundle, String> {
        this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            let token = backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()?;
            Ok(RoomAuthBundle {
                api: backend.api()?,
                token,
                cache: backend.room_cache.clone(),
                icons: backend.server_icons.clone(),
            })
        })
    }

    fn pocket_auth_with_account(
        this: Instance<Desktop48Backend>,
    ) -> Result<PocketAuthWithAccount, String> {
        this.with(|backend| -> Result<_, String> {
            let api = backend.api()?;
            let account = backend.account.clone();
            let token = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()?;
            Ok((api, account, token))
        })
    }

    /// List followed member ids that currently have a real room server.
    pub async fn fetch_room_map(
        this: Instance<Desktop48Backend>,
    ) -> Result<Vec<RoomMapEntry>, String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        let map = cache
            .star_map(&api.client, &api.gate, &api.device_id, &token)
            .await?;
        let channels = cache.channel_map();
        let mut entries: Vec<RoomMapEntry> = map
            .into_iter()
            .map(|(user_id, server_id)| {
                let channel_id = user_id
                    .parse::<i64>()
                    .ok()
                    .and_then(|id| channels.get(&id))
                    .map(|(_, channel_id)| channel_id.clone())
                    .unwrap_or_default();
                RoomMapEntry {
                    channel_id,
                    user_id,
                    server_id,
                }
            })
            .collect();
        entries.sort_by(|a, b| a.user_id.cmp(&b.user_id));
        Ok(entries)
    }

    /// 落盘频道缓存里的关注成员 → serverId（零网络，列表先渲染用）。
    pub fn fetch_room_map_cached(
        this: Instance<Desktop48Backend>,
    ) -> Result<Vec<RoomMapEntry>, String> {
        let cache = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok(backend.room_cache.clone())
        })?;
        let mut entries: Vec<RoomMapEntry> = cache
            .channel_map()
            .into_iter()
            .map(|(user_id, (server_id, channel_id))| RoomMapEntry {
                user_id: user_id.to_string(),
                server_id,
                channel_id,
            })
            .collect();
        entries.sort_by(|a, b| a.user_id.cmp(&b.user_id));
        Ok(entries)
    }

    /// Read the real room server + channel list for one member using the local session token.
    pub async fn fetch_room_overview(
        this: Instance<Desktop48Backend>,
        user_id: i64,
    ) -> Result<RoomOverview, String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        let overview = cache
            .overview(&api.client, &api.gate, &api.device_id, &token, user_id)
            .await?;
        Ok(RoomOverview {
            user_id: overview.user_id,
            server_id: overview.server_id,
            server_name: overview.server_name,
            server_icon: overview.server_icon,
            channels: overview
                .channels
                .into_iter()
                .map(|channel| RoomChannel {
                    channel_id: channel.channel_id,
                    channel_name: channel.channel_name,
                    last_message: channel.last_message,
                    last_sender: channel.last_sender,
                })
                .collect(),
        })
    }

    /// Read the full server detail (server card metadata + channel names/icons).
    /// `force = true` 绕过 5 分钟缓存重新拉取（旧版 `pocketGetServerDetail` 的 force 口径）。
    pub async fn fetch_room_server_detail(
        this: Instance<Desktop48Backend>,
        server_id: String,
        force: Option<bool>,
    ) -> Result<RoomServerDetail, String> {
        let (auth, account, unread, room_alerts) = this.with(|backend| -> Result<_, String> {
            Ok((
                Self::room_auth_with_icons(this.clone())?,
                backend.account.clone(),
                backend.unread.clone(),
                backend.room_alerts.clone(),
            ))
        })?;
        let detail = auth
            .cache
            .detail(
                &auth.api.client,
                &auth.api.gate,
                &auth.api.device_id,
                &auth.token,
                &server_id,
                force.unwrap_or(false),
            )
            .await?;
        if !pocket_token_unchanged(&account, &auth.token) {
            return Err("登录状态已变更，请重试".to_string());
        }
        // server/detail 拿到的图标一并进落盘缓存：左列头像不必等分区列表回包。
        // serverIcon 缺失时按旧版口径回退 serverDefaultIcon。
        let icon_server = if detail.server_id.is_empty() {
            server_id.trim()
        } else {
            detail.server_id.trim()
        };
        let icon = if detail.server_icon.is_empty() {
            detail.server_default_icon.as_str()
        } else {
            detail.server_icon.as_str()
        };
        auth.icons.remember(icon_server, icon, now_ms());
        let mut names_updated = false;
        for ch in &detail.channels {
            if unread.remember_channel_name(&ch.channel_id, &ch.channel_name) {
                names_updated = true;
            }
        }
        if names_updated {
            room_alerts.refresh_notify_flags(&unread.push_targets());
        }
        Ok(detail.into())
    }

    /// 批量解析房间服务器图标（`serverIcon` 优先，缺省回退 `serverDefaultIcon`）。
    /// 只返回命中的条目；未命中由前端保留成员 / 官方头像兜底。
    pub async fn room_server_icons(
        this: Instance<Desktop48Backend>,
        server_ids: Vec<String>,
    ) -> Result<Vec<RoomServerIcon>, String> {
        let (api, account, cache) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.api()?,
                backend.account.clone(),
                backend.server_icons.clone(),
            ))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.session().map(|session| session.token.clone())
        };
        let Some(token) = token else {
            return Ok(Vec::new());
        };
        let mut targets: Vec<String> = Vec::new();
        for raw in &server_ids {
            let id = raw.trim();
            if !id.is_empty() && !targets.iter().any(|item| item == id) {
                targets.push(id.to_string());
            }
        }
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let now = now_ms();
        let mut found: HashMap<String, String> = HashMap::new();
        let mut missing: Vec<String> = Vec::new();
        for id in &targets {
            match cache.cached(id, now) {
                Some(icon) => {
                    found.insert(id.clone(), icon);
                }
                None => missing.push(id.clone()),
            }
        }
        if !missing.is_empty() {
            let icons =
                room_read::server_icons(&api.client, &api.gate, &api.device_id, &token, &missing)
                    .await?;
            let at = now_ms();
            for item in icons {
                cache.remember(&item.server_id, &item.icon, at);
                found.insert(item.server_id, item.icon);
            }
        }
        Ok(targets
            .into_iter()
            .filter_map(|server_id| {
                found
                    .remove(&server_id)
                    .map(|icon| RoomServerIcon { server_id, icon })
            })
            .collect())
    }

    /// 内存图标缓存命中的批量读取（零网络；启动时已从落盘恢复，过期条目也先给旧图）。
    /// 页面挂载时同步种图标，左列头像首帧就是服务器图标，不再先显成员头像再翻转。
    pub fn room_server_icons_cached(
        this: Instance<Desktop48Backend>,
        server_ids: Vec<String>,
    ) -> Result<Vec<RoomServerIcon>, String> {
        let cache = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok(backend.server_icons.clone())
        })?;
        let mut found: Vec<RoomServerIcon> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for raw in &server_ids {
            let id = raw.trim();
            if id.is_empty() || seen.iter().any(|item| item == id) {
                continue;
            }
            seen.push(id.to_string());
            if let Some(icon) = cache.latest(id) {
                found.push(RoomServerIcon {
                    server_id: id.to_string(),
                    icon,
                });
            }
        }
        Ok(found)
    }

    /// 统一房间频道状态查询（`room/info`）：单出口返回 `ok` / `gated` / `missing`，并同步未读与小房间解锁态。
    pub async fn inspect_room_channel(
        this: Instance<Desktop48Backend>,
        channel_id: String,
        force: Option<bool>,
    ) -> Result<RoomChannelStateDto, String> {
        let (api, token, cache, account, unread, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                let (api, token, cache) = Self::room_auth_with_cache(this.clone())?;
                Ok((
                    api,
                    token,
                    cache,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let state = cache
            .inspect_room_channel(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                &channel_id,
                force.unwrap_or(false),
            )
            .await?;
        if !pocket_token_unchanged(&account, &token) {
            return Err("登录状态已变更，请重试".to_string());
        }
        sync_inspected_channel_state(&unread, &room_alerts, &channel_id, &state);
        Ok(state.into())
    }

    /// Current account's room permissions and message-board state (`room/info`).
    pub async fn room_permissions(
        this: Instance<Desktop48Backend>,
        channel_id: String,
    ) -> Result<Option<RoomPermission>, String> {
        let (api, token, cache, account, unread, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                let (api, token, cache) = Self::room_auth_with_cache(this.clone())?;
                Ok((
                    api,
                    token,
                    cache,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let state = cache
            .inspect_room_channel(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                &channel_id,
                false,
            )
            .await?;
        if !pocket_token_unchanged(&account, &token) {
            return Err("登录状态已变更，请重试".to_string());
        }
        sync_inspected_channel_state(&unread, &room_alerts, &channel_id, &state);
        Ok(match state {
            room_read::RoomChannelState::Ok { permission, .. } => Some(permission.into()),
            _ => None,
        })
    }

    /// Read one page of real room messages.
    pub async fn fetch_room_messages(
        this: Instance<Desktop48Backend>,
        channel_id: String,
        server_id: String,
        scope: String,
        next_time: i64,
    ) -> Result<RoomMessages, String> {
        let (api, token) = Self::room_auth(this)?;
        let page = room_read::room_messages(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            &channel_id,
            &server_id,
            &scope,
            next_time,
        )
        .await?;
        Ok(RoomMessages {
            messages: page.messages.into_iter().map(RoomMessage::from).collect(),
            next_time: page.next_time,
        })
    }

    /// Resolve one member's big-room channel through server jump (works for unfollowed members).
    pub async fn fetch_room_channel(
        this: Instance<Desktop48Backend>,
        user_id: i64,
    ) -> Result<Option<RoomChannelRef>, String> {
        let (api, token) = Self::room_auth(this)?;
        let channel =
            room_read::room_channel(&api.client, &api.gate, &api.device_id, &token, user_id)
                .await?;
        if channel.server_id.trim().is_empty() || channel.channel_id.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(RoomChannelRef {
            server_id: channel.server_id,
            channel_id: channel.channel_id,
        }))
    }

    /// Delete one of the current account's own room messages.
    pub async fn delete_room_message(
        this: Instance<Desktop48Backend>,
        channel_id: String,
        msg_id_client: String,
        msg_time: i64,
    ) -> Result<(), String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        room_read::delete_room_message(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            &channel_id,
            &msg_id_client,
            msg_time,
        )
        .await?;
        cache.invalidate_room_info(Some(&channel_id));
        Ok(())
    }

    /// Open an explicit QChat connection for one room channel (receive-only).
    pub async fn connect_room_realtime(
        this: Instance<Desktop48Backend>,
        server_id: String,
        channel_id: String,
        read_only: bool,
        force_reconnect: Option<bool>,
    ) -> Result<RoomRealtimeStatus, String> {
        if server_id.trim().is_empty() || channel_id.trim().is_empty() {
            return Err("缺少房间服务器或频道 ID".to_string());
        }
        let rooms = this.with(|backend| backend.rooms.clone());
        let (api, token) = Self::room_auth(this)?;
        Ok(rooms
            .connect_realtime_with_options(
                &api,
                &token,
                &server_id,
                &channel_id,
                read_only,
                force_reconnect.unwrap_or(false),
            )
            .await?
            .into())
    }

    /// Drain queued QChat connection events/messages without waiting.
    pub fn poll_room_realtime(&self) -> RoomRealtimeBatch {
        self.rooms.poll_realtime().into()
    }

    /// Stop the QChat connection and return to the HTTP polling path.
    pub fn disconnect_room_realtime(&self) -> RoomRealtimeStatus {
        self.rooms.disconnect_realtime().into()
    }

    /// Send one normalized plain-text / reply message over the connected QChat channel.
    /// 发送前读一次 `room/info` 权限缓存（30s）：服务端 `cdTime` 更大时以它为限流窗口
    /// （与旧版 `pocketSendRoomMessage` 一致；权限拉取失败不阻断发送）。
    pub async fn send_room_message(
        this: Instance<Desktop48Backend>,
        server_id: String,
        channel_id: String,
        text: String,
        reply: Option<RoomReplyTarget>,
    ) -> Result<RoomSendResult, String> {
        let (api, token, cache, account, rooms) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            let api = backend.api()?;
            let token = backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()?;
            Ok((
                api,
                token,
                backend.room_cache.clone(),
                backend.account.clone(),
                backend.rooms.clone(),
            ))
        })?;
        let permission = cache
            .permissions(&api.client, &api.gate, &api.device_id, &token, &channel_id)
            .await
            .ok()
            .flatten();
        let cooldown_ms = permission
            .as_ref()
            .map(|p| p.cd_time.max(0) as u64)
            .unwrap_or(0);
        let owner_id = permission.as_ref().map(|p| p.owner_id).filter(|id| *id > 0);
        let meta_bubble_id = permission
            .as_ref()
            .map(|p| p.bubble_id.clone())
            .unwrap_or_default();
        let reply = reply.map(|target| {
            let gift_name = target.gift_name.trim().to_string();
            room_send::ReplyTarget {
                msg_id_client: target.msg_id_client.trim().to_string(),
                sender_name: target.sender_name.trim().to_string(),
                text: target.text.trim().to_string(),
                gift_info: if gift_name.is_empty() {
                    None
                } else {
                    Some(serde_json::json!({
                        "giftName": gift_name,
                        "giftNum": target.gift_count.max(1),
                    }))
                },
            }
        });
        let sent = rooms
            .send_message(
                &api,
                &account,
                &server_id,
                &channel_id,
                &text,
                reply,
                cooldown_ms,
                owner_id,
                &meta_bubble_id,
            )
            .await?;
        Ok(send_result(sent))
    }

    fn gift_parts(this: Instance<Desktop48Backend>) -> Result<GiftParts, String> {
        let (api, account, data_dir) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.api()?,
                backend.account.clone(),
                backend.data_dir.clone(),
            ))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store
                .session()
                .map(|session| session.token.clone())
                .ok_or_else(|| "尚未登录账号".to_string())?
        };
        Ok((api, account, data_dir, token))
    }

    /// 直播礼物目录。
    pub async fn pocket_get_live_gifts(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LiveGiftCatalog, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_live_gifts(&pocket, &live_id).await
        };
        Ok(settle_pocket_result(this, &account, &token, result)?.into())
    }

    /// 当前账号钱包余额（鸡腿）。
    pub async fn pocket_get_live_gift_balance(
        this: Instance<Desktop48Backend>,
        account_key: String,
    ) -> Result<Option<f64>, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_live_gift_balance(&pocket, &account_key).await
        };
        settle_pocket_result(this, &account, &token, result)
    }

    /// 直播礼物数量规则。
    pub async fn pocket_get_live_gift_quantities(
        this: Instance<Desktop48Backend>,
        gift_id: String,
    ) -> Result<GiftQuantities, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_live_gift_quantities(&pocket, &gift_id).await
        };
        Ok(settle_pocket_result(this, &account, &token, result)?.into())
    }

    /// 直播送礼（结果不明时返回待核对记录并锁定本账号后续赠送）。
    pub async fn pocket_send_live_gift(
        this: Instance<Desktop48Backend>,
        order: LiveGiftOrder,
    ) -> Result<GiftSendResult, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::send_live_gift(&pocket, order.into()).await
        };
        let value = settle_pocket_result(this, &account, &token, result)?;
        Ok(gift_send_result(value))
    }

    /// 房间礼物目录（按 room/info 的房主与 sendGift 权限过滤）。
    pub async fn pocket_get_room_gifts(
        this: Instance<Desktop48Backend>,
        channel_id: String,
    ) -> Result<RoomGiftCatalog, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let cache = this.with(|backend| -> Result<_, String> { Ok(backend.room_cache.clone()) })?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_room_gifts(&cache, &pocket, &channel_id).await
        };
        Ok(settle_pocket_result(this, &account, &token, result)?.into())
    }

    /// 房间礼物数量档位。
    pub async fn pocket_get_room_gift_quantities(
        this: Instance<Desktop48Backend>,
        gift_id: String,
    ) -> Result<GiftQuantities, String> {
        let _ = this;
        Ok(pocket_gift::get_room_gift_quantities(&gift_id)?.into())
    }

    /// 房间送礼。
    pub async fn pocket_send_room_gift(
        this: Instance<Desktop48Backend>,
        order: RoomGiftOrder,
    ) -> Result<GiftSendResult, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let cache = this.with(|backend| -> Result<_, String> { Ok(backend.room_cache.clone()) })?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::send_room_gift(&cache, &pocket, order.into()).await
        };
        let value = settle_pocket_result(this, &account, &token, result)?;
        Ok(gift_send_result(value))
    }

    /// 待核对的赠送记录（不存在返回 null）。
    pub async fn pocket_get_live_gift_review(
        this: Instance<Desktop48Backend>,
        account_key: String,
    ) -> Result<Option<GiftPendingReview>, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_live_gift_review(&pocket, &account_key)
        };
        let settled = settle_pocket_result(this, &account, &token, result)?;
        Ok(settled.as_ref().map(GiftPendingReview::from))
    }

    /// 用户核对后显式解除待确认锁定。
    pub async fn pocket_clear_live_gift_review(
        this: Instance<Desktop48Backend>,
        account_key: String,
        review_id: String,
    ) -> Result<(), String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::clear_live_gift_review(&pocket, &account_key, &review_id)
        };
        settle_pocket_result(this, &account, &token, result)
    }

    /// 理性消费提醒：返回文案表示需确认，null 表示可直接赠送。
    pub async fn pocket_check_gift_consume_reminder(
        this: Instance<Desktop48Backend>,
        account_key: String,
    ) -> Result<Option<String>, String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::get_gift_consume_reminder(&pocket, &account_key).await
        };
        settle_pocket_result(this, &account, &token, result)
    }

    /// 用户勾选今日不再提醒。
    pub async fn pocket_remember_gift_consume_reminder(
        this: Instance<Desktop48Backend>,
        account_key: String,
    ) -> Result<(), String> {
        let (api, account, data_dir, token) = Self::gift_parts(this.clone())?;
        let result = {
            let pocket = pocket_gift::GiftPocket::new(&api, &account, Path::new(&data_dir));
            pocket_gift::remember_gift_consume_reminder(&pocket, &account_key)
        };
        settle_pocket_result(this, &account, &token, result)
    }

    /// QChat 24/16 历史消息（只读预览）：直接建立一次性只读连接读取，不订阅推送、不解除门禁。
    #[allow(clippy::too_many_arguments)]
    pub async fn pocket_room_qchat_history(
        this: Instance<Desktop48Backend>,
        server_id: String,
        channel_id: String,
        begin_time: i64,
        end_time: i64,
        exclude_msg_id: String,
        limit: i64,
        reverse: bool,
    ) -> Result<RoomQChatHistoryPage, String> {
        let rooms = this.with(|backend| backend.rooms.clone());
        let (api, token) = Self::room_auth(this)?;
        let query = serde_json::json!({
            "serverId": server_id,
            "channelId": channel_id,
            "beginTime": begin_time.max(0) as u64,
            "endTime": end_time.max(0) as u64,
            "excludeMsgId": exclude_msg_id,
            "limit": limit.max(1) as u64,
            "reverse": reverse,
        });
        let client = rooms.shared_client(&api, &token).await?;
        let page = room_qchat_dev::fetch_history(&client, query).await?;
        Ok(RoomQChatHistoryPage {
            messages: page
                .messages
                .iter()
                .map(|raw| RoomMessage::from(room_read::message_from_qchat(raw)))
                .collect(),
            has_more: page.has_more,
            next_time: page.next_time,
        })
    }

    /// 当前激活账号的未读快照（rooms 只含未读 > 0 的关注成员；previews 为各频道最新一条）。
    pub fn unread_snapshot(&self) -> UnreadBatch {
        UnreadBatch::from(self.unread.snapshot())
    }

    /// 执行一轮未读检测（关注 = 口袋关注 ∪ 本地关注 − 屏蔽）；返回快照是否变化。
    pub async fn unread_tick(this: Instance<Desktop48Backend>) -> Result<bool, String> {
        let (api, account, unread, followed, blocked) =
            this.with(|backend| -> Result<_, String> {
                let state = backend.state.as_ref().map_err(|error| error.clone())?;
                let database = state.production.database();
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    database.member_flag_ids("followed")?,
                    database.member_flag_ids("blocked")?,
                ))
            })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.session().map(|session| session.token.clone())
        };
        let Some(token) = token else {
            unread.clear_account_unread();
            return Ok(false);
        };
        unread
            .tick(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                &followed,
                &blocked,
            )
            .await
    }

    /// 标记成员主房间已读；返回清零前的旧水位（供渲染层画未读分割线）。
    pub async fn mark_room_read(
        this: Instance<Desktop48Backend>,
        user_id: i64,
        target: Option<String>,
    ) -> Result<UnreadReadMark, String> {
        let (api, account, unread) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.api()?,
                backend.account.clone(),
                backend.unread.clone(),
            ))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.token()?
        };
        let target = target.unwrap_or_else(|| "room".to_string());
        let previous = unread
            .mark_read(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                user_id,
                &target,
            )
            .await?;
        Ok(match previous {
            Some(mark) => UnreadReadMark {
                found: true,
                msg_time: mark.msg_time,
                msg_id_server: mark.msg_id_server,
            },
            None => UnreadReadMark::default(),
        })
    }

    /// 一键清空当前账号全部房间未读并逐频道对齐水位。
    pub async fn mark_all_read(
        this: Instance<Desktop48Backend>,
    ) -> Result<MarkAllReadResult, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let (unread, followed) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((backend.unread.clone(), backend.rooms.clone()))
        })?;
        let _ = followed;
        let result = unread
            .mark_all_read(&api.client, &api.gate, &api.device_id, &token)
            .await;
        Ok(settle_pocket_result(this.clone(), &account, &token, result)?.into())
    }

    /// 查询 / 按需发现某成员的小房间频道（暗号或门禁频道）；未发现返回 `null`。
    /// `force = true` 用于旧频道失效后的立刻重新枚举，否则走 server 级 30 分钟间隔。
    pub async fn refresh_small_channel(
        this: Instance<Desktop48Backend>,
        user_id: i64,
        force: Option<bool>,
    ) -> Result<Option<RoomSmallChannel>, String> {
        let (api, account, unread) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.api()?,
                backend.account.clone(),
                backend.unread.clone(),
            ))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.token()?
        };
        let found = unread
            .refresh_small_channel(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                user_id,
                force.unwrap_or(false),
            )
            .await?;
        Ok(found.map(|(server_id, channel_id)| RoomSmallChannel {
            server_id,
            channel_id,
        }))
    }

    /// 作废成员的小房间缓存归属（频道刚失效时供前端主动清理并重探）。
    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        self.unread.invalidate_small_channel(user_id)
    }

    /// 设置某成员的大房间 / 小房间 / 个人开播提醒偏好（首次开启小房间提醒会强制复核服务端解锁态）。
    pub async fn set_room_alerts(
        this: Instance<Desktop48Backend>,
        account_key: String,
        user_id: i64,
        prefs: RoomAlertPrefs,
    ) -> Result<(), String> {
        let (api, account, unread, cache, room_alerts) =
            this.with(|backend| -> Result<_, String> {
                backend.state.as_ref().map_err(|error| error.clone())?;
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.room_alerts.clone(),
                ))
            })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !account_key.trim().is_empty() {
                check_pocket_owner(&store, Some(account_key.trim()))?;
            }
            store.token()?
        };
        let already_enabled = unread
            .room_alert_preferences(user_id)
            .and_then(|old| old.small)
            .unwrap_or(false);
        if prefs.small == Some(true) && !already_enabled {
            let Some((server_id, channel_id)) = unread.small_alert_channel(user_id) else {
                return Err("请先解锁该成员的小房间".to_string());
            };
            let state = cache
                .inspect_room_channel(
                    &api.client,
                    &api.gate,
                    &api.device_id,
                    &token,
                    &channel_id,
                    true,
                )
                .await?;
            if !pocket_token_unchanged(&account, &token) {
                return Err("登录状态已变更，请重试".to_string());
            }
            sync_inspected_channel_state(&unread, &room_alerts, &channel_id, &state);
            let unlocked = matches!(
                &state,
                room_read::RoomChannelState::Ok {
                    permission,
                    closed: false
                } if (permission.server_id.is_empty() || permission.server_id == server_id)
                    && (permission.owner_id <= 0 || permission.owner_id == user_id)
            );
            if !unlocked {
                return Err("请先解锁该成员的小房间".to_string());
            }
        }
        unread.set_room_alerts(
            user_id,
            PocketRoomAlerts {
                room: prefs.room,
                small: prefs.small,
                live: prefs.live,
            },
        )?;
        room_alerts.refresh_notify_flags(&unread.push_targets());
        Ok(())
    }

    /// 获取当前已开启至少一项通知的成员列表（含成员姓名与小房间解锁态）。
    pub fn room_alert_members(&self) -> Vec<RoomAlertMember> {
        let db = self.state.as_ref().ok().map(|s| s.production.database());
        self.unread
            .room_alert_members()
            .into_iter()
            .map(|entry| {
                let name = if !entry.name.trim().is_empty() {
                    entry.name
                } else {
                    db.and_then(|database| database.member_display_name(entry.user_id))
                        .unwrap_or_else(|| format!("成员 {}", entry.user_id))
                };
                RoomAlertMember {
                    user_id: entry.user_id,
                    name,
                    small_unlocked: entry.small_unlocked,
                }
            })
            .collect()
    }

    /// 标记当前正在浏览并贴底的房间（`user_id = None` 表示离开房间）；返回是否有缓冲落入未读。
    pub fn set_room_viewing(&self, user_id: Option<i64>, kind: Option<String>) -> bool {
        self.unread
            .set_viewing(user_id, kind.as_deref().unwrap_or("room"))
    }

    /// 周期性推进后台 QChat 提醒订阅、消息合并队列与个人开播检测。
    pub async fn tick_room_alerts(
        this: Instance<Desktop48Backend>,
        main_window_focused: bool,
    ) -> Result<RoomAlertTickResult, String> {
        let (api, account, unread, cache, rooms, room_alerts, member_names) =
            this.with(|backend| -> Result<_, String> {
                let state = backend.state.as_ref().map_err(|error| error.clone())?;
                let db = state.production.database();
                let mut names = HashMap::new();
                for target in backend.unread.push_targets() {
                    if let Some(name) = db.member_display_name(target.user_id) {
                        names.insert(target.user_id, name);
                    }
                }
                Ok((
                    backend.api()?,
                    backend.account.clone(),
                    backend.unread.clone(),
                    backend.room_cache.clone(),
                    backend.rooms.clone(),
                    backend.room_alerts.clone(),
                    names,
                ))
            })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.session().map(|s| s.token.clone()).unwrap_or_default()
        };
        if token.trim().is_empty() {
            return Ok(RoomAlertTickResult::default());
        }
        let (notices, unread_changed) = room_alerts
            .tick(
                &api,
                &token,
                &member_names,
                &cache,
                &unread,
                &rooms,
                main_window_focused,
            )
            .await;
        if !pocket_token_unchanged(&account, &token) {
            // 旧 tick 可能刚用旧 token 建回共享会话；只清理仍属于旧 token 的连接，不碰新账号。
            rooms.reset_if_token(&token);
            cache.clear_account_caches();
            return Ok(RoomAlertTickResult::default());
        }
        Ok(RoomAlertTickResult {
            notices: notices.into_iter().map(RoomAlertNotice::from).collect(),
            unread_changed,
        })
    }

    /// 用户点击系统通知后解析跳转目标（小房间通知强制复核门禁与关闭态）。
    pub async fn resolve_room_alert_click(
        this: Instance<Desktop48Backend>,
        notification_id: String,
    ) -> Result<Option<RoomAlertClickRoute>, String> {
        let (api, account, cache, room_alerts) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.api()?,
                backend.account.clone(),
                backend.room_cache.clone(),
                backend.room_alerts.clone(),
            ))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            store.session().map(|s| s.token.clone())
        };
        let resolved = room_alerts
            .resolve_click(&notification_id, Some(&api), token.as_deref(), &cache)
            .await;
        Ok(resolved.map(RoomAlertClickRoute::from))
    }

    /// 生成一条开发验证用测试通知。
    pub fn send_test_room_alert(
        &self,
        user_id: i64,
        kind: Option<String>,
        name: Option<String>,
    ) -> Result<RoomAlertNotice, String> {
        let db = self.state.as_ref().ok().map(|s| s.production.database());
        let notice = self.room_alerts.build_test_notification(
            &self.unread,
            &self.room_cache,
            db,
            user_id,
            kind.as_deref().unwrap_or("room"),
            name.as_deref().unwrap_or(""),
        );
        Ok(notice.into())
    }
    /// 小房间暗号问题；正常回包 / 无暗号返回 `null`。
    pub async fn room_question(
        this: Instance<Desktop48Backend>,
        channel_id: String,
    ) -> Result<Option<RoomQuestion>, String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        Ok(cache
            .inspect_question(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                &channel_id,
                false,
            )
            .await?
            .map(RoomQuestion::from))
    }

    /// 小房间门禁定性；无门禁返回 `null`。
    pub async fn room_gate(
        this: Instance<Desktop48Backend>,
        channel_id: String,
    ) -> Result<Option<RoomGate>, String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        Ok(cache
            .inspect_gate(
                &api.client,
                &api.gate,
                &api.device_id,
                &token,
                &channel_id,
                false,
            )
            .await?
            .map(RoomGate::from))
    }

    /// 提交小房间暗号；服务端校验通过才返回 `ok = true`。
    pub async fn check_room_answer(
        this: Instance<Desktop48Backend>,
        channel_id: String,
        question_id: String,
        answer: String,
    ) -> Result<RoomAnswerResult, String> {
        let (api, token, cache) = Self::room_auth_with_cache(this)?;
        let result = room_read::check_room_answer(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            &question_id,
            &answer,
        )
        .await?;
        if result.ok {
            cache.invalidate_room_info(Some(&channel_id));
        }
        Ok(result.into())
    }

    /// 私信会话第一页 / 下一页；`last_time` 省略 = 第一页。
    pub async fn pocket_get_conversations(
        this: Instance<Desktop48Backend>,
        last_time: Option<i64>,
    ) -> Result<PocketMessagePage, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let result = pocket_message::conversations(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            last_time.unwrap_or(0),
        )
        .await;
        Ok(PocketMessagePage::from(settle_pocket_result(
            this, &account, &token, result,
        )?))
    }

    /// 单会话聊天记录第一页 / 更早一页（倒序下发）；`last_time` 省略 = 最新一页。
    pub async fn pocket_get_conversation_messages(
        this: Instance<Desktop48Backend>,
        target_user_id: String,
        last_time: Option<i64>,
    ) -> Result<PocketMessagePage, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let result = pocket_message::history(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            &target_user_id,
            last_time.unwrap_or(0),
        )
        .await;
        Ok(PocketMessagePage::from(settle_pocket_result(
            this, &account, &token, result,
        )?))
    }

    /// 成员翻牌价格表（只保留文字 / 语音 / 视频）。
    pub async fn pocket_get_fanpai_costs(
        this: Instance<Desktop48Backend>,
        member_id: String,
    ) -> Result<Vec<PocketFanpaiCost>, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let result =
            pocket_fanpai::costs(&api.client, &api.gate, &api.device_id, &token, &member_id).await;
        Ok(settle_pocket_result(this, &account, &token, result)?
            .into_iter()
            .map(PocketFanpaiCost::from)
            .collect())
    }

    /// 提交翻牌提问；校验顺序与文案对齐旧版 / Android。
    pub async fn pocket_submit_fanpai_question(
        this: Instance<Desktop48Backend>,
        input: PocketFanpaiQuestionInput,
    ) -> Result<PocketFanpaiResult, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let core_input: pocket_fanpai::FanpaiQuestionInput = input.into();
        let result =
            pocket_fanpai::submit(&api.client, &api.gate, &api.device_id, &token, &core_input)
                .await;
        Ok(settle_pocket_result(this, &account, &token, result)?.into())
    }

    /// 当前账号能否发言 / 能否翻牌；`fresh = true` 跳过 30s 缓存。
    pub async fn pocket_get_speak_permission(
        this: Instance<Desktop48Backend>,
        fresh: Option<bool>,
        fanpai: Option<bool>,
    ) -> Result<SpeakPermission, String> {
        let (api, account, token) = Self::pocket_auth_with_account(this.clone())?;
        let result = pocket_fanpai::speak_permission_of(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            fresh.unwrap_or(false),
            fanpai.unwrap_or(false),
        )
        .await;
        Ok(settle_pocket_result(this, &account, &token, result)?.into())
    }

    /// 当前口袋账号的关注成员 ID（未登录返回空列表；只读镜像，不合并本地名单）。
    pub async fn pocket_followed_ids(
        this: Instance<Desktop48Backend>,
        owner: Option<String>,
    ) -> Result<PocketFollowedIds, String> {
        let (api, account) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((backend.api()?, backend.account.clone()))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            check_pocket_owner(&store, owner.as_deref())?;
            store.session().map(|session| session.token.clone())
        };
        let Some(token) = token else {
            return Ok(PocketFollowedIds::default());
        };
        let ids = room_read::followed_ids(&api.client, &api.gate, &api.device_id, &token).await?;
        Ok(PocketFollowedIds { ids })
    }

    /// 在口袋账号侧关注 / 取消关注一位成员；只写账号，不改本地关注名单。
    /// 成功后立即作废成员 → server 映射缓存（旧版同语义），下一次解析重拉映射。
    pub async fn set_pocket_followed(
        this: Instance<Desktop48Backend>,
        user_id: i64,
        followed: bool,
        owner: Option<String>,
    ) -> Result<(), String> {
        let (api, token, cache) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            let api = backend.api()?;
            let store = backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            check_pocket_owner(&store, owner.as_deref())?;
            let token = store.token()?;
            Ok((api, token, backend.room_cache.clone()))
        })?;
        let result = if followed {
            room_read::follow_member(&api.client, &api.gate, &api.device_id, &token, user_id).await
        } else {
            room_read::unfollow_member(&api.client, &api.gate, &api.device_id, &token, user_id)
                .await
        };
        result?;
        cache.invalidate_star_map();
        Ok(())
    }

    /// 从口袋账号拉取关注 ID 并合并进本地关注名单（只增不删，整批写盘一次）。
    pub async fn sync_pocket_followed(
        this: Instance<Desktop48Backend>,
        owner: Option<String>,
    ) -> Result<FollowSyncResult, String> {
        let (api, account) = this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((backend.api()?, backend.account.clone()))
        })?;
        let token = {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            check_pocket_owner(&store, owner.as_deref())?;
            store.token()?
        };
        let ids = room_read::followed_ids(&api.client, &api.gate, &api.device_id, &token).await?;
        // 网络请求期间可能换号 / 退出；合并写盘前再校验一次，避免旧账号结果污染新账号。
        {
            let store = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            check_pocket_owner(&store, owner.as_deref())?;
        }
        let merged = this.with(|backend| -> Result<_, String> {
            let state = backend.state.as_ref().map_err(|error| error.clone())?;
            let database = state.production.database();
            let merged = members::merge_pocket_followed(database, &ids)?;
            database.flush()?;
            Ok(merged)
        })?;
        Ok(FollowSyncResult {
            pulled: merged.pulled,
            added: merged.added,
            total: merged.total,
            resolved: merged.resolved,
            ids,
            synced_at_ms: now_ms(),
        })
    }

    /// Fetch real public open-show schedule and replay lists (no account token).
    pub async fn fetch_open_shows(this: Instance<Desktop48Backend>) -> Result<ShowFeed, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(shows::fetch_open_shows(&api).await?.into())
    }

    /// Fetch one page of the real open-show schedule/replay list for one group.
    pub async fn fetch_open_show_page(
        this: Instance<Desktop48Backend>,
        group_id: i64,
        next: String,
        record: bool,
    ) -> Result<ShowPage, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(shows::fetch_open_show_page(&api, group_id, &next, record)
            .await?
            .into())
    }

    /// Resolve an ongoing open-show live source and prepare the local playback URL.
    pub async fn prepare_open_show_playback(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LivePlayback, String> {
        let api = this.with(|backend| backend.api())?;
        let stream = shows::fetch_open_show_live_stream(&api, &live_id).await?;
        if stream.stream_path.is_empty() {
            return Err("该场公演尚未开始直播或未提供直播源".to_string());
        }
        let media = this.with(|backend| backend.media())?;
        media.start()?;
        let session = media.create_session(&stream.live_id, &stream.stream_path)?;
        Ok(LivePlayback {
            live_id: stream.live_id,
            local_url: session.url,
        })
    }

    /// Fetch real public detail and public HTTPS replay streams for one show.
    pub async fn fetch_open_show_detail(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<ShowDetail, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(shows::fetch_open_show_detail(&api, &live_id).await?.into())
    }

    /// Fetch the real public music catalog (albums, songs and HTTPS audio URLs).
    pub async fn fetch_music_albums(
        this: Instance<Desktop48Backend>,
    ) -> Result<AlbumCatalog, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(albums::fetch_music_albums(&api).await?.into())
    }

    /// 读取当前生效的远程紧急开关配置快照（fail-open）。
    pub fn remote_config_snapshot(&self) -> RemoteConfigSnapshotDto {
        self.remote_config.snapshot().into()
    }

    /// 异步拉取最新远程配置并写回本地缓存（临时/测试目录跳过外网请求）。
    pub async fn refresh_remote_config(
        this: Instance<Desktop48Backend>,
    ) -> RemoteConfigSnapshotDto {
        let (store, allow_fetch) = this.with(|backend| {
            (
                backend.remote_config.clone(),
                backend.allow_remote_config_fetch,
            )
        });
        if !allow_fetch {
            return store.snapshot().into();
        }
        let client = match reqwest::Client::builder()
            .timeout(remote_config::REMOTE_CONFIG_TIMEOUT)
            .user_agent(format!("Desktop48/{}", env!("CARGO_PKG_VERSION")))
            .build()
        {
            Ok(client) => client,
            Err(_) => return store.snapshot().into(),
        };
        store.refresh(&client).await.into()
    }

    /// 拉取口袋48 官方视频列表（免登录公开只读）。
    pub async fn fetch_official_videos(
        this: Instance<Desktop48Backend>,
        ctime: i64,
        type_id: i64,
        group_id: i64,
        limit: i64,
    ) -> Result<OfficialVideoPageDto, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(
            videos::fetch_official_videos(&api, ctime, type_id, group_id, limit)
                .await?
                .into(),
        )
    }

    /// 拉取口袋48 官方视频详情（含直连 MP4 地址）。
    pub async fn fetch_official_video_detail(
        this: Instance<Desktop48Backend>,
        res_id: String,
    ) -> Result<OfficialVideoDetailDto, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(videos::fetch_official_video_detail(&api, &res_id)
            .await?
            .into())
    }

    /// 拉取 SNH48 官网精选视频列表（JSONP，外部浏览器播放）。
    pub async fn fetch_official_site_videos(
        this: Instance<Desktop48Backend>,
        gid: i64,
    ) -> Result<OfficialSiteVideoGroupDataDto, String> {
        let api = this.with(|backend| backend.api())?;
        Ok(videos::fetch_official_site_videos(&api, gid).await?.into())
    }

    /// 下载一张房间/相册远程图片到系统下载目录（或设置里的 downloadDirectory）。
    pub async fn download_image(
        this: Instance<Desktop48Backend>,
        url: String,
        stem: String,
    ) -> Result<DownloadedImage, String> {
        let url = url.trim().to_string();
        if url.is_empty() {
            return Err("图片地址为空".to_string());
        }
        if !net::is_allowed_http_url(&url) {
            return Err("不支持的图片地址".to_string());
        }
        let directory = this.with(|backend| -> Result<PathBuf, String> {
            let state = backend.state.as_ref().map_err(|error| error.clone())?;
            let configured = state
                .production
                .database()
                .config("downloadDirectory")
                .ok()
                .and_then(|value| value.as_str().map(|text| text.trim().to_string()))
                .filter(|value| !value.is_empty());
            let directory = match configured {
                Some(value) => download_directory_from_config(&value)?,
                None => default_download_dir()?,
            };
            std::fs::create_dir_all(&directory)
                .map_err(|error| format!("无法创建下载目录：{error}"))?;
            Ok(directory)
        })?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|error| format!("图片下载失败：{error}"))?;
        let response = client
            .get(&url)
            .header("User-Agent", "Desktop48-Native/0.3.0")
            .send()
            .await
            .map_err(|error| format!("图片下载失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("图片下载失败：HTTP {}", response.status().as_u16()));
        }
        if response
            .content_length()
            .map(|length| length > MAX_IMAGE_DOWNLOAD_BYTES)
            .unwrap_or(false)
        {
            return Err("图片过大，已取消下载".to_string());
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("图片下载失败：{error}"))?;
        if bytes.is_empty() {
            return Err("图片内容为空".to_string());
        }
        if bytes.len() as u64 > MAX_IMAGE_DOWNLOAD_BYTES {
            return Err("图片过大，已取消下载".to_string());
        }
        let filename = pick_download_file_name(&url, &content_type, &stem);
        let path = unique_download_path(&directory, &filename);
        std::fs::write(&path, &bytes).map_err(|error| format!("写入下载文件失败：{error}"))?;
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.to_string())
            .unwrap_or(filename);
        Ok(DownloadedImage { file_name })
    }

    /// 批量下载房间相册图片：选择目录后逐张抓取，支持过滤小图并记录进度与跳过/失败统计。
    pub async fn room_album_download(
        this: Instance<Desktop48Backend>,
        sources: Vec<RoomAlbumDownloadSource>,
        filter_small: bool,
    ) -> Result<RoomAlbumDownloadResult, String> {
        let default_dir = this
            .with(|backend| -> Option<PathBuf> {
                let state = backend.state.as_ref().ok()?;
                let configured = state
                    .production
                    .database()
                    .config("downloadDirectory")
                    .ok()
                    .and_then(|value| value.as_str().map(|text| text.trim().to_string()))
                    .filter(|value| !value.is_empty());
                match configured {
                    Some(value) => download_directory_from_config(&value).ok(),
                    None => default_download_dir().ok(),
                }
            })
            .or_else(|| default_download_dir().ok());
        let mut dialog = rfd::AsyncFileDialog::new().set_title("选择相册图片保存目录");
        if let Some(directory) = default_dir.filter(|path| path.is_dir()) {
            dialog = dialog.set_directory(directory);
        }
        let Some(folder) = dialog.pick_folder().await else {
            return Ok(RoomAlbumDownloadResult {
                canceled: true,
                ..RoomAlbumDownloadResult::default()
            });
        };
        let directory = folder.path().to_path_buf();
        std::fs::create_dir_all(&directory)
            .map_err(|error| format!("无法创建相册保存目录：{error}"))?;
        let total = sources.len().min(MAX_ALBUM_IMAGES) as i64;
        let extra_failed = sources.len().saturating_sub(MAX_ALBUM_IMAGES) as i64;
        let mut result = RoomAlbumDownloadResult {
            canceled: false,
            directory: directory.to_string_lossy().to_string(),
            downloaded: 0,
            skipped: 0,
            failed: extra_failed,
        };
        set_album_progress(RoomAlbumDownloadProgress {
            processed: 0,
            total,
            downloaded: 0,
            skipped: 0,
            failed: extra_failed,
        });
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|error| format!("相册下载失败：{error}"))?;
        for (index, source) in sources.iter().take(MAX_ALBUM_IMAGES).enumerate() {
            match download_album_source(&client, &directory, source, index + 1, filter_small).await
            {
                Ok(AlbumSourceOutcome::Downloaded) => result.downloaded += 1,
                Ok(AlbumSourceOutcome::Skipped) => result.skipped += 1,
                Err(_) => result.failed += 1,
            }
            set_album_progress(RoomAlbumDownloadProgress {
                processed: index as i64 + 1,
                total,
                downloaded: result.downloaded,
                skipped: result.skipped,
                failed: result.failed,
            });
        }
        Ok(result)
    }

    /// 最近一次相册批量下载的进度快照。
    pub fn room_album_progress(&self) -> RoomAlbumDownloadProgress {
        album_progress()
    }

    /// 下载回放弹幕原文（LRC 风格文本）；URL 走与通用 HTTP 相同的白名单与限流。
    pub async fn fetch_live_barrage(
        this: Instance<Desktop48Backend>,
        url: String,
    ) -> Result<String, String> {
        let api = this.with(|backend| backend.api())?;
        live::fetch_barrage_text(&api, &url).await
    }

    /// 拉取直播结束复盘（live/result，需登录）；未登录或接口失败返回错误由前端降级简版卡。
    pub async fn fetch_live_result(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<LiveResult, String> {
        let api = this.with(|backend| backend.api())?;
        let token = this.with(|backend| {
            backend
                .account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .token()
        })?;
        Ok(live::fetch_live_result(&api, &token, &live_id)
            .await?
            .into())
    }

    /// 登录态取直播聊天室 ID；没有可用聊天室时返回空串。
    pub async fn fetch_live_chatroom_id(
        this: Instance<Desktop48Backend>,
        live_id: String,
    ) -> Result<String, String> {
        let api = this.with(|backend| backend.api())?;
        let token = this.with(|backend| {
            backend
                .account
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .token()
        })?;
        desktop48_core::live::fetch_live_chatroom_id(&api, &token, &live_id).await
    }

    /// 建立（或替换）一个直播聊天室连接；非阻塞，状态由 poll 返回。
    pub async fn connect_live_chatroom(
        this: Instance<Desktop48Backend>,
        live_id: String,
        chatroom_id: String,
    ) -> Result<LiveChatroomBatch, String> {
        let chatroom_id = chatroom_id.trim().to_string();
        let live_id_trimmed = live_id.trim().to_string();
        if chatroom_id.is_empty()
            || chatroom_id.len() > 32
            || !chatroom_id.chars().all(|ch| ch.is_ascii_digit())
        {
            return Err("直播聊天室 ID 无效".to_string());
        }
        let (api, account) = this.with(|backend| -> Result<_, String> {
            Ok((backend.api()?, backend.account.clone()))
        })?;
        let token = {
            let store = account.lock().unwrap_or_else(|p| p.into_inner());
            store
                .session()
                .map(|session| session.token.clone())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "请先登录 Pocket 账号".to_string())?
        };
        let creds =
            pocket_auth::im_credentials(&api.client, &api.gate, &api.device_id, &token).await?;
        let options = ChatroomOptions {
            app_key: desktop48_core::nim_chatroom::app_key().to_string(),
            account: creds.account,
            token: creds.token,
            room_id: chatroom_id.clone(),
            device_id: api.device_id.clone(),
            sdk_version: 92012,
            package_name: "com.pocket.snh48.activity".to_string(),
        };
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let trace_room = chatroom_id.clone();
        let trace_live = live_id_trimmed.clone();
        let client = Arc::new(
            NimChatroomClient::new(options, tx.clone()).with_message_trace(move |trace| {
                pocket_capture::capture_message_trace(&trace_room, &trace_live, &trace);
            }),
        );
        let task_client = client.clone();
        let task_tx = tx.clone();
        tokio::spawn(async move {
            if let Err(error) = task_client.connect().await {
                let _ = task_tx.send(ChatroomEvent::Disconnected {
                    message: format!("互动消息连接失败：{error}"),
                });
            }
        });
        let rooms = this.with(|backend| backend.live_chats.clone());
        let mut guard = rooms.lock().unwrap_or_else(|p| p.into_inner());
        guard.disconnect(&chatroom_id);
        guard.rooms.insert(
            chatroom_id,
            LiveChatRoom {
                live_id: live_id_trimmed,
                client,
                events: rx,
                injected: Vec::new(),
                status: "connecting".to_string(),
                connected: false,
                notices: Vec::new(),
            },
        );
        Ok(LiveChatroomBatch {
            connected: false,
            status: "connecting".to_string(),
            messages: Vec::new(),
            notices: Vec::new(),
        })
    }

    /// 轮询当前聊天室的连接状态、原始消息与一次性提示。
    pub fn poll_live_chatroom(
        this: Instance<Desktop48Backend>,
        chatroom_id: String,
    ) -> Result<LiveChatroomBatch, String> {
        let rooms = this.with(|backend| backend.live_chats.clone());
        let mut guard = rooms.lock().unwrap_or_else(|p| p.into_inner());
        let Some(room) = guard.rooms.get_mut(chatroom_id.trim()) else {
            return Ok(LiveChatroomBatch {
                connected: false,
                status: "idle".to_string(),
                messages: Vec::new(),
                notices: Vec::new(),
            });
        };
        let mut messages = std::mem::take(&mut room.injected);
        let mut notices = std::mem::take(&mut room.notices);
        while let Ok(event) = room.events.try_recv() {
            match event {
                ChatroomEvent::Connected => {
                    room.connected = true;
                    room.status = "connected".to_string();
                }
                ChatroomEvent::Reconnecting { attempt } => {
                    room.connected = false;
                    room.status = "reconnecting".to_string();
                    notices.push(format!("互动消息重连中（第 {attempt} 次）"));
                }
                ChatroomEvent::Disconnected { message } => {
                    room.connected = false;
                    room.status = "disconnected".to_string();
                    notices.push(message);
                }
                ChatroomEvent::Error { message } => {
                    notices.push(format!("互动消息错误：{message}"));
                }
                ChatroomEvent::Message { message } => {
                    let msg: ChatMessage = message;
                    messages.push(LiveChatMessage::from(msg));
                }
            }
        }
        // 独立判断客户端真实连接态，防止连接已断开但事件还在途。
        if !room.client.is_connected() && room.status == "connected" {
            room.connected = false;
            room.status = "disconnected".to_string();
        }
        Ok(LiveChatroomBatch {
            connected: room.connected && room.client.is_connected(),
            status: room.status.clone(),
            messages,
            notices,
        })
    }

    /// 在已连接的直播聊天室发送一条弹幕（真实发送，仅用户点击时调用）。
    pub async fn send_live_barrage(
        this: Instance<Desktop48Backend>,
        chatroom_id: String,
        live_id: String,
        text: String,
    ) -> Result<LiveChatroomSendResult, String> {
        let content = text.trim().to_string();
        if content.is_empty() {
            return Err("请输入弹幕内容".to_string());
        }
        if content.chars().count() > desktop48_core::nim_chatroom::MAX_DANMAKU_LENGTH {
            return Err(format!(
                "弹幕不能超过 {} 字",
                desktop48_core::nim_chatroom::MAX_DANMAKU_LENGTH
            ));
        }
        let (client, api, account) = this.with(|backend| -> Result<_, String> {
            let rooms = backend.live_chats.lock().unwrap_or_else(|p| p.into_inner());
            let room = rooms
                .rooms
                .get(chatroom_id.trim())
                .ok_or_else(|| "互动消息未连接，请稍后再试".to_string())?;
            if !room.client.is_connected() {
                return Err("互动消息未连接，请稍后再试".to_string());
            }
            Ok((room.client.clone(), backend.api()?, backend.account.clone()))
        })?;
        let (token, mut session) = {
            let store = account.lock().unwrap_or_else(|p| p.into_inner());
            let session = store
                .session()
                .cloned()
                .ok_or_else(|| "请先登录 Pocket 账号".to_string())?;
            (session.token.clone(), session)
        };
        if session.user_id.trim().is_empty() || !session.sender_profile_loaded {
            if let Ok(profile) =
                pocket_auth::reload_profile(&api.client, &api.gate, &api.device_id, &token).await
            {
                let updated = account
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .apply_sender_profile(&token, &profile);
                match updated {
                    Ok(value) => session = value,
                    Err(error) => return Err(error),
                }
            } else if session.user_id.trim().is_empty() {
                return Err("账号资料尚未同步，无法发送弹幕".to_string());
            }
        }
        let sender = ChatroomSender {
            user_id: session.user_id.clone(),
            nickname: if session.nickname.is_empty() {
                "我".to_string()
            } else {
                session.nickname.clone()
            },
            avatar: session.avatar.clone(),
            level: session.level,
            role_id: session.role_id,
            vip: session.vip,
            pf_url: session.pf_url.clone(),
            team_logo: session.team_logo.clone(),
            badge: session.badge.clone(),
            app_name: "pocket48".to_string(),
            app_version: "7.1.44".to_string(),
            device_model: identity::device_model().to_string(),
            os_version: identity::device_os_version().to_string(),
        };
        let im_key = identity::current_im_key();
        client
            .send_message(&content, live_id.trim(), &sender, &im_key)
            .await
            .map(Into::into)
    }

    /// 断开并清理指定聊天室会话。
    pub fn disconnect_live_chatroom(
        this: Instance<Desktop48Backend>,
        chatroom_id: String,
    ) -> Result<(), String> {
        let rooms = this.with(|backend| backend.live_chats.clone());
        rooms
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .disconnect(chatroom_id.trim());
        Ok(())
    }

    /// 下载并解包直播弹幕气泡皮肤（Rust LRU 缓存 + data URL）。
    pub async fn pocket_bubble_skin(
        this: Instance<Desktop48Backend>,
        url: String,
    ) -> Result<Option<PocketBubbleSkinDto>, String> {
        let api = this.with(|backend| backend.api())?;
        let skin = pocket_bubble_skin::get_pocket_bubble_skin(&api.client, &api.gate, &url).await?;
        Ok(skin.map(PocketBubbleSkinDto::from))
    }

    /// 下载并解包房间 QChat 气泡皮肤（同步 DB 表 + LRU 64 缓存 + data URL）。
    pub async fn pocket_room_bubble_skin(
        this: Instance<Desktop48Backend>,
        bubble_id: String,
    ) -> Result<Option<PocketRoomBubbleSkinDto>, String> {
        let (api, token) = Self::room_auth(this)?;
        let skin = pocket_bubble_skin::get_room_bubble_skin(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            &bubble_id,
        )
        .await?;
        Ok(skin.map(PocketRoomBubbleSkinDto::from))
    }

    /// 下载并解包直播进场特效 PAG，注册到本地 MediaServer 并返回 `/pag/<token>.pag` URL。
    pub async fn pocket_entry_effect(
        this: Instance<Desktop48Backend>,
        url: String,
    ) -> Result<Option<String>, String> {
        let (api, media) =
            this.with(|backend| -> Result<_, String> { Ok((backend.api()?, backend.media()?)) })?;
        let Some(pag) =
            pocket_entry_effect::get_pocket_entry_effect(&api.client, &api.gate, &url).await?
        else {
            return Ok(None);
        };
        let pag_url = media.register_pag_asset(url.trim(), pag)?;
        Ok(Some(pag_url))
    }

    /// 下载并校验直播全屏礼物特效 PAG，注册到本地 MediaServer 并返回渲染载荷。
    pub async fn pocket_gift_effect(
        this: Instance<Desktop48Backend>,
        zip_path: String,
        zip_md5: Option<String>,
        play_time: Option<f64>,
        gift_name: Option<String>,
    ) -> Result<Option<PocketGiftEffectAssetDto>, String> {
        let (api, media) =
            this.with(|backend| -> Result<_, String> { Ok((backend.api()?, backend.media()?)) })?;
        let request = pocket_gift_effect::PocketGiftEffectRequest {
            zip_path: zip_path.clone(),
            zip_md5,
            play_time,
            gift_name,
        };
        let Some(asset) =
            pocket_gift_effect::get_pocket_gift_effect(&api.client, &api.gate, &request).await?
        else {
            return Ok(None);
        };
        let pag_url = media.register_pag_asset(zip_path.trim(), asset.pag)?;
        Ok(Some(PocketGiftEffectAssetDto {
            pag_url,
            play_time: asset.play_time,
            gift_name: asset.gift_name,
        }))
    }

    /// 开发调试：将当前口袋账号 Token 直接写入系统剪贴板（绝不在 DTO 中返回 token 原文）。
    pub fn dev_copy_pocket_token(&self) -> DevCopyTokenResult {
        if !cfg!(debug_assertions) {
            return DevCopyTokenResult {
                ok: false,
                reason: "仅调试构建可用".to_string(),
            };
        }
        let token = self
            .account
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .session()
            .map(|s| s.token.trim().to_string())
            .unwrap_or_default();
        if token.is_empty() {
            return DevCopyTokenResult {
                ok: false,
                reason: "当前未登录口袋48账号".to_string(),
            };
        }
        match copy_text_to_system_clipboard(&token) {
            Ok(()) => DevCopyTokenResult {
                ok: true,
                reason: String::new(),
            },
            Err(reason) => DevCopyTokenResult { ok: false, reason },
        }
    }

    /// 开发调试：列出当前活跃的直播聊天室会话。
    pub fn dev_list_pocket_chatrooms(&self) -> Vec<DevChatroomSession> {
        if !cfg!(debug_assertions) {
            return Vec::new();
        }
        let guard = self.live_chats.lock().unwrap_or_else(|p| p.into_inner());
        let mut items: Vec<DevChatroomSession> = guard
            .rooms
            .iter()
            .map(|(chatroom_id, room)| DevChatroomSession {
                chatroom_id: chatroom_id.clone(),
                live_id: room.live_id.clone(),
                status: room.status.clone(),
            })
            .collect();
        items.sort_by(|a, b| a.chatroom_id.cmp(&b.chatroom_id));
        items
    }

    /// 开发调试：向活跃直播聊天室会话注入一条模拟 JSON 报文。
    pub fn dev_inject_pocket_raw(
        &self,
        raw_json: String,
        chatroom_id: Option<String>,
    ) -> DevInjectRawResult {
        if !cfg!(debug_assertions) {
            return DevInjectRawResult {
                ok: false,
                chatroom_id: String::new(),
                message: "仅调试构建可用".to_string(),
            };
        }
        let parsed: serde_json::Value = match serde_json::from_str::<serde_json::Value>(&raw_json) {
            Ok(val) if val.is_object() => val,
            Ok(_) => {
                return DevInjectRawResult {
                    ok: false,
                    chatroom_id: String::new(),
                    message: "报文必须是 JSON 对象".to_string(),
                };
            }
            Err(err) => {
                return DevInjectRawResult {
                    ok: false,
                    chatroom_id: String::new(),
                    message: format!("JSON 解析失败：{err}"),
                };
            }
        };
        let mut guard = self.live_chats.lock().unwrap_or_else(|p| p.into_inner());
        let target_id = if let Some(requested) = chatroom_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            if guard.rooms.contains_key(requested) {
                requested.to_string()
            } else {
                return DevInjectRawResult {
                    ok: false,
                    chatroom_id: String::new(),
                    message: format!("聊天室 {requested} 未连接"),
                };
            }
        } else if guard.rooms.len() == 1 {
            guard.rooms.keys().next().cloned().unwrap_or_default()
        } else if guard.rooms.is_empty() {
            return DevInjectRawResult {
                ok: false,
                chatroom_id: String::new(),
                message: "当前没有已连接的直播聊天室，请先打开一场口袋直播".to_string(),
            };
        } else {
            return DevInjectRawResult {
                ok: false,
                chatroom_id: String::new(),
                message: "存在多个直播聊天室，请先在下拉框选择目标会话".to_string(),
            };
        };
        let msg = build_injected_live_message(&parsed, &raw_json);
        if let Some(room) = guard.rooms.get_mut(&target_id) {
            room.injected.push(msg);
        }
        DevInjectRawResult {
            ok: true,
            chatroom_id: target_id.clone(),
            message: format!("已注入到聊天室 {target_id}"),
        }
    }

    /// 开发调试：查询 13/7 聊天室原始报文抓包开关与落盘路径。
    pub fn dev_get_pocket_danmaku_capture(&self) -> DevDanmakuCaptureState {
        if !cfg!(debug_assertions) {
            return DevDanmakuCaptureState::default();
        }
        pocket_capture::get_state().into()
    }

    /// 开发调试：开启或关闭 13/7 聊天室原始报文抓包。
    pub fn dev_set_pocket_danmaku_capture(&self, enabled: bool) -> DevDanmakuCaptureState {
        if !cfg!(debug_assertions) {
            return DevDanmakuCaptureState::default();
        }
        pocket_capture::set_enabled(enabled).into()
    }
}

impl Default for Desktop48Backend {
    fn default() -> Self {
        Self::new()
    }
}

impl Desktop48Backend {
    fn failed(data_dir: String, error: String) -> Self {
        Self {
            data_dir,
            import_legacy: false,
            state: Err(error),
            recordings: RecordingTasks::load(Path::new("")),
            downloads: DownloadTasks::new(),
            account: Arc::new(Mutex::new(AccountStore::load(Path::new("")))),
            rooms: Arc::new(RoomSession::new()),
            room_cache: Arc::new(RoomCache::new()),
            unread: Arc::new(UnreadStore::load(Path::new(""))),
            room_alerts: Arc::new(RoomAlertRuntime::new()),
            remote_config: Arc::new(RemoteConfigStore::load(Path::new(""))),
            allow_remote_config_fetch: false,
            live_chats: Arc::new(Mutex::new(LiveChatRooms::default())),
            server_icons: Arc::new(ServerIconCache::new()),
            bilibili_http: net::new_bilibili_client().unwrap_or_else(|_| reqwest::Client::new()),
            bilibili_rooms: Arc::new(BilibiliRoomCache::new()),
            bilibili_live: BilibiliLive::from_data_dir(Path::new("")),
            danmaku_sessions: Arc::new(DanmakuSessions::new()),
            danmaku_queues: Arc::new(Mutex::new(HashMap::new())),
            ephemeral_data_dir: None,
        }
    }

    fn from_path(data_dir: PathBuf, import_legacy: bool, ephemeral: bool) -> Self {
        #[cfg(not(test))]
        {
            let log_dir = desktop48_core::app_log::log_dir_from(&data_dir);
            desktop48_core::app_log::install(&log_dir);
            desktop48_core::app_log::log_line(&format!("[boot] 日志: {}", log_dir.display()));
        }
        let loaded_recordings = RecordingTasks::load(&data_dir);
        let loaded_account = AccountStore::load(&data_dir);
        let loaded_unread = UnreadStore::load(&data_dir);
        let live_chats: Arc<Mutex<LiveChatRooms>> = Arc::new(Mutex::new(LiveChatRooms::default()));
        loaded_unread.set_active_account_with_identity(
            account_unread_key(&loaded_account),
            account_user_identity(&loaded_account),
        );
        let loaded_room_cache = RoomCache::load(&data_dir);
        let loaded_server_icons = ServerIconCache::load(&data_dir);
        let loaded_remote_config = Arc::new(RemoteConfigStore::load(&data_dir));
        Self {
            data_dir: data_dir.to_string_lossy().into_owned(),
            import_legacy,
            state: open_state(&data_dir, import_legacy),
            recordings: loaded_recordings,
            downloads: DownloadTasks::new(),
            account: Arc::new(Mutex::new(loaded_account)),
            rooms: Arc::new(RoomSession::new()),
            room_cache: Arc::new(loaded_room_cache),
            unread: Arc::new(loaded_unread),
            room_alerts: Arc::new(RoomAlertRuntime::new()),
            remote_config: loaded_remote_config,
            allow_remote_config_fetch: !ephemeral && !cfg!(test),
            live_chats,
            server_icons: Arc::new(loaded_server_icons),
            bilibili_http: net::new_bilibili_client().unwrap_or_else(|_| reqwest::Client::new()),
            bilibili_rooms: Arc::new(BilibiliRoomCache::new()),
            bilibili_live: BilibiliLive::from_data_dir(&data_dir),
            danmaku_sessions: Arc::new(DanmakuSessions::new()),
            danmaku_queues: Arc::new(Mutex::new(HashMap::new())),
            ephemeral_data_dir: ephemeral.then(|| EphemeralDataDir {
                dir: data_dir.clone(),
            }),
        }
    }

    fn resolve_download_directory(&self) -> Result<PathBuf, String> {
        let state = self.state.as_ref().map_err(|error| error.clone())?;
        let configured = state
            .production
            .database()
            .config("downloadDirectory")
            .ok()
            .and_then(|value| value.as_str().map(|text| text.trim().to_string()))
            .filter(|value| !value.is_empty());
        match configured {
            Some(value) => download_directory_from_config(&value),
            None => default_download_dir(),
        }
    }

    fn reopen(&mut self) {
        let data_dir = PathBuf::from(&self.data_dir);
        // 先释放旧状态持有的目录锁，再重新打开；否则同一进程会锁住自己。
        self.state = Err("正在重新读取数据目录".to_string());
        self.state = open_state(&data_dir, self.import_legacy);
    }

    fn error_snapshot(&self, error: String) -> Snapshot {
        Snapshot {
            ok: false,
            error: Some(error),
            data_dir: self.data_dir.clone(),
            ..Snapshot::default()
        }
    }

    fn api(&self) -> Result<Arc<PocketApi>, String> {
        Ok(self
            .state
            .as_ref()
            .map_err(|error| error.clone())?
            .api
            .clone())
    }

    fn media(&self) -> Result<Arc<MediaServer>, String> {
        Ok(self
            .state
            .as_ref()
            .map_err(|error| error.clone())?
            .media
            .clone())
    }
}

fn open_state(data_dir: &Path, import_legacy: bool) -> Result<BackendState, String> {
    let production = if import_legacy {
        production::open(data_dir)?
    } else {
        production::open_with_legacy_source(data_dir, None)?
    };
    let device_id = production.device_id().to_string();
    let api = PocketApi::new(net::new_client()?, device_id);
    Ok(BackendState {
        production,
        api: Arc::new(api),
        media: Arc::new(MediaServer::new()),
    })
}

fn build_snapshot(state: &BackendState) -> Snapshot {
    let database = state.production.database();
    let core = members::build_member_snapshot(database);
    let member_count = core.members.len() as u32;
    let ((health, health_message), (takeover_state, backup_dir)) = describe_production(state);
    Snapshot {
        ok: true,
        error: None,
        data_dir: state.production.dir().to_string_lossy().into_owned(),
        takeover_state,
        backup_dir,
        legacy_migrated: state.production.legacy_report().migrated,
        health,
        health_message,
        backups: state
            .production
            .backups()
            .into_iter()
            .map(|entry| Backup {
                name: entry.name,
                path: entry.path.to_string_lossy().into_owned(),
            })
            .collect(),
        members: core.members.into_iter().map(MemberRecord::from).collect(),
        officials: core
            .officials
            .into_iter()
            .map(OfficialAccount::from)
            .collect(),
        member_count,
        followed_count: core.followed_count,
        followed_resolved: core.followed_resolved,
        followed_ids: core.followed_ids,
        blocked_count: core.blocked_count,
        extra_all_members_count: core.extra_all_members_count,
        settings: core.settings.into_iter().map(Setting::from).collect(),
    }
}

fn describe_production(state: &BackendState) -> ((String, String), (String, String)) {
    let health = match state.production.health() {
        DatabaseHealth::Fresh => ("fresh".to_string(), String::new()),
        DatabaseHealth::Healthy => ("healthy".to_string(), String::new()),
        DatabaseHealth::RecoveredFromBackup { preserved_corrupt } => (
            "recovered".to_string(),
            match preserved_corrupt {
                Some(path) => format!("主库已从备份恢复，损坏文件另存为 {}", path.display()),
                None => "主库缺失，已从备份恢复".to_string(),
            },
        ),
        DatabaseHealth::ReadOnly { reason } => ("readonly".to_string(), reason),
    };
    let takeover = match state.production.takeover() {
        Takeover::FreshInstall => ("fresh".to_string(), String::new()),
        Takeover::AlreadyTakenOver => ("already".to_string(), String::new()),
        Takeover::BackedUp { backup_dir } => (
            "backed_up".to_string(),
            backup_dir.to_string_lossy().into_owned(),
        ),
    };
    (health, takeover)
}

/// 与前端 `store.ts` 的 `accountKey()` 完全一致的账号身份键；owner 校验用。
/// 未读文件按账号隔离：优先 user_id，资料未补全时退回区号 + 手机号。
fn pocket_account_owner_key(store: &AccountStore) -> String {
    match store.session() {
        Some(session) => format!("1|{}|{}", session.user_id, session.saved_at_ms),
        None => "0||0".to_string(),
    }
}

/// 写请求 / 同步请求发出前后校验调用方带来的账号身份，防止换号后旧回包写进新账号。
fn pocket_token_unchanged(account: &Arc<Mutex<AccountStore>>, token: &str) -> bool {
    account
        .lock()
        .map(|store| {
            store
                .session()
                .is_some_and(|session| session.token == token)
        })
        .unwrap_or(false)
}

fn expire_pocket_session(this: Instance<Desktop48Backend>) {
    let Ok((store, rooms, unread, room_cache, room_alerts, live_chats)) =
        this.with(|backend| -> Result<_, String> {
            backend.state.as_ref().map_err(|error| error.clone())?;
            Ok((
                backend.account.clone(),
                backend.rooms.clone(),
                backend.unread.clone(),
                backend.room_cache.clone(),
                backend.room_alerts.clone(),
                backend.live_chats.clone(),
            ))
        })
    else {
        return;
    };
    let expired = store
        .lock()
        .map(|mut state| state.expire_active().is_ok())
        .unwrap_or(false);
    if !expired {
        return;
    }
    identity::clear_post_key();
    identity::clear_im_key();
    rooms.reset();
    room_alerts.reset();
    live_chats
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .disconnect_all();
    room_cache.clear_account_caches();
    unread.set_active_account_with_identity(None, None);
}

/// 网络请求结束后统一校验：换号 / 退出期间丢弃旧账号回包；失效登录标记过期。
fn settle_pocket_result<T>(
    this: Instance<Desktop48Backend>,
    account: &Arc<Mutex<AccountStore>>,
    token: &str,
    result: Result<T, String>,
) -> Result<T, String> {
    if !pocket_token_unchanged(account, token) {
        return Err("登录状态已变更，请重试".to_string());
    }
    match result {
        Err(error) if error.contains("登录已过期") => {
            expire_pocket_session(this);
            Err(error)
        }
        other => other,
    }
}

fn check_pocket_owner(store: &AccountStore, owner: Option<&str>) -> Result<(), String> {
    if let Some(owner) = owner
        && pocket_account_owner_key(store) != owner
    {
        return Err("口袋账号已切换，请重试".to_string());
    }
    Ok(())
}

fn account_unread_key(store: &AccountStore) -> Option<String> {
    let session = store.session()?;
    let user_id = session.user_id.trim();
    if !user_id.is_empty() {
        return Some(user_id.to_string());
    }
    let mobile = session.mobile.trim();
    if !mobile.is_empty() {
        return Some(format!("{}_{}", session.area.trim(), mobile));
    }
    None
}

fn account_user_identity(store: &AccountStore) -> Option<String> {
    let session = store.session()?;
    let user_id = session.user_id.trim();
    if !user_id.is_empty() {
        Some(user_id.to_string())
    } else {
        account_unread_key(store)
    }
}

fn sync_inspected_channel_state(
    unread: &UnreadStore,
    room_alerts: &RoomAlertRuntime,
    channel_id: &str,
    state: &room_read::RoomChannelState,
) {
    let mut touched_name = false;
    match state {
        room_read::RoomChannelState::Ok { permission, closed } => {
            if !permission.channel_name.trim().is_empty()
                && unread.remember_channel_name(channel_id, &permission.channel_name)
            {
                touched_name = true;
            }
            unread.sync_small_channel_state(
                (permission.owner_id > 0).then_some(permission.owner_id),
                &permission.server_id,
                channel_id,
                &permission.channel_name,
                None,
                Some(*closed),
            );
        }
        room_read::RoomChannelState::Gated { gate, .. } => {
            unread.sync_small_channel_state(
                None,
                "",
                channel_id,
                "",
                Some(gate.kind.as_str()),
                Some(false),
            );
        }
        room_read::RoomChannelState::Missing { .. } => {
            unread.sync_small_channel_state(None, "", channel_id, "", None, Some(true));
        }
    }
    if touched_name {
        room_alerts.refresh_notify_flags(&unread.push_targets());
    }
}

fn build_injected_live_message(parsed: &serde_json::Value, raw_json: &str) -> LiveChatMessage {
    let str_field = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(val) = parsed.get(*key) {
                if let Some(s) = val.as_str() {
                    return s.to_string();
                }
                if val.is_object() || val.is_array() {
                    return val.to_string();
                }
                if let Some(n) = val.as_i64() {
                    return n.to_string();
                }
            }
        }
        String::new()
    };
    let kind = {
        let k = str_field(&["kind", "type"]);
        if k.is_empty() {
            "custom".to_string()
        } else {
            k
        }
    };
    let msg_type = parsed
        .get("msgType")
        .and_then(|v| v.as_i64())
        .unwrap_or(match kind.as_str() {
            "text" => 0,
            "tip" => 10,
            "notification" => 5,
            _ => 100,
        });
    let uuid = {
        let id = str_field(&["uuid", "idClient", "msgId"]);
        if id.is_empty() {
            format!("dev-{}", now_ms())
        } else {
            id
        }
    };
    let time = parsed
        .get("time")
        .and_then(|v| v.as_i64())
        .filter(|t| *t > 0)
        .unwrap_or_else(now_ms);
    let text = parsed
        .get("text")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    LiveChatMessage {
        kind,
        uuid,
        msg_type,
        attach: str_field(&["attach", "attachment"]),
        custom: str_field(&["custom", "ext"]),
        text,
        from_nick: str_field(&["fromNick", "nick"]),
        from_avatar: str_field(&["fromAvatar", "avatar"]),
        from: str_field(&["from", "fromAccount"]),
        time,
        raw_json: Some(raw_json.to_string()),
    }
}

fn copy_text_to_system_clipboard(text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let candidates: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else if cfg!(target_os = "windows") {
        &[
            (
                "powershell",
                &[
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())",
                ],
            ),
            ("clip", &[]),
        ]
    } else {
        &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ]
    };

    let mut last_err = "未找到系统剪贴板工具".to_string();
    for (program, args) in candidates {
        let spawned = Command::new(program)
            .args(*args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match spawned {
            Ok(mut child) => {
                if let Some(mut stdin) = child.stdin.take()
                    && let Err(err) = stdin.write_all(text.as_bytes())
                {
                    last_err = err.to_string();
                    let _ = child.wait();
                    continue;
                }
                match child.wait() {
                    Ok(status) if status.success() => return Ok(()),
                    Ok(status) => last_err = format!("{program} 退出码 {status}"),
                    Err(err) => last_err = err.to_string(),
                }
            }
            Err(err) => last_err = format!("{program}: {err}"),
        }
    }
    Err(last_err)
}

fn account_from_store(store: &AccountStore, message: String) -> Account {
    match store.session() {
        Some(session) => Account {
            logged_in: true,
            verified: store.verified(),
            nickname: session.nickname.clone(),
            avatar: session.avatar.clone(),
            user_id: session.user_id.clone(),
            mobile_masked: pocket_auth::mask_mobile(&session.mobile, &session.area),
            saved_at_ms: session.saved_at_ms,
            message: if message.is_empty() && !store.verified() {
                "已恢复本地会话，尚未向服务器确认".to_string()
            } else {
                message
            },
            account_id: store.active_id().unwrap_or_default(),
            plain_fallback: store.plain_fallback(),
        },
        None => Account {
            message,
            plain_fallback: store.plain_fallback(),
            ..Account::default()
        },
    }
}

fn send_result(sent: SentRoomMessage) -> RoomSendResult {
    RoomSendResult {
        msg_id_client: sent.msg_id_client,
        msg_id_server: sent.msg_id_server,
        time: sent.time,
        message: RoomMessage::from(sent.message),
    }
}

fn gift_send_result(value: serde_json::Value) -> GiftSendResult {
    let status = value
        .get("status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("uncertain")
        .to_string();
    let balance = value.get("balance").and_then(serde_json::Value::as_f64);
    let pending_review = value
        .get("pendingReview")
        .and_then(serde_json::Value::as_object)
        .map(|pending| {
            let text = |key: &str| {
                pending
                    .get(key)
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            };
            GiftPendingReview {
                id: text("id"),
                created_at: pending
                    .get("createdAt")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or(0.0) as i64,
                kind: {
                    let kind = text("kind");
                    if kind.is_empty() {
                        "live".to_string()
                    } else {
                        kind
                    }
                },
                live_id: text("liveId"),
                room_id: text("roomId"),
                member_name: text("memberName"),
                gift_name: text("giftName"),
                quantity: pending
                    .get("quantity")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or(0.0) as i64,
                pocket: pending
                    .get("pocket")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false),
            }
        });
    GiftSendResult {
        status,
        balance,
        pending_review,
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

const MAX_IMAGE_DOWNLOAD_BYTES: u64 = 32 * 1024 * 1024;

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn media_task_from_download(task: desktop48_core::download_tasks::DownloadTask) -> MediaTask {
    MediaTask {
        live_id: task.live_id,
        kind: "download".to_string(),
        file_name: task.file_name,
        file_path: task.file_path,
        save_directory: task.save_directory,
        state: task.state,
        elapsed: task.elapsed,
        bytes: task.bytes,
        started_at_ms: task.started_at_ms,
        error: task.error,
    }
}

fn default_download_dir() -> Result<PathBuf, String> {
    let home = home_dir().ok_or_else(|| "无法确定系统下载目录".to_string())?;
    Ok(home.join("Downloads"))
}

fn download_directory_from_config(value: &str) -> Result<PathBuf, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return default_download_dir();
    }
    let expanded = if trimmed == "~" {
        home_dir().ok_or_else(|| "无法展开下载目录".to_string())?
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        home_dir()
            .ok_or_else(|| "无法展开下载目录".to_string())?
            .join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if !expanded.is_absolute() {
        return Err("下载目录必须是绝对路径".to_string());
    }
    Ok(expanded)
}

fn sanitize_download_part(input: &str) -> String {
    input
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn image_url_base_name(url: &str) -> String {
    let without_fragment = url.split('#').next().unwrap_or(url);
    let path = without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment);
    let last = path.rsplit('/').next().unwrap_or("");
    let sanitized = sanitize_download_part(last);
    if sanitized == "." || sanitized == ".." {
        return String::new();
    }
    sanitized
}

fn url_extension(url: &str) -> String {
    let base = image_url_base_name(url);
    let Some(index) = base.rfind('.') else {
        return String::new();
    };
    let extension = &base[index + 1..];
    if (2..=5).contains(&extension.len()) && extension.chars().all(|ch| ch.is_ascii_alphanumeric())
    {
        extension.to_ascii_lowercase()
    } else {
        String::new()
    }
}

fn mime_extension(content_type: &str) -> String {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/avif" => "avif",
        "image/svg+xml" => "svg",
        _ => "",
    }
    .to_string()
}

fn pick_image_extension(url: &str, content_type: &str) -> String {
    let from_url = url_extension(url);
    if !from_url.is_empty() {
        from_url
    } else {
        mime_extension(content_type)
    }
}

fn name_has_extension(name: &str) -> bool {
    match name.rfind('.') {
        Some(index) => {
            let extension = &name[index + 1..];
            (2..=5).contains(&extension.len())
                && extension.chars().all(|ch| ch.is_ascii_alphanumeric())
        }
        None => false,
    }
}

/// 与 v0.2.7 `pickDownloadFileName` 一致：有可读 stem 用 `昵称_时间_尺寸.ext`，否则保留 URL 原名/按 MIME 补全。
fn pick_download_file_name(url: &str, content_type: &str, stem: &str) -> String {
    let extension = pick_image_extension(url, content_type);
    let safe_stem = sanitize_download_part(stem)
        .chars()
        .take(80)
        .collect::<String>()
        .trim_end_matches(['.', ' '])
        .to_string();
    if !safe_stem.is_empty() && safe_stem != "." && safe_stem != ".." {
        return if extension.is_empty() {
            safe_stem
        } else {
            format!("{safe_stem}.{extension}")
        };
    }
    let base = image_url_base_name(url);
    if base.is_empty() {
        let suffix = if extension.is_empty() {
            String::new()
        } else {
            format!(".{extension}")
        };
        return format!("image-{}{suffix}", now_ms());
    }
    let truncated = if base.chars().count() > 120 {
        base.chars().take(120).collect::<String>()
    } else {
        base
    };
    if !extension.is_empty() && !name_has_extension(&truncated) {
        format!("{truncated}.{extension}")
    } else {
        truncated
    }
}

static ROOM_ALBUM_PROGRESS: LazyLock<Mutex<RoomAlbumDownloadProgress>> =
    LazyLock::new(|| Mutex::new(RoomAlbumDownloadProgress::default()));
const MAX_ALBUM_IMAGES: usize = 1000;
const MAX_ALBUM_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
const ALBUM_SMALL_IMAGE_MIN_SIDE: i64 = 240;

fn album_progress() -> RoomAlbumDownloadProgress {
    ROOM_ALBUM_PROGRESS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn set_album_progress(progress: RoomAlbumDownloadProgress) {
    *ROOM_ALBUM_PROGRESS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = progress;
}

enum AlbumSourceOutcome {
    Downloaded,
    Skipped,
}

fn album_source_is_small(width: i64, height: i64) -> bool {
    width > 0 && height > 0 && width.min(height) < ALBUM_SMALL_IMAGE_MIN_SIDE
}

async fn download_album_source(
    client: &reqwest::Client,
    directory: &Path,
    source: &RoomAlbumDownloadSource,
    sequence: usize,
    filter_small: bool,
) -> Result<AlbumSourceOutcome, String> {
    let url = source.url.trim();
    if url.is_empty() || !net::is_allowed_http_url(url) {
        return Err("不支持的相册图片地址".to_string());
    }
    if filter_small && album_source_is_small(source.width, source.height) {
        return Ok(AlbumSourceOutcome::Skipped);
    }
    let response = client
        .get(url)
        .header("User-Agent", "Desktop48-Native/0.3.0")
        .send()
        .await
        .map_err(|error| format!("相册图片下载失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "相册图片下载失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .map(|length| length > MAX_ALBUM_IMAGE_BYTES)
        .unwrap_or(false)
    {
        return Err("相册图片过大".to_string());
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let lower_type = content_type.to_ascii_lowercase();
    if lower_type.starts_with("text/")
        || lower_type.contains("json")
        || lower_type.contains("html")
        || lower_type.contains("xml")
    {
        return Err("相册地址返回的不是图片".to_string());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("相册图片下载失败：{error}"))?;
    if bytes.is_empty() {
        return Err("相册图片内容为空".to_string());
    }
    if bytes.len() as u64 > MAX_ALBUM_IMAGE_BYTES {
        return Err("相册图片过大".to_string());
    }
    let (width, height) = if source.width > 0 && source.height > 0 {
        (source.width, source.height)
    } else {
        image_dimensions(&bytes).unwrap_or((0, 0))
    };
    if filter_small && album_source_is_small(width, height) {
        return Ok(AlbumSourceOutcome::Skipped);
    }
    let base_stem = sanitize_download_part(&source.stem);
    let stem = if base_stem.is_empty() {
        format!("image-{}_{sequence:02}", now_ms())
    } else {
        format!("{base_stem}_{sequence:02}")
    };
    let filename = pick_download_file_name(url, &content_type, &stem);
    let path = unique_download_path(directory, &filename);
    std::fs::write(&path, &bytes).map_err(|error| format!("写入相册文件失败：{error}"))?;
    Ok(AlbumSourceOutcome::Downloaded)
}

/// 仅解析常见图片容器的宽高；未知格式返回 None（未知尺寸不按小图过滤）。
fn image_dimensions(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.len() >= 24 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        let width = i32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let height = i32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return (width > 0 && height > 0).then_some((width as i64, height as i64));
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let width = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as i64;
        let height = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as i64;
        return (width > 0 && height > 0).then_some((width, height));
    }
    if bytes.len() >= 26 && bytes.starts_with(b"BM") {
        let width = i32::from_le_bytes(bytes[18..22].try_into().ok()?);
        let height = i32::from_le_bytes(bytes[22..26].try_into().ok()?) as i64;
        return (width > 0 && height != 0).then_some((width as i64, height.abs()));
    }
    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" => {
                let width = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]) as i64;
                let height = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]) as i64;
                return Some((width, height));
            }
            b"VP8 " if bytes.len() >= 30 => {
                let width = (u16::from_le_bytes(bytes[26..28].try_into().ok()?) & 0x3fff) as i64;
                let height = (u16::from_le_bytes(bytes[28..30].try_into().ok()?) & 0x3fff) as i64;
                return (width > 0 && height > 0).then_some((width, height));
            }
            b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2f => {
                let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
                let width = (bits & 0x3fff) as i64 + 1;
                let height = ((bits >> 14) & 0x3fff) as i64 + 1;
                return Some((width, height));
            }
            _ => {}
        }
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut index = 2usize;
        while index + 9 <= bytes.len() {
            if bytes[index] != 0xFF {
                index += 1;
                continue;
            }
            let marker = bytes[index + 1];
            if (0xC0..=0xC3).contains(&marker)
                || (0xC5..=0xC7).contains(&marker)
                || (0xC9..=0xCB).contains(&marker)
                || (0xCD..=0xCF).contains(&marker)
            {
                let height =
                    u16::from_be_bytes(bytes[index + 5..index + 7].try_into().ok()?) as i64;
                let width = u16::from_be_bytes(bytes[index + 7..index + 9].try_into().ok()?) as i64;
                return (width > 0 && height > 0).then_some((width, height));
            }
            if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                index += 2;
                continue;
            }
            let length = u16::from_be_bytes(bytes[index + 2..index + 4].try_into().ok()?) as usize;
            if length < 2 {
                break;
            }
            index = index.saturating_add(2 + length);
        }
    }
    None
}

fn unique_download_path(directory: &Path, file_name: &str) -> PathBuf {
    let direct = directory.join(file_name);
    if !direct.exists() {
        return direct;
    }
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    for counter in 1..10_000 {
        let candidate = directory.join(format!("{stem}-{counter}{extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    directory.join(format!("{stem}-{}{extension}", now_ms()))
}

#[cfg(test)]
mod backend_tests {
    use super::*;
    use std::fs;

    const FIXTURE_DB: &str = r#"{"config":{"messageFontSize":"normal","danmakuPlacement":"video","floatTopmost":"playing","downloadDirectory":""},"starInfo":[{"userId":1,"realName":"甲成员","nickname":"甲甲","pinyin":"jia","groupName":"SNH48","teamName":"Team SII","groupId":10,"teamId":1001,"status":1,"birthday":"05-11","height":"170","bloodType":"A","constellation":"金牛座","joinTime":"2012-10-14","hobbies":"看书、听歌","periodName":"SNH48 一期生","fullPhoto1":"/photo/a.jpg"},{"userId":2,"realName":"乙成员","nickname":"乙乙","pinyin":"yi","groupName":"GNZ48","teamName":"Team NIII","groupId":12,"teamId":1201,"status":2,"birthday":"12-01"}],"teamInfo":[{"teamId":1001,"groupName":"SNH48","teamColor":"90CCEA","seineTeamBadge":"/badge/s2.png"}],"allmembers":[{"sid":"1"}]}"#;

    struct TempDir {
        root: PathBuf,
    }

    impl TempDir {
        fn new(name: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "desktop48-nsh-data-{name}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn data_dir(&self) -> PathBuf {
            self.root.join("data")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn seed_data(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("database.json"), FIXTURE_DB).unwrap();
        fs::write(
            dir.join("user-flags.json"),
            r#"{"followedMemberIds":[1],"blockedMemberIds":[]}"#,
        )
        .unwrap();
        // Tauri 凭证与运行态：保留原样，不进入备份。
        fs::write(
            dir.join("pocket48-accounts.json"),
            r#"{"token":"DO-NOT-COPY"}"#,
        )
        .unwrap();
        fs::write(dir.join("browser-cookies.json"), "secret").unwrap();
    }

    fn backend_at(dir: &Path) -> Desktop48Backend {
        Desktop48Backend::open_at(dir.to_string_lossy().into_owned())
    }

    #[test]
    fn takeover_reads_existing_data_and_backs_up_approved_files_only() {
        let temp = TempDir::new("takeover");
        let dir = temp.data_dir();
        seed_data(&dir);
        let before_db = fs::read(dir.join("database.json")).unwrap();
        let before_flags = fs::read(dir.join("user-flags.json")).unwrap();
        let before_accounts = fs::read(dir.join("pocket48-accounts.json")).unwrap();

        let snapshot = backend_at(&dir).snapshot();
        assert!(snapshot.ok, "{:?}", snapshot.error);
        assert_eq!(snapshot.data_dir, dir.to_string_lossy());
        assert_eq!(snapshot.health, "healthy");
        assert_eq!(snapshot.takeover_state, "backed_up");
        assert!(!snapshot.legacy_migrated);
        assert_eq!(snapshot.member_count, 2);
        assert_eq!(snapshot.followed_resolved, 1);
        assert_eq!(snapshot.settings.len(), 13);

        let first = snapshot
            .members
            .iter()
            .find(|member| member.user_id == 1)
            .unwrap();
        assert_eq!(first.hobbies, "看书、听歌");
        assert_eq!(first.period_name, "SNH48 一期生");
        assert_eq!(first.photos, vec!["https://source.48.cn/photo/a.jpg"]);
        assert_eq!(first.group_id, 10);
        assert_eq!(first.team_id, 1001);
        assert_eq!(first.status, 1);
        assert_eq!(first.team_color, "90CCEA");
        assert_eq!(first.team_badge, "https://source.48.cn/badge/s2.png");
        let second = snapshot
            .members
            .iter()
            .find(|member| member.user_id == 2)
            .unwrap();
        assert_eq!(second.group_id, 12);
        assert_eq!(second.status, 2);

        // 首次接管备份只包含约定的数据文件，不含 Tauri 凭证与运行态。
        let backup_dir = PathBuf::from(&snapshot.backup_dir);
        assert!(backup_dir.starts_with(dir.join("backups")));
        let mut backed: Vec<String> = fs::read_dir(&backup_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        backed.sort();
        assert_eq!(backed, vec!["database.json", "user-flags.json"]);
        assert_eq!(
            fs::read(backup_dir.join("database.json")).unwrap(),
            before_db
        );
        assert_eq!(
            fs::read(backup_dir.join("user-flags.json")).unwrap(),
            before_flags
        );
        assert!(dir.join(".nsh-takeover.json").exists());
        assert_eq!(
            fs::read(dir.join("pocket48-accounts.json")).unwrap(),
            before_accounts
        );
        assert_eq!(fs::read(dir.join("database.json")).unwrap(), before_db);
        assert_eq!(fs::read(dir.join("user-flags.json")).unwrap(), before_flags);

        let backups = snapshot.backups;
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].path, snapshot.backup_dir);

        // 第二次打开沿用已接管状态，不重复备份。
        let again = backend_at(&dir).snapshot();
        assert!(again.ok, "{:?}", again.error);
        assert_eq!(again.takeover_state, "already");
        assert_eq!(again.backups.len(), 1);
    }

    #[test]
    fn writes_persist_and_keep_previous_copy_in_bak() {
        let temp = TempDir::new("write");
        let dir = temp.data_dir();
        seed_data(&dir);
        {
            let mut backend = backend_at(&dir);
            backend.set_followed(2, true).unwrap();
            backend.set_followed(1, false).unwrap();
            backend.set_blocked(2, true).unwrap();
            backend
                .set_config("messageFontSize".into(), "large".into())
                .unwrap();
            backend
                .set_config("downloadDirectory".into(), "/tmp/nsh-downloads".into())
                .unwrap();
            let snapshot = backend.snapshot();
            assert_eq!(snapshot.followed_resolved, 1);
            assert_eq!(snapshot.member_count, 2);
            assert_eq!(snapshot.settings[0].key, "downloadDirectory");
            assert_eq!(snapshot.settings[0].value, "/tmp/nsh-downloads");
            let member_one = snapshot
                .members
                .iter()
                .find(|member| member.user_id == 1)
                .unwrap();
            let member_two = snapshot
                .members
                .iter()
                .find(|member| member.user_id == 2)
                .unwrap();
            assert!(!member_one.followed);
            assert!(member_two.followed);
            assert!(member_two.blocked);
        }

        // 每次写主库前保留上一版为 .bak。
        assert!(dir.join("database.json.bak").exists());
        let bak: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("database.json.bak")).unwrap())
                .unwrap();
        assert!(bak["starInfo"].as_array().unwrap().len() == 2);
        assert!(dir.join("user-flags.json.bak").exists());

        // 重启：写入已落盘。
        let reopened = backend_at(&dir).snapshot();
        assert!(reopened.ok, "{:?}", reopened.error);
        assert_eq!(reopened.takeover_state, "already");
        assert_eq!(reopened.followed_resolved, 1);
        assert!(
            reopened
                .members
                .iter()
                .find(|member| member.user_id == 2)
                .unwrap()
                .followed
        );
        assert!(
            !reopened
                .members
                .iter()
                .find(|member| member.user_id == 1)
                .unwrap()
                .followed
        );
        assert!(
            reopened
                .members
                .iter()
                .find(|member| member.user_id == 2)
                .unwrap()
                .blocked
        );
        assert!(
            reopened
                .settings
                .iter()
                .any(|entry| entry.key == "messageFontSize" && entry.value == "large")
        );

        let mut unblocked = backend_at(&dir);
        unblocked.set_blocked(2, false).unwrap();
        assert!(
            !unblocked
                .snapshot()
                .members
                .iter()
                .find(|member| member.user_id == 2)
                .unwrap()
                .blocked
        );
    }

    #[test]
    fn readonly_corruption_can_be_recovered_from_backup() {
        let temp = TempDir::new("readonly");
        let dir = temp.data_dir();
        seed_data(&dir);
        let backup_name = {
            let snapshot = backend_at(&dir).snapshot();
            assert!(snapshot.ok, "{:?}", snapshot.error);
            snapshot.backups[0].name.clone()
        };

        // 主库与 .bak 都损坏；已接管的目录重启不会覆盖现场。
        fs::write(dir.join("database.json"), "{ broken").unwrap();
        fs::write(dir.join("database.json.bak"), "also broken").unwrap();
        let mut backend = backend_at(&dir);
        let snapshot = backend.snapshot();
        assert!(snapshot.ok, "{:?}", snapshot.error);
        assert_eq!(snapshot.health, "readonly");
        assert!(
            snapshot.health_message.contains("只读保护"),
            "{}",
            snapshot.health_message
        );
        assert!(
            backend
                .set_config("danmakuPlacement".into(), "left".into())
                .is_err()
        );
        assert_eq!(snapshot.backups.len(), 1);

        let restored = backend.restore_backup(backup_name.clone()).unwrap();
        assert_eq!(restored.health, "healthy");
        assert_eq!(restored.member_count, 2);
        assert_eq!(
            restored
                .settings
                .iter()
                .find(|entry| entry.key == "danmakuPlacement")
                .map(|entry| entry.value.as_str()),
            Some("video")
        );
        // 恢复前把损坏态另存为 pre-restore 备份，还原点列表现在有两项。
        assert_eq!(restored.backups.len(), 2);
        assert!(
            restored
                .backups
                .iter()
                .any(|entry| entry.name.starts_with("pre-restore-"))
        );
        backend
            .set_config("floatTopmost".into(), "never".into())
            .unwrap();
        drop(backend);

        let reopened = backend_at(&dir).snapshot();
        assert!(reopened.ok, "{:?}", reopened.error);
        assert_eq!(reopened.health, "healthy");
        assert!(
            reopened
                .settings
                .iter()
                .any(|entry| entry.key == "floatTopmost" && entry.value == "never")
        );
    }

    #[test]
    fn rejects_invalid_writes_and_second_instance_locks_out() {
        let temp = TempDir::new("guard");
        let dir = temp.data_dir();
        seed_data(&dir);
        let first = backend_at(&dir);
        assert!(first.snapshot().ok);
        let blocked = backend_at(&dir).snapshot();
        assert!(!blocked.ok);
        assert!(blocked.error.unwrap().contains("正在使用数据目录"));
        drop(first);

        let mut backend = backend_at(&dir);
        assert!(backend.set_followed(999_999, true).is_err());
        assert!(backend.set_blocked(999_999, true).is_err());
        assert!(
            backend
                .set_config("messageFontSize".into(), "gigantic".into())
                .is_err()
        );
        assert!(backend.set_config("unknownKey".into(), "x".into()).is_err());
        assert!(
            backend
                .set_config("messageFontSize".into(), "normal".into())
                .is_ok()
        );
    }

    #[test]
    fn unread_snapshot_reads_active_account_file() {
        let temp = TempDir::new("unread-snapshot");
        let dir = temp.data_dir();
        seed_data(&dir);
        fs::write(
            dir.join("pocket-session.json"),
            r#"{"token":"T","mobile":"13800000000","area":"86","userId":"1001"}"#,
        )
        .unwrap();
        fs::create_dir_all(dir.join("pocket48-unread")).unwrap();
        fs::write(
            dir.join("pocket48-unread/1001.json"),
            r#"{"channels":{"63":{"serverId":"1","channelId":"c1","resolvedAt":1}},"smallChannels":{"63":{"serverId":"1","channelId":"c2","resolvedAt":1,"gate":"question"}},"readMarks":{"c1":{"msgTime":100,"msgIdServer":"m1"}},"seenKeys":{"c1":"k1"},"unreadChannels":{"c1":{"count":3,"latestTime":200},"c2":{"count":2,"latestTime":300}},"previews":[{"channelId":"c1","serverId":"1","starName":"成员","msgContent":"新消息","msgKey":"k1","msgTime":200}]}"#,
        )
        .unwrap();
        let backend = backend_at(&dir);
        let batch = backend.unread_snapshot();
        assert_eq!(batch.rooms.len(), 1);
        assert_eq!(batch.rooms[0].user_id, "63");
        assert_eq!(batch.rooms[0].channel_id, "c1");
        assert_eq!(batch.rooms[0].count, 5);
        assert_eq!(batch.rooms[0].big_count, 3);
        assert_eq!(batch.rooms[0].small_count, 2);
        assert_eq!(batch.rooms[0].latest_time, 300);
        assert_eq!(batch.previews.len(), 1);
        assert_eq!(batch.previews[0].msg_content, "新消息");
        // 未登录：tick 不报错，直接返回 false。
        assert!(!backend.unread_snapshot().rooms.is_empty());
    }

    #[test]
    fn download_file_names_match_original_meta_and_url_rules() {
        assert_eq!(
            pick_download_file_name(
                "https://source.48.cn/path/a.jpg?x-oss-process=image",
                "image/jpeg",
                "粉丝甲_20261219-175432_1200x1600"
            ),
            "粉丝甲_20261219-175432_1200x1600.jpg"
        );
        assert_eq!(
            pick_download_file_name("../evil", "image/png", "a/b:c"),
            "a_b_c.png"
        );
        assert_eq!(
            pick_download_file_name("https://source.48.cn/path/photo?x=1", "image/webp", ""),
            "photo.webp"
        );
        assert_eq!(
            pick_download_file_name("https://source.48.cn/path/no-extension", "image/png", ""),
            "no-extension.png"
        );
        assert_eq!(
            pick_download_file_name(
                "https://source.48.cn/path/original.gif?x=1",
                "image/png",
                ""
            ),
            "original.gif"
        );
        assert!(
            pick_download_file_name("https://source.48.cn/dir/", "image/jpeg", "")
                .starts_with("image-")
        );
        assert!(
            pick_download_file_name("https://source.48.cn/dir/", "image/jpeg", "")
                .ends_with(".jpg")
        );
        let temp = TempDir::new("downloads");
        let directory = temp.root.join("downloads");
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("photo.jpg"), b"x").unwrap();
        assert_eq!(
            unique_download_path(&directory, "photo.jpg"),
            directory.join("photo-1.jpg")
        );
    }

    #[test]
    fn fresh_data_dir_opens_empty_and_first_write_lands() {
        let temp = TempDir::new("fresh");
        let dir = temp.data_dir();
        let mut backend = backend_at(&dir);
        let snapshot = backend.snapshot();
        assert!(snapshot.ok, "{:?}", snapshot.error);
        assert_eq!(snapshot.health, "fresh");
        assert_eq!(snapshot.takeover_state, "fresh");
        assert_eq!(snapshot.member_count, 0);
        assert!(snapshot.backups.is_empty());
        assert!(!dir.join("backups").exists());
        backend
            .set_config("danmakuPlacement".into(), "left".into())
            .unwrap();
        assert!(dir.join("database.json").exists());
        assert!(
            backend
                .snapshot()
                .settings
                .iter()
                .any(|entry| entry.key == "danmakuPlacement" && entry.value == "left")
        );
        drop(backend);

        let reopened = backend_at(&dir).snapshot();
        assert!(reopened.ok, "{:?}", reopened.error);
        assert_eq!(reopened.takeover_state, "already");
        assert_eq!(reopened.health, "healthy");
        assert!(!dir.join("backups").exists());
    }

    #[test]
    fn pocket_owner_key_matches_frontend_account_key_and_rejects_switches() {
        let temp = TempDir::new("pocket-owner");
        let dir = temp.data_dir();
        fs::create_dir_all(&dir).unwrap();
        let mut store = AccountStore::load(&dir);
        assert_eq!(pocket_account_owner_key(&store), "0||0");
        assert!(check_pocket_owner(&store, Some("0||0")).is_ok());
        store
            .set_login(StoredSession {
                user_id: "42".to_string(),
                saved_at_ms: 1234,
                ..StoredSession::default()
            })
            .unwrap();
        let key = pocket_account_owner_key(&store);
        assert_eq!(key, "1|42|1234");
        assert!(check_pocket_owner(&store, Some(&key)).is_ok());
        assert!(check_pocket_owner(&store, Some("1|42|1235")).is_err());
        assert!(check_pocket_owner(&store, None).is_ok());
        store.clear();
        assert_eq!(pocket_account_owner_key(&store), "0||0");
    }

    #[test]
    fn room_icon_cache_keeps_stale_icons_for_first_paint_and_caps_entries() {
        let temp = TempDir::new("room-icons");
        let dir = temp.data_dir();
        fs::create_dir_all(&dir).unwrap();
        let now = now_ms();
        assert_eq!(SERVER_ICON_TTL_MS, 6 * 60 * 60 * 1000);
        let fresh_at = now - 30 * 60 * 1000;
        let stale_at = now - SERVER_ICON_TTL_MS - 1000;
        let mut icons = HashMap::new();
        icons.insert(
            "fresh".to_string(),
            StoredServerIcon {
                icon: "fresh-icon".to_string(),
                at: fresh_at,
            },
        );
        icons.insert(
            "stale".to_string(),
            StoredServerIcon {
                icon: "stale-icon".to_string(),
                at: stale_at,
            },
        );
        fs::write(
            dir.join(SERVER_ICON_CACHE_FILE),
            serde_json::to_string(&StoredServerIcons {
                version: SERVER_ICON_CACHE_VERSION,
                icons,
            })
            .unwrap(),
        )
        .unwrap();

        let cache = ServerIconCache::load(&dir);
        // 6 小时内直接命中，不触发网络回源。
        assert_eq!(cache.cached("fresh", now).as_deref(), Some("fresh-icon"));
        // 过期不再阻止网络刷新，但首帧缓存读取仍可用旧图。
        assert_eq!(cache.cached("stale", now), None);
        assert_eq!(cache.latest("stale").as_deref(), Some("stale-icon"));

        cache.remember("new-stale", "persisted-stale", stale_at);
        drop(cache);
        let reopened = ServerIconCache::load(&dir);
        assert_eq!(reopened.cached("new-stale", now), None);
        assert_eq!(
            reopened.latest("new-stale").as_deref(),
            Some("persisted-stale")
        );

        {
            let mut entries = reopened.icons.lock().unwrap();
            for index in 0..(SERVER_ICON_CACHE_MAX + 5) {
                entries.insert(
                    format!("server-{index}"),
                    CachedServerIcon {
                        icon: format!("icon-{index}"),
                        at_ms: now - index as i64,
                    },
                );
            }
        }
        reopened.persist();
        let stored: StoredServerIcons =
            serde_json::from_str(&fs::read_to_string(dir.join(SERVER_ICON_CACHE_FILE)).unwrap())
                .unwrap();
        assert_eq!(stored.icons.len(), SERVER_ICON_CACHE_MAX);
        assert!(stored.icons.contains_key("server-0"));
        assert!(
            stored
                .icons
                .contains_key(&format!("server-{}", SERVER_ICON_CACHE_MAX - 1))
        );
        assert!(
            !stored
                .icons
                .contains_key(&format!("server-{SERVER_ICON_CACHE_MAX}"))
        );
    }
}
