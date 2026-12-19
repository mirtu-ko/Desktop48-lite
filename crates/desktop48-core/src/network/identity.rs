//! 口袋48 客户端身份的 Rust 实现（对照 Electron 版 `src/main/pocket48/client-profile.ts`）。
//!
//! 只保留 Android 档「口袋48」身份：服务端按**客户端身份**而非出口 IP
//! 判定（站点 UA 会被 403），因此所有业务接口必须带同一套 UA + appInfo。
//! 设备 ID 落盘复用，避免每次启动都被当成一次重装。

use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rand::RngCore;

use serde::{Deserialize, Serialize};

/// 伪装机型，与 Electron 版 `src/common/android-device.ts` 保持同源。
const DEVICE_MODEL: &str = "23013RK75C";
const DEVICE_BRAND: &str = "Xiaomi";
const DEVICE_OS_VERSION: &str = "14";
const DEVICE_BUILD_ID: &str = "UKQ1.231003.002";
const DEVICE_BUILD_TAGS: &str = "release-keys";

/// 客户端身份（与 `src/common/pocket-client-profile.ts` 同源）。
///
/// **本项目只保留「口袋48」这一档**：原版还有 `seine48`（塞纳河48）可选，
/// 两套身份共用账号体系与接口，只影响请求头伪装，维护双档只增加回归面积，
/// 故收敛为单一身份。详见 README 的「刻意不做」。
pub const PROFILE_POCKET48: &str = "pocket48";

/// 身份恒为口袋48：旧凭证里写着 `seine48` 也一律按本档处理。
pub fn resolve_client_profile(_stored: Option<&str>) -> &'static str {
    PROFILE_POCKET48
}

/// 口袋48 7.1.44 APK 的客户端特征。
const POCKET_APP_NAME: &str = "pocket48";
const POCKET_APP_VERSION: &str = "7.1.44";
const POCKET_APP_BUILD: &str = "26092001";

/// 聊天室消息扩展里的 `config.version` / 发送者 `appVersion` 与 App 身份同源。
pub fn app_name() -> &'static str {
    POCKET_APP_NAME
}

pub fn app_version() -> &'static str {
    POCKET_APP_VERSION
}

/// App 档 UA：`PocketFans201807/<版本>_<build> (<model>:Android <os>;<brand> <buildId> <tags>)`。
/// 设备段与 appInfo 同源（同一组常量），不能各写一份。
fn user_agent() -> String {
    format!(
        "PocketFans201807/{POCKET_APP_VERSION}_{POCKET_APP_BUILD} ({DEVICE_MODEL}:Android {DEVICE_OS_VERSION};{DEVICE_BRAND} {DEVICE_BUILD_ID} {DEVICE_BUILD_TAGS})"
    )
}

/// 站点身份 UA（对照 Electron `SITE_USER_AGENT`）：诊断的「站点身份对照」行用。
pub fn site_user_agent() -> String {
    format!(
        "Mozilla/5.0 (Linux; Android {DEVICE_OS_VERSION}; {DEVICE_MODEL}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36"
    )
}

const DEVICE_FILE_NAME: &str = "pocket48-device.json";

#[derive(Debug, Serialize, Deserialize)]
struct StoredDevice {
    #[serde(rename = "deviceId")]
    device_id: String,
}

/// Android 档 IMEI 形状：16 位小写 hex。与 Electron 版同口径。
fn create_device_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let state = std::collections::hash_map::RandomState::new();
    let mut hasher = state.build_hasher();
    hasher.write_u128(nanos);
    format!("{:016x}", hasher.finish())
}

fn is_valid_device_id(id: &str) -> bool {
    id.len() == 16
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn device_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DEVICE_FILE_NAME)
}

/// 读取已有设备 ID；缺失、损坏、形状不合法（手改/旧格式）都重建并写回。
/// 落盘失败不阻断请求：本次会话仍复用同一 ID，下次启动再试。
pub fn load_or_create_device_id(data_dir: &Path) -> String {
    let file = device_file_path(data_dir);

    if let Ok(raw) = fs::read_to_string(&file)
        && let Ok(stored) = serde_json::from_str::<StoredDevice>(&raw)
        && is_valid_device_id(&stored.device_id)
    {
        return stored.device_id;
    }

    let device_id = create_device_id();
    if let Err(err) = fs::create_dir_all(data_dir) {
        crate::app_log_line!("[identity] 设备目录创建失败: {err}");
        return device_id;
    }
    // 不通过符号链接改写目标；新建设备文件权限收紧为 0600。
    if let Ok(meta) = fs::symlink_metadata(&file)
        && meta.file_type().is_symlink()
    {
        crate::app_log_line!("[identity] 拒绝通过符号链接写入设备 ID: {}", file.display());
        return device_id;
    }
    let bytes = serde_json::to_vec(&StoredDevice {
        device_id: device_id.clone(),
    })
    .unwrap_or_default();
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Err(err) = options
        .open(&file)
        .and_then(|mut handle| handle.write_all(&bytes))
    {
        crate::app_log_line!("[identity] 设备 ID 落盘失败: {err}");
    }
    device_id
}

/// appInfo 头的内容。键顺序与上游实测回包一致，不要改成 hash map。
fn app_info_json_for(device_id: &str) -> String {
    serde_json::json!({
        "IMEI": device_id,
        "appBuild": POCKET_APP_BUILD,
        "appName": POCKET_APP_NAME,
        "appVersion": POCKET_APP_VERSION,
        "deviceId": device_id,
        "deviceName": DEVICE_MODEL,
        "osType": "android",
        "osVersion": DEVICE_OS_VERSION,
        "phoneName": DEVICE_MODEL,
        "phoneSystemVersion": DEVICE_OS_VERSION,
        "vendor": DEVICE_BRAND,
    })
    .to_string()
}

/// `pa` 的 MD5 密钥，对应 APK 里 `klbrsk` 响应头下发的 `postKey`。
///
/// 旧版 wasm 把它存成 `-ejrw9u345h32u@#&%^#G`：首字符 `-` 只用于去掉 UUID
/// 的连字符，参与 MD5 的是去掉首字符后的 20 字节。它是 2021 年静态 `pa` 样本里的
/// 服务端密钥快照，而不是算法固定盐（详见 `docs/pocket-pa-sign.md`）。
const PA_POST_KEY: &str = "ejrw9u345h32u@#&%^#G";
/// `pa` 尾部的 `postKeyVersion`（同为 2021 年服务端快照）。
const PA_VERSION: &str = "2021060901";

/// 服务端 `klbrsk` 响应头下发的动态密钥。登录后每次响应都可能刷新，
/// 有值时优先于上面的 2021 年快照——APK 就是用这套动态值算 `pa` 的。
///
/// 注意别和 `klbrmk` 混淆：后者是聊天室消息的 imKey，不参与 `pa`。
static PA_KEY_OVERRIDE: std::sync::RwLock<Option<(String, String)>> = std::sync::RwLock::new(None);

/// 服务端 `klbrmk` 响应头下发的聊天室 imKey（`key|version`）。
///
/// 发弹幕时 `extension.md5 = MD5(uuid + 发送账号 + imKey)`，与 APK 一致；
/// 登录后任意响应都可能刷新，未捕获到时消息不带 md5（与原版同口径）。
static IM_KEY_OVERRIDE: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);

/// 解析 `klbrsk`：`<postKey>|<postKeyVersion>`。
///
/// 上游按 `\|` 切分，取倒数第二段为 key、最后一段为 version；多余的分段
/// （key 自己含 `|`）也能取对。
fn parse_post_key(raw: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = raw.split('|').collect();
    if parts.len() < 2 {
        return None;
    }
    let key = parts[parts.len() - 2].trim();
    let version = parts[parts.len() - 1].trim();
    if key.is_empty() || version.is_empty() {
        return None;
    }
    Some((key.to_string(), version.to_string()))
}

/// 记录一次服务端下发的 `klbrsk`；返回是否真的变了（凭证文件据此决定要不要回写）。
pub fn update_post_key(raw: &str) -> bool {
    let Some((key, version)) = parse_post_key(raw) else {
        return false;
    };
    set_post_key(key, version)
}

/// 从凭证文件恢复动态密钥（登出 / 失效时由调用方清掉）。
pub fn restore_post_key(key: &str, version: &str) {
    let key = key.trim();
    let version = version.trim();
    if key.is_empty() || version.is_empty() {
        return;
    }
    let _ = set_post_key(key.to_string(), version.to_string());
}

fn set_post_key(key: String, version: String) -> bool {
    let mut guard = match PA_KEY_OVERRIDE.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.as_ref() == Some(&(key.clone(), version.clone())) {
        return false;
    }
    *guard = Some((key, version));
    true
}

/// 记录一次服务端下发的 `klbrmk`（聊天室 imKey）；返回是否真的变了。
pub fn update_im_key(raw: &str) -> bool {
    let Some((key, _)) = parse_post_key(raw) else {
        return false;
    };
    let mut guard = match IM_KEY_OVERRIDE.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.as_deref() == Some(key.as_str()) {
        return false;
    }
    *guard = Some(key);
    true
}

/// 当前聊天室 imKey；未捕获到返回空串（发送时据此决定是否附 md5）。
pub fn current_im_key() -> String {
    let guard = match IM_KEY_OVERRIDE.read() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.clone().unwrap_or_default()
}

/// 登出 / 凭证失效时清掉聊天室 imKey。
pub fn clear_im_key() {
    let mut guard = match IM_KEY_OVERRIDE.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = None;
}

/// 登出 / 凭证失效时清掉动态密钥，回到 2021 年快照。
pub fn clear_post_key() {
    let mut guard = match PA_KEY_OVERRIDE.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = None;
}

/// 当前生效的 `(postKey, postKeyVersion)`：有动态值时用它，否则回退 2021 年快照。
pub fn current_pa_key() -> (String, String) {
    let guard = match PA_KEY_OVERRIDE.read() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard
        .clone()
        .unwrap_or_else(|| (PA_POST_KEY.to_string(), PA_VERSION.to_string()))
}

/// 生成一次性的 `pa` 请求头（对照 Electron `src/main/pocket48/pa-sign.ts`，
/// 算法与官方 7.1.44 APK 的 `KTokenHeaderInterceptor` 同源，见 `docs/pocket-pa-sign.md`）。
///
/// 上游格式为 base64(`<13 位毫秒时间戳>,<32 位 UUID>,<32 位 MD5>,<版本号>`)：
/// - UUID 用 16 字节随机数，按**逆序**输出成 hex（沿旧 wasm 的读取顺序），
///   并在第 6/8 字节写入 v4 版本位；
/// - MD5 的输入是 `时间戳 + UUID + postKey`（不带逗号），输出小写 hex；
/// - 最后用标准 base64（带 padding）编码整段。
pub fn generate_pa() -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut random = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut random);
    let (key, version) = current_pa_key();
    generate_pa_with(ts, &random, &key, &version)
}

/// 可注入时间戳/随机字节的 `pa` 生成核心，便于单测对齐固定样本。
#[cfg(test)]
fn generate_pa_for(ts: u64, random: &[u8; 16]) -> String {
    generate_pa_with(ts, random, PA_POST_KEY, PA_VERSION)
}

fn generate_pa_with(ts: u64, random: &[u8; 16], post_key: &str, version: &str) -> String {
    let uuid = uuid_v4_hex(random);
    let digest = md5_hex(format!("{ts}{uuid}{post_key}").as_bytes());
    let payload = format!("{ts},{uuid},{digest},{version}");
    base64::engine::general_purpose::STANDARD.encode(payload)
}

/// 把 16 字节随机数按 UUID v4 规则输出 32 位小写 hex。
///
/// 旧版 wasm 按低位在前读取随机字节，所以输出是输入字节的逆序；v4 版本位落在
/// 输出串的第 6 个字节、变体位落在第 8 个字节。服务端只校验形状，但固定样本
/// 是按这个顺序录的，改顺序测试立刻挂。
fn uuid_v4_hex(random: &[u8; 16]) -> String {
    let mut bytes = [0u8; 16];
    for (index, byte) in random.iter().rev().enumerate() {
        bytes[index] = *byte;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    to_hex(&bytes)
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 纯 Rust 的 MD5（RFC 1321），避免为单个 16 字节摘要引入额外依赖。
pub fn md5_hex(input: &[u8]) -> String {
    const SHIFTS: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut message = input.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xefcd_ab89;
    let mut c0: u32 = 0x98ba_dcfe;
    let mut d0: u32 = 0x1032_5476;

    for block in message.as_chunks::<64>().0 {
        let mut words = [0u32; 16];
        for (index, word) in words.iter_mut().enumerate() {
            let offset = index * 4;
            *word = u32::from_le_bytes([
                block[offset],
                block[offset + 1],
                block[offset + 2],
                block[offset + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for index in 0..64 {
            let (f, g) = match index {
                0..=15 => ((b & c) | (!b & d), index),
                16..=31 => ((d & b) | (!d & c), (5 * index + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * index + 5) % 16),
                _ => (c ^ (b | !d), (7 * index) % 16),
            };
            let next = a
                .wrapping_add(f)
                .wrapping_add(K[index])
                .wrapping_add(words[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(next.rotate_left(SHIFTS[index]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut digest = [0u8; 16];
    digest[0..4].copy_from_slice(&a0.to_le_bytes());
    digest[4..8].copy_from_slice(&b0.to_le_bytes());
    digest[8..12].copy_from_slice(&c0.to_le_bytes());
    digest[12..16].copy_from_slice(&d0.to_le_bytes());
    to_hex(&digest)
}

/// 请求头集合：(header, value)。调用方（reqwest）逐条设置。
///
/// 键名统一小写：`HeaderName::from_static` 只接受小写形态；HTTP 头大小写不敏感，
/// 服务端收到的键名不因此改变。
pub fn identity_headers(device_id: &str) -> Vec<(&'static str, String)> {
    vec![
        (
            "content-type",
            "application/json; charset=UTF-8".to_string(),
        ),
        ("user-agent", user_agent()),
        ("appinfo", app_info_json_for(device_id)),
        // 口袋48 Android OkHttp 不带 iOS 风格的 Accept-Language，改带固定 source_from。
        ("source_from", "pocket".to_string()),
        ("pa", generate_pa()),
    ]
}

/// `im/api/seine/*` 专用头：该服务只认塞纳河48 客户端特征。
///
/// 主 App 身份已切到口袋48，但 seine 频道详情混用口袋48 UA/appInfo 会被拒，
/// 故只对 `server/detail` 覆盖这一组头（含专属 `X-Custom-Device-Type`）。
pub fn seine_identity_headers(device_id: &str) -> Vec<(&'static str, String)> {
    let app_info = serde_json::json!({
        "appVersion": "1.3.4",
        "appBuild": 26092001,
        "osType": "android",
        "appName": "seine48",
        "deviceId": device_id,
        "deviceName": DEVICE_MODEL,
        "osVersion": DEVICE_OS_VERSION,
        "vendor": DEVICE_BRAND,
        "IMEI": device_id,
        "phoneName": DEVICE_MODEL,
        "phoneSystemVersion": DEVICE_OS_VERSION,
    })
    .to_string();
    vec![
        (
            "user-agent",
            format!(
                "PocketFans201807/1.3.4_26092001 ({DEVICE_MODEL}:Android {DEVICE_OS_VERSION};{DEVICE_BRAND} {DEVICE_BUILD_ID} {DEVICE_BUILD_TAGS})"
            ),
        ),
        ("appinfo", app_info),
        ("x-custom-device-type", "ANDROID".to_string()),
    ]
}

/// 机型 / 品牌 / Android 版本：云信登录属性与 APK 身份保持同源。
pub fn device_model() -> &'static str {
    DEVICE_MODEL
}

pub fn device_brand() -> &'static str {
    DEVICE_BRAND
}

pub fn device_os_version() -> &'static str {
    DEVICE_OS_VERSION
}

/// 机型串，`get_app_info` 展示用。
pub fn device_label() -> String {
    format!("{DEVICE_BRAND} {DEVICE_MODEL} · Android {DEVICE_OS_VERSION}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_agent_matches_electron_version() {
        assert_eq!(
            user_agent(),
            "PocketFans201807/7.1.44_26092001 (23013RK75C:Android 14;Xiaomi UKQ1.231003.002 release-keys)"
        );
    }

    #[test]
    fn any_stored_profile_resolves_to_pocket48() {
        // 旧凭证写着 seine48 也按口袋48 处理，避免被旧档位锁住
        assert_eq!(resolve_client_profile(Some("seine48")), PROFILE_POCKET48);
        assert_eq!(resolve_client_profile(Some("pocket48")), PROFILE_POCKET48);
        assert_eq!(resolve_client_profile(None), PROFILE_POCKET48);
    }

    #[test]
    fn md5_matches_rfc_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex(b"The quick brown fox jumps over the lazy dog"),
            "9e107d9d372bb6826bd81d3542a419d6"
        );
    }

    #[test]
    fn pa_matches_snapshot_sample_for_fixed_random_and_time() {
        let mut random = [0u8; 16];
        for (index, byte) in random.iter_mut().enumerate() {
            *byte = index as u8;
        }
        let pa = generate_pa_for(1_700_000_000_123, &random);
        let payload = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(&pa)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            payload,
            "1700000000123,0f0e0d0c0b0a49088706050403020100,f60e6de46b900d0b9be1798b931266b6,2021060901"
        );
    }

    #[test]
    fn parses_klbrsk_key_and_version() {
        assert_eq!(
            parse_post_key("abc123|2024010101"),
            Some(("abc123".to_string(), "2024010101".to_string()))
        );
        // key 自身含 `|` 时取倒数第二段，和 APK 的 split 取值一致
        assert_eq!(
            parse_post_key("a|b|c"),
            Some(("b".to_string(), "c".to_string()))
        );
        assert_eq!(parse_post_key("abc123"), None);
        assert_eq!(parse_post_key("|2024010101"), None);
    }

    #[test]
    fn pa_uses_supplied_post_key_and_version() {
        let mut random = [0u8; 16];
        for (index, byte) in random.iter_mut().enumerate() {
            *byte = index as u8;
        }
        let pa = generate_pa_with(1_700_000_000_123, &random, "dynamic-key", "2024010101");
        let payload = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(&pa)
                .unwrap(),
        )
        .unwrap();
        let parts: Vec<&str> = payload.split(',').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[3], "2024010101");
        // 期望值由 Python hashlib 独立算出，避免用被测 md5 自证
        assert_eq!(parts[2], "4ae18ad23691283725b29035818038c3");
        assert_eq!(
            pa,
            "MTcwMDAwMDAwMDEyMywwZjBlMGQwYzBiMGE0OTA4ODcwNjA1MDQwMzAyMDEwMCw0YWUxOGFkMjM2OTEyODM3MjViMjkwMzU4MTgwMzhjMywyMDI0MDEwMTAx"
        );
    }

    #[test]
    fn generated_pa_has_uuid_v4_shape() {
        // 用固定输入，避免并行测试里别的用例改了全局动态密钥
        let pa = generate_pa_for(1_700_000_000_123, &[7u8; 16]);
        let raw = base64::engine::general_purpose::STANDARD
            .decode(pa)
            .unwrap();
        assert_eq!(raw.len(), 90);
        let text = String::from_utf8(raw).unwrap();
        let parts: Vec<&str> = text.split(',').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[0].len(), 13);
        assert_eq!(parts[1].len(), 32);
        assert_eq!(parts[2].len(), 32);
        assert_eq!(parts[3], "2021060901");
        assert_eq!(&parts[1][12..13], "4");
        assert!(["8", "9", "a", "b"].contains(&&parts[1][16..17]));
    }

    #[test]
    fn headers_no_longer_carry_seine_specific_field() {
        let headers = identity_headers("0123456789abcdef");
        assert!(
            !headers
                .iter()
                .any(|(name, _)| *name == "x-custom-device-type"),
            "seine48 专属头不应再发送"
        );
        assert!(headers.iter().any(|(name, _)| *name == "pa"));
        assert!(headers.iter().any(|(name, _)| *name == "source_from"));
        assert!(
            !headers.iter().any(|(name, _)| *name == "accept-language"),
            "口袋48 Android 身份不带 Accept-Language"
        );
    }

    #[test]
    fn device_id_shape_matches_android_imei() {
        for _ in 0..20 {
            let id = create_device_id();
            assert!(is_valid_device_id(&id), "{id} 不是 16 位小写 hex");
        }
    }

    #[test]
    fn rejects_invalid_stored_ids() {
        assert!(!is_valid_device_id(""));
        assert!(!is_valid_device_id("0123456789ABCDE")); // 15 位
        assert!(!is_valid_device_id("0123456789ABCDEF")); // 大写
        assert!(!is_valid_device_id("0123456789abcdeg"));
        assert!(is_valid_device_id("0123456789abcdef"));
    }

    #[test]
    fn device_id_is_persisted_and_reused() {
        let dir = std::env::temp_dir().join(format!("d48-identity-{}", create_device_id()));
        let first = load_or_create_device_id(&dir);
        let second = load_or_create_device_id(&dir);
        assert_eq!(first, second);
        assert!(device_file_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
