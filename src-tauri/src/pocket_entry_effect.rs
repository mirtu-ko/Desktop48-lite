//! 直播进场特效资源（liveIntoPromptIosUrl / liveIntoPromptAndroidUrl）。
//!
//! 对照 Electron `main/pocket48/pocket-entry-effect.ts`：下载 zip、解出 `giftpag.pag`，
//! 按 URL 独立缓存（与气泡皮肤、全屏礼物特效分表），失败不缓存。

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crate::pocket_zip::{self, ZipLimits};

const ZIP_MAX_BYTES: usize = 2 * 1024 * 1024;
const ENTRY_MAX_BYTES: usize = 4 * 1024 * 1024;
const CONTENT_MAX_BYTES: usize = 8 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(12);
const CACHE_MAX: usize = 32;

/// 主进程 IPC 只下发 base64 文本，避免 Vec<u8> 经 serde_json 变成数字数组。
pub fn encode_entry_pag(pag: Vec<u8>) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(pag)
}

/// 解析进场特效包：取 `giftpag.pag`（或首个 `.pag`）。
pub fn parse_entry_effect_zip(zip: &[u8]) -> Option<Vec<u8>> {
    if zip.is_empty() || zip.len() > ZIP_MAX_BYTES {
        return None;
    }
    let entries = pocket_zip::read_entries(
        zip,
        &ZipLimits {
            max_entry_bytes: ENTRY_MAX_BYTES,
            max_total_bytes: CONTENT_MAX_BYTES,
            ..ZipLimits::default()
        },
    )
    .ok()?;
    let pag = entries
        .iter()
        .find(|entry| entry.name == "giftpag.pag")
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.name.ends_with("/giftpag.pag"))
        })
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.name.to_ascii_lowercase().ends_with(".pag"))
        })?;
    (!pag.data.is_empty()).then_some(pag.data.clone())
}

type EntryCache = VecDeque<(String, Vec<u8>)>;
static CACHE: OnceLock<Mutex<EntryCache>> = OnceLock::new();

fn cache() -> &'static Mutex<EntryCache> {
    CACHE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn cached(url: &str) -> Option<Vec<u8>> {
    let mut guard = cache().lock().ok()?;
    let index = guard.iter().position(|(key, _)| key == url)?;
    let item = guard.remove(index)?;
    let data = item.1.clone();
    guard.push_back(item);
    Some(data)
}

fn remember(url: &str, data: Vec<u8>) {
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    if let Some(index) = guard.iter().position(|(key, _)| key == url) {
        guard.remove(index);
    }
    guard.push_back((url.to_string(), data));
    while guard.len() > CACHE_MAX {
        guard.pop_front();
    }
}

/// 取进场特效 PAG 字节。
pub async fn get_pocket_entry_effect(
    client: &reqwest::Client,
    gate: &crate::net::NetGate,
    url: &str,
) -> Result<Option<Vec<u8>>, String> {
    let target = url.trim();
    if target.is_empty() || !crate::net::is_allowed_http_url(target) {
        return Err(format!("进场特效地址不在白名单中（{target}）"));
    }
    if let Some(data) = cached(target) {
        return Ok(Some(data));
    }
    let zip = pocket_zip::fetch_zip(
        client,
        gate,
        target,
        ZIP_MAX_BYTES,
        FETCH_TIMEOUT,
        "进场特效",
    )
    .await?;
    let pag = parse_entry_effect_zip(&zip);
    if let Some(data) = &pag {
        remember(target, data.clone());
    }
    Ok(pag)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_giftpag_and_ignores_other_entries() {
        let zip = pocket_zip::stored_zip(&[
            ("__MACOSX/giftpag.pag", b"junk".as_slice()),
            ("assets/cover.png", b"image".as_slice()),
            ("giftpag.pag", b"pag-bytes".as_slice()),
        ]);
        assert_eq!(
            parse_entry_effect_zip(&zip).as_deref(),
            Some(b"pag-bytes".as_slice())
        );
        assert_eq!(encode_entry_pag(b"pag-bytes".to_vec()), "cGFnLWJ5dGVz");
    }

    #[test]
    fn falls_back_to_first_pag_entry_and_rejects_bad_archives() {
        let zip = pocket_zip::stored_zip(&[("nested/anim.pag", b"nested".as_slice())]);
        assert_eq!(
            parse_entry_effect_zip(&zip).as_deref(),
            Some(b"nested".as_slice())
        );
        assert!(parse_entry_effect_zip(b"not a zip").is_none());
        let empty = pocket_zip::stored_zip(&[("giftpag.pag", b"".as_slice())]);
        assert!(parse_entry_effect_zip(&empty).is_none());
    }

    #[test]
    fn cache_is_lru_bounded() {
        let mut guard = cache().lock().unwrap();
        guard.clear();
        drop(guard);
        for index in 0..=CACHE_MAX {
            remember(
                &format!("https://source.48.cn/{index}.zip"),
                vec![index as u8],
            );
        }
        {
            let guard = cache().lock().unwrap();
            assert_eq!(guard.len(), CACHE_MAX);
        }
        assert!(cached("https://source.48.cn/0.zip").is_none());
        assert!(cached(&format!("https://source.48.cn/{CACHE_MAX}.zip")).is_some());
    }
}
