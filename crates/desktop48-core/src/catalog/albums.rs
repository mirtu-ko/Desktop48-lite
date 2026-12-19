//! 公开专辑曲库（SNH48 站静态 JSON）解析。
//!
//! 只接受发布目录中的公开 HTTPS 音源；`http` 或无地址的曲目保持空 `audio_url`。

use serde_json::Value;

use crate::api::{PocketApi, json_i64, json_scalar_text};

const MUSIC_CATALOG_URL: &str = "https://www.cgt48.com/json/music_snh.json";

/// 专辑内一首曲目。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AlbumSong {
    pub song_id: String,
    pub name: String,
    pub duration: String,
    /// 公开 HTTPS 音源；空串表示未发布音源。
    pub audio_url: String,
    pub href: String,
}

/// 一张专辑 / EP / 单曲。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Album {
    pub sid: String,
    pub title: String,
    pub singer: String,
    /// `ep` / `zj` / `sg`。
    pub tag: String,
    pub cover_url: String,
    pub year: String,
    pub release_ms: i64,
    pub concept_url: String,
    pub shop_url: String,
    pub songs: Vec<AlbumSong>,
}

/// 完整公开曲库及统计。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AlbumCatalog {
    pub albums: Vec<Album>,
    pub album_count: u32,
    pub song_count: u32,
    pub playable_song_count: u32,
    pub fetched_at_ms: i64,
}

/// 拉取公开曲库并按发行时间倒序排列。
pub async fn fetch_music_albums(api: &PocketApi) -> Result<AlbumCatalog, String> {
    let content = api.get_public(MUSIC_CATALOG_URL).await?;
    let rows = content
        .get("all")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut albums: Vec<Album> = rows.iter().map(map_album).collect();
    albums.sort_by_key(|album| std::cmp::Reverse(album.release_ms));
    let song_count = albums.iter().map(|album| album.songs.len() as u32).sum();
    let playable_song_count = albums
        .iter()
        .map(|album| {
            album
                .songs
                .iter()
                .filter(|song| !song.audio_url.is_empty())
                .count() as u32
        })
        .sum();
    Ok(AlbumCatalog {
        album_count: albums.len() as u32,
        song_count,
        playable_song_count,
        albums,
        fetched_at_ms: now_ms(),
    })
}

fn map_album(row: &Value) -> Album {
    let songs_value = row.get("song").cloned().unwrap_or_default();
    let song_rows: Vec<Value> = match songs_value {
        Value::Array(rows) => rows,
        Value::String(text) => serde_json::from_str(&text).unwrap_or_default(),
        _ => Vec::new(),
    };
    let songs = song_rows
        .iter()
        .map(|song| AlbumSong {
            song_id: json_scalar_text(song.get("songs_id")),
            name: json_scalar_text(song.get("songs_name")),
            duration: json_scalar_text(song.get("songs_time")),
            audio_url: public_https_url(&json_scalar_text(song.get("url"))),
            href: json_scalar_text(song.get("href")),
        })
        .collect();
    Album {
        sid: json_scalar_text(row.get("sid")),
        title: json_scalar_text(row.get("title")),
        singer: json_scalar_text(row.get("singer")),
        tag: json_scalar_text(row.get("tag")),
        cover_url: public_https_url(&json_scalar_text(row.get("image"))),
        year: json_scalar_text(row.get("year")),
        release_ms: json_i64(row.get("start_time"))
            .map(|seconds| seconds.saturating_mul(1000))
            .unwrap_or(0),
        concept_url: public_https_url(&json_scalar_text(row.get("link"))),
        shop_url: public_https_url(&json_scalar_text(row.get("href"))),
        songs,
    }
}

fn public_https_url(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("https://") {
        return raw.to_string();
    }
    if raw.starts_with("//") {
        return format!("https:{raw}");
    }
    if raw.starts_with('/') {
        return format!("https://www.snh48.com{raw}");
    }
    String::new()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
