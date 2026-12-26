//! 开发调试：绕过小房间门禁，直接读取 QChat 24/16 历史消息（对照 Electron `dev/room-qchat-history.ts`）。
//!
//! 仅 debug 构建注册 IPC；生产构建不编译本模块。

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::Value;

use crate::nim::{decode_properties_at, read_varint};
use crate::nim_qchat::{QChatRawMessage, is_fatal_auth_error, qchat_message_from_properties};
use crate::pocket::PocketAccount;
use crate::room_qchat::RoomQChatSessions;

const SERVICE_QCHAT: u8 = 24;
const CMD_QCHAT_HISTORY: u8 = 16;
const HISTORY_REQUEST_TIMEOUT_MS: u64 = 12_000;
const HISTORY_SESSION_IDLE_MS: u64 = 60_000;
const PROPERTY_LIST_MAX_COUNT: usize = 1000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone)]
struct NormalizedQuery {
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
struct HistoryPage {
    messages: Vec<QChatRawMessage>,
    has_more: bool,
    next_time: i64,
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

fn normalize_query(raw: &Value) -> Result<NormalizedQuery, String> {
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
            if trimmed == "0" {
                String::new()
            } else if trimmed.is_empty() {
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

fn build_history_properties(query: &NormalizedQuery) -> BTreeMap<u32, Vec<u8>> {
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

fn decode_history(body: &[u8]) -> Result<Vec<QChatRawMessage>, String> {
    Ok(decode_property_list(body)?
        .iter()
        .map(qchat_message_from_properties)
        .collect())
}

/// 读取房间 QChat 历史消息（24/16），返回 `{messages, hasMore, nextTime}`。
pub async fn fetch_history(
    pocket: &PocketAccount,
    room_qchat: &RoomQChatSessions,
    device_id: &str,
    subscriber: &str,
    raw: Value,
) -> Result<Value, String> {
    let query = normalize_query(&raw)?;
    if !room_qchat.has_subscription(&query.server_id, &query.channel_id, subscriber, Some(true)) {
        return Err("房间历史预览尚未订阅，请重试".to_string());
    }
    let auth_generation = pocket.session_generation();
    let credentials = pocket.im_credentials().await?;
    if pocket.session_generation() != auth_generation {
        return Err("登录状态已变更，请重试".to_string());
    }
    let profile = pocket.auth_state().client_profile;
    let http = crate::net::new_nim_client()?;
    let auth_expired = Arc::new(AtomicBool::new(false));
    let auth_expired_in_connect = auth_expired.clone();
    let query_in_task = query.clone();
    let pocket_generation = auth_generation;
    let pocket_ref = pocket;
    let result = room_qchat
        .with_client(
            credentials,
            &profile,
            device_id,
            http,
            HISTORY_SESSION_IDLE_MS,
            Some(Arc::new(move |err| {
                if is_fatal_auth_error(&err.message, err.code) {
                    auth_expired_in_connect.store(true, Ordering::Relaxed);
                }
            })),
            move |client| async move {
                if pocket_ref.session_generation() != pocket_generation {
                    return Err("登录状态已变更，请重试".to_string());
                }
                let properties = build_history_properties(&query_in_task);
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
                    if (!message.server_id.is_empty()
                        && message.server_id != query_in_task.server_id)
                        || (!message.channel_id.is_empty()
                            && message.channel_id != query_in_task.channel_id)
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
                let has_more = messages.len() as u64 >= query_in_task.limit && oldest_time > 0;
                let next_time = if has_more { oldest_time } else { 0 };
                serde_json::to_value(HistoryPage {
                    messages,
                    has_more,
                    next_time,
                })
                .map_err(|err| err.to_string())
            },
        )
        .await;
    match result {
        Ok(value) => Ok(value),
        Err(err) => {
            if auth_expired.load(Ordering::Relaxed)
                && pocket.session_generation() == auth_generation
            {
                pocket.expire();
                return Err("登录已过期，请重新登录口袋48账号".to_string());
            }
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_query_validates_ids_and_times() {
        let query = normalize_query(&json!({
            "serverId": " 10001 ",
            "channelId": "20002",
            "beginTime": 10,
            "endTime": 20,
            "excludeMsgId": "0",
            "limit": 0,
            "reverse": true
        }))
        .unwrap();
        assert_eq!(query.server_id, "10001");
        assert_eq!(query.channel_id, "20002");
        assert_eq!(query.begin_time, 10);
        assert_eq!(query.end_time, 20);
        assert_eq!(query.exclude_msg_id, "");
        assert_eq!(query.limit, 100);
        assert!(query.reverse);

        assert!(normalize_query(&json!({ "serverId": "0", "channelId": "2" })).is_err());
        assert!(
            normalize_query(&json!({
                "serverId": "1",
                "channelId": "2",
                "beginTime": 30,
                "endTime": 20
            }))
            .is_err()
        );
        assert!(
            normalize_query(&json!({
                "serverId": "1",
                "channelId": "2",
                "excludeMsgId": "abc"
            }))
            .is_err()
        );
    }

    #[test]
    fn build_history_properties_matches_protocol() {
        let query = NormalizedQuery {
            server_id: "1".to_string(),
            channel_id: "2".to_string(),
            begin_time: 3,
            end_time: 4,
            exclude_msg_id: "5".to_string(),
            limit: 100,
            reverse: true,
        };
        let properties = build_history_properties(&query);
        assert_eq!(properties.get(&1).unwrap().as_slice(), b"1".as_slice());
        assert_eq!(properties.get(&2).unwrap().as_slice(), b"2".as_slice());
        assert_eq!(properties.get(&3).unwrap().as_slice(), b"3".as_slice());
        assert_eq!(properties.get(&4).unwrap().as_slice(), b"4".as_slice());
        assert_eq!(properties.get(&5).unwrap().as_slice(), b"5".as_slice());
        assert_eq!(properties.get(&6).unwrap().as_slice(), b"100".as_slice());
        assert_eq!(properties.get(&7).unwrap().as_slice(), b"1".as_slice());
    }

    #[test]
    fn decode_property_list_reads_multiple_messages() {
        let mut body = crate::nim::encode_varint(2);
        let first = crate::nim::encode_properties(&[
            (1, "100".to_string()),
            (2, "200".to_string()),
            (14, "9001".to_string()),
        ]);
        let second = crate::nim::encode_properties(&[
            (1, "100".to_string()),
            (2, "200".to_string()),
            (14, "9002".to_string()),
        ]);
        body.extend_from_slice(&first);
        body.extend_from_slice(&second);
        let messages = decode_history(&body).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].msg_id_server, "9001");
        assert_eq!(messages[1].msg_id_server, "9002");
        assert!(decode_history(&[2]).is_err());
        assert_eq!(decode_history(&[]).unwrap().len(), 0);
    }
}
