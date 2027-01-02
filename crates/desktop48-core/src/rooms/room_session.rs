//! 房间实时会话（QChat 订阅）与受控发送编排。
//!
//! 同一账号共享一条 `NimQChatClient` 长连接，同时服务：
//! - 前台当前打开的房间频道（`connect_realtime` / `poll_realtime` / `disconnect_realtime`）；
//! - 后台 `@background` 提醒与实时未读订阅（`sync_background` / `drain_background_messages`）。
//!
//! 这样前台切房与后台提醒共用同一条云信圈组会话，不会出现多连接互踢，且切房在已建连时只需切换频道订阅。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::account::{self, AccountStore};
use crate::api::PocketApi;
use crate::nim_qchat::{NimQChatClient, QChatEvent, QChatOptions, QChatRawMessage};
use crate::pocket_auth;
use crate::room_read::{RoomMessage, message_from_qchat};
use crate::room_send::{ReplyTarget, build_local_echo, build_send_input};

const ROOM_SEND_INTERVAL_MS: u64 = 1500;
/// 一次轮询最多取回的实时消息数；积压超过时保留最新消息。
const MAX_PENDING_MESSAGES: usize = 300;
/// 后台提醒待消费原始消息队列上限。
const MAX_BACKGROUND_MESSAGES: usize = 512;
/// 本次连接内用于去重的消息 ID 上限；超过后按先进先出淘汰。
const MAX_SEEN_IDS: usize = 2048;

/// 实时连接状态（安全 DTO 源）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoomRealtimeStatus {
    pub connected: bool,
    pub status: String,
    pub message: String,
}

/// 一次轮询取回的连接状态与新消息。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoomRealtimeBatch {
    pub connected: bool,
    pub status: String,
    pub message: String,
    pub messages: Vec<RoomMessage>,
}

/// 一次成功发送的回显。
#[derive(Debug, Clone, PartialEq)]
pub struct SentRoomMessage {
    pub msg_id_client: String,
    pub msg_id_server: String,
    pub time: i64,
    pub message: RoomMessage,
}

struct ForegroundSub {
    server_id: String,
    channel_id: String,
    read_only: bool,
    buffer: MessageBuffer,
}

struct SharedLink {
    client: Arc<NimQChatClient>,
    events: tokio::sync::mpsc::UnboundedReceiver<QChatEvent>,
    status: String,
    message: String,
    /// 仅用于拒绝账号切换后的发送与复用判定，从不对外暴露。
    session_token: String,
    foreground: Option<ForegroundSub>,
    background: HashSet<(String, String)>,
    background_messages: VecDeque<QChatRawMessage>,
}

impl SharedLink {
    fn pump_events(&mut self) {
        while let Ok(event) = self.events.try_recv() {
            match event {
                QChatEvent::Connected => {
                    self.status = "connected".to_string();
                    self.message = match &self.foreground {
                        Some(fg) if fg.read_only => "QChat 只读预览连接已建立".to_string(),
                        _ => "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string(),
                    };
                }
                QChatEvent::Reconnecting { attempt } => {
                    self.status = "reconnecting".to_string();
                    self.message = format!("QChat 连接断开，第 {attempt} 次重连…");
                }
                QChatEvent::Disconnected { message } => {
                    self.status = "disconnected".to_string();
                    self.message = message;
                }
                QChatEvent::FatalAuthError { message } => {
                    self.status = "auth-error".to_string();
                    self.message = format!("{message}（请重新登录）");
                }
                QChatEvent::Error { message } => {
                    self.message = message;
                }
                QChatEvent::Message { message } => {
                    if let Some(fg) = self.foreground.as_mut()
                        && !fg.read_only
                        && message.server_id == fg.server_id
                        && message.channel_id == fg.channel_id
                    {
                        let normalized = message_from_qchat(&message);
                        if normalized.kind != "delete" {
                            fg.buffer.accept(normalized);
                        }
                    }
                    if self
                        .background
                        .contains(&(message.server_id.clone(), message.channel_id.clone()))
                    {
                        while self.background_messages.len() >= MAX_BACKGROUND_MESSAGES {
                            self.background_messages.pop_front();
                        }
                        self.background_messages.push_back(*message);
                    }
                }
            }
        }
    }
}

/// 实时消息的有界去重缓冲，避免页面隐藏或长时间停留在房间时无限占内存。
#[derive(Default)]
struct MessageBuffer {
    pending: VecDeque<RoomMessage>,
    seen: HashSet<String>,
    seen_order: VecDeque<String>,
}

impl MessageBuffer {
    fn accept(&mut self, message: RoomMessage) {
        if !self.mark_seen(&message.id) {
            return;
        }
        while self.pending.len() >= MAX_PENDING_MESSAGES {
            self.pending.pop_front();
        }
        self.pending.push_back(message);
    }

    /// 记下已经出现过（或由本机发送、等待服务端回推）的消息 ID。
    fn mark_seen(&mut self, id: &str) -> bool {
        if !self.seen.insert(id.to_string()) {
            return false;
        }
        self.seen_order.push_back(id.to_string());
        while self.seen_order.len() > MAX_SEEN_IDS {
            if let Some(old) = self.seen_order.pop_front() {
                self.seen.remove(&old);
            }
        }
        true
    }

    fn drain(&mut self) -> Vec<RoomMessage> {
        self.pending.drain(..).collect()
    }
}

#[derive(Default)]
struct RealtimeState {
    session: Option<SharedLink>,
    /// 每次前台重连、断开或重置都会递增；在途连接只有仍是最新一代时才能安装前台会话。
    fg_generation: u64,
    /// 账号级世代：reset 时递增，终止在途后台建连。
    session_generation: u64,
}

#[derive(Default)]
struct SendState {
    last_sent_at: HashMap<String, Instant>,
}

/// 房间实时接收与发送的运行时拥有者。
#[derive(Default)]
pub struct RoomSession {
    realtime: Arc<Mutex<RealtimeState>>,
    connect_lock: tokio::sync::Mutex<()>,
    sub_lock: Arc<tokio::sync::Mutex<()>>,
    send: Mutex<SendState>,
}

fn should_unsubscribe_channel(
    realtime: &Mutex<RealtimeState>,
    client: &Arc<NimQChatClient>,
    server_id: &str,
    channel_id: &str,
) -> bool {
    let state = realtime
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(link) = state.session.as_ref() else {
        return false;
    };
    if !Arc::ptr_eq(&link.client, client) {
        return false;
    }
    let in_fg = link
        .foreground
        .as_ref()
        .is_some_and(|fg| fg.server_id == server_id && fg.channel_id == channel_id);
    let in_bg = link
        .background
        .contains(&(server_id.to_string(), channel_id.to_string()));
    !in_fg && !in_bg
}

impl RoomSession {
    pub fn new() -> Self {
        Self::default()
    }

    /// 获取或建立当前账号共享的 QChat 连接，供小房间只读历史等操作复用，避免多连接互踢。
    pub async fn shared_client(
        &self,
        api: &PocketApi,
        token: &str,
    ) -> Result<Arc<NimQChatClient>, String> {
        self.ensure_shared_client(api, token, false)
            .await
            .map(|(client, _)| client)
    }

    async fn ensure_shared_client(
        &self,
        api: &PocketApi,
        token: &str,
        force_reconnect: bool,
    ) -> Result<(Arc<NimQChatClient>, u64), String> {
        let _guard = self.connect_lock.lock().await;
        let (existing_client, stale, session_gen) = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !force_reconnect
                && let Some(link) = state.session.as_mut()
                && link.session_token == token
            {
                link.pump_events();
                if link.status != "auth-error" && link.client.is_connected() {
                    return Ok((link.client.clone(), state.session_generation));
                }
            }
            let stale = state.session.take();
            state.session_generation = state.session_generation.wrapping_add(1);
            (None::<Arc<NimQChatClient>>, stale, state.session_generation)
        };
        let _ = existing_client;
        let carry_background = stale
            .as_ref()
            .filter(|old| old.session_token == token)
            .map(|old| old.background.clone())
            .unwrap_or_default();
        if let Some(stale) = stale {
            stale.client.destroy();
        }

        let credentials =
            pocket_auth::im_credentials(&api.client, &api.gate, &api.device_id, token).await?;
        let (events_tx, events_rx) = tokio::sync::mpsc::unbounded_channel();
        let client = Arc::new(NimQChatClient::new(
            QChatOptions {
                app_key: crate::nim_qchat::app_key().to_string(),
                account: credentials.account,
                token: credentials.token,
                device_id: api.device_id.clone(),
                sdk_version: 92012,
                package_name: "com.pocket.snh48.activity".to_string(),
            },
            api.client.clone(),
            events_tx,
        ));
        client.spawn_pump();
        if let Err(error) = client.connect().await {
            client.destroy();
            return Err(format!("QChat 实时连接失败：{error}"));
        }

        let mut restored_bg = HashSet::new();
        for (bg_server, bg_channel) in carry_background {
            if client
                .subscribe_channel(&bg_server, &bg_channel, false)
                .await
                .is_ok()
            {
                restored_bg.insert((bg_server, bg_channel));
            }
        }

        {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.session_generation != session_gen {
                drop(state);
                client.destroy();
                return Err("实时连接已被新的会话请求取代".to_string());
            }
            state.session = Some(SharedLink {
                client: client.clone(),
                events: events_rx,
                status: "connected".to_string(),
                message: "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string(),
                session_token: token.to_string(),
                foreground: None,
                background: restored_bg,
                background_messages: VecDeque::new(),
            });
        }
        Ok((client, session_gen))
    }

    /// 为指定频道建立前台 QChat 实时订阅（复用同账号已有长连接，先订新房再退旧房）。
    pub async fn connect_realtime(
        &self,
        api: &PocketApi,
        token: &str,
        server_id: &str,
        channel_id: &str,
        read_only: bool,
    ) -> Result<RoomRealtimeStatus, String> {
        self.connect_realtime_with_options(api, token, server_id, channel_id, read_only, false)
            .await
    }

    pub async fn connect_realtime_with_options(
        &self,
        api: &PocketApi,
        token: &str,
        server_id: &str,
        channel_id: &str,
        read_only: bool,
        force_reconnect: bool,
    ) -> Result<RoomRealtimeStatus, String> {
        let server_id = server_id.trim();
        let channel_id = channel_id.trim();
        if server_id.is_empty() || channel_id.is_empty() {
            return Err("缺少房间服务器或频道 ID".to_string());
        }
        let fg_gen = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.fg_generation = state.fg_generation.wrapping_add(1);
            state.fg_generation
        };

        let (client, session_gen) = self
            .ensure_shared_client(api, token, force_reconnect)
            .await?;
        let _sub_guard = self.sub_lock.lock().await;
        if let Err(error) = client.subscribe_channel(server_id, channel_id, false).await {
            return Err(format!("QChat 订阅房间失败：{error}"));
        }

        let outcome = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.fg_generation != fg_gen || state.session_generation != session_gen {
                let keep_for_bg = state.session.as_ref().is_some_and(|link| {
                    link.background
                        .contains(&(server_id.to_string(), channel_id.to_string()))
                });
                Err((!keep_for_bg, "实时连接已被新的请求取代".to_string()))
            } else if let Some(link) = state.session.as_mut() {
                let previous = link.foreground.replace(ForegroundSub {
                    server_id: server_id.to_string(),
                    channel_id: channel_id.to_string(),
                    read_only,
                    buffer: MessageBuffer::default(),
                });
                link.message = if read_only {
                    "QChat 只读预览连接已建立".to_string()
                } else {
                    "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string()
                };
                Ok(previous.and_then(|old| {
                    let same = old.server_id == server_id && old.channel_id == channel_id;
                    let in_bg = link
                        .background
                        .contains(&(old.server_id.clone(), old.channel_id.clone()));
                    (!same && !in_bg).then_some((old.server_id, old.channel_id))
                }))
            } else {
                Err((false, "QChat 会话已关闭".to_string()))
            }
        };

        let old_to_unsub = match outcome {
            Ok(old) => old,
            Err((unsub_current, err)) => {
                if unsub_current {
                    client.unsubscribe_channel(server_id, channel_id).await;
                }
                return Err(err);
            }
        };

        if let Some((old_server, old_channel)) = old_to_unsub {
            client.unsubscribe_channel(&old_server, &old_channel).await;
        }

        Ok(RoomRealtimeStatus {
            connected: true,
            status: "connected".to_string(),
            message: if read_only {
                "QChat 只读预览连接已建立".to_string()
            } else {
                "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string()
            },
        })
    }

    /// 同步后台 `@background` 订阅频道集合；返回本次订阅失败的 `(server_id, channel_id)` 供上层退避。
    pub async fn sync_background(
        &self,
        api: &PocketApi,
        token: &str,
        desired: &[(String, String)],
    ) -> Result<Vec<(String, String)>, String> {
        let desired_set: HashSet<(String, String)> = desired
            .iter()
            .filter(|(s, c)| !s.trim().is_empty() && !c.trim().is_empty())
            .map(|(s, c)| (s.trim().to_string(), c.trim().to_string()))
            .collect();

        if desired_set.is_empty() {
            // 退订也必须与前台订阅变更互斥，避免把刚建立的前台订阅退掉。
            let _sub_guard = self.sub_lock.lock().await;
            let (client_and_stale, destroy_client) = {
                let mut state = self
                    .realtime
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(link) = state.session.as_mut()
                    && link.session_token == token
                {
                    let fg_pair = link
                        .foreground
                        .as_ref()
                        .map(|fg| (fg.server_id.clone(), fg.channel_id.clone()));
                    let stale: Vec<(String, String)> = link
                        .background
                        .drain()
                        .filter(|pair| fg_pair.as_ref() != Some(pair))
                        .collect();
                    if link.foreground.is_none() {
                        let taken = state.session.take();
                        (None, taken.map(|item| item.client))
                    } else {
                        (Some((link.client.clone(), stale)), None)
                    }
                } else {
                    (None, None)
                }
            };
            if let Some(client) = destroy_client {
                client.destroy();
            } else if let Some((client, stale)) = client_and_stale {
                for (server_id, channel_id) in stale {
                    client.unsubscribe_channel(&server_id, &channel_id).await;
                }
            }
            return Ok(Vec::new());
        }

        // 检查是否已有健康连接且无需增删订阅（避免每 5s 打 IM 凭据接口）。
        let needs_work = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match state.session.as_mut() {
                Some(link) if link.session_token == token => {
                    link.pump_events();
                    !link.client.is_connected()
                        || link.background != desired_set
                        || desired_set
                            .iter()
                            .any(|(s, c)| link.client.confirmed_connection(s, c).is_none())
                }
                _ => true,
            }
        };
        if !needs_work {
            return Ok(Vec::new());
        }

        let (client, session_gen) = self.ensure_shared_client(api, token, false).await?;
        let _sub_guard = self.sub_lock.lock().await;
        let (to_remove, to_add) = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let current_gen = state.session_generation;
            let Some(link) = state
                .session
                .as_mut()
                .filter(|_| current_gen == session_gen)
            else {
                return Ok(Vec::new());
            };
            let fg_pair = link
                .foreground
                .as_ref()
                .map(|fg| (fg.server_id.clone(), fg.channel_id.clone()));
            let mut remove = Vec::new();
            link.background.retain(|pair| {
                if desired_set.contains(pair) {
                    true
                } else {
                    if fg_pair.as_ref() != Some(pair) {
                        remove.push(pair.clone());
                    }
                    false
                }
            });
            let add: Vec<(String, String)> = desired
                .iter()
                .map(|(s, c)| (s.trim().to_string(), c.trim().to_string()))
                .filter(|(s, c)| !s.is_empty() && !c.is_empty())
                .filter(|(s, c)| {
                    !link.background.contains(&(s.clone(), c.clone()))
                        || link.client.confirmed_connection(s, c).is_none()
                })
                .collect();
            (remove, add)
        };

        for (server_id, channel_id) in to_remove {
            if should_unsubscribe_channel(&self.realtime, &client, &server_id, &channel_id) {
                client.unsubscribe_channel(&server_id, &channel_id).await;
            }
        }

        let mut failed = Vec::new();
        for (server_id, channel_id) in to_add {
            match client
                .subscribe_channel(&server_id, &channel_id, false)
                .await
            {
                Ok(()) => {
                    let mut state = self
                        .realtime
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.session_generation == session_gen
                        && let Some(link) = state.session.as_mut()
                    {
                        link.background.insert((server_id, channel_id));
                    }
                }
                Err(error) => {
                    crate::app_log_line!(
                        "[room-alerts] 后台订阅频道失败 server={server_id} channel={channel_id}: {error}"
                    );
                    failed.push((server_id, channel_id));
                }
            }
        }
        Ok(failed)
    }

    pub fn has_background_subscription(&self, server_id: &str, channel_id: &str) -> bool {
        let mut state = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(link) = state.session.as_mut() else {
            return false;
        };
        link.pump_events();
        let key = (server_id.trim().to_string(), channel_id.trim().to_string());
        link.background.contains(&key)
            && link.client.is_connected()
            && link.client.confirmed_connection(&key.0, &key.1).is_some()
    }

    /// 非阻塞排空后台订阅频道收到的原始 QChat 消息。
    pub fn drain_background_messages(&self, token: &str) -> Vec<QChatRawMessage> {
        let mut state = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(link) = state
            .session
            .as_mut()
            .filter(|link| link.session_token == token.trim())
        else {
            return Vec::new();
        };
        link.pump_events();
        link.background_messages.drain(..).collect()
    }

    /// 非阻塞排空前台连接事件与新推送；推送走与 HTTP 历史相同的归一化。
    pub fn poll_realtime(&self) -> RoomRealtimeBatch {
        let mut state = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(link) = state.session.as_mut() else {
            return RoomRealtimeBatch {
                connected: false,
                status: "off".to_string(),
                message: String::new(),
                messages: Vec::new(),
            };
        };
        link.pump_events();
        let Some(fg) = link.foreground.as_mut() else {
            return RoomRealtimeBatch {
                connected: false,
                status: "off".to_string(),
                message: String::new(),
                messages: Vec::new(),
            };
        };
        let connected = link.status == "connected"
            && link.client.is_connected()
            && link
                .client
                .confirmed_connection(&fg.server_id, &fg.channel_id)
                .is_some();
        RoomRealtimeBatch {
            connected,
            status: link.status.clone(),
            message: link.message.clone(),
            messages: fg.buffer.drain(),
        }
    }

    /// 断开前台房间实时订阅；若后台提醒仍有订阅则保留底层长连接。
    pub fn disconnect_realtime(&self) -> RoomRealtimeStatus {
        let (unsub, destroy) = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.fg_generation = state.fg_generation.wrapping_add(1);
            if let Some(link) = state.session.as_mut() {
                let prev = link.foreground.take();
                if link.background.is_empty() {
                    let old = state.session.take();
                    (None, old.map(|item| item.client))
                } else {
                    let to_unsub = prev.and_then(|fg| {
                        let pair = (fg.server_id, fg.channel_id);
                        (!link.background.contains(&pair)).then_some((link.client.clone(), pair))
                    });
                    (to_unsub, None)
                }
            } else {
                (None, None)
            }
        };
        if let Some(client) = destroy {
            client.destroy();
        } else if let Some((client, (server_id, channel_id))) = unsub
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let realtime = self.realtime.clone();
            let sub_lock = self.sub_lock.clone();
            handle.spawn(async move {
                let _sub_guard = sub_lock.lock().await;
                if should_unsubscribe_channel(&realtime, &client, &server_id, &channel_id) {
                    client.unsubscribe_channel(&server_id, &channel_id).await;
                }
            });
        }
        RoomRealtimeStatus {
            connected: false,
            status: "off".to_string(),
            message: "QChat 实时连接已断开 · 继续使用 6 秒只读轮询".to_string(),
        }
    }

    /// 退出登录或服务器拒绝会话时：断开整条实时连接（含后台订阅）并清空发送冷却。
    pub fn reset(&self) {
        let old = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.fg_generation = state.fg_generation.wrapping_add(1);
            state.session_generation = state.session_generation.wrapping_add(1);
            state.session.take()
        };
        if let Some(old) = old {
            old.client.destroy();
        }
        self.send
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .last_sent_at
            .clear();
    }

    /// 仅当当前共享连接仍属于指定旧 token 时重置，避免旧异步任务误伤切号后的新会话。
    pub fn reset_if_token(&self, token: &str) {
        let token = token.trim();
        if token.is_empty() {
            return;
        }
        let old = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state
                .session
                .as_ref()
                .is_none_or(|session| session.session_token != token)
            {
                return;
            }
            state.fg_generation = state.fg_generation.wrapping_add(1);
            state.session_generation = state.session_generation.wrapping_add(1);
            state.session.take()
        };
        if let Some(old) = old {
            old.client.destroy();
        }
        self.send
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .last_sent_at
            .clear();
    }

    /// 发送一条纯文本 / 回复消息（唯一写入路径，需显式调用）。
    #[allow(clippy::too_many_arguments)]
    pub async fn send_message(
        &self,
        api: &PocketApi,
        account: &Mutex<AccountStore>,
        server_id: &str,
        channel_id: &str,
        text: &str,
        reply: Option<ReplyTarget>,
        cooldown_ms: u64,
        owner_id: Option<i64>,
        meta_bubble_id: &str,
    ) -> Result<SentRoomMessage, String> {
        let server_id = server_id.trim().to_string();
        let channel_id = channel_id.trim().to_string();
        if server_id.is_empty() || channel_id.is_empty() {
            return Err("缺少房间服务器或频道 ID".to_string());
        }
        let session_snapshot = {
            let state = account
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state
                .session()
                .cloned()
                .ok_or_else(|| "请先登录 Pocket 账号".to_string())?
        };
        let token = session_snapshot.token.clone();
        if token.trim().is_empty() {
            return Err("请先登录 Pocket 账号".to_string());
        }
        self.ensure_sendable(&token, &server_id, &channel_id, false)?;

        let mut sender_profile = account::sender_profile(&session_snapshot);
        if !session_snapshot.sender_profile_loaded || session_snapshot.user_id.trim().is_empty() {
            match pocket_auth::reload_profile(&api.client, &api.gate, &api.device_id, &token).await
            {
                Ok(profile) => {
                    let next = {
                        let mut state = account
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        state.apply_sender_profile(&token, &profile)?
                    };
                    sender_profile = account::sender_profile(&next);
                }
                Err(pocket_auth::ProfileReloadError::Invalid(message)) => {
                    return Err(message);
                }
                Err(pocket_auth::ProfileReloadError::Transport(message)) => {
                    if !session_snapshot.sender_profile_loaded {
                        return Err(format!("发送前刷新账号资料失败：{message}"));
                    }
                }
            }
        }
        let dress_up = pocket_auth::fetch_room_effective_dress_up(
            &api.client,
            &api.gate,
            &api.device_id,
            &token,
            owner_id,
        )
        .await;
        if let Some(dress) = &dress_up {
            sender_profile.pf_url = dress.avatar_frame.clone();
        }
        // 回复消息固定使用默认气泡（对齐塞纳河 APK sendReplyTextMsg）。
        let effective_bubble_id = if reply.is_some() {
            "0".to_string()
        } else if let Some(dress) = &dress_up {
            if dress.bubble_id.is_empty() {
                "0".to_string()
            } else {
                dress.bubble_id.clone()
            }
        } else {
            let fallback = meta_bubble_id.trim();
            if fallback.is_empty() {
                "0".to_string()
            } else {
                fallback.to_string()
            }
        };
        let client = self.connected_client(&token, &server_id, &channel_id)?;

        let input = build_send_input(
            &server_id,
            &channel_id,
            text,
            reply.as_ref(),
            &sender_profile,
            &effective_bubble_id,
        )?;
        let cooldown_key = format!("{server_id}\n{channel_id}");
        self.acquire_send_slot(&cooldown_key, cooldown_ms)?;
        let mut result = match client.send_message(&input).await {
            Ok(result) => result,
            Err(error) => {
                self.send
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .last_sent_at
                    .remove(&cooldown_key);
                return Err(format!("发送房间消息失败：{error}"));
            }
        };
        if result.time <= 0 {
            result.time = now_ms();
        }
        if result.msg_id_client.trim().is_empty() {
            result.msg_id_client = input.msg_id_client.clone();
        }
        let echo = build_local_echo(&input, &result, &sender_profile, &effective_bubble_id);
        let echo_id = echo.id.clone();
        {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(link) = state.session.as_mut()
                && link.session_token == token
                && let Some(fg) = link.foreground.as_mut()
                && fg.server_id == server_id
                && fg.channel_id == channel_id
            {
                fg.buffer.mark_seen(&echo_id);
            }
        }
        Ok(SentRoomMessage {
            msg_id_client: result.msg_id_client,
            msg_id_server: result.msg_id_server,
            time: result.time,
            message: echo,
        })
    }

    fn ensure_sendable(
        &self,
        token: &str,
        server_id: &str,
        channel_id: &str,
        after_refresh: bool,
    ) -> Result<(), String> {
        let state = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let link = state.session.as_ref().ok_or_else(|| {
            if after_refresh {
                "QChat 实时连接已断开，请等待重连或重新连接后再发送".to_string()
            } else {
                "请先开启 QChat 实时连接再发送".to_string()
            }
        })?;
        if link.session_token != token {
            return Err("登录状态已变更，请重新连接实时后再发送".to_string());
        }
        let fg = link.foreground.as_ref().ok_or_else(|| {
            if after_refresh {
                "QChat 实时连接已断开，请等待重连或重新连接后再发送".to_string()
            } else {
                "请先开启 QChat 实时连接再发送".to_string()
            }
        })?;
        if fg.read_only {
            return Err("只读预览模式下不可发言".to_string());
        }
        if fg.server_id != server_id || fg.channel_id != channel_id {
            return Err("当前 QChat 连接不属于该房间频道，请重新选择频道".to_string());
        }
        if !link.client.is_connected()
            || link
                .client
                .confirmed_connection(server_id, channel_id)
                .is_none()
        {
            return Err("QChat 实时连接已断开，请等待重连或重新连接后再发送".to_string());
        }
        Ok(())
    }

    fn connected_client(
        &self,
        token: &str,
        server_id: &str,
        channel_id: &str,
    ) -> Result<Arc<NimQChatClient>, String> {
        self.ensure_sendable(token, server_id, channel_id, true)?;
        let state = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(state
            .session
            .as_ref()
            .expect("ensure_sendable verified the session")
            .client
            .clone())
    }

    fn acquire_send_slot(&self, key: &str, cooldown_ms: u64) -> Result<(), String> {
        let mut state = self
            .send
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = Instant::now();
        if let Some(previous) = state.last_sent_at.get(key) {
            let elapsed = now.duration_since(*previous);
            let window = Duration::from_millis(ROOM_SEND_INTERVAL_MS.max(cooldown_ms));
            if elapsed < window {
                let remaining = (window - elapsed).as_millis().div_ceil(1000).max(1);
                return Err(format!("发送太快，请 {remaining} 秒后再试"));
            }
        }
        state.last_sent_at.insert(key.to_string(), now);
        Ok(())
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str) -> RoomMessage {
        RoomMessage {
            id: id.to_string(),
            ..RoomMessage::default()
        }
    }

    #[test]
    fn realtime_buffer_keeps_the_newest_messages_within_its_limit() {
        let mut buffer = MessageBuffer::default();
        let total = MAX_PENDING_MESSAGES + 50;
        for index in 0..total {
            buffer.accept(message(&format!("m{index}")));
        }

        let drained = buffer.drain();
        assert_eq!(drained.len(), MAX_PENDING_MESSAGES);
        assert_eq!(drained.first().map(|item| item.id.as_str()), Some("m50"));
        assert_eq!(drained.last().unwrap().id, format!("m{}", total - 1));

        buffer.accept(message("m50"));
        assert!(buffer.drain().is_empty());
    }

    #[test]
    fn realtime_buffer_deduplicates_until_seen_ids_are_evicted() {
        let mut buffer = MessageBuffer::default();
        for index in 0..MAX_SEEN_IDS {
            buffer.accept(message(&format!("id-{index}")));
        }
        buffer.drain();
        buffer.accept(message("id-1"));
        assert!(buffer.drain().is_empty());

        buffer.accept(message("new-id"));
        assert!(buffer.mark_seen("id-0"));
        assert_eq!(buffer.seen.len(), MAX_SEEN_IDS);
    }

    fn shared_link(token: &str, queued_message: bool) -> SharedLink {
        let (events, events_rx) = tokio::sync::mpsc::unbounded_channel();
        let client = Arc::new(NimQChatClient::new(
            QChatOptions {
                app_key: "test".to_string(),
                account: "1001".to_string(),
                token: "im-token".to_string(),
                device_id: "device".to_string(),
                sdk_version: 92012,
                package_name: "com.pocket.snh48.activity".to_string(),
            },
            reqwest::Client::new(),
            events,
        ));
        let mut background_messages = VecDeque::new();
        if queued_message {
            background_messages.push_back(QChatRawMessage {
                server_id: "s1".to_string(),
                channel_id: "c1".to_string(),
                from_account: "63".to_string(),
                from_client_type: 0,
                from_nick: "成员".to_string(),
                time: 1,
                msg_type: 0,
                body: "消息".to_string(),
                attachment: String::new(),
                ext: String::new(),
                msg_id_client: "client-1".to_string(),
                msg_id_server: "server-1".to_string(),
            });
        }
        SharedLink {
            client,
            events: events_rx,
            status: "connected".to_string(),
            message: String::new(),
            session_token: token.to_string(),
            foreground: None,
            background: HashSet::new(),
            background_messages,
        }
    }

    #[test]
    fn drain_background_messages_is_scoped_to_session_token() {
        let session = RoomSession::new();
        session.realtime.lock().unwrap().session = Some(shared_link("old", true));
        assert!(session.drain_background_messages("new").is_empty());
        assert_eq!(session.drain_background_messages("old").len(), 1);
    }

    #[test]
    fn reset_if_token_only_resets_the_matching_connection() {
        let session = RoomSession::new();
        session.realtime.lock().unwrap().session = Some(shared_link("old", false));
        let (fg_before, session_before) = {
            let state = session.realtime.lock().unwrap();
            (state.fg_generation, state.session_generation)
        };
        session.reset_if_token("new");
        {
            let state = session.realtime.lock().unwrap();
            assert!(state.session.is_some());
            assert_eq!(state.fg_generation, fg_before);
            assert_eq!(state.session_generation, session_before);
        }
        session.reset_if_token("old");
        let state = session.realtime.lock().unwrap();
        assert!(state.session.is_none());
        assert_eq!(state.fg_generation, fg_before + 1);
        assert_eq!(state.session_generation, session_before + 1);
    }
}
