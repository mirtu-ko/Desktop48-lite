//! 公开公演（开放场次）的排期、回放列表与详情解析。
//!
//! 列表按原版“开演时间”游标分页；详情只暴露公开 HTTPS 回放流，
//! 进行中场次的直播源仅在需要准备本地转流时由内部函数读取，不进入对外 DTO。

use serde_json::{Value, json};

use crate::api::{PocketApi, json_i64, json_scalar_text, source_url};

const GET_OPEN_LIVE_LIST: &str = "https://pocketapi.48.cn/live/api/v1/live/getOpenLiveList";
const GET_OPEN_LIVE_ONE: &str = "https://pocketapi.48.cn/live/api/v1/live/getOpenLiveOne";

/// 公演条目上的团队信息。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowTeam {
    pub team_name: String,
    pub team_color: String,
    pub logo_url: String,
    pub group_id: i64,
}

/// 一场公演排期或回放条目。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowItem {
    pub live_id: String,
    pub title: String,
    pub sub_title: String,
    pub cover_url: String,
    /// 1 = 待开演，2 = 进行中，4 = 已结束可回放。
    pub status: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub play_num: i64,
    pub teams: Vec<ShowTeam>,
}

/// 原版 `getOpenLiveList` 的单页结果：`next` 为下一次请求的开演时间游标。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowPage {
    pub items: Vec<ShowItem>,
    pub next: String,
}

/// 进行中开放公演的直播源，仅用于 Rust 内部准备本地播放地址。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowLiveStream {
    pub live_id: String,
    pub stream_path: String,
}

/// 公开排期与回放两组列表。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowFeed {
    pub schedule: Vec<ShowItem>,
    pub replays: Vec<ShowItem>,
    pub fetched_at_ms: i64,
}

/// 一路公开回放流。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowStream {
    pub url: String,
    pub stream_type: i64,
    pub stream_name: String,
}

/// 一场公演的安全详情。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShowDetail {
    pub live_id: String,
    pub title: String,
    pub sub_title: String,
    pub cover_url: String,
    pub status: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub room_id: String,
    pub play_num: i64,
    pub replay_streams: Vec<ShowStream>,
    /// 公演回放弹幕文件地址；空串 = 无回放弹幕。
    pub barrage_url: String,
}

/// 拉取公开排期（record=false）与可回放（record=true）两组列表。
pub async fn fetch_open_shows(api: &PocketApi) -> Result<ShowFeed, String> {
    let schedule = api
        .post_pocket(
            GET_OPEN_LIVE_LIST,
            json!({ "groupId": 0, "next": "0", "debug": false, "record": false }),
        )
        .await?;
    let replays = api
        .post_pocket(
            GET_OPEN_LIVE_LIST,
            json!({ "groupId": 0, "next": "0", "debug": false, "record": true }),
        )
        .await?;
    Ok(ShowFeed {
        schedule: map_show_list(&schedule),
        replays: map_show_list(&replays),
        fetched_at_ms: now_ms(),
    })
}

/// 按原版 `getOpenLiveList` 契约拉取一页（`groupId = 0` 表示全部，
/// `next = "0"` 表示首页；`record = false` 排期，`record = true` 历史公演）。
pub async fn fetch_open_show_page(
    api: &PocketApi,
    group_id: i64,
    next: &str,
    record: bool,
) -> Result<ShowPage, String> {
    let cursor = if next.trim().is_empty() {
        "0"
    } else {
        next.trim()
    };
    let content = api
        .post_pocket(
            GET_OPEN_LIVE_LIST,
            json!({ "groupId": group_id, "next": cursor, "debug": false, "record": record }),
        )
        .await?;
    let next = json_scalar_text(content.get("next"));
    Ok(ShowPage {
        items: map_show_list(&content),
        next: if next.is_empty() {
            "0".to_string()
        } else {
            next
        },
    })
}

/// 读取进行中公开公演 (`source = open`) 的直播源；选流顺序与原版一致：
/// 优先 `streamType == 2`，否则取第一条非空地址。地址只交给 `media` 校验与转流。
pub async fn fetch_open_show_live_stream(
    api: &PocketApi,
    live_id: &str,
) -> Result<ShowLiveStream, String> {
    let live_id = live_id.trim();
    if live_id.is_empty() {
        return Err("公演 liveId 不能为空".to_string());
    }
    let content = api
        .post_pocket(GET_OPEN_LIVE_ONE, json!({ "liveId": live_id }))
        .await?;
    let rows = content
        .get("playStreams")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let stream_path = rows
        .iter()
        .find(|row| {
            json_i64(row.get("streamType")) == Some(2)
                && !json_scalar_text(row.get("streamPath")).is_empty()
        })
        .or_else(|| {
            rows.iter()
                .find(|row| !json_scalar_text(row.get("streamPath")).is_empty())
        })
        .map(|row| json_scalar_text(row.get("streamPath")))
        .unwrap_or_default();
    let resolved_id = match json_scalar_text(content.get("liveId")) {
        value if value.is_empty() => live_id.to_string(),
        value => value,
    };
    Ok(ShowLiveStream {
        live_id: resolved_id,
        stream_path,
    })
}

/// 拉取一场公演详情；仅 `status == 4` 的已结束场次返回 HTTPS 回放流。
pub async fn fetch_open_show_detail(api: &PocketApi, live_id: &str) -> Result<ShowDetail, String> {
    if live_id.trim().is_empty() {
        return Err("公演 liveId 不能为空".to_string());
    }
    let content = api
        .post_pocket(GET_OPEN_LIVE_ONE, json!({ "liveId": live_id.trim() }))
        .await?;
    let status = json_i64(content.get("status")).unwrap_or(0);
    let replay_streams = if status == 4 {
        content
            .get("playStreams")
            .and_then(Value::as_array)
            .map(|rows| rows.iter().filter_map(map_show_stream).collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    Ok(ShowDetail {
        live_id: json_scalar_text(content.get("liveId")),
        title: json_scalar_text(content.get("title")),
        sub_title: json_scalar_text(content.get("subTitle")),
        cover_url: source_url(&json_scalar_text(content.get("coverPath"))),
        status,
        start_ms: json_i64(content.get("stime")).unwrap_or(0),
        end_ms: json_i64(content.get("endTime")).unwrap_or(0),
        room_id: json_scalar_text(content.get("roomId")),
        play_num: json_i64(content.get("playNum")).unwrap_or(0),
        replay_streams,
        barrage_url: crate::live::normalize_barrage_url(&json_scalar_text(
            content.get("msgFilePath"),
        )),
    })
}

fn map_show_list(content: &Value) -> Vec<ShowItem> {
    content
        .get("liveList")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    let teams = row
                        .get("teamList")
                        .and_then(Value::as_array)
                        .map(|rows| {
                            rows.iter()
                                .map(|team| ShowTeam {
                                    team_name: json_scalar_text(team.get("teamName")),
                                    team_color: json_scalar_text(team.get("teamColor")),
                                    logo_url: source_url(&json_scalar_text(team.get("teamLogo"))),
                                    group_id: json_i64(team.get("groupId")).unwrap_or(0),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    ShowItem {
                        live_id: json_scalar_text(row.get("liveId")),
                        title: json_scalar_text(row.get("title")),
                        sub_title: json_scalar_text(row.get("subTitle")),
                        cover_url: source_url(&json_scalar_text(row.get("coverPath"))),
                        status: json_i64(row.get("status")).unwrap_or(0),
                        start_ms: json_i64(row.get("stime")).unwrap_or(0),
                        end_ms: json_i64(row.get("endTime")).unwrap_or(0),
                        play_num: json_i64(row.get("playNum")).unwrap_or(0),
                        teams,
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn map_show_stream(row: &Value) -> Option<ShowStream> {
    let url = json_scalar_text(row.get("streamPath"));
    let parsed = reqwest::Url::parse(&url).ok()?;
    if parsed.scheme() != "https" || parsed.host_str().is_none() {
        return None;
    }
    Some(ShowStream {
        url,
        stream_type: json_i64(row.get("streamType")).unwrap_or(0),
        stream_name: json_scalar_text(row.get("streamName")),
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
