//! B 站直播登录 Cookie、关注开播列表与 CDN 拉流地址解析（对照 Electron `main/bilibili/*`）。
//!
//! Cookie 只存在本机：优先写入系统钥匙串（相当于 Electron safeStorage 加密），不可用时
//! 明文降级到 `bilibili-cookie.json` 并把 `encrypted=false` 告知界面；任何日志/错误都不
//! 回显 Cookie 内容，渲染层只拿到脱敏状态。关注列表与 playurl 缓存均在 Cookie 变更时清空。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;

fn log_line(message: &str) {
    crate::app_log::log_line(message);
}
use super::vault::SecretVault;
use crate::net::is_allowed_bilibili_media_url;

const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERER: &str = "https://live.bilibili.com/";
const ACCEPT: &str = "application/json, text/plain, */*";

const NAV_URL: &str = "https://api.bilibili.com/x/web-interface/nav";
const ROOM_INFO_URL: &str = "https://api.live.bilibili.com/room/v1/Room/get_info";
const PLAY_INFO_URL: &str = "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo";
const FOLLOW_LIST_URL: &str = "https://api.live.bilibili.com/xlive/web-ucenter/user/following";
const BUVID_SPI_URL: &str = "https://api.bilibili.com/x/frontend/finger/spi";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const COOKIE_FILE_NAME: &str = "bilibili-cookie.json";
const COOKIE_VAULT_ACCOUNT: &str = "bilibili-live-cookie";
const MAX_COOKIE_LENGTH: usize = 16_384;
const VALIDATION_OK_TTL: Duration = Duration::from_secs(60);
const VALIDATION_ERROR_TTL: Duration = Duration::from_secs(10);
const FOLLOW_CACHE_TTL: Duration = Duration::from_secs(60);
const FOLLOW_FORCE_COOLDOWN: Duration = Duration::from_secs(15);
/// 接口 page_size 上限 1-10（实测与文档一致）
const FOLLOW_PAGE_SIZE: u32 = 10;
/// 最多翻多少页，防止关注数异常大时产生请求风暴（200 个关注）
const MAX_FOLLOW_PAGES: u32 = 20;
/// 首屏拿到 totalPage 后，其余页并发拉取；限制并发避免触发关注接口风控
const FOLLOW_PAGE_CONCURRENCY: usize = 4;
const BUVID_CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const BUVID_TIMEOUT: Duration = Duration::from_secs(5);
const STREAM_CACHE_TTL: Duration = Duration::from_secs(3 * 60);
const STREAM_FORCE_COOLDOWN: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const PROBE_RANGE: &str = "bytes=0-262143";
const API_RISK_COOLDOWN: Duration = Duration::from_secs(60);
const WBI_CACHE_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// 默认请求原画；匿名访问可能被服务端降到 250（超清）
const DEFAULT_QUALITY: u32 = 10_000;

/// 失败类型只用于内部与单测；桥接层只把 message（不含 Cookie）回传渲染层。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BilibiliLiveError {
    pub code: &'static str,
    pub message: String,
    /// 风控冷却截止时间（Unix 毫秒），仅 api_risk 错误携带
    pub retry_at: Option<u64>,
}

impl BilibiliLiveError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry_at: None,
        }
    }
}

impl std::fmt::Display for BilibiliLiveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BilibiliLiveError {}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliCookieStatus {
    pub configured: bool,
    pub encrypted: bool,
    pub updated_at: Option<u64>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliCookieValidation {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliFollowedRoom {
    pub room_id: u64,
    pub title: String,
    pub uname: String,
    pub face: String,
    pub cover: String,
    pub live_status: i64,
    pub online: u64,
    pub area_name: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliLiveQuality {
    pub qn: u32,
    pub label: String,
}

/// B 站扫码登录二维码（前端只需渲染 svg，不接触 Cookie / 登录令牌）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BilibiliLoginQr {
    pub qrcode_key: String,
    pub url: String,
    pub svg: String,
}

/// B 站扫码登录轮询结果：ok 时携带待保存的 Cookie（仅在主进程内存流转）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BilibiliLoginPoll {
    /// waiting / scanned / expired / ok
    pub state: String,
    pub message: String,
    pub cookie: Option<String>,
}

/// 常见 qn 的兜底中文名；接口返回 g_qn_desc 时优先用接口描述
pub fn format_bilibili_qn_label(qn: u32) -> String {
    match qn {
        30_000 => "杜比".to_string(),
        20_000 => "4K".to_string(),
        10_000 => "原画".to_string(),
        401 => "蓝光·杜比".to_string(),
        400 => "蓝光".to_string(),
        250 => "超清".to_string(),
        150 => "高清".to_string(),
        80 => "流畅".to_string(),
        other => format!("画质 {other}"),
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BilibiliLiveStream {
    /// 排序后的首选播放地址（本机代理先试这个，失败切 candidates 下一个）
    pub url: String,
    /// 全部白名单内的 HTTP-FLV 候选（已按线路健康度排序，去重）
    pub candidates: Vec<String>,
    /// HTTP-HLS(ts/avc) 兜底候选（FLV 候选全挂时由前端切本地 HLS 地址）
    pub fallback_candidates: Vec<String>,
    pub room_id: u64,
    pub title: String,
    /// 服务端实际返回的画质（current_qn）
    pub qn: u32,
    /// 当前房间可选画质档位（按 qn 降序）
    pub qualities: Vec<BilibiliLiveQuality>,
    /// 当前身份实际可用的最高 qn（服务端降级时给出，如匿名最高 250）；
    /// None 表示未观察到限制，全部档位可用
    pub available_max_qn: Option<u32>,
    /// 该房间 CDN 所需 Referer
    pub referer: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BilibiliFlvSelection {
    pub candidates: Vec<String>,
    pub fallback_candidates: Vec<String>,
    pub qn: u32,
    pub qualities: Vec<BilibiliLiveQuality>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct StoredCookieFile {
    #[serde(default)]
    version: u8,
    #[serde(default)]
    encrypted: bool,
    #[serde(default)]
    cookie: String,
    #[serde(default, alias = "updated_at")]
    updated_at: u64,
}

#[derive(Clone)]
struct FollowCacheEntry {
    at: Instant,
    rooms: Vec<BilibiliFollowedRoom>,
}

#[derive(Clone)]
struct CachedStream {
    stream: BilibiliLiveStream,
    expires_at: Instant,
    fetched_at: Instant,
}

struct Inner {
    cookie_path: PathBuf,
    cookie_vault: Box<dyn SecretVault>,
    cookie_file_lock: Mutex<()>,
    auth_seq: AtomicU64,
    auth_tx: watch::Sender<u64>,
    validation_cache: Mutex<HashMap<String, (Instant, BilibiliCookieValidation)>>,
    follow_cache: Mutex<Option<FollowCacheEntry>>,
    follow_last_forced: Mutex<Option<Instant>>,
    follow_lock: tokio::sync::Mutex<()>,
    stream_cache: Mutex<HashMap<String, CachedStream>>,
    /// 服务端降级后观察到的房间画质上限（roomId → (记录时间, 最高可用 qn)）：
    /// 如未登录请求原画只返回 250，后续切到低档再切回时仍知道原画不可用。
    quality_caps: Mutex<HashMap<u64, (Instant, u32)>>,
    stream_lock: tokio::sync::Mutex<()>,
    wbi_cache: Mutex<Option<(Instant, String)>>,
    risk_cooldown_until: Mutex<Option<Instant>>,
    buvid_cache: Mutex<Option<(Instant, String)>>,
    buvid_lock: tokio::sync::Mutex<()>,
}

/// 克隆即共享同一份内存缓存 / Cookie 存储 / 鉴权代际。
#[derive(Clone)]
pub struct BilibiliLive {
    inner: Arc<Inner>,
}

impl BilibiliLive {
    /// 生产环境：Cookie 走系统钥匙串，同应用私有数据目录。
    pub fn from_data_dir(data_dir: &Path) -> Self {
        Self::new(
            data_dir,
            Box::new(super::vault::KeyringVault::new(
                super::vault::KEYRING_SERVICE,
            )),
        )
    }

    pub fn new(data_dir: &Path, vault: Box<dyn SecretVault>) -> Self {
        let (auth_tx, _) = watch::channel(0u64);
        Self {
            inner: Arc::new(Inner {
                cookie_path: data_dir.join(COOKIE_FILE_NAME),
                cookie_vault: vault,
                cookie_file_lock: Mutex::new(()),
                auth_seq: AtomicU64::new(0),
                auth_tx,
                validation_cache: Mutex::new(HashMap::new()),
                follow_cache: Mutex::new(None),
                follow_last_forced: Mutex::new(None),
                follow_lock: tokio::sync::Mutex::new(()),
                stream_cache: Mutex::new(HashMap::new()),
                quality_caps: Mutex::new(HashMap::new()),
                stream_lock: tokio::sync::Mutex::new(()),
                wbi_cache: Mutex::new(None),
                risk_cooldown_until: Mutex::new(None),
                buvid_cache: Mutex::new(None),
                buvid_lock: tokio::sync::Mutex::new(()),
            }),
        }
    }

    // ===== Cookie 状态与存储（不得把返回的明文 Cookie 写日志/回传渲染层） =====

    fn read_cookie_file(&self) -> Option<StoredCookieFile> {
        match fs::read_to_string(&self.inner.cookie_path) {
            Ok(text) => match serde_json::from_str::<StoredCookieFile>(&text) {
                Ok(record) if record.version == 1 => Some(record),
                _ => None,
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                log_line(&format!("[bilibili-cookie] 读取 Cookie 文件失败: {err}"));
                None
            }
        }
    }

    pub fn cookie_status(&self) -> BilibiliCookieStatus {
        match self.read_cookie_file() {
            Some(record) => BilibiliCookieStatus {
                configured: record.encrypted || !record.cookie.trim().is_empty(),
                encrypted: record.encrypted,
                updated_at: Some(record.updated_at),
            },
            None => BilibiliCookieStatus {
                configured: false,
                encrypted: false,
                updated_at: None,
            },
        }
    }

    /// 取出生效 Cookie；未配置 / 解密失败返回空串。调用方不得记录返回值。
    pub fn get_cookie(&self) -> String {
        let Some(record) = self.read_cookie_file() else {
            return String::new();
        };
        if !record.encrypted {
            return record.cookie;
        }
        match self.inner.cookie_vault.load(COOKIE_VAULT_ACCOUNT) {
            Ok(Some(value)) => value,
            Ok(None) => {
                log_line("[bilibili-cookie] 系统安全存储中没有找到已保存的 Cookie");
                String::new()
            }
            Err(err) => {
                log_line(&format!("[bilibili-cookie] 读取系统安全存储失败: {err}"));
                String::new()
            }
        }
    }

    /// 保存已校验的 Cookie（内部先做归一化）。写盘失败才报错，错误信息不含 Cookie。
    pub fn save_cookie(&self, raw: &str) -> Result<BilibiliCookieStatus, String> {
        let normalized = normalize_bilibili_cookie(raw)?;
        let _guard = self
            .inner
            .cookie_file_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (stored, encrypted) = match self
            .inner
            .cookie_vault
            .save(COOKIE_VAULT_ACCOUNT, &normalized)
        {
            Ok(()) => (String::new(), true),
            Err(err) => {
                log_line(&format!(
                    "[bilibili-cookie] 系统安全存储不可用，降级为明文保存: {err}"
                ));
                let _ = self.inner.cookie_vault.delete(COOKIE_VAULT_ACCOUNT);
                (normalized, false)
            }
        };
        let record = StoredCookieFile {
            version: 1,
            encrypted,
            cookie: stored,
            updated_at: now_millis(),
        };
        let text = serde_json::to_string(&record)
            .map_err(|err| format!("保存 B 站 Cookie 失败: {err}"))?;
        if let Some(parent) = self.inner.cookie_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = self.inner.cookie_path.with_extension("json.tmp");
        if fs::write(&tmp, text).is_err() {
            return Err("保存 B 站 Cookie 失败".to_string());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        if let Err(err) = fs::rename(&tmp, &self.inner.cookie_path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("保存 B 站 Cookie 失败: {err}"));
        }
        log_line(&format!(
            "[bilibili-cookie] 已保存 B 站 Cookie（{}）",
            if encrypted {
                "系统安全存储"
            } else {
                "明文降级"
            }
        ));
        Ok(self.cookie_status())
    }

    pub fn clear_cookie(&self) -> Result<BilibiliCookieStatus, String> {
        let _guard = self
            .inner
            .cookie_file_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match fs::remove_file(&self.inner.cookie_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!("清除 B 站 Cookie 文件失败: {err}"));
            }
        }
        if let Err(err) = self.inner.cookie_vault.delete(COOKIE_VAULT_ACCOUNT) {
            log_line(&format!("[bilibili-cookie] 清除系统安全存储失败: {err}"));
        }
        log_line("[bilibili-cookie] 已清除 B 站 Cookie");
        Ok(self.cookie_status())
    }

    /// Cookie 保存 / 清除 / 登录成功后：清掉所有依赖旧 Cookie 的缓存，并通知弹幕会话重新握手。
    pub fn mark_cookie_changed(&self) {
        if let Ok(mut guard) = self.inner.validation_cache.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.inner.follow_cache.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.inner.follow_last_forced.lock() {
            *guard = None;
        }
        self.clear_stream_cache(None);
        let next = self.inner.auth_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.inner.auth_tx.send_replace(next);
    }

    pub fn auth_epoch(&self) -> u64 {
        self.inner.auth_seq.load(Ordering::SeqCst)
    }

    pub fn subscribe_auth_epoch(&self) -> watch::Receiver<u64> {
        self.inner.auth_tx.subscribe()
    }

    // ===== 弹幕鉴权 / API 请求用的 buvid3 补齐 =====

    /// 已带 buvid3 时直接沿用；否则向指纹接口取一次（失败回落本地随机），全局缓存 6 小时。
    async fn ensure_buvid_cookie(&self, http: &Client, cookie: &str) -> String {
        let trimmed = cookie.trim().trim_end_matches(';').to_string();
        if cookie_has_buvid3(&trimmed) {
            return trimmed;
        }
        let buvid = self.get_bilibili_buvid(http).await;
        append_buvid_to_cookie(&trimmed, &buvid)
    }

    async fn get_bilibili_buvid(&self, http: &Client) -> String {
        if let Ok(guard) = self.inner.buvid_cache.lock()
            && let Some((at, value)) = guard.as_ref()
            && at.elapsed() < BUVID_CACHE_TTL
        {
            return value.clone();
        }
        let _guard = self.inner.buvid_lock.lock().await;
        if let Ok(guard) = self.inner.buvid_cache.lock()
            && let Some((at, value)) = guard.as_ref()
            && at.elapsed() < BUVID_CACHE_TTL
        {
            return value.clone();
        }
        let mut value: Option<String> = None;
        let request = http
            .get(BUVID_SPI_URL)
            .timeout(BUVID_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, REFERER)
            .header(reqwest::header::ACCEPT, ACCEPT);
        if let Ok(response) = request.send().await
            && response.status().is_success()
            && let Ok(body) = response.json::<Value>().await
            && let Some(buvid) = body
                .get("data")
                .and_then(|data| data.get("b_3"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        {
            value = Some(buvid.to_string());
        }
        let value = value.unwrap_or_else(create_fallback_buvid);
        if let Ok(mut guard) = self.inner.buvid_cache.lock() {
            *guard = Some((Instant::now(), value.clone()));
        }
        value
    }

    // ===== Cookie 有效性校验（/nav） =====

    pub async fn validate_cookie(&self, http: &Client) -> BilibiliCookieValidation {
        let cookie = self.get_cookie();
        if cookie.is_empty() {
            return BilibiliCookieValidation {
                state: "missing".to_string(),
                user_id: None,
                user_name: None,
                message: "尚未保存 B 站 Cookie".to_string(),
            };
        }
        if let Ok(guard) = self.inner.validation_cache.lock()
            && let Some((at, cached)) = guard.get(&cookie)
        {
            let ttl = if cached.state == "error" {
                VALIDATION_ERROR_TTL
            } else {
                VALIDATION_OK_TTL
            };
            if at.elapsed() < ttl {
                return cached.clone();
            }
        }
        let result = self.fetch_validation(http, &cookie).await;
        if let Ok(mut guard) = self.inner.validation_cache.lock() {
            guard.insert(cookie, (Instant::now(), result.clone()));
        }
        result
    }

    async fn fetch_validation(&self, http: &Client, cookie: &str) -> BilibiliCookieValidation {
        let header_cookie = self.ensure_buvid_cookie(http, cookie).await;
        let error = |message: &str| BilibiliCookieValidation {
            state: "error".to_string(),
            user_id: None,
            user_name: None,
            message: message.to_string(),
        };
        let invalid = |message: String| BilibiliCookieValidation {
            state: "invalid".to_string(),
            user_id: None,
            user_name: None,
            message,
        };
        let response = match http
            .get(NAV_URL)
            .timeout(REQUEST_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, REFERER)
            .header(reqwest::header::ACCEPT, ACCEPT)
            .header(reqwest::header::COOKIE, header_cookie)
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => return error("无法连接 B 站校验接口，请检查网络后重试"),
        };
        if response.status().as_u16() == 412 {
            return error("B 站接口触发风控，请稍后重试");
        }
        if !response.status().is_success() {
            return error(&format!(
                "B 站接口异常（HTTP {}）",
                response.status().as_u16()
            ));
        }
        let body: Value = match response.json().await {
            Ok(value) => value,
            Err(_) => return error("无法连接 B 站校验接口，请检查网络后重试"),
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
            let user_id = data.and_then(|data| data.get("mid")).and_then(parse_mid);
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
            return invalid("Cookie 已失效或登录信息不完整，请重新登录".to_string());
        }
        let message = body
            .get("message")
            .and_then(Value::as_str)
            .filter(|message| !message.is_empty())
            .map(|message| format!("Cookie 校验失败：{message}"))
            .unwrap_or_else(|| "Cookie 校验失败".to_string());
        invalid(message)
    }

    // ===== 关注直播列表 =====

    fn follow_cached(&self, force: bool) -> Option<Vec<BilibiliFollowedRoom>> {
        let guard = self.inner.follow_cache.lock().ok()?;
        let cached = guard.as_ref()?;
        if cached.at.elapsed() >= FOLLOW_CACHE_TTL {
            return None;
        }
        if force {
            let cooled = self
                .inner
                .follow_last_forced
                .lock()
                .ok()
                .and_then(|last| *last)
                .map(|last| last.elapsed() < FOLLOW_FORCE_COOLDOWN)
                .unwrap_or(false);
            if !cooled {
                return None;
            }
        }
        Some(cached.rooms.clone())
    }

    pub async fn followed_rooms(
        &self,
        http: &Client,
        force: bool,
    ) -> Result<Vec<BilibiliFollowedRoom>, BilibiliLiveError> {
        if let Some(rooms) = self.follow_cached(force) {
            return Ok(rooms);
        }
        let _guard = self.inner.follow_lock.lock().await;
        if let Some(rooms) = self.follow_cached(force) {
            return Ok(rooms);
        }
        if force && let Ok(mut last) = self.inner.follow_last_forced.lock() {
            *last = Some(Instant::now());
        }
        let rooms = self.load_followed_rooms(http).await?;
        if let Ok(mut cache) = self.inner.follow_cache.lock() {
            *cache = Some(FollowCacheEntry {
                at: Instant::now(),
                rooms: rooms.clone(),
            });
        }
        Ok(rooms)
    }

    pub fn clear_follow_cache(&self) {
        if let Ok(mut guard) = self.inner.follow_cache.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.inner.follow_last_forced.lock() {
            *guard = None;
        }
    }

    async fn load_followed_rooms(
        &self,
        http: &Client,
    ) -> Result<Vec<BilibiliFollowedRoom>, BilibiliLiveError> {
        let started_at = Instant::now();
        let cookie = self.get_cookie();
        if cookie.is_empty() {
            return Err(BilibiliLiveError::new(
                "cookie_missing",
                "尚未保存 B 站 Cookie，请先在设置中登录 B 站",
            ));
        }
        let headers_cookie = self.ensure_buvid_cookie(http, &cookie).await;
        let cookies_ready_at = Instant::now();
        let first = fetch_follow_page(http, 1, &headers_cookie).await?;
        let first_page_at = Instant::now();
        let mut raw_list: Vec<Value> = first.rooms.clone();

        let last_page = if first.total_page > 0 {
            first.total_page.min(MAX_FOLLOW_PAGES)
        } else if first.rooms.len() < FOLLOW_PAGE_SIZE as usize {
            1
        } else {
            0
        };

        // 接口响应里的 live_count 是「所有关注中正在直播的数量」；
        // 实测开播房间排在列表最前面，因此收集够 live_count 个 live_status===1 后即可提前停止翻页。
        let mut live_target = first.live_count;
        if live_target == Some(0) && count_live_rooms(&raw_list) > 0 {
            // 字段自相矛盾时忽略优化，完整扫描避免漏播
            live_target = None;
        }
        let has_enough = |raw: &[Value]| {
            live_target.is_some_and(|target| count_live_rooms(raw) as u64 >= target)
        };
        let first_page_duration_ms = first_page_at.duration_since(cookies_ready_at).as_millis();
        let mut fetched_pages = 1u32;

        if last_page > 1 && !has_enough(&raw_list) {
            // totalPage 已知：剩余页按批并发拉取，并在凑够开播数后停止后续批次
            let mut next_page = 2u32;
            while next_page <= last_page && !has_enough(&raw_list) {
                let page_end = last_page.min(next_page + FOLLOW_PAGE_CONCURRENCY as u32 - 1);
                let pages: Vec<u32> = (next_page..=page_end).collect();
                raw_list.extend(fetch_follow_pages(http, &pages, &headers_cookie).await?);
                fetched_pages = page_end;
                next_page = page_end + 1;
            }
        } else if last_page == 0 && !has_enough(&raw_list) {
            // 极端情况接口未返回 totalPage：保持顺序探测，最多 MAX_FOLLOW_PAGES 页
            for page in 2..=MAX_FOLLOW_PAGES {
                if has_enough(&raw_list) {
                    break;
                }
                let result = fetch_follow_page(http, page, &headers_cookie).await?;
                let fewer = result.rooms.len() < FOLLOW_PAGE_SIZE as usize;
                raw_list.extend(result.rooms);
                fetched_pages = page;
                if fewer {
                    break;
                }
            }
        }

        log_line(&format!(
            "[bilibili-follow] room pages={fetched_pages} live={}/{} cookie={}ms first={}ms rest={}ms",
            count_live_rooms(&raw_list),
            live_target
                .map(|value| value.to_string())
                .unwrap_or_else(|| "?".to_string()),
            cookies_ready_at.duration_since(started_at).as_millis(),
            first_page_duration_ms,
            Instant::now().duration_since(first_page_at).as_millis(),
        ));
        Ok(parse_bilibili_follow_list_payload(
            &json!({ "data": { "list": raw_list } }),
        ))
    }

    // ===== 直播 playurl 解析 =====

    fn risk_cooldown_active(&self) -> bool {
        self.inner
            .risk_cooldown_until
            .lock()
            .ok()
            .and_then(|guard| *guard)
            .is_some_and(|until| Instant::now() < until)
    }

    fn api_risk_error(&self, message: impl Into<String>) -> BilibiliLiveError {
        let now = Instant::now();
        let until = match self.inner.risk_cooldown_until.lock() {
            Ok(mut guard) => {
                // 冷却期内再次命中不续期，避免重试把冷却窗口无限推后
                if guard.is_none_or(|until| now >= until) {
                    *guard = Some(now + API_RISK_COOLDOWN);
                }
                guard.unwrap_or(now + API_RISK_COOLDOWN)
            }
            Err(_) => now + API_RISK_COOLDOWN,
        };
        let remaining = until.saturating_duration_since(now);
        let seconds = std::cmp::max(1, remaining.as_secs_f64().ceil() as u64);
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let retry_at = now_ms.saturating_add(remaining.as_millis() as u64);
        let mut error = BilibiliLiveError::new(
            "api_risk",
            format!("{}，约 {seconds} 秒后重试", message.into()),
        );
        error.retry_at = Some(retry_at);
        error
    }

    /// 清掉直播地址缓存；传 roomId 只清该房间所有画质，不传则清全部并重置 WBI / 风控冷却。
    pub fn clear_stream_cache(&self, room_id: Option<u64>) {
        if let Some(room_id) = room_id {
            let prefix = format!("{room_id}:");
            if let Ok(mut guard) = self.inner.stream_cache.lock() {
                guard.retain(|key, _| !key.starts_with(&prefix));
            }
            if let Ok(mut guard) = self.inner.quality_caps.lock() {
                guard.remove(&room_id);
            }
            return;
        }
        if let Ok(mut guard) = self.inner.stream_cache.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.inner.quality_caps.lock() {
            guard.clear();
        }
        if let Ok(mut guard) = self.inner.wbi_cache.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.inner.risk_cooldown_until.lock() {
            *guard = None;
        }
    }

    fn cached_stream(&self, key: &str, force: bool) -> Option<BilibiliLiveStream> {
        let guard = self.inner.stream_cache.lock().ok()?;
        let cached = guard.get(key)?;
        if Instant::now() >= cached.expires_at {
            return None;
        }
        if force && cached.fetched_at.elapsed() >= STREAM_FORCE_COOLDOWN {
            return None;
        }
        Some(cached.stream.clone())
    }

    pub async fn resolve_stream(
        &self,
        http: &Client,
        room_id: u64,
        qn: Option<u32>,
        force: bool,
    ) -> Result<BilibiliLiveStream, BilibiliLiveError> {
        if room_id == 0 {
            return Err(BilibiliLiveError::new(
                "invalid_request",
                "无效的 B 站直播间号",
            ));
        }
        let qn = qn.unwrap_or(DEFAULT_QUALITY);
        if qn == 0 {
            return Err(BilibiliLiveError::new(
                "invalid_request",
                "无效的 B 站直播画质",
            ));
        }
        let key = format!("{room_id}:{qn}");
        if let Some(stream) = self.cached_stream(&key, force) {
            return Ok(stream);
        }
        if self.risk_cooldown_active() {
            return Err(self.api_risk_error("B 站接口触发风控，请稍后重试或保存登录 Cookie"));
        }
        let _guard = self.inner.stream_lock.lock().await;
        if let Some(stream) = self.cached_stream(&key, force) {
            return Ok(stream);
        }
        if self.risk_cooldown_active() {
            return Err(self.api_risk_error("B 站接口触发风控，请稍后重试或保存登录 Cookie"));
        }
        let stream = self.resolve_stream_uncached(http, room_id, qn).await?;
        let now = Instant::now();
        if let Ok(mut cache) = self.inner.stream_cache.lock() {
            cache.insert(
                key,
                CachedStream {
                    stream: stream.clone(),
                    expires_at: now + STREAM_CACHE_TTL,
                    fetched_at: now,
                },
            );
        }
        Ok(stream)
    }

    async fn fetch_bilibili_json(
        &self,
        http: &Client,
        url: &str,
        cookie: Option<&str>,
        referer: &str,
    ) -> Result<Value, BilibiliLiveError> {
        let mut request = http
            .get(url)
            .timeout(REQUEST_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, referer)
            .header(reqwest::header::ACCEPT, ACCEPT);
        if let Some(cookie) = cookie.filter(|value| !value.is_empty()) {
            request = request.header(reqwest::header::COOKIE, cookie);
        }
        let response = request.send().await.map_err(|err| {
            log_line(&format!("[bilibili-live] 接口请求失败: {err}"));
            BilibiliLiveError::new("network", "B 站接口请求失败，请检查网络后重试")
        })?;
        if response.status().as_u16() == 412 {
            return Err(self.api_risk_error("B 站接口触发风控，请稍后重试或保存登录 Cookie"));
        }
        if !response.status().is_success() {
            return Err(BilibiliLiveError::new(
                "network",
                format!("B 站接口异常（HTTP {}）", response.status().as_u16()),
            ));
        }
        response
            .json()
            .await
            .map_err(|_| BilibiliLiveError::new("network", "B 站接口返回内容异常"))
    }

    async fn get_wbi_key(
        &self,
        http: &Client,
        cookie: Option<&str>,
        referer: &str,
    ) -> Result<String, BilibiliLiveError> {
        if let Ok(guard) = self.inner.wbi_cache.lock()
            && let Some((at, key)) = guard.as_ref()
            && at.elapsed() < WBI_CACHE_TTL
        {
            return Ok(key.clone());
        }
        let body = self
            .fetch_bilibili_json(http, NAV_URL, cookie, referer)
            .await?;
        let img_url = body
            .get("data")
            .and_then(|data| data.get("wbi_img"))
            .and_then(|img| img.get("img_url"))
            .and_then(Value::as_str);
        let sub_url = body
            .get("data")
            .and_then(|data| data.get("wbi_img"))
            .and_then(|img| img.get("sub_url"))
            .and_then(Value::as_str);
        let (Some(img_url), Some(sub_url)) = (img_url, sub_url) else {
            return Err(self.api_risk_error("B 站 WBI 签名获取失败，请稍后重试"));
        };
        let key = crate::bilibili_danmaku::build_wbi_key(img_url, sub_url);
        if let Ok(mut guard) = self.inner.wbi_cache.lock() {
            *guard = Some((Instant::now(), key.clone()));
        }
        Ok(key)
    }

    async fn get_live_room(
        &self,
        http: &Client,
        room_id: u64,
        cookie: Option<&str>,
        referer: &str,
    ) -> Result<(u64, String), BilibiliLiveError> {
        let body = self
            .fetch_bilibili_json(
                http,
                &format!("{ROOM_INFO_URL}?room_id={room_id}"),
                cookie,
                referer,
            )
            .await?;
        let code = body.get("code").and_then(Value::as_i64);
        if matches!(code, Some(-352) | Some(-412)) {
            return Err(self.api_risk_error("B 站接口触发风控，请稍后重试或保存登录 Cookie"));
        }
        let data = body.get("data").filter(|data| !data.is_null());
        if code != Some(0) || data.is_none() {
            return Err(BilibiliLiveError::new(
                "not_found",
                "未找到对应的 B 站直播间",
            ));
        }
        let data = data.expect("刚判过 data");
        if data.get("live_status").and_then(Value::as_i64) != Some(1) {
            return Err(BilibiliLiveError::new("not_live", "B 站直播间当前未开播"));
        }
        let real_room_id = data
            .get("room_id")
            .and_then(Value::as_u64)
            .filter(|id| *id > 0)
            .unwrap_or(room_id);
        let title = data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        Ok((real_room_id, title))
    }

    async fn resolve_stream_uncached(
        &self,
        http: &Client,
        room_id: u64,
        qn: u32,
    ) -> Result<BilibiliLiveStream, BilibiliLiveError> {
        let cookie = self.ensure_buvid_cookie(http, &self.get_cookie()).await;
        let initial_referer = room_referer(room_id);
        let (real_room_id, title) = self
            .get_live_room(http, room_id, Some(&cookie), &initial_referer)
            .await?;
        // 拿到真实房间号后统一用房间页 Referer（短号解析后与请求号可能不同）
        let referer = room_referer(real_room_id);
        let wbi = self.get_wbi_key(http, Some(&cookie), &referer).await?;
        let query = crate::bilibili_danmaku::build_wbi_query(
            &[
                ("room_id", real_room_id.to_string()),
                ("qn", qn.to_string()),
                ("platform", "web".to_string()),
                ("protocol", "0,1".to_string()),
                ("format", "0,1,2".to_string()),
                ("codec", "0,1".to_string()),
                ("ptype", "8".to_string()),
                ("dolby", "5".to_string()),
                ("panorama", "1".to_string()),
                ("web_location", "444.8".to_string()),
            ],
            &wbi,
            now_seconds(),
        );
        let play_body = self
            .fetch_bilibili_json(
                http,
                &format!("{PLAY_INFO_URL}?{query}"),
                Some(&cookie),
                &referer,
            )
            .await?;
        let code = play_body.get("code").and_then(Value::as_i64);
        if matches!(code, Some(-352) | Some(-412)) {
            return Err(self.api_risk_error("B 站接口触发风控，请稍后重试或保存登录 Cookie"));
        }
        if code != Some(0) {
            return Err(BilibiliLiveError::new(
                "no_stream",
                format!(
                    "B 站直播流获取失败（code={}）",
                    code.map(|code| code.to_string())
                        .unwrap_or_else(|| "undefined".to_string())
                ),
            ));
        }
        let data = play_body.get("data");
        if data
            .and_then(|data| data.get("live_status"))
            .and_then(Value::as_i64)
            != Some(1)
        {
            return Err(BilibiliLiveError::new("not_live", "B 站直播间当前未开播"));
        }
        let playurl = data
            .and_then(|data| data.get("playurl_info"))
            .and_then(|info| info.get("playurl"));
        let Some(picked) = pick_bilibili_flv_selection(playurl)? else {
            return Err(BilibiliLiveError::new(
                "no_stream",
                "未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）",
            ));
        };
        let ordered = order_candidates_by_cdn_health(&picked.candidates, &referer).await;
        let mut candidates = ordered;
        if candidates.is_empty() {
            candidates = picked.candidates.clone();
        }
        let Some(url) = candidates.first().cloned() else {
            return Err(BilibiliLiveError::new(
                "no_stream",
                "未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）",
            ));
        };
        let qualities = if !picked.qualities.is_empty() {
            picked.qualities.clone()
        } else if picked.qn > 0 {
            vec![BilibiliLiveQuality {
                qn: picked.qn,
                label: format_bilibili_qn_label(picked.qn),
            }]
        } else {
            Vec::new()
        };
        // 服务端实际画质低于请求画质（如匿名请求原画只给超清）：记录该房间当前身份的
        // 可用画质上限，供菜单把拿不到的档位（如原画）置灰。
        if picked.qn > 0
            && qn > picked.qn
            && let Ok(mut caps) = self.inner.quality_caps.lock()
        {
            let now = Instant::now();
            caps.retain(|_, (at, _)| at.elapsed() < STREAM_CACHE_TTL);
            let entry = caps.entry(real_room_id).or_insert((now, picked.qn));
            entry.0 = now;
            entry.1 = entry.1.min(picked.qn);
        }
        let mut available_max_qn = self.inner.quality_caps.lock().ok().and_then(|mut caps| {
            let (at, cap) = *caps.get(&real_room_id)?;
            if at.elapsed() >= STREAM_CACHE_TTL {
                caps.remove(&real_room_id);
                return None;
            }
            Some(cap)
        });
        if let Some(cap) = available_max_qn
            && picked.qn > cap
        {
            // 本次请求拿到了比旧上限更高的实际画质，说明上限已过时，放开限制
            if let Ok(mut caps) = self.inner.quality_caps.lock() {
                caps.remove(&real_room_id);
            }
            available_max_qn = None;
        }
        let host = reqwest::Url::parse(&url)
            .ok()
            .and_then(|parsed| parsed.host_str().map(str::to_string))
            .unwrap_or_default();
        log_line(&format!(
            "[bilibili-live] 已解析直播流: roomId={real_room_id}, qn={}, host={host}, candidates={}",
            picked.qn,
            candidates.len()
        ));
        Ok(BilibiliLiveStream {
            url,
            candidates,
            fallback_candidates: picked.fallback_candidates.clone(),
            room_id: real_room_id,
            title,
            qn: picked.qn,
            qualities,
            available_max_qn,
            referer,
        })
    }
}

impl BilibiliLive {
    /// 生成 B 站网页扫码登录二维码。
    pub async fn create_login_qr(&self, http: &Client) -> Result<BilibiliLoginQr, String> {
        const QR_GENERATE_URL: &str =
            "https://passport.bilibili.com/x/passport-login/web/qrcode/generate";
        let response = http
            .get(QR_GENERATE_URL)
            .timeout(REQUEST_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, "https://www.bilibili.com/")
            .header(reqwest::header::ACCEPT, ACCEPT)
            .send()
            .await
            .map_err(|err| format!("请求 B 站登录二维码失败: {err}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "B 站登录接口异常（HTTP {}）",
                response.status().as_u16()
            ));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| "B 站登录接口返回内容异常".to_string())?;
        if body.get("code").and_then(Value::as_i64) != Some(0) {
            return Err("获取 B 站登录二维码失败，请稍后重试".to_string());
        }
        let data = body.get("data").filter(|value| !value.is_null());
        let url = data
            .and_then(|data| data.get("url"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| "未获取到 B 站登录二维码".to_string())?;
        let qrcode_key = data
            .and_then(|data| data.get("qrcode_key"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|key| !key.is_empty())
            .ok_or_else(|| "未获取到 B 站登录二维码标识".to_string())?;
        let code = qrcode::QrCode::new(url.as_bytes())
            .map_err(|err| format!("生成 B 站登录二维码失败: {err}"))?;
        let svg = code
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(220, 220)
            .quiet_zone(true)
            .dark_color(qrcode::render::svg::Color("#111827"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build();
        Ok(BilibiliLoginQr {
            qrcode_key,
            url,
            svg,
        })
    }

    /// 轮询扫码登录状态；成功时从回调 URL 解析 Cookie 并在内部完成归一化。
    pub async fn poll_login_qr(
        &self,
        http: &Client,
        qrcode_key: &str,
    ) -> Result<BilibiliLoginPoll, String> {
        const QR_POLL_URL: &str = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll";
        let key = qrcode_key.trim();
        if key.is_empty() {
            return Err("缺少 B 站登录二维码标识".to_string());
        }
        let response = http
            .get(QR_POLL_URL)
            .query(&[("qrcode_key", key)])
            .timeout(REQUEST_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, "https://www.bilibili.com/")
            .header(reqwest::header::ACCEPT, ACCEPT)
            .send()
            .await
            .map_err(|err| format!("轮询 B 站登录状态失败: {err}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "B 站登录接口异常（HTTP {}）",
                response.status().as_u16()
            ));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| "B 站登录接口返回内容异常".to_string())?;
        if body.get("code").and_then(Value::as_i64) != Some(0) {
            return Err("轮询 B 站登录状态失败，请重试".to_string());
        }
        let data = body.get("data").unwrap_or(&Value::Null);
        let status = data.get("code").and_then(Value::as_i64).unwrap_or(-1);
        let message = data
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        match status {
            86101 => Ok(BilibiliLoginPoll {
                state: "waiting".to_string(),
                message: "请使用 B 站 App 扫码登录".to_string(),
                cookie: None,
            }),
            86090 => Ok(BilibiliLoginPoll {
                state: "scanned".to_string(),
                message: "已扫码，请在手机上确认登录".to_string(),
                cookie: None,
            }),
            86038 => Ok(BilibiliLoginPoll {
                state: "expired".to_string(),
                message: "二维码已失效，请刷新后重试".to_string(),
                cookie: None,
            }),
            0 => {
                let redirect = data.get("url").and_then(Value::as_str).unwrap_or_default();
                let cookie = extract_login_cookie(redirect)?;
                Ok(BilibiliLoginPoll {
                    state: "ok".to_string(),
                    message: "B 站登录成功".to_string(),
                    cookie: Some(cookie),
                })
            }
            other => Err(if message.is_empty() {
                format!("B 站登录失败（code={other}）")
            } else {
                format!("B 站登录失败：{message}")
            }),
        }
    }
}

/// 从登录成功回调 URL 的查询参数里提取 Cookie（SESSDATA / bili_jct / DedeUserID 等）。
fn extract_login_cookie(redirect: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(redirect).map_err(|_| "B 站登录回调地址无效".to_string())?;
    let mut wanted: Vec<(&str, String)> = Vec::new();
    for (key, value) in parsed.query_pairs() {
        if matches!(
            key.as_ref(),
            "SESSDATA" | "bili_jct" | "DedeUserID" | "DedeUserID__ckMd5"
        ) && !value.is_empty()
        {
            wanted.push((
                match key.as_ref() {
                    "SESSDATA" => "SESSDATA",
                    "bili_jct" => "bili_jct",
                    "DedeUserID" => "DedeUserID",
                    _ => "DedeUserID__ckMd5",
                },
                value.into_owned(),
            ));
        }
    }
    if !wanted.iter().any(|(key, _)| *key == "SESSDATA") {
        return Err("B 站登录回调缺少 SESSDATA".to_string());
    }
    let cookie = wanted
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
    normalize_bilibili_cookie(&cookie)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn now_seconds() -> u64 {
    now_millis() / 1000
}

fn parse_mid(value: &Value) -> Option<u64> {
    if let Some(mid) = value.as_u64() {
        return (mid > 0).then_some(mid);
    }
    if let Some(text) = value.as_str()
        && let Ok(mid) = text.parse::<u64>()
    {
        return (mid > 0).then_some(mid);
    }
    value
        .as_f64()
        .filter(|mid| mid.is_finite() && *mid > 0.0 && mid.fract() == 0.0)
        .map(|mid| mid as u64)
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
    let stripped = folded.trim().to_string();
    if stripped.is_empty() {
        return Err("请粘贴 B 站 Cookie".to_string());
    }
    if has_control_char(&stripped) {
        return Err("Cookie 含有非法控制字符".to_string());
    }
    if stripped.chars().count() > MAX_COOKIE_LENGTH {
        return Err("Cookie 长度超出限制".to_string());
    }
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in stripped.split(';') {
        let piece = part.trim();
        if piece.is_empty() {
            continue;
        }
        let Some(index) = piece.find('=') else {
            return Err("Cookie 格式不正确，请粘贴完整的 B 站 Cookie".to_string());
        };
        if index == 0 {
            return Err("Cookie 格式不正确，请粘贴完整的 B 站 Cookie".to_string());
        }
        let name = piece[..index].trim();
        let value = piece[index + 1..].trim();
        if name.is_empty()
            || !name.chars().all(|ch| {
                ch.is_ascii_alphanumeric()
                    || ch == '_'
                    || matches!(ch, '#' | '$' | '%' | '+' | '.' | '^' | '|' | '~' | '-')
            })
        {
            return Err("Cookie 名称格式不正确".to_string());
        }
        if has_control_char(value) {
            return Err("Cookie 含有非法控制字符".to_string());
        }
        match pairs.iter_mut().find(|(existing, _)| existing == name) {
            Some(entry) => entry.1 = value.to_string(),
            None => pairs.push((name.to_string(), value.to_string())),
        }
    }
    if !pairs
        .iter()
        .any(|(name, value)| name == "SESSDATA" && !value.is_empty())
    {
        return Err("Cookie 缺少 SESSDATA，请保存完整的 B 站登录 Cookie".to_string());
    }
    Ok(pairs
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; "))
}

fn to_https(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(rest) = trimmed.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
        && let Some(rest) = trimmed.get(7..)
    {
        return format!("https://{rest}");
    }
    trimmed.to_string()
}

fn text_field(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_default()
}

fn first_text<'a>(object: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(text) = object.get(*key).and_then(Value::as_str)
            && !text.is_empty()
        {
            return Some(text);
        }
    }
    None
}

fn parse_room_id(value: &Value) -> Option<u64> {
    let number = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !number.is_finite()
        || number.fract() != 0.0
        || number <= 0.0
        || number > 9_007_199_254_740_991.0
    {
        return None;
    }
    Some(number as u64)
}

fn js_number(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    let number = match value {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        _ => None,
    }?;
    number.is_finite().then_some(number)
}

fn first_non_null<'a>(object: Option<&'a Value>, keys: &[&str]) -> Option<&'a Value> {
    let object = object?;
    for key in keys {
        if let Some(value) = object.get(*key)
            && !value.is_null()
        {
            return Some(value);
        }
    }
    None
}

fn raw_room_id(raw: &Value) -> Option<u64> {
    first_non_null(Some(raw), &["room_id", "roomid"]).and_then(parse_room_id)
}

fn parse_chinese_count(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let (number_part, unit) = match trimmed.chars().last()? {
        '万' => (&trimmed[..trimmed.len() - '万'.len_utf8()], 10_000.0),
        '亿' => (&trimmed[..trimmed.len() - '亿'.len_utf8()], 100_000_000.0),
        _ => (trimmed, 1.0),
    };
    let number_part = number_part.trim_end();
    let mut pieces = number_part.split('.');
    let whole = pieces.next()?;
    if whole.is_empty() || !whole.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    if let Some(fraction) = pieces.next()
        && (fraction.is_empty() || !fraction.chars().all(|ch| ch.is_ascii_digit()))
    {
        return None;
    }
    if pieces.next().is_some() {
        return None;
    }
    let base = number_part.parse::<f64>().ok()?;
    (base.is_finite() && base >= 0.0).then_some(base * unit)
}

fn parse_online(raw: &Value) -> u64 {
    let numeric = js_number(raw.get("online"));
    if let Some(number) = numeric
        && number > 0.0
    {
        return number.max(0.0).floor() as u64;
    }
    let text = raw
        .get("text_small")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !text.is_empty()
        && let Some(value) = parse_chinese_count(text)
    {
        return value.max(0.0).floor() as u64;
    }
    numeric
        .map(|number| number.max(0.0).floor() as u64)
        .unwrap_or(0)
}

fn first_https_field(raw: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(text) = raw.get(*key).and_then(Value::as_str) {
            let url = to_https(text);
            if !url.is_empty() {
                return url;
            }
        }
    }
    String::new()
}

/// 把 /user/following 原始 payload 转成卡片 DTO，只保留 live_status===1 的房间并去重
pub fn parse_bilibili_follow_list_payload(body: &Value) -> Vec<BilibiliFollowedRoom> {
    let data = body.get("data");
    let raw_list = data
        .and_then(|data| data.get("list"))
        .and_then(Value::as_array)
        .or_else(|| {
            data.and_then(|data| data.get("rooms"))
                .and_then(Value::as_array)
        });
    let Some(raw_list) = raw_list else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut rooms = Vec::new();
    for raw in raw_list {
        let Some(room_id) = raw_room_id(raw) else {
            continue;
        };
        if raw.get("live_status").and_then(Value::as_f64) != Some(1.0) {
            continue;
        }
        if !seen.insert(room_id) {
            continue;
        }
        let title = first_text(raw, &["title", "roomname"])
            .unwrap_or_default()
            .to_string();
        let uname = first_text(raw, &["uname", "nickname"])
            .unwrap_or_default()
            .to_string();
        let face = to_https(&text_field(raw.get("face")));
        let mut cover =
            first_https_field(raw, &["room_cover", "cover", "keyframe", "cover_from_user"]);
        if cover.is_empty() {
            cover = face.clone();
        }
        let online = parse_online(raw);
        let area_name = first_text(raw, &["area_name_v2", "area_name", "area_v2_name"])
            .unwrap_or_default()
            .to_string();
        rooms.push(BilibiliFollowedRoom {
            room_id,
            title,
            uname,
            face,
            cover,
            live_status: 1,
            online,
            area_name,
        });
    }
    rooms
}

fn count_live_rooms(raw_list: &[Value]) -> usize {
    let mut seen = HashSet::new();
    for raw in raw_list {
        if raw.get("live_status").and_then(Value::as_f64) != Some(1.0) {
            continue;
        }
        if let Some(room_id) = raw_room_id(raw) {
            seen.insert(room_id);
        }
    }
    seen.len()
}

fn build_follow_page_url(page: u32) -> String {
    format!("{FOLLOW_LIST_URL}?page={page}&page_size={FOLLOW_PAGE_SIZE}&ignoreRecord=1&hit_ab=true")
}

struct FollowPageResult {
    rooms: Vec<Value>,
    total_page: u32,
    live_count: Option<u64>,
}

async fn fetch_follow_page(
    http: &Client,
    page: u32,
    cookie: &str,
) -> Result<FollowPageResult, BilibiliLiveError> {
    let url = build_follow_page_url(page);
    let response = http
        .get(&url)
        .timeout(REQUEST_TIMEOUT)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::REFERER, REFERER)
        .header(reqwest::header::ACCEPT, ACCEPT)
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await
        .map_err(|err| {
            log_line(&format!("[bilibili-follow] 关注直播列表请求失败: {err}"));
            BilibiliLiveError::new("network", "获取 B 站关注直播失败，请检查网络后重试")
        })?;
    if response.status().as_u16() == 412 {
        return Err(BilibiliLiveError::new(
            "api_risk",
            "B 站接口触发风控，请稍后重试",
        ));
    }
    if !response.status().is_success() {
        return Err(BilibiliLiveError::new(
            "network",
            format!(
                "获取 B 站关注直播失败（HTTP {}）",
                response.status().as_u16()
            ),
        ));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|_| BilibiliLiveError::new("network", "解析 B 站关注直播数据失败"))?;
    let code = body.get("code").and_then(Value::as_i64);
    if code != Some(0) {
        return Err(follow_error_for_code(code));
    }
    let data = body.get("data");
    let rooms = data
        .and_then(|data| data.get("list"))
        .and_then(Value::as_array)
        .or_else(|| {
            data.and_then(|data| data.get("rooms"))
                .and_then(Value::as_array)
        })
        .cloned()
        .unwrap_or_default();
    let total_page = js_number(first_non_null(data, &["totalPage", "total_page"]))
        .map(|number| number.max(0.0).floor() as u32)
        .unwrap_or(0);
    let live_count = js_number(first_non_null(data, &["live_count", "liveCount"]))
        .map(|number| number.max(0.0).floor() as u64);
    Ok(FollowPageResult {
        rooms,
        total_page,
        live_count,
    })
}

async fn fetch_follow_pages(
    http: &Client,
    pages: &[u32],
    cookie: &str,
) -> Result<Vec<Value>, BilibiliLiveError> {
    if pages.is_empty() {
        return Ok(Vec::new());
    }
    use futures_util::StreamExt;
    let cookie = cookie.to_string();
    let tasks = pages.iter().copied().map(|page| {
        let http = http.clone();
        let cookie = cookie.clone();
        async move { fetch_follow_page(&http, page, &cookie).await }
    });
    let results: Vec<Result<FollowPageResult, BilibiliLiveError>> =
        futures_util::stream::iter(tasks)
            .buffered(FOLLOW_PAGE_CONCURRENCY)
            .collect()
            .await;
    let mut rooms = Vec::new();
    for result in results {
        rooms.extend(result?.rooms);
    }
    Ok(rooms)
}

fn follow_error_for_code(code: Option<i64>) -> BilibiliLiveError {
    match code {
        Some(-101) | Some(-400) => {
            BilibiliLiveError::new("cookie_invalid", "B 站 Cookie 已失效，请在设置中重新登录")
        }
        Some(-352) | Some(-412) => {
            BilibiliLiveError::new("api_risk", "B 站接口触发风控，请稍后重试")
        }
        other => BilibiliLiveError::new(
            "api_error",
            format!(
                "获取 B 站关注直播失败（错误码 {}）",
                other
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "未知".to_string())
            ),
        ),
    }
}

/// 拼接 host + base_url + extra；兼容 base_url 自带 `?`/`&` 或 extra 自带前导符的写法。
pub fn build_bilibili_media_url(host: &str, base_url: &str, extra: &str) -> String {
    let mut url = format!("{host}{base_url}");
    if extra.is_empty() {
        return url;
    }
    if extra.starts_with('?') || extra.starts_with('&') || url.ends_with('?') || url.ends_with('&')
    {
        url.push_str(extra);
    } else if url.contains('?') {
        url.push('&');
        url.push_str(extra);
    } else {
        url.push('?');
        url.push_str(extra);
    }
    url
}

fn room_referer(room_id: u64) -> String {
    format!("https://live.bilibili.com/{room_id}")
}

struct AvcCodecUrls {
    current_qn: u32,
    accept_qn: Vec<u32>,
    urls: Vec<String>,
    /// 是否存在至少一条 host/extra 完整、需要走白名单校验的地址
    saw_url: bool,
}

/// 按协议/封装/解码器遍历 AVC codec 并收集白名单内地址，供 FLV 主候选与 HLS 兜底共用
fn collect_avc_codec_urls(
    playurl: Option<&Value>,
    protocol_name: &str,
    format_names: &[&str],
) -> Vec<AvcCodecUrls> {
    let Some(playurl) = playurl else {
        return Vec::new();
    };
    let Some(streams) = playurl.get("stream").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for stream in streams {
        if stream.get("protocol_name").and_then(Value::as_str) != Some(protocol_name) {
            continue;
        }
        let Some(formats) = stream.get("format").and_then(Value::as_array) else {
            continue;
        };
        for format in formats {
            let format_name = format.get("format_name").and_then(Value::as_str);
            if !format_names.iter().any(|name| Some(*name) == format_name) {
                continue;
            }
            let Some(codecs) = format.get("codec").and_then(Value::as_array) else {
                continue;
            };
            for codec in codecs {
                if let Some(codec_name) = codec.get("codec_name").and_then(Value::as_str)
                    && !codec_name.is_empty()
                    && codec_name != "avc"
                {
                    continue;
                }
                let Some(base_url) = codec
                    .get("base_url")
                    .and_then(Value::as_str)
                    .filter(|url| !url.is_empty())
                else {
                    continue;
                };
                let current_qn = positive_qn(codec.get("current_qn")).unwrap_or(0);
                let accept_qn = codec
                    .get("accept_qn")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| positive_qn(Some(item)))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut urls = Vec::new();
                let mut saw_url = false;
                if let Some(infos) = codec.get("url_info").and_then(Value::as_array) {
                    for info in infos {
                        let (Some(host), Some(extra)) = (
                            info.get("host").and_then(Value::as_str),
                            info.get("extra").and_then(Value::as_str),
                        ) else {
                            continue;
                        };
                        saw_url = true;
                        let url = build_bilibili_media_url(host, base_url, extra);
                        if is_allowed_bilibili_media_url(&url) {
                            urls.push(url);
                        }
                    }
                }
                results.push(AvcCodecUrls {
                    current_qn,
                    accept_qn,
                    urls,
                    saw_url,
                });
            }
        }
    }
    results
}

/// 从 getRoomPlayInfo 的 playurl 中收集全部 HTTP-FLV 候选，并收集 HTTP-HLS(ts/avc) 兜底候选：
/// 只保留 http_stream/flv/avc 与 http_hls/ts/avc 且域名在白名单内的地址；跳过 fmp4、hevc。
pub fn pick_bilibili_flv_selection(
    playurl: Option<&Value>,
) -> Result<Option<BilibiliFlvSelection>, BilibiliLiveError> {
    let Some(playurl) = playurl else {
        return Ok(None);
    };
    if playurl.get("stream").and_then(Value::as_array).is_none() {
        return Ok(None);
    }
    let mut qn_desc: HashMap<u32, String> = HashMap::new();
    if let Some(descs) = playurl.get("g_qn_desc").and_then(Value::as_array) {
        for item in descs {
            if let Some(qn) = positive_qn(item.get("qn"))
                && let Some(desc) = item
                    .get("desc")
                    .and_then(Value::as_str)
                    .filter(|desc| !desc.is_empty())
            {
                qn_desc.insert(qn, desc.to_string());
            }
        }
    }

    let mut candidates: Vec<String> = Vec::new();
    let mut fallback_candidates: Vec<String> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut qn_set: HashSet<u32> = HashSet::new();
    let mut first_qn: Option<u32> = None;
    let mut saw_candidate = false;

    for item in collect_avc_codec_urls(Some(playurl), "http_stream", &["flv"]) {
        if item.current_qn > 0 {
            qn_set.insert(item.current_qn);
        }
        for accepted in item.accept_qn {
            qn_set.insert(accepted);
        }
        if item.saw_url {
            saw_candidate = true;
        }
        let has_urls = !item.urls.is_empty();
        for url in item.urls {
            if seen_urls.insert(url.clone()) {
                candidates.push(url);
            }
        }
        if has_urls && first_qn.is_none() && item.current_qn > 0 {
            first_qn = Some(item.current_qn);
        }
    }

    // HTTP-HLS(ts/avc) 作为 FLV 全挂时的兜底：实测 B 站 FLV 路径偶发 404 期间 HLS 仍正常返回分片
    for item in collect_avc_codec_urls(Some(playurl), "http_hls", &["ts"]) {
        for url in item.urls {
            if seen_urls.insert(url.clone()) {
                fallback_candidates.push(url);
            }
        }
    }

    if saw_candidate && candidates.is_empty() {
        return Err(BilibiliLiveError::new(
            "invalid_media_host",
            "B 站直播流地址不在允许范围内",
        ));
    }
    if candidates.is_empty() {
        return Ok(None);
    }

    let qn = first_qn.unwrap_or(0);
    if qn > 0 {
        qn_set.insert(qn);
    }
    let mut qns: Vec<u32> = qn_set.into_iter().collect();
    qns.sort_by(|left, right| right.cmp(left));
    let qualities = qns
        .into_iter()
        .map(|item| BilibiliLiveQuality {
            qn: item,
            label: qn_desc
                .get(&item)
                .cloned()
                .unwrap_or_else(|| format_bilibili_qn_label(item)),
        })
        .collect();

    Ok(Some(BilibiliFlvSelection {
        candidates,
        fallback_candidates,
        qn,
        qualities,
    }))
}

fn positive_qn(value: Option<&Value>) -> Option<u32> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value as u32)
}

/// 从 getRoomPlayInfo 的 playurl 中挑首个可用的 HTTP-FLV 地址（兼容旧调用）。
pub fn pick_bilibili_flv_url(
    playurl: Option<&Value>,
) -> Result<Option<(String, u32)>, BilibiliLiveError> {
    let selection = pick_bilibili_flv_selection(playurl)?;
    Ok(selection.and_then(|selected| {
        selected
            .candidates
            .first()
            .cloned()
            .map(|url| (url, selected.qn))
    }))
}

struct CdnProbeResult {
    host: String,
    ok: bool,
    elapsed_ms: u128,
}

fn cdn_probe_http() -> &'static Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| Client::new())
    })
}

/// 探测首段数据：206 且非空才算健康；不跟随重定向，不带 Cookie
async fn probe_cdn_host(host: &str, url: &str, referer: &str) -> CdnProbeResult {
    let started_at = Instant::now();
    let ok = async {
        let response = cdn_probe_http()
            .get(url)
            .timeout(PROBE_TIMEOUT)
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .header(reqwest::header::REFERER, referer)
            .header(reqwest::header::RANGE, PROBE_RANGE)
            .send()
            .await
            .ok()?;
        if response.status().as_u16() != 206 {
            return None;
        }
        let bytes = response.bytes().await.ok()?;
        Some(!bytes.is_empty()).filter(|value| *value)
    }
    .await
    .unwrap_or(false);
    CdnProbeResult {
        host: host.to_string(),
        ok,
        elapsed_ms: started_at.elapsed().as_millis(),
    }
}

/// 多 host 时按线路健康度排序候选（健康优先、延迟低优先），同一 host 保留原始候选顺序；
/// 单 host/单候选直接跳过探测，避免无谓请求。
async fn order_candidates_by_cdn_health(candidates: &[String], referer: &str) -> Vec<String> {
    if candidates.len() <= 1 {
        return candidates.to_vec();
    }
    let mut host_order: Vec<String> = Vec::new();
    let mut host_candidates: HashMap<String, Vec<String>> = HashMap::new();
    for url in candidates {
        let Ok(parsed) = reqwest::Url::parse(url) else {
            continue;
        };
        let Some(host) = parsed.host_str().map(str::to_string) else {
            continue;
        };
        if !host_candidates.contains_key(&host) {
            host_order.push(host.clone());
            host_candidates.insert(host.clone(), Vec::new());
        }
        if let Some(list) = host_candidates.get_mut(&host) {
            list.push(url.clone());
        }
    }
    if host_order.len() <= 1 {
        return candidates.to_vec();
    }

    let probe_referer = referer.to_string();
    let probes = futures_util::future::join_all(host_order.iter().map(|host| {
        let first_url = host_candidates
            .get(host)
            .and_then(|list| list.first())
            .cloned()
            .unwrap_or_default();
        let host = host.clone();
        let referer = probe_referer.clone();
        async move { probe_cdn_host(&host, &first_url, &referer).await }
    }))
    .await;
    let probe_by_host: HashMap<String, CdnProbeResult> = probes
        .into_iter()
        .map(|probe| (probe.host.clone(), probe))
        .collect();

    let mut ordered_hosts: Vec<(usize, String)> = host_order.iter().cloned().enumerate().collect();
    ordered_hosts.sort_by(|(left_index, left), (right_index, right)| {
        let left_probe = probe_by_host.get(left);
        let right_probe = probe_by_host.get(right);
        let left_ok = left_probe.is_some_and(|probe| probe.ok);
        let right_ok = right_probe.is_some_and(|probe| probe.ok);
        if left_ok != right_ok {
            return right_ok.cmp(&left_ok);
        }
        if left_ok
            && right_ok
            && let (Some(left_probe), Some(right_probe)) = (left_probe, right_probe)
        {
            return left_probe.elapsed_ms.cmp(&right_probe.elapsed_ms);
        }
        left_index.cmp(right_index)
    });
    let ordered: Vec<String> = ordered_hosts
        .into_iter()
        .flat_map(|(_, host)| host_candidates.remove(&host).unwrap_or_default())
        .collect();
    if ordered.is_empty() {
        candidates.to_vec()
    } else {
        ordered
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_cookie_strips_prefix_folds_lines_and_last_value_wins() {
        let normalized = normalize_bilibili_cookie(
            "Cookie: SESSDATA=first; bili_jct=abc\nSESSDATA=second; DedeUserID=1",
        )
        .unwrap();
        assert_eq!(normalized, "SESSDATA=second; bili_jct=abc; DedeUserID=1");
        assert!(normalize_bilibili_cookie("bili_jct=abc").is_err());
        assert!(normalize_bilibili_cookie("SESSDATA=ok; bad=va\u{7}lue").is_err());
        assert!(normalize_bilibili_cookie("").is_err());
    }

    #[test]
    fn follow_list_parser_filters_non_live_and_aliases() {
        let payload = json!({
            "data": { "rooms": [
                { "room_id": 100, "title": "A", "uname": "主播A", "face": "http://i0.hdslb.com/a.jpg", "live_status": 1, "online": 12 },
                { "room_id": 100, "title": "A 重复", "uname": "主播A", "live_status": 1 },
                { "room_id": 200, "title": "B 轮播", "uname": "主播B", "live_status": 2 },
                { "room_id": 300, "title": "C 未开播", "live_status": 0 }
            ] }
        });
        let rooms = parse_bilibili_follow_list_payload(&payload);
        assert_eq!(rooms.len(), 1);
        assert_eq!(rooms[0].room_id, 100);
        assert_eq!(rooms[0].face, "https://i0.hdslb.com/a.jpg");
        assert_eq!(rooms[0].online, 12);
        let alias = parse_bilibili_follow_list_payload(&json!({
            "data": { "list": [{ "roomid": 400, "roomname": "别名", "nickname": "别名主播", "live_status": 1 }] }
        }));
        assert_eq!(alias.len(), 1);
        assert_eq!(alias[0].title, "别名");
        assert_eq!(alias[0].uname, "别名主播");
    }

    #[test]
    fn selection_collects_candidates_and_quality_labels() {
        let playurl = json!({
            "g_qn_desc": [{ "qn": 10000, "desc": "原画" }, { "qn": 250, "desc": "超清" }],
            "stream": [{ "protocol_name": "http_stream", "format": [{ "format_name": "flv", "codec": [
                { "codec_name": "avc", "current_qn": 250, "accept_qn": [10000, 400, 250],
                  "base_url": "/live/a.flv?", "url_info": [
                    { "host": "https://a.bilivideo.com", "extra": "qn=250" },
                    { "host": "https://a.bilivideo.com", "extra": "qn=250" },
                    { "host": "https://b.bilivideo.com", "extra": "&qn=250" }
                  ] },
                { "codec_name": "hevc", "current_qn": 10000, "base_url": "/live/h.flv?",
                  "url_info": [{ "host": "https://c.bilivideo.com", "extra": "qn=10000" }] }
            ] }, { "format_name": "fmp4", "codec": [{ "codec_name": "avc", "current_qn": 10000,
              "base_url": "/live/x.m4s", "url_info": [{ "host": "https://d.bilivideo.com", "extra": "" }] }] }] }]
        });
        let selection = pick_bilibili_flv_selection(Some(&playurl))
            .unwrap()
            .unwrap();
        assert_eq!(selection.qn, 250);
        assert_eq!(
            selection.candidates,
            vec![
                "https://a.bilivideo.com/live/a.flv?qn=250".to_string(),
                "https://b.bilivideo.com/live/a.flv?&qn=250".to_string(),
            ]
        );
        assert_eq!(selection.qualities.len(), 3);
        assert_eq!(selection.qualities[0].qn, 10_000);
        assert_eq!(selection.qualities[0].label, "原画");
        assert_eq!(selection.qualities[1].qn, 400);
        assert_eq!(selection.qualities[1].label, "蓝光");
        assert_eq!(selection.qualities[2].qn, 250);
        assert_eq!(selection.qualities[2].label, "超清");
    }

    #[test]
    fn buvid_cookie_helpers_fill_only_when_missing() {
        assert!(cookie_has_buvid3("SESSDATA=x; buvid3=ABC"));
        assert!(!cookie_has_buvid3("SESSDATA=x"));
        assert_eq!(
            append_buvid_to_cookie("SESSDATA=x", "ABC"),
            "SESSDATA=x; buvid3=ABC"
        );
        assert_eq!(append_buvid_to_cookie("", "ABC"), "buvid3=ABC");
        assert_eq!(
            append_buvid_to_cookie("SESSDATA=x; buvid3=OLD", "ABC"),
            "SESSDATA=x; buvid3=OLD"
        );
        let fallback = create_fallback_buvid();
        assert_eq!(fallback.len(), 36);
        assert_eq!(fallback.matches('-').count(), 4);
    }

    #[test]
    fn login_cookie_extraction_requires_sessdata_and_preserves_other_keys() {
        let cookie = extract_login_cookie(
            "https://www.bilibili.com/?DedeUserID=123&DedeUserID__ckMd5=abc&SESSDATA=xyz%252C1&bili_jct=csrf&gourl=x",
        )
        .unwrap();
        assert!(cookie.contains("SESSDATA=xyz%2C1"));
        assert!(cookie.contains("bili_jct=csrf"));
        assert!(cookie.contains("DedeUserID=123"));
        assert!(extract_login_cookie("https://www.bilibili.com/?bili_jct=csrf").is_err());
    }

    #[test]
    fn media_url_building_and_flv_picking() {
        assert_eq!(
            build_bilibili_media_url(
                "https://a.bilivideo.com",
                "/live/1.flv?",
                "expires=1&qn=250"
            ),
            "https://a.bilivideo.com/live/1.flv?expires=1&qn=250"
        );
        assert_eq!(
            build_bilibili_media_url("https://a.bilivideo.com", "/live/1.flv", "?expires=1"),
            "https://a.bilivideo.com/live/1.flv?expires=1"
        );
        let evil = json!({ "stream": [{ "protocol_name": "http_stream", "format": [{ "format_name": "flv", "codec": [{ "codec_name": "avc", "base_url": "/live/a.flv", "url_info": [{ "host": "https://evil.example.com", "extra": "a=1" }] }] }] }] });
        assert_eq!(
            pick_bilibili_flv_url(Some(&evil)).unwrap_err().code,
            "invalid_media_host"
        );
    }
}
