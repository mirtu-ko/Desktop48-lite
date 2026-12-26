//! 聊天室弹幕会话管理（对照 Electron `pocket-danmaku.ts`）。
//!
//! 同一聊天室多窗口共用一条连接：会话按 `chatroomId` 持有，窗口只是订阅者。
//! 渲染层按 `chatroomId` 过滤事件批次；凭据（accid + imToken）与 appKey 全部留在 Rust。
//!
//! 进房身份随登录档位（`nim_identity`）：会话建立时取一次并写入客户端，该连接此后不再变；
//! 档位切换必须经「登出 → 重新登录」，所以登录态变更时应调 `reset` 断开旧会话。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::app_log::log_line;
use crate::nim::IM_APP_KEY;
use crate::nim_chatroom::{
    ChatroomEvent, ChatroomOptions, ChatroomSendResult, ChatroomSender, NimChatroomClient,
};

/// 云信身份：进房时以哪个客户端自居（登录属性 6 = SDK 版本，25 = 包名）。
///
/// 身份已收敛为口袋48 单档（见 `identity` 模块说明），形参保留只为不改调用点。
pub fn nim_identity(_profile: &str) -> (u32, &'static str) {
    (92012, "com.pocket.snh48.activity")
}

/// 事件批次里的单条消息：真实推送是云信 `ChatMessage`，开发模拟可注入任意原始 JSON 形状。
#[derive(Serialize, Clone, Debug)]
#[serde(untagged)]
pub enum DanmakuItem {
    Message(crate::nim::ChatMessage),
    Raw(Value),
}

/// 事件批次（与 `ipc-contract.d.ts` 的 `PocketDanmakuBatch` 同形）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PocketDanmakuBatch {
    pub chatroom_id: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<DanmakuItem>>,
}

/// 开发调试：聊天室会话快照（供设置 → 开发分组的模拟推送选择目标会话）。
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketDanmakuSessionInfo {
    pub chatroom_id: String,
    pub live_id: String,
    pub status: String,
    pub subscribers: usize,
}

/// 聊天室会话定位：聊天室 ID + 直播 ID。
pub struct ChatroomSlot<'a> {
    pub chatroom_id: &'a str,
    pub live_id: &'a str,
}

/// 订阅窗口的投递闭包：多窗口共享连接、各自独立 fan-out。
type Deliver = dyn Fn(PocketDanmakuBatch) + Send + Sync;

struct Session {
    /// 订阅窗口 label → 独立转发任务
    pumps: HashMap<String, JoinHandle<()>>,
    batches: tokio::sync::broadcast::Sender<PocketDanmakuBatch>,
    client: std::sync::Arc<NimChatroomClient>,
    /// 事件中继：将 `events_rx` 广播到 `batches`，最后一个订阅者离开时 abort
    relay: JoinHandle<()>,
    /// 初连失败即置 false，避免后续窗口复用已终结会话
    alive: std::sync::Arc<AtomicBool>,
    /// 直播 ID（开发调试会话列表展示用）
    live_id: String,
    /// 最近一次连接状态（由事件中继维护，开发调试会话列表展示用）
    status: Arc<Mutex<&'static str>>,
}

impl Session {
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Relaxed) && !self.relay.is_finished()
    }

    fn attach(&mut self, subscriber: &str, deliver: std::sync::Arc<Deliver>) {
        if self.pumps.contains_key(subscriber) {
            return;
        }
        let mut rx = self.batches.subscribe();
        let pump = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(batch) => deliver(batch),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        self.pumps.insert(subscriber.to_string(), pump);
    }
}

#[derive(Default)]
pub struct DanmakuSessions {
    sessions: Mutex<HashMap<String, Session>>,
}

impl DanmakuSessions {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 起会话（已存在则只追加该窗口的独立转发泵，复用同一连接）。
    ///
    /// 返回 `Ok(false)` = 无凭据（未登录），渲染层据此报终态；
    /// `Err` = 参数无效，属于调用方的 bug。
    pub fn start<F>(
        &self,
        room: ChatroomSlot<'_>,
        subscriber: &str,
        credentials: Option<(String, String)>,
        profile: &str,
        device_id: &str,
        deliver: F,
    ) -> Result<bool, String>
    where
        F: Fn(PocketDanmakuBatch) + Send + Sync + 'static,
    {
        let room_key = room.chatroom_id.trim().to_string();
        if room_key.is_empty()
            || room_key.len() > 32
            || !room_key.chars().all(|ch| ch.is_ascii_digit())
        {
            return Err(format!("无效的聊天室 ID: {room_key}"));
        }

        let live_id = room.live_id.trim().to_string();
        let deliver: std::sync::Arc<Deliver> = std::sync::Arc::new(deliver);

        // 已有存活会话则复用并追加 pump；已终结则作废重建。
        {
            let mut guard = self.lock();
            let dead = guard
                .get(&room_key)
                .is_some_and(|session| !session.is_alive());
            if dead && let Some(session) = guard.remove(&room_key) {
                session.client.destroy();
                session.relay.abort();
                for (_, pump) in session.pumps {
                    pump.abort();
                }
                log_line(&format!(
                    "[pocket-danmaku] 聊天室 {room_key} 丢弃已终结的会话，重新连接"
                ));
            }
            if let Some(session) = guard.get_mut(&room_key) {
                session.attach(subscriber, deliver.clone());
                return Ok(true);
            }
        }

        let Some((account, token)) = credentials else {
            return Ok(false);
        };

        let (sdk_version, package_name) = nim_identity(profile);
        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let capture_room = room_key.clone();
        let capture_live = live_id.clone();
        let client = std::sync::Arc::new(
            NimChatroomClient::new(
                ChatroomOptions {
                    app_key: IM_APP_KEY.to_string(),
                    account,
                    token,
                    room_id: room_key.clone(),
                    device_id: device_id.to_string(),
                    sdk_version,
                    package_name: package_name.to_string(),
                },
                events_tx,
            )
            .with_message_trace(move |trace| {
                crate::pocket_capture::capture_message_trace(&capture_room, &capture_live, &trace);
            }),
        );

        let alive = std::sync::Arc::new(AtomicBool::new(true));
        let alive_for_connect = alive.clone();
        let status = Arc::new(Mutex::new("connecting"));
        let status_in_relay = status.clone();
        let (batches, _) = tokio::sync::broadcast::channel(128);
        let batches_in_relay = batches.clone();
        let room_for_relay = room_key.clone();
        let relay = tokio::spawn(async move {
            // 弹幕高频到达：150ms 攒一批再下发，避免每条消息一次 IPC / 一次重渲染。
            let mut pending: Vec<DanmakuItem> = Vec::new();
            let mut ticker = tokio::time::interval(std::time::Duration::from_millis(150));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let flush = |pending: &mut Vec<DanmakuItem>| {
                if pending.is_empty() {
                    return;
                }
                let _ = batches_in_relay.send(PocketDanmakuBatch {
                    chatroom_id: room_for_relay.clone(),
                    kind: "messages",
                    status: None,
                    message: None,
                    items: Some(std::mem::take(pending)),
                });
            };
            loop {
                tokio::select! {
                    event = events_rx.recv() => {
                        let Some(event) = event else {
                            flush(&mut pending);
                            break;
                        };
                        match event {
                            ChatroomEvent::Message { message } => {
                                pending.push(DanmakuItem::Message(message));
                                if pending.len() >= 200 {
                                    flush(&mut pending);
                                }
                            }
                            ChatroomEvent::Connected => {
                                flush(&mut pending);
                                *status_in_relay
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = "connected";
                                let _ = batches_in_relay.send(PocketDanmakuBatch {
                                    chatroom_id: room_for_relay.clone(),
                                    kind: "status",
                                    status: Some("connected"),
                                    message: None,
                                    items: None,
                                });
                            }
                            ChatroomEvent::Reconnecting { attempt } => {
                                flush(&mut pending);
                                *status_in_relay
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = "reconnecting";
                                let _ = batches_in_relay.send(PocketDanmakuBatch {
                                    chatroom_id: room_for_relay.clone(),
                                    kind: "status",
                                    status: Some("reconnecting"),
                                    message: Some(format!("第 {attempt} 次重连")),
                                    items: None,
                                });
                            }
                            ChatroomEvent::Disconnected { message } => {
                                flush(&mut pending);
                                *status_in_relay
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = "disconnected";
                                let _ = batches_in_relay.send(PocketDanmakuBatch {
                                    chatroom_id: room_for_relay.clone(),
                                    kind: "status",
                                    status: Some("disconnected"),
                                    message: Some(message),
                                    items: None,
                                });
                            }
                            // 内部异常只记日志：弹幕拿不到不能影响播放
                            ChatroomEvent::Error { message } => {
                                log_line(&format!(
                                    "[pocket-danmaku] {room_for_relay} 异常: {message}"
                                ));
                            }
                        }
                    }
                    _ = ticker.tick() => flush(&mut pending),
                }
            }
        });

        deliver(PocketDanmakuBatch {
            chatroom_id: room_key.clone(),
            kind: "status",
            status: Some("connecting"),
            message: None,
            items: None,
        });

        {
            let mut guard = self.lock();
            if let Some(existing) = guard.get_mut(&room_key) {
                // 竞争：本轮等待期间另一个窗口已经建好了会话
                existing.attach(subscriber, deliver.clone());
                // 销毁未使用的重复 client，避免残留云信会话
                client.destroy();
                relay.abort();
                return Ok(true);
            }
            let mut session = Session {
                pumps: HashMap::new(),
                batches,
                client: client.clone(),
                relay,
                alive: alive.clone(),
                live_id,
                status: status.clone(),
            };
            session.attach(subscriber, deliver);
            guard.insert(room_key.clone(), session);
        }

        // 初连失败不自动重连（断线重连在客户端内部）；渲染层重开浮窗会再起新会话
        let status_for_connect = status.clone();
        tokio::spawn(async move {
            if let Err(err) = client.connect().await {
                // 标死，防止后续窗口复用
                alive_for_connect.store(false, Ordering::Relaxed);
                *status_for_connect
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = "disconnected";
                log_line(&format!(
                    "[pocket-danmaku] 聊天室 {room_key} 连接失败: {err}"
                ));
            }
        });
        Ok(true)
    }

    /// 退订某聊天室；最后一个订阅者离开时断开连接。
    pub fn stop(&self, chatroom_id: &str, subscriber: &str) {
        let room_key = chatroom_id.trim().to_string();
        let removed = {
            let mut guard = self.lock();
            let Some(session) = guard.get_mut(&room_key) else {
                return;
            };
            if let Some(pump) = session.pumps.remove(subscriber) {
                pump.abort();
            }
            if !session.pumps.is_empty() {
                return;
            }
            guard.remove(&room_key)
        };
        if let Some(session) = removed {
            session.client.destroy();
            session.relay.abort();
            log_line(&format!("[pocket-danmaku] 聊天室 {room_key} 会话已停止"));
        }
    }

    /// 在当前会话上发弹幕：不在此建连，会话不在册直接拒绝。
    pub async fn send(
        &self,
        chatroom_id: &str,
        live_id: &str,
        text: &str,
        sender: &ChatroomSender,
    ) -> Result<ChatroomSendResult, String> {
        let room_key = chatroom_id.trim();
        let client = {
            let guard = self.lock();
            guard
                .get(room_key)
                .map(|session| session.client.clone())
                .ok_or_else(|| "互动消息未连接，请稍后再试".to_string())?
        };
        client
            .send_message(text, live_id, sender, &crate::identity::current_im_key())
            .await
    }

    /// 窗口销毁兜底：该窗口的所有订阅一并退掉（播放窗关闭不触发渲染层退订）。
    pub fn stop_window(&self, subscriber: &str) {
        let rooms: Vec<String> = {
            let guard = self.lock();
            guard
                .iter()
                .filter(|(_, session)| session.pumps.contains_key(subscriber))
                .map(|(room, _)| room.clone())
                .collect()
        };
        for room in rooms {
            self.stop(&room, subscriber);
        }
    }

    /// 登录态变更（登出 / 切档）时断开全部会话：旧连接用的是旧档进房身份与已作废 token。
    pub fn reset(&self) {
        let drained: Vec<Session> = {
            let mut guard = self.lock();
            guard.drain().map(|(_, session)| session).collect()
        };
        for session in drained {
            session.client.destroy();
            session.relay.abort();
            for (_, pump) in session.pumps {
                pump.abort();
            }
        }
    }

    /// 应用退出清理。窗口即将销毁，不再发任何事件。
    pub fn cleanup(&self) {
        self.reset();
    }

    pub fn active_rooms(&self) -> Vec<String> {
        self.lock().keys().cloned().collect()
    }

    /// 开发调试：列出当前在册的聊天室会话（跨窗口，供设置 → 开发分组使用）。
    pub fn list_sessions(&self) -> Vec<PocketDanmakuSessionInfo> {
        let guard = self.lock();
        guard
            .iter()
            .map(|(room_key, session)| PocketDanmakuSessionInfo {
                chatroom_id: room_key.clone(),
                live_id: session.live_id.clone(),
                status: session
                    .status
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .to_string(),
                subscribers: session.pumps.len(),
            })
            .collect()
    }

    /// 开发调试：向指定（或首个在册）会话广播一条伪造原始报文，经既有 `pocketDanmakuBatch`
    /// 事件通道下发到订阅窗口，走与真实推送相同的归一 + fan-out。返回目标聊天室 ID。
    pub fn inject_raw(&self, raw: Value, chatroom_id: Option<&str>) -> Result<String, String> {
        let requested = chatroom_id.map(str::trim).filter(|id| !id.is_empty());
        let guard = self.lock();
        let (room_key, session) = match requested {
            Some(room) => guard
                .get_key_value(room)
                .ok_or_else(|| format!("聊天室 {room} 没有在册会话，请先进入该直播间"))?,
            None => guard
                .iter()
                .find(|(_, session)| !session.pumps.is_empty())
                .ok_or_else(|| {
                    "当前没有在册的口袋聊天室会话，请先进入带口袋互动消息的直播间".to_string()
                })?,
        };
        if session.pumps.is_empty() {
            return Err(format!("聊天室 {room_key} 当前没有订阅窗口"));
        }
        let batch = PocketDanmakuBatch {
            chatroom_id: room_key.clone(),
            kind: "messages",
            status: None,
            message: None,
            items: Some(vec![DanmakuItem::Raw(raw)]),
        };
        session
            .batches
            .send(batch)
            .map_err(|_| format!("注入未送达：聊天室 {room_key} 可能已失效"))?;
        Ok(room_key.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nim_identity_is_always_pocket48() {
        // 身份收敛后，任何入参（含旧的 seine48）都取口袋48 身份
        for profile in ["pocket48", "seine48", "bogus", ""] {
            assert_eq!(
                nim_identity(profile),
                (92012, "com.pocket.snh48.activity"),
                "{profile} 应使用口袋48 身份"
            );
        }
    }

    #[test]
    fn invalid_room_id_is_rejected() {
        let sessions = DanmakuSessions::new();
        let err = sessions
            .start(
                ChatroomSlot {
                    chatroom_id: "abc",
                    live_id: "live-1",
                },
                "main",
                None,
                "pocket48",
                "dev",
                |_| {},
            )
            .unwrap_err();
        assert!(err.contains("无效的聊天室 ID"));
        assert!(sessions.active_rooms().is_empty());
    }

    #[test]
    fn missing_credentials_reports_false_without_session() {
        let sessions = DanmakuSessions::new();
        let ok = sessions
            .start(
                ChatroomSlot {
                    chatroom_id: "12345",
                    live_id: "live-1",
                },
                "main",
                None,
                "pocket48",
                "dev",
                |_| {},
            )
            .unwrap();
        assert!(!ok, "未登录应返回 false 且不建会话");
        assert!(sessions.active_rooms().is_empty());
    }

    #[tokio::test]
    async fn dev_debug_lists_and_injects_raw_into_active_session() {
        let sessions = DanmakuSessions::new();
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let client = Arc::new(NimChatroomClient::new(
            ChatroomOptions {
                app_key: IM_APP_KEY.to_string(),
                account: "1".to_string(),
                token: "t".to_string(),
                room_id: "12345".to_string(),
                device_id: "dev".to_string(),
                sdk_version: 92012,
                package_name: "com.pocket.snh48.activity".to_string(),
            },
            events_tx,
        ));
        let (batches, mut rx) = tokio::sync::broadcast::channel(8);
        let relay = tokio::spawn(async {});
        {
            let mut guard = sessions.lock();
            guard.insert(
                "12345".to_string(),
                Session {
                    pumps: HashMap::from([("live:1".to_string(), tokio::spawn(async {}))]),
                    batches,
                    client: client.clone(),
                    relay,
                    alive: Arc::new(AtomicBool::new(true)),
                    live_id: "live-1".to_string(),
                    status: Arc::new(Mutex::new("connected")),
                },
            );
        }

        let listed = sessions.list_sessions();
        assert_eq!(
            listed,
            vec![PocketDanmakuSessionInfo {
                chatroom_id: "12345".to_string(),
                live_id: "live-1".to_string(),
                status: "connected".to_string(),
                subscribers: 1,
            }]
        );

        let raw = serde_json::json!({
            "type": "custom",
            "custom": { "messageType": "CLOSELIVE" },
        });
        assert_eq!(sessions.inject_raw(raw.clone(), None).unwrap(), "12345");
        let batch = rx.try_recv().unwrap();
        assert_eq!(batch.chatroom_id, "12345");
        assert_eq!(batch.kind, "messages");
        let items = serde_json::to_value(batch.items.unwrap()).unwrap();
        assert_eq!(items, serde_json::json!([raw]));

        let err = sessions
            .inject_raw(serde_json::json!({}), Some("999"))
            .unwrap_err();
        assert!(err.contains("没有在册会话"));
        assert_eq!(sessions.list_sessions().len(), 1);
        sessions.reset();
    }
}
