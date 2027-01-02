//! 官方视频（口袋公开只读接口）与 SNH48 官网精选视频（JSONP）目录解析。
//!
//! 对照主仓库 `src/renderer/src/services/apis.ts`、
//! `src/renderer/src/utils/official-video.ts` 与 `src/renderer/src/utils/official-site-video.ts`。

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::api::{PocketApi, json_i64, json_scalar_text, source_url};

pub const OFFICIAL_VIDEO_LIST_URL: &str = "https://pocketapi.48.cn/media/api/media/v1/video/list";
pub const OFFICIAL_VIDEO_DETAIL_URL: &str = "https://pocketapi.48.cn/media/api/media/v1/video";
pub const OFFICIAL_SITE_VIDEO_LIST_URL: &str = "https://api.snh48.com/getvideolist.php";
pub const OFFICIAL_VIDEO_PAGE_LIMIT: i64 = 30;

/// 官方视频列表单条记录。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialVideo {
    pub video_id: i64,
    pub title: String,
    pub sub_title: String,
    pub type_id: i64,
    pub type_name: String,
    pub thumb_url: String,
    pub member_id: i64,
    pub group_id: String,
    pub ctime: i64,
    pub play: i64,
}

/// 官方视频分类字典项。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialVideoType {
    pub type_id: i64,
    pub type_name: String,
}

/// 官方视频分页回包。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialVideoPage {
    pub items: Vec<OfficialVideo>,
    pub types: Vec<OfficialVideoType>,
    pub next_ctime: String,
}

/// 官方视频详情（含可直接播放的 MP4 地址）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialVideoDetail {
    pub video_id: i64,
    pub title: String,
    pub sub_title: String,
    pub descp: String,
    pub video_url: String,
    pub duration: String,
    pub thumb_url: String,
    pub ctime: i64,
}

/// SNH48 官网精选视频单条记录（仅外部播放页）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialSiteVideo {
    pub id: String,
    pub title: String,
    pub image: String,
    pub href: String,
    pub group_key: String,
    pub gid: i64,
    pub add_time: i64,
    pub catname: String,
    pub category_key: String,
}

/// 官网单团视频集合。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfficialSiteVideoGroupData {
    pub gid: i64,
    pub group_key: String,
    pub items: Vec<OfficialSiteVideo>,
}

const SITE_GROUPS: &[(i64, &str, &str)] = &[
    (1, "snh", "SNH48"),
    (2, "bej", "BEJ48"),
    (3, "gnz", "GNZ48"),
    (5, "ckg", "CKG48"),
    (6, "cgt", "CGT48"),
];

pub fn site_group_meta(gid: i64) -> Option<(&'static str, &'static str)> {
    SITE_GROUPS
        .iter()
        .find(|(id, _, _)| *id == gid)
        .map(|(_, key, label)| (*key, *label))
}

/// 拉取口袋48 官方视频列表（免登录公开只读）。
pub async fn fetch_official_videos(
    api: &PocketApi,
    ctime: i64,
    type_id: i64,
    group_id: i64,
    limit: i64,
) -> Result<OfficialVideoPage, String> {
    let clamped_limit = limit.clamp(1, OFFICIAL_VIDEO_PAGE_LIMIT);
    let content = api
        .post_pocket(
            OFFICIAL_VIDEO_LIST_URL,
            json!({
                "ctime": ctime.max(0),
                "typeId": type_id.max(0),
                "groupId": group_id.max(0),
                "limit": clamped_limit,
            }),
        )
        .await?;
    Ok(parse_official_video_page(&content, clamped_limit))
}

/// 拉取口袋48 官方视频详情（含 MP4 播放地址）。
pub async fn fetch_official_video_detail(
    api: &PocketApi,
    res_id: &str,
) -> Result<OfficialVideoDetail, String> {
    let id = res_id.trim();
    if id.is_empty() {
        return Err("缺少视频 ID".to_string());
    }
    let content = api
        .post_pocket(OFFICIAL_VIDEO_DETAIL_URL, json!({ "resId": id }))
        .await?;
    parse_official_video_detail(&content).ok_or_else(|| "未获取到视频详情".to_string())
}

/// 拉取 SNH48 官网精选视频（JSONP，显式带官网 Referer）。
pub async fn fetch_official_site_videos(
    api: &PocketApi,
    gid: i64,
) -> Result<OfficialSiteVideoGroupData, String> {
    let Some((_, _)) = site_group_meta(gid) else {
        return Err(format!("官网视频接口：未知 gid {gid}"));
    };
    let now = now_ms();
    let url = format!(
        "{OFFICIAL_SITE_VIDEO_LIST_URL}?gid={gid}&callback=desktop48OfficialSiteVideo&_={now}"
    );
    let headers = HashMap::from([
        ("Referer".to_string(), "https://www.snh48.com/".to_string()),
        ("Accept".to_string(), "*/*".to_string()),
    ]);
    let raw = api.get_public_text(&url, headers).await?;
    let payload = parse_jsonp_body(&raw)?;
    normalize_official_site_video_response(&payload, gid)
}

pub fn parse_official_video_page(content: &Value, limit: i64) -> OfficialVideoPage {
    let rows = content
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let items: Vec<OfficialVideo> = rows
        .iter()
        .filter_map(|row| {
            let video_id = json_i64(row.get("videoId"))?;
            let title = json_scalar_text(row.get("title"));
            let thumb_raw = json_scalar_text(row.get("thumbPath"));
            Some(OfficialVideo {
                video_id,
                title,
                sub_title: json_scalar_text(row.get("subTitle")),
                type_id: json_i64(row.get("typeId")).unwrap_or(0),
                type_name: json_scalar_text(row.get("typeName")),
                thumb_url: source_url(&thumb_raw),
                member_id: json_i64(row.get("memberId")).unwrap_or(0),
                group_id: json_scalar_text(row.get("groupId")),
                ctime: json_i64(row.get("ctime")).unwrap_or(0),
                play: json_i64(row.get("play")).unwrap_or(0),
            })
        })
        .collect();
    let types = content
        .get("type")
        .and_then(Value::as_array)
        .map(|list| {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for item in list {
                let Some(type_id) = json_i64(item.get("typeId")).filter(|id| *id >= 0) else {
                    continue;
                };
                let type_name = if type_id == 0 {
                    "全部".to_string()
                } else {
                    let name = json_scalar_text(item.get("typeName"));
                    if name.is_empty() {
                        continue;
                    }
                    name
                };
                if seen.insert(type_id) {
                    out.push(OfficialVideoType { type_id, type_name });
                }
            }
            out
        })
        .unwrap_or_default();
    let next_ctime = match items.last() {
        Some(last) if items.len() as i64 >= limit && last.ctime > 0 => last.ctime.to_string(),
        _ => "0".to_string(),
    };
    OfficialVideoPage {
        items,
        types,
        next_ctime,
    }
}

pub fn parse_official_video_detail(content: &Value) -> Option<OfficialVideoDetail> {
    let data = content.get("data").and_then(Value::as_object)?;
    let video_id = json_i64(data.get("videoId")).unwrap_or(0);
    let file_path = json_scalar_text(data.get("filePath"));
    let thumb_path = json_scalar_text(data.get("thumbPath"));
    Some(OfficialVideoDetail {
        video_id,
        title: json_scalar_text(data.get("title")),
        sub_title: json_scalar_text(data.get("subTitle")),
        descp: json_scalar_text(data.get("descp")),
        video_url: resolve_official_video_url(&file_path),
        duration: json_scalar_text(data.get("duration")),
        thumb_url: source_url(&thumb_path),
        ctime: json_i64(data.get("ctime")).unwrap_or(0),
    })
}

/// 详情接口的 `filePath` 补全：相对路径挂在 `mp4.48.cn`（不是 `source.48.cn`）。
pub fn resolve_official_video_url(file_path: &str) -> String {
    let value = file_path.trim();
    if value.is_empty() {
        return String::new();
    }
    if value.starts_with("https://") || value.starts_with("http://") {
        return value.to_string();
    }
    if value.starts_with("//") {
        return format!("https:{value}");
    }
    if value.starts_with('/') {
        format!("https://mp4.48.cn{value}")
    } else {
        format!("https://mp4.48.cn/{value}")
    }
}

/// 官网封面相对路径补到 `https://www.snh48.com`。
pub fn resolve_official_site_image(image: &str) -> String {
    let value = image.trim();
    if value.is_empty() {
        return String::new();
    }
    if value.starts_with("https://") || value.starts_with("http://") {
        return value.to_string();
    }
    if value.starts_with("//") {
        return format!("https:{value}");
    }
    if value.starts_with('/') {
        format!("https://www.snh48.com{value}")
    } else {
        format!("https://www.snh48.com/{value}")
    }
}

fn normalize_external_href(raw: Option<&Value>) -> String {
    let value = json_scalar_text(raw);
    if value.starts_with("https://") || value.starts_with("http://") {
        return value;
    }
    if value.starts_with("//") {
        return format!("https:{value}");
    }
    String::new()
}

pub fn official_site_video_category_key(catid: &str, catname: &str) -> String {
    let raw = catid.trim().to_ascii_lowercase();
    if raw == "mv" {
        return "mv".to_string();
    }
    if raw.ends_with("_more") {
        return "more".to_string();
    }
    if !raw.is_empty() {
        return raw;
    }
    if catname == "官方MV" {
        return "mv".to_string();
    }
    if catname == "更多视频" {
        return "more".to_string();
    }
    "other".to_string()
}

/// 剥离 JSONP 外壳并解析 JSON，绝不执行远端脚本。
pub fn parse_jsonp_body(raw: &str) -> Result<Value, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("官网视频接口返回空响应".to_string());
    }
    if text.starts_with('{') || text.starts_with('[') {
        return serde_json::from_str(text).map_err(|error| format!("JSON 解析失败：{error}"));
    }
    let start = text
        .find('(')
        .ok_or_else(|| "官网视频接口 JSONP 格式异常".to_string())?;
    let end = text
        .rfind(')')
        .ok_or_else(|| "官网视频接口 JSONP 格式异常".to_string())?;
    if end <= start + 1 {
        return Err("官网视频接口 JSONP 格式异常".to_string());
    }
    serde_json::from_str(text[start + 1..end].trim())
        .map_err(|error| format!("JSONP 内容解析失败：{error}"))
}

pub fn normalize_official_site_video_response(
    payload: &Value,
    gid: i64,
) -> Result<OfficialSiteVideoGroupData, String> {
    let (group_key, group_label) =
        site_group_meta(gid).ok_or_else(|| format!("官网视频接口：未知 gid {gid}"))?;
    let body = payload
        .as_object()
        .ok_or_else(|| "官网视频接口返回异常".to_string())?;
    let status = json_i64(body.get("status")).unwrap_or(0);
    if status != 200 {
        return Err(if status == 201 {
            format!("{group_label}暂无官网视频")
        } else {
            "官网视频接口返回异常".to_string()
        });
    }
    let desc = body
        .get("desc")
        .and_then(Value::as_object)
        .ok_or_else(|| "官网视频接口返回异常".to_string())?;
    let sections = desc
        .get("type")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    for section in sections {
        let Some(section_obj) = section.as_object() else {
            continue;
        };
        let section_id = json_scalar_text(section_obj.get("id"));
        if section_id.is_empty() {
            continue;
        }
        let section_catid = json_scalar_text(section_obj.get("catid"));
        let section_catname = json_scalar_text(section_obj.get("catname"));
        let Some(rows) = desc
            .get(&format!("g{section_id}"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for row in rows {
            let Some(row_obj) = row.as_object() else {
                continue;
            };
            let id = json_scalar_text(row_obj.get("id"));
            let title = json_scalar_text(row_obj.get("title"));
            let href = normalize_external_href(row_obj.get("href"));
            if id.is_empty() || title.is_empty() || href.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let row_catname = json_scalar_text(row_obj.get("catname"));
            let catname = if row_catname.is_empty() {
                section_catname.clone()
            } else {
                row_catname
            };
            let add_time = json_i64(row_obj.get("add_time")).unwrap_or(0).max(0);
            items.push(OfficialSiteVideo {
                id,
                title,
                image: resolve_official_site_image(&json_scalar_text(row_obj.get("image"))),
                href,
                group_key: group_key.to_string(),
                gid,
                add_time,
                category_key: official_site_video_category_key(&section_catid, &catname),
                catname,
            });
        }
    }

    items.sort_by(|a, b| {
        b.add_time
            .cmp(&a.add_time)
            .then_with(|| {
                let an = a.id.parse::<i64>().unwrap_or(0);
                let bn = b.id.parse::<i64>().unwrap_or(0);
                bn.cmp(&an)
            })
            .then_with(|| a.id.cmp(&b.id))
    });

    Ok(OfficialSiteVideoGroupData {
        gid,
        group_key: group_key.to_string(),
        items,
    })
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
    fn official_video_urls_and_paging_match_contract() {
        assert_eq!(
            resolve_official_video_url("/2019/demo.mp4"),
            "https://mp4.48.cn/2019/demo.mp4"
        );
        assert_eq!(
            resolve_official_video_url("//mp4-new1.48.cn/a.mp4"),
            "https://mp4-new1.48.cn/a.mp4"
        );
        assert_eq!(
            resolve_official_video_url("https://mp4-new1.48.cn/b.mp4"),
            "https://mp4-new1.48.cn/b.mp4"
        );
        assert_eq!(resolve_official_video_url("  "), "");

        let page = parse_official_video_page(
            &json!({
                "type": [
                    { "typeId": 0, "typeName": "ALL" },
                    { "typeId": 2, "typeName": " MV " },
                    { "typeId": 2, "typeName": "重复" }
                ],
                "data": [
                    { "videoId": 101, "title": "甲", "thumbPath": "/t.jpg", "ctime": 2000, "groupId": "10", "play": 99 },
                    { "videoId": 102, "title": "乙", "ctime": 1000, "groupId": 11 }
                ]
            }),
            2,
        );
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].thumb_url, "https://source.48.cn/t.jpg");
        assert_eq!(page.items[1].group_id, "11");
        assert_eq!(page.next_ctime, "1000");
        assert_eq!(page.types.len(), 2);
        assert_eq!(page.types[0].type_name, "全部");
        assert_eq!(page.types[1].type_name, "MV");

        let detail = parse_official_video_detail(&json!({
            "data": {
                "videoId": 101,
                "title": "标题",
                "filePath": "/2020/video.mp4",
                "thumbPath": "/cover.png",
                "duration": "03:21",
                "ctime": 5000
            }
        }))
        .unwrap();
        assert_eq!(detail.video_url, "https://mp4.48.cn/2020/video.mp4");
        assert_eq!(detail.thumb_url, "https://source.48.cn/cover.png");
    }

    #[test]
    fn official_site_jsonp_normalizes_dedupes_and_sorts() {
        let raw = r#"desktop48OfficialSiteVideo({"status":200,"desc":{"type":[{"id":1,"catid":"mv","catname":"官方MV"},{"id":2,"catid":"snh_more","catname":"更多视频"}],"g1":[{"id":"10","title":"旧MV","image":"/a.jpg","href":"https://www.bilibili.com/video/BV1","add_time":"100"},{"id":"10","title":"重复","image":"/a.jpg","href":"https://www.bilibili.com/video/BV1","add_time":"100"},{"id":"11","title":"无外链","href":"javascript:alert(1)","add_time":"999"}],"g2":[{"id":"20","title":"新视频","image":"//newsimg.48.cn/b.jpg","href":"//v.qq.com/x/page/1.html","add_time":"500"}]}});"#;
        let payload = parse_jsonp_body(raw).unwrap();
        let data = normalize_official_site_video_response(&payload, 1).unwrap();
        assert_eq!(data.group_key, "snh");
        assert_eq!(data.items.len(), 2);
        assert_eq!(data.items[0].id, "20");
        assert_eq!(data.items[0].category_key, "more");
        assert_eq!(data.items[0].image, "https://newsimg.48.cn/b.jpg");
        assert_eq!(data.items[0].href, "https://v.qq.com/x/page/1.html");
        assert_eq!(data.items[1].id, "10");
        assert_eq!(data.items[1].category_key, "mv");
        assert_eq!(data.items[1].image, "https://www.snh48.com/a.jpg");
    }
}
