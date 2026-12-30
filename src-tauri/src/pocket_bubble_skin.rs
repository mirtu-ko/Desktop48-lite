//! 直播弹幕聊天气泡皮肤（liveBubbleIosUrl / liveBubbleAndroidUrl）。
//!
//! 对照 Electron `main/pocket48/pocket-bubble-skin.ts`：同时支持 Android 已编译
//! `.9.png`（npTc 九宫格块）与 iOS zip（config.json + 底板图）。客户端只返回渲染数据，
//! 图片以 data URL 下发；缓存键是完整 zip URL，失败不缓存。

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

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
}
