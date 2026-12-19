//! 房间实时会话（QChat 订阅）与受控发送编排。
//!
//! 实时接收只读推送；发送只在显式调用 [`RoomSession::send_message`] 时发生，要求
//! 已登录、已连接同一频道、token 未变化，并带 1.5 秒本地冷却。token 不出现在任何返回值里。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::account::{self, AccountStore};
use crate::api::PocketApi;
use crate::nim_qchat::{NimQChatClient, QChatEvent, QChatOptions};
use crate::pocket_auth;
use crate::room_read::{RoomMessage, message_from_qchat};
use crate::room_send::{ReplyTarget, build_local_echo, build_send_input};

const ROOM_SEND_INTERVAL_MS: u64 = 1500;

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

struct RealtimeLink {
    client: Arc<NimQChatClient>,
    events: tokio::sync::mpsc::UnboundedReceiver<QChatEvent>,
    status: String,
    message: String,
    pending: Vec<RoomMessage>,
    seen: HashSet<String>,
    server_id: String,
    channel_id: String,
    /// 仅用于拒绝账号切换后的发送，从不对外暴露。
    session_token: String,
}

#[derive(Default)]
struct RealtimeState {
    session: Option<RealtimeLink>,
}

#[derive(Default)]
struct SendState {
    last_sent_at: HashMap<String, Instant>,
}

/// 房间实时接收与发送的运行时拥有者。
#[derive(Default)]
pub struct RoomSession {
    realtime: Mutex<RealtimeState>,
    send: Mutex<SendState>,
}

impl RoomSession {
    pub fn new() -> Self {
        Self::default()
    }

    /// 为指定频道建立 QChat 实时连接（会先断开旧连接）。只收不发。
    pub async fn connect_realtime(
        &self,
        api: &PocketApi,
        token: &str,
        server_id: &str,
        channel_id: &str,
    ) -> Result<RoomRealtimeStatus, String> {
        if server_id.trim().is_empty() || channel_id.trim().is_empty() {
            return Err("缺少房间服务器或频道 ID".to_string());
        }
        let stale = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.session.take()
        };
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
        if let Err(error) = client.subscribe_channel(server_id, channel_id).await {
            client.destroy();
            return Err(format!("QChat 订阅房间失败：{error}"));
        }
        let status = RoomRealtimeStatus {
            connected: true,
            status: "connected".to_string(),
            message: "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string(),
        };
        {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.session = Some(RealtimeLink {
                client,
                events: events_rx,
                status: "connected".to_string(),
                message: "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string(),
                pending: Vec::new(),
                seen: HashSet::new(),
                server_id: server_id.trim().to_string(),
                channel_id: channel_id.trim().to_string(),
                session_token: token.to_string(),
            });
        }
        Ok(status)
    }

    /// 非阻塞排空连接事件与新推送；推送走与 HTTP 历史相同的归一化。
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
        while let Ok(event) = link.events.try_recv() {
            match event {
                QChatEvent::Connected => {
                    link.status = "connected".to_string();
                    link.message = "QChat 实时连接已建立 · 可收可发（仅手动发送）".to_string();
                }
                QChatEvent::Reconnecting { attempt } => {
                    link.status = "reconnecting".to_string();
                    link.message = format!("QChat 连接断开，第 {attempt} 次重连…");
                }
                QChatEvent::Disconnected { message } => {
                    link.status = "disconnected".to_string();
                    link.message = message;
                }
                QChatEvent::FatalAuthError { message } => {
                    link.status = "auth-error".to_string();
                    link.message = format!("{message}（请重新登录）");
                }
                QChatEvent::Error { message } => {
                    link.message = message;
                }
                QChatEvent::Message { message } => {
                    let normalized = message_from_qchat(&message);
                    if normalized.kind == "delete" {
                        continue;
                    }
                    if link.seen.insert(normalized.id.clone()) {
                        link.pending.push(normalized);
                    }
                }
            }
        }
        let connected = link.status == "connected" && link.client.is_connected();
        RoomRealtimeBatch {
            connected,
            status: link.status.clone(),
            message: link.message.clone(),
            messages: std::mem::take(&mut link.pending),
        }
    }

    /// 断开实时连接并回到 HTTP 轮询路径。
    pub fn disconnect_realtime(&self) -> RoomRealtimeStatus {
        let old = {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.session.take()
        };
        if let Some(old) = old {
            old.client.destroy();
        }
        RoomRealtimeStatus {
            connected: false,
            status: "off".to_string(),
            message: "QChat 实时连接已断开 · 继续使用 6 秒只读轮询".to_string(),
        }
    }

    /// 退出登录或服务器拒绝会话时：断开实时连接并清空发送冷却。
    pub fn reset(&self) {
        if let Some(old) = self
            .realtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .session
            .take()
        {
            old.client.destroy();
        }
        self.send
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .last_sent_at
            .clear();
    }

    /// 发送一条纯文本 / 回复消息（唯一写入路径，需显式调用）。
    ///
    /// `cooldown_ms` 为 `room/info` 下发的房间级冷却（`cdTime`，旧版同样取
    /// max(本地 1.5s, 服务端 cdTime) 作为限流窗口）；0 表示没有拿到，只用本地窗口。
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
        let client = self.connected_client(&token, &server_id, &channel_id)?;

        let input = build_send_input(
            &server_id,
            &channel_id,
            text,
            reply.as_ref(),
            &sender_profile,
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
        let echo = build_local_echo(&input, &result, &sender_profile);
        let echo_id = echo.id.clone();
        {
            let mut state = self
                .realtime
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(link) = state.session.as_mut()
                && link.session_token == token
                && link.server_id == server_id
                && link.channel_id == channel_id
            {
                // 对应的 24/11 推送不应重复显示同一条消息。
                link.seen.insert(echo_id);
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
        if link.server_id != server_id || link.channel_id != channel_id {
            return Err("当前 QChat 连接不属于该房间频道，请重新选择频道".to_string());
        }
        if !link.client.is_connected() {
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
