//! B 站官方直播间信息（对照原版 `src-tauri/src/bilibili.rs`）。
//!
//! 公演 → B 站直播间的实时房间信息（标题 + 开播态）。`get_info` 匿名可访问。
//! 成功缓存 5 分钟，失败 30 秒后可重试；`force` 供重试路径绕过缓存（开播瞬间标题可能刚改）。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 公演团体 → B 站官方直播间号。
pub const GROUP_ROOMS: &[(&str, u64)] = &[
    ("SNH48", 63727),
    ("BEJ48", 383045),
    ("GNZ48", 391199),
    ("CKG48", 6015846),
    ("CGT48", 27848865),
];

const ROOM_INFO_URL: &str = "https://api.live.bilibili.com/room/v1/Room/get_info";
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const FAILURE_TTL: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const BILIBILI_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BILIBILI_REFERER: &str = "https://live.bilibili.com/";

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliRoomInfo {
    pub room_id: u64,
    pub title: String,
    /// 0=未开播 1=开播 2=轮播
    pub live_status: i64,
}

#[derive(Clone)]
struct RoomInfoEntry {
    at: Instant,
    ok: bool,
    info: BilibiliRoomInfo,
}

impl RoomInfoEntry {
    fn is_fresh(&self, now: Instant) -> bool {
        now.duration_since(self.at) < if self.ok { CACHE_TTL } else { FAILURE_TTL }
    }
}

#[derive(Default)]
pub struct BilibiliRoomCache {
    entries: Mutex<HashMap<u64, RoomInfoEntry>>,
    refresh: tokio::sync::Mutex<()>,
}

impl BilibiliRoomCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// 拉取全部团体的房间信息；失败的房间以空标题占位。
    pub async fn room_infos(&self, http: &reqwest::Client, force: bool) -> Vec<BilibiliRoomInfo> {
        let requested_at = Instant::now();
        let _guard = self.refresh.lock().await;
        let mut infos = Vec::with_capacity(GROUP_ROOMS.len());
        for (label, room_id) in GROUP_ROOMS {
            if let Some(entry) = self.cached(*room_id)
                && should_use_cache(&entry, force, requested_at)
            {
                infos.push(entry.info);
                continue;
            }
            let entry = load_room_entry(http, *room_id, label).await;
            self.store(*room_id, &entry);
            infos.push(entry.info);
        }
        infos
    }

    fn cached(&self, room_id: u64) -> Option<RoomInfoEntry> {
        self.entries
            .lock()
            .ok()
            .and_then(|guard| guard.get(&room_id).cloned())
    }

    fn store(&self, room_id: u64, entry: &RoomInfoEntry) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.insert(room_id, entry.clone());
        }
    }

    #[cfg(test)]
    pub fn seed(&self, infos: Vec<BilibiliRoomInfo>) {
        if let Ok(mut guard) = self.entries.lock() {
            for info in infos {
                guard.insert(
                    info.room_id,
                    RoomInfoEntry {
                        at: Instant::now(),
                        ok: true,
                        info,
                    },
                );
            }
        }
    }
}

fn should_use_cache(entry: &RoomInfoEntry, force: bool, requested_at: Instant) -> bool {
    if force {
        entry.at >= requested_at
    } else {
        entry.is_fresh(Instant::now())
    }
}

async fn load_room_entry(http: &reqwest::Client, room_id: u64, label: &str) -> RoomInfoEntry {
    match fetch_room_info(http, room_id).await {
        Ok(info) => RoomInfoEntry {
            at: Instant::now(),
            ok: true,
            info,
        },
        Err(err) => {
            crate::app_log_line!("[bilibili] 房间信息获取失败 room={room_id}({label}): {err}");
            RoomInfoEntry {
                at: Instant::now(),
                ok: false,
                info: BilibiliRoomInfo {
                    room_id,
                    title: String::new(),
                    live_status: 0,
                },
            }
        }
    }
}

async fn fetch_room_info(http: &reqwest::Client, room_id: u64) -> Result<BilibiliRoomInfo, String> {
    let response = http
        .get(ROOM_INFO_URL)
        .query(&[("room_id", room_id.to_string())])
        .timeout(REQUEST_TIMEOUT)
        .header(reqwest::header::USER_AGENT, BILIBILI_USER_AGENT)
        .header(reqwest::header::REFERER, BILIBILI_REFERER)
        .send()
        .await
        .map_err(|err| format!("请求失败: {err}"))?;
    let body: Value = response
        .json()
        .await
        .map_err(|err| format!("响应解析失败: {err}"))?;
    let code = body.get("code").and_then(Value::as_i64);
    let data = body.get("data").filter(|data| !data.is_null());
    if code != Some(0) || data.is_none() {
        return Err(format!(
            "code={}",
            code.map(|code| code.to_string())
                .unwrap_or_else(|| body["code"].to_string())
        ));
    }
    let data = data.unwrap_or(&Value::Null);
    Ok(BilibiliRoomInfo {
        room_id,
        title: data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        live_status: data.get("live_status").and_then(Value::as_i64).unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seeded_infos() -> Vec<BilibiliRoomInfo> {
        GROUP_ROOMS
            .iter()
            .map(|(label, room_id)| BilibiliRoomInfo {
                room_id: *room_id,
                title: format!("缓存命中 {label}"),
                live_status: 1,
            })
            .collect()
    }

    #[test]
    fn group_rooms_match_original() {
        assert_eq!(GROUP_ROOMS.len(), 5);
        assert!(
            GROUP_ROOMS
                .iter()
                .any(|(label, room)| *label == "SNH48" && *room == 63727)
        );
    }

    #[tokio::test]
    async fn cache_short_circuits_network() {
        let cache = BilibiliRoomCache::new();
        cache.seed(seeded_infos());
        let client = reqwest::Client::new();
        let infos = cache.room_infos(&client, false).await;
        assert_eq!(infos.len(), GROUP_ROOMS.len());
        assert_eq!(infos[0].title, "缓存命中 SNH48");
    }

    #[test]
    fn force_reuses_entries_written_after_request_start() {
        let now = Instant::now();
        let entry = RoomInfoEntry {
            at: now,
            ok: true,
            info: BilibiliRoomInfo {
                room_id: 63727,
                title: "缓存命中".to_string(),
                live_status: 1,
            },
        };
        assert!(should_use_cache(
            &entry,
            true,
            now - Duration::from_millis(1)
        ));
        assert!(!should_use_cache(
            &entry,
            true,
            now + Duration::from_millis(1)
        ));
        assert!(should_use_cache(
            &entry,
            false,
            now + Duration::from_secs(1)
        ));
    }

    #[test]
    fn failure_entries_expire_faster_than_success() {
        let now = Instant::now();
        let info = BilibiliRoomInfo {
            room_id: 63727,
            title: String::new(),
            live_status: 0,
        };
        let failed = RoomInfoEntry {
            at: now,
            ok: false,
            info: info.clone(),
        };
        let ok = RoomInfoEntry {
            at: now,
            ok: true,
            info,
        };
        let later = now + FAILURE_TTL + Duration::from_secs(1);
        assert!(!failed.is_fresh(later));
        assert!(ok.is_fresh(later));
    }
}
