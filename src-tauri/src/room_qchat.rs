//! 房间 QChat 会话管理（对照 Electron `pocket-room-qchat.ts`）。
//!
//! 与弹幕同一「会话 + 订阅者」模式，但按**账号**持有：同一账号复用一条 QChat 连接，
//! 按频道订阅 / 退订（引用计数）；切房时**先订新房再退旧房**——旧频道若是最后一条订阅，
//! 退了会整条连接销毁，切房体验断裂。
//!
//! **写操作**：发送（`send`）与删除（HTTP）由房间页显式发起；连接仍按需建立——
//! 建连会顶掉同账号的其他在线设备（手机端），由房间页确认后才 `enter`。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::mpsc;

use crate::app_log::log_line;
use crate::danmaku::nim_identity;
use crate::nim::IM_APP_KEY;
use crate::nim_qchat::{
    NimQChatClient, QChatEvent, QChatOptions, QChatRawMessage, QChatSendInput, QChatSendResult,
};

/// 房间批次（与 `ipc-contract.d.ts` 的 `PocketRoomBatch` 同形）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomBatch {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<QChatRawMessage>>,
}

struct ChannelState {
    server_id: String,
    channel_id: String,
    /// 频道条目的世代号：退订后重新登记同 key 会得到新世代，旧在途 enter 据此识别幽灵订阅
    generation: u64,
    /// 订阅该频道的窗口 label
    subscribers: Vec<String>,
    /// 上次发送成功的时刻（毫秒），0 = 尚未发送
    last_sent_at: u64,
    /// 服务端下发的房间级冷却（毫秒），取自 room/info 的 cdTime
    cooldown_ms: u64,
}

type Deliver = Arc<dyn Fn(PocketRoomBatch) + Send + Sync>;

struct RoomSession {
    client: Arc<NimQChatClient>,
    generation: u64,
    channels: HashMap<String, ChannelState>,
    batches: tokio::sync::broadcast::Sender<PocketRoomBatch>,
    pumps: HashMap<String, (tokio::task::JoinHandle<()>, Deliver)>,
    relay: tokio::task::JoinHandle<()>,
}

impl RoomSession {
    fn attach<F>(&mut self, subscriber: &str, deliver: F)
    where
        F: Fn(PocketRoomBatch) + Send + Sync + 'static,
    {
        if self.pumps.contains_key(subscriber) {
            return;
        }
        let mut rx = self.batches.subscribe();
        let deliver: Deliver = Arc::new(deliver);
        let pump_deliver = deliver.clone();
        let pump = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(batch) => pump_deliver(batch),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        self.pumps.insert(subscriber.to_string(), (pump, deliver));
    }

    /// 丢弃会话前通知除 `except` 外的订阅窗口（直接调用各自的投递闭包，避免 abort 泵前丢消息）。
    fn notify_except(&self, except: Option<&str>, status: &'static str, message: &str) {
        let mut targets: Vec<&str> = Vec::new();
        for channel in self.channels.values() {
            for label in &channel.subscribers {
                if except == Some(label.as_str()) {
                    continue;
                }
                if !targets.contains(&label.as_str()) {
                    targets.push(label.as_str());
                }
            }
        }
        let batch = PocketRoomBatch {
            kind: "status",
            status: Some(status),
            message: Some(message.to_string()),
            items: None,
        };
        for label in targets {
            if let Some((_, deliver)) = self.pumps.get(label) {
                deliver(batch.clone());
            }
        }
    }

    fn detach_if_unused(&mut self, subscriber: &str) {
        let still_used = self
            .channels
            .values()
            .any(|channel| channel.subscribers.iter().any(|label| label == subscriber));
        if !still_used && let Some((pump, _)) = self.pumps.remove(subscriber) {
            pump.abort();
        }
    }

    fn shutdown(self) {
        self.client.destroy();
        self.relay.abort();
        for (_, (pump, _)) in self.pumps {
            pump.abort();
        }
    }
}

#[derive(Default)]
pub struct RoomQChatSessions {
    sessions: Mutex<HashMap<String, RoomSession>>,
    next_generation: AtomicU64,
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

impl RoomQChatSessions {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, RoomSession>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_generation(&self) -> u64 {
        self.next_generation.fetch_add(1, Ordering::Relaxed) + 1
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
        let fresh_session_generation = self.next_generation();
        let fresh_channel_generation = self.next_generation();

        // 单把锁内完成查重、建会话与登记订阅者，避免并发 enter 产生重复连接（TOCTOU）
        let (client, session_generation, channel_generation) = {
            let mut guard = self.lock();
            if let Some(session) = guard.get_mut(&accid) {
                let channel = session
                    .channels
                    .entry(key.clone())
                    .or_insert_with(|| ChannelState {
                        server_id: server_id.to_string(),
                        channel_id: channel_id.to_string(),
                        generation: fresh_channel_generation,
                        subscribers: Vec::new(),
                        last_sent_at: 0,
                        cooldown_ms: 0,
                    });
                let channel_generation = channel.generation;
                if !channel.subscribers.iter().any(|label| label == subscriber) {
                    channel.subscribers.push(subscriber.to_string());
                }
                session.attach(subscriber, deliver);
                (
                    session.client.clone(),
                    session.generation,
                    channel_generation,
                )
            } else {
                let (sdk_version, package_name) = nim_identity(profile);
                let (events_tx, mut events_rx) = mpsc::unbounded_channel();
                let client = Arc::new(NimQChatClient::new(
                    QChatOptions {
                        app_key: IM_APP_KEY.to_string(),
                        account: accid.clone(),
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

                // 事件中继：广播给该账号会话下的全部订阅窗口
                let relay = tokio::spawn(async move {
                    while let Some(event) = events_rx.recv().await {
                        let batch = match event {
                            QChatEvent::Connected => PocketRoomBatch {
                                kind: "status",
                                status: Some("connected"),
                                message: None,
                                items: None,
                            },
                            QChatEvent::Reconnecting { attempt } => PocketRoomBatch {
                                kind: "status",
                                status: Some("reconnecting"),
                                message: Some(format!("第 {attempt} 次重连")),
                                items: None,
                            },
                            QChatEvent::Disconnected { message } => PocketRoomBatch {
                                kind: "status",
                                status: Some("disconnected"),
                                message: Some(message),
                                items: None,
                            },
                            QChatEvent::FatalAuthError { message } => PocketRoomBatch {
                                kind: "status",
                                status: Some("disconnected"),
                                message: Some(format!("{message}（登录已过期，请重新登录）")),
                                items: None,
                            },
                            QChatEvent::Error { message } => {
                                log_line(&format!("[pocket-room-qchat] 连接错误: {message}"));
                                continue;
                            }
                            QChatEvent::Message { message } => PocketRoomBatch {
                                kind: "message",
                                status: None,
                                message: None,
                                items: Some(vec![*message]),
                            },
                        };
                        let _ = batches_in_relay.send(batch);
                    }
                });

                // 推送泵：等 QChat 会话就绪后接管 24/11
                client_pump.spawn_pump();

                let mut channels = HashMap::new();
                channels.insert(
                    key.clone(),
                    ChannelState {
                        server_id: server_id.to_string(),
                        channel_id: channel_id.to_string(),
                        generation: fresh_channel_generation,
                        subscribers: vec![subscriber.to_string()],
                        last_sent_at: 0,
                        cooldown_ms: 0,
                    },
                );
                let mut session = RoomSession {
                    client: client.clone(),
                    generation: fresh_session_generation,
                    channels,
                    batches,
                    pumps: HashMap::new(),
                    relay,
                };
                session.attach(subscriber, deliver);
                guard.insert(accid.clone(), session);
                (client, fresh_session_generation, fresh_channel_generation)
            }
        };

        if !client.is_connected() {
            let result = client.connect().await;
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
        if let Err(err) = client
            .subscribe_channel(server_id, channel_id, prefer_visitor)
            .await
        {
            log_line(&format!("[pocket-room-qchat] 订阅失败：{key} {err}"));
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
        // 订阅在途期间被 leave（退订 / 手动重连）摘除：本次订阅已作废，避免留下幽灵订阅；
        // 若同频道已被新的 enter 重新登记（会话/频道世代不同），不重复退订
        let still_registered = {
            let guard = self.lock();
            guard.get(&accid).is_some_and(|session| {
                session.generation == session_generation
                    && session.channels.get(&key).is_some_and(|channel| {
                        channel.generation == channel_generation
                            && channel.subscribers.iter().any(|label| label == subscriber)
                    })
            })
        };
        if !still_registered {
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
        let removed = {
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
            if let Some(channel) = session.channels.get_mut(key)
                && channel.generation == channel_generation
            {
                channel.subscribers.retain(|label| label != subscriber);
                if channel.subscribers.is_empty() {
                    session.channels.remove(key);
                }
            }
            session.detach_if_unused(subscriber);
            if session.channels.is_empty() {
                guard.remove(accid)
            } else {
                None
            }
        };
        if let Some(session) = removed {
            session.shutdown();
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
            channel.subscribers.retain(|label| label != subscriber);
            let channel_empty = channel.subscribers.is_empty();
            if channel_empty {
                session.channels.remove(&key);
            }
            session.detach_if_unused(subscriber);
            if !channel_empty {
                return;
            }
            let client = session.client.clone();
            if session.channels.is_empty() {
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
                    channel.subscribers.retain(|label| label != subscriber);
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
                if session.channels.is_empty() {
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
    ) -> Result<QChatSendResult, String> {
        let key = key_of(&input.server_id, &input.channel_id);
        let client = {
            let mut guard = self.lock();
            let Some((_, session)) = guard
                .iter_mut()
                .find(|(_, session)| session.channels.contains_key(&key))
            else {
                return Err("房间连接已失效，请重新进入房间".to_string());
            };
            let Some(channel) = session.channels.get_mut(&key) else {
                return Err("房间连接已失效，请重新进入房间".to_string());
            };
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
                    .find(|session| session.channels.contains_key(&key))
                    && let Some(channel) = session.channels.get_mut(&key)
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
}
