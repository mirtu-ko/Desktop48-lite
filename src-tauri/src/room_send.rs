//! 房间发送报文（业务层）：发言者 `ext` 快照 + 回复附件。
//!
//! 与 `nim_qchat::build_message_body` 分工：那边是传输层属性表，这边是口袋客户端拼的 JSON 字符串。
//! 两者都只在 Rust 完成——渲染层永远拿不到报文细节，改协议不用动界面。

use rand::Rng;

use crate::nim_qchat::QChatSendInput;
use crate::pocket::RoomSenderProfile;

/// 被回复消息摘要（回复态 attachment 用）。
#[derive(Clone, Debug, Default)]
pub struct ReplyTarget {
    pub msg_id_client: String,
    pub sender_name: String,
    pub text: String,
    pub gift_info: Option<serde_json::Value>,
}

/// 清洗正文：剔除控制符（保留 `\t \n \r`，口径同口袋客户端）并 trim。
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

/// 客户端消息 ID：32 位小写 hex（服务端按它与推送 / HTTP 回包去重）。
pub fn new_msg_id_client() -> String {
    let mut rng = rand::thread_rng();
    (0..32)
        .map(|_| {
            let value: u8 = rng.gen_range(0..16);
            char::from_digit(value as u32, 16).unwrap_or('0')
        })
        .collect()
}

/// `ext`：发言者资料快照（`channelRole` 默认；`bubbleId` 透传房间生效气泡，空串回落 `'0'`）。
pub fn build_sender_ext(profile: &RoomSenderProfile, bubble_id: &str) -> String {
    let skin_id = bubble_id.trim();
    let skin_id = if skin_id.is_empty() { "0" } else { skin_id };
    let mut user = serde_json::Map::new();
    // 官方客户端把 userId 当 long 发（QChat 里是数字）；纯数字才转，异常值原样保留。
    let user_id = profile
        .user_id
        .parse::<i64>()
        .map(|id| serde_json::json!(id))
        .unwrap_or_else(|_| serde_json::json!(profile.user_id));
    user.insert("userId".into(), user_id);
    user.insert("nickName".into(), serde_json::json!(profile.nickname));
    user.insert("teamLogo".into(), serde_json::json!(profile.team_logo));
    user.insert("avatar".into(), serde_json::json!(profile.avatar));
    user.insert("level".into(), serde_json::json!(profile.level));
    user.insert("roleId".into(), serde_json::json!(profile.role_id));
    user.insert("vip".into(), serde_json::json!(profile.vip));
    user.insert("pfUrl".into(), serde_json::json!(profile.pf_url));
    // 徽章恒为数组（没有徽章也发 []），与 7.1.44 客户端一致。
    user.insert("badge".into(), serde_json::json!(profile.badge));
    serde_json::json!({
        "module": "QCHAT",
        "channelRole": 0,
        "user": user,
        "bubbleId": skin_id,
    })
    .to_string()
}

/// 组装发送入参：纯文本走 body；回复走 attachment（custom，正文放 `replyInfo.text`）。
pub fn build_send_input(
    server_id: &str,
    channel_id: &str,
    text: &str,
    reply: Option<&ReplyTarget>,
    profile: &RoomSenderProfile,
    bubble_id: &str,
) -> Result<QChatSendInput, String> {
    let text = normalize_room_text(text);
    if text.is_empty() {
        return Err("请输入消息内容".to_string());
    }
    let base = QChatSendInput {
        server_id: server_id.to_string(),
        channel_id: channel_id.to_string(),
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
    let reply_message_id = reply.msg_id_client.trim().to_string();
    if reply_message_id.is_empty() {
        return Err("缺少被回复消息 ID".to_string());
    }
    let reply_name = match reply.sender_name.trim() {
        "" => "用户".to_string(),
        name => name.to_string(),
    };
    let reply_text = normalize_room_text(&reply.text);
    let mut reply_info = serde_json::Map::new();
    reply_info.insert("replyName".into(), serde_json::json!(reply_name));
    reply_info.insert("replyText".into(), serde_json::json!(reply_text));
    reply_info.insert("replyMessageId".into(), serde_json::json!(reply_message_id));
    let has_gift = reply.gift_info.is_some();
    if let Some(gift) = &reply.gift_info {
        reply_info.insert("giftInfo".into(), gift.clone());
    }
    reply_info.insert("text".into(), serde_json::json!(text));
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
    fn empty_text_and_missing_reply_id_are_rejected() {
        assert!(build_send_input("1", "2", "   ", None, &profile(), "0").is_err());
        let reply = ReplyTarget {
            msg_id_client: String::new(),
            sender_name: "x".into(),
            text: "y".into(),
            gift_info: None,
        };
        assert_eq!(
            build_send_input("1", "2", "hi", Some(&reply), &profile(), "0").unwrap_err(),
            "缺少被回复消息 ID"
        );
    }

    #[test]
    fn gift_reply_uses_gift_reply_info() {
        let reply = ReplyTarget {
            msg_id_client: "abc".into(),
            sender_name: "x".into(),
            text: "y".into(),
            gift_info: Some(serde_json::json!({ "giftId": 1 })),
        };
        let input = build_send_input("1", "2", "谢谢", Some(&reply), &profile(), "0").unwrap();
        let attachment: serde_json::Value = serde_json::from_str(&input.attachment).unwrap();
        assert_eq!(attachment["messageType"], "GIFTREPLY");
        assert_eq!(attachment["giftReplyInfo"]["giftInfo"]["giftId"], 1);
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
}
