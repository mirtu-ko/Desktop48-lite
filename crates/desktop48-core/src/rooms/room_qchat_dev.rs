//! 小房间 QChat 只读预览：通过 24/16 历史接口读取消息（开发 / 只读预览用）。
//! 只读历史，不订阅推送，也不解除门禁。

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use crate::nim::{decode_properties_at, read_varint};
use crate::nim_qchat::{NimQChatClient, QChatRawMessage, qchat_message_from_properties};

const SERVICE_QCHAT: u8 = 24;
const CMD_QCHAT_HISTORY: u8 = 16;
const HISTORY_REQUEST_TIMEOUT_MS: u64 = 12_000;
const PROPERTY_LIST_MAX_COUNT: usize = 1000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone)]
pub struct NormalizedQuery {
    server_id: String,
    channel_id: String,
    begin_time: u64,
    end_time: u64,
    exclude_msg_id: String,
    limit: u64,
    reverse: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub messages: Vec<QChatRawMessage>,
    pub has_more: bool,
    pub next_time: i64,
}

fn is_positive_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.as_bytes()[0] != b'0'
}

fn read_time(value: Option<&Value>, field: &str) -> Result<u64, String> {
    let Some(value) = value else {
        return Ok(0);
    };
    if value.is_null() {
        return Ok(0);
    }
    let Some(number) = value.as_u64() else {
        return Err(format!("{field} 无效"));
    };
    if number > MAX_SAFE_INTEGER {
        return Err(format!("{field} 无效"));
    }
    Ok(number)
}

pub fn normalize_query(raw: &Value) -> Result<NormalizedQuery, String> {
    let Some(object) = raw.as_object() else {
        return Err("历史消息查询参数无效".to_string());
    };
    let server_id = object
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let channel_id = object
        .get("channelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    if !is_positive_id(&server_id) || !is_positive_id(&channel_id) {
        return Err("缺少有效的房间 serverId / channelId".to_string());
    }
    let begin_time = read_time(object.get("beginTime"), "beginTime")?;
    let end_time = read_time(object.get("endTime"), "endTime")?;
    if end_time > 0 && begin_time > end_time {
        return Err("历史消息时间范围无效".to_string());
    }
    let exclude_msg_id = match object.get("excludeMsgId") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            if trimmed == "0" || trimmed.is_empty() {
                String::new()
            } else if is_positive_id(trimmed) {
                trimmed.to_string()
            } else {
                return Err("excludeMsgId 参数无效".to_string());
            }
        }
        Some(_) => return Err("excludeMsgId 参数无效".to_string()),
    };
    let limit = match object.get("limit") {
        None | Some(Value::Null) => 100,
        Some(value) => {
            let number = match value {
                Value::Number(number) => number.as_f64(),
                Value::String(text) => text.trim().parse::<f64>().ok(),
                Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
                _ => None,
            };
            match number {
                Some(number) if number.is_finite() => {
                    let truncated = number.trunc() as i64;
                    if truncated == 0 {
                        100
                    } else {
                        truncated.clamp(1, 100) as u64
                    }
                }
                _ => 100,
            }
        }
    };
    let reverse = object
        .get("reverse")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(NormalizedQuery {
        server_id,
        channel_id,
        begin_time,
        end_time,
        exclude_msg_id,
        limit,
        reverse,
    })
}

pub fn build_history_properties(query: &NormalizedQuery) -> BTreeMap<u32, Vec<u8>> {
    let mut properties = BTreeMap::new();
    properties.insert(1, query.server_id.as_bytes().to_vec());
    properties.insert(2, query.channel_id.as_bytes().to_vec());
    properties.insert(3, query.begin_time.to_string().into_bytes());
    properties.insert(4, query.end_time.to_string().into_bytes());
    if !query.exclude_msg_id.is_empty() {
        properties.insert(5, query.exclude_msg_id.as_bytes().to_vec());
    }
    properties.insert(6, query.limit.to_string().into_bytes());
    properties.insert(
        7,
        if query.reverse {
            b"1".to_vec()
        } else {
            b"0".to_vec()
        },
    );
    properties
}

fn decode_property_list(body: &[u8]) -> Result<Vec<BTreeMap<u32, Vec<u8>>>, String> {
    if body.is_empty() {
        return Ok(Vec::new());
    }
    let Some((count, size)) = read_varint(body, 0) else {
        return Err("云信历史消息条数无效".to_string());
    };
    if count == 0 {
        return Ok(Vec::new());
    }
    if count as usize > PROPERTY_LIST_MAX_COUNT {
        return Err("云信历史消息条数无效".to_string());
    }
    let mut offset = size;
    let mut list = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let Some((properties, next)) = decode_properties_at(body, offset) else {
            return Err("云信历史消息属性不完整".to_string());
        };
        if properties.is_empty() {
            return Err("云信历史消息属性无效".to_string());
        }
        list.push(properties);
        offset = next;
    }
    Ok(list)
}

pub fn decode_history(body: &[u8]) -> Result<Vec<QChatRawMessage>, String> {
    Ok(decode_property_list(body)?
        .iter()
        .map(qchat_message_from_properties)
        .collect())
}

/// 读取房间 QChat 历史消息（24/16），复用共享 QChat 连接，返回 `{messages, hasMore, nextTime}`。
pub async fn fetch_history(client: &NimQChatClient, raw: Value) -> Result<HistoryPage, String> {
    let query = normalize_query(&raw)?;
    let properties = build_history_properties(&query);
    let body = client
        .request_service(
            SERVICE_QCHAT,
            CMD_QCHAT_HISTORY,
            &properties,
            "读取房间历史消息失败",
            Some(HISTORY_REQUEST_TIMEOUT_MS),
        )
        .await
        .map_err(|err| err.to_string())?;
    let mut messages: Vec<QChatRawMessage> = Vec::new();
    for message in decode_history(&body)? {
        if (!message.server_id.is_empty() && message.server_id != query.server_id)
            || (!message.channel_id.is_empty() && message.channel_id != query.channel_id)
        {
            return Err("云信历史消息与当前频道不一致".to_string());
        }
        messages.push(message);
    }
    messages.sort_by(|left, right| {
        right
            .time
            .cmp(&left.time)
            .then_with(|| right.msg_id_server.cmp(&left.msg_id_server))
    });
    let oldest_time = messages.last().map(|message| message.time).unwrap_or(0);
    let has_more = messages.len() as u64 >= query.limit && oldest_time > 0;
    let next_time = if has_more { oldest_time } else { 0 };
    Ok(HistoryPage {
        messages,
        has_more,
        next_time,
    })
}
