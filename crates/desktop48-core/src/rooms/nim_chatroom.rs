//! 口袋48 直播聊天室（弹幕）客户端（对照 Electron `nim-chatroom.ts`）。
//!
//! 一层薄客户端：LBS 取地址 → 用 `nim_session` 建连登录 → 收 13/7 消息 → 按需回 13/35 回执，
//! 断线按 1s→2s→…→30s 退避重连。
//!
//! 协议原语（帧 / 属性表 / RC4 / 握手）全部来自 `nim.rs`，会话骨架来自 `nim_session.rs`，
//! 本模块只负责聊天室自己的服务号语义与消息归一。

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;

use crate::app_log::log_line;
use crate::nim::{
    ChatMessage, IM_APP_KEY, build_chatroom_login_body, decode_properties, encode_frame,
    encode_properties, fetch_chatroom_address, normalize_message, text as property_text,
};
use crate::nim_session::{CommonlinkSession, LoginSpec, RECONNECT_MAX_DELAY, SessionError};

const SERVICE_CHATROOM: u8 = 13;
const CMD_CHATROOM_LOGIN: u8 = 2;
const CMD_CHATROOM_MESSAGE: u8 = 7;
const CMD_CHATROOM_ACK: u8 = 35;

/// 消息去重容量：环形丢弃最老的 uuid，防长直播内存增长。
const SEEN_LIMIT: usize = 2048;

/// 弹幕正文上限（与 Electron `POCKET_DANMAKU_MAX_LENGTH` 一致）。
pub const MAX_DANMAKU_LENGTH: usize = 100;

/// 聊天室消息扩展里的发送者（对应 Electron `ChatroomSender.user` + app 字段）。
#[derive(Clone, Debug)]
pub struct ChatroomSender {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    pub level: i64,
    pub role_id: i64,
    pub vip: bool,
    pub pf_url: String,
    pub team_logo: String,
    pub badge: Vec<String>,
    pub app_name: String,
    pub app_version: String,
    pub device_model: String,
    pub os_version: String,
}

/// 13/6 发送回执；`uuid` 服务端未回时沿用本地生成值。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatroomSendResult {
    pub uuid: String,
    pub time: i64,
}

/// 客户端生命周期事件。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChatroomEvent {
    Connected,
    Reconnecting { attempt: u32 },
    Disconnected { message: String },
    Message { message: ChatMessage },
    Error { message: String },
}

/// 13/7 收包轨迹（抓包用）：在属性解析与 uuid 去重节点回调。
#[derive(Clone, Debug)]
pub struct ChatroomMessageTrace {
    pub service_id: u8,
    pub command_id: u8,
    pub serial: i16,
    pub result_code: i16,
    pub body: Vec<u8>,
    /// `decode-error` / `duplicate` / `accepted`
    pub status: &'static str,
    pub error: Option<String>,
    pub message: Option<ChatMessage>,
}

#[derive(Clone)]
pub struct ChatroomOptions {
    pub app_key: String,
    pub account: String,
    pub token: String,
    pub room_id: String,
    pub device_id: String,
    pub sdk_version: u32,
    pub package_name: String,
}

pub struct NimChatroomClient {
    options: ChatroomOptions,
    stopped: Arc<AtomicBool>,
    connected: Arc<AtomicBool>,
    events: mpsc::UnboundedSender<ChatroomEvent>,
    /// 当前已登录的 commonlink 会话；重连时新旧 client 共享同一个槽，
    /// 保证 `send_message` 总能拿到最新连接（`open()` 在循环结束后清空）。
    session: Arc<Mutex<Option<Arc<CommonlinkSession>>>>,
    /// 原始收包轨迹回调（抓包诊断）；未设置时零开销跳过。
    on_message_trace: Option<Arc<dyn Fn(ChatroomMessageTrace) + Send + Sync>>,
}

impl NimChatroomClient {
    /// 建客户端但不连接；事件通过 `take_events()` 取。
    pub fn new(options: ChatroomOptions, events: mpsc::UnboundedSender<ChatroomEvent>) -> Self {
        Self {
            options,
            stopped: Arc::new(AtomicBool::new(false)),
            connected: Arc::new(AtomicBool::new(false)),
            events,
            session: Arc::new(Mutex::new(None)),
            on_message_trace: None,
        }
    }

    /// 设置 13/7 收包轨迹回调；重连后的新会话沿用同一回调。
    pub fn with_message_trace<F>(mut self, callback: F) -> Self
    where
        F: Fn(ChatroomMessageTrace) + Send + Sync + 'static,
    {
        self.on_message_trace = Some(Arc::new(callback));
        self
    }

    fn report_trace(&self, trace: ChatroomMessageTrace) {
        let Some(callback) = &self.on_message_trace else {
            return;
        };
        // 诊断回调异常不能打断消息循环
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(trace)));
    }

    pub fn is_connected(&self) -> bool {
        if !self.connected.load(Ordering::Relaxed) {
            return false;
        }
        self.session
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|session| session.is_alive()))
            .unwrap_or(false)
    }

    /// 在当前已建立的会话上发一条直播弹幕（服务 13 / 指令 6）。
    ///
    /// 只发不收：不在这里建连，也不重连；会话不在册时由上层提示用户。
    pub async fn send_message(
        &self,
        text: &str,
        live_id: &str,
        sender: &ChatroomSender,
        im_key: &str,
    ) -> Result<ChatroomSendResult, String> {
        let content = text.trim();
        if content.is_empty() {
            return Err("请输入弹幕内容".to_string());
        }
        if content.chars().count() > MAX_DANMAKU_LENGTH {
            return Err(format!("弹幕不能超过 {MAX_DANMAKU_LENGTH} 字"));
        }
        let live_id = live_id.trim();
        if live_id.is_empty() {
            return Err("缺少直播 ID".to_string());
        }
        if !self.is_connected() {
            return Err("互动消息未连接，请稍后再试".to_string());
        }
        let session = self
            .session
            .lock()
            .map_err(|_| "互动消息未连接，请稍后再试".to_string())?
            .clone()
            .ok_or_else(|| "互动消息未连接，请稍后再试".to_string())?;

        let uuid = new_uuid();
        let body = build_chatroom_message_body(
            &uuid,
            content,
            &self.options.room_id,
            live_id,
            sender,
            &self.options.account,
            im_key,
        );
        let frame = session
            .request(SERVICE_CHATROOM, 6, body, "发送弹幕失败")
            .await
            .map_err(|err| err.to_string())?;
        let properties = decode_properties(&frame.body).unwrap_or_default();
        let reply_uuid = property_text(properties.get(&1));
        let time = property_text(properties.get(&20))
            .parse::<i64>()
            .unwrap_or_else(|_| now_ms());
        Ok(ChatroomSendResult {
            uuid: if reply_uuid.is_empty() {
                uuid
            } else {
                reply_uuid
            },
            time,
        })
    }

    /// 首次连接；失败即终态（不自动重连），由调用方决定是否再起会话。
    pub async fn connect(&self) -> Result<(), String> {
        let room = self.options.room_id.trim();
        if self.options.app_key.is_empty()
            || self.options.account.is_empty()
            || self.options.token.is_empty()
            || room.is_empty()
            || room.len() > 32
            || !room.chars().all(|ch| ch.is_ascii_digit())
        {
            return Err("聊天室连接参数无效（appKey/账号/凭据/房间 ID）".to_string());
        }
        self.stopped.store(false, Ordering::Relaxed);
        self.open().await
    }

    pub fn destroy(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.connected.store(false, Ordering::Relaxed);
        if let Ok(mut guard) = self.session.lock() {
            *guard = None;
        }
    }

    fn emit(&self, event: ChatroomEvent) {
        let _ = self.events.send(event);
    }

    fn report(&self, message: impl Into<String>) {
        self.emit(ChatroomEvent::Error {
            message: message.into(),
        });
    }

    async fn open(&self) -> Result<(), String> {
        let address = fetch_chatroom_address(
            &self.options.app_key,
            &self.options.account,
            &self.options.room_id,
            self.options.sdk_version,
        )
        .await?;

        let login_body = build_chatroom_login_body(
            &self.options.app_key,
            &self.options.account,
            &self.options.token,
            &self.options.room_id,
            &self.options.device_id,
            self.options.sdk_version,
            &self.options.package_name,
        );
        // 登录包 serial 硬编码 1（与 Electron 一致）：会话 serial 从 2 起
        let spec = LoginSpec {
            address,
            login_packet: encode_frame(SERVICE_CHATROOM, CMD_CHATROOM_LOGIN, 1, &login_body),
            login_service: SERVICE_CHATROOM,
            login_command: CMD_CHATROOM_LOGIN,
            login_label: "聊天室".to_string(),
        };
        let session = Arc::new(
            CommonlinkSession::connect(&spec)
                .await
                .map_err(|err: SessionError| err.to_string())?,
        );
        if let Ok(mut guard) = self.session.lock() {
            *guard = Some(session.clone());
        }
        self.connected.store(true, Ordering::Relaxed);
        self.emit(ChatroomEvent::Connected);
        log_line(&format!(
            "[nim-chatroom] 聊天室 {} 已进入（账号 {}）",
            self.options.room_id,
            mask_account(&self.options.account)
        ));

        let mut frames = session.subscribe();
        let mut seen: HashSet<String> = HashSet::new();
        let room_id = self.options.room_id.clone();
        loop {
            if self.stopped.load(Ordering::Relaxed) || !session.is_alive() {
                break;
            }
            let frame = match tokio::time::timeout(Duration::from_secs(5), frames.recv()).await {
                Ok(Ok(frame)) => frame,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(_)) => break,
                Err(_) => continue,
            };
            if frame.service_id != SERVICE_CHATROOM || frame.command_id != CMD_CHATROOM_MESSAGE {
                continue;
            }
            let body_len = frame.body.len();
            let message = match normalize_message(&frame.body) {
                Ok(message) => message,
                Err(error) => {
                    self.report_trace(ChatroomMessageTrace {
                        service_id: frame.service_id,
                        command_id: frame.command_id,
                        serial: frame.serial,
                        result_code: frame.result_code,
                        body: frame.body,
                        status: "decode-error",
                        error: Some(error),
                        message: None,
                    });
                    // 属性表解析失败不能静默：表现为「已进入但永远收不到消息」
                    self.report(format!("消息解析失败（{body_len}B）"));
                    continue;
                }
            };
            if !message.uuid.is_empty() {
                if !seen.insert(message.uuid.clone()) {
                    self.report_trace(ChatroomMessageTrace {
                        service_id: frame.service_id,
                        command_id: frame.command_id,
                        serial: frame.serial,
                        result_code: frame.result_code,
                        body: frame.body,
                        status: "duplicate",
                        error: None,
                        message: Some(message),
                    });
                    continue;
                }
                if seen.len() > SEEN_LIMIT
                    && let Some(oldest) = seen.iter().next().cloned()
                {
                    seen.remove(&oldest);
                }
            }
            self.report_trace(ChatroomMessageTrace {
                service_id: frame.service_id,
                command_id: frame.command_id,
                serial: frame.serial,
                result_code: frame.result_code,
                body: frame.body,
                status: "accepted",
                error: None,
                message: Some(message.clone()),
            });
            if message.needs_ack && !message.uuid.is_empty() {
                session.send(
                    SERVICE_CHATROOM,
                    CMD_CHATROOM_ACK,
                    encode_properties(&[(1, message.uuid.clone()), (2, room_id.clone())]),
                );
            }
            self.emit(ChatroomEvent::Message { message });
        }

        session.destroy();
        if let Ok(mut guard) = self.session.lock() {
            *guard = None;
        }
        self.connected.store(false, Ordering::Relaxed);
        if !self.stopped.load(Ordering::Relaxed) {
            self.emit(ChatroomEvent::Disconnected {
                message: "连接已断开".to_string(),
            });
            self.schedule_reconnect();
        }
        Ok(())
    }

    /// 断线重连：1s→2s→4s…上限 30s；`destroy()` 之后不再重连。
    fn schedule_reconnect(&self) {
        let Some(pool) = current_runtime() else {
            return;
        };
        // 用一个独立任务持有重试链，避免递归 async
        let stopped = self.stopped.clone();
        let connected = self.connected.clone();
        let events = self.events.clone();
        let session = self.session.clone();
        let on_message_trace = self.on_message_trace.clone();
        let options = ChatroomOptions {
            app_key: self.options.app_key.clone(),
            account: self.options.account.clone(),
            token: self.options.token.clone(),
            room_id: self.options.room_id.clone(),
            device_id: self.options.device_id.clone(),
            sdk_version: self.options.sdk_version,
            package_name: self.options.package_name.clone(),
        };
        pool.spawn(async move {
            let mut attempt = 0u32;
            loop {
                if stopped.load(Ordering::Relaxed) {
                    return;
                }
                attempt += 1;
                let delay = Duration::from_millis(1000 * 2u64.pow(attempt.min(5)));
                let delay = delay.min(RECONNECT_MAX_DELAY);
                let _ = events.send(ChatroomEvent::Reconnecting { attempt });
                tokio::time::sleep(delay).await;
                if stopped.load(Ordering::Relaxed) {
                    return;
                }
                let client = NimChatroomClient {
                    options: options.clone(),
                    stopped: stopped.clone(),
                    connected: connected.clone(),
                    events: events.clone(),
                    session: session.clone(),
                    on_message_trace: on_message_trace.clone(),
                };
                match client.open().await {
                    Ok(()) => return,
                    Err(err) => {
                        let _ = events.send(ChatroomEvent::Error { message: err });
                    }
                }
            }
        });
    }
}

/// 13/6 帧体：属性表口径与 Electron `buildChatroomMessageBody` 一致。
fn build_chatroom_message_body(
    uuid: &str,
    content: &str,
    room_id: &str,
    live_id: &str,
    sender: &ChatroomSender,
    account: &str,
    im_key: &str,
) -> Vec<u8> {
    let mut user = Map::new();
    user.insert(
        "userId".to_string(),
        match sender.user_id.parse::<i64>() {
            Ok(id) => json!(id),
            Err(_) => json!(sender.user_id),
        },
    );
    user.insert("nickName".to_string(), json!(sender.nickname));
    user.insert("avatar".to_string(), json!(sender.avatar));
    user.insert("level".to_string(), json!(sender.level));
    user.insert("roleId".to_string(), json!(sender.role_id));
    user.insert("vip".to_string(), json!(sender.vip));
    user.insert("pfUrl".to_string(), json!(sender.pf_url));
    user.insert("teamLogo".to_string(), json!(sender.team_logo));
    user.insert("badge".to_string(), json!(sender.badge));

    let mut extension = Map::new();
    extension.insert("messageType".to_string(), json!("BARRAGE_NORMAL"));
    extension.insert("module".to_string(), json!("live"));
    extension.insert("text".to_string(), json!(content));
    extension.insert("roomId".to_string(), json!(room_id));
    extension.insert("sourceId".to_string(), json!(live_id));
    extension.insert("fromApp".to_string(), json!("201811"));
    extension.insert("sessionRole".to_string(), json!(0));
    extension.insert("bubbleId".to_string(), json!("0"));
    extension.insert("inTop".to_string(), json!(false));
    extension.insert(
        "config".to_string(),
        json!({
            "build": "181022",
            "mobileOperators": "",
            "phoneName": sender.device_model,
            "phoneSystemVersion": sender.os_version,
            "version": sender.app_version,
        }),
    );
    extension.insert("user".to_string(), Value::Object(user));
    if !account.is_empty() {
        extension.insert(
            "md5".to_string(),
            json!(crate::identity::md5_hex(
                format!("{uuid}{account}{im_key}").as_bytes()
            )),
        );
    }

    let mut entries: Vec<(u32, String)> = vec![
        (1, uuid.to_string()),
        (2, "0".to_string()),
        (3, content.to_string()),
        (4, Value::Object(extension).to_string()),
        (10, "1".to_string()),
        (11, json!({ "type": "1", "data": content }).to_string()),
    ];
    entries.retain(|(_, value)| !value.is_empty());
    encode_properties(&entries)
}

fn new_uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

fn current_runtime() -> Option<tokio::runtime::Handle> {
    tokio::runtime::Handle::try_current().ok()
}

/// 账号脱敏：日志里只留前 6 位。
fn mask_account(account: &str) -> String {
    if account.chars().count() <= 8 {
        return "***".to_string();
    }
    format!("{}…", account.chars().take(6).collect::<String>())
}

/// 直播聊天室的 appKey 来自 Electron 常量（不在 im/userinfo 响应里）。
pub fn app_key() -> &'static str {
    IM_APP_KEY
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_is_masked_in_logs() {
        assert_eq!(mask_account("short"), "***");
        assert_eq!(mask_account("20200602025051_gawphuof3m3xro7"), "202006…");
    }

    fn sample_sender() -> ChatroomSender {
        ChatroomSender {
            user_id: "813893022".to_string(),
            nickname: "测试".to_string(),
            avatar: "avatar.png".to_string(),
            level: 12,
            role_id: 3,
            vip: true,
            pf_url: "pf.png".to_string(),
            team_logo: "team.png".to_string(),
            badge: vec!["A".to_string()],
            app_name: "pocket48".to_string(),
            app_version: "7.1.44".to_string(),
            device_model: "23013RK75C".to_string(),
            os_version: "14".to_string(),
        }
    }

    #[test]
    fn send_body_matches_chatroom_protocol() {
        let sender = sample_sender();
        let body = build_chatroom_message_body(
            "018f0b6e-7f00-4a7a-9b1c-1234567890ab",
            "你好",
            "123456",
            "987654",
            &sender,
            "accid",
            "imkey",
        );
        let properties = decode_properties(&body).expect("属性表");
        assert_eq!(
            property_text(properties.get(&1)),
            "018f0b6e-7f00-4a7a-9b1c-1234567890ab"
        );
        assert_eq!(property_text(properties.get(&2)), "0");
        assert_eq!(property_text(properties.get(&3)), "你好");
        assert_eq!(property_text(properties.get(&10)), "1");
        assert_eq!(
            property_text(properties.get(&11)),
            r#"{"data":"你好","type":"1"}"#
        );

        let extension: Value =
            serde_json::from_slice(properties.get(&4).expect("扩展")).expect("扩展 JSON");
        assert_eq!(extension["messageType"], "BARRAGE_NORMAL");
        assert_eq!(extension["roomId"], "123456");
        assert_eq!(extension["sourceId"], "987654");
        assert_eq!(extension["user"]["userId"], 813893022);
        assert_eq!(extension["user"]["badge"][0], "A");
        assert_eq!(
            extension["md5"],
            crate::identity::md5_hex(b"018f0b6e-7f00-4a7a-9b1c-1234567890abaccidimkey")
        );
    }

    #[test]
    fn uuid_is_version_four() {
        let uuid = new_uuid();
        assert_eq!(uuid.len(), 36);
        let parts: Vec<&str> = uuid.split('-').collect();
        assert_eq!(parts.len(), 5);
        assert!(parts[2].starts_with('4'));
        assert!(matches!(
            parts[3].chars().next(),
            Some('8' | '9' | 'a' | 'b')
        ));
    }

    #[tokio::test]
    async fn invalid_room_id_is_rejected_before_network() {
        let (sender, _receiver) = mpsc::unbounded_channel();
        let client = NimChatroomClient::new(
            ChatroomOptions {
                app_key: "key".to_string(),
                account: "acc".to_string(),
                token: "tok".to_string(),
                room_id: "not-a-room".to_string(),
                device_id: "0000000000000000".to_string(),
                sdk_version: 92012,
                package_name: "com.pocket.snh48.activity".to_string(),
            },
            sender,
        );
        let err = client.connect().await.unwrap_err();
        assert!(err.contains("聊天室连接参数无效"));
    }
}
