//! 房间提醒运行时：按已保存的提醒偏好维护后台 QChat 订阅，并把匹配的房主发言投递为系统通知。
//!
//! 订阅复用账号级 QChat 会话，用特殊订阅者 `@background` 占位，不依赖任何窗口存活。
//! 负责消息类型/房主过滤、去重、前台静默、合并通知与点击路由回主窗。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::app_log::log_line;
use crate::bridge::BridgeContext;
use crate::room_qchat::PocketRoomBatch;
use crate::unread::{PushRecordOutcome, RoomAlertTarget};

const BACKGROUND_SUBSCRIBER: &str = "@background";
const BACKGROUND_LIMIT: usize = 95;
const FAILURE_RETRY_SECS: i64 = 5 * 60;
const FAILURE_RETRY_MAX_SECS: i64 = 30 * 60;
const ROOM_NAME_LOOKUP_TIMEOUT_MS: u64 = 1200;
const ROOM_NAME_RETRY_SECS: i64 = 5 * 60;
const LIVE_POLL_SECS: i64 = 60;
const LIVE_FRESH_MS: i64 = 120_000;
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

pub struct RoomAlertRuntime {
    active: Mutex<HashMap<String, RoomAlertTarget>>,
    seen: Mutex<crate::unread::BoundedIdSet>,
    pending: Mutex<HashMap<i32, RoomAlertTarget>>,
    pending_room: Mutex<HashMap<String, PendingRoomNotice>>,
    retry_after: Mutex<HashMap<String, (u32, i64)>>,
    room_name_tried: Mutex<HashMap<String, i64>>,
    pending_live: Mutex<HashMap<i32, LiveAlertInfo>>,
    seen_lives: Mutex<HashSet<String>>,
    live_seeded: Mutex<bool>,
    last_live_check: Mutex<i64>,
    next_id: AtomicI32,
    notice_seq: AtomicU64,
    unread_publish_pending: AtomicBool,
    viewing_flush_seq: AtomicU64,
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
struct PendingRoomNotice {
    target: RoomAlertTarget,
    title: String,
    body: String,
    count: u32,
    generation: u64,
}

impl Default for RoomAlertRuntime {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            seen: Mutex::new(crate::unread::BoundedIdSet::new(2048)),
            pending: Mutex::new(HashMap::new()),
            pending_room: Mutex::new(HashMap::new()),
            retry_after: Mutex::new(HashMap::new()),
            room_name_tried: Mutex::new(HashMap::new()),
            pending_live: Mutex::new(HashMap::new()),
            seen_lives: Mutex::new(HashSet::new()),
            live_seeded: Mutex::new(false),
            last_live_check: Mutex::new(0),
            next_id: AtomicI32::new(1),
            notice_seq: AtomicU64::new(1),
            unread_publish_pending: AtomicBool::new(false),
            viewing_flush_seq: AtomicU64::new(0),
        }
    }
}

impl RoomAlertRuntime {
    pub fn reset(&self) {
        if let Ok(mut active) = self.active.lock() {
            active.clear();
        }
        if let Ok(mut seen) = self.seen.lock() {
            seen.clear();
        }
        if let Ok(mut pending) = self.pending.lock() {
            pending.clear();
        }
        if let Ok(mut pending) = self.pending_room.lock() {
            pending.clear();
        }
        if let Ok(mut retry_after) = self.retry_after.lock() {
            retry_after.clear();
        }
        if let Ok(mut tried) = self.room_name_tried.lock() {
            tried.clear();
        }
        if let Ok(mut pending_live) = self.pending_live.lock() {
            pending_live.clear();
        }
        if let Ok(mut seen_lives) = self.seen_lives.lock() {
            seen_lives.clear();
        }
        if let Ok(mut seeded) = self.live_seeded.lock() {
            *seeded = false;
        }
        if let Ok(mut last) = self.last_live_check.lock() {
            *last = 0;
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

    fn target_is_active(&self, target: &RoomAlertTarget) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|active| active.get(&target.key()).cloned())
            .is_some_and(|current| {
                current.user_id == target.user_id
                    && current.kind == target.kind
                    && current.server_id == target.server_id
                    && current.channel_id == target.channel_id
            })
    }

    /// 偏好变更后同步刷新已激活订阅的 `notify_message` 与房间名，消除到下次 5s 同步前的空窗。
    pub fn refresh_notify_flags(&self, targets: &[RoomAlertTarget]) {
        let Ok(mut active) = self.active.lock() else {
            return;
        };
        let desired: HashMap<String, &RoomAlertTarget> = targets
            .iter()
            .map(|target| (target.key(), target))
            .collect();
        for (key, current) in active.iter_mut() {
            if let Some(next) = desired.get(key) {
                current.notify_message = next.notify_message;
                if !next.channel_name.is_empty() {
                    current.channel_name = next.channel_name.clone();
                }
            } else {
                current.notify_message = false;
            }
        }
    }

    /// 缺少房间名时按需补查一次（1.2s 超时 + 5 分钟冷却），查到即回填未读缓存和活跃目标。
    async fn resolve_channel_name(
        &self,
        ctx: &BridgeContext,
        target: &RoomAlertTarget,
    ) -> Option<String> {
        let existing = target.channel_name.trim();
        if !existing.is_empty() {
            return Some(existing.to_string());
        }
        if let Some(cached) = ctx
            .room_cache()
            .cached_channel_name(&target.server_id, &target.channel_id)
        {
            self.remember_resolved_channel_name(ctx, target, &cached);
            return Some(cached);
        }
        let now = now_secs();
        {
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
        let generation = ctx.pocket().session_generation();
        let lookup = async {
            if let Ok(detail) =
                crate::room::server_detail(ctx.room_cache(), ctx.pocket(), &target.server_id, false)
                    .await
            {
                if ctx.pocket().session_generation() != generation {
                    return None;
                }
                ctx.unread()
                    .remember_server_channel_names(&detail.server_id, &detail.channels);
                if let Some(name) = detail
                    .channels
                    .iter()
                    .find(|channel| channel.channel_id == target.channel_id)
                    .map(|channel| channel.channel_name.trim())
                    .filter(|name| !name.is_empty())
                {
                    return Some(name.to_string());
                }
            }
            let Ok(crate::room::RoomChannelState::Ok { meta, .. }) =
                crate::room::inspect_room_channel(
                    ctx.room_cache(),
                    ctx.pocket(),
                    &target.channel_id,
                    false,
                )
                .await
            else {
                return None;
            };
            if ctx.pocket().session_generation() != generation {
                return None;
            }
            let matched_channel = meta
                .get("channelId")
                .and_then(Value::as_str)
                .is_none_or(|id| id.is_empty() || id == target.channel_id);
            let matched_server = meta
                .get("serverId")
                .and_then(Value::as_str)
                .is_none_or(|id| id.is_empty() || id == target.server_id);
            let matched_owner = meta
                .get("ownerId")
                .and_then(Value::as_i64)
                .is_none_or(|id| id <= 0 || id == target.user_id);
            if !matched_channel || !matched_server || !matched_owner {
                return None;
            }
            meta.get("channelName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
        };
        let resolved =
            tokio::time::timeout(Duration::from_millis(ROOM_NAME_LOOKUP_TIMEOUT_MS), lookup)
                .await
                .ok()
                .flatten();
        if let Some(name) = &resolved {
            self.remember_resolved_channel_name(ctx, target, name);
        }
        resolved
    }

    fn remember_resolved_channel_name(
        &self,
        ctx: &BridgeContext,
        target: &RoomAlertTarget,
        name: &str,
    ) {
        let name = name.trim();
        if name.is_empty() {
            return;
        }
        ctx.unread()
            .remember_channel_name(&target.server_id, &target.channel_id, name);
        if let Ok(mut active) = self.active.lock()
            && let Some(current) = active.get_mut(&target.key())
            && current.channel_id == target.channel_id
        {
            current.channel_name = name.to_string();
        }
    }

    /// 后台推送入口：音量/房主/类型过滤后才弹通知。
    /// 远端 QChat 已在每条推送前统一复核 room/info 权限，这里不再重复 inspect；
    /// 仍复核 active 与提醒偏好，覆盖等待期间关提醒/切号/换房。
    fn deliver(self: &Arc<Self>, app: &AppHandle, batch: PocketRoomBatch) {
        let PocketRoomBatch::Message { message } = batch else {
            return;
        };
        let Some(mut target) = self.active_channel(&message.server_id, &message.channel_id) else {
            return;
        };
        let Some(owner_id) = owner_user_id(&message.ext, &message.from_account) else {
            return;
        };
        if owner_id != target.user_id {
            return;
        }
        let mut db_name = None;
        // 实时未读：QChat 推送直接进入主进程未读状态机并去重，不再靠每条消息拉起整轮 HTTP 扫描。
        if let Some(ctx) = app.try_state::<BridgeContext>() {
            let still_tracked = ctx.unread().push_targets().iter().any(|current| {
                current.key() == target.key()
                    && current.server_id == target.server_id
                    && current.channel_id == target.channel_id
            });
            if still_tracked {
                match ctx.unread().record_push_message(
                    &message.channel_id,
                    owner_id,
                    &message.msg_id_server,
                    &message.msg_id_client,
                    message.time,
                ) {
                    PushRecordOutcome::Counted => self.schedule_unread_publish(app),
                    PushRecordOutcome::Buffered => self.schedule_viewing_flush(app),
                    PushRecordOutcome::Ignored => {}
                }
            }
            db_name = ctx
                .database_slot()
                .with(|db| db.member_display_name(target.user_id));
            if target.channel_name.trim().is_empty()
                && let Some(cached) = ctx
                    .room_cache()
                    .cached_channel_name(&target.server_id, &target.channel_id)
            {
                target.channel_name = cached;
            }
        }
        if !target.notify_message {
            return;
        }
        // 复用未读链路的 120 秒新鲜度过滤，避免重连补投的旧消息再次弹窗。
        if crate::unread::normalize_fresh_timestamp(message.time, now_millis()).is_none() {
            return;
        }
        let Some((mut title, body)) =
            alert_content_with_name(&target, &message, db_name.as_deref())
        else {
            log_line(&format!(
                "[room-alerts] 房主消息未命中发言类型，跳过通知: channel={} type={}",
                target.channel_id, message.msg_type
            ));
            return;
        };
        let member_name = resolve_member_name(target.user_id, db_name.as_deref(), &message);
        let msg_id = if message.msg_id_server.is_empty() {
            message.msg_id_client.clone()
        } else {
            message.msg_id_server.clone()
        };
        if !msg_id.is_empty() {
            let Ok(mut seen) = self.seen.lock() else {
                return;
            };
            if !seen.insert(msg_id) {
                return;
            }
        }
        // 主窗聚焦时不弹系统通知；未读与预览仍由主进程检测链路更新。
        if app
            .get_webview_window("main")
            .is_some_and(|window| window.is_focused().unwrap_or(false))
        {
            log_line(&format!(
                "[room-alerts] 主窗口前台聚焦，静默跳过系统通知: channel={} title={}",
                target.channel_id, title
            ));
            return;
        }
        let runtime = Arc::clone(self);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let Some(ctx) = app.try_state::<BridgeContext>() else {
                return;
            };
            if target.channel_name.trim().is_empty()
                && let Some(room_name) = runtime.resolve_channel_name(&ctx, &target).await
            {
                target.channel_name = room_name;
                title = format_alert_title(&member_name, &target.channel_name, target.kind);
            }
            // 等待期间用户可能关提醒、切号或回到前台。
            if !runtime.target_is_active(&target)
                || !ctx.unread().alert_targets().iter().any(|current| {
                    current.key() == target.key()
                        && current.server_id == target.server_id
                        && current.channel_id == target.channel_id
                })
            {
                return;
            }
            if app
                .get_webview_window("main")
                .is_some_and(|window| window.is_focused().unwrap_or(false))
            {
                log_line(&format!(
                    "[room-alerts] 主窗口已回前台，取消投递: channel={} title={}",
                    target.channel_id, title
                ));
                return;
            }
            runtime.schedule_room_notice(&app, target, title, body);
        });
    }

    /// 连续推送只合并一次未读快照广播；落盘由未读状态机按消息完成。
    fn schedule_unread_publish(self: &Arc<Self>, app: &AppHandle) {
        if self.unread_publish_pending.swap(true, Ordering::AcqRel) {
            return;
        }
        let runtime = Arc::clone(self);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            runtime
                .unread_publish_pending
                .store(false, Ordering::Release);
            if let Some(ctx) = app.try_state::<BridgeContext>() {
                ctx.publish_unread();
            }
        });
    }

    /// 观看中的推送暂存 2 秒；连续消息顺延窗口，超时仍未贴底确认才落入未读。
    fn schedule_viewing_flush(self: &Arc<Self>, app: &AppHandle) {
        let sequence = self.viewing_flush_seq.fetch_add(1, Ordering::AcqRel) + 1;
        let runtime = Arc::clone(self);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if runtime.viewing_flush_seq.load(Ordering::Acquire) != sequence {
                return;
            }
            if let Some(ctx) = app.try_state::<BridgeContext>()
                && ctx.unread().flush_viewing()
            {
                ctx.publish_unread();
            }
        });
    }

    /// 同一频道 350ms 内的连续发言合并为一条通知，标题追加本轮条数。
    fn schedule_room_notice(
        self: &Arc<Self>,
        app: &AppHandle,
        target: RoomAlertTarget,
        title: String,
        body: String,
    ) {
        let generation = self.notice_seq.fetch_add(1, Ordering::Relaxed);
        let key = target.key();
        {
            let Ok(mut pending) = self.pending_room.lock() else {
                return;
            };
            let entry = pending
                .entry(key.clone())
                .or_insert_with(|| PendingRoomNotice {
                    target: target.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    count: 0,
                    generation,
                });
            entry.title = title;
            entry.body = body;
            entry.count = entry.count.saturating_add(1);
            entry.generation = generation;
        }
        let runtime = Arc::clone(self);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            let notice = {
                let Ok(mut pending) = runtime.pending_room.lock() else {
                    return;
                };
                let Some(current) = pending.get(&key) else {
                    return;
                };
                if current.generation != generation {
                    return;
                }
                pending.remove(&key)
            };
            if let Some(notice) = notice {
                runtime.show_room_notice(&app, notice);
            }
        });
    }

    fn show_room_notice(self: &Arc<Self>, app: &AppHandle, notice: PendingRoomNotice) {
        let notification_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut pending) = self.pending.lock() {
            insert_bounded_pending(&mut pending, notification_id, notice.target);
        }
        let title = room_notice_title(&notice.title, notice.count);
        match app
            .notification()
            .builder()
            .id(notification_id)
            .title(&title)
            .body(&notice.body)
            .show()
        {
            Ok(()) => {
                log_line(&format!(
                    "[room-alerts] 系统通知已发出: id={} title={}",
                    notification_id, title
                ));
            }
            Err(err) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&notification_id);
                }
                log_line(&format!("[room-alerts] 发送系统通知失败: {err}"));
            }
        }
    }

    /// 点击通知时取回并消费发送时登记的目标；同一条通知只路由一次。
    pub fn take_pending(&self, notification_id: i32) -> Option<RoomAlertTarget> {
        self.pending
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(&notification_id))
    }

    fn take_pending_live(&self, notification_id: i32) -> Option<LiveAlertInfo> {
        self.pending_live
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(&notification_id))
    }
}

/// 注册系统通知点击处理。只在主窗口进程的 setup 里调用一次。
pub fn install_click_handler(app: &AppHandle) {
    let handle = app.clone();
    if let Err(err) = app.notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        let Some(notification) = action.notification() else {
            return;
        };
        let Some(context) = handle.try_state::<BridgeContext>() else {
            return;
        };
        let generation = context.pocket().session_generation();
        let alerts = context.room_alerts();
        let room_target = alerts.take_pending(notification.id());
        let live_target = if room_target.is_none() {
            alerts.take_pending_live(notification.id())
        } else {
            None
        };
        if room_target.is_none() && live_target.is_none() {
            return;
        }
        crate::windows::show_main_window(&handle);
        if let Some(target) = room_target {
            let route_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let kind = if target.kind == "small" {
                    let state = match route_handle.try_state::<BridgeContext>() {
                        Some(context) => {
                            crate::room::inspect_room_channel(
                                context.room_cache(),
                                context.pocket(),
                                &target.channel_id,
                                true,
                            )
                            .await
                        }
                        None => return,
                    };
                    if route_handle
                        .try_state::<BridgeContext>()
                        .is_none_or(|context| context.pocket().session_generation() != generation)
                    {
                        return;
                    }
                    state.as_ref().map(small_click_target).unwrap_or("room")
                } else {
                    "room"
                };
                let _ = route_handle.emit_to(
                    "main",
                    "roomAlertOpen",
                    serde_json::json!({
                        "userId": target.user_id,
                        "kind": kind,
                    }),
                );
            });
        } else if let Some(live) = live_target {
            let _ = handle.emit_to(
                "main",
                "liveAlertOpen",
                serde_json::json!({
                    "userId": live.user_id,
                    "liveId": live.live_id,
                    "nickname": live.nickname,
                    "title": live.title,
                    "startTime": live.start_time,
                    "liveType": live.live_type,
                }),
            );
        }
    }) {
        log_line(&format!("[room-alerts] 注册通知点击处理失败: {err}"));
    }
}

/// 点击小房间通知前强制复核：房间已关闭、被门禁重新拦住或临时失败时退回大房间。
fn small_click_target(state: &crate::room::RoomChannelState) -> &'static str {
    match state {
        crate::room::RoomChannelState::Ok { closed: false, .. } => "small",
        _ => "room",
    }
}

fn json_object(raw: &str) -> Option<Value> {
    serde_json::from_str::<Value>(raw).ok()
}

fn room_notice_title(title: &str, count: u32) -> String {
    if count > 1 {
        format!("{title}（{count}）")
    } else {
        title.to_string()
    }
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

fn resolve_member_name(
    user_id: i64,
    db_name: Option<&str>,
    message: &crate::nim_qchat::QChatRawMessage,
) -> String {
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

/// 只提醒目标房主本人发送的允许类型；分享、系统消息、礼物等不弹通知。
fn alert_content_with_name(
    target: &RoomAlertTarget,
    message: &crate::nim_qchat::QChatRawMessage,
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

#[cfg(test)]
fn alert_content(
    target: &RoomAlertTarget,
    message: &crate::nim_qchat::QChatRawMessage,
) -> Option<(String, String)> {
    alert_content_with_name(target, message, None)
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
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

fn insert_bounded_pending<T>(map: &mut HashMap<i32, T>, id: i32, value: T) {
    map.insert(id, value);
    while map.len() > MAX_PENDING_NOTICES {
        let Some(oldest) = map.keys().copied().min() else {
            break;
        };
        map.remove(&oldest);
    }
}

fn show_live_notification(app: &AppHandle, runtime: &RoomAlertRuntime, live: LiveAlertInfo) {
    let notification_id = runtime.next_id.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut pending) = runtime.pending_live.lock() {
        insert_bounded_pending(&mut pending, notification_id, live.clone());
    }
    let title = if live.title.trim().is_empty() {
        format!("{}开播了", live.nickname)
    } else {
        format!("{}开播了：{}", live.nickname, live.title.trim())
    };
    if let Err(err) = app
        .notification()
        .builder()
        .id(notification_id)
        .title(title)
        .body("点击进入直播间")
        .show()
    {
        if let Ok(mut pending) = runtime.pending_live.lock() {
            pending.remove(&notification_id);
        }
        log_line(&format!("[room-alerts] 发送开播通知失败: {err}"));
    }
}

/// 一条直播列表项是否值得发开播通知；时间统一成毫秒并只接受 120 秒内的新场次。
fn live_alert_from_item(item: &Value, now: i64) -> Option<LiveAlertInfo> {
    if numeric_field(item, "liveMode") != 0 {
        return None;
    }
    let user_id = item
        .get("userInfo")
        .and_then(|user| user.get("userId"))
        .map(|value| {
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
                .unwrap_or(0)
        })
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

/// 轮询全站直播列表，只对首次基线之后新出现的场次发开播通知。
pub async fn sync_live(ctx: &BridgeContext) {
    let generation = ctx.pocket().session_generation();
    let runtime = ctx.room_alerts();
    let users: HashSet<i64> = ctx.unread().live_alert_user_ids().into_iter().collect();
    if users.is_empty() {
        return;
    }
    let now = now_millis();
    {
        let Ok(mut last) = runtime.last_live_check.lock() else {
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
        let envelope = match ctx
            .pocket()
            .post_room(
                crate::pocket::LIVE_LIST_URL,
                &serde_json::json!({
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
            Ok(Some(envelope)) if envelope.success != Some(false) => envelope,
            Ok(_) => return,
            Err(err) => {
                log_line(&format!("[room-alerts] 直播列表查询失败: {err}"));
                return;
            }
        };
        if ctx.pocket().session_generation() != generation {
            return;
        }
        let content = envelope.content.unwrap_or_else(|| serde_json::json!({}));
        if let Some(page) = content.get("liveList").and_then(Value::as_array) {
            items.extend(page.iter().cloned());
        }
        next = content
            .get("next")
            .and_then(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| value.as_i64().map(|id| id.to_string()))
            })
            .unwrap_or_default();
        if next.is_empty() || next == "0" {
            break;
        }
    }

    let seeding = {
        let Ok(mut seeded) = runtime.live_seeded.lock() else {
            return;
        };
        let seeding = !*seeded;
        *seeded = true;
        seeding
    };
    // 直播列表最多拉 5 页，请求期间用户可能已关掉某成员开播提醒，重新读取最新偏好集合。
    let current_users: HashSet<i64> = ctx.unread().live_alert_user_ids().into_iter().collect();
    let mut notifications = Vec::new();
    let mut current_keys = HashSet::with_capacity(items.len());
    let Ok(mut seen) = runtime.seen_lives.lock() else {
        return;
    };
    for item in items {
        let user_id = item
            .get("userInfo")
            .and_then(|user| user.get("userId"))
            .map(|value| {
                value
                    .as_i64()
                    .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
                    .unwrap_or(0)
            })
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
    drop(seen);
    let Ok(app) = ctx.app_handle() else {
        return;
    };
    for live in notifications {
        show_live_notification(&app, &runtime, live);
    }
}

/// 提醒偏好变更后立刻异步触发一次后台同步，不等 5 秒轮询。
pub fn trigger_sync(ctx: &BridgeContext) {
    let Ok(app) = ctx.app_handle() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        if let Some(context) = app.try_state::<BridgeContext>() {
            sync(&context).await;
        }
    });
}

/// 开发期测试通知：绕过前台聚焦静默直接投递一条系统通知，点击可跳回目标房间。
pub fn send_test_notification(
    ctx: &BridgeContext,
    user_id: i64,
    kind: &str,
    name: &str,
) -> Result<(), String> {
    let app = ctx.app_handle()?;
    let runtime = ctx.room_alerts();
    let kind_static: &'static str = if kind == "small" { "small" } else { "room" };
    let matched_target = ctx
        .unread()
        .push_targets()
        .into_iter()
        .find(|target| target.user_id == user_id && target.kind == kind_static);
    let channel_id = if let Some(target) = &matched_target {
        target.channel_id.clone()
    } else if kind_static == "small" {
        ctx.unread()
            .small_alert_channel(user_id)
            .map(|(_, id)| id)
            .unwrap_or_default()
    } else {
        String::new()
    };
    let display_name = if !name.trim().is_empty() {
        name.trim().to_string()
    } else {
        ctx.database_slot()
            .with(|db| db.member_display_name(user_id))
            .unwrap_or_else(|| format!("成员 {user_id}"))
    };
    let room_name = matched_target
        .as_ref()
        .map(|target| target.channel_name.trim().to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| {
            matched_target.as_ref().and_then(|target| {
                ctx.room_cache()
                    .cached_channel_name(&target.server_id, &target.channel_id)
            })
        })
        .unwrap_or_default();
    let room_label = if !room_name.is_empty() {
        room_name
    } else if kind_static == "small" {
        "小房间".to_string()
    } else {
        "大房间".to_string()
    };
    let title = format!("【测试】{display_name} · {room_label}");
    let body = "这是一条测试通知，房间消息和开播提醒会在这里显示。".to_string();
    let notification_id = runtime.next_id.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut pending) = runtime.pending.lock() {
        insert_bounded_pending(
            &mut pending,
            notification_id,
            RoomAlertTarget {
                user_id,
                kind: kind_static,
                server_id: String::new(),
                channel_id,
                channel_name: room_label,
                notify_message: true,
            },
        );
    }
    match app
        .notification()
        .builder()
        .id(notification_id)
        .title(&title)
        .body(&body)
        .show()
    {
        Ok(()) => {
            log_line(&format!(
                "[room-alerts] 测试通知已发出: id={} title={}",
                notification_id, title
            ));
            Ok(())
        }
        Err(err) => {
            if let Ok(mut pending) = runtime.pending.lock() {
                pending.remove(&notification_id);
            }
            log_line(&format!("[room-alerts] 发送测试通知失败: {err}"));
            Err(format!("发送测试通知失败: {err}"))
        }
    }
}

/// 由后台定时器调用：确保所有追踪频道都有后台订阅（推送未读 + 已开启提醒），并退订失效频道。
pub async fn sync(ctx: &BridgeContext) {
    sync_live(ctx).await;
    let generation = ctx.pocket().session_generation();
    let runtime = ctx.room_alerts();
    let targets = ctx.unread().push_targets();
    let desired: HashMap<String, RoomAlertTarget> = targets
        .iter()
        .cloned()
        .map(|target| (target.key(), target))
        .collect();

    let stale: Vec<(String, RoomAlertTarget)> = {
        let Ok(active) = runtime.active.lock() else {
            return;
        };
        active
            .iter()
            .filter(|(key, target)| {
                desired.get(*key).is_none_or(|next| {
                    next.server_id != target.server_id || next.channel_id != target.channel_id
                })
            })
            .map(|(key, target)| (key.clone(), target.clone()))
            .collect()
    };
    for (_, target) in stale {
        revoke_target_connection(&runtime, ctx, &target).await;
    }
    if targets.is_empty() || ctx.pocket().active_account_id().is_empty() {
        return;
    }
    // 单连接 100 个频道：后台最多占 95 个，给前台进房/切房留 5 个名额。
    // 先筛选真正需要新建/重建订阅的目标；全部健康在线时直接返回，不再每 5 秒请求一次 IM 凭据。
    let now = now_secs();
    let mut started = 0usize;
    let mut needs_enter = Vec::new();
    for target in targets {
        if started >= BACKGROUND_LIMIT {
            break;
        }
        if runtime
            .retry_after
            .lock()
            .ok()
            .and_then(|map| map.get(&target.key()).map(|(_, retry_at)| *retry_at > now))
            .unwrap_or(false)
        {
            continue;
        }
        started += 1;
        if target.server_id.is_empty() || target.channel_id.is_empty() {
            continue;
        }
        // 已在线且非只读订阅仍有效：只刷新内存目标，不重复 enter/attach。
        if runtime.target_is_active(&target)
            && ctx.room_qchat().has_subscription(
                &target.server_id,
                &target.channel_id,
                BACKGROUND_SUBSCRIBER,
                Some(false),
            )
        {
            if let Ok(mut active) = runtime.active.lock() {
                active.insert(target.key(), target);
            }
            continue;
        }
        needs_enter.push(target);
    }
    if needs_enter.is_empty() {
        return;
    }
    let credentials = match ctx.pocket().im_credentials().await {
        Ok(pair) => Some(pair),
        Err(err) => {
            log_line(&format!("[room-alerts] 获取 IM 凭据失败: {err}"));
            return;
        }
    };
    if ctx.pocket().session_generation() != generation {
        return;
    }
    let profile = ctx.pocket().auth_state().client_profile;
    let device_id = ctx.device_id().to_string();
    let app = match ctx.app_handle() {
        Ok(app) => app,
        Err(_) => return,
    };
    let http = match crate::net::new_nim_client() {
        Ok(client) => client,
        Err(err) => {
            log_line(&format!("[room-alerts] 创建 QChat 客户端失败: {err}"));
            return;
        }
    };
    for target in needs_enter {
        if ctx.pocket().session_generation() != generation {
            return;
        }
        let runtime_for_push = Arc::clone(&runtime);
        let app_for_push = app.clone();
        let result = ctx
            .room_qchat()
            .enter(
                &target.server_id,
                &target.channel_id,
                BACKGROUND_SUBSCRIBER,
                credentials.clone(),
                &profile,
                &device_id,
                false,
                false,
                false,
                http.clone(),
                move |batch| runtime_for_push.deliver(&app_for_push, batch),
            )
            .await;
        if ctx.pocket().session_generation() != generation {
            return;
        }
        match result {
            Ok(result) if result.ok => {
                let key = target.key();
                if let Ok(mut active) = runtime.active.lock() {
                    active.insert(key.clone(), target);
                }
                if let Ok(mut retry_after) = runtime.retry_after.lock() {
                    retry_after.remove(&key);
                }
            }
            Ok(result) => {
                log_line(&format!(
                    "[room-alerts] 后台订阅未成功: {} {}",
                    target.channel_id,
                    result.message.unwrap_or_default()
                ));
                schedule_retry(&runtime, &target, now);
            }
            Err(err) => {
                log_line(&format!(
                    "[room-alerts] 后台订阅失败: {} {err}",
                    target.channel_id
                ));
                schedule_retry(&runtime, &target, now);
            }
        }
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn cancel_pending_room(runtime: &RoomAlertRuntime, key: &str) {
    if let Ok(mut pending) = runtime.pending_room.lock() {
        pending.remove(key);
    }
}

async fn revoke_target_connection(
    runtime: &RoomAlertRuntime,
    ctx: &BridgeContext,
    target: &RoomAlertTarget,
) {
    let key = target.key();
    ctx.room_qchat()
        .leave(&target.server_id, &target.channel_id, BACKGROUND_SUBSCRIBER)
        .await;
    // 订阅已撤销：还在 350ms 合并窗口里的通知也必须作废，不能等定时器到点再弹旧房间消息。
    cancel_pending_room(runtime, &key);
    if let Ok(mut active) = runtime.active.lock() {
        active.remove(&key);
    }
    if let Ok(mut retry_after) = runtime.retry_after.lock() {
        retry_after.remove(&key);
    }
}

fn schedule_retry(runtime: &RoomAlertRuntime, target: &RoomAlertTarget, now: i64) {
    let Ok(mut retry_after) = runtime.retry_after.lock() else {
        return;
    };
    let failures = retry_after
        .get(&target.key())
        .map(|(failures, _)| failures.saturating_add(1))
        .unwrap_or(1);
    let multiplier = 1i64 << (failures.saturating_sub(1).min(3));
    let delay = FAILURE_RETRY_SECS
        .saturating_mul(multiplier)
        .min(FAILURE_RETRY_MAX_SECS);
    retry_after.insert(target.key(), (failures, now + delay));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nim_qchat::QChatRawMessage;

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
        let text = alert_content(&target("room"), &message(0, " 你好 ", ext, ""));
        assert_eq!(
            text.unwrap(),
            ("成员甲 · 大房间".to_string(), "你好".to_string())
        );

        let other = alert_content(
            &target("room"),
            &message(0, "你好", r#"{"user":{"userId":8}}"#, ""),
        );
        assert!(other.is_none());
        let share = alert_content(
            &target("room"),
            &message(100, "", ext, r#"{"messageType":"SHARE_LIVE"}"#),
        );
        assert!(share.is_none());
        let image = alert_content(
            &target("small"),
            &message(100, "", ext, r#"{"messageType":"IMAGE"}"#),
        );
        assert_eq!(
            image.unwrap(),
            ("成员甲 · 小房间".to_string(), "[图片]".to_string())
        );
        let mut named = target("room");
        named.channel_name = "测试房间".to_string();
        let titled = alert_content(&named, &message(0, "你好", ext, ""));
        assert_eq!(
            titled.unwrap(),
            ("成员甲 · 测试房间".to_string(), "你好".to_string())
        );

        // 原生媒体消息（msg_type = 1/2/3）不带 attachment.messageType，也必须触发通知
        assert_eq!(
            alert_content(
                &target("room"),
                &message(1, "", ext, r#"{"url":"https://img"}"#)
            )
            .unwrap(),
            ("成员甲 · 大房间".to_string(), "[图片]".to_string())
        );
        assert_eq!(
            alert_content(&target("room"), &message(2, "", ext, "")).unwrap(),
            ("成员甲 · 大房间".to_string(), "[语音]".to_string())
        );
        assert_eq!(
            alert_content(&target("room"), &message(3, "", ext, "")).unwrap(),
            ("成员甲 · 大房间".to_string(), "[视频]".to_string())
        );

        // 自定义消息类型大小写兼容 & from_account 回退
        let mut fallback = message(100, "", "{}", r#"{"messageType":"reply"}"#);
        fallback.from_account = "7".to_string();
        assert_eq!(
            alert_content(&target("room"), &fallback).unwrap(),
            ("成员甲 · 大房间".to_string(), "[回复]".to_string())
        );

        // from_nick 为空时从 ext.user.nickName 提取昵称，不再退回「成员 id」
        let mut empty_nick = message(
            0,
            "晚安",
            r#"{"user":{"userId":7,"nickName":"SNH48-陈琳"}}"#,
            "",
        );
        empty_nick.from_nick.clear();
        assert_eq!(
            alert_content(&named, &empty_nick).unwrap(),
            ("SNH48-陈琳 · 测试房间".to_string(), "晚安".to_string())
        );

        // 本地成员库实名优先于 QChat 昵称
        assert_eq!(
            alert_content_with_name(&named, &empty_nick, Some("陈琳")).unwrap(),
            ("陈琳 · 测试房间".to_string(), "晚安".to_string())
        );

        // 全部来源都缺失时才回退「成员 id」
        let mut no_name = message(0, "你好", ext, "");
        no_name.from_nick.clear();
        assert_eq!(
            alert_content(&target("room"), &no_name).unwrap(),
            ("成员 7 · 大房间".to_string(), "你好".to_string())
        );
    }

    #[test]
    fn pending_notification_target_is_consumed_once() {
        let runtime = RoomAlertRuntime::default();
        runtime.pending.lock().unwrap().insert(42, target("small"));
        let clicked = runtime.take_pending(42).unwrap();
        assert_eq!(clicked.user_id, 7);
        assert_eq!(clicked.kind, "small");
        assert!(runtime.take_pending(42).is_none());
    }

    #[test]
    fn failed_background_subscription_backs_off() {
        let runtime = RoomAlertRuntime::default();
        let target = target("room");
        schedule_retry(&runtime, &target, 1000);
        let first = runtime
            .retry_after
            .lock()
            .unwrap()
            .get(&target.key())
            .cloned()
            .unwrap();
        assert_eq!(first.0, 1);
        assert_eq!(first.1, 1000 + FAILURE_RETRY_SECS);
        schedule_retry(&runtime, &target, 2000);
        let second = runtime
            .retry_after
            .lock()
            .unwrap()
            .get(&target.key())
            .cloned()
            .unwrap();
        assert_eq!(second.0, 2);
        assert_eq!(second.1, 2000 + FAILURE_RETRY_SECS * 2);
    }

    #[test]
    fn only_the_current_active_target_can_receive_a_verified_push() {
        let runtime = RoomAlertRuntime::default();
        let target = target("room");
        runtime
            .active
            .lock()
            .unwrap()
            .insert(target.key(), target.clone());
        assert!(runtime.target_is_active(&target));
        let mut changed = target.clone();
        changed.channel_id = "c2".to_string();
        assert!(!runtime.target_is_active(&changed));
        runtime.active.lock().unwrap().remove(&target.key());
        assert!(!runtime.target_is_active(&target));
    }

    #[test]
    fn small_click_falls_back_when_gate_or_close_reappears() {
        use crate::room::{RoomChannelState, RoomGate, RoomGateKind};

        let ok = |closed| RoomChannelState::Ok {
            meta: serde_json::json!({}),
            permission: serde_json::json!({}),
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
                question: Value::Null,
            }),
            "room"
        );
        assert_eq!(
            small_click_target(&RoomChannelState::Missing {
                message: String::new(),
            }),
            "room"
        );
    }

    #[test]
    fn live_alert_requires_fresh_real_live() {
        let now = 1_700_000_000_000i64;
        let fresh = serde_json::json!({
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

        let old = serde_json::json!({
            "liveId": "43", "ctime": now - LIVE_FRESH_MS - 1, "liveMode": 0,
            "userInfo": { "userId": "63" }
        });
        assert!(live_alert_from_item(&old, now).is_none());
        let replay = serde_json::json!({
            "liveId": "44", "ctime": now, "liveMode": 1,
            "userInfo": { "userId": "63" }
        });
        assert!(live_alert_from_item(&replay, now).is_none());
    }

    #[test]
    fn merged_notice_title_reports_round_count() {
        assert_eq!(room_notice_title("甲 · 房间", 1), "甲 · 房间");
        assert_eq!(room_notice_title("甲 · 房间", 3), "甲 · 房间（3）");
    }

    #[test]
    fn cancelled_reminder_drops_queued_batch() {
        let runtime = RoomAlertRuntime::default();
        let target = target("room");
        let key = target.key();
        runtime.pending_room.lock().unwrap().insert(
            key.clone(),
            PendingRoomNotice {
                target,
                title: "旧通知".to_string(),
                body: "旧消息".to_string(),
                count: 2,
                generation: 1,
            },
        );
        cancel_pending_room(&runtime, &key);
        assert!(runtime.pending_room.lock().unwrap().get(&key).is_none());
    }
}
