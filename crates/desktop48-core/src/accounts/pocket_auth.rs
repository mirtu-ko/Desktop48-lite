//! Pocket48 account authentication transport shared with NSH.
//!
//! Mirrors the protocol implemented by the Tauri account domain (official
//! SMS/password login, encrypted password, signed gateway requests, dynamic
//! `klbrsk` key capture). Session persistence is intentionally left to the
//! embedding app: NSH keeps its session in its own data directory.

use std::collections::HashMap;

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockEncrypt, KeyInit};
use reqwest::header::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::identity;
use crate::net::{self, NetGate, NetRequestOptions};

fn is_pocket_origin(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| {
        parsed.scheme() == "https"
            && parsed.host_str() == Some("pocketapi.48.cn")
            && parsed.port().is_none()
            && parsed.username().is_empty()
            && parsed.password().is_none()
    })
}
const SMS_SEND_URL: &str = "https://pocketapi.48.cn/user/api/v2/sms/send_sms";
const LOGIN_URL: &str = "https://pocketapi.48.cn/user/api/v2/login/app/app_login";
const TOKEN_RELOAD_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/info/reload";
const USER_MONEY_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/money";
const CHECKIN_URL: &str = "https://pocketapi.48.cn/user/api/v1/checkin";
const SWITCH_LINKED_ACCOUNT_URL: &str = "https://pocketapi.48.cn/user/api/v1/bigsmall/switch/user";
/// 房间上下文生效装扮（头像框 + 气泡）：服务端按「房间专属 > 通用 > 默认」解析。
const ROOM_DRESS_UP_USE_URL: &str = "https://pocketapi.48.cn/home/api/dress_up/v1/use";
const PASSWORD_AES_KEY: &[u8; 16] = b"7yy4tjcw12aipo2c";
const CAPTCHA_STATUS: i64 = 2001;
const TOKEN_INVALID_STATUSES: [i64; 3] = [401003, 401004, 401005];

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketProfile {
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    /// QChat `ext.user.level` snapshot from `user/info/reload`.
    #[serde(default)]
    pub level: i64,
    /// QChat `ext.user.roleId` (0 = plain user, >0 = room member/role).
    #[serde(default)]
    pub role_id: i64,
    #[serde(default)]
    pub vip: bool,
    #[serde(default)]
    pub pf_url: String,
    #[serde(default)]
    pub team_logo: String,
    #[serde(default)]
    pub badge: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PocketLoginOutcome {
    /// Sensitive bearer token: callers must keep it out of DTOs/logs/log files.
    pub token: String,
    pub profile: PocketProfile,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PocketSmsResult {
    pub need_captcha: bool,
    pub question: String,
    pub options: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileReloadError {
    /// Server explicitly rejected the token (expired/invalid); caller should clear session.
    Invalid(String),
    /// Network/gateway/protocol error; caller should keep the token and retry.
    Transport(String),
}

#[derive(Debug, Deserialize, Default, Clone)]
struct Envelope {
    #[serde(default)]
    status: Option<i64>,
    #[serde(default)]
    success: Option<bool>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    content: Option<Value>,
}

impl Envelope {
    fn is_ok(&self) -> bool {
        self.status == Some(200) && self.success != Some(false)
    }

    fn message_or(&self, fallback: &str) -> String {
        match self.message.as_deref() {
            Some(message) if !message.trim().is_empty() => message.to_string(),
            _ => fallback.to_string(),
        }
    }

    fn invalid_token(&self) -> bool {
        self.status
            .is_some_and(|status| TOKEN_INVALID_STATUSES.contains(&status))
    }
}

pub fn normalize_area(area: &str) -> String {
    let trimmed = area.trim().trim_start_matches('+');
    if trimmed.is_empty() {
        "86".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn is_valid_mobile(mobile: &str, area: &str) -> bool {
    if normalize_area(area) == "86" {
        mobile.len() == 11 && mobile.chars().all(|ch| ch.is_ascii_digit())
    } else {
        let length = mobile.chars().count();
        (4..=15).contains(&length) && mobile.chars().all(|ch| ch.is_ascii_digit())
    }
}

/// Mask a mobile number for display/account DTOs.
pub fn mask_mobile(mobile: &str, area: &str) -> String {
    let area = normalize_area(area);
    let chars: Vec<char> = mobile.chars().collect();
    if area != "86" {
        if chars.len() < 5 {
            return String::new();
        }
        let prefix: String = chars.iter().take(2).collect();
        let suffix: String = chars.iter().rev().take(2).rev().collect();
        return format!("+{area} {prefix}****{suffix}");
    }
    if chars.len() < 7 {
        return String::new();
    }
    let prefix: String = chars.iter().take(3).collect();
    let suffix: String = chars.iter().rev().take(4).rev().collect();
    format!("{prefix}****{suffix}")
}

fn insert_header(headers: &mut HeaderMap, name: &str, value: String) {
    if let Ok(name) = reqwest::header::HeaderName::from_bytes(name.as_bytes())
        && let Ok(value) = reqwest::header::HeaderValue::from_str(&value)
    {
        headers.insert(name, value);
    }
}

async fn post(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    url: &str,
    body: &Value,
    token: Option<&str>,
) -> Result<Envelope, String> {
    post_with_headers(client, gate, device_id, url, body, token, &[]).await
}

async fn post_with_headers(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    url: &str,
    body: &Value,
    token: Option<&str>,
    extra: &[(&str, &str)],
) -> Result<Envelope, String> {
    if !is_pocket_origin(url) {
        return Err("账号接口地址越界".to_string());
    }
    let mut header_map = HeaderMap::new();
    for (name, value) in identity::identity_headers(device_id) {
        insert_header(&mut header_map, name, value);
    }
    if let Some(token) = token {
        insert_header(&mut header_map, "token", token.to_string());
    }
    // extra 覆盖同名公共头（例如 seine server/detail 的 UA / appInfo），不能重复 append。
    for (name, value) in extra {
        insert_header(&mut header_map, name, (*value).to_string());
    }
    let mut headers = HashMap::new();
    for (name, value) in header_map.iter() {
        if name.as_str().eq_ignore_ascii_case("content-type") {
            continue;
        }
        if let Ok(value) = value.to_str() {
            headers.insert(name.as_str().to_string(), value.to_string());
        }
    }
    // One canonical Content-Type only: net::request merges headers case-insensitively
    // and a second differently-cased key becomes a duplicate header, which nginx 403s.
    headers.insert(
        "content-type".to_string(),
        "application/json; charset=UTF-8".to_string(),
    );
    let payload = serde_json::to_string(body).map_err(|err| format!("请求序列化失败: {err}"))?;
    let response = net::request(
        client,
        gate,
        device_id,
        &NetRequestOptions {
            url: url.to_string(),
            method: Some("POST".to_string()),
            headers: Some(headers),
            body: Some(payload),
        },
    )
    .await?;
    if let Some(raw) = response.headers.get("klbrsk") {
        let _ = identity::update_post_key(raw);
    }
    if let Some(raw) = response.headers.get("klbrmk") {
        let _ = identity::update_im_key(raw);
    }
    if !(200..300).contains(&response.status) {
        let snippet: String = response
            .body
            .chars()
            .filter(|ch| !ch.is_control())
            .take(300)
            .collect();
        return Err(if snippet.trim().is_empty() {
            format!("接口异常（HTTP {}）", response.status)
        } else {
            format!("接口异常（HTTP {}）：{}", response.status, snippet.trim())
        });
    }
    serde_json::from_str::<Envelope>(&response.body)
        .map_err(|err| format!("接口返回数据异常: {err}"))
}

/// 房间域 GET 请求（如气泡 DB 资源表）：带 App 身份头与 token，回写动态签名头并检测失效状态。
pub(crate) async fn call_get_api(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
) -> Result<ApiEnvelope, String> {
    if !is_pocket_origin(url) {
        return Err("账号接口地址越界".to_string());
    }
    if token.trim().is_empty() {
        return Err("尚未登录 Pocket 账号".to_string());
    }
    let mut header_map = HeaderMap::new();
    for (name, value) in identity::identity_headers(device_id) {
        insert_header(&mut header_map, name, value);
    }
    insert_header(&mut header_map, "token", token.to_string());
    let mut headers = HashMap::new();
    for (name, value) in header_map.iter() {
        if name.as_str().eq_ignore_ascii_case("content-type") {
            continue;
        }
        if let Ok(value) = value.to_str() {
            headers.insert(name.as_str().to_string(), value.to_string());
        }
    }
    let response = net::request(
        client,
        gate,
        device_id,
        &NetRequestOptions {
            url: url.to_string(),
            method: Some("GET".to_string()),
            headers: Some(headers),
            body: None,
        },
    )
    .await?;
    if let Some(raw) = response.headers.get("klbrsk") {
        let _ = identity::update_post_key(raw);
    }
    if let Some(raw) = response.headers.get("klbrmk") {
        let _ = identity::update_im_key(raw);
    }
    if !(200..300).contains(&response.status) {
        let snippet: String = response
            .body
            .chars()
            .filter(|ch| !ch.is_control())
            .take(300)
            .collect();
        return Err(if snippet.trim().is_empty() {
            format!("接口异常（HTTP {}）", response.status)
        } else {
            format!("接口异常（HTTP {}）：{}", response.status, snippet.trim())
        });
    }
    let envelope = serde_json::from_str::<Envelope>(&response.body)
        .map_err(|err| format!("接口返回数据异常: {err}"))?;
    let invalid_token = envelope.invalid_token() || envelope.status == Some(401);
    Ok(ApiEnvelope {
        status: envelope.status,
        success: envelope.success,
        message: envelope.message.unwrap_or_default(),
        content: envelope.content,
        invalid_token,
    })
}

/// 房间上下文生效装扮（头像框地址 + 气泡 ID）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoomEffectiveDressUp {
    pub avatar_frame: String,
    pub bubble_id: String,
}

/// 解析 `dress_up/use` 的 content（保留 19 位雪花 ID 精度，`'0'` / 空串归一为空串）。
pub fn parse_room_effective_dress_up(content: &Value) -> RoomEffectiveDressUp {
    let avatar_frame = content
        .get("pictureFrame")
        .and_then(|frame| frame.get("pfUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let raw_bubble = content
        .get("roomBubble")
        .and_then(|bubble| bubble.get("bubbleId"));
    let bubble_text = match raw_bubble {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    };
    RoomEffectiveDressUp {
        avatar_frame,
        bubble_id: if bubble_text.is_empty() || bubble_text == "0" {
            String::new()
        } else {
            bubble_text
        },
    }
}

type DressUpCacheMap = HashMap<(String, i64), (std::time::Instant, RoomEffectiveDressUp)>;

fn dress_up_cache() -> &'static std::sync::Mutex<DressUpCacheMap> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<DressUpCacheMap>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// 换号 / 退出登录时清空生效装扮短缓存。
pub fn clear_dress_up_cache() {
    if let Ok(mut guard) = dress_up_cache().lock() {
        guard.clear();
    }
}

/// 查询当前账号在指定成员房间的生效头像框与气泡（60s 短缓存；失败返回 None 不阻断发言）。
pub async fn fetch_room_effective_dress_up(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    star_id: Option<i64>,
) -> Option<RoomEffectiveDressUp> {
    let id = star_id.filter(|id| *id > 0)?;
    let token = token.trim();
    if token.is_empty() {
        return None;
    }
    let key = (crate::sha256::hex(token.as_bytes()), id);
    if let Ok(guard) = dress_up_cache().lock()
        && let Some((at, value)) = guard.get(&key)
        && at.elapsed() < std::time::Duration::from_secs(60)
    {
        return Some(value.clone());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        ROOM_DRESS_UP_USE_URL,
        &json!({ "sourceTypeList": [1, 2, 5], "starId": id }),
        Some(token),
    )
    .await
    .ok()?;
    if envelope.success != Some(true) || envelope.invalid_token() || envelope.status == Some(401) {
        return None;
    }
    let value = parse_room_effective_dress_up(&envelope.content.unwrap_or_else(|| json!({})));
    if let Ok(mut guard) = dress_up_cache().lock() {
        guard.insert(key, (std::time::Instant::now(), value.clone()));
    }
    Some(value)
}

fn envelope_token(envelope: &Envelope) -> String {
    envelope
        .content
        .as_ref()
        .and_then(|content| content.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn profile_text(object: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        match object.get(*key) {
            Some(Value::String(text)) if !text.trim().is_empty() => {
                return text.trim().to_string();
            }
            Some(Value::Number(number)) => return number.to_string(),
            _ => {}
        }
    }
    String::new()
}

fn profile_number(object: &serde_json::Map<String, Value>, keys: &[&str]) -> i64 {
    for key in keys {
        let Some(value) = object.get(*key) else {
            continue;
        };
        let parsed = match value {
            Value::Number(number) => number
                .as_i64()
                .or_else(|| number.as_f64().map(|n| n as i64)),
            Value::String(text) => text.trim().parse::<i64>().ok(),
            Value::Bool(flag) => Some(i64::from(*flag)),
            _ => None,
        };
        if let Some(number) = parsed {
            return number;
        }
    }
    0
}

fn profile_badge(object: &serde_json::Map<String, Value>) -> Vec<String> {
    object
        .get("badge")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|value| match value {
                    Value::String(text) => {
                        let trimmed = text.trim();
                        (!trimmed.is_empty()).then(|| trimmed.to_string())
                    }
                    Value::Number(number) => Some(number.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn pick_profile(content: Option<&Value>) -> PocketProfile {
    let empty = Value::Object(Default::default());
    let content = content.unwrap_or(&empty);
    let mut object = None;
    for key in ["userInfo", "user"] {
        if let Some(found) = content.get(key).and_then(Value::as_object) {
            object = Some(found);
            break;
        }
    }
    let fallback = content.as_object();
    let Some(object) = object.or(fallback) else {
        return PocketProfile::default();
    };
    let vip = object.get("vip") == Some(&Value::Bool(true));
    PocketProfile {
        nickname: profile_text(object, &["nickname", "nickName", "userName"]),
        avatar: profile_text(object, &["avatar", "userAvatar"]),
        user_id: profile_text(object, &["userId", "id"]),
        level: profile_number(object, &["level"]),
        role_id: profile_number(object, &["roleId", "role_id"]),
        vip,
        pf_url: profile_text(object, &["pfUrl", "pf_url"]),
        team_logo: profile_text(object, &["teamLogo", "team_logo"]),
        badge: profile_badge(object),
    }
}

async fn finalize_login(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: String,
) -> Result<PocketLoginOutcome, String> {
    // Matches Tauri: failing to load display profile never invalidates a token that login just issued.
    let profile = reload_profile(client, gate, device_id, &token)
        .await
        .unwrap_or_default();
    Ok(PocketLoginOutcome { token, profile })
}

/// Send one authenticated Pocket API request and return its `content` value.
/// Used by higher-level read-only domains while keeping the envelope private.
pub async fn call_api(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
    body: &Value,
) -> Result<Value, String> {
    call_api_detailed(client, gate, device_id, token, url, body, &[])
        .await
        .map_err(|(message, _)| message)
}

/// Raw Pocket business envelope for callers that need to cache/reason about
/// business failures (room/info gate cache) without re-parsing JSON.
#[derive(Debug, Clone)]
pub(crate) struct ApiEnvelope {
    pub status: Option<i64>,
    pub success: Option<bool>,
    pub message: String,
    pub content: Option<Value>,
    pub invalid_token: bool,
}

impl ApiEnvelope {
    pub fn failed(&self) -> bool {
        self.success == Some(false) || self.status.is_some_and(|status| status != 200)
    }

    pub fn message_or(&self, fallback: &str) -> String {
        if self.message.trim().is_empty() {
            fallback.to_string()
        } else {
            self.message.clone()
        }
    }
}

/// POST one Pocket API request with an explicit client and preserve the raw
/// business envelope (used by gift one-shot requests and room/info caching).
pub(crate) async fn post_api_envelope(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    url: &str,
    body: &Value,
    token: Option<&str>,
    extra: &[(&str, &str)],
) -> Result<ApiEnvelope, String> {
    let envelope = post_with_headers(client, gate, device_id, url, body, token, extra).await?;
    let invalid_token = envelope.invalid_token() || envelope.status == Some(401);
    Ok(ApiEnvelope {
        status: envelope.status,
        success: envelope.success,
        message: envelope.message.unwrap_or_default(),
        content: envelope.content,
        invalid_token,
    })
}

/// POST one Pocket API request and preserve its raw business envelope.
pub(crate) async fn call_api_envelope(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
    body: &Value,
) -> Result<ApiEnvelope, String> {
    if token.trim().is_empty() {
        return Err("尚未登录 Pocket 账号".to_string());
    }
    post_api_envelope(client, gate, device_id, url, body, Some(token), &[]).await
}

/// 业务失败且服务端未给 `message` 时的统一兜底文案。
pub(crate) const API_FAILURE_FALLBACK: &str = "Pocket 请求失败";

/// 一次业务请求的原始结果（保留 `success` 三态与业务状态码），供需要区分
/// 「明确失败」和「接口不可用」的调用方使用。
pub(crate) struct ApiOutcome {
    pub success: Option<bool>,
    pub message: String,
}

pub(crate) async fn call_api_outcome(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
    body: &Value,
) -> Result<ApiOutcome, String> {
    if token.trim().is_empty() {
        return Err("尚未登录 Pocket 账号".to_string());
    }
    let envelope = post_with_headers(client, gate, device_id, url, body, Some(token), &[]).await?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err("登录已过期，请重新登录".to_string());
    }
    Ok(ApiOutcome {
        success: envelope.success,
        message: envelope.message.unwrap_or_default(),
    })
}

/// Like [`call_api`], but keeps the business status code and supports overriding
/// identity headers (needed by `seine/server/detail` and gate classification).
pub(crate) async fn call_api_detailed(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
    body: &Value,
    extra: &[(&str, &str)],
) -> Result<Value, (String, Option<i64>)> {
    if token.trim().is_empty() {
        return Err(("尚未登录 Pocket 账号".to_string(), None));
    }
    let envelope = post_with_headers(client, gate, device_id, url, body, Some(token), extra)
        .await
        .map_err(|message| (message, None))?;
    if !envelope.is_ok() {
        if envelope.invalid_token() || envelope.status == Some(401) {
            return Err(("登录已过期，请重新登录".to_string(), envelope.status));
        }
        return Err((envelope.message_or(API_FAILURE_FALLBACK), envelope.status));
    }
    Ok(envelope.content.unwrap_or(Value::Null))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImCredentials {
    pub account: String,
    pub token: String,
}

fn first_string_field(object: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    keys.iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string()
}

/// Exchange the Pocket bearer session for NIM/QChat account credentials.
/// The returned IM password stays inside Rust, like the Pocket token.
pub async fn im_credentials(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<ImCredentials, String> {
    let content = call_api(
        client,
        gate,
        device_id,
        token,
        "https://pocketapi.48.cn/im/api/v1/im/userinfo",
        &json!({}),
    )
    .await?;
    let object = content.as_object().cloned().unwrap_or_default();
    let account = first_string_field(&object, &["accid", "accId", "imUserId"]);
    let im_token = first_string_field(&object, &["pwd", "token", "imPwd"]);
    if account.is_empty() || im_token.is_empty() {
        return Err("获取实时消息凭据失败：响应缺少 accid/pwd".to_string());
    }
    Ok(ImCredentials {
        account,
        token: im_token,
    })
}

/// Reload the logged-in account profile, distinguishing an invalid token from transport errors.
pub async fn reload_profile(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<PocketProfile, ProfileReloadError> {
    let envelope = post(
        client,
        gate,
        device_id,
        TOKEN_RELOAD_URL,
        &json!({ "from": "appstart" }),
        Some(token),
    )
    .await
    .map_err(ProfileReloadError::Transport)?;
    if !envelope.is_ok() {
        if envelope.invalid_token() || envelope.status == Some(401) {
            return Err(ProfileReloadError::Invalid(
                "登录已过期，请重新登录".to_string(),
            ));
        }
        return Err(ProfileReloadError::Invalid(
            envelope.message_or("登录状态校验失败，请重新登录"),
        ));
    }
    Ok(pick_profile(envelope.content.as_ref()))
}

/// 读取 `user/info/reload` 的原始 content（发言门禁 / 翻牌权限用它读取 commentStatus）。
pub async fn reload_user_content(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<Value, String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("尚未登录 Pocket 账号".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        TOKEN_RELOAD_URL,
        &json!({ "from": "appstart" }),
        Some(token),
    )
    .await?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err("登录已过期，请重新登录".to_string());
    }
    if !envelope.is_ok() {
        return Err(envelope.message_or("获取账号资料失败"));
    }
    Ok(envelope.content.unwrap_or_else(|| json!({})))
}

/// 当前账号钱包总余额（鸡腿）；失效 token 归为错误，其它失败由调用方忽略。
pub async fn money_total(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<f64, String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("尚未登录 Pocket 账号".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        USER_MONEY_URL,
        &json!({ "token": token }),
        Some(token),
    )
    .await?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err("登录已过期，请重新登录".to_string());
    }
    if !envelope.is_ok() {
        return Err(envelope.message_or("获取余额失败"));
    }
    Ok(pick_money(envelope.content.as_ref()).money_total)
}

pub async fn send_sms(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    mobile: &str,
    area: &str,
    answer: Option<&str>,
) -> Result<PocketSmsResult, String> {
    let area = normalize_area(area);
    let mobile = mobile.trim();
    if !is_valid_mobile(mobile, &area) {
        return Err(if area == "86" {
            "请输入 11 位手机号".to_string()
        } else {
            "请输入有效手机号".to_string()
        });
    }
    let body = match answer.map(str::trim).filter(|value| !value.is_empty()) {
        Some(answer) => json!({ "mobile": mobile, "area": area, "answer": answer }),
        None => json!({
            "mobile": mobile,
            "area": area,
            "businessCode": 1,
            "intelligenceToken": "",
        }),
    };
    let envelope = post(client, gate, device_id, SMS_SEND_URL, &body, None).await?;
    if envelope.status == Some(CAPTCHA_STATUS) {
        let raw = envelope.message.clone().unwrap_or_default();
        let parsed = serde_json::from_str::<Value>(&raw).ok();
        let question = parsed
            .as_ref()
            .and_then(|value| value.get("question"))
            .and_then(Value::as_str)
            .unwrap_or(&raw)
            .to_string();
        let options = parsed
            .as_ref()
            .and_then(|value| value.get("answer"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        return Ok(PocketSmsResult {
            need_captcha: true,
            question,
            options,
            message: "需要完成验证".to_string(),
        });
    }
    if envelope.is_ok() {
        return Ok(PocketSmsResult {
            message: "验证码已发送".to_string(),
            ..PocketSmsResult::default()
        });
    }
    Err(envelope.message_or("验证码发送失败"))
}

pub async fn login_by_code(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    mobile: &str,
    code: &str,
    area: &str,
) -> Result<PocketLoginOutcome, String> {
    let area = normalize_area(area);
    let mobile = mobile.trim();
    let code = code.trim();
    if !is_valid_mobile(mobile, &area) {
        return Err(if area == "86" {
            "请输入 11 位手机号".to_string()
        } else {
            "请输入有效手机号".to_string()
        });
    }
    if code.is_empty() {
        return Err("请输入验证码".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        LOGIN_URL,
        &json!({
            "mobileCodeLogin": { "mobile": mobile, "code": code, "area": area },
            "loginType": "MOBILE_SMS_CODE",
            "deviceToken": "",
        }),
        None,
    )
    .await?;
    let token = envelope_token(&envelope);
    if !envelope.is_ok() || token.is_empty() {
        return Err(envelope.message_or("验证码错误或已过期"));
    }
    finalize_login(client, gate, device_id, token).await
}

/// 丝瓜账号 OAuth 登录：一次性 code 换口袋 token（与官方 App `loginType=SG` 同口径）。
pub async fn login_by_sigua_code(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    code: &str,
) -> Result<PocketLoginOutcome, String> {
    let code = code.trim();
    if code.is_empty() {
        return Err("丝瓜授权 code 为空，请重试".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        LOGIN_URL,
        &json!({
            "loginType": "SG",
            "loginSG": { "sgCode": code },
            "intelligenceToken": "",
            "deviceToken": "",
        }),
        None,
    )
    .await?;
    let token = envelope_token(&envelope);
    if !envelope.is_ok() || token.is_empty() {
        return Err(envelope.message_or("丝瓜账号登录失败"));
    }
    finalize_login(client, gate, device_id, token).await
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketVerifyResult {
    pub valid: bool,
    pub nickname: String,
    pub user_id: String,
    pub level: String,
    pub im_ok: bool,
    pub im_accid: String,
    /// user/info/reload 的 verification；发言门禁依赖它。
    pub verified: bool,
    /// commentStatus + verification 换算的发言状态。
    pub speak: crate::pocket_fanpai::SpeakPermission,
    pub money_ok: bool,
    pub money_pay: f64,
    pub money_free: f64,
    pub money_total: f64,
    pub support: String,
    pub fans: String,
    pub likes: String,
    pub signature: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketCheckInResult {
    pub add_exp: f64,
    pub add_money: f64,
    pub add_support: f64,
    pub days: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketLinkedAccount {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    /// 主号（`bigSmallInfo.bigUserInfo`）为 true；小号为 false。
    pub is_primary: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketAccountList {
    pub active_user_id: String,
    pub accounts: Vec<PocketLinkedAccount>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PocketUserInfo {
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LinkedSwitchResult {
    pub token: String,
    pub user_id: String,
    pub profile: PocketUserInfo,
}

/// 账号动作的分类错误：调用方据此决定是否让当前会话失效。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PocketActionError {
    /// 服务端认定 token 失效，调用方应把当前账号标记为过期并登出。
    Invalid(String),
    /// 业务失败（账号已失效、未绑定等），不清除其它状态。
    Failed(String),
    /// 网络 / 网关错误，保留会话可重试。
    Transport(String),
}

#[derive(Debug, Clone, Copy, Default)]
struct Money {
    money_pay: f64,
    money_free: f64,
    money_total: f64,
}

#[derive(Debug, Clone, Default)]
struct SocialStats {
    fans: String,
    likes: String,
    signature: String,
}

fn user_object(content: &Value) -> serde_json::Map<String, Value> {
    for key in ["userInfo", "user"] {
        if let Some(found) = content.get(key).and_then(Value::as_object) {
            return found.clone();
        }
    }
    content.as_object().cloned().unwrap_or_default()
}

fn pick_user_info(content: Option<&Value>) -> PocketUserInfo {
    let empty = Value::Object(Default::default());
    let object = user_object(content.unwrap_or(&empty));
    PocketUserInfo {
        nickname: profile_text(&object, &["nickname", "nickName", "userName"]),
        avatar: profile_text(&object, &["avatar", "userAvatar"]),
        user_id: profile_text(&object, &["userId", "id"]),
    }
}

fn loose_number_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::String(text)) => text.trim().to_string(),
        _ => String::new(),
    }
}

fn trim_number(number: f64) -> String {
    if number.fract() == 0.0 && number.abs() < 1e15 {
        format!("{}", number as i64)
    } else {
        format!("{number}")
    }
}

fn first_number_map(object: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f64> {
    for key in keys {
        let Some(value) = object.get(*key) else {
            continue;
        };
        let parsed = match value {
            Value::Number(number) => number.as_f64(),
            Value::String(text) => text.trim().parse::<f64>().ok(),
            _ => None,
        };
        if let Some(number) = parsed
            && number.is_finite()
        {
            return Some(number);
        }
    }
    None
}

fn first_number_text(object: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    first_number_map(object, keys)
        .map(trim_number)
        .unwrap_or_default()
}

fn first_string_map(object: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        if let Some(value) = object.get(*key) {
            match value {
                Value::String(text) if !text.trim().is_empty() => {
                    return text.trim().to_string();
                }
                Value::Number(number) => return number.to_string(),
                _ => {}
            }
        }
    }
    String::new()
}

fn optional_int(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value as i64)),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        Value::Bool(flag) => Some(i64::from(*flag)),
        _ => None,
    }
}

fn first_non_empty_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn pick_social_stats(user: &serde_json::Map<String, Value>) -> SocialStats {
    SocialStats {
        fans: first_number_text(user, &["fansNum", "fansTimes", "fans", "follower"]),
        likes: first_number_text(
            user,
            &["likeCount", "bePraisedTimes", "praisedTimes", "likesNum"],
        ),
        signature: first_non_empty_text(user.get("signature"))
            .or_else(|| first_non_empty_text(user.get("autograph")))
            .or_else(|| first_non_empty_text(user.get("introduce")))
            .or_else(|| first_non_empty_text(user.get("description")))
            .unwrap_or_default(),
    }
}

fn non_negative(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => {
            let value = number.as_f64().unwrap_or(0.0);
            if value.is_finite() && value >= 0.0 {
                value
            } else {
                0.0
            }
        }
        Some(Value::String(text)) => {
            let value = text.trim().parse::<f64>().unwrap_or(0.0);
            if value.is_finite() && value >= 0.0 {
                value
            } else {
                0.0
            }
        }
        _ => 0.0,
    }
}

fn pick_money(content: Option<&Value>) -> Money {
    let empty = Value::Object(Default::default());
    let content = content.unwrap_or(&empty);
    let mut money = Money {
        money_pay: non_negative(content.get("moneyPay")),
        money_free: non_negative(content.get("moneyFree")),
        money_total: non_negative(content.get("moneyTotal")),
    };
    if money.money_total <= 0.0 {
        money.money_total = money.money_pay + money.money_free;
    }
    money
}

fn build_account_list(
    content: &Value,
    active_user_id: &str,
    state_nickname: &str,
    state_avatar: &str,
) -> PocketAccountList {
    let info = content
        .get("bigSmallInfo")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut rows: Vec<(&Value, bool)> = Vec::new();
    if let Some(primary) = info.get("bigUserInfo").filter(|value| value.is_object()) {
        rows.push((primary, true));
    }
    if let Some(small) = info.get("smallUserInfo").and_then(Value::as_array) {
        for item in small.iter().filter(|item| item.is_object()) {
            rows.push((item, false));
        }
    }
    let mut accounts: Vec<PocketLinkedAccount> = Vec::new();
    for (row, is_primary) in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let user_id = first_string_map(object, &["userId", "id"]);
        if user_id.is_empty() || accounts.iter().any(|item| item.user_id == user_id) {
            continue;
        }
        accounts.push(PocketLinkedAccount {
            user_id,
            nickname: first_string_map(object, &["nickname", "nickName", "userName"]),
            avatar: first_string_map(object, &["avatar", "userAvatar"]),
            is_primary,
        });
    }
    let active_user_id = active_user_id.to_string();
    if !active_user_id.is_empty() && !accounts.iter().any(|item| item.user_id == active_user_id) {
        accounts.push(PocketLinkedAccount {
            user_id: active_user_id.clone(),
            nickname: state_nickname.to_string(),
            avatar: state_avatar.to_string(),
            is_primary: !accounts.iter().any(|item| item.is_primary),
        });
    }
    PocketAccountList {
        active_user_id,
        accounts,
    }
}

fn api_id(value: &str) -> Value {
    let trimmed = value.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 18
        && trimmed.chars().all(|ch| ch.is_ascii_digit())
        && let Ok(number) = trimmed.parse::<i64>()
    {
        return json!(number);
    }
    json!(trimmed)
}

/// 官方客户端同款密码加密：AES-128-ECB + PKCS#7 补位 + 标准 Base64。
fn encrypt_password(password: &str) -> String {
    let cipher = aes::Aes128::new(GenericArray::from_slice(PASSWORD_AES_KEY));
    let mut data = password.as_bytes().to_vec();
    let pad = 16 - (data.len() % 16);
    data.extend(std::iter::repeat_n(pad as u8, pad));
    for chunk in data.as_chunks_mut::<16>().0 {
        let block = GenericArray::from_mut_slice(chunk);
        cipher.encrypt_block(block);
    }
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// 短信密码登录：密码按官方客户端同款 AES 加密后提交，不落盘。
pub async fn login_by_password(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    mobile: &str,
    password: &str,
) -> Result<PocketLoginOutcome, String> {
    let mobile = mobile.trim();
    if !is_valid_mobile(mobile, "86") {
        return Err("请输入 11 位手机号".to_string());
    }
    if password.trim().is_empty() {
        return Err("请输入密码".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        LOGIN_URL,
        &json!({
            "loginType": "MOBILE_PWD",
            "loginMobile": { "mobile": mobile, "pwd": encrypt_password(password) },
            "intelligenceToken": "",
            "deviceToken": "",
        }),
        None,
    )
    .await?;
    let token = envelope_token(&envelope);
    if !envelope.is_ok() || token.is_empty() {
        return Err(envelope.message_or("手机号不存在或密码不正确"));
    }
    finalize_login(client, gate, device_id, token).await
}

/// 粘贴 Token 登录：先向 `user/info/reload` 校验 token，再返回登录结果。
pub async fn login_by_token(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<PocketLoginOutcome, String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("请输入 token".to_string());
    }
    let envelope = post(
        client,
        gate,
        device_id,
        TOKEN_RELOAD_URL,
        &json!({ "from": "appstart" }),
        Some(token),
    )
    .await?;
    if !envelope.is_ok() {
        if envelope.invalid_token() || envelope.status == Some(401) {
            return Err("token 无效或已过期".to_string());
        }
        return Err(envelope.message_or("token 校验失败"));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    Ok(PocketLoginOutcome {
        token: token.to_string(),
        profile: pick_profile(Some(&content)),
    })
}

/// 向 `user/info/reload` 校验登录状态，并附带互动凭据与钱包统计。
///
/// `Err(ProfileReloadError::Invalid(_))` 表示服务端明确拒绝 token（已过期），
/// 调用方应让当前账号失效；`Transport` 表示网络/协议错误，应保留会话。
pub async fn verify_login(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<PocketVerifyResult, ProfileReloadError> {
    let token = token.trim();
    if token.is_empty() {
        return Ok(PocketVerifyResult {
            message: "未登录口袋48账号".to_string(),
            ..Default::default()
        });
    }
    let envelope = post(
        client,
        gate,
        device_id,
        TOKEN_RELOAD_URL,
        &json!({ "from": "appstart" }),
        Some(token),
    )
    .await
    .map_err(ProfileReloadError::Transport)?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err(ProfileReloadError::Invalid(
            "登录已过期，请重新登录".to_string(),
        ));
    }
    if !envelope.is_ok() {
        return Ok(PocketVerifyResult {
            message: envelope.message_or("token 校验失败"),
            ..Default::default()
        });
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    let info = pick_user_info(Some(&content));
    let user = user_object(&content);
    let social = pick_social_stats(&user);
    let support = first_number_text(&user, &["support"]);
    let verified = user.get("verification") == Some(&Value::Bool(true))
        || optional_int(user.get("verification")) == Some(1);
    let speak =
        crate::pocket_fanpai::speak_permission(optional_int(user.get("commentStatus")), verified);

    let (im_ok, im_accid, im_message) = match im_credentials(client, gate, device_id, token).await {
        Ok(credentials) => (true, credentials.account, String::new()),
        Err(message) => (false, String::new(), message),
    };

    let mut money_ok = false;
    let mut money = Money::default();
    if let Ok(money_envelope) = post(
        client,
        gate,
        device_id,
        USER_MONEY_URL,
        &json!({ "token": token }),
        Some(token),
    )
    .await
        && money_envelope.is_ok()
    {
        money = pick_money(money_envelope.content.as_ref());
        money_ok = true;
    }

    Ok(PocketVerifyResult {
        valid: true,
        nickname: info.nickname,
        user_id: info.user_id,
        level: first_number_text(&user, &["level"]),
        im_ok,
        im_accid,
        verified,
        speak,
        money_ok,
        money_pay: money.money_pay,
        money_free: money.money_free,
        money_total: money.money_total,
        support,
        fans: social.fans,
        likes: social.likes,
        signature: social.signature,
        message: if im_ok {
            "登录有效".to_string()
        } else {
            format!("登录有效，但互动消息凭据获取失败：{im_message}")
        },
    })
}

/// 每日签到；`Invalid` 时调用方应让当前会话过期。
pub async fn check_in(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
) -> Result<PocketCheckInResult, PocketActionError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(PocketActionError::Failed("未登录口袋48账号".to_string()));
    }
    let envelope = post(
        client,
        gate,
        device_id,
        CHECKIN_URL,
        &json!({}),
        Some(token),
    )
    .await
    .map_err(PocketActionError::Transport)?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err(PocketActionError::Invalid(
            "登录已过期，请重新登录".to_string(),
        ));
    }
    if !envelope.is_ok() {
        return Err(PocketActionError::Failed(envelope.message_or("签到失败")));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    Ok(PocketCheckInResult {
        add_exp: non_negative(content.get("addExp")),
        add_money: non_negative(content.get("addMoney")),
        add_support: non_negative(content.get("addSupport")),
        days: non_negative(content.get("days")),
    })
}

/// 读取当前账号绑定的大号 / 小号列表（`user/info/reload` 的 `bigSmallInfo`）。
pub async fn linked_accounts(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    active_user_id: &str,
    state_nickname: &str,
    state_avatar: &str,
) -> Result<PocketAccountList, PocketActionError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(PocketActionError::Failed("未登录口袋48账号".to_string()));
    }
    let envelope = post(
        client,
        gate,
        device_id,
        TOKEN_RELOAD_URL,
        &json!({ "from": "appstart" }),
        Some(token),
    )
    .await
    .map_err(PocketActionError::Transport)?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err(PocketActionError::Invalid(
            "登录已过期，请重新登录".to_string(),
        ));
    }
    if !envelope.is_ok() {
        return Err(PocketActionError::Failed(
            envelope.message_or("获取已绑定账号失败"),
        ));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    Ok(build_account_list(
        &content,
        active_user_id,
        state_nickname,
        state_avatar,
    ))
}

/// 请求服务端切换到大号 / 小号并返回新 token 与资料。
/// 保存凭证与激活账号由调用方（`AccountStore`）负责。
pub async fn switch_linked_account(
    client: &reqwest::Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    target: &PocketLinkedAccount,
) -> Result<LinkedSwitchResult, PocketActionError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(PocketActionError::Failed("未登录口袋48账号".to_string()));
    }
    let envelope = post(
        client,
        gate,
        device_id,
        SWITCH_LINKED_ACCOUNT_URL,
        &json!({ "toUserId": api_id(&target.user_id), "token": token }),
        Some(token),
    )
    .await
    .map_err(PocketActionError::Transport)?;
    if envelope.invalid_token() || envelope.status == Some(401) {
        return Err(PocketActionError::Invalid(
            "登录已过期，请重新登录".to_string(),
        ));
    }
    if !envelope.is_ok() {
        return Err(PocketActionError::Failed(
            envelope.message_or("切换账号失败"),
        ));
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    let next_token = content
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let next_user_id = loose_number_text(content.get("userId"));
    if next_token.is_empty() || (!next_user_id.is_empty() && next_user_id != target.user_id) {
        return Err(PocketActionError::Failed(
            "口袋48返回的切换结果不完整，请重试".to_string(),
        ));
    }
    let info = pick_user_info(Some(&content));
    let profile = PocketUserInfo {
        nickname: if info.nickname.is_empty() {
            target.nickname.clone()
        } else {
            info.nickname
        },
        avatar: if info.avatar.is_empty() {
            target.avatar.clone()
        } else {
            info.avatar
        },
        user_id: if info.user_id.is_empty() {
            if next_user_id.is_empty() {
                target.user_id.clone()
            } else {
                next_user_id
            }
        } else {
            info.user_id
        },
    };
    Ok(LinkedSwitchResult {
        token: next_token,
        user_id: profile.user_id.clone(),
        profile,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_validation_and_masking_match_account_domain() {
        assert!(is_valid_mobile("13800138000", "86"));
        assert!(!is_valid_mobile("1380013800", "86"));
        assert!(!is_valid_mobile("1380013800a", "86"));
        assert!(is_valid_mobile("123456", "+852"));
        assert!(!is_valid_mobile("123", "+852"));
        assert_eq!(normalize_area("+86"), "86");
        assert_eq!(normalize_area(""), "86");
        assert_eq!(mask_mobile("13800138000", "86"), "138****8000");
        assert_eq!(mask_mobile("12345678", "852"), "+852 12****78");
    }

    #[tokio::test]
    async fn validation_fails_before_any_network_request() {
        let client = net::new_client().unwrap();
        let gate = NetGate::new();
        let error = send_sms(&client, &gate, "device", "123", "86", None)
            .await
            .unwrap_err();
        assert!(error.contains("11 位手机号"));
        let error = login_by_code(&client, &gate, "device", "13800138000", "", "86")
            .await
            .unwrap_err();
        assert!(error.contains("请输入验证码"));
    }

    #[test]
    fn parses_profile_variants() {
        let profile = pick_profile(Some(&json!({
            "userInfo": { "nickname": " 测试 ", "userAvatar": "https://img", "userId": "42" }
        })));
        assert_eq!(
            profile,
            PocketProfile {
                nickname: "测试".to_string(),
                avatar: "https://img".to_string(),
                user_id: "42".to_string(),
                ..Default::default()
            }
        );
        assert_eq!(pick_profile(None), PocketProfile::default());
        let full = pick_profile(Some(&json!({
            "userInfo": {
                "nickname": "成员", "userAvatar": "/a.jpg", "userId": 103,
                "level": "12", "roleId": 3, "vip": true,
                "pfUrl": "https://p", "teamLogo": "logo", "badge": [7, "SNH48", ""]
            }
        })));
        assert_eq!(full.user_id, "103");
        assert_eq!(full.level, 12);
        assert_eq!(full.role_id, 3);
        assert!(full.vip);
        assert_eq!(full.pf_url, "https://p");
        assert_eq!(full.team_logo, "logo");
        assert_eq!(full.badge, vec!["7".to_string(), "SNH48".to_string()]);
    }

    #[test]
    fn room_effective_dress_up_content_keeps_snowflake_precision() {
        let parsed = parse_room_effective_dress_up(&json!({
            "pictureFrame": { "pfUrl": " /frame.png " },
            "roomBubble": { "bubbleId": 338785331586015244_i64 },
        }));
        assert_eq!(parsed.avatar_frame, "/frame.png");
        assert_eq!(parsed.bubble_id, "338785331586015244");

        let zero = parse_room_effective_dress_up(&json!({
            "roomBubble": { "bubbleId": 0 },
        }));
        assert_eq!(zero.avatar_frame, "");
        assert_eq!(zero.bubble_id, "");

        let none = parse_room_effective_dress_up(&json!({}));
        assert_eq!(none.avatar_frame, "");
        assert_eq!(none.bubble_id, "");
    }

    #[test]
    fn pocket_origin_check_rejects_prefix_spoofing() {
        assert!(is_pocket_origin(CHECKIN_URL));
        assert!(!is_pocket_origin(&format!(
            "{}://pocketapi.48.cn.invalid/x",
            "https"
        )));
        assert!(!is_pocket_origin(&format!(
            "{}://pocketapi.48.cn@invalid/x",
            "https"
        )));
        assert!(!is_pocket_origin(&format!(
            "{}://pocketapi.48.cn/x",
            "http"
        )));
        assert!(!is_pocket_origin(&format!(
            "{}://pocketapi.48.cn:8443/x",
            "https"
        )));
    }
}
