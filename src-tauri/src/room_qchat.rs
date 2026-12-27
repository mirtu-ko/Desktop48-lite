//! 房间 QChat 会话管理（对照 Electron `pocket-room-qchat.ts`）。
//!
//! 与弹幕同一「会话 + 订阅者」模式，但按**账号**持有：同一账号复用一条 QChat 连接，
//! 按频道订阅 / 退订（引用计数）；切房时**先订新房再退旧房**——旧频道若是最后一条订阅，
//! 退了会整条连接销毁，切房体验断裂。
//!
//! **写操作**：发送（`send`）与删除（HTTP）由房间页显式发起；连接仍按需建立——
//! 建连会顶掉同账号的其他在线设备（手机端），由房间页确认后才 `enter`。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::{mpsc, watch};

use crate::app_log::log_line;
use crate::danmaku::nim_identity;
use crate::nim::IM_APP_KEY;
use crate::nim_qchat::{
    NimQChatClient, QChatEvent, QChatOptions, QChatRawMessage, QChatSendInput, QChatSendResult,
    is_fatal_auth_error,
};
use crate::nim_session::SessionError;
use crate::pocket::PocketAccount;
use crate::room::{RoomCache, RoomChannelState, RoomGateKind, inspect_room_channel};

/// 房间批次（与 `ipc-contract.d.ts` 的 `PocketRoomBatch` 同形）。
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PocketRoomBatch {
    Status {
        status: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Message {
        message: Box<QChatRawMessage>,
    },
    /// 主进程无法确认当前推送权限（网络 / 未知业务异常）：只让普通订阅窗口先复核权限再 HTTP 补拉，
    /// 不携带任何消息内容。
    #[serde(rename = "sync-needed")]
    SyncNeeded {
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(rename = "channelId")]
        channel_id: String,
    },
}

/// 调用窗口在一次复核后必须仍然持有的订阅身份：会话 / 频道条目世代 + 当前连接 + 订阅模式。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SubscriptionToken {
    session_generation: u64,
    channel_generation: u64,
    connection: u64,
    read_only: bool,
}

#[derive(Clone)]
struct Subscriber {
    label: String,
    read_only: bool,
}

struct ChannelState {
    server_id: String,
    channel_id: String,
    /// 频道条目的世代号：退订后重新登记同 key 会得到新世代，旧在途 enter 据此识别幽灵订阅
    generation: u64,
    /// 订阅该频道的窗口（label + 是否只读预览）
    subscribers: Vec<Subscriber>,
    /// 上次发送成功的时刻（毫秒），0 = 尚未发送
    last_sent_at: u64,
    /// 服务端下发的房间级冷却（毫秒），取自 room/info 的 cdTime
    cooldown_ms: u64,
    /// 同频道并发 enter 共享的在途订阅结果（None = 尚未完成）
    subscribing: Option<watch::Sender<Option<Result<(), String>>>>,
}

type Deliver = Arc<dyn Fn(PocketRoomBatch) + Send + Sync>;
type AuthExpiredHandler = Arc<dyn Fn() + Send + Sync>;
type ConnectErrorCallback = Arc<dyn Fn(&SessionError) + Send + Sync>;

/// 在途建连计数守卫：Drop 时递减。多个并发 enter 共享计数，先失败的那一路不会把
/// 其他仍在建连的尝试抑制位清掉（原布尔标志会被某一路无条件置 false）。
struct EstablishingGuard(Arc<AtomicUsize>);

impl Drop for EstablishingGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

struct RoomSession {
    client: Arc<NimQChatClient>,
    generation: u64,
    channels: HashMap<String, ChannelState>,
    batches: tokio::sync::broadcast::Sender<PocketRoomBatch>,
    /// 窗口 label -> (推送泵, 投递闭包, 是否只读过滤实时消息)
    pumps: HashMap<String, (tokio::task::JoinHandle<()>, Deliver, bool)>,
    relay: tokio::task::JoinHandle<()>,
    /// 在途建连计数（>0 时抑制 QChatEvent::Error 状态推送，与原版 `session.establishing` 同口径）
    establishing: Arc<AtomicUsize>,
    /// 开发调试等临时借用者数量（>0 时即使没有频道订阅也保留连接）
    leases: usize,
    /// 空闲回收定时器（无频道订阅且无借用者时延迟销毁）
    idle_timer: Option<tokio::task::JoinHandle<()>>,
}

impl RoomSession {
    fn attach<F>(&mut self, subscriber: &str, deliver: F, read_only: bool)
    where
        F: Fn(PocketRoomBatch) + Send + Sync + 'static,
    {
        if let Some((pump, _, existing_read_only)) = self.pumps.get(subscriber) {
            if *existing_read_only == read_only {
                return;
            }
            pump.abort();
            self.pumps.remove(subscriber);
        }
        let mut rx = self.batches.subscribe();
        let deliver: Deliver = Arc::new(deliver);
        let pump_deliver = deliver.clone();
        let pump = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(batch) => {
                        if read_only && matches!(&batch, PocketRoomBatch::Message { .. }) {
                            continue;
                        }
                        pump_deliver(batch);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        self.pumps
            .insert(subscriber.to_string(), (pump, deliver, read_only));
    }

    /// 丢弃会话前通知除 `except` 外的订阅窗口（直接调用各自的投递闭包，避免 abort 泵前丢消息）。
    fn notify_except(&self, except: Option<&str>, status: &'static str, message: &str) {
        let mut targets: Vec<&str> = Vec::new();
        for channel in self.channels.values() {
            for subscriber in &channel.subscribers {
                let label = subscriber.label.as_str();
                if except == Some(label) {
                    continue;
                }
                if !targets.contains(&label) {
                    targets.push(label);
                }
            }
        }
        let batch = PocketRoomBatch::Status {
            status,
            message: Some(message.to_string()),
        };
        for label in targets {
            if let Some((_, deliver, _)) = self.pumps.get(label) {
                deliver(batch.clone());
            }
        }
    }

    fn detach_if_unused(&mut self, subscriber: &str) {
        let still_used = self.channels.values().any(|channel| {
            channel
                .subscribers
                .iter()
                .any(|item| item.label == subscriber)
        });
        if !still_used && let Some((pump, _, _)) = self.pumps.remove(subscriber) {
            pump.abort();
        }
    }

    fn shutdown(self) {
        if let Some(timer) = self.idle_timer {
            timer.abort();
        }
        self.client.destroy();
        self.relay.abort();
        for (_, (pump, _, _)) in self.pumps {
            pump.abort();
        }
    }

    /// 在 relay 任务内部（FatalAuthError）关会话：不 abort 自身，仅销毁连接与窗口泵。
    fn shutdown_keep_relay(self) {
        if let Some(timer) = self.idle_timer {
            timer.abort();
        }
        self.client.destroy();
        for (_, (pump, _, _)) in self.pumps {
            pump.abort();
        }
    }
}

#[derive(Default)]
pub struct RoomQChatSessions {
    sessions: Arc<Mutex<HashMap<String, RoomSession>>>,
    next_generation: AtomicU64,
    /// 致命鉴权错误时回调桥层（通常为 `pocket.expire()`），与原版 onFatalAuthError → expireStoredAuth 对齐
    auth_expired: Arc<Mutex<Option<AuthExpiredHandler>>>,
    /// 写前 / 推送前权限复核用的只读依赖（集成测试不注入时跳过复核）。
    room_access: Arc<Mutex<Option<RoomAccess>>>,
}

#[derive(Clone)]
struct RoomAccess {
    cache: Arc<RoomCache>,
    pocket: Arc<PocketAccount>,
}

/// 进房结果（与 `PocketRoomQChatEnterResult` 同形）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EnterResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn key_of(server_id: &str, channel_id: &str) -> String {
    format!("{server_id}:{channel_id}")
}

fn sessions_lock(
    sessions: &Arc<Mutex<HashMap<String, RoomSession>>>,
) -> std::sync::MutexGuard<'_, HashMap<String, RoomSession>> {
    sessions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 实时推送投递前的连接 / 订阅 / 权限三重校验（对应上游 `pushMessage`）。
async fn deliver_pushed_message(
    sessions: &Arc<Mutex<HashMap<String, RoomSession>>>,
    access_slot: &Arc<Mutex<Option<RoomAccess>>>,
    client: &Arc<NimQChatClient>,
    accid: &str,
    session_generation: u64,
    message: QChatRawMessage,
) {
    let key = key_of(&message.server_id, &message.channel_id);
    let (targets, connection, channel_generation) = {
        let guard = sessions_lock(sessions);
        let Some(session) = guard
            .get(accid)
            .filter(|session| session.generation == session_generation)
        else {
            return;
        };
        if !Arc::ptr_eq(&session.client, client) {
            return;
        }
        let Some(channel) = session.channels.get(&key) else {
            return;
        };
        if channel.subscribing.is_some() {
            return;
        }
        let Some(connection) = client.confirmed_connection(&message.server_id, &message.channel_id)
        else {
            return;
        };
        let targets: Vec<String> = channel
            .subscribers
            .iter()
            .filter(|subscriber| !subscriber.read_only)
            .map(|subscriber| subscriber.label.clone())
            .collect();
        if targets.is_empty() {
            return;
        }
        (targets, connection, channel.generation)
    };

    let access = access_slot
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let mut forward = true;
    if let Some(access) = access {
        match inspect_room_channel(&access.cache, &access.pocket, &message.channel_id, false).await
        {
            Ok(RoomChannelState::Ok { permission, .. }) => {
                // room/info 必须确实属于这条消息的频道 / server，避免串台回包放行旧订阅内容。
                let echoed_channel = permission
                    .get("channelId")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let echoed_server = permission
                    .get("serverId")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                if echoed_channel != message.channel_id
                    || (!echoed_server.is_empty() && echoed_server != message.server_id)
                {
                    return;
                }
            }
            Ok(RoomChannelState::Gated { gate, .. }) => {
                // 明确门禁拒绝（暗号 / 鸡腿 / 贡献等）直接丢弃；unknown 只让前端补拉复核。
                if gate.kind != RoomGateKind::Unknown {
                    return;
                }
                forward = false;
            }
            Ok(RoomChannelState::Missing { .. }) => return,
            Err(_) => {
                // 网络异常 / 凭证问题：不携带消息内容，由普通订阅窗口先复核权限再补拉。
                forward = false;
            }
        }
    }

    let guard = sessions_lock(sessions);
    let Some(session) = guard
        .get(accid)
        .filter(|session| session.generation == session_generation)
    else {
        return;
    };
    if !Arc::ptr_eq(&session.client, client)
        || client.confirmed_connection(&message.server_id, &message.channel_id) != Some(connection)
    {
        return;
    }
    let Some(channel) = session.channels.get(&key) else {
        return;
    };
    if channel.generation != channel_generation || channel.subscribing.is_some() {
        return;
    }
    let batch = if forward {
        let _ = channel;
        PocketRoomBatch::Message {
            message: Box::new(message),
        }
    } else {
        PocketRoomBatch::SyncNeeded {
            server_id: message.server_id.clone(),
            channel_id: message.channel_id.clone(),
        }
    };
    for label in targets {
        let still_subscribed = channel
            .subscribers
            .iter()
            .any(|subscriber| subscriber.label == label && !subscriber.read_only);
        if !still_subscribed {
            continue;
        }
        if let Some((_, deliver, _)) = session.pumps.get(&label) {
            deliver(batch.clone());
        }
    }
}

impl RoomQChatSessions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_auth_expired_handler(&self, handler: Arc<dyn Fn() + Send + Sync>) {
        *self
            .auth_expired
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(handler);
    }

    /// 注入写前 / 推送前权限复核依赖（由桥层在装配时调用；单测未注入时跳过复核）。
    pub fn set_room_access(&self, cache: Arc<RoomCache>, pocket: Arc<PocketAccount>) {
        *self
            .room_access
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(RoomAccess { cache, pocket });
    }

    fn expire_auth(&self) {
        let handler = self
            .auth_expired
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(handler) = handler {
            handler();
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, RoomSession>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_generation(&self) -> u64 {
        self.next_generation.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// 新建账号会话（空频道表，尚未建连）。
    fn create_session(
        &self,
        accid: &str,
        token: String,
        profile: &str,
        device_id: &str,
        http: reqwest::Client,
    ) -> RoomSession {
        let (sdk_version, package_name) = nim_identity(profile);
        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let client = Arc::new(NimQChatClient::new(
            QChatOptions {
                app_key: IM_APP_KEY.to_string(),
                account: accid.to_string(),
                token,
                device_id: device_id.to_string(),
                sdk_version,
                package_name: package_name.to_string(),
            },
            http,
            events_tx,
        ));
        let (batches, _) = tokio::sync::broadcast::channel(128);
        let batches_in_relay = batches.clone();
        let client_pump = client.clone();
        let client_in_relay = client.clone();
        let sessions_in_relay = self.sessions.clone();
        let auth_expired_in_relay = self.auth_expired.clone();
        let accid_in_relay = accid.to_string();
        let establishing = Arc::new(AtomicUsize::new(0));
        let establishing_in_relay = establishing.clone();
        let session_generation = self.next_generation();
        let session_generation_in_relay = session_generation;
        let access_in_relay = self.room_access.clone();
        let sessions_for_messages = self.sessions.clone();

        // 事件中继：广播给该账号会话下的全部订阅窗口
        let relay = tokio::spawn(async move {
            while let Some(event) = events_rx.recv().await {
                match event {
                    QChatEvent::Connected => {
                        let _ = batches_in_relay.send(PocketRoomBatch::Status {
                            status: "connected",
                            message: None,
                        });
                    }
                    QChatEvent::Reconnecting { attempt } => {
                        let _ = batches_in_relay.send(PocketRoomBatch::Status {
                            status: "reconnecting",
                            message: Some(format!("第 {attempt} 次重连")),
                        });
                    }
                    QChatEvent::Disconnected { message } => {
                        let _ = batches_in_relay.send(PocketRoomBatch::Status {
                            status: "disconnected",
                            message: Some(message),
                        });
                    }
                    QChatEvent::FatalAuthError { .. } => {
                        let removed = {
                            let mut guard = sessions_in_relay
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            if guard.get(&accid_in_relay).is_some_and(|session| {
                                session.generation == session_generation_in_relay
                            }) {
                                guard.remove(&accid_in_relay)
                            } else {
                                None
                            }
                        };
                        if let Some(session) = removed {
                            session.notify_except(
                                None,
                                "disconnected",
                                "登录已过期，请重新登录口袋48账号",
                            );
                            session.shutdown_keep_relay();
                            let handler = auth_expired_in_relay
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .clone();
                            if let Some(handler) = handler {
                                handler();
                            }
                        }
                        return;
                    }
                    QChatEvent::Error { message } => {
                        log_line(&format!("[pocket-room-qchat] 连接错误: {message}"));
                        if establishing_in_relay.load(Ordering::Relaxed) > 0 {
                            continue;
                        }
                        let status = if client_in_relay.is_connected() {
                            "connected"
                        } else {
                            "disconnected"
                        };
                        let _ = batches_in_relay.send(PocketRoomBatch::Status {
                            status,
                            message: Some(message),
                        });
                    }
                    QChatEvent::Message { message } => {
                        // 实时推送先确认当前连接与订阅，再复核 room/info 访问权限：
                        // 明确拒绝直接丢弃；网络 / 未知异常只通知普通订阅窗口 sync-needed，
                        // 由渲染层确认权限后用 HTTP 补拉，不把可能越权的消息内容交给前端。
                        let sessions = sessions_for_messages.clone();
                        let access = access_in_relay.clone();
                        let client = client_in_relay.clone();
                        let accid = accid_in_relay.clone();
                        tokio::spawn(async move {
                            deliver_pushed_message(
                                &sessions,
                                &access,
                                &client,
                                &accid,
                                session_generation_in_relay,
                                *message,
                            )
                            .await;
                        });
                    }
                }
            }
        });

        // 推送泵：等 QChat 会话就绪后接管 24/11
        client_pump.spawn_pump();

        RoomSession {
            client,
            generation: session_generation,
            channels: HashMap::new(),
            batches,
            pumps: HashMap::new(),
            relay,
            establishing,
            leases: 0,
            idle_timer: None,
        }
    }

    /// 丢弃一个账号会话：通知其他窗口并销毁连接、移出会话表。
    fn discard(&self, accid: &str, except: Option<&str>, message: &str) {
        let removed = self.lock().remove(accid);
        if let Some(session) = removed {
            if !message.is_empty() {
                session.notify_except(except, "disconnected", message);
            }
            session.shutdown();
        }
    }

    /// 进入房间频道：确保会话存在、连接就绪、频道已订阅。
    /// force_reconnect=true：先丢弃该账号旧会话（含半开连接与旧频道订阅）再重建。
    /// prefer_visitor=true：本地关注 / 临时房间按官方客户端口径优先访客订阅（25/9）。
    #[allow(clippy::too_many_arguments)]
    pub async fn enter<F>(
        &self,
        server_id: &str,
        channel_id: &str,
        subscriber: &str,
        credentials: Option<(String, String)>,
        profile: &str,
        device_id: &str,
        force_reconnect: bool,
        prefer_visitor: bool,
        read_only: bool,
        http: reqwest::Client,
        deliver: F,
    ) -> Result<EnterResult, String>
    where
        F: Fn(PocketRoomBatch) + Send + Sync + 'static,
    {
        if server_id.is_empty() || channel_id.is_empty() {
            return Ok(EnterResult {
                ok: false,
                message: Some("缺少房间频道 ID".to_string()),
            });
        }
        let Some((accid, token)) = credentials else {
            return Ok(EnterResult {
                ok: false,
                message: Some("未登录或登录已过期".to_string()),
            });
        };

        if force_reconnect {
            self.discard(&accid, Some(subscriber), "房间连接已重置，请重试");
        }

        let key = key_of(server_id, channel_id);
        let fresh_channel_generation = self.next_generation();

        // 单把锁内完成查重、建会话与登记订阅者，避免并发 enter 产生重复连接（TOCTOU）
        let (
            client,
            session_generation,
            channel_generation,
            subscribe_wait,
            initiator_tx,
            establishing,
            need_connect,
            batches,
        ) = {
            let mut guard = self.lock();
            if let Some(session) = guard.get_mut(&accid) {
                if let Some(timer) = session.idle_timer.take() {
                    timer.abort();
                }
                let session_generation = session.generation;
                let establishing = session.establishing.clone();
                let batches = session.batches.clone();
                let (channel_generation, subscribe_wait, initiator_tx) =
                    if let Some(channel) = session.channels.get_mut(&key) {
                        let channel_generation = channel.generation;
                        if let Some(existing) = channel
                            .subscribers
                            .iter_mut()
                            .find(|item| item.label == subscriber)
                        {
                            existing.read_only = read_only;
                        } else {
                            channel.subscribers.push(Subscriber {
                                label: subscriber.to_string(),
                                read_only,
                            });
                        }
                        let wait = channel.subscribing.as_ref().map(|tx| tx.subscribe());
                        (channel_generation, wait, None)
                    } else {
                        let (tx, _) = watch::channel(None);
                        let channel_generation = fresh_channel_generation;
                        session.channels.insert(
                            key.clone(),
                            ChannelState {
                                server_id: server_id.to_string(),
                                channel_id: channel_id.to_string(),
                                generation: channel_generation,
                                subscribers: vec![Subscriber {
                                    label: subscriber.to_string(),
                                    read_only,
                                }],
                                last_sent_at: 0,
                                cooldown_ms: 0,
                                subscribing: Some(tx.clone()),
                            },
                        );
                        (channel_generation, None, Some(tx))
                    };
                session.attach(subscriber, deliver, read_only);
                let need_connect = !session.client.is_connected() || session.client.is_restoring();
                if need_connect {
                    session.establishing.fetch_add(1, Ordering::Relaxed);
                }
                (
                    session.client.clone(),
                    session_generation,
                    channel_generation,
                    subscribe_wait,
                    initiator_tx,
                    establishing,
                    need_connect,
                    batches,
                )
            } else {
                let mut session = self.create_session(&accid, token, profile, device_id, http);
                let (tx, _) = watch::channel(None);
                session.channels.insert(
                    key.clone(),
                    ChannelState {
                        server_id: server_id.to_string(),
                        channel_id: channel_id.to_string(),
                        generation: fresh_channel_generation,
                        subscribers: vec![Subscriber {
                            label: subscriber.to_string(),
                            read_only,
                        }],
                        last_sent_at: 0,
                        cooldown_ms: 0,
                        subscribing: Some(tx.clone()),
                    },
                );
                session.attach(subscriber, deliver, read_only);
                session.establishing.fetch_add(1, Ordering::Relaxed);
                let client = session.client.clone();
                let session_generation = session.generation;
                let establishing = session.establishing.clone();
                let batches = session.batches.clone();
                guard.insert(accid.clone(), session);
                (
                    client,
                    session_generation,
                    fresh_channel_generation,
                    None,
                    Some(tx),
                    establishing,
                    true,
                    batches,
                )
            }
        };

        if need_connect {
            let _ = batches.send(PocketRoomBatch::Status {
                status: "connecting",
                message: None,
            });
            let result = {
                // 本路只释放自己占用的名额；并发另一路仍在建连时计数仍 >0，错误仍被抑制
                let _guard = need_connect.then(|| EstablishingGuard(establishing.clone()));
                client.connect().await
            };
            if let Err(err) = result {
                let message = err.to_string();
                let fatal = is_fatal_auth_error(&message, err.code);
                let was_current = self.is_session_current(&accid, session_generation);
                if let Some(tx) = &initiator_tx {
                    let _ = tx.send(Some(Err(message.clone())));
                    self.clear_subscribing(
                        &accid,
                        &key,
                        session_generation,
                        channel_generation,
                        tx,
                    );
                }
                self.rollback(
                    &accid,
                    &key,
                    subscriber,
                    session_generation,
                    channel_generation,
                );
                if fatal {
                    if was_current {
                        self.expire_auth();
                        return Ok(EnterResult {
                            ok: false,
                            message: Some("登录已过期，请重新登录口袋48账号".to_string()),
                        });
                    }
                    return Ok(EnterResult {
                        ok: false,
                        message: Some("房间连接已变更，请重试".to_string()),
                    });
                }
                return Ok(EnterResult {
                    ok: false,
                    message: Some(message),
                });
            }
            if !client.is_connected()
                || client.is_restoring()
                || !self.is_registered(
                    &accid,
                    &key,
                    subscriber,
                    session_generation,
                    channel_generation,
                )
            {
                if let Some(tx) = &initiator_tx {
                    let _ = tx.send(Some(Err("房间连接已变更，请重试".to_string())));
                    self.clear_subscribing(
                        &accid,
                        &key,
                        session_generation,
                        channel_generation,
                        tx,
                    );
                }
                self.rollback(
                    &accid,
                    &key,
                    subscriber,
                    session_generation,
                    channel_generation,
                );
                return Ok(EnterResult {
                    ok: false,
                    message: Some("房间连接已变更，请重试".to_string()),
                });
            }
        }

        if let Some(tx) = initiator_tx {
            let result = client
                .subscribe_channel(server_id, channel_id, prefer_visitor)
                .await
                .map_err(|err| err.to_string());
            if let Err(err) = &result {
                log_line(&format!("[pocket-room-qchat] 订阅失败：{key} {err}"));
            }
            let _ = tx.send(Some(result.clone()));
            self.clear_subscribing(&accid, &key, session_generation, channel_generation, &tx);
            if let Err(err) = result {
                self.rollback(
                    &accid,
                    &key,
                    subscriber,
                    session_generation,
                    channel_generation,
                );
                return Ok(EnterResult {
                    ok: false,
                    message: Some(err),
                });
            }
        } else if let Some(mut wait) = subscribe_wait {
            let result = match wait.wait_for(|value| value.is_some()).await {
                Ok(value) => value
                    .clone()
                    .unwrap_or_else(|| Err("房间连接已变更，请重试".to_string())),
                Err(_) => Err("房间连接已变更，请重试".to_string()),
            };
            if let Err(err) = result {
                self.rollback(
                    &accid,
                    &key,
                    subscriber,
                    session_generation,
                    channel_generation,
                );
                return Ok(EnterResult {
                    ok: false,
                    message: Some(err),
                });
            }
        }
        // 订阅在途期间被 leave（退订 / 手动重连）摘除：本次订阅已作废，避免留下幽灵订阅；
        // 若同频道已被新的 enter 重新登记（会话/频道世代不同），不重复退订
        let still_registered = self.is_registered(
            &accid,
            &key,
            subscriber,
            session_generation,
            channel_generation,
        );
        if !still_registered || client.confirmed_connection(server_id, channel_id).is_none() {
            let channel_exists = self
                .lock()
                .get(&accid)
                .is_some_and(|session| session.channels.contains_key(&key));
            if !channel_exists {
                let client = client.clone();
                let server_id = server_id.to_string();
                let channel_id = channel_id.to_string();
                tokio::spawn(async move {
                    client.unsubscribe_channel(&server_id, &channel_id).await;
                });
            }
            return Ok(EnterResult {
                ok: false,
                message: Some("房间连接已变更，请重试".to_string()),
            });
        }
        Ok(EnterResult {
            ok: true,
            message: None,
        })
    }

    fn is_session_current(&self, accid: &str, session_generation: u64) -> bool {
        self.lock()
            .get(accid)
            .is_some_and(|session| session.generation == session_generation)
    }

    /// 借用同账号会话执行临时任务（开发调试直读历史消息等）：
    /// 复用已有连接、无频道订阅时也保留会话；任务结束且无订阅/借用者后按 `idle_destroy_ms` 回收。
    #[allow(clippy::too_many_arguments)]
    pub async fn with_client<T, F, Fut>(
        &self,
        credentials: (String, String),
        profile: &str,
        device_id: &str,
        http: reqwest::Client,
        idle_destroy_ms: u64,
        on_connect_error: Option<ConnectErrorCallback>,
        task: F,
    ) -> Result<T, String>
    where
        F: FnOnce(Arc<NimQChatClient>) -> Fut,
        Fut: std::future::Future<Output = Result<T, String>>,
    {
        let (accid, token) = credentials;
        let (client, session_generation, establishing, need_connect) = {
            let mut guard = self.lock();
            if let Some(session) = guard.get_mut(&accid) {
                if let Some(timer) = session.idle_timer.take() {
                    timer.abort();
                }
                session.leases += 1;
                let need_connect = !session.client.is_connected() || session.client.is_restoring();
                if need_connect {
                    session.establishing.fetch_add(1, Ordering::Relaxed);
                }
                (
                    session.client.clone(),
                    session.generation,
                    session.establishing.clone(),
                    need_connect,
                )
            } else {
                let mut session = self.create_session(&accid, token, profile, device_id, http);
                session.leases = 1;
                session.establishing.fetch_add(1, Ordering::Relaxed);
                let client = session.client.clone();
                let generation = session.generation;
                let establishing = session.establishing.clone();
                guard.insert(accid.clone(), session);
                (client, generation, establishing, true)
            }
        };

        let outcome: Result<T, String> = async {
            if need_connect {
                let result = {
                    let _guard = EstablishingGuard(establishing.clone());
                    client.connect().await
                };
                if let Err(err) = result {
                    if let Some(callback) = &on_connect_error {
                        callback(&err);
                    }
                    return Err(err.to_string());
                }
                if !client.is_connected()
                    || client.is_restoring()
                    || !self.is_session_current(&accid, session_generation)
                {
                    return Err("房间连接已变更，请重试".to_string());
                }
            }
            task(client.clone()).await
        }
        .await;

        self.release_lease(
            &accid,
            session_generation,
            idle_destroy_ms,
            client.is_connected(),
        );
        outcome
    }

    /// 归还借用：无频道订阅且无其他借用者时，按空闲时长延迟销毁会话。
    fn release_lease(&self, accid: &str, generation: u64, idle_destroy_ms: u64, connected: bool) {
        let removed = {
            let mut guard = self.lock();
            let Some(session) = guard.get_mut(accid) else {
                return;
            };
            if session.generation != generation {
                return;
            }
            session.leases = session.leases.saturating_sub(1);
            if session.leases > 0 || !session.channels.is_empty() {
                return;
            }
            if let Some(timer) = session.idle_timer.take() {
                timer.abort();
            }
            if !connected || idle_destroy_ms == 0 {
                guard.remove(accid)
            } else {
                let sessions = self.sessions.clone();
                let accid_owned = accid.to_string();
                let handle = tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(idle_destroy_ms)).await;
                    let removed = {
                        let mut guard = sessions
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.get(&accid_owned).is_some_and(|session| {
                            session.generation == generation
                                && session.channels.is_empty()
                                && session.leases == 0
                        }) {
                            guard.remove(&accid_owned)
                        } else {
                            None
                        }
                    };
                    if let Some(session) = removed {
                        session.shutdown();
                    }
                });
                if let Some(session) = guard.get_mut(accid) {
                    session.idle_timer = Some(handle);
                }
                return;
            }
        };
        if let Some(session) = removed {
            session.shutdown();
        }
    }

    /// 写操作保护：订阅该频道的调用窗口若处于只读预览，拒绝发言 / 删除 / 送礼。
    pub fn assert_write_allowed(&self, channel_id: &str, subscriber: &str) -> Result<(), String> {
        let channel_id = channel_id.trim();
        if channel_id.is_empty() {
            return Err("房间频道 ID 无效".to_string());
        }
        let guard = self.lock();
        for session in guard.values() {
            for channel in session
                .channels
                .values()
                .filter(|channel| channel.channel_id == channel_id)
            {
                if channel
                    .subscribers
                    .iter()
                    .any(|item| item.label == subscriber && item.read_only)
                {
                    return Err("只读预览不允许此操作".to_string());
                }
            }
        }
        Ok(())
    }

    /// 调用窗口在该频道上是否持有当前连接确认有效、且订阅已完成的订阅。
    ///
    /// 返回的 token 同时绑定会话 / 频道条目世代与当前连接，异步复核权限后可用它验证
    /// 等待期间没有切房、退订、重连或切换只读模式。
    pub fn confirmed_subscription(
        &self,
        server_id: &str,
        channel_id: &str,
        subscriber: &str,
        read_only: Option<bool>,
    ) -> Option<SubscriptionToken> {
        let key = key_of(server_id, channel_id);
        let guard = self.lock();
        for session in guard.values() {
            let Some(channel) = session.channels.get(&key) else {
                continue;
            };
            if channel.subscribing.is_some() {
                continue;
            }
            let Some(connection) = session.client.confirmed_connection(server_id, channel_id)
            else {
                continue;
            };
            if let Some(item) = channel.subscribers.iter().find(|item| {
                item.label == subscriber && read_only.is_none_or(|mode| item.read_only == mode)
            }) {
                return Some(SubscriptionToken {
                    session_generation: session.generation,
                    channel_generation: channel.generation,
                    connection,
                    read_only: item.read_only,
                });
            }
        }
        None
    }

    /// 是否存在指定频道订阅；`read_only` 为 Some 时同时校验订阅模式。
    pub fn has_subscription(
        &self,
        server_id: &str,
        channel_id: &str,
        subscriber: &str,
        read_only: Option<bool>,
    ) -> bool {
        self.confirmed_subscription(server_id, channel_id, subscriber, read_only)
            .is_some()
    }

    fn is_registered(
        &self,
        accid: &str,
        key: &str,
        subscriber: &str,
        session_generation: u64,
        channel_generation: u64,
    ) -> bool {
        self.lock().get(accid).is_some_and(|session| {
            session.generation == session_generation
                && session.channels.get(key).is_some_and(|channel| {
                    channel.generation == channel_generation
                        && channel
                            .subscribers
                            .iter()
                            .any(|item| item.label == subscriber)
                })
        })
    }

    fn clear_subscribing(
        &self,
        accid: &str,
        key: &str,
        session_generation: u64,
        channel_generation: u64,
        tx: &watch::Sender<Option<Result<(), String>>>,
    ) {
        let mut guard = self.lock();
        if let Some(session) = guard.get_mut(accid)
            && session.generation == session_generation
            && let Some(channel) = session.channels.get_mut(key)
            && channel.generation == channel_generation
            && channel
                .subscribing
                .as_ref()
                .is_some_and(|current| current.same_channel(tx))
        {
            channel.subscribing = None;
        }
    }

    /// 失败回滚：摘掉本次登记；空频道会话连同连接一并销毁
    /// （连接成功但订阅失败时登录态已建立，留着就是一条顶着手机端下线的空转连接）。
    fn rollback(
        &self,
        accid: &str,
        key: &str,
        subscriber: &str,
        session_generation: u64,
        channel_generation: u64,
    ) {
        let (removed, unsubscribe) = {
            let mut guard = self.lock();
            if !guard
                .get(accid)
                .is_some_and(|session| session.generation == session_generation)
            {
                return;
            }
            let Some(session) = guard.get_mut(accid) else {
                return;
            };
            let client = session.client.clone();
            let mut removed_channel: Option<(String, String)> = None;
            if let Some(channel) = session.channels.get_mut(key)
                && channel.generation == channel_generation
            {
                channel.subscribers.retain(|item| item.label != subscriber);
                if channel.subscribers.is_empty() {
                    removed_channel = Some((channel.server_id.clone(), channel.channel_id.clone()));
                    session.channels.remove(key);
                }
            }
            session.detach_if_unused(subscriber);
            let removed = if session.channels.is_empty() && session.leases == 0 {
                guard.remove(accid)
            } else {
                None
            };
            // 同账号仍有其它频道或临时租约时会话不会销毁：主动退订，避免 NimQChatClient
            // 的订阅表残留本次失败频道的幽灵订阅。
            let unsubscribe = if removed.is_none() {
                removed_channel.map(|(server_id, channel_id)| (client, server_id, channel_id))
            } else {
                None
            };
            (removed, unsubscribe)
        };
        if let Some(session) = removed {
            session.shutdown();
        }
        if let Some((client, server_id, channel_id)) = unsubscribe
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                client.unsubscribe_channel(&server_id, &channel_id).await;
            });
        }
    }

    /// 离开频道：退订；无剩余订阅者时断开连接（切房先订新房再退旧房）。
    pub async fn leave(&self, server_id: &str, channel_id: &str, subscriber: &str) {
        let key = key_of(server_id, channel_id);
        let (client_to_unsub, shutdown_session) = {
            let mut guard = self.lock();
            let target_accid = guard
                .iter()
                .find(|(_, session)| session.channels.contains_key(&key))
                .map(|(accid, _)| accid.clone());
            let Some(accid) = target_accid else {
                return;
            };
            let Some(session) = guard.get_mut(&accid) else {
                return;
            };
            let Some(channel) = session.channels.get_mut(&key) else {
                return;
            };
            channel.subscribers.retain(|item| item.label != subscriber);
            let channel_empty = channel.subscribers.is_empty();
            if channel_empty {
                session.channels.remove(&key);
            }
            session.detach_if_unused(subscriber);
            if !channel_empty {
                return;
            }
            let client = session.client.clone();
            if session.channels.is_empty() && session.leases == 0 {
                log_line(&format!(
                    "[pocket-room-qchat] {accid} 无剩余订阅，连接已断开"
                ));
                (Some(client), guard.remove(&accid))
            } else {
                (Some(client), None)
            }
        };
        if let Some(session) = shutdown_session {
            session.shutdown();
        } else if let Some(client) = client_to_unsub {
            // 退订请求不阻塞 leave：服务端偶发不回退订响应，等待会卡住后续切房的 enter；
            // 请求本身吞掉失败，连接销毁时未完成请求也会随之作废
            let server_id = server_id.to_string();
            let channel_id = channel_id.to_string();
            tokio::spawn(async move {
                client.unsubscribe_channel(&server_id, &channel_id).await;
            });
        }
    }

    /// 窗口销毁兜底：该窗口的所有频道订阅一并退掉，空会话连同连接一并关闭。
    pub fn leave_window(&self, subscriber: &str) {
        let mut to_shutdown: Vec<RoomSession> = Vec::new();
        let mut to_unsub: Vec<(std::sync::Arc<NimQChatClient>, String, String)> = Vec::new();
        {
            let mut guard = self.lock();
            let mut empty_accounts = Vec::new();
            for (accid, session) in guard.iter_mut() {
                let mut empty_keys = Vec::new();
                for (key, channel) in session.channels.iter_mut() {
                    let before = channel.subscribers.len();
                    channel.subscribers.retain(|item| item.label != subscriber);
                    if channel.subscribers.len() != before && channel.subscribers.is_empty() {
                        empty_keys.push((
                            key.clone(),
                            channel.server_id.clone(),
                            channel.channel_id.clone(),
                        ));
                    }
                }
                for (key, server_id, channel_id) in empty_keys {
                    session.channels.remove(&key);
                    to_unsub.push((session.client.clone(), server_id, channel_id));
                }
                session.detach_if_unused(subscriber);
                if session.channels.is_empty() && session.leases == 0 {
                    empty_accounts.push(accid.clone());
                }
            }
            for accid in empty_accounts {
                if let Some(session) = guard.remove(&accid) {
                    to_shutdown.push(session);
                }
            }
        }
        for session in to_shutdown {
            session.shutdown();
        }
        if !to_unsub.is_empty()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                for (client, server_id, channel_id) in to_unsub {
                    if client.is_connected() {
                        client.unsubscribe_channel(&server_id, &channel_id).await;
                    }
                }
            });
        }
    }

    /// 频道所属 IM 账号（发送回显的 fromAccount 与去重都靠它）。
    pub fn accid_for(&self, server_id: &str, channel_id: &str) -> Option<String> {
        let key = key_of(server_id, channel_id);
        let guard = self.lock();
        guard
            .iter()
            .find(|(_, session)| session.channels.contains_key(&key))
            .map(|(accid, _)| accid.clone())
    }

    /// 冷却窗口（毫秒）：本地下限 1.5s，服务端房间级 `cdTime` 更大时以它为准。
    pub const SEND_INTERVAL_MS: u64 = 1500;

    /// 发送房间消息：先过冷却（与服务端同口径），再发；失败时清零冷却起点，
    /// 避免一次网络抖动让用户干等整个 cdTime。
    pub async fn send(
        &self,
        input: QChatSendInput,
        cooldown_ms: u64,
        subscriber: &str,
        expected: SubscriptionToken,
    ) -> Result<QChatSendResult, String> {
        if expected.read_only {
            return Err("只读预览不允许此操作".to_string());
        }
        let key = key_of(&input.server_id, &input.channel_id);
        let client = {
            let mut guard = self.lock();
            let Some((_, session)) = guard
                .iter_mut()
                .find(|(_, session)| session.generation == expected.session_generation)
            else {
                return Err("房间连接已失效，请重新进入房间".to_string());
            };
            if session
                .client
                .confirmed_connection(&input.server_id, &input.channel_id)
                != Some(expected.connection)
            {
                return Err("房间连接已变更，请重新进入房间".to_string());
            }
            let Some(channel) = session
                .channels
                .get_mut(&key)
                .filter(|channel| channel.generation == expected.channel_generation)
            else {
                return Err("房间连接已失效，请重新进入房间".to_string());
            };
            if channel.subscribing.is_some()
                || !channel
                    .subscribers
                    .iter()
                    .any(|item| item.label == subscriber && !item.read_only)
            {
                return Err("房间连接已变更，请重新进入房间".to_string());
            }
            channel.cooldown_ms = channel.cooldown_ms.max(cooldown_ms);
            let window = channel.cooldown_ms.max(Self::SEND_INTERVAL_MS);
            let now = now_ms();
            if channel.last_sent_at > 0 {
                let elapsed = now.saturating_sub(channel.last_sent_at);
                if elapsed < window {
                    return Err(format!("发送太快，请 {} 秒后再试", window.div_ceil(1000)));
                }
            }
            channel.last_sent_at = now;
            session.client.clone()
        };
        match client.send_message(&input).await {
            Ok(result) => Ok(result),
            Err(err) => {
                let mut guard = self.lock();
                if let Some(session) = guard
                    .values_mut()
                    .find(|session| session.generation == expected.session_generation)
                    && session
                        .client
                        .confirmed_connection(&input.server_id, &input.channel_id)
                        == Some(expected.connection)
                    && let Some(channel) = session
                        .channels
                        .get_mut(&key)
                        .filter(|channel| channel.generation == expected.channel_generation)
                {
                    channel.last_sent_at = 0;
                }
                Err(err)
            }
        }
    }
    /// 登录态变更：断掉全部会话（旧连接用的是已作废 token）并告知订阅窗口。
    pub fn reset(&self) {
        let drained: Vec<RoomSession> = {
            let mut guard = self.lock();
            guard.drain().map(|(_, session)| session).collect()
        };
        for session in drained {
            session.notify_except(None, "disconnected", "登录状态已变更，请重新进入房间");
            session.shutdown();
        }
    }

    pub fn cleanup(&self) {
        self.reset();
    }

    /// 测试 / 探针：当前在册的频道键。
    pub fn active_channels(&self) -> Vec<String> {
        let guard = self.lock();
        let mut keys: Vec<String> = guard
            .values()
            .flat_map(|session| session.channels.keys().cloned())
            .collect();
        keys.sort();
        keys.dedup();
        keys
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn enter_without_credentials_is_rejected() {
        let sessions = RoomQChatSessions::new();
        let result = sessions
            .enter(
                "10001",
                "20002",
                "main",
                None,
                "pocket48",
                "dev",
                false,
                false,
                false,
                reqwest::Client::new(),
                |_| {},
            )
            .await
            .unwrap();
        assert!(!result.ok);
        assert!(result.message.unwrap().contains("未登录"));
        assert!(sessions.active_channels().is_empty());
    }

    #[tokio::test]
    async fn enter_requires_channel_ids() {
        let sessions = RoomQChatSessions::new();
        let result = sessions
            .enter(
                "",
                "20002",
                "main",
                Some(("a".to_string(), "t".to_string())),
                "pocket48",
                "dev",
                false,
                false,
                false,
                reqwest::Client::new(),
                |_| {},
            )
            .await
            .unwrap();
        assert!(!result.ok);
        assert!(result.message.unwrap().contains("频道 ID"));
    }

    #[test]
    fn channel_key_is_stable() {
        assert_eq!(key_of("10001", "20002"), "10001:20002");
    }

    #[test]
    fn reset_is_safe_when_idle() {
        let sessions = RoomQChatSessions::new();
        sessions.reset();
        assert!(sessions.active_channels().is_empty());
    }

    #[test]
    fn pocket_room_batch_serializes_matching_ipc_contract() {
        let status = serde_json::to_value(PocketRoomBatch::Status {
            status: "connected",
            message: None,
        })
        .unwrap();
        assert_eq!(status["kind"], "status");
        assert_eq!(status["status"], "connected");
        assert!(status.get("message").is_none());

        let msg = QChatRawMessage {
            server_id: "100".to_string(),
            channel_id: "200".to_string(),
            from_account: "acc".to_string(),
            from_client_type: 1,
            from_nick: "nick".to_string(),
            time: 123,
            msg_type: 0,
            body: "hi".to_string(),
            attachment: String::new(),
            ext: String::new(),
            msg_id_client: "cid".to_string(),
            msg_id_server: "sid".to_string(),
        };
        let batch = serde_json::to_value(PocketRoomBatch::Message {
            message: Box::new(msg),
        })
        .unwrap();
        assert_eq!(batch["kind"], "message");
        assert_eq!(batch["message"]["serverId"], "100");
        assert_eq!(batch["message"]["channelId"], "200");
        assert_eq!(batch["message"]["type"], 0);
        assert!(batch["message"].get("msgType").is_none());
        assert!(batch.get("items").is_none());
    }

    #[test]
    fn establishing_guard_counts_concurrent_attempts() {
        let count = Arc::new(AtomicUsize::new(2));
        {
            let _first = EstablishingGuard(count.clone());
            let _second = EstablishingGuard(count.clone());
            assert_eq!(count.load(Ordering::Relaxed), 2);
        }
        assert_eq!(count.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn sync_needed_batch_matches_ipc_contract_without_message_content() {
        let batch = PocketRoomBatch::SyncNeeded {
            server_id: "100".to_string(),
            channel_id: "200".to_string(),
        };
        let value = serde_json::to_value(batch).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "kind": "sync-needed",
                "serverId": "100",
                "channelId": "200",
            })
        );
        assert!(value.get("message").is_none());
    }
}
