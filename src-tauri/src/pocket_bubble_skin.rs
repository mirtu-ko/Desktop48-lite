//! 直播弹幕聊天气泡皮肤（liveBubbleIosUrl / liveBubbleAndroidUrl）。
//!
//! 对照 Electron `main/pocket48/pocket-bubble-skin.ts`：同时支持 Android 已编译
//! `.9.png`（npTc 九宫格块）与 iOS zip（config.json + 底板图）。客户端只返回渲染数据，
//! 图片以 data URL 下发；缓存键是完整 zip URL，失败不缓存。

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;

use crate::pocket_zip::{self, PocketZipEntry, ZipLimits};

const ZIP_MAX_BYTES: usize = 4 * 1024 * 1024;
const ZIP_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const SKIN_CACHE_MAX: usize = 64;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketBubbleSkin {
    image: String,
    scale: u32,
    text_color: String,
    nick_color: String,
    insets: BubbleInsets,
    #[serde(skip_serializing_if = "Option::is_none")]
    slice: Option<BubbleSlice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_size: Option<ImageSize>,
    min_size: SizeF,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BubbleInsets {
    top: f64,
    left: f64,
    bottom: f64,
    right: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BubbleSlice {
    top: u32,
    right: u32,
    bottom: u32,
    left: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageSize {
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct SizeF {
    width: f64,
    height: f64,
}

struct AndroidNinePatch {
    slice: BubbleSlice,
    pad: BubbleInsets,
}

fn safe_str(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

fn find_entry<'a>(entries: &'a [PocketZipEntry], name: &str) -> Option<&'a PocketZipEntry> {
    entries.iter().find(|entry| entry.name == name).or_else(|| {
        let suffix = format!("/{name}");
        entries.iter().find(|entry| entry.name.ends_with(&suffix))
    })
}

fn be_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn be_i32(data: &[u8], offset: usize) -> Option<i32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn le_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn le_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn sniff_image_mime(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("image/png");
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

fn sniff_image_size(data: &[u8], mime: &str) -> Option<ImageSize> {
    let mut width = 0u32;
    let mut height = 0u32;
    match mime {
        "image/png" => {
            if data.len() >= 24 && &data[12..16] == b"IHDR" {
                width = be_u32(data, 16)?;
                height = be_u32(data, 20)?;
            }
        }
        "image/gif" => {
            if data.len() >= 10 {
                width = le_u16(data, 6)? as u32;
                height = le_u16(data, 8)? as u32;
            }
        }
        "image/webp" => {
            if data.len() >= 16 {
                let chunk = &data[12..16];
                if chunk == b"VP8X" && data.len() >= 30 {
                    width =
                        1 + (data[24] as u32 | (data[25] as u32) << 8 | (data[26] as u32) << 16);
                    height =
                        1 + (data[27] as u32 | (data[28] as u32) << 8 | (data[29] as u32) << 16);
                } else if chunk == b"VP8L" && data.len() >= 25 && data[20] == 0x2F {
                    let bits = le_u32(data, 21)?;
                    width = (bits & 0x3FFF) + 1;
                    height = ((bits >> 14) & 0x3FFF) + 1;
                } else if chunk == b"VP8 "
                    && data.len() >= 30
                    && data[23] == 0x9D
                    && data[24] == 0x01
                    && data[25] == 0x2A
                {
                    width = le_u16(data, 26)? as u32 & 0x3FFF;
                    height = le_u16(data, 28)? as u32 & 0x3FFF;
                }
            }
        }
        "image/jpeg" => {
            let mut offset = 2usize;
            while offset + 4 <= data.len() {
                if data[offset] != 0xFF {
                    break;
                }
                while offset < data.len() && data[offset] == 0xFF {
                    offset += 1;
                }
                if offset >= data.len() {
                    break;
                }
                let marker = data[offset];
                offset += 1;
                if marker == 0xD9 || marker == 0xDA {
                    break;
                }
                if offset + 2 > data.len() {
                    break;
                }
                let segment_len = u16::from_be_bytes([data[offset], data[offset + 1]]) as usize;
                if segment_len < 2 || offset + segment_len > data.len() {
                    break;
                }
                let is_sof = (0xC0..=0xC3).contains(&marker)
                    || (0xC5..=0xC7).contains(&marker)
                    || (0xC9..=0xCB).contains(&marker)
                    || (0xCD..=0xCF).contains(&marker);
                if is_sof && offset + 7 < data.len() {
                    height = u16::from_be_bytes([data[offset + 3], data[offset + 4]]) as u32;
                    width = u16::from_be_bytes([data[offset + 5], data[offset + 6]]) as u32;
                    break;
                }
                offset += segment_len;
            }
        }
        _ => {}
    }
    (width > 0 && height > 0 && width <= 16384 && height <= 16384)
        .then_some(ImageSize { width, height })
}

/// 解析 AAPT 编译后的 Android `.9.png` 中的 `npTc` 块。
fn parse_png_nine_patch_chunk(data: &[u8], width: u32, height: u32) -> Option<AndroidNinePatch> {
    if data.len() < 33 || be_u32(data, 0)? != 0x8950_4E47 {
        return None;
    }
    let mut offset = 8usize;
    while offset + 12 <= data.len() {
        let len = be_u32(data, offset)? as usize;
        let chunk_type = data.get(offset + 4..offset + 8)?;
        let chunk_end = offset.checked_add(8 + len)?;
        if chunk_end + 4 > data.len() {
            break;
        }
        if chunk_type == b"npTc" && len >= 32 {
            let chunk = &data[offset + 8..chunk_end];
            let num_x = *chunk.get(1)? as usize;
            let num_y = *chunk.get(2)? as usize;
            if num_x < 2 || num_y < 2 || 32 + (num_x + num_y) * 4 > len {
                return None;
            }
            let pad_left = be_i32(chunk, 12)?.max(0);
            let pad_right = be_i32(chunk, 16)?.max(0);
            let pad_top = be_i32(chunk, 20)?.max(0);
            let pad_bottom = be_i32(chunk, 24)?.max(0);
            let x_start = be_i32(chunk, 32)?;
            let x_end = be_i32(chunk, 32 + (num_x - 1) * 4)?;
            let y_base = 32 + num_x * 4;
            let y_start = be_i32(chunk, y_base)?;
            let y_end = be_i32(chunk, y_base + (num_y - 1) * 4)?;
            if x_start < 0
                || x_end > width as i32
                || x_start >= x_end
                || y_start < 0
                || y_end > height as i32
                || y_start >= y_end
            {
                return None;
            }
            return Some(AndroidNinePatch {
                slice: BubbleSlice {
                    top: y_start as u32,
                    right: width - x_end as u32,
                    bottom: height - y_end as u32,
                    left: x_start as u32,
                },
                pad: BubbleInsets {
                    top: pad_top as f64,
                    left: pad_left as f64,
                    bottom: pad_bottom as f64,
                    right: pad_right as f64,
                },
            });
        }
        offset = chunk_end + 4;
        if chunk_type == b"IEND" {
            break;
        }
    }
    None
}

fn number_of(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
}

fn valid_padding_number(value: f64) -> bool {
    value.is_finite() && (0.0..=400.0).contains(&value)
}

fn parse_android_padding(raw: Option<&Value>) -> Option<BubbleInsets> {
    let values = raw?.as_array()?;
    if values.len() != 4 {
        return None;
    }
    let nums: Vec<f64> = values.iter().map(number_of).collect::<Option<Vec<_>>>()?;
    if nums.iter().any(|num| !valid_padding_number(*num)) {
        return None;
    }
    Some(BubbleInsets {
        left: nums[0],
        top: nums[1],
        right: nums[2],
        bottom: nums[3],
    })
}

fn parse_number_tuple(raw: Option<&Value>) -> Option<Vec<f64>> {
    let text = raw?.as_str()?;
    let nums: Vec<f64> = text
        .replace(['{', '}'], "")
        .split(',')
        .map(|part| part.trim().parse::<f64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if nums.is_empty()
        || nums
            .iter()
            .any(|num| !num.is_finite() || *num < 0.0 || *num > 400.0)
    {
        return None;
    }
    Some(nums)
}

fn strip_image_ext(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for ext in [".png", ".webp", ".jpg", ".jpeg"] {
        if lower.ends_with(ext) {
            return name[..name.len() - ext.len()].to_string();
        }
    }
    name.to_string()
}

fn is_raster_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !lower.ends_with(".9.png")
        && (lower.ends_with(".png")
            || lower.ends_with(".webp")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg"))
}

fn pick_skin_image<'a>(
    entries: &'a [PocketZipEntry],
    base_name: &str,
) -> Option<(&'a PocketZipEntry, u32)> {
    let base = strip_image_ext(base_name);
    if !base.is_empty() {
        for (suffix, scale) in [("@3x.png", 3), ("@2x.png", 2), (".png", 1)] {
            let candidate = format!("{base}{suffix}");
            if let Some(entry) = find_entry(entries, &candidate) {
                return Some((entry, scale));
            }
        }
    }
    let fallback = entries
        .iter()
        .find(|entry| {
            is_raster_name(&entry.name)
                && (entry.name.contains("@3x") || entry.name.contains("@2x"))
        })
        .or_else(|| entries.iter().find(|entry| is_raster_name(&entry.name)))?;
    let scale = if fallback.name.contains("@3x") {
        3
    } else if fallback.name.contains("@2x") {
        2
    } else {
        1
    };
    Some((fallback, scale))
}

fn pick_android_image<'a>(
    entries: &'a [PocketZipEntry],
    left_bubble_name: &str,
) -> Option<&'a PocketZipEntry> {
    if !left_bubble_name.is_empty()
        && let Some(exact) = find_entry(entries, left_bubble_name)
    {
        return Some(exact);
    }
    entries.iter().find(|entry| entry.name.ends_with(".9.png"))
}

fn data_url(mime: &str, data: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

/// 解析气泡皮肤包，同时支持 Android（`.9.png` + npTc）与 iOS（config.json + 底板图）。
pub fn parse_bubble_skin_zip(zip: &[u8]) -> Option<PocketBubbleSkin> {
    if zip.is_empty() || zip.len() > ZIP_MAX_BYTES {
        return None;
    }
    let entries = pocket_zip::read_entries(zip, &ZipLimits::default()).ok()?;
    let config_entry = find_entry(&entries, "config.json")?;
    let config = serde_json::from_slice::<Value>(&config_entry.data).ok()?;
    let config = config.as_object()?;

    let left_bubble_name = safe_str(config.get("leftBubble"));
    if left_bubble_name.eq_ignore_ascii_case("default.9.png") {
        return Some(PocketBubbleSkin {
            image: String::new(),
            scale: 1,
            text_color: String::new(),
            nick_color: String::new(),
            insets: BubbleInsets {
                top: 0.0,
                left: 0.0,
                bottom: 0.0,
                right: 0.0,
            },
            slice: None,
            image_size: None,
            min_size: SizeF {
                width: 0.0,
                height: 0.0,
            },
            is_default: Some(true),
        });
    }

    let has_nine_patch =
        !left_bubble_name.is_empty() || entries.iter().any(|entry| entry.name.ends_with(".9.png"));
    if has_nine_patch {
        let image = pick_android_image(&entries, &left_bubble_name)?;
        let mime = sniff_image_mime(&image.data)?;
        if mime != "image/png" {
            return None;
        }
        let image_size = sniff_image_size(&image.data, mime)?;
        let np = parse_png_nine_patch_chunk(&image.data, image_size.width, image_size.height)?;
        let scale = 3.0;
        let cfg_pad = parse_android_padding(config.get("left"));
        let resolve_side = |cfg_val: Option<f64>, np_px: f64| -> f64 {
            if let Some(value) = cfg_val
                && value > 0.0
            {
                return value;
            }
            ((np_px / scale * 10.0).round() / 10.0).min(24.0)
        };
        return Some(PocketBubbleSkin {
            image: data_url(mime, &image.data),
            scale: 3,
            text_color: safe_str(config.get("leftTextColor")),
            nick_color: safe_str(config.get("leftNickNameColor")),
            insets: BubbleInsets {
                top: resolve_side(cfg_pad.as_ref().map(|pad| pad.top), np.pad.top),
                left: resolve_side(cfg_pad.as_ref().map(|pad| pad.left), np.pad.left),
                bottom: resolve_side(cfg_pad.as_ref().map(|pad| pad.bottom), np.pad.bottom),
                right: resolve_side(cfg_pad.as_ref().map(|pad| pad.right), np.pad.right),
            },
            slice: Some(np.slice),
            image_size: Some(image_size),
            min_size: SizeF {
                width: 0.0,
                height: 0.0,
            },
            is_default: None,
        });
    }

    let (image, scale) = pick_skin_image(&entries, &safe_str(config.get("leftImagName")))?;
    let mime = sniff_image_mime(&image.data)?;
    let image_size = sniff_image_size(&image.data, mime);
    let insets_raw = parse_number_tuple(config.get("senheLeftInsets"))
        .or_else(|| parse_number_tuple(config.get("leftInsets")));
    let insets = match insets_raw {
        Some(nums) if nums.len() == 4 => BubbleInsets {
            top: nums[0],
            left: nums[1],
            bottom: nums[2],
            right: nums[3],
        },
        _ => BubbleInsets {
            top: 0.0,
            left: 0.0,
            bottom: 0.0,
            right: 0.0,
        },
    };
    let min_size = parse_number_tuple(config.get("bubbleMinSize"))
        .filter(|nums| nums.len() == 2)
        .map(|nums| SizeF {
            width: nums[0],
            height: nums[1],
        })
        .unwrap_or(SizeF {
            width: 0.0,
            height: 0.0,
        });
    let slice = image_size.as_ref().and_then(|size| {
        if size.width > 4 && size.height > 4 {
            let slice_left = (size.width - 2) / 2;
            let slice_top = (size.height - 2) / 2;
            Some(BubbleSlice {
                top: slice_top,
                right: size.width - 2 - slice_left,
                bottom: size.height - 2 - slice_top,
                left: slice_left,
            })
        } else {
            None
        }
    });

    Some(PocketBubbleSkin {
        image: data_url(mime, &image.data),
        scale,
        text_color: safe_str(config.get("leftTextColor")),
        nick_color: safe_str(config.get("leftNickNameColor")),
        insets,
        slice,
        image_size,
        min_size,
        is_default: None,
    })
}

type SkinCache = VecDeque<(String, PocketBubbleSkin)>;
static SKIN_CACHE: OnceLock<Mutex<SkinCache>> = OnceLock::new();

fn cache() -> &'static Mutex<SkinCache> {
    SKIN_CACHE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn cached(url: &str) -> Option<PocketBubbleSkin> {
    let mut guard = cache().lock().ok()?;
    let index = guard.iter().position(|(key, _)| key == url)?;
    let item = guard.remove(index)?;
    let skin = item.1.clone();
    guard.push_back(item);
    Some(skin)
}

fn remember(url: &str, skin: PocketBubbleSkin) {
    let Ok(mut guard) = cache().lock() else {
        return;
    };
    if let Some(index) = guard.iter().position(|(key, _)| key == url) {
        guard.remove(index);
    }
    guard.push_back((url.to_string(), skin));
    while guard.len() > SKIN_CACHE_MAX {
        guard.pop_front();
    }
}

/// 取气泡皮肤：校验白名单、下载、解包并按 URL 缓存。
pub async fn get_pocket_bubble_skin(
    client: &reqwest::Client,
    gate: &crate::net::NetGate,
    url: &str,
) -> Result<Option<PocketBubbleSkin>, String> {
    let target = url.trim();
    if target.is_empty() || !crate::net::is_allowed_http_url(target) {
        return Err(format!("气泡皮肤地址不在白名单中（{target}）"));
    }
    if let Some(skin) = cached(target) {
        return Ok(Some(skin));
    }
    let zip = pocket_zip::fetch_zip(
        client,
        gate,
        target,
        ZIP_MAX_BYTES,
        ZIP_FETCH_TIMEOUT,
        "气泡皮肤",
    )
    .await?;
    let skin = parse_bubble_skin_zip(&zip);
    if let Some(skin) = &skin {
        remember(target, skin.clone());
    }
    Ok(skin)
}

// ===== 房间 QChat 气泡皮肤（BubbleInfo 资源包） =====
//
// 数据链路（与 APK 对齐）：
// 1. `GET im/api/v1/bubble/db/client?clientTime=0` 拿 BubbleDBInfo 资源表
//    （bubbleId / qchatAndroidUrl / status / updateTime），status != 0 且 qchatAndroidUrl 非空才可用；
// 2. 按消息气泡 ID（来自消息 extInfo.bubbleId 或 room/info 的 userChatConfig.bubbleId）
//    查表拿到 qchatAndroidUrl；
// 3. 下载 zip，解析 `<dir>/config.json`（BubbleInfo）+ `.9.png` 底板，转成 data URL 与切片/内边距/文字色。
//
// 缓存：DB 资源表 5 分钟；解析后的皮肤按 bubbleId LRU 64；失败不缓存（渲染层本会话不再重试）。
// 换号 / 登出由会话代际变化清空。

const ROOM_BUBBLE_DB_CLIENT_URL: &str = "https://pocketapi.48.cn/im/api/v1/bubble/db/client";
const ROOM_BUBBLE_DB_TTL: Duration = Duration::from_secs(5 * 60);
/// 缺失 bubbleId 触发强制刷新 DB 的最小冷却，避免多个已下架/默认 ID 反复全量拉表。
const ROOM_BUBBLE_DB_FORCE_COOLDOWN: Duration = Duration::from_secs(60);
const ROOM_BUBBLE_CACHE_MAX: usize = 64;
/// 接口返回的 qchatAndroidUrl 是 CDN 相对路径（/backstage/...），需拼资源域名而非 pocketapi 接口域名。
const ROOM_BUBBLE_CDN_ORIGIN: &str = "https://source1.48.cn";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomBubbleCorner {
    #[serde(rename = "type")]
    kind: f64,
    image: String,
    width: f64,
    height: f64,
    margin_top: f64,
    margin_bottom: f64,
    margin_start: f64,
    margin_end: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomBubbleSide {
    image: String,
    scale: f64,
    text_color: String,
    nick_color: String,
    insets: BubbleInsets,
    #[serde(skip_serializing_if = "Option::is_none")]
    slice: Option<BubbleSlice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_size: Option<ImageSize>,
    min_size: SizeF,
    #[serde(skip_serializing_if = "Option::is_none")]
    corners: Option<Vec<PocketRoomBubbleCorner>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gif_corners: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gif_margins: Option<BTreeMap<String, Vec<f64>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketRoomBubbleSkin {
    bubble_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    left: Option<PocketRoomBubbleSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    right: Option<PocketRoomBubbleSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_default: Option<bool>,
}

fn find_room_asset<'a>(
    entries: &'a [PocketZipEntry],
    raw_name: &str,
) -> Option<&'a PocketZipEntry> {
    let name = raw_name.trim().trim_start_matches("./");
    if name.is_empty() {
        return None;
    }
    find_entry(entries, name)
        .or_else(|| find_entry(entries, &name.replace(' ', "")))
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.name.rsplit('/').next() == Some(name))
        })
}

fn room_image_data_url(entry: Option<&PocketZipEntry>) -> Option<(String, String)> {
    let entry = entry?;
    let mime = sniff_image_mime(&entry.data)?;
    Some((data_url(mime, &entry.data), mime.to_string()))
}

fn number_or_zero(value: Option<&Value>) -> f64 {
    let number = match value {
        Some(Value::Bool(flag)) => Some(if *flag { 1.0 } else { 0.0 }),
        Some(Value::Null) | None => Some(0.0),
        Some(value) => number_of(value),
    };
    number.filter(|number| number.is_finite()).unwrap_or(0.0)
}

fn is_truthy_flag(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64() == Some(1.0),
        Some(Value::String(text)) => text == "true",
        _ => false,
    }
}

fn parse_room_corners(
    raw: Option<&Value>,
    entries: &[PocketZipEntry],
) -> Option<Vec<PocketRoomBubbleCorner>> {
    let list = raw?.as_array()?;
    let mut corners = Vec::new();
    for item in list {
        let Some(object) = item.as_object() else {
            continue;
        };
        let image_name = safe_str(object.get("image"));
        let Some((image, _)) = room_image_data_url(find_room_asset(entries, &image_name)) else {
            continue;
        };
        corners.push(PocketRoomBubbleCorner {
            kind: number_or_zero(object.get("type")),
            image,
            width: number_or_zero(object.get("width")),
            height: number_or_zero(object.get("height")),
            margin_top: number_or_zero(object.get("marginTop")),
            margin_bottom: number_or_zero(object.get("marginBottom")),
            margin_start: number_or_zero(object.get("marginStart")),
            margin_end: number_or_zero(object.get("marginEnd")),
        });
    }
    (!corners.is_empty()).then_some(corners)
}

fn parse_room_gif_corners(
    config: &serde_json::Map<String, Value>,
    entries: &[PocketZipEntry],
    side: &str,
) -> Option<BTreeMap<String, String>> {
    let keys = [
        ("topLeft", "topLeft", format!("{side}TopLeft")),
        ("topRight", "topRight", format!("{side}TopRight")),
        ("bottomLeft", "bottomLeft", format!("{side}BottomLeft")),
        ("bottomRight", "bottomRight", format!("{side}BottomRight")),
    ];
    let mut corners = BTreeMap::new();
    for (out_key, generic, sided) in keys {
        for candidate in [generic, sided.as_str()] {
            let image_name = safe_str(config.get(candidate));
            if let Some((image, _)) = room_image_data_url(find_room_asset(entries, &image_name)) {
                corners.insert(out_key.to_string(), image);
                break;
            }
        }
    }
    (!corners.is_empty()).then_some(corners)
}

fn parse_room_gif_margins(
    config: &serde_json::Map<String, Value>,
    side: &str,
) -> Option<BTreeMap<String, Vec<f64>>> {
    let keys = [
        (
            "topLeft",
            "gifTopLeftMargin",
            format!("{side}GifTopLeftMargin"),
        ),
        (
            "topRight",
            "gifTopRightMargin",
            format!("{side}GifTopRightMargin"),
        ),
        (
            "bottomLeft",
            "gifBottomLeftMargin",
            format!("{side}GifBottomLeftMargin"),
        ),
        (
            "bottomRight",
            "gifBottomRightMargin",
            format!("{side}GifBottomRightMargin"),
        ),
    ];
    let mut margins = BTreeMap::new();
    for (out_key, generic, sided) in keys {
        for candidate in [generic, sided.as_str()] {
            let Some(raw) = config.get(candidate).and_then(Value::as_array) else {
                continue;
            };
            if raw.len() < 4 {
                continue;
            }
            let mut values: Vec<f64> = raw
                .iter()
                .take(4)
                .map(|value| number_or_zero(Some(value)))
                .collect();
            let width = raw
                .get(4)
                .map(|value| number_or_zero(Some(value)))
                .unwrap_or(0.0);
            let height = raw
                .get(5)
                .map(|value| number_or_zero(Some(value)))
                .unwrap_or(0.0);
            if raw.len() >= 6 && width > 0.0 && height > 0.0 {
                values.push(width);
                values.push(height);
            }
            margins.insert(out_key.to_string(), values);
            break;
        }
    }
    (!margins.is_empty()).then_some(margins)
}

fn parse_room_bubble_side(
    side: &str,
    config: &serde_json::Map<String, Value>,
    entries: &[PocketZipEntry],
) -> Option<PocketRoomBubbleSide> {
    let image_name = safe_str(config.get(&format!("{side}Bubble")));
    let mut entry = find_room_asset(entries, &image_name);
    if entry.is_none() && side == "left" {
        entry = entries.iter().find(|item| {
            let lower = item.name.to_ascii_lowercase();
            lower.ends_with("/default.9.png") || lower == "default.9.png"
        });
        if entry.is_none() {
            entry = entries.iter().find(|item| item.name.ends_with(".9.png"));
        }
    }
    let entry = entry?;
    let mime = sniff_image_mime(&entry.data)?;
    let image = data_url(mime, &entry.data);
    let image_size = sniff_image_size(&entry.data, mime);
    let np = image_size
        .as_ref()
        .filter(|_| mime == "image/png")
        .and_then(|size| parse_png_nine_patch_chunk(&entry.data, size.width, size.height));
    // 未编译的原始 .9.png（无 npTc 块）四边含 1px 黑色引导线，直接拒绝避免画到界面上。
    if entry.name.to_ascii_lowercase().ends_with(".9.png") && np.is_none() {
        return None;
    }
    let scale = 3.0;
    let cfg_pad = parse_android_padding(config.get(side));
    let resolve_pad = |cfg_val: Option<f64>, np_px: f64| -> f64 {
        // 对齐 APK BubbleInfo 的 setPaddingRelative：config.left/right 的值为 dp2px(x) / 2，即设计值的一半。
        if let Some(value) = cfg_val
            && value > 0.0
        {
            return (value / 2.0 * 10.0).round() / 10.0;
        }
        ((np_px / scale * 10.0).round() / 10.0).min(24.0)
    };
    let slice = np.as_ref().map(|patch| patch.slice.clone()).or_else(|| {
        let size = image_size.as_ref()?;
        if size.width <= 4 || size.height <= 4 {
            return None;
        }
        let slice_left = (size.width - 2) / 2;
        let slice_top = (size.height - 2) / 2;
        Some(BubbleSlice {
            top: slice_top,
            right: size.width - 2 - slice_left,
            bottom: size.height - 2 - slice_top,
            left: slice_left,
        })
    });
    // 对齐 APK MessageHolders：isGif 优先且与 isSplite/isCorner 互斥；缺省未声明开关时兼容解析。
    let explicit_gif = config.contains_key("isGif");
    let use_gif = if explicit_gif {
        is_truthy_flag(config.get("isGif"))
    } else {
        true
    };
    let explicit_corner = config.contains_key("isSplite") || config.contains_key("isCorner");
    let use_corner = if explicit_gif && use_gif {
        false
    } else if explicit_corner {
        is_truthy_flag(config.get("isSplite")) || is_truthy_flag(config.get("isCorner"))
    } else {
        true
    };
    let corners = if use_corner {
        parse_room_corners(config.get(&format!("{side}Corner")), entries)
    } else {
        None
    };
    let gif_corners = if use_gif {
        parse_room_gif_corners(config, entries, side)
    } else {
        None
    };
    let gif_margins = if use_gif {
        parse_room_gif_margins(config, side)
    } else {
        None
    };
    Some(PocketRoomBubbleSide {
        image,
        scale,
        text_color: safe_str(config.get(&format!("{side}TextColor"))),
        nick_color: safe_str(config.get(&format!("{side}NickNameColor"))),
        insets: BubbleInsets {
            top: resolve_pad(
                cfg_pad.as_ref().map(|pad| pad.top),
                np.as_ref().map(|patch| patch.pad.top).unwrap_or(0.0),
            ),
            left: resolve_pad(
                cfg_pad.as_ref().map(|pad| pad.left),
                np.as_ref().map(|patch| patch.pad.left).unwrap_or(0.0),
            ),
            bottom: resolve_pad(
                cfg_pad.as_ref().map(|pad| pad.bottom),
                np.as_ref().map(|patch| patch.pad.bottom).unwrap_or(0.0),
            ),
            right: resolve_pad(
                cfg_pad.as_ref().map(|pad| pad.right),
                np.as_ref().map(|patch| patch.pad.right).unwrap_or(0.0),
            ),
        },
        slice,
        image_size,
        min_size: SizeF {
            width: 0.0,
            height: 0.0,
        },
        corners,
        gif_corners,
        gif_margins,
    })
}

/**
 * 解析房间 QChat 气泡资源包：config.json（BubbleInfo）+ 左右底板 .9.png + 角标/GIF 四角。
 * 左右两侧独立解析；资源包缺失或坏包返回 None，由渲染层回落默认气泡。
 */
pub fn parse_room_bubble_skin_zip(zip: &[u8], bubble_id: &str) -> Option<PocketRoomBubbleSkin> {
    if zip.is_empty() || zip.len() > ZIP_MAX_BYTES {
        return None;
    }
    let entries = pocket_zip::read_entries(zip, &ZipLimits::default()).ok()?;
    let config_entry = find_entry(&entries, "config.json")?;
    let config_text = String::from_utf8_lossy(&config_entry.data).replace("/t/r", "");
    let config = serde_json::from_str::<Value>(&config_text).ok()?;
    let config = config.as_object()?;
    let left_name = safe_str(config.get("leftBubble"));
    let right_name = safe_str(config.get("rightBubble"));
    if left_name.eq_ignore_ascii_case("default.9.png") && right_name.is_empty() {
        return Some(PocketRoomBubbleSkin {
            bubble_id: bubble_id.to_string(),
            left: None,
            right: None,
            is_default: Some(true),
        });
    }
    let left = parse_room_bubble_side("left", config, &entries);
    let right = parse_room_bubble_side("right", config, &entries);
    if left.is_none() && right.is_none() {
        return None;
    }
    Some(PocketRoomBubbleSkin {
        bubble_id: bubble_id.to_string(),
        left,
        right,
        is_default: None,
    })
}

struct RoomBubbleCache {
    generation: u64,
    session_generation: Option<u64>,
    db: HashMap<String, String>,
    db_cached_at: Option<Instant>,
    skins: VecDeque<(String, PocketRoomBubbleSkin)>,
}

static ROOM_BUBBLE_CACHE: OnceLock<Mutex<RoomBubbleCache>> = OnceLock::new();
static ROOM_BUBBLE_DB_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn room_bubble_cache() -> &'static Mutex<RoomBubbleCache> {
    ROOM_BUBBLE_CACHE.get_or_init(|| {
        Mutex::new(RoomBubbleCache {
            generation: 0,
            session_generation: None,
            db: HashMap::new(),
            db_cached_at: None,
            skins: VecDeque::new(),
        })
    })
}

/// 仅测试用：清空房间气泡内存缓存。
pub fn reset_room_bubble_skin_cache() {
    if let Ok(mut guard) = room_bubble_cache().lock() {
        guard.generation = guard.generation.wrapping_add(1);
        guard.session_generation = None;
        guard.db.clear();
        guard.db_cached_at = None;
        guard.skins.clear();
    }
}

/// 会话代际变化（换号 / 登出）时清空缓存，返回本次请求的缓存代际。
fn sync_room_bubble_session(account: &crate::pocket::PocketAccount) -> u64 {
    let session = account.session_generation();
    let Ok(mut guard) = room_bubble_cache().lock() else {
        return 0;
    };
    if guard.session_generation != Some(session) {
        guard.generation = guard.generation.wrapping_add(1);
        guard.session_generation = Some(session);
        guard.db.clear();
        guard.db_cached_at = None;
        guard.skins.clear();
    }
    guard.generation
}

fn cached_room_skin(bubble_id: &str) -> Option<PocketRoomBubbleSkin> {
    let mut guard = room_bubble_cache().lock().ok()?;
    let index = guard.skins.iter().position(|(key, _)| key == bubble_id)?;
    let item = guard.skins.remove(index)?;
    let skin = item.1.clone();
    guard.skins.push_back(item);
    Some(skin)
}

fn remember_room_skin(bubble_id: &str, skin: PocketRoomBubbleSkin) {
    let Ok(mut guard) = room_bubble_cache().lock() else {
        return;
    };
    if let Some(index) = guard.skins.iter().position(|(key, _)| key == bubble_id) {
        guard.skins.remove(index);
    }
    guard.skins.push_back((bubble_id.to_string(), skin));
    while guard.skins.len() > ROOM_BUBBLE_CACHE_MAX {
        guard.skins.pop_front();
    }
}

fn parse_room_bubble_db_rows(content: &Value) -> Vec<(String, String)> {
    let list = if let Some(list) = content.as_array() {
        list
    } else if let Some(list) = content.get("list").and_then(Value::as_array) {
        list
    } else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for item in list {
        let Some(object) = item.as_object() else {
            continue;
        };
        let bubble_id = match object.get("bubbleId") {
            Some(Value::Number(number)) => number.to_string(),
            Some(Value::String(text)) => text.trim().to_string(),
            _ => String::new(),
        };
        let url = object
            .get("qchatAndroidUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let bubble_name = object
            .get("bubbleName")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        let status = number_or_zero(object.get("status"));
        if bubble_id.is_empty()
            || url.is_empty()
            || status == 0.0
            || bubble_name.eq_ignore_ascii_case("default")
        {
            continue;
        }
        rows.push((bubble_id, url));
    }
    rows
}

fn normalize_room_bubble_url(raw: &str) -> String {
    let value = raw.trim();
    if value.is_empty() {
        return String::new();
    }
    if value.starts_with("//") {
        return format!("https:{value}");
    }
    if value.starts_with('/') {
        return format!("{ROOM_BUBBLE_CDN_ORIGIN}{value}");
    }
    value.to_string()
}

async fn fetch_room_bubble_db(
    account: &crate::pocket::PocketAccount,
) -> Result<HashMap<String, String>, String> {
    let url = format!("{ROOM_BUBBLE_DB_CLIENT_URL}?clientTime=0");
    let Some(envelope) = account.get_room(&url).await? else {
        return Err("未登录口袋48账号".to_string());
    };
    if let Some(status) = envelope.status
        && status != 0
        && status != 200
    {
        return Err(envelope.message_or(&format!("气泡资源表接口异常（{status}）")));
    }
    let content = envelope.content.unwrap_or(Value::Null);
    Ok(parse_room_bubble_db_rows(&content).into_iter().collect())
}

async fn ensure_room_bubble_db(
    account: &crate::pocket::PocketAccount,
    force: bool,
) -> Result<HashMap<String, String>, String> {
    let min_age = if force {
        ROOM_BUBBLE_DB_FORCE_COOLDOWN
    } else {
        ROOM_BUBBLE_DB_TTL
    };
    if let Ok(guard) = room_bubble_cache().lock()
        && let Some(at) = guard.db_cached_at
        && at.elapsed() < min_age
    {
        return Ok(guard.db.clone());
    }
    let lock = ROOM_BUBBLE_DB_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _permit = lock.lock().await;
    // 等锁期间可能已被另一条消息拉完：拿到锁后复核一次，避免并发全量拉表。
    if let Ok(guard) = room_bubble_cache().lock()
        && let Some(at) = guard.db_cached_at
        && at.elapsed() < min_age
    {
        return Ok(guard.db.clone());
    }
    let token_generation = account.session_generation();
    let map = fetch_room_bubble_db(account).await?;
    if let Ok(mut guard) = room_bubble_cache().lock()
        && guard.session_generation == Some(token_generation)
    {
        guard.db = map.clone();
        guard.db_cached_at = Some(Instant::now());
    }
    Ok(map)
}

/**
 * 按气泡 ID 取房间气泡皮肤：
 * - bubbleId 为空 / '0' → None（默认气泡）；
 * - DB 无记录、资源 URL 不在白名单、下载或解包失败 → 返回 None，由渲染层回落默认气泡。
 */
pub async fn get_room_bubble_skin(
    client: &reqwest::Client,
    gate: &crate::net::NetGate,
    account: &crate::pocket::PocketAccount,
    bubble_id: &str,
) -> Result<Option<PocketRoomBubbleSkin>, String> {
    let id = bubble_id.trim();
    if id.is_empty() || id == "0" {
        return Ok(None);
    }
    let generation = sync_room_bubble_session(account);
    if let Some(skin) = cached_room_skin(id) {
        return Ok(Some(skin));
    }
    let mut map = ensure_room_bubble_db(account, false).await?;
    let mut url = map.get(id).cloned();
    if url.is_none() {
        map = ensure_room_bubble_db(account, true).await?;
        url = map.get(id).cloned();
    }
    let Some(url) = url else {
        return Ok(None);
    };
    let target = normalize_room_bubble_url(&url);
    if !crate::net::is_allowed_http_url(&target) {
        eprintln!("[pocket-room-bubble] 资源地址不在白名单：{target}");
        return Ok(None);
    }
    let zip = match pocket_zip::fetch_zip(
        client,
        gate,
        &target,
        ZIP_MAX_BYTES,
        ZIP_FETCH_TIMEOUT,
        "房间气泡皮肤",
    )
    .await
    {
        Ok(zip) => zip,
        Err(error) => {
            eprintln!("[pocket-room-bubble] 下载失败：{id} {error}");
            return Ok(None);
        }
    };
    let skin = match parse_room_bubble_skin_zip(&zip, id) {
        Some(skin) if skin.is_default != Some(true) => skin,
        _ => return Ok(None),
    };
    if room_bubble_cache()
        .lock()
        .map(|guard| guard.generation == generation)
        .unwrap_or(false)
    {
        remember_room_skin(id, skin.clone());
    }
    Ok(Some(skin))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const PNG_MAGIC: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut output = Vec::new();
        output.extend_from_slice(&(data.len() as u32).to_be_bytes());
        output.extend_from_slice(kind);
        output.extend_from_slice(data);
        let mut crc_input = kind.to_vec();
        crc_input.extend_from_slice(data);
        output.extend_from_slice(&crc32fast::hash(&crc_input).to_be_bytes());
        output
    }

    fn png(width: u32, height: u32, payload: &[u8]) -> Vec<u8> {
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        let mut output = PNG_MAGIC.to_vec();
        output.extend(png_chunk(b"IHDR", &ihdr));
        output.extend_from_slice(payload);
        output
    }

    fn nine_patch_png(
        width: u32,
        height: u32,
        x_divs: [i32; 2],
        y_divs: [i32; 2],
        pad: (i32, i32, i32, i32),
    ) -> Vec<u8> {
        let mut nptc = vec![0u8; 48];
        nptc[1] = 2;
        nptc[2] = 2;
        nptc[3] = 9;
        nptc[12..16].copy_from_slice(&pad.0.to_be_bytes());
        nptc[16..20].copy_from_slice(&pad.1.to_be_bytes());
        nptc[20..24].copy_from_slice(&pad.2.to_be_bytes());
        nptc[24..28].copy_from_slice(&pad.3.to_be_bytes());
        nptc[32..36].copy_from_slice(&x_divs[0].to_be_bytes());
        nptc[36..40].copy_from_slice(&x_divs[1].to_be_bytes());
        nptc[40..44].copy_from_slice(&y_divs[0].to_be_bytes());
        nptc[44..48].copy_from_slice(&y_divs[1].to_be_bytes());
        let mut output = png(width, height, &[]);
        output.extend(png_chunk(b"npTc", &nptc));
        output.extend(png_chunk(b"IEND", &[]));
        output
    }

    fn ios_config(overrides: Value) -> Vec<u8> {
        let mut base = json!({
            "leftTextColor": "ffffff",
            "leftNickNameColor": "ffffff",
            "leftImagName": "live_bubble_ default",
            "leftInsets": "{12,22,15,20}",
            "bubbleMinSize": "{60,57}",
            "senheLeftInsets": "{8,22,8,20}"
        });
        if let (Some(base), Some(overrides)) = (base.as_object_mut(), overrides.as_object()) {
            for (key, value) in overrides {
                base.insert(key.clone(), value.clone());
            }
        }
        serde_json::to_vec(&base).unwrap()
    }

    #[test]
    fn parses_ios_skin_with_3x_and_center_slice() {
        let x3 = png(135, 95, b"x3");
        let x2 = png(90, 63, b"x2");
        let config = ios_config(json!({}));
        let zip = pocket_zip::stored_zip(&[
            ("config.json", &config),
            ("__MACOSX/._config.json", b"junk"),
            ("live_bubble_ default@2x.png", &x2),
            ("live_bubble_ default@3x.png", &x3),
        ]);
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(skin.scale, 3);
        assert!(skin.image.starts_with("data:image/png;base64,"));
        assert_eq!(skin.text_color, "ffffff");
        assert_eq!(skin.nick_color, "ffffff");
        assert_eq!(
            (
                skin.insets.top,
                skin.insets.left,
                skin.insets.bottom,
                skin.insets.right
            ),
            (8.0, 22.0, 8.0, 20.0)
        );
        let slice = skin.slice.unwrap();
        assert_eq!(
            (slice.top, slice.right, slice.bottom, slice.left),
            (46, 67, 47, 66)
        );
        let size = skin.image_size.unwrap();
        assert_eq!((size.width, size.height), (135, 95));
        assert_eq!((skin.min_size.width, skin.min_size.height), (60.0, 57.0));
        assert_eq!(skin.is_default, None);
    }

    #[test]
    fn ios_inset_fallback_and_2x_picker() {
        let x2 = png(90, 63, b"x2");
        let config = ios_config(json!({
            "leftImagName": "missing-name",
            "senheLeftInsets": null,
        }));
        let zip = pocket_zip::stored_zip(&[("config.json", &config), ("liveqix@2x.png", &x2)]);
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(skin.scale, 2);
        assert_eq!(skin.insets.top, 12.0);
        assert_eq!(skin.insets.left, 22.0);
        assert_eq!(skin.insets.bottom, 15.0);
        assert_eq!(skin.insets.right, 20.0);
    }

    #[test]
    fn parses_android_nine_patch_with_official_slice_and_padding() {
        let image = nine_patch_png(170, 93, [76, 88], [39, 48], (18, 16, 7, 8));
        let config = serde_json::to_vec(&json!({
            "leftBubble": "bubble.9.png",
            "leftTextColor": "#2C92E0",
            "leftNickNameColor": "#2C92E0",
            "left": [18, 7, 16, 8],
        }))
        .unwrap();
        let zip = pocket_zip::stored_zip(&[("config.json", &config), ("bubble.9.png", &image)]);
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(skin.scale, 3);
        assert_eq!(skin.text_color, "#2C92E0");
        assert_eq!(
            (
                skin.insets.top,
                skin.insets.left,
                skin.insets.bottom,
                skin.insets.right
            ),
            (7.0, 18.0, 8.0, 16.0)
        );
        let slice = skin.slice.unwrap();
        assert_eq!(
            (slice.top, slice.right, slice.bottom, slice.left),
            (39, 82, 45, 76)
        );
    }

    #[test]
    fn android_padding_falls_back_to_nptc_pad_divided_by_scale() {
        let image = nine_patch_png(120, 75, [13, 107], [15, 60], (13, 13, 12, 11));
        let config = serde_json::to_vec(&json!({
            "leftBubble": "defaultvip.9.png",
            "leftTextColor": "#fffbd1",
            "leftNickNameColor": "#fffbd1",
            "left": [5, 0, 5, 0],
        }))
        .unwrap();
        let zip = pocket_zip::stored_zip(&[
            ("defaultvip/._config.json", b"junk".as_slice()),
            ("defaultvip/config.json", &config),
            ("defaultvip/defaultvip.9.png", &image),
        ]);
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(
            (
                skin.insets.top,
                skin.insets.left,
                skin.insets.bottom,
                skin.insets.right
            ),
            (4.0, 5.0, 3.7, 5.0)
        );
    }

    #[test]
    fn default_gray_skin_and_invalid_packages() {
        let config = serde_json::to_vec(&json!({
            "leftBubble": "default.9.png",
            "left": [10, 5, 10, 5],
        }))
        .unwrap();
        let zip = pocket_zip::stored_zip(&[
            ("default/config.json", &config),
            ("default/default.9.png", b"not-used".as_slice()),
        ]);
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(skin.is_default, Some(true));
        assert_eq!(skin.image, "");

        assert!(parse_bubble_skin_zip(b"not a zip").is_none());
        let good = pocket_zip::stored_zip(&[
            ("config.json", &ios_config(json!({}))),
            ("live_bubble_ default@3x.png", &png(135, 95, b"x3")),
        ]);
        assert!(parse_bubble_skin_zip(&good[..10]).is_none());

        let bad_config = pocket_zip::stored_zip(&[
            ("config.json", b"{bad".as_slice()),
            ("live_bubble_ default@3x.png", &png(135, 95, b"x3")),
        ]);
        assert!(parse_bubble_skin_zip(&bad_config).is_none());
    }

    #[test]
    fn unparsed_android_9patch_returns_none() {
        let config = serde_json::to_vec(&json!({
            "leftBubble": "mycustom.9.png",
            "left": [10, 5, 10, 5],
        }))
        .unwrap();
        let zip = pocket_zip::stored_zip(&[
            ("config.json", &config),
            ("mycustom.9.png", &png(120, 75, b"9patch")),
        ]);
        assert!(parse_bubble_skin_zip(&zip).is_none());
    }

    #[test]
    fn reads_deflated_skin_entries() {
        let x3 = png(135, 95, b"deflated");
        let config = ios_config(json!({}));
        let zip = pocket_zip::deflated_zip(&[
            ("config.json", &config),
            ("live_bubble_ default@3x.png", &x3),
        ]);
        assert!(!zip.is_empty());
        let entries = pocket_zip::read_entries(&zip, &ZipLimits::default());
        assert!(entries.is_ok(), "zip decode failed: {:?}", entries.err());
        let skin = parse_bubble_skin_zip(&zip).unwrap();
        assert_eq!(skin.scale, 3);
        assert_eq!(
            skin.slice
                .map(|slice| (slice.top, slice.right, slice.bottom, slice.left)),
            Some((46, 67, 47, 66))
        );
    }

    #[test]
    fn corrupt_crc_is_rejected() {
        let mut zip = pocket_zip::stored_zip(&[("config.json", b"{}".as_slice())]);
        let payload = zip.windows(2).position(|window| window == b"{}").unwrap();
        zip[payload] ^= 0xFF;
        assert!(pocket_zip::read_entries(&zip, &ZipLimits::default()).is_err());
    }

    fn room_config(overrides: Value) -> Vec<u8> {
        let mut base = json!({
            "leftBubble": "images/left.9.png",
            "rightBubble": "images/right.9.png",
            "leftTextColor": "#ff00ff",
            "leftNickNameColor": "ffffff",
            "rightTextColor": "#00ff00",
            "rightNickNameColor": "#000000",
            "leftCorner": [{
                "type": 2,
                "image": "images/corner.png",
                "width": 12,
                "height": 14,
                "marginTop": 1,
                "marginBottom": 2,
                "marginStart": 3,
                "marginEnd": 4,
            }],
            "topLeft": "images/tl.png",
            "topRight": "images/tr.png",
            "bottomLeft": "images/bl.png",
            "bottomRight": "images/br.png",
        });
        if let (Some(base), Some(overrides)) = (base.as_object_mut(), overrides.as_object()) {
            for (key, value) in overrides {
                base.insert(key.clone(), value.clone());
            }
        }
        serde_json::to_vec(&base).unwrap()
    }

    #[test]
    fn parses_room_bubble_skin_sides_with_nine_patch_corners_and_gif() {
        let left = nine_patch_png(90, 60, [20, 70], [15, 45], (15, 12, 9, 9));
        let right = nine_patch_png(60, 45, [10, 50], [10, 35], (6, 6, 6, 6));
        let corner = png(20, 20, b"corner");
        let tl = png(8, 8, b"tl");
        let tr = png(8, 8, b"tr");
        let bl = png(8, 8, b"bl");
        let br = png(8, 8, b"br");
        let config = room_config(json!({}));
        let zip = pocket_zip::stored_zip(&[
            ("config.json", &config),
            ("images/left.9.png", &left),
            ("images/right.9.png", &right),
            ("images/corner.png", &corner),
            ("images/tl.png", &tl),
            ("images/tr.png", &tr),
            ("images/bl.png", &bl),
            ("images/br.png", &br),
        ]);
        let skin = parse_room_bubble_skin_zip(&zip, "42").unwrap();
        assert_eq!(skin.bubble_id, "42");
        assert_eq!(skin.is_default, None);
        let left = skin.left.as_ref().unwrap();
        assert_eq!(left.scale, 3.0);
        assert_eq!(left.text_color, "#ff00ff");
        assert_eq!(left.nick_color, "ffffff");
        assert_eq!(
            (
                left.insets.top,
                left.insets.left,
                left.insets.bottom,
                left.insets.right
            ),
            (3.0, 5.0, 3.0, 4.0)
        );
        let slice = left.slice.as_ref().unwrap();
        assert_eq!(
            (slice.top, slice.right, slice.bottom, slice.left),
            (15, 20, 15, 20)
        );
        let size = left.image_size.as_ref().unwrap();
        assert_eq!((size.width, size.height), (90, 60));
        assert_eq!(left.min_size.width, 0.0);
        let corner = left.corners.as_ref().unwrap().first().unwrap();
        assert_eq!(corner.kind, 2.0);
        assert_eq!(corner.width, 12.0);
        assert_eq!(corner.margin_start, 3.0);
        let gif_corners = left.gif_corners.as_ref().unwrap();
        assert!(
            gif_corners
                .get("topLeft")
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        assert_eq!(gif_corners.len(), 4);
        let right = skin.right.as_ref().unwrap();
        assert_eq!(
            (
                right.insets.top,
                right.insets.left,
                right.insets.bottom,
                right.insets.right
            ),
            (2.0, 2.0, 2.0, 2.0)
        );
    }

    #[test]
    fn parses_room_gif_margins_and_respects_style_flags() {
        let left = nine_patch_png(90, 60, [20, 70], [15, 45], (15, 12, 9, 9));
        let corner = png(20, 20, b"corner");
        let tl = png(8, 8, b"tl");
        let config = room_config(json!({
            "rightBubble": "",
            "gifTopLeftMargin": [1, 2, 3, 4],
            "gifBottomRightMargin": ["5", "6", "7", "8", "90", "60"],
            "gifTopRightMargin": [1, 2],
        }));
        let zip = pocket_zip::stored_zip(&[
            ("config.json", &config),
            ("images/left.9.png", &left),
            ("images/corner.png", &corner),
            ("images/tl.png", &tl),
        ]);
        let skin = parse_room_bubble_skin_zip(&zip, "42").unwrap();
        let margins = skin.left.as_ref().unwrap().gif_margins.as_ref().unwrap();
        assert_eq!(margins.get("topLeft").unwrap(), &vec![1.0, 2.0, 3.0, 4.0]);
        assert_eq!(
            margins.get("bottomRight").unwrap(),
            &vec![5.0, 6.0, 7.0, 8.0, 90.0, 60.0]
        );
        assert!(margins.get("topRight").is_none());

        let gif_only = room_config(json!({
            "rightBubble": "",
            "isGif": true,
            "isCorner": true,
        }));
        let gif_zip = pocket_zip::stored_zip(&[
            ("config.json", &gif_only),
            ("images/left.9.png", &left),
            ("images/corner.png", &corner),
            ("images/tl.png", &tl),
        ]);
        let gif_skin = parse_room_bubble_skin_zip(&gif_zip, "42").unwrap();
        let side = gif_skin.left.as_ref().unwrap();
        assert!(side.gif_corners.is_some());
        assert!(side.corners.is_none());

        let corner_only = room_config(json!({
            "rightBubble": "",
            "isGif": false,
            "isSplite": true,
        }));
        let corner_zip = pocket_zip::stored_zip(&[
            ("config.json", &corner_only),
            ("images/left.9.png", &left),
            ("images/corner.png", &corner),
            ("images/tl.png", &tl),
        ]);
        let corner_skin = parse_room_bubble_skin_zip(&corner_zip, "42").unwrap();
        let side = corner_skin.left.as_ref().unwrap();
        assert_eq!(side.corners.as_ref().unwrap().len(), 1);
        assert!(side.gif_corners.is_none());

        let raw_name = room_config(json!({
            "leftBubble": "images/raw.9.png",
            "rightBubble": "",
        }));
        let raw = png(90, 60, b"raw");
        let raw_zip =
            pocket_zip::stored_zip(&[("config.json", &raw_name), ("images/raw.9.png", &raw)]);
        assert!(parse_room_bubble_skin_zip(&raw_zip, "42").is_none());
    }

    #[test]
    fn room_bubble_default_and_invalid_packages() {
        let config = room_config(json!({
            "leftBubble": "default.9.png",
            "rightBubble": "",
        }));
        let raw = png(90, 60, b"9patch");
        let zip = pocket_zip::stored_zip(&[("config.json", &config), ("default.9.png", &raw)]);
        let skin = parse_room_bubble_skin_zip(&zip, "7").unwrap();
        assert_eq!(skin.bubble_id, "7");
        assert_eq!(skin.is_default, Some(true));

        let bad_config = pocket_zip::stored_zip(&[("config.json", b"{bad".as_slice())]);
        assert!(parse_room_bubble_skin_zip(&bad_config, "7").is_none());
        assert!(parse_room_bubble_skin_zip(b"not a zip", "7").is_none());
        let missing_assets = pocket_zip::stored_zip(&[("config.json", &room_config(json!({})))]);
        assert!(parse_room_bubble_skin_zip(&missing_assets, "7").is_none());
    }

    #[test]
    fn room_bubble_db_rows_skip_unusable_and_default_entries() {
        let rows = parse_room_bubble_db_rows(&json!([
            { "bubbleId": 338785331586015244_i64, "qchatAndroidUrl": "/a.zip", "status": 1 },
            { "bubbleId": "42", "qchatAndroidUrl": "/b.zip", "status": 0 },
            { "bubbleId": "43", "qchatAndroidUrl": "", "status": 1 },
            { "bubbleId": "44", "bubbleName": "default", "qchatAndroidUrl": "/c.zip", "status": 1 },
            { "bubbleId": "45", "bubbleName": "定制", "qchatAndroidUrl": "/d.zip", "status": "1" },
        ]));
        assert_eq!(
            rows,
            vec![
                ("338785331586015244".to_string(), "/a.zip".to_string()),
                ("45".to_string(), "/d.zip".to_string()),
            ]
        );
        let listed = parse_room_bubble_db_rows(&json!({
            "list": [{ "bubbleId": 7, "qchatAndroidUrl": "/e.zip", "status": 1 }]
        }));
        assert_eq!(listed, vec![("7".to_string(), "/e.zip".to_string())]);
    }

    #[test]
    fn normalizes_room_bubble_urls() {
        assert_eq!(
            normalize_room_bubble_url(" /backstage/x.zip "),
            "https://source1.48.cn/backstage/x.zip"
        );
        assert_eq!(
            normalize_room_bubble_url("//source.48.cn/a.zip"),
            "https://source.48.cn/a.zip"
        );
        assert_eq!(
            normalize_room_bubble_url("https://source.48.cn/a.zip"),
            "https://source.48.cn/a.zip"
        );
        assert_eq!(normalize_room_bubble_url(""), "");
    }
}
