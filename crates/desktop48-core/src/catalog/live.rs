//! 口袋直播领域的公开列表、详情与回放地址解析。
//!
//! 受保护的 RTMP 地址与短时 secret 只在 [`LiveStream`] 内部回传给调用方（媒体会话 /
//! 录制任务），**不会**出现在 [`LiveDetail`] 或任何对外 DTO 里。

use serde_json::{Value, json};

use crate::api::{PocketApi, json_i64, json_scalar_text, source_url};

const GET_LIVE_LIST: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveList";
const GET_LIVE_ONE: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveOne";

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

/// 拉取一页公开直播列表（`record=false`）或录播列表（`record=true`）。
///
/// `next` 是上一页响应里的游标；首页传 `"0"`。每次只请求一页，让列表滚动时按需翻页；
/// 游标为空、为 `"0"`、与请求值相同或本页没有有效条目时归一化为 `"0"`（没有更多）。
pub async fn fetch_live_feed_page(
    api: &PocketApi,
    record: bool,
    next: &str,
) -> Result<LiveFeed, String> {
    let record = if record { "true" } else { "false" };
    let requested = if next.trim().is_empty() {
        "0"
    } else {
        next.trim()
    };
    let content = api
        .post_pocket(
            GET_LIVE_LIST,
            json!({
                "next": requested,
                "loadMore": "true",
                "userId": "0",
                "teamId": "0",
                "groupId": "0",
                "record": record
            }),
        )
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
}
