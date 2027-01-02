//! 口袋聊天室 13/7 原始报文抓包（对照 Electron `pocket-danmaku.ts` 的抓包逻辑）。
//!
//! 纯诊断用途：默认关闭，可通过开发调试设置页或环境变量 `POCKET_DANMAKU_CAPTURE=1` 开启；
//! 开启后把每条收到的 13/7 帧（含 base64 原始体与归一消息）追加写入系统临时目录的
//! `desktop48-pocket-raw.ndjson`。

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;

use crate::app_log::log_line;
use crate::nim::ChatMessage;
use crate::nim_chatroom::ChatroomMessageTrace;

pub const CAPTURE_FILE_NAME: &str = "desktop48-pocket-raw.ndjson";

const WATCH_TYPES: &[&str] = &[
    "BARRAGE_MEMBER",
    "BARRAGE_SUPERMAN",
    "BARRAGE_PAY",
    "BARRAGE_STARTWO",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketDanmakuCaptureDevState {
    pub enabled: bool,
    pub file: String,
}

struct CaptureState {
    enabled: bool,
    announced: bool,
}

static STATE: LazyLock<Mutex<CaptureState>> = LazyLock::new(|| {
    Mutex::new(CaptureState {
        enabled: std::env::var("POCKET_DANMAKU_CAPTURE").as_deref() == Ok("1"),
        announced: false,
    })
});

static FILE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn capture_path() -> PathBuf {
    std::env::temp_dir().join(CAPTURE_FILE_NAME)
}

fn lock_state() -> std::sync::MutexGuard<'static, CaptureState> {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn current_state() -> PocketDanmakuCaptureDevState {
    PocketDanmakuCaptureDevState {
        enabled: lock_state().enabled,
        file: capture_path().to_string_lossy().into_owned(),
    }
}

pub fn get_state() -> PocketDanmakuCaptureDevState {
    current_state()
}

pub fn set_enabled(enabled: bool) -> PocketDanmakuCaptureDevState {
    let changed = {
        let mut state = lock_state();
        if state.enabled == enabled {
            false
        } else {
            state.enabled = enabled;
            state.announced = enabled;
            true
        }
    };
    if changed {
        let file = capture_path();
        if enabled {
            log_line(&format!(
                "[pocket-danmaku] 原始报文抓包已开启: {}",
                file.display()
            ));
        } else {
            log_line("[pocket-danmaku] 原始报文抓包已关闭");
        }
    }
    current_state()
}

pub fn describe_watched_message(message: &ChatMessage) -> String {
    if message.msg_type == 10 {
        return "tip(10)".to_string();
    }
    if message.msg_type != 0 && message.msg_type != 100 {
        return format!("msgType={}", message.msg_type);
    }
    if message.custom.trim().is_empty() {
        return String::new();
    }
    let Ok(extension) = serde_json::from_str::<Value>(&message.custom) else {
        return String::new();
    };
    let message_type = extension
        .get("messageType")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    if WATCH_TYPES.contains(&message_type.as_str()) {
        return message_type;
    }
    let Some(role) = extension
        .get("user")
        .and_then(|user| user.get("roleId"))
        .filter(|role| !role.is_null())
    else {
        return String::new();
    };
    let role_text = match role {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    if !is_default_role(role) {
        let label = if message_type.is_empty() {
            "?"
        } else {
            message_type.as_str()
        };
        return format!("{label} roleId={role_text}");
    }
    String::new()
}

fn is_default_role(role: &Value) -> bool {
    match role {
        Value::Number(number) => number.as_f64() == Some(1.0),
        Value::String(text) => text.trim().parse::<f64>().ok() == Some(1.0),
        _ => false,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureFrame {
    service_id: u8,
    command_id: u8,
    serial: i16,
    result_code: i16,
    body_len: usize,
    body_text: String,
    body_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureRecord<'a> {
    at: i64,
    chatroom_id: &'a str,
    live_id: &'a str,
    status: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    frame: CaptureFrame,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'a ChatMessage>,
}

pub fn capture_message_trace(chatroom_id: &str, live_id: &str, trace: &ChatroomMessageTrace) {
    let announce = {
        let mut state = lock_state();
        if !state.enabled {
            return;
        }
        let first = !state.announced;
        state.announced = true;
        first
    };
    let file = capture_path();
    if announce {
        log_line(&format!(
            "[pocket-danmaku] 原始报文抓包已开启: {}",
            file.display()
        ));
    }

    match trace.status {
        "decode-error" => log_line(&format!(
            "[pocket-danmaku] 抓到无法解析的 13/7 帧: chatroom={chatroom_id} serial={} body={}B error={}",
            trace.serial,
            trace.body.len(),
            trace.error.as_deref().unwrap_or("?"),
        )),
        _ => {
            if let Some(message) = &trace.message {
                let watched = describe_watched_message(message);
                if !watched.is_empty() {
                    log_line(&format!(
                        "[pocket-danmaku] 抓到特殊报文 {watched}: chatroom={chatroom_id} uuid={} status={}",
                        if message.uuid.is_empty() {
                            "∅"
                        } else {
                            message.uuid.as_str()
                        },
                        trace.status,
                    ));
                }
                if trace.status == "duplicate" {
                    log_line(&format!(
                        "[pocket-danmaku] 抓到重复 uuid 报文: chatroom={chatroom_id} uuid={}",
                        message.uuid,
                    ));
                }
            }
        }
    }

    let record = CaptureRecord {
        at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as i64)
            .unwrap_or(0),
        chatroom_id,
        live_id,
        status: trace.status,
        error: trace.error.as_deref(),
        frame: CaptureFrame {
            service_id: trace.service_id,
            command_id: trace.command_id,
            serial: trace.serial,
            result_code: trace.result_code,
            body_len: trace.body.len(),
            body_text: String::from_utf8_lossy(&trace.body).into_owned(),
            body_base64: base64::engine::general_purpose::STANDARD.encode(&trace.body),
        },
        message: trace.message.as_ref(),
    };
    let Ok(mut line) = serde_json::to_string(&record) else {
        log_line("[pocket-danmaku] 原始报文序列化失败");
        return;
    };
    line.push('\n');
    let _guard = FILE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .and_then(|mut handle| handle.write_all(line.as_bytes()));
    if let Err(err) = result {
        log_line(&format!(
            "[pocket-danmaku] 原始报文落盘失败（{}）: {err}",
            file.display()
        ));
    }
}
