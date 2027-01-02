//! 房间与个人开播后台提醒运行时（纯领域状态机，无 Tauri / NSH UI 依赖）。
//!
//! 对照 `src-tauri/src/room_alerts.rs`：
//! - 维护后台 `@background` QChat 订阅（上限 95 频道，失败指数退避 5min..30min）；
//! - 消费后台 QChat 推送：实时写入 `UnreadStore`（含观看中 2 秒缓冲）并过滤房主发言、120s 新鲜度、
//!   去重、前台聚焦静默、同频道 350ms 连续发言合并（`标题（N）`）；
//! - 每 60s 轮询全站直播列表：首轮建基线不弹窗，后续对 `liveMode == 0` 且 120s 内新开播成员生成通知；
//! - 生成待投递通知队列与一次性点击路由（点击小房间通知前强制 `inspect_room_channel` 复核，已关/门禁回退大房间）。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicI32, AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::api::PocketApi;
use crate::app_log::log_line;
use crate::database::Database;
use crate::nim_qchat::QChatRawMessage;
use crate::pocket_auth;
use crate::room_read::{self, RoomCache, RoomChannelState};
use crate::room_session::RoomSession;
use crate::unread::{BoundedIdSet, PinnedUnread, PushRecordOutcome, RoomAlertTarget, UnreadStore};

const LIVE_LIST_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveList";
const BACKGROUND_LIMIT: usize = 95;
const FAILURE_RETRY_SECS: i64 = 5 * 60;
const FAILURE_RETRY_MAX_SECS: i64 = 30 * 60;
const ROOM_NAME_LOOKUP_TIMEOUT_MS: u64 = 1200;
const ROOM_NAME_RETRY_SECS: i64 = 5 * 60;
const LIVE_POLL_SECS: i64 = 60;
const LIVE_FRESH_MS: i64 = 120_000;
const ROOM_MERGE_WINDOW_MS: i64 = 350;
const VIEWING_FLUSH_MS: i64 = 2000;
const MAX_PENDING_NOTICES: usize = 256;
const MAX_SEEN_LIVES: usize = 2048;

const SPEECH_TYPES: &[&str] = &[
    "TEXT",
    "IMAGE",
    "EXPRESSIMAGE",
    "AUDIO",
    "VIDEO",
    "REPLY",
    "REPLY_TEXT",
    "TEXT_REPLY",
    "GIFTREPLY",
    "AUDIO_REPLY",
    "AUDIO_GIFT_REPLY",
    "FANPAI",
    "FLIPCARD",
    "FLIPCARD_AUDIO",
    "FLIPCARD_VIDEO",
];

/// 待由宿主（NSH `Notifications.show`）投递的一条系统通知。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomAlertNotice {
    pub id: String,
    pub title: String,
    pub body: String,
    pub kind: String,
}

/// 用户点击系统通知后解析出的跳转目标。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RoomAlertRoute {
    Room {
        user_id: i64,
        kind: String,
    },
    Live {
        user_id: i64,
        live_id: String,
        nickname: String,
        title: String,
        start_time: i64,
        live_type: i64,
    },
}

#[derive(Clone, Debug)]
struct LiveAlertInfo {
    user_id: i64,
    live_id: String,
    nickname: String,
    title: String,
    start_time: i64,
    live_type: i64,
}

#[derive(Clone, Debug)]
struct CoalescingRoomNotice {
    target: RoomAlertTarget,
    title: String,
    body: String,
    count: u32,
    due_at_ms: i64,
}

pub struct RoomAlertRuntime {
    active: Mutex<HashMap<String, RoomAlertTarget>>,
    seen: Mutex<BoundedIdSet>,
    pending_room_clicks: Mutex<HashMap<i32, RoomAlertTarget>>,
    pending_live_clicks: Mutex<HashMap<i32, LiveAlertInfo>>,
    coalescing: Mutex<HashMap<String, CoalescingRoomNotice>>,
    outbox: Mutex<VecDeque<RoomAlertNotice>>,
    retry_after: Mutex<HashMap<String, (u32, i64)>>,
    room_name_tried: Mutex<HashMap<String, i64>>,
    seen_lives: Mutex<HashSet<String>>,
    live_seeded: Mutex<bool>,
    last_live_check_ms: Mutex<i64>,
    viewing_flush_at_ms: AtomicI64,
    next_id: AtomicI32,
    session_epoch: AtomicU64,
    session_lock: Mutex<()>,
}

impl Default for RoomAlertRuntime {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            seen: Mutex::new(BoundedIdSet::new(2048)),
            pending_room_clicks: Mutex::new(HashMap::new()),
            pending_live_clicks: Mutex::new(HashMap::new()),
            coalescing: Mutex::new(HashMap::new()),
            outbox: Mutex::new(VecDeque::new()),
            retry_after: Mutex::new(HashMap::new()),
            room_name_tried: Mutex::new(HashMap::new()),
            seen_lives: Mutex::new(HashSet::new()),
            live_seeded: Mutex::new(false),
            last_live_check_ms: Mutex::new(0),
            viewing_flush_at_ms: AtomicI64::new(0),
            next_id: AtomicI32::new(1),
            session_epoch: AtomicU64::new(0),
            session_lock: Mutex::new(()),
        }
    }
}

impl RoomAlertRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    fn current_session_epoch(&self) -> u64 {
        self.session_epoch.load(Ordering::Acquire)
    }

    fn session_guard(&self, epoch: u64) -> Option<MutexGuard<'_, ()>> {
        let guard = self
            .session_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (self.current_session_epoch() == epoch).then_some(guard)
    }

    pub fn reset(&self) {
        let _session = self
            .session_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.session_epoch.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut active) = self.active.lock() {
            active.clear();
        }
        if let Ok(mut seen) = self.seen.lock() {
            seen.clear();
        }
        if let Ok(mut pending) = self.pending_room_clicks.lock() {
            pending.clear();
        }
        if let Ok(mut pending_live) = self.pending_live_clicks.lock() {
            pending_live.clear();
        }
        if let Ok(mut coalescing) = self.coalescing.lock() {
            coalescing.clear();
        }
        if let Ok(mut outbox) = self.outbox.lock() {
            outbox.clear();
        }
        if let Ok(mut retry_after) = self.retry_after.lock() {
            retry_after.clear();
        }
        if let Ok(mut tried) = self.room_name_tried.lock() {
            tried.clear();
        }
        if let Ok(mut seen_lives) = self.seen_lives.lock() {
            seen_lives.clear();
        }
        if let Ok(mut seeded) = self.live_seeded.lock() {
            *seeded = false;
        }
        if let Ok(mut last) = self.last_live_check_ms.lock() {
            *last = 0;
        }
        self.viewing_flush_at_ms.store(0, Ordering::Relaxed);
    }

    /// 偏好变更后立即刷新内存里的 `notify_message` 与频道名，并取消已关闭提醒的合并队列。
    pub fn refresh_notify_flags(&self, targets: &[RoomAlertTarget]) {
        let desired: HashMap<String, &RoomAlertTarget> =
            targets.iter().map(|t| (t.key(), t)).collect();
        let mut cancelled = Vec::new();
        if let Ok(mut active) = self.active.lock() {
            for (key, current) in active.iter_mut() {
                if let Some(next) = desired.get(key) {
                    current.notify_message = next.notify_message;
                    if !next.channel_name.is_empty() {
                        current.channel_name = next.channel_name.clone();
                    }
                    if !current.notify_message {
                        cancelled.push(key.clone());
                    }
                } else {
                    current.notify_message = false;
                    cancelled.push(key.clone());
                }
            }
        }
        if !cancelled.is_empty()
            && let Ok(mut coalescing) = self.coalescing.lock()
        {
            for key in cancelled {
                coalescing.remove(&key);
            }
        }
    }

    fn active_channel(&self, server_id: &str, channel_id: &str) -> Option<RoomAlertTarget> {
        self.active
            .lock()
            .ok()?
            .values()
            .find(|target| target.server_id == server_id && target.channel_id == channel_id)
            .cloned()
    }

    /// 周期性后台同步（建议前端/宿主每 1~3 秒调用一次）：
    /// 1) 排空后台 QChat 消息（实时推进未读 + 合并房主通知）；
    /// 2) 同步后台订阅目标；
    /// 3) 到点（60s）轮询个人开播列表；
    /// 4) 返回本轮就绪的系统通知与未读快照是否变化。
    #[allow(clippy::too_many_arguments)]
    pub async fn tick(
        &self,
        api: &PocketApi,
        token: &str,
        member_names: &HashMap<i64, String>,
        room_cache: &RoomCache,
        unread: &UnreadStore,
        room_session: &RoomSession,
        main_window_focused: bool,
    ) -> (Vec<RoomAlertNotice>, bool) {
        let epoch = self.current_session_epoch();
        let Some(unread) = unread.pin_current() else {
            return (Vec::new(), false);
        };
        let mut unread_changed = false;
        let now_ms = now_millis();

        // 1) 观看中 2 秒缓冲超时冲刷
        {
            let Some(_session) = self.session_guard(epoch) else {
                return (Vec::new(), false);
            };
            let flush_due = self.viewing_flush_at_ms.load(Ordering::Relaxed);
            if flush_due > 0 && now_ms >= flush_due {
                self.viewing_flush_at_ms.store(0, Ordering::Relaxed);
                if unread.flush_viewing() {
                    unread_changed = true;
                }
            }
        }

        // 2) 同步后台 `@background` QChat 订阅
        if !token.trim().is_empty() {
            self.sync_subscriptions(api, token, &unread, room_session, epoch)
                .await;
            if self.current_session_epoch() != epoch {
                return (Vec::new(), false);
            }
        }

        // 3) 处理后台收到的 QChat 消息
        let messages = {
            let Some(_session) = self.session_guard(epoch) else {
                return (Vec::new(), false);
            };
            room_session.drain_background_messages(token)
        };
        for message in messages {
            if self.current_session_epoch() != epoch {
                return (Vec::new(), false);
            }
            if self
                .handle_qchat_message(
                    api,
                    token,
                    member_names,
                    room_cache,
                    &unread,
                    &message,
                    main_window_focused,
                    epoch,
                )
                .await
            {
                unread_changed = true;
            }
        }

        // 4) 释放已过 350ms 合并窗口的房间通知
        self.flush_coalesced_notices(now_ms, main_window_focused, epoch);
        if self.current_session_epoch() != epoch {
            return (Vec::new(), false);
        }

        // 5) 60s 个人开播检测
        if !token.trim().is_empty() {
            self.sync_live(api, token, &unread, epoch).await;
            if self.current_session_epoch() != epoch {
                return (Vec::new(), false);
            }
        }

        let Some(_session) = self.session_guard(epoch) else {
            return (Vec::new(), false);
        };
        (self.drain_outbox(), unread_changed)
    }

    async fn sync_subscriptions(
        &self,
        api: &PocketApi,
        token: &str,
        unread: &PinnedUnread,
        room_session: &RoomSession,
        epoch: u64,
    ) {
        let now = now_secs();
        let chosen = {
            let Some(_session) = self.session_guard(epoch) else {
                return;
            };
            let targets = unread.push_targets();
            let desired_map: HashMap<String, RoomAlertTarget> =
                targets.iter().cloned().map(|t| (t.key(), t)).collect();

            // 清理已移除目标与仍在合并窗口里的旧通知
            {
                let stale_keys: Vec<String> = self
                    .active
                    .lock()
                    .map(|active| {
                        active
                            .iter()
                            .filter(|(key, cur)| {
                                desired_map.get(*key).is_none_or(|next| {
                                    next.server_id != cur.server_id
                                        || next.channel_id != cur.channel_id
                                })
                            })
                            .map(|(key, _)| key.clone())
                            .collect()
                    })
                    .unwrap_or_default();
                if !stale_keys.is_empty() {
                    if let Ok(mut active) = self.active.lock() {
                        for key in &stale_keys {
                            active.remove(key);
                        }
                    }
                    if let Ok(mut coalescing) = self.coalescing.lock() {
                        for key in &stale_keys {
                            coalescing.remove(key);
                        }
                    }
                    if let Ok(mut retry) = self.retry_after.lock() {
                        for key in &stale_keys {
                            retry.remove(key);
                        }
                    }
                }
            }

            let mut chosen: Vec<RoomAlertTarget> = Vec::new();
            for target in targets {
                if chosen.len() >= BACKGROUND_LIMIT {
                    break;
                }
                if target.server_id.is_empty() || target.channel_id.is_empty() {
                    continue;
                }
                let cooling = self
                    .retry_after
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&target.key()).map(|(_, retry_at)| *retry_at > now))
                    .unwrap_or(false);
                if cooling {
                    continue;
                }
                chosen.push(target);
            }
            chosen
        };

        let pairs: Vec<(String, String)> = chosen
            .iter()
            .map(|t| (t.server_id.clone(), t.channel_id.clone()))
            .collect();

        let result = room_session.sync_background(api, token, &pairs).await;
        let Some(_session) = self.session_guard(epoch) else {
            return;
        };
        match result {
            Ok(failed_pairs) => {
                let failed_set: HashSet<(String, String)> = failed_pairs.into_iter().collect();
                for target in chosen {
                    let pair = (target.server_id.clone(), target.channel_id.clone());
                    if failed_set.contains(&pair) {
                        self.schedule_retry(&target, now);
                    } else {
                        let key = target.key();
                        if let Ok(mut active) = self.active.lock() {
                            active.insert(key.clone(), target);
                        }
                        if let Ok(mut retry) = self.retry_after.lock() {
                            retry.remove(&key);
                        }
                    }
                }
            }
            Err(err) => {
                log_line(&format!("[room-alerts] 后台订阅同步失败: {err}"));
                for target in chosen {
                    if !room_session
                        .has_background_subscription(&target.server_id, &target.channel_id)
                    {
                        self.schedule_retry(&target, now);
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_qchat_message(
        &self,
        api: &PocketApi,
        token: &str,
        member_names: &HashMap<i64, String>,
        room_cache: &RoomCache,
        unread: &PinnedUnread,
        message: &QChatRawMessage,
        main_window_focused: bool,
        epoch: u64,
    ) -> bool {
        let target = {
            let Some(_session) = self.session_guard(epoch) else {
                return false;
            };
            self.active_channel(&message.server_id, &message.channel_id)
        };
        let Some(mut target) = target else {
            return false;
        };
        let Some(owner_id) = owner_user_id(&message.ext, &message.from_account) else {
            return false;
        };
        if owner_id != target.user_id {
            return false;
        }

        let mut unread_changed = false;
        let still_tracked = unread.push_targets().iter().any(|current| {
            current.key() == target.key()
                && current.server_id == target.server_id
                && current.channel_id == target.channel_id
        });
        if still_tracked {
            match unread.record_push_message(
                &message.channel_id,
                owner_id,
                &message.msg_id_server,
                &message.msg_id_client,
                message.time,
            ) {
                PushRecordOutcome::Counted => unread_changed = true,
                PushRecordOutcome::Buffered => {
                    let Some(_session) = self.session_guard(epoch) else {
                        return unread_changed;
                    };
                    self.viewing_flush_at_ms
                        .store(now_millis() + VIEWING_FLUSH_MS, Ordering::Relaxed);
                }
                PushRecordOutcome::Ignored => {}
            }
        }

        if !target.notify_message {
            return unread_changed;
        }
        let now_ms = now_millis();
        if crate::unread::normalize_fresh_timestamp(message.time, now_ms).is_none() {
            return unread_changed;
        }

        let db_name = member_names.get(&target.user_id).cloned();
        if target.channel_name.trim().is_empty()
            && let Some(cached) =
                room_cache.cached_channel_name(&target.server_id, &target.channel_id)
        {
            target.channel_name = cached.clone();
            unread.remember_channel_name(&target.channel_id, &cached);
        }
        if target.channel_name.trim().is_empty()
            && let Some(resolved) = self
                .resolve_channel_name(api, token, room_cache, unread, &target, epoch)
                .await
        {
            target.channel_name = resolved;
        }

        let Some((title, body)) = alert_content_with_name(&target, message, db_name.as_deref())
        else {
            return unread_changed;
        };

        let msg_id = if message.msg_id_server.is_empty() {
            message.msg_id_client.clone()
        } else {
            message.msg_id_server.clone()
        };
        let Some(_session) = self.session_guard(epoch) else {
            return unread_changed;
        };
        if !msg_id.is_empty() {
            let Ok(mut seen) = self.seen.lock() else {
                return unread_changed;
            };
            if !seen.insert(msg_id) {
                return unread_changed;
            }
        }

        if main_window_focused {
            log_line(&format!(
                "[room-alerts] 主窗口前台聚焦，静默跳过系统通知: channel={} title={}",
                target.channel_id, title
            ));
            return unread_changed;
        }

        let key = target.key();
        if let Ok(mut coalescing) = self.coalescing.lock() {
            let entry = coalescing
                .entry(key)
                .or_insert_with(|| CoalescingRoomNotice {
                    target: target.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    count: 0,
                    due_at_ms: now_ms + ROOM_MERGE_WINDOW_MS,
                });
            entry.target = target;
            entry.title = title;
            entry.body = body;
            entry.count = entry.count.saturating_add(1);
            entry.due_at_ms = now_ms + ROOM_MERGE_WINDOW_MS;
        }
        unread_changed
    }

    async fn resolve_channel_name(
        &self,
        api: &PocketApi,
        token: &str,
        room_cache: &RoomCache,
        unread: &PinnedUnread,
        target: &RoomAlertTarget,
        epoch: u64,
    ) -> Option<String> {
        if token.trim().is_empty() {
            return None;
        }
        let now = now_secs();
        {
            let _session = self.session_guard(epoch)?;
            let Ok(mut tried) = self.room_name_tried.lock() else {
                return None;
            };
            if tried
                .get(&target.channel_id)
                .is_some_and(|retry_at| *retry_at > now)
            {
                return None;
            }
            tried.insert(target.channel_id.clone(), now + ROOM_NAME_RETRY_SECS);
        }
        let lookup = async {
            if let Ok(detail) = room_read::server_detail(
                &api.client,
                &api.gate,
                &api.device_id,
                token,
                &target.server_id,
            )
            .await
                && let Some(found) = detail
                    .channels
                    .iter()
                    .find(|ch| ch.channel_id == target.channel_id)
                    .map(|ch| ch.channel_name.trim())
                    .filter(|name| !name.is_empty())
            {
                return Some(found.to_string());
            }
            if self.current_session_epoch() != epoch {
                return None;
            }
            if let Ok(RoomChannelState::Ok { permission, .. }) = room_cache
                .inspect_room_channel(
                    &api.client,
                    &api.gate,
                    &api.device_id,
                    token,
                    &target.channel_id,
                    false,
                )
                .await
            {
                let name = permission.channel_name.trim();
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
            None
        };
        let resolved =
            tokio::time::timeout(Duration::from_millis(ROOM_NAME_LOOKUP_TIMEOUT_MS), lookup)
                .await
                .ok()
                .flatten();
        let _session = self.session_guard(epoch)?;
        if let Some(name) = &resolved {
            unread.remember_channel_name(&target.channel_id, name);
            if let Ok(mut active) = self.active.lock()
                && let Some(cur) = active.get_mut(&target.key())
            {
                cur.channel_name = name.clone();
            }
        }
        resolved
    }

    fn flush_coalesced_notices(&self, now_ms: i64, main_window_focused: bool, epoch: u64) {
        let Some(_session) = self.session_guard(epoch) else {
            return;
        };
        let ready: Vec<CoalescingRoomNotice> = {
            let Ok(mut coalescing) = self.coalescing.lock() else {
                return;
            };
            let keys: Vec<String> = coalescing
                .iter()
                .filter(|(_, notice)| now_ms >= notice.due_at_ms)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| coalescing.remove(&k))
                .collect()
        };
        if main_window_focused {
            return;
        }
        for notice in ready {
            let id_num = self.next_id.fetch_add(1, Ordering::Relaxed);
            let kind = notice.target.kind.to_string();
            if let Ok(mut pending) = self.pending_room_clicks.lock() {
                insert_bounded_pending(&mut pending, id_num, notice.target);
            }
            self.push_outbox(RoomAlertNotice {
                id: format!("room-alert-{id_num}"),
                title: room_notice_title(&notice.title, notice.count),
                body: notice.body,
                kind,
            });
        }
    }

    async fn sync_live(&self, api: &PocketApi, token: &str, unread: &PinnedUnread, epoch: u64) {
        let users: HashSet<i64> = unread.live_alert_user_ids().into_iter().collect();
        if users.is_empty() {
            return;
        }
        let now = now_millis();
        {
            let Some(_session) = self.session_guard(epoch) else {
                return;
            };
            let Ok(mut last) = self.last_live_check_ms.lock() else {
                return;
            };
            if now.saturating_sub(*last) < LIVE_POLL_SECS * 1000 {
                return;
            }
            *last = now;
        }

        let mut items: Vec<Value> = Vec::new();
        let mut next = "0".to_string();
        for _ in 0..5 {
            let envelope = match pocket_auth::call_api_envelope(
                &api.client,
                &api.gate,
                &api.device_id,
                token,
                LIVE_LIST_URL,
                &json!({
                    "next": next,
                    "loadMore": "true",
                    "userId": "0",
                    "teamId": "0",
                    "groupId": "0",
                    "record": "false",
                }),
            )
            .await
            {
                Ok(env) if !env.failed() && !env.invalid_token => env,
                _ => return,
            };
            if self.current_session_epoch() != epoch {
                return;
            }
            let content = envelope.content.unwrap_or_else(|| json!({}));
            if let Some(page) = content.get("liveList").and_then(Value::as_array) {
                items.extend(page.iter().cloned());
            }
            next = content
                .get("next")
                .and_then(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                })
                .unwrap_or_default();
            if next.is_empty() || next == "0" {
                break;
            }
        }

        let Some(_session) = self.session_guard(epoch) else {
            return;
        };
        let seeding = {
            let Ok(mut seeded) = self.live_seeded.lock() else {
                return;
            };
            let was = !*seeded;
            *seeded = true;
            was
        };
        let current_users: HashSet<i64> = unread.live_alert_user_ids().into_iter().collect();
        let mut notifications = Vec::new();
        let mut current_keys = HashSet::with_capacity(items.len());
        {
            let Ok(mut seen) = self.seen_lives.lock() else {
                return;
            };
            for item in items {
                let user_id = item
                    .get("userInfo")
                    .and_then(|u| u.get("userId"))
                    .and_then(id_of)
                    .unwrap_or(0);
                let live_id = item
                    .get("liveId")
                    .and_then(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .or_else(|| v.as_i64().map(|n| n.to_string()))
                    })
                    .unwrap_or_default();
                if user_id <= 0 || live_id.is_empty() {
                    continue;
                }
                let key = format!("{user_id}:{live_id}");
                current_keys.insert(key.clone());
                let is_new = seen.insert(key);
                if seeding
                    || !is_new
                    || !current_users.contains(&user_id)
                    || numeric_field(&item, "liveMode") != 0
                {
                    continue;
                }
                if let Some(live) = live_alert_from_item(&item, now) {
                    notifications.push(live);
                }
            }
            if seen.len() > MAX_SEEN_LIVES {
                seen.retain(|key| current_keys.contains(key));
            }
        }

        for live in notifications {
            let id_num = self.next_id.fetch_add(1, Ordering::Relaxed);
            let title = if live.title.trim().is_empty() {
                format!("{}开播了", live.nickname)
            } else {
                format!("{}开播了：{}", live.nickname, live.title.trim())
            };
            if let Ok(mut pending) = self.pending_live_clicks.lock() {
                insert_bounded_pending(&mut pending, id_num, live);
            }
            self.push_outbox(RoomAlertNotice {
                id: format!("room-alert-{id_num}"),
                title,
                body: "点击进入直播间".to_string(),
                kind: "live".to_string(),
            });
        }
    }

    fn push_outbox(&self, notice: RoomAlertNotice) {
        if let Ok(mut outbox) = self.outbox.lock() {
            while outbox.len() >= MAX_PENDING_NOTICES {
                outbox.pop_front();
            }
            outbox.push_back(notice);
        }
    }

    pub fn drain_outbox(&self) -> Vec<RoomAlertNotice> {
        self.outbox
            .lock()
            .map(|mut q| q.drain(..).collect())
            .unwrap_or_default()
    }

    /// 生成一条开发/验证用测试通知（绕过前台聚焦静默，点击可跳回目标房间）。
    pub fn build_test_notification(
        &self,
        unread: &UnreadStore,
        room_cache: &RoomCache,
        db: Option<&Database>,
        user_id: i64,
        kind: &str,
        name: &str,
    ) -> RoomAlertNotice {
        let kind_static: &'static str = if kind == "small" { "small" } else { "room" };
        let matched = unread
            .push_targets()
            .into_iter()
            .find(|t| t.user_id == user_id && t.kind == kind_static);
        let channel_id = if let Some(t) = &matched {
            t.channel_id.clone()
        } else if kind_static == "small" {
            unread
                .small_alert_channel(user_id)
                .map(|(_, id)| id)
                .unwrap_or_default()
        } else {
            String::new()
        };
        let display_name = if !name.trim().is_empty() {
            name.trim().to_string()
        } else {
            db.and_then(|d| d.member_display_name(user_id))
                .unwrap_or_else(|| format!("成员 {user_id}"))
        };
        let room_name = matched
            .as_ref()
            .map(|t| t.channel_name.trim().to_string())
            .filter(|n| !n.is_empty())
            .or_else(|| {
                matched
                    .as_ref()
                    .and_then(|t| room_cache.cached_channel_name(&t.server_id, &t.channel_id))
            })
            .unwrap_or_default();
        let room_label = if !room_name.is_empty() {
            room_name
        } else if kind_static == "small" {
            "小房间".to_string()
        } else {
            "大房间".to_string()
        };
        let id_num = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut pending) = self.pending_room_clicks.lock() {
            insert_bounded_pending(
                &mut pending,
                id_num,
                RoomAlertTarget {
                    user_id,
                    kind: kind_static,
                    server_id: String::new(),
                    channel_id,
                    channel_name: room_label.clone(),
                    notify_message: true,
                },
            );
        }
        RoomAlertNotice {
            id: format!("room-alert-{id_num}"),
            title: format!("【测试】{display_name} · {room_label}"),
            body: "这是一条测试通知，房间消息和开播提醒会在这里显示。".to_string(),
            kind: kind_static.to_string(),
        }
    }

    /// 消费一条通知点击事件：小房间通知在跳转前强制复核 `room/info`，已关或门禁重现时回退大房间。
    pub async fn resolve_click(
        &self,
        notification_id: &str,
        api: Option<&PocketApi>,
        token: Option<&str>,
        room_cache: &RoomCache,
    ) -> Option<RoomAlertRoute> {
        let id_num = notification_id
            .trim()
            .strip_prefix("room-alert-")
            .unwrap_or(notification_id.trim())
            .parse::<i32>()
            .ok()?;
        let room_target = self
            .pending_room_clicks
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id_num));
        if let Some(target) = room_target {
            let resolved_kind = if target.kind == "small" {
                if let (Some(api), Some(token)) = (api, token)
                    && !token.trim().is_empty()
                    && !target.channel_id.is_empty()
                {
                    match room_cache
                        .inspect_room_channel(
                            &api.client,
                            &api.gate,
                            &api.device_id,
                            token,
                            &target.channel_id,
                            true,
                        )
                        .await
                    {
                        Ok(state) => small_click_target(&state),
                        Err(_) => "room",
                    }
                } else {
                    "room"
                }
            } else {
                "room"
            };
            return Some(RoomAlertRoute::Room {
                user_id: target.user_id,
                kind: resolved_kind.to_string(),
            });
        }
        let live = self
            .pending_live_clicks
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id_num))?;
        Some(RoomAlertRoute::Live {
            user_id: live.user_id,
            live_id: live.live_id,
            nickname: live.nickname,
            title: live.title,
            start_time: live.start_time,
            live_type: live.live_type,
        })
    }

    fn schedule_retry(&self, target: &RoomAlertTarget, now: i64) {
        let Ok(mut retry_after) = self.retry_after.lock() else {
            return;
        };
        let failures = retry_after
            .get(&target.key())
            .map(|(f, _)| f.saturating_add(1))
            .unwrap_or(1);
        let multiplier = 1i64 << (failures.saturating_sub(1).min(3));
        let delay = FAILURE_RETRY_SECS
            .saturating_mul(multiplier)
            .min(FAILURE_RETRY_MAX_SECS);
        retry_after.insert(target.key(), (failures, now + delay));
    }
}

pub fn small_click_target(state: &RoomChannelState) -> &'static str {
    match state {
        RoomChannelState::Ok { closed: false, .. } => "small",
        _ => "room",
    }
}

fn insert_bounded_pending<T>(map: &mut HashMap<i32, T>, id: i32, value: T) {
    map.insert(id, value);
    while map.len() > MAX_PENDING_NOTICES {
        let Some(oldest) = map.keys().copied().min() else {
            break;
        };
        map.remove(&oldest);
    }
}

fn room_notice_title(title: &str, count: u32) -> String {
    if count > 1 {
        format!("{title}（{count}）")
    } else {
        title.to_string()
    }
}

fn json_object(raw: &str) -> Option<Value> {
    serde_json::from_str::<Value>(raw).ok()
}

fn id_of(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
}

fn owner_user_id(ext: &str, from_account: &str) -> Option<i64> {
    if let Some(id) = json_object(ext)
        .and_then(|obj| obj.get("user").cloned())
        .and_then(|user| {
            user.get("userId")
                .or_else(|| user.get("id"))
                .and_then(id_of)
        })
    {
        return Some(id);
    }
    from_account.trim().parse::<i64>().ok().filter(|id| *id > 0)
}

fn has_speech_content(message_type: i64, attachment: &str) -> String {
    match message_type {
        0 => return String::new(),
        1 => return "[图片]".to_string(),
        2 => return "[语音]".to_string(),
        3 => return "[视频]".to_string(),
        _ => {}
    }
    let Some(attachment) = json_object(attachment) else {
        return String::new();
    };
    let kind = attachment
        .get("messageType")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if !SPEECH_TYPES.contains(&kind.as_str()) {
        return String::new();
    }
    match kind.as_str() {
        "IMAGE" | "EXPRESSIMAGE" => "[图片]".to_string(),
        "AUDIO" | "AUDIO_REPLY" | "AUDIO_GIFT_REPLY" | "FLIPCARD_AUDIO" => "[语音]".to_string(),
        "VIDEO" | "FLIPCARD_VIDEO" => "[视频]".to_string(),
        "FANPAI" | "FLIPCARD" => "[翻牌]".to_string(),
        "REPLY" | "REPLY_TEXT" | "TEXT_REPLY" | "GIFTREPLY" => "[回复]".to_string(),
        _ => "[新消息]".to_string(),
    }
}

fn sender_name_from_ext(ext: &str) -> Option<String> {
    let user = json_object(ext)?.get("user")?.clone();
    ["nickName", "nickname", "userName"]
        .into_iter()
        .find_map(|key| {
            user.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
        })
}

fn resolve_member_name(user_id: i64, db_name: Option<&str>, message: &QChatRawMessage) -> String {
    if let Some(name) = db_name.map(str::trim).filter(|name| !name.is_empty()) {
        return name.to_string();
    }
    if let Some(name) = sender_name_from_ext(&message.ext) {
        return name;
    }
    let from_nick = message.from_nick.trim();
    if !from_nick.is_empty() {
        return from_nick.to_string();
    }
    format!("成员 {user_id}")
}

fn format_alert_title(name: &str, channel_name: &str, kind: &str) -> String {
    let room = if !channel_name.trim().is_empty() {
        channel_name.trim()
    } else if kind == "small" {
        "小房间"
    } else {
        "大房间"
    };
    format!("{name} · {room}")
}

fn alert_content_with_name(
    target: &RoomAlertTarget,
    message: &QChatRawMessage,
    db_name: Option<&str>,
) -> Option<(String, String)> {
    if owner_user_id(&message.ext, &message.from_account) != Some(target.user_id) {
        return None;
    }
    let body = if message.msg_type == 0 {
        let text = message.body.trim();
        if text.is_empty() {
            return None;
        }
        text.to_string()
    } else {
        let body = has_speech_content(message.msg_type, &message.attachment);
        if body.is_empty() {
            return None;
        }
        body
    };
    let name = resolve_member_name(target.user_id, db_name, message);
    Some((
        format_alert_title(&name, &target.channel_name, target.kind),
        body,
    ))
}

fn live_alert_from_item(item: &Value, now: i64) -> Option<LiveAlertInfo> {
    if numeric_field(item, "liveMode") != 0 {
        return None;
    }
    let user_id = item
        .get("userInfo")
        .and_then(|user| user.get("userId"))
        .and_then(id_of)
        .unwrap_or(0);
    let live_id = item
        .get("liveId")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_string)
                .or_else(|| value.as_i64().map(|id| id.to_string()))
        })
        .unwrap_or_default();
    if user_id <= 0 || live_id.is_empty() {
        return None;
    }
    let mut start_time = numeric_field(item, "ctime");
    if start_time > 0 && start_time < 1_000_000_000_000 {
        start_time *= 1000;
    }
    if start_time <= 0
        || start_time > now + 10_000
        || now.saturating_sub(start_time) > LIVE_FRESH_MS
    {
        return None;
    }
    let nickname = item
        .get("userInfo")
        .and_then(|user| user.get("nickname"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("成员 {user_id}"));
    Some(LiveAlertInfo {
        user_id,
        live_id,
        nickname,
        title: item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        start_time,
        live_type: {
            let live_type = numeric_field(item, "liveType");
            if live_type == 0 { 1 } else { live_type }
        },
    })
}

fn numeric_field(item: &Value, key: &str) -> i64 {
    item.get(key)
        .and_then(|value| {
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        })
        .unwrap_or(0)
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room_read::{RoomGate, RoomGateKind, RoomPermission};

    fn target(kind: &'static str) -> RoomAlertTarget {
        RoomAlertTarget {
            user_id: 7,
            kind,
            server_id: "s1".to_string(),
            channel_id: "c1".to_string(),
            channel_name: String::new(),
            notify_message: true,
        }
    }

    fn message(kind: i64, body: &str, ext: &str, attachment: &str) -> QChatRawMessage {
        QChatRawMessage {
            server_id: "s1".to_string(),
            channel_id: "c1".to_string(),
            from_account: "acc".to_string(),
            from_client_type: 0,
            from_nick: "成员甲".to_string(),
            time: 1,
            msg_type: kind,
            body: body.to_string(),
            attachment: attachment.to_string(),
            ext: ext.to_string(),
            msg_id_client: "client-1".to_string(),
            msg_id_server: "server-1".to_string(),
        }
    }

    #[test]
    fn only_owner_speech_messages_become_notifications() {
        let ext = r#"{"user":{"userId":7}}"#;
        assert_eq!(
            alert_content_with_name(&target("room"), &message(0, " 你好 ", ext, ""), None).unwrap(),
            ("成员甲 · 大房间".to_string(), "你好".to_string())
        );
        assert!(
            alert_content_with_name(
                &target("room"),
                &message(0, "你好", r#"{"user":{"userId":8}}"#, ""),
                None,
            )
            .is_none()
        );
        assert!(
            alert_content_with_name(
                &target("room"),
                &message(100, "", ext, r#"{"messageType":"SHARE_LIVE"}"#),
                None,
            )
            .is_none()
        );
        assert_eq!(
            alert_content_with_name(
                &target("small"),
                &message(100, "", ext, r#"{"messageType":"IMAGE"}"#),
                None,
            )
            .unwrap(),
            ("成员甲 · 小房间".to_string(), "[图片]".to_string())
        );
        assert_eq!(
            alert_content_with_name(&target("room"), &message(1, "", ext, ""), Some("陈琳"))
                .unwrap(),
            ("陈琳 · 大房间".to_string(), "[图片]".to_string())
        );
    }

    #[test]
    fn small_click_falls_back_when_gate_or_close_reappears() {
        let ok = |closed| RoomChannelState::Ok {
            permission: RoomPermission::default(),
            closed,
        };
        assert_eq!(small_click_target(&ok(false)), "small");
        assert_eq!(small_click_target(&ok(true)), "room");
        assert_eq!(
            small_click_target(&RoomChannelState::Gated {
                gate: RoomGate {
                    kind: RoomGateKind::Question,
                    status: None,
                    message: String::new(),
                },
                question: None,
            }),
            "room"
        );
    }

    #[test]
    fn live_alert_requires_fresh_real_live() {
        let now = 1_700_000_000_000i64;
        let fresh = json!({
            "liveId": 42,
            "ctime": now - 1000,
            "liveMode": 0,
            "liveType": 2,
            "title": " 电台夜聊 ",
            "userInfo": { "userId": "63", "nickname": "成员甲" },
        });
        let parsed = live_alert_from_item(&fresh, now).unwrap();
        assert_eq!(parsed.user_id, 63);
        assert_eq!(parsed.live_id, "42");
        assert_eq!(parsed.title, "电台夜聊");
        assert_eq!(parsed.live_type, 2);

        let replay = json!({
            "liveId": "44",
            "ctime": now,
            "liveMode": 1,
            "userInfo": { "userId": "63" }
        });
        assert!(live_alert_from_item(&replay, now).is_none());
    }

    #[test]
    fn reset_invalidates_in_flight_tick_epoch() {
        let runtime = RoomAlertRuntime::new();
        let epoch = runtime.current_session_epoch();
        assert!(runtime.session_guard(epoch).is_some());
        runtime.reset();
        assert!(runtime.session_guard(epoch).is_none());
        assert!(
            runtime
                .session_guard(runtime.current_session_epoch())
                .is_some()
        );
    }
}
