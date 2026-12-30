//! 直播全屏礼物特效（PRESENT_FULLSCREEN_TWO / giftInfo.zipPath）。
//!
//! 对照 Electron `main/pocket48/pocket-gift-effect.ts`：下载 zip、校验 `zipMd5`、
//! 解出 `giftpag.pag` 并按完整 URL 缓存；坏包 / 校验失败 / 不支持包型返回 null。

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize, Serializer};

use crate::pocket_zip::{self, ZipLimits};

const ZIP_MAX_BYTES: usize = 12 * 1024 * 1024;
const ENTRY_MAX_BYTES: usize = 16 * 1024 * 1024;
const CONTENT_MAX_BYTES: usize = 24 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const CACHE_MAX: usize = 16;
const DEFAULT_PLAY_TIME: u32 = 5;
const MAX_PLAY_TIME: u32 = 30;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketGiftEffectRequest {
    pub zip_path: String,
    #[serde(default)]
    pub zip_md5: Option<String>,
    #[serde(default)]
    pub play_time: Option<f64>,
    #[serde(default)]
    pub gift_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketGiftEffectAsset {
    /// 桥接层以 base64 文本下发，避免 Vec<u8> 被序列化成 JSON 数字数组（体积膨胀约 3.6 倍）。
    #[serde(serialize_with = "serialize_pag_base64")]
    pag: Vec<u8>,
    play_time: u32,
    gift_name: String,
}

fn serialize_pag_base64<S>(pag: &Vec<u8>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(pag))
}

#[derive(Debug, Clone)]
struct CachedGiftEffect {
    pag: Vec<u8>,
    md5: String,
}

fn normalize_play_time(raw: Option<f64>) -> u32 {
    match raw {
        Some(value) if value.is_finite() && value > 0.0 => {
            value.round().clamp(1.0, MAX_PLAY_TIME as f64) as u32
        }
        _ => DEFAULT_PLAY_TIME,
    }
}

fn parse_gift_effect_zip(zip: &[u8]) -> Option<CachedGiftEffect> {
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
    if pag.data.is_empty() {
        return None;
    }
    Some(CachedGiftEffect {
        pag: pag.data.clone(),
        md5: crate::identity::md5_hex(zip),
    })
}

fn build_asset(
    cached: &CachedGiftEffect,
    request: &PocketGiftEffectRequest,
) -> Option<PocketGiftEffectAsset> {
    let expected = request.zip_md5.as_deref().unwrap_or_default().trim();
    if !expected.is_empty() && !cached.md5.eq_ignore_ascii_case(expected) {
        return None;
    }
    Some(PocketGiftEffectAsset {
        pag: cached.pag.clone(),
        play_time: normalize_play_time(request.play_time),
        gift_name: request
            .gift_name
            .as_deref()
            .unwrap_or_default()
            .trim()
            .to_string(),
    })
}

type GiftEffectCache = VecDeque<(String, CachedGiftEffect)>;
static CACHE: OnceLock<Mutex<GiftEffectCache>> = OnceLock::new();

fn cache() -> &'static Mutex<GiftEffectCache> {
    CACHE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn cached(url: &str) -> Option<CachedGiftEffect> {
    let mut guard = cache().lock().ok()?;
    let index = guard.iter().position(|(key, _)| key == url)?;
    let item = guard.remove(index)?;
    let entry = item.1.clone();
    guard.push_back(item);
    Some(entry)
}

fn remember(url: &str, entry: CachedGiftEffect) {
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    if let Some(index) = guard.iter().position(|(key, _)| key == url) {
        guard.remove(index);
    }
    guard.push_back((url.to_string(), entry));
    while guard.len() > CACHE_MAX {
        guard.pop_front();
    }
}

/// 取全屏礼物 PAG 特效：校验白名单、下载、解包、缓存并校验请求 MD5。
pub async fn get_pocket_gift_effect(
    client: &reqwest::Client,
    gate: &crate::net::NetGate,
    request: &PocketGiftEffectRequest,
) -> Result<Option<PocketGiftEffectAsset>, String> {
    let target = request.zip_path.trim();
    if target.is_empty() || !crate::net::is_allowed_http_url(target) {
        return Err(format!("礼物特效地址不在白名单中（{target}）"));
    }
    let entry = if let Some(entry) = cached(target) {
        entry
    } else {
        let zip = pocket_zip::fetch_zip(
            client,
            gate,
            target,
            ZIP_MAX_BYTES,
            FETCH_TIMEOUT,
            "礼物特效",
        )
        .await?;
        let Some(entry) = parse_gift_effect_zip(&zip) else {
            return Ok(None);
        };
        remember(target, entry.clone());
        entry
    };
    Ok(build_asset(&entry, request))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(md5: Option<&str>, play_time: Option<f64>, name: &str) -> PocketGiftEffectRequest {
        PocketGiftEffectRequest {
            zip_path: "https://source.48.cn/gift.zip".to_string(),
            zip_md5: md5.map(str::to_string),
            play_time,
            gift_name: Some(name.to_string()),
        }
    }

    #[test]
    fn parses_pag_and_validates_md5_on_build() {
        let zip = pocket_zip::stored_zip(&[
            ("cover.png", b"image".as_slice()),
            ("giftpag.pag", b"pag-data".as_slice()),
        ]);
        let cached = parse_gift_effect_zip(&zip).unwrap();
        assert_eq!(cached.pag, b"pag-data");
        assert_eq!(cached.md5, crate::identity::md5_hex(&zip));

        let matched = request(Some(&cached.md5.to_uppercase()), Some(7.0), "心锁");
        let asset = build_asset(&cached, &matched).unwrap();
        assert_eq!(asset.play_time, 7);
        assert_eq!(asset.gift_name, "心锁");
        assert_eq!(asset.pag, b"pag-data");
        let wire = serde_json::to_value(&asset).unwrap();
        assert_eq!(wire["pag"], serde_json::json!("cGFnLWRhdGE="));
        assert!(wire["pag"].is_string());

        let mismatch = request(Some("00000000000000000000000000000000"), Some(7.0), "心锁");
        assert!(build_asset(&cached, &mismatch).is_none());
        assert!(build_asset(&cached, &request(None, Some(7.0), "心锁")).is_some());
    }

    #[test]
    fn play_time_normalization() {
        assert_eq!(normalize_play_time(None), 5);
        assert_eq!(normalize_play_time(Some(0.0)), 5);
        assert_eq!(normalize_play_time(Some(-3.0)), 5);
        assert_eq!(normalize_play_time(Some(f64::NAN)), 5);
        assert_eq!(normalize_play_time(Some(100.0)), 30);
        assert_eq!(normalize_play_time(Some(2.4)), 2);
    }

    #[test]
    fn rejects_bad_archives() {
        assert!(parse_gift_effect_zip(b"not a zip").is_none());
        assert!(parse_gift_effect_zip(b"").is_none());
        let no_pag = pocket_zip::stored_zip(&[("cover.png", b"x".as_slice())]);
        assert!(parse_gift_effect_zip(&no_pag).is_none());
        let empty = pocket_zip::stored_zip(&[("giftpag.pag", b"".as_slice())]);
        assert!(parse_gift_effect_zip(&empty).is_none());
    }
}
