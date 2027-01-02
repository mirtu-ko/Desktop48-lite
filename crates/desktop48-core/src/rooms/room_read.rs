//! Minimal, read-only Pocket room API transport shared with NSH.
//! Uses the preview account bearer token only inside Rust and never returns it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::fsutil;
use crate::net::NetGate;
use crate::pocket_auth;

const MAP_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/star/server/map/get";
const DETAIL_URL: &str = "https://pocketapi.48.cn/im/api/seine/server/detail";
const ROOM_INFO_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/room/info";
const ROOM_ANSWER_VERIFY_URL: &str =
    "https://pocketapi.48.cn/im/api/v1/team/channel/question/answer/verify";
const HOMEOWNER_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/message/list/homeowner";
const ALL_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/message/list/all";
const ESSENCE_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/essence/message/list";
const LAST_MESSAGE_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/classic/last/message/get";
const SERVER_JUMP_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/server/jump";
const ROOM_MSG_DELETE_URL: &str = "https://pocketapi.48.cn/im/api/v1/team/msg/delete";
const FOLLOWED_IDS_URL: &str = "https://pocketapi.48.cn/user/api/v1/friendships/friends/id";
const FRIEND_ADD_URL: &str = "https://pocketapi.48.cn/user/api/v2/friendships/friends/add";
const FRIEND_REMOVE_URL: &str = "https://pocketapi.48.cn/user/api/v2/friendships/friends/remove";
/// 关注对象类型：1 = 成员（与旧版 pocket.rs 一致）。
const FOLLOW_TO_TYPE_MEMBER: i64 = 1;
const TEAM_TAB_LIST_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/tab/list";
const TEAM_SERVER_LIST_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/team/server/list";

/// 消息分页与被未读计数封顶共用的条数（与旧版 `ROOM_MESSAGE_LIMIT` 同值）。
pub const ROOM_MESSAGE_LIMIT: i64 = 50;
/// room/info 统一出口的短缓存（权限 / 门禁 / 题面 / 归属共用）。
const ROOM_INFO_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomChannel {
    pub channel_id: String,
    pub channel_name: String,
    pub last_message: String,
    pub last_sender: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomOverview {
    pub user_id: i64,
    pub server_id: String,
    pub server_name: String,
    pub server_icon: String,
    pub channels: Vec<RoomChannel>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomMessage {
    pub id: String,
    pub msg_type: String,
    pub kind: String,
    pub text: String,
    pub user_id: String,
    pub nick: String,
    pub avatar: String,
    #[serde(default)]
    pub avatar_frame: String,
    #[serde(default)]
    pub bubble_id: String,
    pub level: i64,
    pub role_id: i64,
    pub is_member: bool,
    pub msg_time_ms: i64,
    pub msg_id_server: String,
    #[serde(default)]
    pub msg_id_client: String,
    #[serde(default)]
    pub reply_to_name: String,
    #[serde(default)]
    pub reply_to_text: String,
    #[serde(default)]
    pub reply_to_message_id: String,
    #[serde(default)]
    pub reply_is_gift: bool,
    pub image_url: String,
    pub image_width: i64,
    pub image_height: i64,
    pub audio_url: String,
    pub audio_duration_ms: i64,
    #[serde(default)]
    pub video_url: String,
    #[serde(default)]
    pub video_poster: String,
    #[serde(default)]
    pub video_width: i64,
    #[serde(default)]
    pub video_height: i64,
    pub live_id: String,
    pub live_title: String,
    pub live_cover: String,
    pub live_short_path: String,
    #[serde(default)]
    pub live_type: i64,
    #[serde(default)]
    pub live_mode: i64,
    #[serde(default)]
    pub live_start_time: i64,
    #[serde(default)]
    pub live_is_playback: bool,
    pub gift_name: String,
    pub gift_count: i64,
    pub gift_icon: String,
    pub gift_user: String,
    #[serde(default)]
    pub share_url: String,
    #[serde(default)]
    pub share_cover: String,
    #[serde(default)]
    pub share_desc: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomMessagePage {
    pub messages: Vec<RoomMessage>,
    pub next_time: String,
}

/// 频道解析结果：`server/jump` 返回的成员主房间定位。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomChannelRef {
    pub server_id: String,
    pub channel_id: String,
}

/// 批量最新消息（未读检测触发锚与房间列表预览共用）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoomLastMessage {
    pub channel_id: String,
    pub server_id: String,
    pub star_name: String,
    pub msg_content: String,
    pub msg_key: String,
    pub msg_time: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_count: Option<i64>,
}

/// `seine/server/detail` 的频道元数据（小房间枚举与未读归属自愈用）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServerChannel {
    pub channel_id: String,
    pub channel_name: String,
    /// 0 = 系统频道，1 = 自定义频道；缺失 = 回包没给。
    pub channel_type: Option<i64>,
    /// `channelCustom.channelFunctionType`；空串 = 缺失。
    pub function_type: String,
    /// `channelCustom.channelIcon` 优先，其次 `icon`；空串 = 缺失。
    pub icon: String,
    /// 部分回包提供的房主 userId。
    pub owner_id: Option<i64>,
    /// `channelCustom` 原始 JSON（jumpPath / minaId / openType / channelStatus 等）；
    /// 空串 = 回包没给。与旧版透传口径一致。
    pub channel_custom: String,
}

/// 一个 server 下的全部频道与 server 资料（频道页签 / 右侧频道卡共用）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServerDetail {
    pub server_id: String,
    pub server_name: String,
    pub server_icon: String,
    /// `serverDefaultIcon`：serverIcon 缺失时的兜底头像（旧版同样保留）。
    pub server_default_icon: String,
    pub server_bg_wall_img: String,
    pub server_owner: String,
    pub server_owner_name: String,
    pub fans_num: String,
    pub guard_num: String,
    pub guard_icon: String,
    pub guard_name: String,
    pub visitor_follow_days: String,
    pub visitor_card_month_days: String,
    pub channels: Vec<ServerChannel>,
}

/// `room/info` 正常回包解析出的频道归属。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomOwner {
    pub channel_id: String,
    pub server_id: String,
    pub owner_id: i64,
}

/// `room/info` 正常回包里的发言权限与房间状态。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomPermission {
    /// 当前账号能否发文字（服务端已合并等级 / 身份组 / 房间设置 / 个人禁言）。
    pub send_text: bool,
    /// 只有服务端明确给出 `sendGift == true` 才为 true（送礼涉及扣费）。
    pub send_gift: bool,
    pub cd_time: i64,
    pub room_role: String,
    pub follow_flag: bool,
    /// `channelInfo.hasMsgBoard`：false = 房间关闭；None = 回包没给。
    pub has_msg_board: Option<bool>,
    pub channel_id: String,
    pub server_id: String,
    pub channel_name: String,
    pub owner_id: i64,
    pub owner_name: String,
    pub bg_img: String,
    pub user_chat_config_bg_img: String,
    pub room_bg_img: String,
    pub bubble_id: String,
}

/// `room/info` 统一状态契约（权限 / 门禁 / 暗号题面 / 关闭态单出口）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoomChannelState {
    Ok {
        permission: RoomPermission,
        closed: bool,
    },
    Gated {
        gate: RoomGate,
        question: Option<RoomQuestion>,
    },
    Missing {
        message: String,
    },
}

/// 小房间门禁类型（`room/info` 拦下时的业务原因）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomGateKind {
    /// 暗号题（2001），可本地作答。
    Question,
    /// 赠送鸡腿门槛（纯文本）。
    ChickenLeg,
    /// 贡献 / 守护门槛（2002 / 2003）。
    Contribution,
    Unknown,
}

impl RoomGateKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Question => "question",
            Self::ChickenLeg => "chicken-leg",
            Self::Contribution => "contribution",
            Self::Unknown => "unknown",
        }
    }

    /// 已实测可能是成员小房间的门禁：只认暗号与赠送鸡腿。
    pub fn is_small_room(self) -> bool {
        matches!(self, Self::Question | Self::ChickenLeg)
    }
}

/// 一道门禁的定性结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomGate {
    pub kind: RoomGateKind,
    pub status: Option<i64>,
    pub message: String,
}

/// 小房间的暗号问题（`room/info` 被暗号拦下时，回包 message 内嵌 JSON 信封）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomQuestion {
    pub question_id: String,
    pub question: String,
}

/// 提交暗号的结果：只有服务端明确通过才算解锁；接口不可用时 `reason = "unverified"`。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomAnswerResult {
    pub ok: bool,
    pub via: String,
    pub reason: String,
    pub message: String,
}

impl RoomAnswerResult {
    fn ok(via: &str) -> Self {
        Self {
            ok: true,
            via: via.to_string(),
            reason: String::new(),
            message: String::new(),
        }
    }

    fn fail(reason: &str, message: &str) -> Self {
        Self {
            ok: false,
            via: String::new(),
            reason: reason.to_string(),
            message: message.to_string(),
        }
    }
}

/// `room/info` 业务失败：服务端原文 + 定性门禁。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomInfoError {
    pub message: String,
    pub status: Option<i64>,
    pub gate: RoomGate,
}

impl std::fmt::Display for RoomInfoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for RoomInfoError {
    fn from(message: String) -> Self {
        let gate = classify_room_gate(None, &message);
        Self {
            message,
            status: None,
            gate,
        }
    }
}

impl RoomInfoError {
    pub fn is_login_expired(&self) -> bool {
        self.message.contains("登录已过期") || self.message.contains("登录状态已变更")
    }

    /// 已实测可能是小房间的门禁（暗号 / 赠送鸡腿）。
    pub fn small_room_gate(&self) -> Option<&RoomGate> {
        self.gate.kind.is_small_room().then_some(&self.gate)
    }
}

fn loose_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn num_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else {
                n.to_string()
            }
        }
        _ => String::new(),
    }
}

fn i64_of(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

fn json_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn gift_summary(gift: Option<&Value>) -> String {
    let Some(gift) = gift else {
        return String::new();
    };
    let name = json_text(gift.get("giftName"));
    if name.is_empty() {
        return String::new();
    }
    let count = i64_of(gift.get("giftNum")).max(i64_of(gift.get("num")));
    if count > 1 {
        format!("[礼物] {name} x{count}")
    } else {
        format!("[礼物] {name}")
    }
}

fn source_url(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("https://") || raw.starts_with("http://") {
        raw.to_string()
    } else if raw.starts_with('/') {
        format!("https://source.48.cn{raw}")
    } else {
        format!("https://source.48.cn/{raw}")
    }
}

/// Current followed-member => server mapping from the logged-in Pocket account.
pub async fn star_server_map(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<HashMap<String, String>, String> {
    let content =
        pocket_auth::call_api(client, gate, device_id, token, MAP_URL, &json!({})).await?;
    let mut map = HashMap::new();
    if let Some(entries) = content.get("userServerMap").and_then(Value::as_object) {
        for (user_id, server_id) in entries {
            let server = loose_text(Some(server_id));
            if !user_id.trim().is_empty() && !server.is_empty() {
                map.insert(user_id.trim().to_string(), server);
            }
        }
    }
    Ok(map)
}

/// Resolve one member's real room server + channel list.
pub async fn room_overview(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
) -> Result<RoomOverview, String> {
    let map = star_server_map(client, gate, device_id, token).await?;
    let server_id = map
        .get(&user_id.to_string())
        .cloned()
        .ok_or_else(|| "未找到该成员的房间服务器（请确认已登录并关注该成员）".to_string())?;
    let server_value: Value = server_id
        .parse::<i64>()
        .map(|id| json!(id))
        .unwrap_or_else(|_| json!(server_id));
    let content = pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        DETAIL_URL,
        &json!({ "serverId": server_value }),
    )
    .await?;
    let server_name = content
        .get("chatServerInfo")
        .and_then(|v| v.get("serverName"))
        .map(|v| loose_text(Some(v)))
        .unwrap_or_default();
    let server_icon = content
        .get("chatServerInfo")
        .and_then(|v| v.get("serverIcon"))
        .map(|v| source_url(&loose_text(Some(v))))
        .unwrap_or_default();
    let mut channels = Vec::new();
    if let Some(list) = content.get("channelInfoList").and_then(Value::as_array) {
        for channel in list {
            let channel_id = num_text(channel.get("channelId"));
            if channel_id.is_empty() {
                continue;
            }
            let last = channel.get("lastMsg");
            channels.push(RoomChannel {
                channel_id,
                channel_name: loose_text(channel.get("channelName")),
                last_message: last.map(|v| loose_text(v.get("msg"))).unwrap_or_default(),
                last_sender: last.map(|v| loose_text(v.get("name"))).unwrap_or_default(),
            });
        }
    }
    if channels.is_empty() {
        return Err("该房间服务器没有可用频道".to_string());
    }
    Ok(RoomOverview {
        user_id,
        server_id,
        server_name,
        server_icon,
        channels,
    })
}

pub fn message_from_raw(raw: &Value) -> RoomMessage {
    let ext = parse_json_value(raw.get("extInfo"));
    let user = ext.as_ref().and_then(|value| value.get("user"));
    let body =
        parse_json_value(raw.get("bodys")).or_else(|| parse_json_value(raw.get("msgContent")));
    let body_message_type = body
        .as_ref()
        .and_then(|value| value.get("messageType"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_uppercase();
    let raw_msg_type = loose_text(raw.get("msgType")).trim().to_uppercase();
    let msg_type = if raw_msg_type.is_empty() {
        body_message_type
    } else {
        raw_msg_type
    };
    let mut kind = match msg_type.as_str() {
        "IMAGE" | "EXPRESSIMAGE" => "image",
        "AUDIO" | "VOICE" => "audio",
        "VIDEO" => "video",
        "REPLY" | "GIFTREPLY" | "AUDIO_REPLY" | "AUDIO_GIFT_REPLY" => "reply",
        "FLIPCARD" | "FLIPCARD_AUDIO" | "FLIPCARD_VIDEO" => "flip",
        "LIVEPUSH" | "OPEN_LIVE" | "SHARE_LIVE" | "SHARE_PLAYBACK" | "PLAYBACK_SHARE" => "live",
        "SHARE_WEB" => "share",
        "PRESENT_NORMAL"
        | "PRESENT_TEXT"
        | "GIFT_TEXT"
        | "GIFT"
        | "GIFTS"
        | "RED_PACKET_2024"
        | "ZHONGQIU_ACTIVITY_LANTERN_FANS" => "gift",
        "VOTE" => "vote",
        "DISABLE_SPEAK" | "CLOSE_ROOM_CHAT" | "SYSTEM" | "TIP" | "NOTICE" => "system",
        "DELETE" => "delete",
        _ => "text",
    }
    .to_string();
    if kind == "text" {
        let has_reply = field(body.as_ref(), "replyInfo").is_some()
            || field(body.as_ref(), "giftReplyInfo").is_some();
        let has_flip = [
            "flipCardAudioInfo",
            "flipCardVideoInfo",
            "filpCardAudioInfo",
            "filpCardVideoInfo",
            "flipCardInfo",
            "filpCardInfo",
        ]
        .iter()
        .any(|key| field(body.as_ref(), key).is_some());
        if has_flip {
            kind = "flip".to_string();
        } else if has_reply {
            kind = "reply".to_string();
        }
    }

    let nick = {
        let candidate = text_field(user, &["nickName", "nickname", "userName"]);
        if !candidate.is_empty() {
            candidate
        } else {
            let fallback = text_field(Some(raw), &["senderName", "nickName"]);
            if fallback.is_empty() {
                "口袋用户".to_string()
            } else {
                fallback
            }
        }
    };
    let user_id = {
        let candidate = text_field(user, &["userId", "id"]);
        if candidate.is_empty() {
            text_field(Some(raw), &["senderUserId", "senderId"])
        } else {
            candidate
        }
    };
    let avatar_raw = {
        let candidate = text_field(user, &["avatar"]);
        if candidate.is_empty() {
            text_field(Some(raw), &["avatar"])
        } else {
            candidate
        }
    };
    let avatar = source_url(&avatar_raw);
    let avatar_frame = source_url(&text_field(user, &["pfUrl"]));
    let bubble_id = {
        let raw_bubble = ext
            .as_ref()
            .and_then(|value| value.get("bubbleId"))
            .map(|value| loose_text(Some(value)))
            .unwrap_or_default();
        if raw_bubble.is_empty() || raw_bubble == "0" {
            String::new()
        } else {
            raw_bubble
        }
    };
    let role_id = i64_of(user.and_then(|value| value.get("roleId")));
    let level = i64_of(user.and_then(|value| value.get("level")));

    let text = match msg_type.as_str() {
        "TEXT" => {
            let value = body_text(raw, body.as_ref(), true);
            if value.is_empty() && has_object_placeholder(raw) {
                "[未识别的表情]".to_string()
            } else {
                value
            }
        }
        "IMAGE" | "EXPRESSIMAGE" => "[图片消息]".to_string(),
        "AUDIO" | "VOICE" => "[语音消息]".to_string(),
        "VIDEO" => "[视频消息]".to_string(),
        "REPLY" | "GIFTREPLY" | "AUDIO_REPLY" | "AUDIO_GIFT_REPLY" => {
            let gift_reply = parse_json_value(field(body.as_ref(), "giftReplyInfo"));
            let info = parse_json_value(field(body.as_ref(), "replyInfo")).or(gift_reply);
            let own = {
                let value = info
                    .as_ref()
                    .map(|node| json_text(node.get("text")))
                    .unwrap_or_default();
                if value.is_empty() {
                    body_text(raw, body.as_ref(), false)
                } else {
                    value
                }
            };
            if !own.is_empty() {
                own
            } else if msg_type.starts_with("AUDIO") {
                "[语音回复消息]".to_string()
            } else {
                "[回复消息]".to_string()
            }
        }
        "FLIPCARD" | "FLIPCARD_AUDIO" | "FLIPCARD_VIDEO" => {
            let info = flip_card_info(body.as_ref());
            let answer = json_text(info.get("answer"));
            if !answer.is_empty() && !answer.starts_with('{') {
                answer
            } else {
                "[翻牌回复]".to_string()
            }
        }
        "LIVEPUSH" | "OPEN_LIVE" | "SHARE_LIVE" | "SHARE_PLAYBACK" | "PLAYBACK_SHARE" => {
            let info = live_share_info(body.as_ref());
            let title = {
                let share = text_field(info.as_ref(), &["shareTitle"]);
                if share.is_empty() {
                    let live = text_field(info.as_ref(), &["liveTitle"]);
                    if live.is_empty() {
                        text_field(info.as_ref(), &["title"])
                    } else {
                        live
                    }
                } else {
                    share
                }
            };
            if title.is_empty() {
                "[直播分享]".to_string()
            } else {
                format!("[直播分享] {title}")
            }
        }
        "PRESENT_NORMAL"
        | "PRESENT_TEXT"
        | "GIFT_TEXT"
        | "GIFT"
        | "GIFTS"
        | "RED_PACKET_2024"
        | "ZHONGQIU_ACTIVITY_LANTERN_FANS" => {
            let gift = parse_json_value(field(body.as_ref(), "giftInfo")).or_else(|| body.clone());
            let summary = gift_summary(gift.as_ref());
            if summary.is_empty() {
                "[礼物]".to_string()
            } else {
                summary
            }
        }
        "SHARE_WEB" => {
            let info = parse_json_value(field(body.as_ref(), "shareInfo"))
                .unwrap_or_else(|| body.clone().unwrap_or(Value::Null));
            let title = text_field(Some(&info), &["shareTitle", "title"]);
            if title.is_empty() {
                "[分享]".to_string()
            } else {
                format!("[分享] {title}")
            }
        }
        "VOTE" => "[投票]".to_string(),
        "DISABLE_SPEAK" => "[禁言通知]".to_string(),
        "CLOSE_ROOM_CHAT" => "[房间聊天已关闭]".to_string(),
        "DELETE" => String::new(),
        _ => {
            let value = body_text(raw, body.as_ref(), false);
            if !value.is_empty() {
                value
            } else if has_object_placeholder(raw) {
                "[未识别的表情]".to_string()
            } else {
                "[新消息]".to_string()
            }
        }
    };

    let gift_reply_info = parse_json_value(field(body.as_ref(), "giftReplyInfo"));
    let reply_info =
        parse_json_value(field(body.as_ref(), "replyInfo")).or_else(|| gift_reply_info.clone());
    let (reply_to_name, reply_to_text, reply_to_message_id, reply_is_gift) = if kind == "flip" {
        let question = json_text(flip_card_info(body.as_ref()).get("question"));
        if question.is_empty() {
            (String::new(), String::new(), String::new(), false)
        } else {
            ("提问".to_string(), question, String::new(), false)
        }
    } else if kind == "reply" {
        let info = reply_info.as_ref();
        let reply_name = info
            .map(|node| json_text(node.get("replyName")))
            .unwrap_or_default();
        let reply_text = info
            .map(|node| json_text(node.get("replyText")))
            .unwrap_or_default();
        let gift = info.and_then(|node| node.get("giftInfo")).cloned();
        let has_info =
            info.is_some() && (!reply_name.is_empty() || !reply_text.is_empty() || gift.is_some());
        if !has_info {
            (String::new(), String::new(), String::new(), false)
        } else {
            let reply_text_empty = reply_text.is_empty();
            let summary = if reply_text_empty {
                gift_summary(gift.as_ref())
            } else {
                reply_text
            };
            let is_gift = gift_reply_info.is_some() || (reply_text_empty && gift.is_some());
            let name = if reply_name.is_empty() {
                "用户".to_string()
            } else {
                reply_name
            };
            let message_id = info
                .and_then(|node| node.get("replyMessageId"))
                .map(|value| json_text(Some(value)))
                .unwrap_or_default();
            (
                name,
                if summary.is_empty() && gift.is_some() {
                    gift_summary(gift.as_ref())
                } else {
                    summary
                },
                message_id,
                is_gift,
            )
        }
    } else {
        (String::new(), String::new(), String::new(), false)
    };

    let mut image_url = String::new();
    let mut image_width = 0;
    let mut image_height = 0;
    let mut audio_url = String::new();
    let mut audio_duration_ms = 0;
    let mut video_url = String::new();
    let mut video_poster = String::new();
    let mut video_width = 0;
    let mut video_height = 0;

    if msg_type == "IMAGE" {
        image_url = media_url(
            &text_field(body.as_ref(), &["url", "imageUrl", "imgUrl"]),
            "source",
        );
        image_width = first_positive(&[
            i64_of(field(body.as_ref(), "width")),
            i64_of(field(body.as_ref(), "imgWidth")),
            i64_of(field(body.as_ref(), "w")),
        ]);
        image_height = first_positive(&[
            i64_of(field(body.as_ref(), "height")),
            i64_of(field(body.as_ref(), "imgHeight")),
            i64_of(field(body.as_ref(), "h")),
        ]);
    } else if msg_type == "EXPRESSIMAGE" {
        let express = parse_json_value(field(body.as_ref(), "expressImgInfo"));
        let remote = text_field(express.as_ref(), &["emotionRemote"]);
        let raw_url = if remote.is_empty() {
            text_field(body.as_ref(), &["url"])
        } else {
            remote
        };
        image_url = media_url(&raw_url, "source");
        image_width = first_positive(&[
            i64_of(field(express.as_ref(), "width")),
            i64_of(field(express.as_ref(), "imgWidth")),
            i64_of(field(express.as_ref(), "w")),
            i64_of(field(body.as_ref(), "width")),
            i64_of(field(body.as_ref(), "imgWidth")),
            i64_of(field(body.as_ref(), "w")),
        ]);
        image_height = first_positive(&[
            i64_of(field(express.as_ref(), "height")),
            i64_of(field(express.as_ref(), "imgHeight")),
            i64_of(field(express.as_ref(), "h")),
            i64_of(field(body.as_ref(), "height")),
            i64_of(field(body.as_ref(), "imgHeight")),
            i64_of(field(body.as_ref(), "h")),
        ]);
    } else if msg_type == "AUDIO" || msg_type == "VOICE" {
        audio_url = media_url(&text_field(body.as_ref(), &["url", "audioUrl"]), "mp4");
        audio_duration_ms = first_positive(&[
            i64_of(field(body.as_ref(), "dur")),
            i64_of(field(body.as_ref(), "duration")),
        ]);
    } else if msg_type == "VIDEO" {
        video_url = media_url(
            &text_field(body.as_ref(), &["url", "videoUrl", "videoPath"]),
            "mp4",
        );
        video_poster = media_url(
            &text_field(
                body.as_ref(),
                &["coverUrl", "cover", "firstFrame", "picUrl"],
            ),
            "source",
        );
        video_width = first_positive(&[
            i64_of(field(body.as_ref(), "w")),
            i64_of(field(body.as_ref(), "width")),
        ]);
        video_height = first_positive(&[
            i64_of(field(body.as_ref(), "h")),
            i64_of(field(body.as_ref(), "height")),
        ]);
    } else if msg_type == "AUDIO_REPLY" || msg_type == "AUDIO_GIFT_REPLY" {
        let info = parse_json_value(field(body.as_ref(), "replyInfo"))
            .or_else(|| parse_json_value(field(body.as_ref(), "giftReplyInfo")))
            .or_else(|| body.clone());
        audio_url = media_url(
            &text_field(info.as_ref(), &["voiceUrl", "url", "audioUrl"]),
            "mp4",
        );
    } else if msg_type == "FLIPCARD_AUDIO" || msg_type == "FLIPCARD_VIDEO" {
        let info = flip_card_info(body.as_ref());
        let answer = json_text(info.get("answer"));
        let answer_json = if answer.starts_with('{') {
            serde_json::from_str::<Value>(&answer).ok()
        } else {
            None
        };
        let url = media_url(&text_field(answer_json.as_ref(), &["url"]), "mp4");
        if msg_type == "FLIPCARD_AUDIO" {
            audio_url = url;
        } else {
            video_url = url;
        }
    }

    let mut live_id = String::new();
    let mut live_title = String::new();
    let mut live_cover = String::new();
    let mut live_short_path = String::new();
    let mut live_type = 0;
    let mut live_mode = 0;
    let mut live_start_time = 0;
    let mut live_is_playback = false;
    if matches!(
        msg_type.as_str(),
        "LIVEPUSH" | "OPEN_LIVE" | "SHARE_LIVE" | "SHARE_PLAYBACK" | "PLAYBACK_SHARE"
    ) {
        let info = live_share_info(body.as_ref());
        let share_path = text_field(info.as_ref(), &["jumpPath"]);
        let direct_id = text_field(info.as_ref(), &["liveId", "liveID", "liveid", "live_id"]);
        live_id = if !direct_id.is_empty() {
            direct_id
        } else {
            let implied = extract_live_id(&share_path);
            if !implied.is_empty() {
                implied
            } else {
                loose_text(raw.get("liveId"))
            }
        };
        live_title = {
            let share = text_field(info.as_ref(), &["shareTitle"]);
            if share.is_empty() {
                let live = text_field(info.as_ref(), &["liveTitle"]);
                if live.is_empty() {
                    text_field(info.as_ref(), &["title"])
                } else {
                    live
                }
            } else {
                share
            }
        };
        live_type = first_positive(&[
            i64_of(field(info.as_ref(), "liveType")),
            i64_of(field(body.as_ref(), "liveType")),
        ]);
        live_mode = first_positive(&[
            i64_of(field(info.as_ref(), "liveMode")),
            i64_of(field(body.as_ref(), "liveMode")),
        ]);
        live_start_time = first_positive(&[
            i64_of(field(info.as_ref(), "ctime")),
            i64_of(field(info.as_ref(), "stime")),
            i64_of(field(info.as_ref(), "startTime")),
            i64_of(raw.get("ctime")),
        ]);
        live_cover = media_url(
            &text_field(
                info.as_ref(),
                &[
                    "liveCover",
                    "sharePic",
                    "coverPath",
                    "picPath",
                    "liveImg",
                    "shareImg",
                    "cover",
                    "pic",
                    "imgUrl",
                ],
            ),
            "source",
        );
        live_short_path = if share_path.is_empty() {
            text_field(info.as_ref(), &["shortPath"])
        } else {
            share_path
        };
        let playback_type = text_field(info.as_ref(), &["type"]) == "playback";
        live_is_playback = i64_of(field(info.as_ref(), "review")) > 0
            || i64_of(field(info.as_ref(), "isPlayback")) > 0
            || i64_of(field(info.as_ref(), "isReview")) > 0
            || playback_type
            || msg_type.contains("PLAYBACK")
            || msg_type.contains("REVIEW");
    }

    let gift_node = parse_json_value(field(body.as_ref(), "giftInfo")).or_else(|| body.clone());
    let gift_name = text_field(gift_node.as_ref(), &["giftName"]);
    let gift_count = first_positive(&[
        i64_of(field(gift_node.as_ref(), "giftNum")),
        i64_of(field(gift_node.as_ref(), "num")),
    ]);
    let gift_icon = media_url(&text_field(gift_node.as_ref(), &["picPath"]), "source");
    let gift_user = text_field(gift_node.as_ref(), &["userName"]);

    let mut share_url = String::new();
    let mut share_cover = String::new();
    let mut share_desc = String::new();
    if msg_type == "SHARE_WEB" {
        let info = parse_json_value(field(body.as_ref(), "shareInfo"))
            .or_else(|| body.clone())
            .unwrap_or(Value::Null);
        share_cover = media_url(
            &text_field(
                Some(&info),
                &["sharePic", "cover", "pic", "imgUrl", "image"],
            ),
            "source",
        );
        share_desc = text_field(Some(&info), &["shareDesc", "desc", "description"]);
        let raw_url = text_field(Some(&info), &["jumpPath", "url", "link"]);
        let trimmed = raw_url.trim();
        if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
            share_url = trimmed.to_string();
        }
    }

    let msg_id_client = loose_text(raw.get("msgIdClient"));
    let msg_id_server = loose_text(raw.get("msgIdServer"));
    let msg_time_ms = i64_of(raw.get("msgTime"));
    let id = if !msg_id_client.is_empty() {
        msg_id_client.clone()
    } else if !msg_id_server.is_empty() {
        msg_id_server.clone()
    } else {
        format!("{msg_time_ms}:{text}")
    };

    RoomMessage {
        id,
        msg_type,
        kind,
        text,
        user_id,
        nick,
        avatar,
        avatar_frame,
        bubble_id,
        level,
        role_id,
        is_member: role_id > 1,
        msg_time_ms,
        msg_id_server,
        msg_id_client,
        reply_to_name,
        reply_to_text,
        reply_to_message_id,
        reply_is_gift,
        image_url,
        image_width,
        image_height,
        audio_url,
        audio_duration_ms,
        video_url,
        video_poster,
        video_width,
        video_height,
        live_id,
        live_title,
        live_cover,
        live_short_path,
        live_type,
        live_mode,
        live_start_time,
        live_is_playback,
        gift_name,
        gift_count,
        gift_icon,
        gift_user,
        share_url,
        share_cover,
        share_desc,
    }
}

fn field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|node| node.get(key))
}

fn parse_json_value(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(Value::String(text)) => serde_json::from_str::<Value>(text).ok(),
        Some(value @ Value::Object(_)) | Some(value @ Value::Array(_)) => Some(value.clone()),
        _ => None,
    }
}

fn text_field(value: Option<&Value>, keys: &[&str]) -> String {
    for key in keys {
        let text = json_text(field(value, key));
        if !text.is_empty() {
            return text;
        }
    }
    String::new()
}

fn first_positive(values: &[i64]) -> i64 {
    values.iter().copied().find(|value| *value > 0).unwrap_or(0)
}

fn has_object_placeholder(raw: &Value) -> bool {
    matches!(raw.get("bodys"), Some(Value::String(text)) if text.contains('\u{FFFC}'))
}

fn body_text(raw: &Value, body: Option<&Value>, preserve_json_literal: bool) -> String {
    let mut text = String::new();
    if let Some(object) = body.and_then(Value::as_object) {
        let extracted = json_text(object.get("text"));
        if !extracted.is_empty() {
            text = extracted;
        } else if preserve_json_literal
            && !object.contains_key("messageType")
            && !object.is_empty()
            && let Some(Value::String(bodys)) = raw.get("bodys")
        {
            text = bodys.trim().to_string();
        }
    } else if let Some(Value::String(bodys)) = raw.get("bodys") {
        text = bodys.trim().to_string();
    }
    text.replace('\u{FFFC}', "").trim().to_string()
}

fn flip_card_info(body: Option<&Value>) -> Value {
    const KEYS: &[&str] = &[
        "flipCardAudioInfo",
        "flipCardVideoInfo",
        "filpCardAudioInfo",
        "filpCardVideoInfo",
        "flipCardInfo",
        "filpCardInfo",
    ];
    for key in KEYS {
        if let Some(value) = parse_json_value(field(body, key)) {
            return value;
        }
    }
    body.cloned().unwrap_or(Value::Null)
}

fn live_share_info(body: Option<&Value>) -> Option<Value> {
    parse_json_value(field(body, "shareInfo"))
        .or_else(|| parse_json_value(field(body, "livePushInfo")))
        .or_else(|| body.cloned())
}

fn extract_live_id(path: &str) -> String {
    let Some(index) = path.find("id=") else {
        return String::new();
    };
    path[index + 3..]
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect()
}

fn media_url(raw: &str, host: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("https://") || raw.starts_with("http://") {
        raw.to_string()
    } else {
        let base = if host == "mp4" {
            "https://mp4.48.cn"
        } else {
            "https://source.48.cn"
        };
        if raw.starts_with('/') {
            format!("{base}{raw}")
        } else {
            format!("{base}/{raw}")
        }
    }
}

/// Normalize a QChat 24/11 push into the same message model used by HTTP history.
pub fn message_from_qchat(raw: &crate::nim_qchat::QChatRawMessage) -> RoomMessage {
    let wire_type = match raw.msg_type {
        1 => "IMAGE".to_string(),
        2 => "AUDIO".to_string(),
        3 => "VIDEO".to_string(),
        100 => {
            let attachment = serde_json::from_str::<Value>(&raw.attachment).ok();
            let declared = attachment
                .as_ref()
                .and_then(|value| value.get("messageType"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_uppercase();
            if declared.is_empty() {
                let has_flip = attachment.as_ref().is_some_and(|value| {
                    [
                        "flipCardAudioInfo",
                        "flipCardVideoInfo",
                        "filpCardAudioInfo",
                        "filpCardVideoInfo",
                        "flipCardInfo",
                        "filpCardInfo",
                    ]
                    .iter()
                    .any(|key| value.get(*key).is_some())
                });
                if has_flip {
                    "FLIPCARD".to_string()
                } else if attachment
                    .as_ref()
                    .is_some_and(|value| value.get("giftReplyInfo").is_some())
                {
                    "GIFTREPLY".to_string()
                } else if attachment
                    .as_ref()
                    .is_some_and(|value| value.get("replyInfo").is_some())
                {
                    "REPLY".to_string()
                } else {
                    "UNKNOWN".to_string()
                }
            } else {
                declared
            }
        }
        _ => "TEXT".to_string(),
    };
    let bodys = if raw.msg_type == 100 {
        if serde_json::from_str::<Value>(&raw.attachment).is_ok() {
            raw.attachment.clone()
        } else {
            "{}".to_string()
        }
    } else if raw.msg_type == 0 {
        raw.body.clone()
    } else {
        raw.attachment.clone()
    };
    let time = if raw.time > 0 && raw.time < 1_000_000_000_000 {
        raw.time * 1000
    } else {
        raw.time
    };
    let json = json!({
        "bodys": bodys,
        "extInfo": raw.ext,
        "msgIdClient": raw.msg_id_client,
        "msgIdServer": raw.msg_id_server,
        "msgTime": time,
        "msgType": wire_type,
    });
    let mut message = message_from_raw(&json);
    if message.nick.is_empty() {
        message.nick = raw.from_nick.clone();
    }
    if message.user_id.is_empty() {
        message.user_id = raw.from_account.clone();
    }
    message
}

/// Fetch one page of real room messages. `scope = "homeowner"` uses the host-only
/// channel API, `"all"` uses the all-member API. No sending endpoint exists here.
#[allow(clippy::too_many_arguments)]
pub async fn room_messages(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
    server_id: &str,
    scope: &str,
    next_time: i64,
) -> Result<RoomMessagePage, String> {
    let url = match scope {
        "all" => ALL_URL,
        "essence" => ESSENCE_URL,
        _ => HOMEOWNER_URL,
    };
    let value_or_num = |v: &str| -> Value {
        v.trim()
            .parse::<i64>()
            .map(Value::from)
            .unwrap_or_else(|_| json!(v.trim()))
    };
    let content = pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        url,
        &json!({
            "channelId": value_or_num(channel_id),
            "serverId": value_or_num(server_id),
            "nextTime": next_time,
            "limit": ROOM_MESSAGE_LIMIT,
        }),
    )
    .await?;
    let raw_list = content
        .get("message")
        .or_else(|| content.get("messageList"))
        .or_else(|| content.get("essenceMessageList"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let messages = raw_list
        .iter()
        .map(message_from_raw)
        .filter(|message| message.kind != "delete")
        .collect();
    Ok(RoomMessagePage {
        messages,
        next_time: num_text(content.get("nextTime")),
    })
}

/// Delete one of the current account's own room messages through Pocket's HTTP endpoint.
/// `msgIdClient` comes from the locally echoed/sent message and `msg_time` from the
/// server timestamp; the IM accid is fetched fresh so a switched account never deletes
/// against another account's credentials.
pub async fn delete_room_message(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
    msg_id_client: &str,
    msg_time: i64,
) -> Result<(), String> {
    if token.trim().is_empty() {
        return Err("未登录口袋48账号".to_string());
    }
    let channel_id = channel_id.trim();
    let msg_id_client = msg_id_client.trim();
    if channel_id.is_empty() || msg_id_client.is_empty() || msg_time <= 0 {
        return Err("缺少删除消息所需的参数".to_string());
    }
    let im = pocket_auth::im_credentials(client, gate, device_id, token).await?;
    pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        ROOM_MSG_DELETE_URL,
        &json!({
            "accId": im.account,
            "msgIdClient": msg_id_client,
            "channelId": channel_id,
            "msgTime": msg_time,
        }),
    )
    .await?;
    Ok(())
}

/// 当前登录口袋账号的关注成员 id 列表（未登录或失败由调用方处理）。
pub async fn followed_ids(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<Vec<i64>, String> {
    let content =
        pocket_auth::call_api(client, gate, device_id, token, FOLLOWED_IDS_URL, &json!({})).await?;
    let ids = content
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| match item {
                    Value::Number(number) => number.as_i64(),
                    Value::String(text) => text.trim().parse::<i64>().ok(),
                    _ => None,
                })
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default();
    Ok(ids)
}

/// 一个房间服务器图标（已归一化为可直接展示的地址）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServerIcon {
    pub server_id: String,
    pub icon: String,
}

/// 解析 `team/tab/list` 回包：只取合法正整数 `tabId` 并去重。
fn parse_server_tab_ids(content: &Value) -> Vec<i64> {
    let Some(list) = content.get("serverTabList").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for item in list {
        let Some(tab_id) = optional_integer(item.get("tabId")).filter(|id| *id > 0) else {
            continue;
        };
        if !ids.contains(&tab_id) {
            ids.push(tab_id);
        }
    }
    ids
}

/// 解析 `team/server/list` 回包：`serverIcon` 优先，缺省回退 `serverDefaultIcon`。
fn parse_server_icons(content: &Value) -> HashMap<String, String> {
    let raw_list = content
        .get("serverApiList")
        .and_then(Value::as_array)
        .or_else(|| content.get("userTeamServerList").and_then(Value::as_array));
    let Some(raw_list) = raw_list else {
        return HashMap::new();
    };
    let mut icons = HashMap::new();
    for item in raw_list {
        let server_id = loose_text(item.get("serverId"));
        if server_id.is_empty() {
            continue;
        }
        let icon = ["serverIcon", "serverDefaultIcon"]
            .into_iter()
            .find_map(|key| {
                let text = loose_text(item.get(key));
                (!text.is_empty()).then_some(text)
            });
        if let Some(icon) = icon {
            icons.insert(server_id, source_url(&icon));
        }
    }
    icons
}

/// 批量解析房间服务器图标：先取 `team/tab/list` 分区，再逐分区查 `team/server/list`，
/// 目标全部命中即提前结束；单分区失败跳过（登录过期上抛）。
pub async fn server_icons(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    server_ids: &[String],
) -> Result<Vec<ServerIcon>, String> {
    let mut targets: Vec<String> = Vec::new();
    for raw in server_ids {
        let id = raw.trim();
        if !id.is_empty() && !targets.iter().any(|item| item == id) {
            targets.push(id.to_string());
        }
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let content = pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        TEAM_TAB_LIST_URL,
        &json!({}),
    )
    .await?;
    let tab_ids = parse_server_tab_ids(&content);
    let mut wanted = targets.clone();
    let mut found = HashMap::new();
    for tab_id in tab_ids {
        if wanted.is_empty() {
            break;
        }
        let content = match pocket_auth::call_api(
            client,
            gate,
            device_id,
            token,
            TEAM_SERVER_LIST_URL,
            &json!({ "tabId": tab_id }),
        )
        .await
        {
            Ok(content) => content,
            Err(message) => {
                if message.contains("登录已过期") {
                    return Err(message);
                }
                continue;
            }
        };
        let icons = parse_server_icons(&content);
        wanted.retain(|id| match icons.get(id) {
            Some(icon) => {
                found.insert(id.clone(), icon.clone());
                false
            }
            None => true,
        });
    }
    Ok(targets
        .into_iter()
        .filter_map(|server_id| {
            found
                .remove(&server_id)
                .map(|icon| ServerIcon { server_id, icon })
        })
        .collect())
}

/// 在口袋账号侧关注一位成员（`friendships/friends/add`）。
pub async fn follow_member(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
) -> Result<(), String> {
    post_follow(client, gate, device_id, token, user_id, true).await
}

/// 在口袋账号侧取消关注一位成员（`friendships/friends/remove`）。
pub async fn unfollow_member(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
) -> Result<(), String> {
    post_follow(client, gate, device_id, token, user_id, false).await
}

async fn post_follow(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
    followed: bool,
) -> Result<(), String> {
    if user_id <= 0 {
        return Err("成员 ID 无效".to_string());
    }
    let (url, action) = if followed {
        (FRIEND_ADD_URL, "关注")
    } else {
        (FRIEND_REMOVE_URL, "取消关注")
    };
    let body = follow_body(user_id);
    pocket_auth::call_api(client, gate, device_id, token, url, &body)
        .await
        .map_err(|message| {
            if message == pocket_auth::API_FAILURE_FALLBACK {
                format!("{action}失败")
            } else {
                message
            }
        })?;
    Ok(())
}

fn follow_body(user_id: i64) -> Value {
    json!({ "toSourceId": user_id, "toType": FOLLOW_TO_TYPE_MEMBER })
}

/// 解析成员的主房间频道（`server/jump`）。
/// 同成员在途 server/jump 合并：房间页与未读检测并发解析同一成员时共享同一次请求
/// 的结果（成功或失败都共享），不重复消耗 pocketapi 的限流配额。
type JumpInflightValue = Option<Result<RoomChannelRef, String>>;

#[derive(Clone)]
struct JumpInflight {
    sender: tokio::sync::watch::Sender<JumpInflightValue>,
    receiver: tokio::sync::watch::Receiver<JumpInflightValue>,
}

impl JumpInflight {
    fn new() -> Self {
        let (sender, receiver) = tokio::sync::watch::channel(None);
        Self { sender, receiver }
    }
}

static JUMP_INFLIGHT: LazyLock<Mutex<HashMap<i64, JumpInflight>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub async fn room_channel(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
) -> Result<RoomChannelRef, String> {
    // leader = 第一个到达的调用者；后来者挂在同一 receiver 上等结果。
    enum JumpRole {
        Leader(JumpInflight),
        Follower(tokio::sync::watch::Receiver<JumpInflightValue>),
    }
    let role = {
        let mut inflight = JUMP_INFLIGHT
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(shared) = inflight.get(&user_id) {
            JumpRole::Follower(shared.receiver.clone())
        } else {
            let shared = JumpInflight::new();
            inflight.insert(user_id, shared.clone());
            JumpRole::Leader(shared)
        }
    };
    match role {
        JumpRole::Leader(shared) => {
            let result = jump_server_channel(client, gate, device_id, token, user_id).await;
            // 先发结果再摘除：摘除后到达的调用者会重新发起（此时已不在途）。
            let _ = shared.sender.send(Some(result.clone()));
            JUMP_INFLIGHT
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&user_id);
            result
        }
        JumpRole::Follower(mut receiver) => {
            // 超时兜底：leader 卡死（理论上不会）时不让跟随者永久等待。
            match tokio::time::timeout(
                Duration::from_secs(30),
                receiver.wait_for(|value| value.is_some()),
            )
            .await
            {
                Ok(Ok(value)) => match value.as_ref().expect("wait_for ensures is_some") {
                    Ok(channel) => Ok(channel.clone()),
                    Err(message) => Err(message.clone()),
                },
                _ => jump_server_channel(client, gate, device_id, token, user_id).await,
            }
        }
    }
}

async fn jump_server_channel(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    user_id: i64,
) -> Result<RoomChannelRef, String> {
    let content = pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        SERVER_JUMP_URL,
        &json!({ "starId": user_id, "targetType": 1 }),
    )
    .await?;
    Ok(RoomChannelRef {
        server_id: loose_text(content.get("serverId")),
        channel_id: loose_text(content.get("channelId")),
    })
}

/// `room/info` 正常回包/门禁枚举：未通过门禁的账号拿不到 `channelInfo`。
pub async fn server_detail(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    server_id: &str,
) -> Result<ServerDetail, String> {
    if server_id.trim().is_empty() {
        return Ok(ServerDetail {
            server_id: server_id.to_string(),
            ..Default::default()
        });
    }
    // seine 服务不认口袋48 身份：只对这条请求覆盖整套塞纳河48 特征头。
    let seine_headers = crate::identity::seine_identity_headers(device_id);
    let extra: Vec<(&str, &str)> = seine_headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let server_value: Value = server_id
        .trim()
        .parse::<i64>()
        .map(Value::from)
        .unwrap_or_else(|_| json!(server_id.trim()));
    let content = pocket_auth::call_api_detailed(
        client,
        gate,
        device_id,
        token,
        DETAIL_URL,
        &json!({ "serverId": server_value }),
        &extra,
    )
    .await
    .map_err(|(message, _)| message)?;
    Ok(parse_server_detail(server_id, &content))
}

/// 解析 `seine/server/detail` 回包里的频道元数据与 server 资料。
pub fn parse_server_detail(server_id: &str, content: &Value) -> ServerDetail {
    let info = content.get("chatServerInfo");
    let read = |key: &str| info.map(|v| loose_text(v.get(key))).unwrap_or_default();
    let resolved_server_id = info
        .and_then(|value| value.get("serverId"))
        .map(|value| loose_text(Some(value)))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| server_id.to_string());
    let visitor = content.get("visitorInfo");
    let visitor_text = |key: &str| {
        visitor
            .and_then(|value| value.get(key))
            .map(|value| loose_text(Some(value)))
            .unwrap_or_default()
    };
    let channels = content
        .get("channelInfoList")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(parse_server_channel).collect())
        .unwrap_or_default();
    ServerDetail {
        server_id: resolved_server_id,
        server_name: read("serverName"),
        server_icon: source_url(&read("serverIcon")),
        server_default_icon: source_url(&read("serverDefaultIcon")),
        server_bg_wall_img: source_url(&read("serverBgWallImg")),
        server_owner: read("serverOwner"),
        server_owner_name: read("serverOwnerName"),
        fans_num: read("fansNum"),
        guard_num: read("guardNum"),
        guard_icon: source_url(&read("guardIcon")),
        guard_name: read("guardName"),
        visitor_follow_days: visitor_text("visitorFollowDays"),
        visitor_card_month_days: visitor_text("visitorCardMonthDays"),
        channels,
    }
}

fn optional_integer(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn parse_server_channel(item: &Value) -> Option<ServerChannel> {
    let object = item.as_object()?;
    let channel_id = loose_text(object.get("channelId"));
    if channel_id.is_empty() {
        return None;
    }
    let custom = object.get("channelCustom");
    let icon = custom
        .and_then(|value| value.get("channelIcon"))
        .map(|value| loose_text(Some(value)))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| loose_text(object.get("icon")));
    Some(ServerChannel {
        channel_id,
        channel_name: loose_text(object.get("channelName")),
        channel_type: optional_integer(object.get("type")),
        function_type: custom
            .and_then(|custom| custom.get("channelFunctionType"))
            .map(|value| loose_text(Some(value)))
            .unwrap_or_default(),
        icon: source_url(&icon),
        owner_id: optional_integer(object.get("ownerId")).filter(|id| *id > 0),
        channel_custom: match custom {
            // 原始 channelCustom 整体透传（jumpPath / minaId / openType / channelStatus 等）
            Some(value) if value.as_object().is_some() => value.to_string(),
            _ => String::new(),
        },
    })
}

/// 解析 `room/info` 的拦截信封：message 是内嵌 JSON（含 `questionId`）。
pub fn parse_question_envelope(message: &str) -> Option<(String, String)> {
    let trimmed = message.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    let question_id = parsed
        .get("questionId")
        .map(|value| loose_text(Some(value)))
        .unwrap_or_default();
    if question_id.is_empty() {
        return None;
    }
    Some((
        question_id,
        parsed
            .get("question")
            .map(|value| loose_text(Some(value)))
            .unwrap_or_default(),
    ))
}

/// 把 `room/info` 的失败回包定性成门禁：暗号信封 → 鸡腿文案 → 业务码 → unknown。
///
/// 文案必须先于码值：`room/info` 的 2002 不是贡献专属，鸡腿门槛也回 2002。
pub fn classify_room_gate(status: Option<i64>, message: &str) -> RoomGate {
    let raw = message.trim();
    if parse_question_envelope(raw).is_some() {
        return RoomGate {
            kind: RoomGateKind::Question,
            status,
            message: String::new(),
        };
    }
    let kind = if raw.contains("鸡腿") {
        RoomGateKind::ChickenLeg
    } else if status == Some(2002) || status == Some(2003) {
        RoomGateKind::Contribution
    } else {
        RoomGateKind::Unknown
    };
    RoomGate {
        kind,
        status,
        message: raw.to_string(),
    }
}

/// 频道归属反查（`room/info` → `channelInfo.ownerId`）；被门禁拦下返回带定性结果的错误。
pub async fn room_channel_owner(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
) -> Result<RoomOwner, RoomInfoError> {
    let content = pocket_auth::call_api_detailed(
        client,
        gate,
        device_id,
        token,
        ROOM_INFO_URL,
        &json!({ "channelId": channel_id }),
        &[],
    )
    .await
    .map_err(|(message, status)| {
        let gate = classify_room_gate(status, &message);
        RoomInfoError {
            message,
            status,
            gate,
        }
    })?;
    Ok(parse_room_owner(&content, channel_id))
}

/// 小房间的暗号问题：正常回包 / 无暗号返回 `None`，被暗号拦下返回问题。
pub async fn room_question(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
) -> Result<Option<RoomQuestion>, String> {
    if channel_id.trim().is_empty() {
        return Ok(None);
    }
    match pocket_auth::call_api_detailed(
        client,
        gate,
        device_id,
        token,
        ROOM_INFO_URL,
        &json!({ "channelId": channel_id }),
        &[],
    )
    .await
    {
        Ok(_) => Ok(None),
        Err((message, _)) => {
            if message.contains("登录已过期") || message.contains("登录状态已变更") {
                return Err(message);
            }
            match parse_question_envelope(&message) {
                Some((question_id, question)) => Ok(Some(RoomQuestion {
                    question_id,
                    question,
                })),
                None => Err(if message.trim().is_empty() {
                    "获取暗号问题失败".to_string()
                } else {
                    message
                }),
            }
        }
    }
}

/// 小房间门禁定性（暗号 / 赠送鸡腿 / 贡献守护 / 未知）；正常回包返回 `None`。
pub async fn room_gate(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
) -> Result<Option<RoomGate>, String> {
    if channel_id.trim().is_empty() {
        return Ok(None);
    }
    match pocket_auth::call_api_detailed(
        client,
        gate,
        device_id,
        token,
        ROOM_INFO_URL,
        &json!({ "channelId": channel_id }),
        &[],
    )
    .await
    {
        Ok(_) => Ok(None),
        Err((message, status)) => {
            if message.contains("登录已过期") || message.contains("登录状态已变更") {
                return Err(message);
            }
            Ok(Some(classify_room_gate(status, &message)))
        }
    }
}

/// 提交小房间暗号：只有服务端校验通过才返回 `ok = true`。
pub async fn check_room_answer(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    question_id: &str,
    answer: &str,
) -> Result<RoomAnswerResult, String> {
    let trimmed = answer.trim();
    if trimmed.is_empty() {
        return Ok(RoomAnswerResult::fail("wrong", "请输入暗号"));
    }
    if question_id.trim().is_empty() {
        return Ok(RoomAnswerResult::fail(
            "wrong",
            "未取到暗号问题，请稍后重试",
        ));
    }
    let question_value: Value = question_id
        .trim()
        .parse::<i64>()
        .map(Value::from)
        .unwrap_or_else(|_| json!(question_id.trim()));
    let outcome = pocket_auth::call_api_outcome(
        client,
        gate,
        device_id,
        token,
        ROOM_ANSWER_VERIFY_URL,
        &json!({ "answer": trimmed, "questionId": question_value }),
    )
    .await?;
    Ok(match outcome.success {
        Some(true) => RoomAnswerResult::ok("server"),
        Some(false) => {
            let message = outcome.message.trim();
            RoomAnswerResult::fail(
                "wrong",
                if message.is_empty() {
                    "回答错误"
                } else {
                    message
                },
            )
        }
        None => RoomAnswerResult::fail("unverified", "暗号校验接口不可用，请稍后重试"),
    })
}

/// 解析 `room/info` 回包里的频道归属。
pub fn parse_room_owner(content: &Value, channel_id: &str) -> RoomOwner {
    let info = content.get("channelInfo").unwrap_or(&Value::Null);
    let resolved_channel = loose_text(info.get("channelId"));
    RoomOwner {
        channel_id: if resolved_channel.is_empty() {
            channel_id.to_string()
        } else {
            resolved_channel
        },
        server_id: loose_text(info.get("serverId")),
        owner_id: i64_of(info.get("ownerId")),
    }
}

/// 解析 `room/info` 正常回包里的发言权限与留言板状态。
pub fn parse_room_permission(content: &Value) -> RoomPermission {
    let user_function = content.get("userFunction").unwrap_or(&Value::Null);
    let channel_info = content.get("channelInfo").unwrap_or(&Value::Null);
    let send_text = match user_function.get("sendText") {
        Some(Value::Bool(value)) => *value,
        Some(Value::String(text)) => !matches!(text.trim(), "false" | "0"),
        Some(Value::Number(number)) => number.as_i64().unwrap_or(1) != 0,
        _ => true,
    };
    let send_gift = user_function.get("sendGift") == Some(&Value::Bool(true));
    let has_msg_board = channel_info
        .get("hasMsgBoard")
        .and_then(|value| match value {
            Value::Number(number) => Some(number.as_f64().unwrap_or(0.0) > 0.0),
            Value::String(text) => match text.trim() {
                "1" | "true" => Some(true),
                "0" | "false" => Some(false),
                _ => None,
            },
            Value::Bool(value) => Some(*value),
            _ => None,
        });
    let room_role = loose_text(content.get("roomRole"));
    let user_chat_config = content.get("userChatConfig").unwrap_or(&Value::Null);
    let room_setting = content.get("roomSetting").unwrap_or(&Value::Null);
    RoomPermission {
        send_text,
        send_gift,
        cd_time: i64_of(user_function.get("cdTime")).max(0),
        room_role: if room_role.is_empty() {
            "0".to_string()
        } else {
            room_role
        },
        follow_flag: content
            .get("followFlag")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        has_msg_board,
        channel_id: loose_text(channel_info.get("channelId")),
        server_id: loose_text(channel_info.get("serverId")),
        channel_name: loose_text(channel_info.get("channelName")),
        owner_id: i64_of(channel_info.get("ownerId")).max(0),
        owner_name: loose_text(channel_info.get("ownerName")),
        bg_img: loose_text(channel_info.get("bgImg")),
        user_chat_config_bg_img: loose_text(user_chat_config.get("bgImg")),
        room_bg_img: loose_text(room_setting.get("roomBg")),
        bubble_id: loose_text(user_chat_config.get("bubbleId")),
    }
}
/// 房间发言权限与关闭判据（`room/info`）。
pub async fn room_permissions(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    channel_id: &str,
) -> Result<Option<RoomPermission>, String> {
    if channel_id.trim().is_empty() {
        return Ok(None);
    }
    let content = pocket_auth::call_api_detailed(
        client,
        gate,
        device_id,
        token,
        ROOM_INFO_URL,
        &json!({ "channelId": channel_id.trim() }),
        &[],
    )
    .await
    .map_err(|(message, _)| message)?;
    Ok(Some(parse_room_permission(&content)))
}

/// 批量取各 server 下频道的最后一条消息；只作未读触发锚与列表预览，不参与计数。
pub async fn room_last_messages(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    server_ids: &[String],
) -> Result<Vec<RoomLastMessage>, String> {
    let ids: Vec<i64> = server_ids
        .iter()
        .filter_map(|id| id.trim().parse::<i64>().ok())
        .filter(|id| *id > 0)
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let content = pocket_auth::call_api(
        client,
        gate,
        device_id,
        token,
        LAST_MESSAGE_URL,
        &json!({ "serverIdList": ids }),
    )
    .await?;
    let list = content
        .get("lastMsgList")
        .or_else(|| content.get("messageList"))
        .or_else(|| content.get("list"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(list.iter().filter_map(normalize_last_message).collect())
}

fn normalize_last_message(item: &Value) -> Option<RoomLastMessage> {
    let channel_id = loose_text(item.get("channelId"));
    if channel_id.is_empty() {
        return None;
    }
    // msgContent 也可能是对象：整体 JSON 化，保持身份键可比。
    let msg_content = match item.get("msgContent") {
        Some(Value::String(text)) => text.clone(),
        Some(value) if !value.is_null() => value.to_string(),
        _ => String::new(),
    };
    let msg_time = match item.get("msgTime") {
        Some(Value::Number(number)) => number
            .as_i64()
            .unwrap_or_else(|| number.as_f64().unwrap_or(0.0) as i64),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    };
    // 身份键候选顺序与旧版 `toMessageId` 链一致。
    let msg_id = [
        "msgidClient",
        "msgIdClient",
        "msgIdServer",
        "msgId",
        "messageId",
    ]
    .iter()
    .map(|key| loose_text(item.get(*key)))
    .find(|text| !text.is_empty())
    .unwrap_or_default();
    let msg_key = if msg_id.is_empty() {
        format!("{msg_time}:{msg_content}")
    } else {
        msg_id
    };
    Some(RoomLastMessage {
        channel_id,
        server_id: loose_text(item.get("serverId")),
        star_name: loose_text(item.get("starName")),
        msg_content,
        msg_key,
        msg_time,
        unread_count: item.get("unreadCount").and_then(|value| match value {
            Value::Number(number) => number.as_i64(),
            Value::String(text) => text.trim().parse::<i64>().ok(),
            _ => None,
        }),
    })
}

// ===== 房间读取缓存（口径与旧版 RoomCache 一致） =====

const STAR_MAP_TTL: Duration = Duration::from_secs(5 * 60);
const SERVER_DETAIL_TTL: Duration = Duration::from_secs(5 * 60);
/// 成员频道映射落盘后的信任期（房间可能换频道）。
const STORED_CHANNEL_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const CHANNEL_CACHE_VERSION: u32 = 1;
const CHANNEL_CACHE_FILE: &str = "pocket48-room-channels.json";

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

struct CachedMap {
    fetched_at: Instant,
    map: HashMap<String, String>,
}

struct CachedDetail {
    fetched_at: Instant,
    detail: ServerDetail,
}

/// 频道缓存的落盘形态（字段名与旧版一致，可直接沿用旧文件）。
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredChannels {
    version: u32,
    channels: HashMap<String, StoredChannelEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredChannelEntry {
    server_id: String,
    channel_id: String,
    resolved_at: i64,
}

/// 房间读取的共享缓存：映射 / 服务器详情 / 权限为内存 TTL 缓存并合并在途请求，
/// 成员频道映射额外落盘（冷启动与重进房间页不必重跑映射与详情请求）。
pub struct RoomCache {
    star_map: Mutex<Option<CachedMap>>,
    star_map_lock: tokio::sync::Mutex<()>,
    details: Mutex<HashMap<String, CachedDetail>>,
    detail_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    room_info: Mutex<HashMap<String, (Instant, pocket_auth::ApiEnvelope)>>,
    room_info_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    room_info_generation: AtomicU64,
    channels: Mutex<HashMap<i64, StoredChannelEntry>>,
    channel_path: Option<PathBuf>,
}

impl Default for RoomCache {
    fn default() -> Self {
        Self::new()
    }
}

impl RoomCache {
    pub fn new() -> Self {
        Self {
            star_map: Mutex::new(None),
            star_map_lock: tokio::sync::Mutex::new(()),
            details: Mutex::new(HashMap::new()),
            detail_locks: Mutex::new(HashMap::new()),
            room_info: Mutex::new(HashMap::new()),
            room_info_locks: Mutex::new(HashMap::new()),
            room_info_generation: AtomicU64::new(0),
            channels: Mutex::new(HashMap::new()),
            channel_path: None,
        }
    }

    /// 带落盘的缓存：启动时把上次解析出的成员频道读回内存。
    pub fn load(dir: &Path) -> Self {
        let cache = Self {
            channel_path: Some(dir.join(CHANNEL_CACHE_FILE)),
            ..Self::new()
        };
        cache.restore_channels();
        cache
    }

    fn restore_channels(&self) {
        let Some(path) = &self.channel_path else {
            return;
        };
        let Ok(text) = std::fs::read_to_string(path) else {
            return;
        };
        let Ok(stored) = serde_json::from_str::<StoredChannels>(&text) else {
            return;
        };
        if stored.version != CHANNEL_CACHE_VERSION {
            return;
        }
        let now = now_millis();
        let mut channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (key, entry) in stored.channels {
            let Ok(user_id) = key.parse::<i64>() else {
                continue;
            };
            let age = (now - entry.resolved_at).max(0);
            if entry.channel_id.is_empty() || age >= STORED_CHANNEL_TTL_MS {
                continue;
            }
            channels.insert(user_id, entry);
        }
    }

    fn persist_channels(&self, entries: &HashMap<i64, StoredChannelEntry>) {
        let Some(path) = &self.channel_path else {
            return;
        };
        let now = now_millis();
        let channels: HashMap<String, StoredChannelEntry> = entries
            .iter()
            .filter(|(_, entry)| {
                !entry.channel_id.is_empty()
                    && (now - entry.resolved_at).max(0) < STORED_CHANNEL_TTL_MS
            })
            .map(|(user_id, entry)| (user_id.to_string(), entry.clone()))
            .collect();
        let stored = StoredChannels {
            version: CHANNEL_CACHE_VERSION,
            channels,
        };
        let Ok(text) = serde_json::to_string(&stored) else {
            return;
        };
        // 写盘失败只退化为下次重新解析，不影响读取流程。
        let _ = fsutil::write_private_atomic(path, text.as_bytes(), "room-cache", "房间频道缓存");
    }

    fn cached_channel(&self, user_id: i64) -> Option<(String, String)> {
        let now = now_millis();
        let channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = channels.get(&user_id)?;
        if entry.channel_id.is_empty() || (now - entry.resolved_at).max(0) >= STORED_CHANNEL_TTL_MS
        {
            return None;
        }
        Some((entry.server_id.clone(), entry.channel_id.clone()))
    }

    fn remember_channel(&self, user_id: i64, server_id: &str, channel_id: &str) {
        if server_id.trim().is_empty() || channel_id.trim().is_empty() {
            return;
        }
        let mut channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        channels.insert(
            user_id,
            StoredChannelEntry {
                server_id: server_id.to_string(),
                channel_id: channel_id.to_string(),
                resolved_at: now_millis(),
            },
        );
        self.persist_channels(&channels);
    }

    /// 缓存里的 userId → (serverId, channelId)，供房间映射附带当前频道（关闭态复核用）。
    pub fn channel_map(&self) -> HashMap<i64, (String, String)> {
        let now = now_millis();
        self.channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .filter(|(_, entry)| {
                !entry.channel_id.is_empty()
                    && (now - entry.resolved_at).max(0) < STORED_CHANNEL_TTL_MS
            })
            .map(|(user_id, entry)| {
                (
                    *user_id,
                    (entry.server_id.clone(), entry.channel_id.clone()),
                )
            })
            .collect()
    }

    /// 落盘频道缓存里的 userId → serverId（供列表零网络先渲染，网络映射随后校正）。
    pub fn channel_server_map(&self) -> HashMap<i64, String> {
        let now = now_millis();
        self.channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .filter(|(_, entry)| {
                !entry.channel_id.is_empty()
                    && (now - entry.resolved_at).max(0) < STORED_CHANNEL_TTL_MS
            })
            .map(|(user_id, entry)| (*user_id, entry.server_id.clone()))
            .collect()
    }

    /// 换号 / 退出时清理账号相关缓存；落盘的频道映射与账号无关，保留。
    pub fn clear_account_caches(&self) {
        *self
            .star_map
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        self.details
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        self.invalidate_room_info(None);
    }

    /// 作废 room/info 短缓存（`None` = 全部频道，换号/退出时使用）。
    pub fn invalidate_room_info(&self, channel_id: Option<&str>) {
        self.room_info_generation.fetch_add(1, Ordering::SeqCst);
        let mut guard = self
            .room_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(channel_id) = channel_id {
            guard.remove(channel_id.trim());
        } else {
            guard.clear();
        }
    }

    fn cached_room_info(&self, channel_id: &str) -> Option<pocket_auth::ApiEnvelope> {
        let guard = self
            .room_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(channel_id)
            .and_then(|(at, envelope)| (at.elapsed() < ROOM_INFO_TTL).then(|| envelope.clone()))
    }

    fn room_info_lock(&self, channel_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .room_info_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks
            .entry(channel_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    async fn room_info(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<Option<pocket_auth::ApiEnvelope>, String> {
        let channel_id = channel_id.trim();
        if channel_id.is_empty() {
            return Ok(None);
        }
        if force {
            self.invalidate_room_info(Some(channel_id));
        } else if let Some(cached) = self.cached_room_info(channel_id) {
            return Ok(Some(cached));
        }
        let lock = self.room_info_lock(channel_id);
        let _guard = lock.lock().await;
        if !force && let Some(cached) = self.cached_room_info(channel_id) {
            return Ok(Some(cached));
        }
        let generation = self.room_info_generation.load(Ordering::SeqCst);
        let envelope = pocket_auth::call_api_envelope(
            client,
            gate,
            device_id,
            token,
            ROOM_INFO_URL,
            &json!({ "channelId": channel_id }),
        )
        .await?;
        if envelope.invalid_token {
            return Err("登录已过期，请重新登录".to_string());
        }
        if self.room_info_generation.load(Ordering::SeqCst) == generation
            && let Ok(mut guard) = self.room_info.lock()
        {
            guard.insert(channel_id.to_string(), (Instant::now(), envelope.clone()));
        }
        Ok(Some(envelope))
    }

    /// 统一 room/info 状态出口：一次查询同时给出权限/元数据、门禁/题面或频道不存在/关闭态。
    pub async fn inspect_room_channel(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<RoomChannelState, String> {
        let trimmed = channel_id.trim();
        if trimmed.is_empty() {
            return Ok(RoomChannelState::Missing {
                message: "缺少房间频道 ID".to_string(),
            });
        }
        let Some(envelope) = self
            .room_info(client, gate, device_id, token, trimmed, force)
            .await?
        else {
            return Ok(RoomChannelState::Missing {
                message: "未获取到房间频道信息".to_string(),
            });
        };
        if !envelope.failed() {
            let content = envelope.content.unwrap_or_else(|| json!({}));
            let mut permission = parse_room_permission(&content);
            if permission.channel_id.is_empty() {
                permission.channel_id = trimmed.to_string();
            }
            let closed = permission.has_msg_board == Some(false);
            return Ok(RoomChannelState::Ok { permission, closed });
        }
        let msg = envelope.message.trim().to_string();
        if msg.contains("频道不存在") || msg.contains("房间不存在") {
            return Ok(RoomChannelState::Missing { message: msg });
        }
        let room_gate = classify_room_gate(envelope.status, &envelope.message);
        let question = if room_gate.kind == RoomGateKind::Question {
            parse_question_envelope(&envelope.message).map(|(question_id, question)| RoomQuestion {
                question_id,
                question,
            })
        } else {
            None
        };
        Ok(RoomChannelState::Gated {
            gate: RoomGate {
                kind: room_gate.kind,
                status: room_gate.status,
                message: if room_gate.kind == RoomGateKind::Question {
                    String::new()
                } else {
                    room_gate.message
                },
            },
            question,
        })
    }

    /// 从内存 server/detail 或 room/info 短缓存里查已知频道名（无网络请求）。
    pub fn cached_channel_name(&self, server_id: &str, channel_id: &str) -> Option<String> {
        let channel_id = channel_id.trim();
        if channel_id.is_empty() {
            return None;
        }
        if !server_id.trim().is_empty()
            && let Some(detail) = self.cached_detail(server_id.trim())
            && let Some(name) = detail
                .channels
                .iter()
                .find(|ch| ch.channel_id == channel_id)
                .map(|ch| ch.channel_name.trim())
                .filter(|name| !name.is_empty())
        {
            return Some(name.to_string());
        }
        let guard = self
            .room_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (_, envelope) = guard.get(channel_id)?;
        if envelope.failed() {
            return None;
        }
        let content = envelope.content.as_ref()?;
        let permission = parse_room_permission(content);
        let name = permission.channel_name.trim();
        (!name.is_empty()).then(|| name.to_string())
    }

    /// 统一 room/info 出口：发言权限与频道元数据。
    pub async fn inspect_permission(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<Option<RoomPermission>, String> {
        let Some(envelope) = self
            .room_info(client, gate, device_id, token, channel_id, force)
            .await?
        else {
            return Ok(None);
        };
        if envelope.failed() {
            return Err(if envelope.message.trim().is_empty() {
                "获取房间发言权限失败".to_string()
            } else {
                envelope.message
            });
        }
        let content = envelope.content.unwrap_or_else(|| json!({}));
        let mut permission = parse_room_permission(&content);
        if permission.channel_id.is_empty() {
            permission.channel_id = channel_id.trim().to_string();
        }
        Ok(Some(permission))
    }

    /// 统一 room/info 出口：小房间门禁定性。
    pub async fn inspect_gate(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<Option<RoomGate>, String> {
        let Some(envelope) = self
            .room_info(client, gate, device_id, token, channel_id, force)
            .await?
        else {
            return Ok(None);
        };
        if !envelope.failed() {
            return Ok(None);
        }
        Ok(Some(classify_room_gate(envelope.status, &envelope.message)))
    }

    /// 统一 room/info 出口：暗号题面。
    pub async fn inspect_question(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<Option<RoomQuestion>, String> {
        if channel_id.trim().is_empty() {
            return Ok(None);
        }
        let Some(envelope) = self
            .room_info(client, gate, device_id, token, channel_id, force)
            .await?
        else {
            return Ok(None);
        };
        if !envelope.failed() {
            return Ok(None);
        }
        match parse_question_envelope(&envelope.message) {
            Some((question_id, question)) => Ok(Some(RoomQuestion {
                question_id,
                question,
            })),
            None => Err(if envelope.message.trim().is_empty() {
                "获取暗号问题失败".to_string()
            } else {
                envelope.message
            }),
        }
    }

    /// 统一 room/info 出口：频道归属反查。
    pub async fn inspect_owner(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
        force: bool,
    ) -> Result<RoomOwner, RoomInfoError> {
        let envelope = self
            .room_info(client, gate, device_id, token, channel_id, force)
            .await
            .map_err(RoomInfoError::from)?;
        let Some(envelope) = envelope else {
            return Ok(RoomOwner {
                channel_id: channel_id.to_string(),
                server_id: String::new(),
                owner_id: 0,
            });
        };
        if !envelope.failed() {
            let content = envelope.content.unwrap_or_else(|| json!({}));
            return Ok(parse_room_owner(&content, channel_id));
        }
        Err(RoomInfoError {
            status: envelope.status,
            gate: classify_room_gate(envelope.status, &envelope.message),
            message: envelope.message,
        })
    }

    /// 关注 / 取关后立即作废成员 → server 映射（与旧版 `invalidate_star_server_map`
    /// 同语义），下一次解析重拉映射，避免新关注成员在 TTL 内解析不到房间。
    pub fn invalidate_star_map(&self) {
        *self
            .star_map
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    fn cached_star_map(&self) -> Option<HashMap<String, String>> {
        let guard = self
            .star_map
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().and_then(|cached| {
            (cached.fetched_at.elapsed() < STAR_MAP_TTL).then(|| cached.map.clone())
        })
    }

    /// 关注成员 → serverId 映射（5 分钟缓存，空映射不缓存，同 key 在途合并）。
    pub async fn star_map(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
    ) -> Result<HashMap<String, String>, String> {
        if let Some(map) = self.cached_star_map() {
            return Ok(map);
        }
        let _guard = self.star_map_lock.lock().await;
        if let Some(map) = self.cached_star_map() {
            return Ok(map);
        }
        let map = star_server_map(client, gate, device_id, token).await?;
        if !map.is_empty() {
            *self
                .star_map
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(CachedMap {
                fetched_at: Instant::now(),
                map: map.clone(),
            });
        }
        Ok(map)
    }

    fn cached_detail(&self, server_id: &str) -> Option<ServerDetail> {
        let details = self
            .details
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        details.get(server_id).and_then(|cached| {
            (cached.fetched_at.elapsed() < SERVER_DETAIL_TTL).then(|| cached.detail.clone())
        })
    }

    /// `server/detail`（5 分钟缓存，同一 server 的在途请求串行合并；`force` 绕过缓存）。
    pub async fn detail(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        server_id: &str,
        force: bool,
    ) -> Result<ServerDetail, String> {
        let server_id = server_id.trim();
        if server_id.is_empty() {
            return Ok(ServerDetail::default());
        }
        if !force && let Some(detail) = self.cached_detail(server_id) {
            return Ok(detail);
        }
        let lock = {
            let mut locks = self
                .detail_locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            locks
                .entry(server_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;
        if !force && let Some(detail) = self.cached_detail(server_id) {
            return Ok(detail);
        }
        let detail = server_detail(client, gate, device_id, token, server_id).await?;
        self.details
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                server_id.to_string(),
                CachedDetail {
                    fetched_at: Instant::now(),
                    detail: detail.clone(),
                },
            );
        Ok(detail)
    }

    /// 成员房间概览：命中落盘频道映射时零网络返回；否则按旧版口径用 `server/jump`
    /// 解析权威主频道（serverId + channelId），再拉 `server/detail` 补频道名等元数据。
    pub async fn overview(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        user_id: i64,
    ) -> Result<RoomOverview, String> {
        if let Some((server_id, channel_id)) = self.cached_channel(user_id) {
            return Ok(RoomOverview {
                user_id,
                server_id,
                server_name: String::new(),
                server_icon: String::new(),
                channels: vec![RoomChannel {
                    channel_id,
                    ..Default::default()
                }],
            });
        }
        // 星图只用于前置判定「该成员是否有房间服务器」，给出与旧版一致的报错；
        // 权威归属以 jump 回包为准。
        let map = self.star_map(client, gate, device_id, token).await?;
        if !map.contains_key(&user_id.to_string()) {
            return Err("未找到该成员的房间服务器（请确认已登录并关注该成员）".to_string());
        }
        let reference = room_channel(client, gate, device_id, token, user_id).await?;
        let server_id = if reference.server_id.trim().is_empty() {
            map.get(&user_id.to_string()).cloned().unwrap_or_default()
        } else {
            reference.server_id.clone()
        };
        if reference.channel_id.trim().is_empty() || server_id.trim().is_empty() {
            return Err("未找到该成员的房间服务器（请确认已登录并关注该成员）".to_string());
        }
        self.remember_channel(user_id, &server_id, &reference.channel_id);
        // detail 只补元数据（频道名 / server 资料），失败不阻断进房（旧版同样不依赖它进房）。
        let detail = self
            .detail(client, gate, device_id, token, &server_id, false)
            .await
            .unwrap_or_default();
        // 主频道排首位：与旧版「jump 结果即进房频道」的口径一致。
        let mut channels: Vec<RoomChannel> = detail
            .channels
            .iter()
            .map(|channel| RoomChannel {
                channel_id: channel.channel_id.clone(),
                channel_name: channel.channel_name.clone(),
                last_message: String::new(),
                last_sender: String::new(),
            })
            .collect();
        channels.sort_by_key(|channel| channel.channel_id != reference.channel_id);
        Ok(RoomOverview {
            user_id,
            server_id: if detail.server_id.is_empty() {
                server_id
            } else {
                detail.server_id
            },
            server_name: detail.server_name,
            server_icon: detail.server_icon,
            channels,
        })
    }

    /// 房间发言权限（共用 room/info 5 秒短缓存与在途合并）。
    pub async fn permissions(
        &self,
        client: &reqwest::Client,
        gate: &NetGate,
        device_id: &str,
        token: &str,
        channel_id: &str,
    ) -> Result<Option<RoomPermission>, String> {
        self.inspect_permission(client, gate, device_id, token, channel_id, false)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_real_qchat_text_and_member_flag_without_token() {
        let raw = json!({
            "bodys": "你好",
            "extInfo": "{\"user\":{\"userId\":103,\"nickName\":\"成员\",\"avatar\":\"/avatar/a.jpg\",\"level\":4,\"roleId\":3}}",
            "msgIdClient": "cid", "msgIdServer": "sid", "msgTime": 1797521578958i64, "msgType": "TEXT"
        });
        let message = message_from_raw(&raw);
        assert_eq!(message.kind, "text");
        assert_eq!(message.text, "你好");
        assert_eq!(message.nick, "成员");
        assert_eq!(message.avatar, "https://source.48.cn/avatar/a.jpg");
        assert!(message.is_member);
        assert_eq!(message.msg_time_ms, 1797521578958);
    }

    #[test]
    fn qchat_push_normalizer_matches_history_message_shape() {
        let raw = crate::nim_qchat::QChatRawMessage {
            server_id: "1".to_string(),
            channel_id: "2".to_string(),
            from_account: "1001".to_string(),
            from_client_type: 1,
            from_nick: "发送者".to_string(),
            time: 1797521578958,
            msg_type: 0,
            body: "实时你好".to_string(),
            attachment: String::new(),
            ext: "{\"user\":{\"userId\":1001,\"nickName\":\"发送者\",\"roleId\":1,\"level\":7}}"
                .to_string(),
            msg_id_client: "push-client-id".to_string(),
            msg_id_server: "push-server-id".to_string(),
        };
        let message = message_from_qchat(&raw);
        assert_eq!(message.kind, "text");
        assert_eq!(message.text, "实时你好");
        assert_eq!(message.id, "push-client-id");
        assert_eq!(message.msg_id_server, "push-server-id");
        assert_eq!(message.nick, "发送者");
        assert_eq!(message.msg_time_ms, 1797521578958);

        let reply = crate::nim_qchat::QChatRawMessage {
            msg_type: 100,
            attachment: "{\"replyInfo\":{\"text\":\"被回复内容\"}}".to_string(),
            ..raw.clone()
        };
        let reply = message_from_qchat(&reply);
        assert_eq!(reply.kind, "reply");
        assert_eq!(reply.text, "被回复内容");

        let gift_reply = crate::nim_qchat::QChatRawMessage {
            msg_type: 100,
            attachment: "{\"giftReplyInfo\":{\"replyName\":\"原发送者\",\"replyText\":\"送给 A 1个荧光棒\",\"replyMessageId\":\"cid-1\",\"text\":\"谢谢\"},\"messageType\":\"GIFTREPLY\"}".to_string(),
            ..raw.clone()
        };
        let gift_reply = message_from_qchat(&gift_reply);
        assert_eq!(gift_reply.kind, "reply");
        assert_eq!(gift_reply.text, "谢谢");
        assert_eq!(gift_reply.reply_to_name, "原发送者");
        assert_eq!(gift_reply.reply_to_text, "送给 A 1个荧光棒");
        assert_eq!(gift_reply.reply_to_message_id, "cid-1");
        assert!(gift_reply.reply_is_gift);
        assert_eq!(gift_reply.msg_id_client, "push-client-id");
    }

    #[test]
    fn reply_payloads_keep_quote_metadata_and_gift_summary() {
        let raw = json!({
            "msgType": "REPLY",
            "bodys": "{\"replyInfo\":{\"replyName\":\"小明\",\"replyText\":\"\",\"replyMessageId\":\"orig-1\",\"text\":\"收到\",\"giftInfo\":{\"giftName\":\"荧光棒\",\"giftNum\":3}},\"messageType\":\"REPLY\"}",
            "extInfo": "{}",
            "msgIdClient": "reply-cid-1",
            "msgIdServer": "reply-sid-1",
            "msgTime": 1797521578999i64
        });
        let message = message_from_raw(&raw);
        assert_eq!(message.kind, "reply");
        assert_eq!(message.text, "收到");
        assert_eq!(message.reply_to_name, "小明");
        assert_eq!(message.reply_to_text, "[礼物] 荧光棒 x3");
        assert_eq!(message.reply_to_message_id, "orig-1");
        assert!(message.reply_is_gift);
        assert_eq!(message.msg_id_client, "reply-cid-1");
    }

    #[test]
    fn normalizes_rich_image_audio_live_and_gift_payloads() {
        let image = message_from_raw(&json!({
            "msgType": "IMAGE",
            "bodys": "{\"w\":3024,\"h\":4032,\"url\":\"https://cdn.example/a.jpg\"}",
            "extInfo": "{}"
        }));
        assert_eq!(image.kind, "image");
        assert_eq!(image.image_width, 3024);
        assert_eq!(image.image_height, 4032);
        assert_eq!(image.image_url, "https://cdn.example/a.jpg");
        assert_eq!(image.text, "[图片消息]");

        let audio = message_from_raw(&json!({
            "msgType": "AUDIO", "bodys": "{\"dur\":2879,\"url\":\"https://cdn.example/a.aac\"}", "extInfo": "{}"
        }));
        assert_eq!(audio.kind, "audio");
        assert_eq!(audio.audio_duration_ms, 2879);
        assert_eq!(audio.audio_url, "https://cdn.example/a.aac");

        let live = message_from_raw(&json!({
            "msgType": "LIVEPUSH",
            "bodys": "{\"livePushInfo\":{\"liveId\":\"42\",\"liveTitle\":\"今晚直播\",\"liveCover\":\"/cover.jpg\",\"shortPath\":\"live/playdetail?id=42\"}}"
        }));
        assert_eq!(live.kind, "live");
        assert_eq!(live.live_id, "42");
        assert_eq!(live.live_title, "今晚直播");
        assert_eq!(live.live_cover, "https://source.48.cn/cover.jpg");
        assert_eq!(live.text, "[直播分享] 今晚直播");

        let gift = message_from_raw(&json!({
            "msgType": "GIFT_TEXT",
            "bodys": "{\"giftInfo\":{\"giftName\":\"灯火圣诞\",\"giftNum\":3,\"picPath\":\"/gift.png\",\"userName\":\"成员\"}}"
        }));
        assert_eq!(gift.kind, "gift");
        assert_eq!(gift.gift_name, "灯火圣诞");
        assert_eq!(gift.gift_count, 3);
        assert_eq!(gift.gift_icon, "https://source.48.cn/gift.png");
        assert_eq!(gift.text, "[礼物] 灯火圣诞 x3");
    }

    #[test]
    fn non_text_messages_are_labelled_not_silently_dropped() {
        let raw = json!({ "msgType": "IMAGE", "bodys": "{}", "extInfo": "{}" });
        let message = message_from_raw(&raw);
        assert_eq!(message.kind, "image");
        assert_eq!(message.text, "[图片消息]");
        assert_eq!(message.nick, "口袋用户");
    }
    #[tokio::test]
    async fn answer_validation_fails_before_any_network_request() {
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let empty = check_room_answer(&client, &gate, "device", "token", "596", "  ")
            .await
            .unwrap();
        assert!(!empty.ok);
        assert_eq!(empty.reason, "wrong");
        assert_eq!(empty.message, "请输入暗号");
        let missing = check_room_answer(&client, &gate, "device", "token", "", "答案")
            .await
            .unwrap();
        assert!(!missing.ok);
        assert_eq!(missing.reason, "wrong");
        assert_eq!(missing.message, "未取到暗号问题，请稍后重试");
    }

    #[test]
    fn parses_server_tab_ids_and_icons_safely() {
        let tabs = json!({
            "serverTabList": [
                { "tabId": 3 }, { "tabId": "4" }, { "tabId": 3 }, { "tabId": 0 }, { "tabId": "x" }
            ]
        });
        assert_eq!(parse_server_tab_ids(&tabs), vec![3, 4]);
        let icons = parse_server_icons(&json!({
            "serverApiList": [
                { "serverId": 10, "serverIcon": "/icon.png" },
                { "serverId": "11", "serverIcon": "", "serverDefaultIcon": "/default.png" },
                { "serverId": "12", "serverIcon": "https://cdn.example.com/a.png" },
                { "serverId": "", "serverIcon": "/x.png" }
            ]
        }));
        assert_eq!(
            icons.get("10").map(String::as_str),
            Some("https://source.48.cn/icon.png")
        );
        assert_eq!(
            icons.get("11").map(String::as_str),
            Some("https://source.48.cn/default.png")
        );
        assert_eq!(
            icons.get("12").map(String::as_str),
            Some("https://cdn.example.com/a.png")
        );
        assert_eq!(icons.len(), 3);
        let fallback_list = parse_server_icons(&json!({
            "userTeamServerList": [{ "serverId": "20", "serverDefaultIcon": "/d.png" }]
        }));
        assert_eq!(
            fallback_list.get("20").map(String::as_str),
            Some("https://source.48.cn/d.png")
        );
        assert!(parse_server_icons(&json!({})).is_empty());
    }

    #[tokio::test]
    async fn server_icons_without_targets_fails_before_any_network_request() {
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let icons = server_icons(&client, &gate, "device", "token", &[])
            .await
            .unwrap();
        assert!(icons.is_empty());
        let icons = server_icons(&client, &gate, "device", "token", &["  ".to_string()])
            .await
            .unwrap();
        assert!(icons.is_empty());
    }

    #[tokio::test]
    async fn follow_validation_fails_before_any_network_request() {
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let error = follow_member(&client, &gate, "device", "token", 0)
            .await
            .unwrap_err();
        assert_eq!(error, "成员 ID 无效");
        let error = unfollow_member(&client, &gate, "device", "token", -3)
            .await
            .unwrap_err();
        assert_eq!(error, "成员 ID 无效");
        assert_eq!(follow_body(103), json!({ "toSourceId": 103, "toType": 1 }));
    }

    #[test]
    fn classifies_room_gate_by_message_before_status_code() {
        let question =
            classify_room_gate(Some(2001), r#"{"questionId":"596","question":"谁是队长"}"#);
        assert_eq!(question.kind, RoomGateKind::Question);
        assert_eq!(question.message, "");
        assert_eq!(
            parse_question_envelope(r#"{"questionId":596}"#).unwrap().0,
            "596"
        );
        assert!(parse_question_envelope("普通错误").is_none());

        let chicken = classify_room_gate(Some(2002), "需赠送鸡腿后进入");
        assert_eq!(chicken.kind, RoomGateKind::ChickenLeg);
        assert!(chicken.kind.is_small_room());

        let contribution = classify_room_gate(Some(2002), "获取房间归属失败");
        assert_eq!(contribution.kind, RoomGateKind::Contribution);
        assert!(!contribution.kind.is_small_room());

        let unknown = classify_room_gate(None, "暂无权限访问该频道");
        assert_eq!(unknown.kind, RoomGateKind::Unknown);
        assert!(!unknown.kind.is_small_room());
    }

    #[test]
    fn parses_server_detail_channel_metadata_and_room_owner() {
        let detail = parse_server_detail(
            "88",
            &json!({
                "chatServerInfo": { "serverId": 88, "serverName": "团队" },
                "channelInfoList": [
                    { "channelId": 1001, "channelName": "主房间", "type": 1, "ownerId": 63,
                      "channelCustom": { "channelFunctionType": "CHAT_CHANNEL" } },
                    { "channelId": "sys", "channelName": "系统", "type": 0 },
                    { "channelId": "h5", "channelName": "活动", "type": 1,
                      "channelCustom": { "channelFunctionType": "H5_INFO" } },
                    { "channelId": "small", "channelName": "小房间", "type": 1 }
                ]
            }),
        );
        assert_eq!(detail.server_id, "88");
        assert_eq!(detail.channels.len(), 4);
        assert_eq!(detail.channels[0].owner_id, Some(63));
        assert_eq!(detail.channels[0].function_type, "CHAT_CHANNEL");
        assert_eq!(detail.channels[1].channel_type, Some(0));
        assert_eq!(detail.channels[2].function_type, "H5_INFO");
        assert_eq!(detail.channels[3].owner_id, None);

        let owner = parse_room_owner(
            &json!({ "channelInfo": { "channelId": 2002, "serverId": "88", "ownerId": "63" } }),
            "fallback",
        );
        assert_eq!(owner.channel_id, "2002");
        assert_eq!(owner.server_id, "88");
        assert_eq!(owner.owner_id, 63);
        let fallback = parse_room_owner(&json!({}), "c1");
        assert_eq!(fallback.channel_id, "c1");
        assert_eq!(fallback.owner_id, 0);
    }

    #[test]
    fn normalizes_last_message_identity_keys() {
        let item = json!({
            "channelId": 1001,
            "serverId": 88,
            "starName": "成员",
            "msgContent": "你好",
            "msgTime": 1797521578958i64,
        });
        let message = normalize_last_message(&item).unwrap();
        assert_eq!(message.channel_id, "1001");
        assert_eq!(message.server_id, "88");
        assert_eq!(message.msg_key, "1797521578958:你好");
        assert_eq!(message.msg_time, 1797521578958);

        let with_id = json!({
            "channelId": "c1",
            "msgidClient": "client-1",
            "msgIdServer": "server-1",
            "msgContent": {"text": "对象内容"},
            "msgTime": "123",
        });
        let message = normalize_last_message(&with_id).unwrap();
        assert_eq!(message.msg_key, "client-1");
        assert_eq!(message.msg_content, "{\"text\":\"对象内容\"}");
        assert_eq!(message.msg_time, 123);
        assert!(normalize_last_message(&json!({ "msgContent": "无频道" })).is_none());
    }

    #[test]
    fn normalizes_video_flip_and_system_messages() {
        let video = message_from_raw(&json!({
            "msgType": "VIDEO",
            "bodys": "{\"url\":\"/v/a.mp4\",\"coverUrl\":\"/c/a.jpg\",\"w\":1080,\"h\":1920}",
            "extInfo": "{}"
        }));
        assert_eq!(video.kind, "video");
        assert_eq!(video.text, "[视频消息]");
        assert_eq!(video.video_url, "https://mp4.48.cn/v/a.mp4");
        assert_eq!(video.video_poster, "https://source.48.cn/c/a.jpg");
        assert_eq!(video.video_width, 1080);
        assert_eq!(video.video_height, 1920);

        let flip = message_from_raw(&json!({
            "msgType": "FLIPCARD_AUDIO",
            "bodys": "{\"filpCardAudioInfo\":{\"question\":\"今天开心吗\",\"answer\":\"{\\\"url\\\":\\\"/a/voice.m4a\\\"}\"}}",
            "extInfo": "{}"
        }));
        assert_eq!(flip.kind, "flip");
        assert_eq!(flip.text, "[翻牌回复]");
        assert_eq!(flip.audio_url, "https://mp4.48.cn/a/voice.m4a");
        assert_eq!(flip.reply_to_name, "提问");
        assert_eq!(flip.reply_to_text, "今天开心吗");

        let system = message_from_raw(&json!({ "msgType": "DISABLE_SPEAK", "bodys": "{}" }));
        assert_eq!(system.kind, "system");
        assert_eq!(system.text, "[禁言通知]");
        let close = message_from_raw(&json!({ "msgType": "CLOSE_ROOM_CHAT", "bodys": "{}" }));
        assert_eq!(close.kind, "system");
        assert_eq!(close.text, "[房间聊天已关闭]");
        let deleted = message_from_raw(&json!({ "msgType": "DELETE", "msgIdClient": "d1" }));
        assert_eq!(deleted.kind, "delete");
    }

    #[test]
    fn qchat_media_types_and_second_timestamps_are_normalized() {
        let image = crate::nim_qchat::QChatRawMessage {
            server_id: "1".to_string(),
            channel_id: "2".to_string(),
            from_account: "1001".to_string(),
            from_client_type: 1,
            from_nick: "发送者".to_string(),
            time: 1_797_521_578,
            msg_type: 1,
            body: String::new(),
            attachment: "{\"url\":\"/img/a.jpg\",\"w\":640,\"h\":480}".to_string(),
            ext: "{}".to_string(),
            msg_id_client: "pic-1".to_string(),
            msg_id_server: "pic-s1".to_string(),
        };
        let message = message_from_qchat(&image);
        assert_eq!(message.kind, "image");
        assert_eq!(message.image_url, "https://source.48.cn/img/a.jpg");
        assert_eq!(message.image_width, 640);
        assert_eq!(message.msg_time_ms, 1_797_521_578_000);
    }

    #[test]
    fn parses_server_detail_metadata_and_permissions() {
        let detail = parse_server_detail(
            "88",
            &json!({
                "chatServerInfo": {
                    "serverId": 88,
                    "serverName": "成员房间",
                    "serverIcon": "/icon.png",
                    "serverDefaultIcon": "/default.png",
                    "serverBgWallImg": "/bg.jpg",
                    "serverOwner": "63",
                    "serverOwnerName": "房主",
                    "fansNum": "1200",
                    "guardNum": "30",
                    "guardIcon": "/guard.png"
                },
                "visitorInfo": { "visitorFollowDays": "365", "visitorCardMonthDays": "7" },
                "channelInfoList": [
                    { "channelId": 1001, "channelName": "主房间", "type": 1,
                      "channelCustom": { "channelFunctionType": "CHAT_CHANNEL", "channelIcon": "/ch.png",
                                         "jumpPath": "/pages/room", "channelStatus": 1 } }
                ]
            }),
        );
        assert_eq!(detail.server_name, "成员房间");
        assert_eq!(detail.server_icon, "https://source.48.cn/icon.png");
        assert_eq!(
            detail.server_default_icon,
            "https://source.48.cn/default.png"
        );
        assert_eq!(detail.server_bg_wall_img, "https://source.48.cn/bg.jpg");
        assert_eq!(detail.server_owner, "63");
        assert_eq!(detail.fans_num, "1200");
        assert_eq!(detail.guard_num, "30");
        assert_eq!(detail.visitor_follow_days, "365");
        assert_eq!(detail.visitor_card_month_days, "7");
        assert_eq!(detail.channels[0].icon, "https://source.48.cn/ch.png");
        assert!(
            detail.channels[0]
                .channel_custom
                .contains("\"jumpPath\":\"/pages/room\"")
        );
        assert!(
            detail.channels[0]
                .channel_custom
                .contains("\"channelStatus\":1")
        );

        let permission = parse_room_permission(&json!({
            "userFunction": { "sendText": false, "cdTime": "1500" },
            "roomRole": 2,
            "followFlag": true,
            "channelInfo": { "hasMsgBoard": 0 }
        }));
        assert!(!permission.send_text);
        assert_eq!(permission.cd_time, 1500);
        assert_eq!(permission.room_role, "2");
        assert!(permission.follow_flag);
        assert_eq!(permission.has_msg_board, Some(false));
        let defaults = parse_room_permission(&json!({}));
        assert!(defaults.send_text);
        assert_eq!(defaults.room_role, "0");
        assert_eq!(defaults.has_msg_board, None);
    }

    fn cache_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "d48-room-cache-{tag}-{}-{}",
            std::process::id(),
            now_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn room_cache_restores_channels_and_serves_overview_without_network() {
        let dir = cache_test_dir("restore");
        {
            let cache = RoomCache::load(&dir);
            cache.remember_channel(101, "900", "9001");
        }
        let restored = RoomCache::load(&dir);
        assert_eq!(
            restored.cached_channel(101),
            Some(("900".to_string(), "9001".to_string()))
        );
        // 命中落盘频道映射时 overview 不发起任何网络请求（空 token 也不报错）。
        let client = reqwest::Client::new();
        let gate = NetGate::new();
        let overview = restored
            .overview(&client, &gate, "device", "", 101)
            .await
            .unwrap();
        assert_eq!(overview.server_id, "900");
        assert_eq!(overview.channels[0].channel_id, "9001");
        // 落盘映射也能零网络给出列表用的 userId → serverId。
        assert_eq!(
            restored.channel_server_map().get(&101),
            Some(&"900".to_string())
        );
        // 换号清理账号相关缓存，但不丢跨账号的频道映射。
        restored.clear_account_caches();
        assert!(restored.cached_channel(101).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn room_cache_drops_expired_entries_on_load() {
        let dir = cache_test_dir("expire");
        let file = dir.join(CHANNEL_CACHE_FILE);
        std::fs::write(
            &file,
            format!(
                r#"{{"version":1,"channels":{{"1":{{"serverId":"9","channelId":"91","resolvedAt":0}},"2":{{"serverId":"9","channelId":"92","resolvedAt":{}}}}}}}"#,
                now_millis()
            ),
        )
        .unwrap();
        let cache = RoomCache::load(&dir);
        assert!(cache.cached_channel(1).is_none());
        assert_eq!(
            cache.cached_channel(2),
            Some(("9".to_string(), "92".to_string()))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_room_dress_up_and_backgrounds() {
        let perm = parse_room_permission(&json!({
            "channelInfo": { "channelId": "c1", "serverId": "s1", "bgImg": "/channel-bg.png" },
            "userChatConfig": { "bgImg": "/user-bg.png", "bubbleId": 338785331586015244_i64 },
            "roomSetting": { "roomBg": "/room-bg.png" },
            "userFunction": { "sendText": true, "sendGift": false },
        }));
        assert_eq!(perm.bg_img, "/channel-bg.png");
        assert_eq!(perm.user_chat_config_bg_img, "/user-bg.png");
        assert_eq!(perm.room_bg_img, "/room-bg.png");
        assert_eq!(perm.bubble_id, "338785331586015244");

        let msg = message_from_raw(&json!({
            "msgIdClient": "m1",
            "msgTime": 1_700_000_000_000_i64,
            "msgType": "TEXT",
            "bodys": "你好",
            "extInfo": json!({
                "bubbleId": 338785331586015244_i64,
                "user": { "userId": 1001, "nickName": "测试", "pfUrl": "/frame.png", "roleId": 1 }
            }).to_string()
        }));
        assert_eq!(msg.avatar_frame, "https://source.48.cn/frame.png");
        assert_eq!(msg.bubble_id, "338785331586015244");
    }
}
