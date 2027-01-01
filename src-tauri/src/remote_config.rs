//! 远程配置（紧急开关）：拉取、本地缓存、定时刷新与广播。
//!
//! 与 Electron 版 `src/main/remote-config.ts` / `src/common/remote-config.ts` 同语义：
//! 拉不到、解析失败、版本不认识或已过期一律回退默认（全部展示），远端只能显式关闭；
//! 渲染层经 `getRemoteConfig` 取当前快照，并订阅 `remoteConfigChanged` 变更广播。

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

/// 产品主页 Worker 的远程配置路由（见 desktop48-site 仓库的 /api/remote-config）。
pub const REMOTE_CONFIG_URL: &str = "https://48.v2ing.com/api/remote-config";
/// 单次拉取超时（不阻塞启动，失败保留缓存/回退默认）。
pub const REMOTE_CONFIG_TIMEOUT: Duration = Duration::from_secs(5);
/// 运行期间的刷新周期：紧急开关在该周期内生效。
pub const REMOTE_CONFIG_REFRESH_MS: u64 = 5 * 60 * 1000;
/// 未配置 expiresAt 时的本地缓存最大信任时长。
pub const REMOTE_CONFIG_MAX_STALE_MS: u64 = 24 * 60 * 60 * 1000;

const REMOTE_CONFIG_VERSION: f64 = 1.0;
const REASON_MAX_CHARS: usize = 120;
const CACHE_FILE_NAME: &str = "remote-config.json";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTabs {
    pub albums: bool,
    pub videos: bool,
    pub site: bool,
}

impl MediaTabs {
    fn all_enabled() -> Self {
        Self {
            albums: true,
            videos: true,
            site: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteMediaEntryConfig {
    pub visible: bool,
    pub reason: String,
    pub tabs: MediaTabs,
}

impl RemoteMediaEntryConfig {
    fn default_entry() -> Self {
        Self {
            visible: true,
            reason: String::new(),
            tabs: MediaTabs::all_enabled(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RemoteConfigEntries {
    pub media: RemoteMediaEntryConfig,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    pub entries: RemoteConfigEntries,
}

impl RemoteConfig {
    #[cfg(test)]
    fn default_config() -> Self {
        Self {
            version: 1,
            expires_at: None,
            entries: RemoteConfigEntries {
                media: RemoteMediaEntryConfig::default_entry(),
            },
        }
    }
}

/// 渲染层与主进程之间传递的快照：config 为 null 表示当前没有生效配置（默认展示）。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfigSnapshot {
    pub config: Option<RemoteConfig>,
    pub fetched_at: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_date_ms(text: &str) -> Option<u64> {
    let millis = if let Ok(datetime) = chrono::DateTime::parse_from_rfc3339(text) {
        datetime.timestamp_millis()
    } else if let Ok(datetime) = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S") {
        datetime.and_utc().timestamp_millis()
    } else if let Ok(date) = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis()
    } else {
        return None;
    };
    (millis > 0).then_some(millis as u64)
}

/// `None` / `null` / 空串表示未配置；数字按 epoch ms；字符串按日期解析（解析失败即整份配置无效）。
fn parse_expires_at(value: Option<&Value>) -> Result<Option<u64>, ()> {
    let Some(value) = value else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(None),
        Value::Number(number) => {
            let millis = number.as_f64().ok_or(())?;
            if millis.is_finite() && millis > 0.0 {
                Ok(Some(millis as u64))
            } else {
                Err(())
            }
        }
        Value::String(text) => {
            if text.is_empty() {
                return Ok(None);
            }
            parse_date_ms(text).map(Some).ok_or(())
        }
        _ => Err(()),
    }
}

fn parse_media_entry(value: Option<&Value>) -> Result<RemoteMediaEntryConfig, ()> {
    let Some(value) = value else {
        return Ok(RemoteMediaEntryConfig::default_entry());
    };
    if value.is_null() {
        return Ok(RemoteMediaEntryConfig::default_entry());
    }
    let object = value.as_object().ok_or(())?;
    let visible = match object.get("visible") {
        None => true,
        Some(flag) => flag.as_bool().ok_or(())?,
    };
    let reason = match object.get("reason") {
        None => String::new(),
        Some(reason) => {
            let text = reason.as_str().ok_or(())?;
            text.trim().chars().take(REASON_MAX_CHARS).collect()
        }
    };
    let mut tabs = MediaTabs::all_enabled();
    if let Some(tabs_value) = object.get("tabs") {
        let tabs_object = tabs_value.as_object().ok_or(())?;
        if let Some(flag) = tabs_object.get("albums") {
            tabs.albums = flag.as_bool().ok_or(())?;
        }
        if let Some(flag) = tabs_object.get("videos") {
            tabs.videos = flag.as_bool().ok_or(())?;
        }
        if let Some(flag) = tabs_object.get("site") {
            tabs.site = flag.as_bool().ok_or(())?;
        }
    }
    Ok(RemoteMediaEntryConfig {
        visible,
        reason,
        tabs,
    })
}

/// 解析远端 JSON。任何字段类型不对或版本不认识都返回 None，由调用方按「未配置」处理。
/// 未知字段与未知 entry 一律忽略，便于服务端以后加开关而旧客户端不受影响。
pub fn parse_remote_config(raw: &Value) -> Option<RemoteConfig> {
    let object = raw.as_object()?;
    if object.get("version").and_then(Value::as_f64) != Some(REMOTE_CONFIG_VERSION) {
        return None;
    }
    let expires_at = parse_expires_at(object.get("expiresAt")).ok()?;
    let media = match object.get("entries") {
        None | Some(Value::Null) => RemoteMediaEntryConfig::default_entry(),
        Some(entries) => {
            let entries = entries.as_object()?;
            parse_media_entry(entries.get("media")).ok()?
        }
    };
    Some(RemoteConfig {
        version: 1,
        expires_at,
        entries: RemoteConfigEntries { media },
    })
}

/// 落盘缓存校验：fetchedAt 必须是正数，config 必须是合法配置。
fn parse_cache_file(raw: &Value) -> Option<(RemoteConfig, u64)> {
    let object = raw.as_object()?;
    let fetched_at = match object.get("fetchedAt")? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.parse::<f64>().ok()?,
        _ => return None,
    };
    if !fetched_at.is_finite() || fetched_at <= 0.0 {
        return None;
    }
    let config = parse_remote_config(object.get("config")?)?;
    Some((config, fetched_at as u64))
}

pub fn is_remote_config_expired(config: &RemoteConfig, fetched_at: u64, now: u64) -> bool {
    if fetched_at == 0 {
        return true;
    }
    if let Some(expires_at) = config.expires_at {
        return now >= expires_at;
    }
    now.saturating_sub(fetched_at) >= REMOTE_CONFIG_MAX_STALE_MS
}

#[derive(Default)]
struct RawState {
    config: Option<RemoteConfig>,
    fetched_at: u64,
}

fn active_snapshot(state: &RawState, now: u64) -> RemoteConfigSnapshot {
    match &state.config {
        Some(config) if !is_remote_config_expired(config, state.fetched_at, now) => {
            RemoteConfigSnapshot {
                config: Some(config.clone()),
                fetched_at: state.fetched_at,
            }
        }
        _ => RemoteConfigSnapshot::default(),
    }
}

/// 远程配置的内存状态 + 本地缓存文件。
pub struct RemoteConfigStore {
    path: PathBuf,
    state: Mutex<RawState>,
}

impl RemoteConfigStore {
    /// 同步读盘缓存；坏文件或过期配置留给 [`Self::snapshot`] 判定，不阻塞启动。
    pub fn load(data_dir: &std::path::Path) -> Self {
        let path = data_dir.join(CACHE_FILE_NAME);
        let state = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| parse_cache_file(&value))
            .map(|(config, fetched_at)| RawState {
                config: Some(config),
                fetched_at,
            })
            .unwrap_or_default();
        Self {
            path,
            state: Mutex::new(state),
        }
    }

    fn lock(&self) -> MutexGuard<'_, RawState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 当前生效快照：过期或无配置时返回空快照（渲染层据此回退默认全部展示）。
    pub fn snapshot(&self) -> RemoteConfigSnapshot {
        let state = self.lock();
        active_snapshot(&state, now_ms())
    }

    /// 下一次刷新/过期广播的等待时长。
    pub fn next_delay_ms(&self) -> u64 {
        let state = self.lock();
        let Some(config) = &state.config else {
            return REMOTE_CONFIG_REFRESH_MS;
        };
        let expiry = config
            .expires_at
            .unwrap_or_else(|| state.fetched_at.saturating_add(REMOTE_CONFIG_MAX_STALE_MS));
        let now = now_ms();
        if expiry <= now {
            return REMOTE_CONFIG_REFRESH_MS;
        }
        // 到期后多等 1s 再触发，确保 active snapshot 已判定为过期并广播默认配置
        expiry
            .saturating_sub(now)
            .saturating_add(1000)
            .min(REMOTE_CONFIG_REFRESH_MS)
    }

    /// 落地一次拉取结果：成功则更新内存与缓存，格式非法则清掉旧缓存并 fail-open。
    pub fn apply_fetch(&self, result: Result<Value, String>) -> RemoteConfigSnapshot {
        let raw = match result {
            Ok(raw) => raw,
            Err(error) => {
                crate::app_log::log_line(&format!(
                    "[remote-config] 拉取失败，保留未过期的本地缓存：{error}"
                ));
                return self.snapshot();
            }
        };
        let Some(config) = parse_remote_config(&raw) else {
            crate::app_log::log_line("[remote-config] 远端配置格式无效，回退默认展示");
            let _ = std::fs::remove_file(&self.path);
            {
                let mut state = self.lock();
                *state = RawState::default();
            }
            return RemoteConfigSnapshot::default();
        };
        let fetched_at = now_ms();
        if is_remote_config_expired(&config, fetched_at, fetched_at) {
            let _ = std::fs::remove_file(&self.path);
            {
                let mut state = self.lock();
                *state = RawState::default();
            }
            return RemoteConfigSnapshot::default();
        }
        let snapshot = RemoteConfigSnapshot {
            config: Some(config.clone()),
            fetched_at,
        };
        {
            let mut state = self.lock();
            state.config = Some(config);
            state.fetched_at = fetched_at;
        }
        self.write_cache(&snapshot);
        snapshot
    }

    fn write_cache(&self, snapshot: &RemoteConfigSnapshot) {
        let Some(config) = &snapshot.config else {
            return;
        };
        let cache = serde_json::json!({
            "fetchedAt": snapshot.fetched_at,
            "config": config,
        });
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match serde_json::to_vec(&cache)
            .map_err(|error| error.to_string())
            .and_then(|bytes| std::fs::write(&self.path, bytes).map_err(|error| error.to_string()))
        {
            Ok(()) => {}
            Err(error) => {
                crate::app_log::log_line(&format!("[remote-config] 写入本地缓存失败：{error}"));
            }
        }
    }
}

async fn fetch_remote_config(client: &reqwest::Client) -> Result<Value, String> {
    let response = client
        .get(REMOTE_CONFIG_URL)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|error| format!("HTTP 请求失败: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("解析响应失败: {error}"))
}

/// 启动后台拉取：立即刷新一次，之后按刷新周期或最近过期时间定时刷新并广播。
pub fn spawn_refresh_loop(app: AppHandle, store: Arc<RemoteConfigStore>) {
    tauri::async_runtime::spawn(async move {
        let client = match reqwest::Client::builder()
            .timeout(REMOTE_CONFIG_TIMEOUT)
            .user_agent(format!("Desktop48/{}", env!("CARGO_PKG_VERSION")))
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                crate::app_log::log_line(&format!(
                    "[remote-config] HTTP 客户端初始化失败：{error}"
                ));
                return;
            }
        };
        let mut last_config = store.snapshot().config;
        loop {
            let result = fetch_remote_config(&client).await;
            let snapshot = store.apply_fetch(result);
            if snapshot.config != last_config {
                last_config = snapshot.config.clone();
                let _ = app.emit("remoteConfigChanged", &snapshot);
            }
            tokio::time::sleep(Duration::from_millis(store.next_delay_ms())).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_temp::TempDir;
    use serde_json::json;

    #[test]
    fn parse_defaults_enable_everything() {
        let config = parse_remote_config(&json!({ "version": 1, "entries": {} })).unwrap();
        assert_eq!(config, RemoteConfig::default_config());
        assert_eq!(
            active_snapshot(
                &RawState {
                    config: Some(config),
                    fetched_at: 1_000,
                },
                1_000,
            )
            .config
            .unwrap()
            .entries
            .media,
            RemoteMediaEntryConfig {
                visible: true,
                reason: String::new(),
                tabs: MediaTabs::all_enabled(),
            }
        );
    }

    #[test]
    fn parse_full_config_and_ignore_unknown_fields() {
        let config = parse_remote_config(&json!({
            "version": 1,
            "expiresAt": 1_800_000_000_000u64,
            "futureField": true,
            "entries": {
                "media": {
                    "visible": false,
                    "reason": "  临时维护  ",
                    "unknown": 1,
                    "tabs": { "albums": true, "videos": false, "other": false }
                },
                "unknownEntry": { "visible": false }
            }
        }))
        .unwrap();
        assert_eq!(config.expires_at, Some(1_800_000_000_000));
        assert_eq!(
            config.entries.media,
            RemoteMediaEntryConfig {
                visible: false,
                reason: "临时维护".to_string(),
                tabs: MediaTabs {
                    albums: true,
                    videos: false,
                    site: true,
                },
            }
        );
    }

    #[test]
    fn parse_rejects_invalid_version_or_field_types() {
        assert!(parse_remote_config(&json!(null)).is_none());
        assert!(parse_remote_config(&json!([])).is_none());
        assert!(parse_remote_config(&json!({ "version": 2, "entries": {} })).is_none());
        assert!(
            parse_remote_config(
                &json!({ "version": 1, "entries": { "media": { "visible": "false" } } })
            )
            .is_none()
        );
        assert!(
            parse_remote_config(
                &json!({ "version": 1, "entries": { "media": { "tabs": { "albums": 1 } } } })
            )
            .is_none()
        );
        assert!(
            parse_remote_config(&json!({ "version": 1, "expiresAt": "not-date", "entries": {} }))
                .is_none()
        );
        assert!(parse_remote_config(&json!({ "version": 1, "entries": "oops" })).is_none());
    }

    #[test]
    fn parse_iso_expiry_and_truncate_reason() {
        let config = parse_remote_config(&json!({
            "version": 1,
            "expiresAt": "2026-12-31T00:00:00.000Z",
            "entries": { "media": { "reason": "a".repeat(200) } }
        }))
        .unwrap();
        assert_eq!(config.expires_at, parse_date_ms("2026-12-31T00:00:00.000Z"));
        assert_eq!(config.entries.media.reason.chars().count(), 120);
    }

    #[test]
    fn expiry_falls_back_to_default() {
        let now = 1_800_000_000_000u64;
        let config = RemoteConfig {
            version: 1,
            expires_at: Some(now + 1_000),
            entries: RemoteConfigEntries {
                media: RemoteMediaEntryConfig {
                    visible: false,
                    reason: String::new(),
                    tabs: MediaTabs::all_enabled(),
                },
            },
        };
        assert!(!is_remote_config_expired(&config, now, now));
        assert!(is_remote_config_expired(&config, now, now + 1_000));
        let state = RawState {
            config: Some(config),
            fetched_at: now,
        };
        assert!(active_snapshot(&state, now + 1_000).config.is_none());

        let no_expiry = RemoteConfig {
            expires_at: None,
            ..state.config.clone().unwrap()
        };
        assert!(!is_remote_config_expired(
            &no_expiry,
            now,
            now + REMOTE_CONFIG_MAX_STALE_MS - 1
        ));
        assert!(is_remote_config_expired(
            &no_expiry,
            now,
            now + REMOTE_CONFIG_MAX_STALE_MS
        ));
    }

    #[test]
    fn parse_cache_checks_fetched_at_and_config() {
        let config = json!({ "version": 1, "entries": {} });
        assert!(parse_cache_file(&json!({ "fetchedAt": 100, "config": config })).is_some());
        assert!(parse_cache_file(&json!({ "fetchedAt": 0, "config": config })).is_none());
        assert!(
            parse_cache_file(&json!({ "fetchedAt": 100, "config": { "version": 2 } })).is_none()
        );
        assert!(parse_cache_file(&json!("oops")).is_none());
    }

    #[test]
    fn store_persists_valid_config_and_clears_invalid_refresh() {
        let dir = TempDir::new("remote-config");
        let store = RemoteConfigStore::load(&dir);
        assert_eq!(store.snapshot(), RemoteConfigSnapshot::default());

        let snapshot = store.apply_fetch(Ok(json!({
            "version": 1,
            "entries": { "media": { "visible": false, "tabs": { "videos": false } } }
        })));
        let config = snapshot.config.expect("有效配置应生效");
        assert!(!config.entries.media.visible);
        assert!(!config.entries.media.tabs.videos);
        assert!(dir.join(CACHE_FILE_NAME).exists());

        let reloaded = RemoteConfigStore::load(&dir);
        assert!(!reloaded.snapshot().config.unwrap().entries.media.visible);

        let invalid = reloaded.apply_fetch(Ok(json!({ "version": 99, "entries": {} })));
        assert_eq!(invalid, RemoteConfigSnapshot::default());
        assert!(!dir.join(CACHE_FILE_NAME).exists());

        let expired = reloaded.apply_fetch(Ok(json!({
            "version": 1,
            "expiresAt": 1_000,
            "entries": { "media": { "visible": false } }
        })));
        assert_eq!(expired, RemoteConfigSnapshot::default());
        assert!(!dir.join(CACHE_FILE_NAME).exists());
    }
}
