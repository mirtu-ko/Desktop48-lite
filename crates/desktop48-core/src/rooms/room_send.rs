//! Controlled Pocket room text sending (protocol + validation).
//!
//! Shared by Tauri-compatible tooling and NSH. Nothing here performs network IO;
//! callers must supply an authenticated, already-subscribed QChat client and keep
//! bearer tokens outside all DTOs.

use rand::Rng;

use crate::nim_qchat::{QChatSendInput, QChatSendResult};
use crate::room_read::RoomMessage;

/// The Pocket UI lets people type at most 500 characters.
pub const MAX_ROOM_TEXT_CHARS: usize = 500;

/// Sender snapshot embedded in QChat `ext.user`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoomSenderProfile {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    pub level: i64,
    pub role_id: i64,
    pub vip: bool,
    pub pf_url: String,
    pub team_logo: String,
    pub badge: Vec<String>,
}

/// Summary of the message being replied to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReplyTarget {
    pub msg_id_client: String,
    pub sender_name: String,
    pub text: String,
    pub gift_info: Option<serde_json::Value>,
}

/// Strip control characters (keeping tab/newline/CR), then trim.
pub fn normalize_room_text(value: &str) -> String {
    value
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            (code >= 0x20 || code == 0x09 || code == 0x0A || code == 0x0D) && code != 0x7F
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// 32 lowercase hex characters; used to deduplicate echoes and pushes.
pub fn new_msg_id_client() -> String {
    let mut rng = rand::thread_rng();
    (0..32)
        .map(|_| {
            let value: u8 = rng.gen_range(0..16);
            char::from_digit(value as u32, 16).unwrap_or('0')
        })
        .collect()
}

/// Build the JSON snapshot for `ext.user` (`bubbleId` defaults to `"0"` when blank).
pub fn build_sender_ext(profile: &RoomSenderProfile, bubble_id: &str) -> String {
    let skin_id = bubble_id.trim();
    let skin_id = if skin_id.is_empty() { "0" } else { skin_id };
    let mut user = serde_json::Map::new();
    let user_id = profile
        .user_id
        .parse::<i64>()
        .map(serde_json::Value::from)
        .unwrap_or_else(|_| serde_json::Value::from(profile.user_id.clone()));
    user.insert("userId".into(), user_id);
    user.insert("nickName".into(), profile.nickname.clone().into());
    user.insert("teamLogo".into(), profile.team_logo.clone().into());
    user.insert("avatar".into(), profile.avatar.clone().into());
    user.insert("level".into(), profile.level.into());
    user.insert("roleId".into(), profile.role_id.into());
    user.insert("vip".into(), profile.vip.into());
    user.insert("pfUrl".into(), profile.pf_url.clone().into());
    user.insert("badge".into(), profile.badge.clone().into());
    serde_json::json!({
        "module": "QCHAT",
        "channelRole": 0,
        "user": user,
        "bubbleId": skin_id,
    })
    .to_string()
}

/// Validate and build a send request. Plain text goes in `body`; replies use a custom attachment.
pub fn build_send_input(
    server_id: &str,
    channel_id: &str,
    text: &str,
    reply: Option<&ReplyTarget>,
    profile: &RoomSenderProfile,
    bubble_id: &str,
) -> Result<QChatSendInput, String> {
    if server_id.trim().is_empty() || channel_id.trim().is_empty() {
        return Err("缺少房间服务器或频道 ID".to_string());
    }
    let text = normalize_room_text(text);
    if text.is_empty() {
        return Err("请输入消息内容".to_string());
    }
    if text.chars().count() > MAX_ROOM_TEXT_CHARS {
        return Err(format!("消息过长（最多 {MAX_ROOM_TEXT_CHARS} 字）"));
    }
    let base = QChatSendInput {
        server_id: server_id.trim().to_string(),
        channel_id: channel_id.trim().to_string(),
        ext: build_sender_ext(profile, bubble_id),
        msg_id_client: new_msg_id_client(),
        ..Default::default()
    };
    let Some(reply) = reply else {
        return Ok(QChatSendInput {
            msg_type: 0,
            body: text,
            ..base
        });
    };
    let reply_message_id = reply.msg_id_client.trim();
    if reply_message_id.is_empty() {
        return Err("缺少被回复消息 ID".to_string());
    }
    let reply_name = match reply.sender_name.trim() {
        "" => "用户".to_string(),
        name => name.to_string(),
    };
    let mut reply_info = serde_json::Map::new();
    reply_info.insert("replyName".into(), reply_name.into());
    reply_info.insert("replyText".into(), normalize_room_text(&reply.text).into());
    reply_info.insert("replyMessageId".into(), reply_message_id.into());
    let has_gift = reply.gift_info.is_some();
    if let Some(gift) = &reply.gift_info {
        reply_info.insert("giftInfo".into(), gift.clone());
    }
    reply_info.insert("text".into(), text.into());
    let attachment = if has_gift {
        serde_json::json!({ "giftReplyInfo": reply_info, "messageType": "GIFTREPLY" })
    } else {
        serde_json::json!({ "replyInfo": reply_info, "messageType": "REPLY" })
    };
    Ok(QChatSendInput {
        msg_type: 100,
        attachment: attachment.to_string(),
        ..base
    })
}

/// Build the local echo shown immediately after a successful send.
pub fn build_local_echo(
    input: &QChatSendInput,
    result: &QChatSendResult,
    profile: &RoomSenderProfile,
    bubble_id: &str,
) -> RoomMessage {
    let msg_id_client = if result.msg_id_client.trim().is_empty() {
        input.msg_id_client.clone()
    } else {
        result.msg_id_client.clone()
    };
    let id = if msg_id_client.trim().is_empty() {
        result.msg_id_server.clone()
    } else {
        msg_id_client.clone()
    };
    let attachment = if input.msg_type == 0 {
        None
    } else {
        serde_json::from_str::<serde_json::Value>(input.attachment.trim()).ok()
    };
    let gift_reply = attachment.as_ref().and_then(|v| v.get("giftReplyInfo"));
    let reply_info = attachment
        .as_ref()
        .and_then(|v| v.get("replyInfo").or_else(|| v.get("giftReplyInfo")));
    let (text, reply_to_name, reply_to_text, reply_to_message_id, reply_is_gift) =
        if let Some(info) = reply_info {
            let reply_name = info
                .get("replyName")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or("用户")
                .to_string();
            let raw_reply_text = info
                .get("replyText")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            let reply_gift = info.get("giftInfo");
            let reply_text = if raw_reply_text.is_empty() {
                let name = reply_gift
                    .and_then(|gift| gift.get("giftName"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default();
                let count = reply_gift
                    .and_then(|gift| gift.get("giftNum").or_else(|| gift.get("num")))
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(0);
                if name.is_empty() {
                    String::new()
                } else if count > 1 {
                    format!("[礼物] {name} x{count}")
                } else {
                    format!("[礼物] {name}")
                }
            } else {
                raw_reply_text.clone()
            };
            let own_text = info
                .get("text")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("[回复消息]")
                .to_string();
            let reply_message_id = info
                .get("replyMessageId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let is_gift =
                gift_reply.is_some() || (raw_reply_text.is_empty() && reply_gift.is_some());
            (own_text, reply_name, reply_text, reply_message_id, is_gift)
        } else {
            (
                input.body.clone(),
                String::new(),
                String::new(),
                String::new(),
                false,
            )
        };
    RoomMessage {
        id,
        msg_type: if input.msg_type == 0 {
            "TEXT"
        } else {
            "QCHAT_CUSTOM"
        }
        .to_string(),
        kind: if input.msg_type == 0 { "text" } else { "reply" }.to_string(),
        text,
        user_id: profile.user_id.clone(),
        nick: profile.nickname.clone(),
        avatar: profile.avatar.clone(),
        avatar_frame: crate::api::source_url(&profile.pf_url),
        bubble_id: {
            let trimmed = bubble_id.trim();
            if trimmed.is_empty() || trimmed == "0" {
                String::new()
            } else {
                trimmed.to_string()
            }
        },
        level: profile.level,
        role_id: profile.role_id,
        is_member: profile.role_id > 0,
        msg_time_ms: result.time,
        msg_id_server: result.msg_id_server.clone(),
        msg_id_client,
        reply_to_name,
        reply_to_text,
        reply_to_message_id,
        reply_is_gift,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> RoomSenderProfile {
        RoomSenderProfile {
            user_id: "1001".into(),
            nickname: "测试".into(),
            avatar: "https://example.com/a.png".into(),
            level: 12,
            role_id: 3,
            vip: true,
            pf_url: "https://example.com/p".into(),
            team_logo: "logo".into(),
            badge: vec!["snh48".into()],
        }
    }

    #[test]
    fn text_message_uses_body() {
        let input = build_send_input("1", "2", " 你好\u{7} ", None, &profile(), "0").unwrap();
        assert_eq!(input.body, "你好");
        assert_eq!(input.msg_type, 0);
        assert!(input.attachment.is_empty());
        assert_eq!(input.msg_id_client.len(), 32);
        assert!(
            input
                .msg_id_client
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
        );
        assert!(input.ext.contains("\"module\":\"QCHAT\""));
        assert!(input.ext.contains("\"badge\":[\"snh48\"]"));
    }

    #[test]
    fn bubble_id_is_passed_through_and_blank_falls_back_to_zero() {
        let ext: serde_json::Value =
            serde_json::from_str(&build_sender_ext(&profile(), "338785331586015244")).unwrap();
        assert_eq!(ext["bubbleId"], "338785331586015244");
        let blank: serde_json::Value =
            serde_json::from_str(&build_sender_ext(&profile(), "   ")).unwrap();
        assert_eq!(blank["bubbleId"], "0");
    }

    #[test]
    fn empty_and_overlong_text_are_rejected() {
        assert_eq!(
            build_send_input("1", "2", "   ", None, &profile(), "0").unwrap_err(),
            "请输入消息内容"
        );
        let too_long = "字".repeat(MAX_ROOM_TEXT_CHARS + 1);
        assert!(build_send_input("1", "2", &too_long, None, &profile(), "0").is_err());
        assert!(build_send_input("", "2", "hi", None, &profile(), "0").is_err());
    }

    #[test]
    fn reply_message_uses_attachment() {
        let reply = ReplyTarget {
            msg_id_client: "abc".into(),
            sender_name: " ".into(),
            text: "原消息".into(),
            gift_info: None,
        };
        let input = build_send_input("1", "2", "回复你", Some(&reply), &profile(), "0").unwrap();
        assert_eq!(input.msg_type, 100);
        assert!(input.body.is_empty());
        let attachment: serde_json::Value = serde_json::from_str(&input.attachment).unwrap();
        assert_eq!(attachment["messageType"], "REPLY");
        assert_eq!(attachment["replyInfo"]["replyName"], "用户");
        assert_eq!(attachment["replyInfo"]["text"], "回复你");
    }

    #[test]
    fn local_echo_uses_client_id_and_time() {
        let input = build_send_input("1", "2", "hi", None, &profile(), "42").unwrap();
        let result = QChatSendResult {
            msg_id_client: input.msg_id_client.clone(),
            msg_id_server: "srv-1".into(),
            time: 1234,
        };
        let echo = build_local_echo(&input, &result, &profile(), "42");
        assert_eq!(echo.id, input.msg_id_client);
        assert_eq!(echo.text, "hi");
        assert_eq!(echo.nick, "测试");
        assert_eq!(echo.msg_time_ms, 1234);
        assert_eq!(echo.msg_id_server, "srv-1");
        assert_eq!(echo.bubble_id, "42");
        assert_eq!(echo.avatar_frame, "https://example.com/p");
    }

    #[test]
    fn local_echo_reply_uses_attachment_summary() {
        let reply = ReplyTarget {
            msg_id_client: "client-abc".into(),
            sender_name: "原发送者".into(),
            text: "被回复的消息".into(),
            gift_info: None,
        };
        let input = build_send_input("1", "2", "回复你", Some(&reply), &profile(), "0").unwrap();
        let result = QChatSendResult {
            msg_id_client: input.msg_id_client.clone(),
            msg_id_server: "srv-2".into(),
            time: 2345,
        };
        let echo = build_local_echo(&input, &result, &profile(), "0");
        assert_eq!(echo.kind, "reply");
        assert_eq!(echo.text, "回复你");
        assert_eq!(echo.msg_id_client, input.msg_id_client);
        assert_eq!(echo.msg_id_server, "srv-2");
        assert_eq!(echo.reply_to_name, "原发送者");
        assert_eq!(echo.reply_to_text, "被回复的消息");
        assert_eq!(echo.reply_to_message_id, "client-abc");
        assert!(!echo.reply_is_gift);
        assert_eq!(echo.bubble_id, "");
    }
}
