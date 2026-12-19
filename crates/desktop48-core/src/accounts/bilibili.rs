//! B 站登录 Cookie 的本机保存与有效性校验。
//!
//! Cookie 优先写入系统钥匙串（macOS Keychain / Windows Credential Manager /
//! Linux Secret Service），系统钥匙串不可用时才降级为 0600 权限明文保存在应用
//! 私有数据目录的 `bilibili-cookie.json` 中（`encrypted=false` 告知界面）；
//! 校验直接请求 B 站官方 `nav` 接口，不经过 48 网关。任何日志/错误都不回显 Cookie。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::vault::{KEYRING_SERVICE, KeyringVault, SecretVault};
use crate::fsutil::atomic_temp_path;

const COOKIE_FILE_NAME: &str = "bilibili-cookie.json";
const COOKIE_VAULT_ACCOUNT: &str = "bilibili-live-cookie";
const NAV_URL: &str = "https://api.bilibili.com/x/web-interface/nav";
const BUVID_SPI_URL: &str = "https://api.bilibili.com/x/frontend/finger/spi";
const MAX_COOKIE_LENGTH: usize = 16384;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const BUVID_TIMEOUT: Duration = Duration::from_secs(5);
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERER: &str = "https://live.bilibili.com/";
const ACCEPT: &str = "application/json, text/plain, */*";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliCookieStatus {
    pub configured: bool,
    pub encrypted: bool,
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliCookieValidation {
    /// "valid" | "invalid" | "error"
    pub state: String,
    pub user_id: Option<u64>,
    pub user_name: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredCookieFile {
    version: u8,
    encrypted: bool,
    cookie: String,
    updated_at: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn cookie_path(data_dir: &Path) -> PathBuf {
    data_dir.join(COOKIE_FILE_NAME)
}

fn read_cookie_file(data_dir: &Path) -> Option<StoredCookieFile> {
    let raw = fs::read_to_string(cookie_path(data_dir)).ok()?;
    serde_json::from_str::<StoredCookieFile>(&raw).ok()
}

fn write_cookie_file(data_dir: &Path, file: &StoredCookieFile) -> Result<(), String> {
    let path = cookie_path(data_dir);
    let temp = atomic_temp_path(&path, "bilibili-cookie");
    let bytes = serde_json::to_vec_pretty(file)
        .map_err(|error| format!("序列化 B 站 Cookie 失败：{error}"))?;
    fs::write(&temp, bytes).map_err(|error| format!("写入 B 站 Cookie 失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temp, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("设置 B 站 Cookie 权限失败：{error}"))?;
    }
    fs::rename(&temp, &path).map_err(|error| format!("保存 B 站 Cookie 失败：{error}"))
}

fn status_from_record(record: &StoredCookieFile) -> BilibiliCookieStatus {
    if record.encrypted || !record.cookie.trim().is_empty() {
        BilibiliCookieStatus {
            configured: true,
            encrypted: record.encrypted,
            updated_at: Some(record.updated_at),
        }
    } else {
        BilibiliCookieStatus::default()
    }
}

/// 读取 Cookie 记录；若发现旧的明文记录，先在钥匙串可用时迁入钥匙串并清掉明文。
fn resolve_cookie_record(data_dir: &Path, vault: &dyn SecretVault) -> Option<StoredCookieFile> {
    let record = read_cookie_file(data_dir)?;
    if record.encrypted || record.cookie.trim().is_empty() {
        return Some(record);
    }
    match vault.save(COOKIE_VAULT_ACCOUNT, &record.cookie) {
        Ok(()) => {
            let migrated = StoredCookieFile {
                version: record.version.max(1),
                encrypted: true,
                cookie: String::new(),
                updated_at: record.updated_at,
            };
            match write_cookie_file(data_dir, &migrated) {
                Ok(()) => Some(migrated),
                Err(error) => {
                    crate::app_log_line!(
                        "[desktop48] 明文 B 站 Cookie 已写入系统钥匙串，但更新记录文件失败：{error}"
                    );
                    Some(record)
                }
            }
        }
        Err(error) => {
            crate::app_log_line!(
                "[desktop48] 明文 B 站 Cookie 迁入系统钥匙串失败，继续使用明文：{error}"
            );
            Some(record)
        }
    }
}

/// 当前 B 站 Cookie 状态（不含 Cookie 本身）。
pub fn cookie_status(data_dir: &Path) -> BilibiliCookieStatus {
    let vault = KeyringVault::new(KEYRING_SERVICE);
    cookie_status_with_vault(data_dir, &vault)
}

pub fn cookie_status_with_vault(data_dir: &Path, vault: &dyn SecretVault) -> BilibiliCookieStatus {
    resolve_cookie_record(data_dir, vault)
        .map(|record| status_from_record(&record))
        .unwrap_or_default()
}

pub fn get_cookie(data_dir: &Path) -> Option<String> {
    let vault = KeyringVault::new(KEYRING_SERVICE);
    get_cookie_with_vault(data_dir, &vault)
}

pub fn get_cookie_with_vault(data_dir: &Path, vault: &dyn SecretVault) -> Option<String> {
    let record = resolve_cookie_record(data_dir, vault)?;
    if !record.encrypted {
        return (!record.cookie.trim().is_empty()).then_some(record.cookie);
    }
    match vault.load(COOKIE_VAULT_ACCOUNT) {
        Ok(Some(cookie)) if !cookie.trim().is_empty() => Some(cookie),
        Ok(_) => {
            crate::app_log_line!("[desktop48] 系统钥匙串中没有找到已保存的 B 站 Cookie");
            None
        }
        Err(error) => {
            crate::app_log_line!("[desktop48] 读取系统钥匙串中的 B 站 Cookie 失败：{error}");
            None
        }
    }
}

/// 保存归一化后的 Cookie（同名键后者覆盖前者）。
pub fn save_cookie(data_dir: &Path, raw: &str) -> Result<BilibiliCookieStatus, String> {
    let vault = KeyringVault::new(KEYRING_SERVICE);
    save_cookie_with_vault(data_dir, raw, &vault)
}

pub fn save_cookie_with_vault(
    data_dir: &Path,
    raw: &str,
    vault: &dyn SecretVault,
) -> Result<BilibiliCookieStatus, String> {
    let cookie = normalize_bilibili_cookie(raw)?;
    let (stored_cookie, encrypted) = match vault.save(COOKIE_VAULT_ACCOUNT, &cookie) {
        Ok(()) => (String::new(), true),
        Err(error) => {
            crate::app_log_line!(
                "[desktop48] 系统钥匙串不可用，B 站 Cookie 降级为明文保存：{error}"
            );
            let _ = vault.delete(COOKIE_VAULT_ACCOUNT);
            (cookie, false)
        }
    };
    let record = StoredCookieFile {
        version: 1,
        encrypted,
        cookie: stored_cookie,
        updated_at: now_ms(),
    };
    write_cookie_file(data_dir, &record)?;
    Ok(status_from_record(&record))
}

pub fn clear_cookie(data_dir: &Path) -> Result<BilibiliCookieStatus, String> {
    let vault = KeyringVault::new(KEYRING_SERVICE);
    clear_cookie_with_vault(data_dir, &vault)
}

pub fn clear_cookie_with_vault(
    data_dir: &Path,
    vault: &dyn SecretVault,
) -> Result<BilibiliCookieStatus, String> {
    let path = cookie_path(data_dir);
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("清除 B 站 Cookie 失败：{error}")),
    }
    if let Err(error) = vault.delete(COOKIE_VAULT_ACCOUNT) {
        crate::app_log_line!("[desktop48] 清除系统钥匙串中的 B 站 Cookie 失败：{error}");
    }
    Ok(BilibiliCookieStatus::default())
}

fn has_control_char(value: &str) -> bool {
    value
        .chars()
        .any(|ch| (ch as u32) < 0x20 || (ch as u32) == 0x7F)
}

/// 归一化 B 站 Cookie：去 `Cookie:` 前缀、折叠换行、键值校验并去重（后者覆盖前者）。
/// 必须含非空 SESSDATA；错误信息不回显 Cookie 内容。
pub fn normalize_bilibili_cookie(raw: &str) -> Result<String, String> {
    let mut stripped = raw.trim().to_string();
    let lower = stripped.to_ascii_lowercase();
    if lower.starts_with("cookie") {
        let rest = &stripped["cookie".len()..];
        let rest = rest.trim_start();
        if let Some(rest) = rest.strip_prefix(':') {
            stripped = rest.trim_start().to_string();
        }
    }
    let mut folded = String::with_capacity(stripped.len());
    let mut in_newline = false;
    for ch in stripped.chars() {
        if ch == '\r' || ch == '\n' {
            if !in_newline {
                folded.push_str("; ");
                in_newline = true;
            }
        } else {
            in_newline = false;
            folded.push(ch);
        }
    }
    let folded = folded.trim();
    if folded.is_empty() {
        return Err("请粘贴 B 站 Cookie".to_string());
    }
    if has_control_char(folded) {
        return Err("Cookie 含有非法控制字符".to_string());
    }
    if folded.chars().count() > MAX_COOKIE_LENGTH {
        return Err("Cookie 长度超出限制".to_string());
    }
    let mut pairs: BTreeMap<String, String> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    for part in folded.split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let Some(index) = part.find('=') else {
            return Err("Cookie 格式不正确，请粘贴完整的 B 站 Cookie".to_string());
        };
        if index == 0 {
            return Err("Cookie 格式不正确，请粘贴完整的 B 站 Cookie".to_string());
        }
        let name = part[..index].trim();
        let value = &part[index + 1..];
        if name.is_empty()
            || !name.chars().all(|ch| {
                ch.is_ascii_alphanumeric()
                    || matches!(
                        ch,
                        '_' | '#' | '$' | '%' | '+' | '.' | '^' | '|' | '~' | '-'
                    )
            })
        {
            return Err("Cookie 名称格式不正确".to_string());
        }
        if has_control_char(value) {
            return Err("Cookie 含有非法控制字符".to_string());
        }
        if !pairs.contains_key(name) {
            order.push(name.to_string());
        }
        pairs.insert(name.to_string(), value.to_string());
    }
    if pairs
        .get("SESSDATA")
        .is_none_or(|value| value.trim().is_empty())
    {
        return Err("Cookie 缺少 SESSDATA，请保存完整的 B 站登录 Cookie".to_string());
    }
    let normalized = order
        .iter()
        .filter_map(|name| pairs.get(name).map(|value| format!("{name}={value}")))
        .collect::<Vec<_>>()
        .join("; ");
    Ok(normalized)
}

fn cookie_has_buvid3(cookie: &str) -> bool {
    cookie.split(';').any(|part| {
        let piece = part.trim();
        piece.find('=').is_some_and(|index| {
            piece[..index].trim().eq_ignore_ascii_case("buvid3") && !piece[index + 1..].is_empty()
        })
    })
}

fn append_buvid_to_cookie(cookie: &str, buvid: &str) -> String {
    let trimmed = cookie.trim().trim_end_matches(';');
    if buvid.is_empty() || cookie_has_buvid3(trimmed) {
        return trimmed.to_string();
    }
    if trimmed.is_empty() {
        format!("buvid3={buvid}")
    } else {
        format!("{trimmed}; buvid3={buvid}")
    }
}

fn create_fallback_buvid() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02X}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

async fn fetch_buvid(client: &reqwest::Client) -> String {
    let request = client
        .get(BUVID_SPI_URL)
        .header("user-agent", USER_AGENT)
        .header("referer", REFERER)
        .header("accept", ACCEPT);
    let response = tokio::time::timeout(BUVID_TIMEOUT, async {
        let response = request.send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        response.json::<Value>().await.ok()
    })
    .await
    .ok()
    .flatten();
    response
        .as_ref()
        .and_then(|body| body.get("data"))
        .and_then(|data| data.get("b_3"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(create_fallback_buvid)
}

fn error_validation(message: String) -> BilibiliCookieValidation {
    BilibiliCookieValidation {
        state: "error".to_string(),
        message,
        ..Default::default()
    }
}

fn invalid_validation(message: String) -> BilibiliCookieValidation {
    BilibiliCookieValidation {
        state: "invalid".to_string(),
        message,
        ..Default::default()
    }
}

fn parse_mid(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

/// 向 B 站 `nav` 接口校验 Cookie 是否仍有效（附带账号昵称与 UID）。
pub async fn validate_cookie(cookie: &str) -> BilibiliCookieValidation {
    let normalized = match normalize_bilibili_cookie(cookie) {
        Ok(cookie) => cookie,
        Err(message) => return invalid_validation(message),
    };
    let client = match crate::net::new_bilibili_client() {
        Ok(client) => client,
        Err(message) => return error_validation(message),
    };
    let with_buvid = if cookie_has_buvid3(&normalized) {
        normalized
    } else {
        let buvid = fetch_buvid(&client).await;
        append_buvid_to_cookie(&normalized, &buvid)
    };
    let request = client
        .get(NAV_URL)
        .header("user-agent", USER_AGENT)
        .header("referer", REFERER)
        .header("accept", ACCEPT)
        .header("cookie", with_buvid);
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let response = request.send().await?;
        let status = response.status().as_u16();
        let text = response.text().await?;
        Ok::<(u16, String), reqwest::Error>((status, text))
    })
    .await;
    let (status, body_text) = match result {
        Ok(Ok(value)) => value,
        Ok(Err(_)) | Err(_) => {
            return error_validation("无法连接 B 站校验接口，请检查网络后重试".to_string());
        }
    };
    if status == 412 {
        return error_validation("B 站接口触发风控，请稍后重试".to_string());
    }
    if !(200..300).contains(&status) {
        return error_validation(format!("B 站接口异常（HTTP {status}）"));
    }
    let Ok(body) = serde_json::from_str::<Value>(&body_text) else {
        return error_validation("无法连接 B 站校验接口，请检查网络后重试".to_string());
    };
    let code = body.get("code").and_then(Value::as_i64);
    let data = body.get("data");
    if code == Some(0)
        && data
            .and_then(|data| data.get("isLogin"))
            .and_then(Value::as_bool)
            == Some(true)
    {
        let user_name = data
            .and_then(|data| data.get("uname"))
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let user_id = data
            .and_then(|data| data.get("mid"))
            .and_then(|value| parse_mid(Some(value)));
        return BilibiliCookieValidation {
            state: "valid".to_string(),
            user_id,
            user_name,
            message: "Cookie 有效".to_string(),
        };
    }
    if code == Some(-101)
        || data
            .and_then(|data| data.get("isLogin"))
            .and_then(Value::as_bool)
            == Some(false)
    {
        return invalid_validation("Cookie 已失效或登录信息不完整，请重新登录".to_string());
    }
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.is_empty())
        .map(|message| format!("Cookie 校验失败：{message}"))
        .unwrap_or_else(|| "Cookie 校验失败".to_string());
    invalid_validation(message)
}

/// 校验已保存的 Cookie（未保存时返回 error 状态）。
pub async fn validate_saved_cookie(data_dir: &Path) -> BilibiliCookieValidation {
    match get_cookie(data_dir) {
        Some(cookie) => validate_cookie(&cookie).await,
        None => error_validation("尚未保存 B 站 Cookie".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::vault::{EmptyVault, FailingVault, MemoryVault};

    fn test_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("desktop48-bilibili-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn normalizes_cookie_and_requires_sessdata() {
        let normalized = normalize_bilibili_cookie(
            "Cookie: SESSDATA=abc%2C123; bili_jct=token\r\nDedeUserID=42; SESSDATA=override",
        )
        .unwrap();
        assert_eq!(
            normalized,
            "SESSDATA=override; bili_jct=token; DedeUserID=42"
        );
        assert!(
            normalize_bilibili_cookie("   ")
                .unwrap_err()
                .contains("请粘贴")
        );
        assert!(
            normalize_bilibili_cookie("bili_jct=token")
                .unwrap_err()
                .contains("SESSDATA")
        );
        assert!(
            normalize_bilibili_cookie("SESSDATA=abc; bad name=1")
                .unwrap_err()
                .contains("名称格式")
        );
        assert!(normalize_bilibili_cookie("SESSDATA=abc; broken").is_err());
    }

    #[test]
    fn cookie_lifecycle_round_trips_through_keyring() {
        let dir = test_dir("keyring");
        let vault = MemoryVault::default();
        assert!(!cookie_status_with_vault(&dir, &vault).configured);
        let status = save_cookie_with_vault(&dir, "SESSDATA=abc; bili_jct=xyz", &vault).unwrap();
        assert!(status.configured);
        assert!(status.encrypted);
        assert_eq!(
            vault.secret(COOKIE_VAULT_ACCOUNT).as_deref(),
            Some("SESSDATA=abc; bili_jct=xyz")
        );
        let record = read_cookie_file(&dir).unwrap();
        assert!(record.encrypted);
        assert!(record.cookie.is_empty());
        assert!(cookie_status_with_vault(&dir, &vault).encrypted);
        assert_eq!(
            get_cookie_with_vault(&dir, &vault).unwrap(),
            "SESSDATA=abc; bili_jct=xyz"
        );
        assert!(!clear_cookie_with_vault(&dir, &vault).unwrap().configured);
        assert!(get_cookie_with_vault(&dir, &vault).is_none());
        assert!(!vault.contains(COOKIE_VAULT_ACCOUNT));
        assert!(!cookie_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_plaintext_when_keyring_fails() {
        let dir = test_dir("fallback");
        let vault = FailingVault;
        let status = save_cookie_with_vault(&dir, "SESSDATA=abc; bili_jct=xyz", &vault).unwrap();
        assert!(status.configured);
        assert!(!status.encrypted);
        assert_eq!(
            get_cookie_with_vault(&dir, &vault).unwrap(),
            "SESSDATA=abc; bili_jct=xyz"
        );
        let record = read_cookie_file(&dir).unwrap();
        assert!(!record.encrypted);
        assert_eq!(record.cookie, "SESSDATA=abc; bili_jct=xyz");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_plaintext_cookie_to_keyring() {
        let dir = test_dir("migrate");
        let vault = MemoryVault::default();
        write_cookie_file(
            &dir,
            &StoredCookieFile {
                version: 1,
                encrypted: false,
                cookie: "SESSDATA=legacy".to_string(),
                updated_at: 123,
            },
        )
        .unwrap();
        assert_eq!(
            get_cookie_with_vault(&dir, &vault).unwrap(),
            "SESSDATA=legacy"
        );
        let record = read_cookie_file(&dir).unwrap();
        assert!(record.encrypted);
        assert!(record.cookie.is_empty());
        assert_eq!(record.updated_at, 123);
        assert_eq!(
            vault.secret(COOKIE_VAULT_ACCOUNT).as_deref(),
            Some("SESSDATA=legacy")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_keyring_cookie_reads_none_but_keeps_encrypted_status() {
        let dir = test_dir("missing");
        let vault = EmptyVault;
        write_cookie_file(
            &dir,
            &StoredCookieFile {
                version: 1,
                encrypted: true,
                cookie: String::new(),
                updated_at: 456,
            },
        )
        .unwrap();
        assert!(get_cookie_with_vault(&dir, &vault).is_none());
        let status = cookie_status_with_vault(&dir, &vault);
        assert!(status.configured);
        assert!(status.encrypted);
        assert_eq!(status.updated_at, Some(456));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_buvid_only_when_missing() {
        assert!(cookie_has_buvid3("SESSDATA=a; buvid3=BUVID"));
        assert!(!cookie_has_buvid3("SESSDATA=a; buvid3="));
        assert_eq!(
            append_buvid_to_cookie("SESSDATA=a", "BUVID"),
            "SESSDATA=a; buvid3=BUVID"
        );
        assert_eq!(
            append_buvid_to_cookie("SESSDATA=a; buvid3=BUVID", "OTHER"),
            "SESSDATA=a; buvid3=BUVID"
        );
    }
}
