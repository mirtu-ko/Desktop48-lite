//! 口袋直播领域的公开列表、详情与回放地址解析。
//!
//! 受保护的 RTMP 地址与短时 secret 只在 [`LiveStream`] 内部回传给调用方（媒体会话 /
//! 录制任务），**不会**出现在 [`LiveDetail`] 或任何对外 DTO 里。

use serde_json::{Value, json};

use crate::api::{PocketApi, json_i64, json_scalar_text, source_url};

const GET_LIVE_LIST: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveList";
const GET_LIVE_ONE: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveOne";
const LIVE_RESULT_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/result";
const MAX_BARRAGE_BYTES: usize = 8 * 1024 * 1024;

/// 一场直播 / 电台列表项。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveItem {
    pub live_id: String,
    pub title: String,
    pub anchor_name: String,
    pub user_id: String,
    pub cover_url: String,
    pub avatar_url: String,
    /// 1 = 视频直播，2 = 电台。
    pub live_type: i64,
    /// 0 = 直播，1 = 录屏。
    pub live_mode: i64,
    pub online_user_num: i64,
    pub ctime_ms: i64,
    pub duration: String,
    pub status: i64,
    /// 是否正在连麦（接口可能是布尔 / 0|1 / 字符串）。
    pub in_microphone_connection: bool,
    /// 是否正在连麦 PK。
    pub in_microphone_pk_connection: bool,
}

fn loose_flag(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(text)) => {
            let normalized = text.trim().to_ascii_lowercase();
            !normalized.is_empty() && normalized != "0" && normalized != "false"
        }
        _ => false,
    }
}

/// 一页公开直播列表及聚合计数。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveFeed {
    pub items: Vec<LiveItem>,
    pub video_live_count: u32,
    pub screen_live_count: u32,
    pub radio_count: u32,
    pub online_total: i64,
    pub fetched_at_ms: i64,
    pub next: String,
}

/// 安全的直播详情；受保护流地址只保留「是否存在」布尔值。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveDetail {
    pub live_id: String,
    pub title: String,
    pub anchor_name: String,
    pub avatar_url: String,
    pub cover_url: String,
    pub online_num: i64,
    pub live_type: i64,
    pub live_mode: i64,
    pub ctime_ms: i64,
    pub review: bool,
    pub carousel_urls: Vec<String>,
    pub carousel_interval_ms: i64,
    pub announcement: String,
    pub system_msg: String,
    pub room_id: String,
    pub stream_url_available: bool,
    /// 回放弹幕文件地址（`msgFilePath` 归一化后的绝对 URL）；空串 = 无回放弹幕。
    pub barrage_url: String,
    /// 主播 userId（仅用于直播禁言/拉黑通知的管理员操作者门控）。
    pub owner_user_id: String,
}

/// 直播结束复盘中的用户资料（`live/result` 的 `topUserList[].user`）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveResultUser {
    pub user_id: String,
    pub user_name: String,
    pub user_avatar: String,
    pub level: i64,
}

/// 复盘榜单条目：用户 + 本场贡献值。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveResultTopUser {
    pub user: LiveResultUser,
    pub money: i64,
}

/// 直播结束复盘（`live/result`）。字段以实测报文为准，数字常为字符串，映射时宽松解析。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveResult {
    pub live_id: String,
    /// 本场时长（毫秒）。
    pub live_time: i64,
    /// 总观看。
    pub live_online: i64,
    /// 总礼物流水。
    pub total_money: i64,
    pub user_name: String,
    pub top_users: Vec<LiveResultTopUser>,
}

/// 内部使用的流地址；`stream_path` 是受保护的 RTMP 地址，禁止进入任何 DTO。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveStream {
    pub live_id: String,
    pub stream_path: String,
}

/// 已校验的录播回放地址。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveReplay {
    pub live_id: String,
    pub playback_url: String,
}

/// 回放筛选条件：`0`（或空串）表示该层级不限。
///
/// 与 `archive/tauri-v0.2.8` 的级联筛选一致，上游只接受被选中层级的 ID；
/// 例如选中团队时只传 `team_id`，`user_id` 与 `group_id` 仍为 `0`。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveFeedFilter {
    pub user_id: String,
    pub team_id: String,
    pub group_id: String,
}

impl LiveFeedFilter {
    pub fn new(
        user_id: impl Into<String>,
        team_id: impl Into<String>,
        group_id: impl Into<String>,
    ) -> Self {
        Self {
            user_id: user_id.into(),
            team_id: team_id.into(),
            group_id: group_id.into(),
        }
    }

    fn normalized(value: &str) -> String {
        let value = value.trim();
        if value.is_empty() {
            "0".to_string()
        } else {
            value.to_string()
        }
    }
}

fn live_feed_request_body(record: bool, next: &str, filter: &LiveFeedFilter) -> Value {
    let record = if record { "true" } else { "false" };
    let requested = if next.trim().is_empty() {
        "0"
    } else {
        next.trim()
    };
    json!({
        "next": requested,
        "loadMore": "true",
        "userId": LiveFeedFilter::normalized(&filter.user_id),
        "teamId": LiveFeedFilter::normalized(&filter.team_id),
        "groupId": LiveFeedFilter::normalized(&filter.group_id),
        "record": record
    })
}

/// 拉取一页公开直播列表（`record=false`）或录播列表（`record=true`）。
///
/// `next` 是上一页响应里的游标；首页传 `"0"`。每次只请求一页，让列表滚动时按需翻页；
/// 游标为空、为 `"0"`、与请求值相同或本页没有有效条目时归一化为 `"0"`（没有更多）。
pub async fn fetch_live_feed_page(
    api: &PocketApi,
    record: bool,
    next: &str,
) -> Result<LiveFeed, String> {
    fetch_live_feed_page_filtered(api, record, next, &LiveFeedFilter::default()).await
}

/// 带团体 / 队伍 / 成员筛选的公开列表（回放页级联筛选用）。
pub async fn fetch_live_feed_page_filtered(
    api: &PocketApi,
    record: bool,
    next: &str,
    filter: &LiveFeedFilter,
) -> Result<LiveFeed, String> {
    let requested = if next.trim().is_empty() {
        "0"
    } else {
        next.trim()
    };
    let content = api
        .post_pocket(GET_LIVE_LIST, live_feed_request_body(record, next, filter))
        .await?;
    let rows = content
        .get("liveList")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut seen = std::collections::BTreeSet::new();
    let mut items = Vec::new();
    for row in rows {
        let item = map_live_item(&row);
        if !item.live_id.is_empty() && seen.insert(item.live_id.clone()) {
            items.push(item);
        }
    }
    let candidate = json_scalar_text(content.get("next"));
    let next_cursor =
        if candidate.is_empty() || candidate == "0" || candidate == requested || items.is_empty() {
            "0".to_string()
        } else {
            candidate
        };
    Ok(aggregate_live_feed(items, next_cursor))
}

/// 兼容旧调用方：一次性顺序拉取最多 10 页并去重。
pub async fn fetch_live_feed(api: &PocketApi, record: bool) -> Result<LiveFeed, String> {
    let mut seen = std::collections::BTreeSet::new();
    let mut items = Vec::new();
    let mut next = "0".to_string();
    for _ in 0..10 {
        let page = fetch_live_feed_page(api, record, &next).await?;
        for item in page.items {
            if seen.insert(item.live_id.clone()) {
                items.push(item);
            }
        }
        if page.next == "0" {
            next = "0".to_string();
            break;
        }
        next = page.next;
    }
    Ok(aggregate_live_feed(items, next))
}

fn aggregate_live_feed(items: Vec<LiveItem>, next: String) -> LiveFeed {
    let video_live_count = items
        .iter()
        .filter(|item| item.live_type == 1 && item.live_mode != 1)
        .count() as u32;
    let screen_live_count = items
        .iter()
        .filter(|item| item.live_type == 1 && item.live_mode == 1)
        .count() as u32;
    let radio_count = items.iter().filter(|item| item.live_type == 2).count() as u32;
    let online_total = items.iter().map(|item| item.online_user_num.max(0)).sum();
    LiveFeed {
        items,
        video_live_count,
        screen_live_count,
        radio_count,
        online_total,
        fetched_at_ms: now_ms(),
        next,
    }
}

fn stream_from_live_content(content: &Value, requested: &str) -> LiveStream {
    let real_id = json_scalar_text(content.get("liveId"));
    LiveStream {
        live_id: if real_id.is_empty() {
            requested.to_string()
        } else {
            real_id
        },
        stream_path: json_scalar_text(content.get("playStreamPath")),
    }
}

async fn fetch_live_one_content(api: &PocketApi, live_id: &str) -> Result<(String, Value), String> {
    if live_id.trim().is_empty() {
        return Err("直播 liveId 不能为空".to_string());
    }
    let requested = live_id.trim().to_string();
    let content = api
        .post_pocket(
            GET_LIVE_ONE,
            json!({ "type": 1, "userId": "0", "liveId": requested }),
        )
        .await?;
    Ok((requested, content))
}

/// 拉取一场直播的安全详情；流地址只折算成 `stream_url_available`。
pub async fn fetch_live_detail(api: &PocketApi, live_id: &str) -> Result<LiveDetail, String> {
    let (_, content) = fetch_live_one_content(api, live_id).await?;
    Ok(map_live_detail(&content))
}

/// 一次 `getLiveOne` 同时得到安全详情与受保护流地址，避免打开浮窗前重复请求同一接口。
pub async fn fetch_live_detail_and_stream(
    api: &PocketApi,
    live_id: &str,
) -> Result<(LiveDetail, LiveStream), String> {
    let (requested, content) = fetch_live_one_content(api, live_id).await?;
    Ok(live_detail_and_stream_from_content(&content, &requested))
}

fn live_detail_and_stream_from_content(
    content: &Value,
    requested: &str,
) -> (LiveDetail, LiveStream) {
    (
        map_live_detail(content),
        stream_from_live_content(content, requested),
    )
}

/// 拉取受保护的直播流地址；调用方负责把 `stream_path` 留在 Rust 内。
pub async fn fetch_live_stream(api: &PocketApi, live_id: &str) -> Result<LiveStream, String> {
    let (requested, content) = fetch_live_one_content(api, live_id).await?;
    Ok(stream_from_live_content(&content, &requested))
}

fn replay_from_live_content(
    content: &Value,
    requested: &str,
    date_prefix: &str,
) -> Result<LiveReplay, String> {
    let review = content
        .get("review")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !review {
        return Err("录播回放尚未生成，请稍后重试".to_string());
    }
    let raw_url = json_scalar_text(content.get("playStreamPath"));
    if raw_url.is_empty() {
        return Err("未获取到录播播放地址".to_string());
    }
    let playback_url = rewrite_replay_url(&raw_url, date_prefix)?;
    let real_id = json_scalar_text(content.get("liveId"));
    Ok(LiveReplay {
        live_id: if real_id.is_empty() {
            requested.to_string()
        } else {
            real_id
        },
        playback_url,
    })
}

/// 解析一场已生成录播的公开播放地址（校验允许的域名并按开播日期重写路径）。
pub async fn fetch_live_replay(
    api: &PocketApi,
    live_id: &str,
    date_prefix: &str,
) -> Result<LiveReplay, String> {
    let (requested, content) = fetch_live_one_content(api, live_id).await?;
    replay_from_live_content(&content, &requested, date_prefix)
}

/// 一次 `getLiveOne` 同时得到回放详情与公开录播地址；录播尚未生成/地址非法通过内层 Result 返回。
pub async fn fetch_live_detail_and_replay(
    api: &PocketApi,
    live_id: &str,
    date_prefix: &str,
) -> Result<(LiveDetail, Result<LiveReplay, String>), String> {
    let (requested, content) = fetch_live_one_content(api, live_id).await?;
    let replay = replay_from_live_content(&content, &requested, date_prefix);
    Ok((map_live_detail(&content), replay))
}

/// 把上游 `msgFilePath` 归一成可直接请求的绝对 HTTP(S) 地址。
/// 实测多为完整 URL；兼容相对路径（旧测试 fixture `/barrage.json` 与无前导斜杠）。
pub fn normalize_barrage_url(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    if let Some(rest) = raw.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if raw.starts_with('/') {
        return format!("https://source.48.cn{raw}");
    }
    format!("https://source.48.cn/{raw}")
}

/// 下载回放弹幕原文（LRC 风格文本）；URL 走与通用 HTTP 相同的白名单与出口限流。
pub async fn fetch_barrage_text(api: &PocketApi, raw_url: &str) -> Result<String, String> {
    let url = normalize_barrage_url(raw_url);
    if url.is_empty() {
        return Err("没有可用的回放弹幕地址".to_string());
    }
    let bytes = crate::net::fetch_bytes(&api.client, &api.gate, &url, MAX_BARRAGE_BYTES).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 宽松数字：数字 / 数字字符串都认，负数与非数字按 0。
fn loose_count(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value.floor() as i64)
            .unwrap_or(0),
        Some(Value::String(text)) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value.floor() as i64)
            .unwrap_or(0),
        _ => 0,
    }
}

/// 宽松文本：字符串去首尾空白；数字/布尔转字符串；其余空串。
fn loose_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

fn map_live_result_user(row: &Value) -> LiveResultUser {
    let user = row
        .get("user")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or(Value::Null);
    LiveResultUser {
        user_id: loose_text(user.get("userId")),
        user_name: loose_text(user.get("userName")),
        user_avatar: crate::api::source_url(&loose_text(user.get("userAvatar"))),
        level: loose_count(user.get("level")),
    }
}

fn map_live_result(requested: &str, raw: &Value) -> LiveResult {
    let live_id = loose_text(raw.get("liveId"));
    let top_users = raw
        .get("topUserList")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    if !row.is_object() {
                        return None;
                    }
                    let user = map_live_result_user(row);
                    // 没有昵称的条目没有展示价值，整条丢弃。
                    if user.user_name.is_empty() {
                        return None;
                    }
                    Some(LiveResultTopUser {
                        user,
                        money: loose_count(row.get("money")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    LiveResult {
        live_id: if live_id.is_empty() {
            requested.to_string()
        } else {
            live_id
        },
        live_time: loose_count(raw.get("liveTime")),
        live_online: loose_count(raw.get("liveOnline")),
        total_money: loose_count(raw.get("totalMoney")),
        user_name: loose_text(raw.get("userName")),
        top_users,
    }
}

/// 拉取直播结束复盘（`live/result`，必须带登录 token）；字段宽松解析，绝不因脏数据抛错。
pub async fn fetch_live_result(
    api: &PocketApi,
    token: &str,
    live_id: &str,
) -> Result<LiveResult, String> {
    let live_id = live_id.trim();
    if live_id.is_empty() {
        return Err("直播 liveId 不能为空".to_string());
    }
    let content = crate::pocket_auth::call_api(
        &api.client,
        &api.gate,
        &api.device_id,
        token,
        LIVE_RESULT_URL,
        &json!({ "liveId": live_id }),
    )
    .await?;
    Ok(map_live_result(live_id, &content))
}

/// 拉取登录态的直播聊天室（弹幕）ID：优先 `chatroomId`，否则兼容旧接口 `roomId`。
/// 返回空串表示当前直播没有可用聊天室（包括 `0`、未登录会话等）。
pub async fn fetch_live_chatroom_id(
    api: &PocketApi,
    token: &str,
    live_id: &str,
) -> Result<String, String> {
    let live_id = live_id.trim();
    if live_id.is_empty() {
        return Err("直播 liveId 不能为空".to_string());
    }
    let content = crate::pocket_auth::call_api(
        &api.client,
        &api.gate,
        &api.device_id,
        token,
        GET_LIVE_ONE,
        &json!({ "type": 1, "userId": "0", "liveId": live_id }),
    )
    .await?;
    let chatroom = json_text_number(content.get("chatroomId"));
    if chatroom > 0 {
        return Ok(chatroom.to_string());
    }
    let room = json_text_number(content.get("roomId"));
    Ok(if room > 0 {
        room.to_string()
    } else {
        String::new()
    })
}

fn json_text_number(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

/// Normalize one `getLiveOne` payload into the safe live-detail shape.
/// The protected stream URL is deliberately reduced to a boolean and never copied.
fn map_live_detail(content: &Value) -> LiveDetail {
    let user = content.get("user").cloned().unwrap_or_default();
    let carousels = content
        .get("carousels")
        .and_then(|value| value.get("carousels"))
        .and_then(Value::as_array);
    let carousel_urls = carousels
        .map(|items| {
            items
                .iter()
                .map(|value| source_url(&json_scalar_text(Some(value))))
                .filter(|url| !url.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let carousel_interval_ms = content
        .get("carousels")
        .and_then(|value| value.get("carouselTime"))
        .and_then(|value| json_i64(Some(value)))
        .filter(|value| *value > 0)
        .unwrap_or(5000);
    LiveDetail {
        live_id: json_scalar_text(content.get("liveId")),
        title: json_scalar_text(content.get("title")),
        anchor_name: json_scalar_text(user.get("userName")),
        avatar_url: source_url(&json_scalar_text(user.get("userAvatar"))),
        cover_url: source_url(&json_scalar_text(content.get("coverPath"))),
        online_num: json_i64(content.get("onlineNum")).unwrap_or(0),
        live_type: json_i64(content.get("liveType")).unwrap_or(0),
        live_mode: json_i64(content.get("liveMode")).unwrap_or(0),
        ctime_ms: json_i64(content.get("ctime")).unwrap_or(0),
        review: content
            .get("review")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        carousel_urls,
        carousel_interval_ms,
        announcement: json_scalar_text(content.get("announcement")),
        system_msg: json_scalar_text(content.get("systemMsg")),
        room_id: json_scalar_text(content.get("roomId")),
        stream_url_available: !json_scalar_text(content.get("playStreamPath")).is_empty(),
        barrage_url: normalize_barrage_url(&json_scalar_text(content.get("msgFilePath"))),
        owner_user_id: json_scalar_text(user.get("userId")),
    }
}

fn map_live_item(row: &Value) -> LiveItem {
    let user = row.get("userInfo").cloned().unwrap_or_default();
    LiveItem {
        live_id: json_scalar_text(row.get("liveId")),
        title: json_scalar_text(row.get("title")),
        anchor_name: json_scalar_text(user.get("nickname")),
        user_id: json_scalar_text(user.get("userId")),
        cover_url: source_url(&json_scalar_text(row.get("coverPath"))),
        avatar_url: source_url(&json_scalar_text(user.get("avatar"))),
        live_type: json_i64(row.get("liveType")).unwrap_or(0),
        live_mode: json_i64(row.get("liveMode")).unwrap_or(0),
        online_user_num: json_i64(row.get("onlineUserNum")).unwrap_or(0),
        ctime_ms: json_i64(row.get("ctime")).unwrap_or(0),
        duration: json_scalar_text(row.get("duration")),
        status: json_i64(row.get("status")).unwrap_or(0),
        in_microphone_connection: loose_flag(row.get("inMicrophoneConnection")),
        in_microphone_pk_connection: loose_flag(row.get("inMicrophonePkConnection")),
    }
}

/// 一直播 HLS 路径按开播日期重写：`https://alcdn.hls.xiaoka.tv/<数字>/...`
/// 的首段数字替换为 `YYYYMD`，与原桌面端 `Tools.streamPathHandle` 一致。
fn rewrite_replay_url(raw: &str, date_prefix: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(raw).map_err(|_| "录播地址格式无效".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allowed = parsed.scheme() == "https" || parsed.scheme() == "http";
    let host_ok = [".48.cn", ".snh48.com", ".yunxinsvr.com", ".xiaoka.tv"]
        .iter()
        .any(|suffix| host.ends_with(suffix));
    if !allowed || !host_ok {
        return Err("录播地址不在允许范围内".to_string());
    }
    if host == "alcdn.hls.xiaoka.tv"
        && !date_prefix.is_empty()
        && date_prefix.chars().all(|c| c.is_ascii_digit())
    {
        let mut rewritten = parsed.clone();
        let path = parsed.path().to_string();
        let trimmed = path.trim_start_matches('/');
        let (first, tail) = trimmed.split_once('/').unwrap_or((trimmed, ""));
        if !first.is_empty() && first.chars().all(|c| c.is_ascii_digit()) {
            rewritten.set_path(&format!("/{}/{}", date_prefix, tail));
            return Ok(rewritten.to_string());
        }
    }
    Ok(parsed.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_filter_sends_only_selected_level_and_defaults_to_zero() {
        let body = live_feed_request_body(true, "cursor-1", &LiveFeedFilter::default());
        assert_eq!(body["next"], "cursor-1");
        assert_eq!(body["loadMore"], "true");
        assert_eq!(body["record"], "true");
        assert_eq!(body["userId"], "0");
        assert_eq!(body["teamId"], "0");
        assert_eq!(body["groupId"], "0");

        let body = live_feed_request_body(true, "", &LiveFeedFilter::new("", " 102 ", "  "));
        assert_eq!(body["next"], "0");
        assert_eq!(body["userId"], "0");
        assert_eq!(body["teamId"], "102");
        assert_eq!(body["groupId"], "0");
    }

    #[test]
    fn maps_radio_carousels_and_interval_without_exposing_stream_urls() {
        let payload = json!({
            "liveId": "24550802",
            "title": "电台直播",
            "coverPath": "/2026/1218/cover.jpg",
            "liveType": 2,
            "liveMode": 0,
            "playStreamPath": "rtmp://example.invalid/live?secret=must-not-enter-dto",
            "carousels": {
                "carousels": [
                    "/2026/1218/a.jpg",
                    "https://cdn.example.com/b.jpg",
                    "   ",
                    17
                ],
                "carouselTime": "7000"
            },
            "user": {
                "userName": "电台主播",
                "userAvatar": "/avatar/radio.jpg"
            }
        });
        let detail = map_live_detail(&payload);
        assert_eq!(detail.live_type, 2);
        assert_eq!(
            detail.carousel_urls,
            vec![
                "https://source.48.cn/2026/1218/a.jpg",
                "https://cdn.example.com/b.jpg",
                "https://source.48.cn17",
            ]
        );
        assert_eq!(detail.carousel_interval_ms, 7000);
        let debug = format!("{detail:?}");
        assert!(!debug.contains("must-not-enter-dto"));
        assert!(!debug.contains("rtmp"));

        let fallback = map_live_detail(&json!({
            "carousels": { "carousels": [], "carouselTime": 0 }
        }));
        assert!(fallback.carousel_urls.is_empty());
        assert_eq!(fallback.carousel_interval_ms, 5000);
    }

    #[test]
    fn maps_real_live_payload_fields_without_exposing_stream_urls() {
        let row = json!({
            "liveId": 1340433887043325952_i64,
            "title": "真实直播标题",
            "coverPath": "/2026/1217/cover.jpg",
            "ctime": "1797513943361",
            "duration": "2:02:05",
            "liveType": 1,
            "liveMode": 0,
            "onlineUserNum": 1858,
            "status": 2,
            "playStreamPath": "rtmp://example.invalid/live?secret=must-not-enter-dto",
            "userInfo": {
                "userId": "105710067",
                "nickname": "真实主播",
                "avatar": "/avatar/test.jpg"
            }
        });
        let item = map_live_item(&row);
        assert_eq!(item.live_id, "1340433887043325952");
        assert_eq!(item.title, "真实直播标题");
        assert_eq!(item.anchor_name, "真实主播");
        assert_eq!(item.user_id, "105710067");
        assert_eq!(item.cover_url, "https://source.48.cn/2026/1217/cover.jpg");
        assert_eq!(item.avatar_url, "https://source.48.cn/avatar/test.jpg");
        assert_eq!(item.live_type, 1);
        assert_eq!(item.live_mode, 0);
        assert_eq!(item.online_user_num, 1858);
        assert_eq!(item.ctime_ms, 1797513943361);
        assert_eq!(item.duration, "2:02:05");
        let serialized = format!("{item:?}");
        assert!(!serialized.contains("must-not-enter-dto"));
        assert!(!serialized.contains("rtmp"));
        assert_eq!(
            source_url("https://cdn.example/absolute.jpg"),
            "https://cdn.example/absolute.jpg"
        );
        assert_eq!(source_url(""), "");
    }

    #[test]
    fn live_detail_and_stream_bundle_uses_the_same_payload_once() {
        let content = json!({
            "liveId": "1340433887043325952",
            "title": "真实直播标题",
            "coverPath": "/2026/1217/cover.jpg",
            "onlineNum": 1858,
            "liveType": 1,
            "liveMode": 0,
            "ctime": "1797513943361",
            "playStreamPath": "rtmp://example.invalid/live/secret",
            "user": { "userId": "105710067", "nickname": "真实主播", "avatar": "/avatar/test.jpg" }
        });
        let (detail, stream) = live_detail_and_stream_from_content(&content, "requested-id");
        assert_eq!(detail.live_id, "1340433887043325952");
        assert_eq!(detail.title, "真实直播标题");
        assert_eq!(detail.online_num, 1858);
        assert!(detail.stream_url_available);
        assert_eq!(stream.live_id, "1340433887043325952");
        assert_eq!(stream.stream_path, "rtmp://example.invalid/live/secret");
        let serialized = format!("{detail:?}");
        assert!(!serialized.contains("secret"));
    }

    #[test]
    fn live_detail_and_replay_bundle_uses_the_same_payload_once() {
        let content = json!({
            "liveId": "1340433887043325952",
            "title": "真实回放",
            "review": true,
            "playStreamPath": "https://alcdn.hls.xiaoka.tv/2026/1234/5678/index.m3u8",
            "user": { "userId": "105710067", "nickname": "真实主播" }
        });
        let detail = map_live_detail(&content);
        let replay = replay_from_live_content(&content, "requested-id", "20261217").unwrap();
        assert_eq!(detail.live_id, "1340433887043325952");
        assert_eq!(detail.title, "真实回放");
        assert!(detail.review);
        assert_eq!(replay.live_id, "1340433887043325952");
        assert_eq!(
            replay.playback_url,
            "https://alcdn.hls.xiaoka.tv/20261217/1234/5678/index.m3u8"
        );
    }

    #[test]
    fn maps_barrage_url_and_owner_id_from_live_detail() {
        let absolute = map_live_detail(&json!({
            "msgFilePath": "https://cdn.48.cn/barrage/abc.lrc",
            "user": { "userId": 105710067_i64 }
        }));
        assert_eq!(absolute.barrage_url, "https://cdn.48.cn/barrage/abc.lrc");
        assert_eq!(absolute.owner_user_id, "105710067");

        let relative = map_live_detail(&json!({ "msgFilePath": "/barrage.json" }));
        assert_eq!(relative.barrage_url, "https://source.48.cn/barrage.json");
        assert_eq!(relative.owner_user_id, "");
        assert_eq!(normalize_barrage_url(""), "");
        assert_eq!(
            normalize_barrage_url("//cdn.48.cn/a.lrc"),
            "https://cdn.48.cn/a.lrc"
        );
        assert_eq!(
            normalize_barrage_url("barrage/a.lrc"),
            "https://source.48.cn/barrage/a.lrc"
        );
    }

    #[test]
    fn maps_live_result_loosely_and_drops_nameless_top_users() {
        let result = map_live_result(
            "fallback-id",
            &json!({
                "liveId": "1320895340900847616",
                "liveTime": "900803",
                "liveOnline": 213,
                "totalMoney": "4558",
                "userName": "GNZ48-鲍雨欣",
                "topUserList": [
                    { "user": { "userId": "66453841", "userName": "线条小猪", "userAvatar": "/avatar/a.jpg", "level": 11 }, "money": 1500 },
                    { "user": { "userId": "2", "userName": "  " }, "money": 50 },
                    null,
                    { "user": { "userId": "3", "userName": "有人" }, "money": "1500" }
                ]
            }),
        );
        assert_eq!(result.live_id, "1320895340900847616");
        assert_eq!(result.live_time, 900803);
        assert_eq!(result.live_online, 213);
        assert_eq!(result.total_money, 4558);
        assert_eq!(result.user_name, "GNZ48-鲍雨欣");
        assert_eq!(result.top_users.len(), 2);
        assert_eq!(result.top_users[0].user.user_id, "66453841");
        assert_eq!(
            result.top_users[0].user.user_avatar,
            "https://source.48.cn/avatar/a.jpg"
        );
        assert_eq!(result.top_users[0].money, 1500);
        assert_eq!(result.top_users[1].user.user_name, "有人");
        assert_eq!(result.top_users[1].money, 1500);

        let empty = map_live_result(
            "id",
            &json!({ "liveTime": "abc", "liveOnline": -5, "totalMoney": null }),
        );
        assert_eq!(empty.live_id, "id");
        assert_eq!(empty.live_time, 0);
        assert_eq!(empty.live_online, 0);
        assert_eq!(empty.total_money, 0);
        assert!(empty.top_users.is_empty());
    }
}
