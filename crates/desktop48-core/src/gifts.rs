//! 口袋48 直播 / 房间送礼与理性消费提醒（对照 Electron `pocket-live-gift.ts` /
//! `pocket-gift-consume.ts` / `live-gift-review-store.ts` / `gift-consume-store.ts`）。
//!
//! 安全边界：
//! - 凭证与路由只留在 Rust；目录接口不回传 crm / sendToRoomId / 房主 serverId 等内部路由。
//! - 送礼请求用一次性客户端（不跟随重定向、不复用连接），结果不明时在请求前就把待核对
//!   记录落盘；之后同账号的直播 / 房间送礼都先被这把锁挡住，直到用户显式核对解除。
//! - 钱包金额按十进制原文严格校验，绝不用四舍五入后的 f64 做余额判断。
//! - 理性消费提醒的配置 / 今日额度接口故障按 APK 兜底：配置默认开启，今日额度失败放行。

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};

use crate::account::AccountStore;
use crate::api::PocketApi;
use crate::pocket_auth::{self, ApiEnvelope as Envelope};
use crate::room_read::RoomCache;

/// 赠送流程需要的最小账号视图：实时读取 `AccountStore` 中的当前会话，token 不进入 DTO。
pub struct GiftPocket<'a> {
    pub api: &'a PocketApi,
    pub account: &'a Mutex<AccountStore>,
    pub data_dir: &'a Path,
    expired: AtomicBool,
}

impl<'a> GiftPocket<'a> {
    pub fn new(api: &'a PocketApi, account: &'a Mutex<AccountStore>, data_dir: &'a Path) -> Self {
        Self {
            api,
            account,
            data_dir,
            expired: AtomicBool::new(false),
        }
    }

    pub fn token(&self) -> Option<String> {
        if self.expired.load(Ordering::Acquire) {
            return None;
        }
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        store
            .session()
            .map(|session| session.token.clone())
            .filter(|token| !token.trim().is_empty())
    }

    pub fn account_key(&self) -> String {
        if self.expired.load(Ordering::Acquire) {
            return "0||0".to_string();
        }
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match store.session() {
            Some(session) => format!("1|{}|{}", session.user_id, session.saved_at_ms),
            None => "0||0".to_string(),
        }
    }

    pub fn user_id(&self) -> String {
        if self.expired.load(Ordering::Acquire) {
            return String::new();
        }
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        store
            .session()
            .map(|session| session.user_id.clone())
            .unwrap_or_default()
    }

    pub fn owner_key(&self) -> String {
        if self.expired.load(Ordering::Acquire) {
            return String::new();
        }
        let store = self
            .account
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(user_id) = store
            .session()
            .map(|session| session.user_id.clone())
            .filter(|user_id| !user_id.is_empty())
        {
            user_id
        } else {
            store.active_id().unwrap_or_default()
        }
    }

    pub fn data_dir(&self) -> &Path {
        self.data_dir
    }

    pub fn expire(&self) {
        self.expired.store(true, Ordering::Release);
    }

    async fn post_gift(&self, url: &str, body: &Value, token: &str) -> Result<Envelope, String> {
        pocket_auth::post_api_envelope(
            &self.api.client,
            &self.api.gate,
            &self.api.device_id,
            url,
            body,
            Some(token),
            &[],
        )
        .await
    }

    async fn post_gift_send(
        &self,
        url: &str,
        body: &Value,
        token: &str,
    ) -> Result<Envelope, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(0)
            .build()
            .map_err(|err| format!("HTTP 客户端初始化失败: {err}"))?;
        pocket_auth::post_api_envelope(
            &client,
            &self.api.gate,
            &self.api.device_id,
            url,
            body,
            Some(token),
            &[],
        )
        .await
    }
}

const LIVE_GIFT_LIST_URL: &str = "https://pocketapi.48.cn/gift/api/v1/gift/list";
const LIVE_GIFT_STATE_URL: &str = "https://pocketapi.48.cn/gift/api/v1/gift/get_receive_gift_state";
const LIVE_GIFT_QUANTITY_URL: &str = "https://pocketapi.48.cn/gift/api/v1/gift/quantity_select";
const LIVE_GIFT_SEND_URL: &str = "https://pocketapi.48.cn/gift/api/v1/gift/send";
const LIVE_ONE_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveOne";
const TOKEN_CHECK_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/info/reload";
const USER_MONEY_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/money";
const CONSUMPTION_CONFIG_URL: &str = "https://pocketapi.48.cn/user/api/v1/consumption/config";
const CONSUMPTION_TODAY_URL: &str = "https://pocketapi.48.cn/user/api/v1/consumption/today";

const ROOM_GIFT_BUSINESS_CODE: i64 = 5;
const TOKEN_INVALID_STATUSES: [i64; 3] = [401003, 401004, 401005];
pub const MAX_LIVE_GIFT_QUANTITY: i64 = 999;
pub const MAX_ROOM_GIFT_QUANTITY: i64 = 100;
pub const ROOM_GIFT_QUANTITIES: [i64; 5] = [1, 20, 48, 60, 99];
pub const GIFT_CONSUME_REMINDER: &str = "理性消费助手提醒：今日鸡腿消耗已达阈值";
const REALNAME_REQUIRED: &str = "该功能仅对实名用户开放，请在口袋48 App 内完成实名认证";
const AUTH_EXPIRED: &str = "登录已过期，请重新登录口袋48账号";
const REVIEW_DIR: &str = "pocket48-live-gift-reviews";
const CONSUME_DIR: &str = "pocket48-gift-consume";
const REVIEW_CORRUPT: &str = "送礼待核对记录异常，请先检查口袋48 App 的送礼记录和余额";
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const RECENT_SEND_WINDOW_MS: u64 = 5_000;

// ===== DTO =====

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveGift {
    pub id: String,
    pub name: String,
    pub image: String,
    pub category: String,
    pub price: i64,
    pub pocket: bool,
    pub stock: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restriction: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveGiftCatalog {
    pub live_id: String,
    pub member_id: String,
    pub member_name: String,
    pub account: String,
    pub verification_issue: String,
    pub gifts: Vec<LiveGift>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomGiftCatalog {
    pub channel_id: String,
    pub member_id: String,
    pub member_name: String,
    pub account: String,
    pub verification_issue: String,
    pub gifts: Vec<LiveGift>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GiftQuantities {
    pub choices: Vec<i64>,
    pub custom: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveGiftPendingReview {
    pub id: String,
    pub created_at: i64,
    pub live_id: String,
    pub member_name: String,
    pub gift_name: String,
    pub quantity: i64,
    pub pocket: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomGiftPendingReview {
    pub id: String,
    pub created_at: i64,
    pub kind: String,
    pub room_id: String,
    pub member_name: String,
    pub gift_name: String,
    pub quantity: i64,
    pub pocket: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum GiftPendingReview {
    Live(LiveGiftPendingReview),
    Room(RoomGiftPendingReview),
}

impl GiftPendingReview {
    fn id(&self) -> &str {
        match self {
            Self::Live(r) => &r.id,
            Self::Room(r) => &r.id,
        }
    }

    fn quantity(&self) -> i64 {
        match self {
            Self::Live(r) => r.quantity,
            Self::Room(r) => r.quantity,
        }
    }

    fn gift_name(&self) -> &str {
        match self {
            Self::Live(r) => &r.gift_name,
            Self::Room(r) => &r.gift_name,
        }
    }

    fn live_id(&self) -> Option<&str> {
        match self {
            Self::Live(r) => Some(&r.live_id),
            Self::Room(_) => None,
        }
    }
}

fn lenient_f64<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        _ => f64::NAN,
    })
}

fn missing_price() -> f64 {
    f64::NAN
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LiveGiftOrder {
    #[serde(default)]
    pub live_id: String,
    #[serde(default)]
    pub member_id: String,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub gift_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub pocket: bool,
    #[serde(default = "missing_price", deserialize_with = "lenient_f64")]
    pub price: f64,
    #[serde(default, deserialize_with = "lenient_f64")]
    pub quantity: f64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RoomGiftOrder {
    #[serde(default)]
    pub channel_id: String,
    #[serde(default)]
    pub member_id: String,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub gift_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub pocket: bool,
    #[serde(default = "missing_price", deserialize_with = "lenient_f64")]
    pub price: f64,
    #[serde(default, deserialize_with = "lenient_f64")]
    pub quantity: f64,
}

// ===== 通用字段解析（对齐 Electron 的宽松/严格口径） =====

fn row(value: Option<&Value>) -> Map<String, Value> {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    }
}

/// JS `id()`：安全整数的 number 或纯数字字符串 → 去空白后的十进制串；仅 1-32 位、无前导 0。
/// 裸 JSON 数字的雪花 ID 由 `arbitrary_precision` 保留原文，按十进制原文接收（等价渲染层 revivePocketId）。
fn id(value: Option<&Value>) -> String {
    let raw = match value {
        Some(Value::Number(n)) => {
            let raw = n.to_string();
            if !raw.is_empty()
                && raw.len() <= 32
                && raw.bytes().all(|b| b.is_ascii_digit())
                && !raw.starts_with('0')
            {
                raw
            } else {
                let parsed = n.as_f64().filter(|f| {
                    f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER as f64
                });
                match parsed {
                    Some(value) if value != 0.0 => format!("{}", value as i64),
                    _ => return String::new(),
                }
            }
        }
        _ => text(value),
    };
    let bytes = raw.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 32
        || bytes[0] == b'0'
        || !bytes.iter().all(u8::is_ascii_digit)
    {
        return String::new();
    }
    raw
}

fn first_id(values: &[Option<&Value>]) -> String {
    for value in values {
        let parsed = id(*value);
        if !parsed.is_empty() {
            return parsed;
        }
    }
    String::new()
}

fn first_text(values: &[Option<&Value>]) -> String {
    for value in values {
        let parsed = text(*value);
        if !parsed.is_empty() {
            return parsed;
        }
    }
    String::new()
}

/// JS 语义的 `Number(...)`（仅用于判别服务端字段的宽容数值）。
fn js_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        Value::Bool(true) => Some(1.0),
        Value::Bool(false) => Some(0.0),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn js_number_eq(value: Option<&Value>, target: f64) -> bool {
    js_number(value).is_some_and(|n| n == target)
}

/// JS `integer()`：number 或全数字字符串 → 非负安全整数；其余返回 -1。
fn integer(value: Option<&Value>) -> i64 {
    let parsed: Option<i128> = match value {
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Some(i as i128)
            } else if let Some(u) = n.as_u64() {
                Some(u as i128)
            } else {
                n.as_f64()
                    .filter(|f| {
                        f.is_finite() && f.fract() == 0.0 && *f >= 0.0 && *f <= i64::MAX as f64
                    })
                    .map(|f| f as i128)
            }
        }
        Some(Value::String(s)) => {
            let t = s.trim();
            if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
                t.parse::<i128>().ok()
            } else {
                None
            }
        }
        _ => None,
    };
    match parsed {
        Some(n) if (0..=MAX_SAFE_INTEGER as i128).contains(&n) => n as i64,
        _ => -1,
    }
}

/// JS `safePositiveId()`：正的安全整数 ID → 十进制字符串；不合法返回空串。
fn safe_positive_id(value: Option<&Value>) -> String {
    let raw = match value {
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                n.as_f64()
                    .filter(|f| f.is_finite() && f.fract() == 0.0)
                    .map(|f| format!("{}", f as i64))
                    .unwrap_or_default()
            }
        }
        _ => text(value),
    };
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return String::new();
    }
    match raw.parse::<i64>() {
        Ok(n) if n > 0 && n <= MAX_SAFE_INTEGER => n.to_string(),
        _ => String::new(),
    }
}

fn safe_positive_id_str(value: &str) -> String {
    safe_positive_id(Some(&Value::String(value.to_string())))
}

fn safe_int_f64(value: f64) -> Option<i64> {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64 {
        Some(value as i64)
    } else {
        None
    }
}

/// JS `String(number)` 语义的整数值（仅用于重复提交键）。
fn number_key_value(value: f64) -> Value {
    match safe_int_f64(value) {
        Some(n) => json!(n),
        None => Value::Null,
    }
}

fn balance_value(value: f64) -> Value {
    match safe_int_f64(value) {
        Some(n) => json!(n),
        None => serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null),
    }
}

// ===== 金额严格解析 =====

fn wallet_amount_raw(raw: &str) -> Option<f64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let (units, fraction) = match raw.split_once('.') {
        Some((u, f)) => {
            if f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (u, f)
        }
        None => (raw, ""),
    };
    if units.is_empty() || !units.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: f64 = raw.parse().ok()?;
    if !n.is_finite() || n > MAX_SAFE_INTEGER as f64 || n < 0.0 {
        return None;
    }
    let trimmed_fraction = fraction.trim_end_matches('0');
    let normalized_units = units.trim_start_matches('0');
    let units = if normalized_units.is_empty() {
        "0"
    } else {
        normalized_units
    };
    let decimal = if trimmed_fraction.is_empty() {
        units.to_string()
    } else {
        format!("{units}.{trimmed_fraction}")
    };
    // JS `String(n)` 对小于 1e-6 的数使用指数形式；与十进制原文必然不等，直接拒绝。
    if n != 0.0 && n < 1e-6 {
        return None;
    }
    let canonical = format!("{n}");
    if canonical != decimal {
        return None;
    }
    Some(n)
}

fn wallet_amount(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => wallet_amount_raw(&n.to_string()),
        Value::String(s) => wallet_amount_raw(s),
        _ => None,
    }
}

fn sum_amounts(a: f64, b: f64) -> Option<f64> {
    let a_str = format!("{a}");
    let b_str = format!("{b}");
    let split = |raw: &str| -> Option<(i128, usize)> {
        let (units, fraction) = match raw.split_once('.') {
            Some((u, f)) => (u, f),
            None => (raw, ""),
        };
        let combined = format!("{units}{fraction}");
        let n: i128 = combined.parse().ok()?;
        Some((n, fraction.len()))
    };
    let (a_val, a_places) = split(&a_str)?;
    let (b_val, b_places) = split(&b_str)?;
    let places = a_places.max(b_places);
    let scale = |value: i128, own: usize| value * 10_i128.pow((places - own) as u32);
    let sum = scale(a_val, a_places).checked_add(scale(b_val, b_places))?;
    let digits = sum.to_string();
    let raw = if places == 0 {
        digits
    } else {
        let padded = format!("{digits:0>width$}", width = places + 1);
        format!(
            "{}.{}",
            &padded[..padded.len() - places],
            &padded[padded.len() - places..]
        )
    };
    wallet_amount_raw(&raw)
}

fn read_verification(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::Bool(true) => Some(true),
        Value::Bool(false) => Some(false),
        Value::Number(n) if n.as_i64() == Some(1) && n.as_f64() == Some(1.0) => Some(true),
        Value::Number(n) if n.as_i64() == Some(0) && n.as_f64() == Some(0.0) => Some(false),
        Value::String(s) if s.trim() == "1" => Some(true),
        Value::String(s) if s.trim() == "0" => Some(false),
        _ => None,
    }
}

// ===== 会话 / HTTP 辅助 =====

fn envelope_ok(envelope: &Envelope) -> bool {
    envelope.status == Some(200) && envelope.success != Some(false)
}

fn token_invalid(envelope: &Envelope) -> bool {
    envelope
        .status
        .is_some_and(|status| TOKEN_INVALID_STATUSES.contains(&status))
}

fn require_session(pocket: &GiftPocket<'_>, token: &str) -> Result<(), String> {
    let current = pocket.token().unwrap_or_default();
    if token.is_empty() || current != token {
        return Err("登录状态已变化，请重新打开礼物面板".to_string());
    }
    Ok(())
}

fn require_unchanged(pocket: &GiftPocket<'_>, token: &str) -> Result<(), String> {
    if pocket.token().as_deref() != Some(token) {
        return Err("登录状态已变化，请重试".to_string());
    }
    Ok(())
}

fn auth_expired(pocket: &GiftPocket<'_>) -> String {
    pocket.expire();
    AUTH_EXPIRED.to_string()
}

/// 读取业务接口并校验登录态 / 生效状态；失败时保留服务端文案。
async fn read_content(
    pocket: &GiftPocket<'_>,
    token: &str,
    url: &str,
    body: &Value,
    fallback: &str,
) -> Result<Value, String> {
    require_session(pocket, token)?;
    let result = pocket.post_gift(url, body, token).await?;
    require_session(pocket, token)?;
    if token_invalid(&result) {
        return Err(auth_expired(pocket));
    }
    if !envelope_ok(&result) || (result.success.is_some() && result.success != Some(true)) {
        return Err(result.message_or(fallback));
    }
    Ok(result.content.unwrap_or(Value::Null))
}

// ===== 礼物目录 =====

struct GiftProfile {
    user: Map<String, Value>,
    verification_issue: String,
}

async fn load_gift_profile(pocket: &GiftPocket<'_>, token: &str) -> Result<GiftProfile, String> {
    let profile = read_content(
        pocket,
        token,
        TOKEN_CHECK_URL,
        &json!({ "from": "appstart" }),
        "获取账号资料失败",
    )
    .await?;
    let top = row(Some(&profile));
    let user_value = match top.get("userInfo") {
        Some(value) if !value.is_null() => value,
        _ => match top.get("user") {
            Some(value) if !value.is_null() => value,
            _ => &profile,
        },
    };
    let user = row(Some(user_value));
    let user_id = first_id(&[user.get("userId"), user.get("id")]);
    if user_id.is_empty() || user_id != pocket.user_id() {
        return Err("无法确认付款账号，请在设置中验证登录后重新打开礼物面板".to_string());
    }
    let verified = read_verification(user.get("verification"));
    let verification_issue = match verified {
        None => "暂时无法确认实名状态，请重新加载".to_string(),
        Some(false) => REALNAME_REQUIRED.to_string(),
        Some(true) => String::new(),
    };
    Ok(GiftProfile {
        user,
        verification_issue,
    })
}

fn normalize_gifts(data: &Value, user: &Map<String, Value>) -> Vec<LiveGift> {
    let mut seen = HashSet::new();
    let mut gifts = Vec::new();
    let groups: Vec<&Value> = match data.as_array() {
        Some(array) => array.iter().collect(),
        None => vec![data],
    };
    for group in groups {
        let group = row(Some(group));
        if js_number_eq(group.get("typeId"), 888.0) {
            continue;
        }
        let Some(items) = group.get("giftList").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let g = row(Some(item));
            if js_number_eq(g.get("typeId"), 888.0)
                || js_number_eq(g.get("isVote"), 1.0)
                || js_number_eq(g.get("additionalData"), 1.0)
                || js_number_eq(g.get("hasSkill"), 1.0)
            {
                continue;
            }
            let gift_id = first_id(&[g.get("giftId"), g.get("id")]);
            let name = first_text(&[g.get("giftName"), g.get("name")]);
            let kind_value = match g.get("isPocketGift") {
                Some(value) if !value.is_null() => Some(value),
                _ => None,
            };
            let kind = match kind_value {
                Some(value) => integer(Some(value)),
                None => 0,
            };
            let pocket = kind == 1;
            let stock = if pocket {
                integer(g.get("giftTotal"))
            } else {
                0
            };
            let price = if pocket { 0 } else { integer(g.get("money")) };
            let key = format!("{gift_id}:{kind}");
            if gift_id.is_empty()
                || name.is_empty()
                || !(0..=1).contains(&kind)
                || seen.contains(&key)
                || price < 0
                || (pocket && stock < 1)
            {
                continue;
            }
            seen.insert(key);
            let restriction = if js_number_eq(g.get("adaptUser"), 1.0)
                && !js_number_eq(user.get("vip"), 1.0)
            {
                Some("VIP 专享".to_string())
            } else if js_number_eq(g.get("adaptUser"), 2.0) && !js_number_eq(user.get("card"), 1.0)
            {
                Some("卡用户专享".to_string())
            } else {
                None
            };
            let category = if pocket {
                "背包".to_string()
            } else {
                let name = text(group.get("typeName"));
                if name.is_empty() {
                    "礼物".to_string()
                } else {
                    name
                }
            };
            gifts.push(LiveGift {
                id: gift_id,
                name,
                image: text(g.get("picPath")),
                category,
                price,
                pocket,
                stock,
                restriction,
            });
        }
    }
    gifts
}

enum LiveGiftRouting {
    Crm(String),
    SendToRoom(String),
}

struct LiveCatalogOutcome {
    catalog: LiveGiftCatalog,
    business_code: i64,
    routing: LiveGiftRouting,
}

async fn load_live_catalog(
    pocket: &GiftPocket<'_>,
    token: &str,
    live_id: &str,
) -> Result<LiveCatalogOutcome, String> {
    if live_id.is_empty() || id(Some(&Value::String(live_id.to_string()))) != live_id {
        return Err("直播 ID 无效".to_string());
    }
    let account = pocket.account_key();
    let detail_body = json!({ "type": 1, "userId": "0", "liveId": live_id });
    let detail_future = read_content(
        pocket,
        token,
        LIVE_ONE_URL,
        &detail_body,
        "直播信息加载失败",
    );
    let profile_future = load_gift_profile(pocket, token);
    let (detail_result, profile_result) = tokio::join!(detail_future, profile_future);
    let detail = detail_result?;
    let profile = profile_result?;

    let live = row(Some(&detail));
    if let Some(value) = live.get("liveId")
        && !value.is_null()
        && id(Some(value)) != live_id
    {
        return Err("直播已结束或发生变化".to_string());
    }
    if let Some(value) = live.get("review")
        && !value.is_null()
        && *value != Value::Bool(false)
        && value.as_str() != Some("false")
        && integer(Some(value)) != 0
    {
        return Err("直播已结束或发生变化".to_string());
    }
    let stream_path = text(live.get("playStreamPath")).to_ascii_lowercase();
    if stream_path.starts_with("http://") || stream_path.starts_with("https://") {
        return Err("直播已结束或发生变化".to_string());
    }
    let host_value = match live.get("user") {
        Some(value) if !value.is_null() => Some(value),
        _ => live.get("userInfo"),
    };
    let host = row(host_value);
    let member_id = first_id(&[host.get("userId"), host.get("id"), live.get("ownerId")]);
    let member_name = first_text(&[
        host.get("userName"),
        host.get("nickName"),
        host.get("nickname"),
    ]);
    let crm = text(live.get("crm"));
    let send_to_room_id = first_id(&[live.get("chatroomId"), live.get("roomId")]);
    if member_id.is_empty()
        || member_name.is_empty()
        || (crm.is_empty() && send_to_room_id.is_empty())
    {
        return Err("无法确认收礼成员或直播间".to_string());
    }
    let business_code = if js_number_eq(live.get("liveType"), 5.0) {
        7
    } else {
        0
    };
    let msg_type = match js_number(profile.user.get("userRole")) {
        Some(role) if [2.0, 3.0, 4.0, 5.0].contains(&role) => 2,
        _ => 1,
    };
    let list_body = json!({
        "memberId": member_id,
        "businessCode": business_code,
        "businessId": live_id,
    });
    let state_body = json!({
        "moduleType": 5,
        "starIds": member_id,
        "msgType": msg_type,
    });
    let (list_result, state_result) = tokio::join!(
        read_content(
            pocket,
            token,
            LIVE_GIFT_LIST_URL,
            &list_body,
            "礼物信息加载失败"
        ),
        read_content(
            pocket,
            token,
            LIVE_GIFT_STATE_URL,
            &state_body,
            "礼物信息加载失败"
        ),
    );
    let data = list_result?;
    let state = row(Some(&state_result?));
    if integer(state.get("receiveGiftStatus")) != 1 {
        let tips = text(state.get("receiveGiftTips"));
        return Err(if tips.is_empty() {
            "当前直播间暂不能收礼".to_string()
        } else {
            tips
        });
    }
    let gifts = normalize_gifts(&data, &profile.user);
    let catalog = LiveGiftCatalog {
        live_id: live_id.to_string(),
        member_id,
        member_name,
        account,
        verification_issue: profile.verification_issue,
        gifts,
    };
    let routing = if !crm.is_empty() {
        LiveGiftRouting::Crm(crm)
    } else {
        LiveGiftRouting::SendToRoom(send_to_room_id)
    };
    Ok(LiveCatalogOutcome {
        catalog,
        business_code,
        routing,
    })
}

/// 直播礼物目录（不回传路由 / 权限凭据）。
pub async fn get_live_gifts(
    pocket: &GiftPocket<'_>,
    live_id: &str,
) -> Result<LiveGiftCatalog, String> {
    let token = pocket.token().unwrap_or_default();
    Ok(load_live_catalog(pocket, &token, live_id).await?.catalog)
}

struct RoomGiftContext {
    channel_id: String,
    server_id: String,
    owner_id: String,
    owner_name: String,
    send_gift: bool,
    has_msg_board: Option<bool>,
}

async fn load_room_context(
    cache: &RoomCache,
    pocket: &GiftPocket<'_>,
    token: &str,
    channel_id: &str,
) -> Result<RoomGiftContext, String> {
    let requested = safe_positive_id_str(channel_id);
    if requested.is_empty() {
        return Err("房间频道 ID 无效".to_string());
    }
    require_session(pocket, token)?;
    // 与房间页 / 直播禁言共用统一 room/info 出口（force 直读）。
    let permission = match cache
        .inspect_permission(
            &pocket.api.client,
            &pocket.api.gate,
            &pocket.api.device_id,
            token,
            &requested,
            true,
        )
        .await
    {
        Ok(Some(permission)) => permission,
        Ok(None) => return Err("礼物信息加载失败".to_string()),
        Err(err) if err.contains("登录已过期") => return Err(auth_expired(pocket)),
        Err(err) => return Err(err),
    };
    require_session(pocket, token)?;
    let echoed = safe_positive_id_str(&permission.channel_id);
    if echoed.is_empty() || echoed != requested {
        return Err("房间已变化，请重新打开礼物面板".to_string());
    }
    let server_id = safe_positive_id_str(&permission.server_id);
    let owner_id = if permission.owner_id > 0 {
        permission.owner_id.to_string()
    } else {
        String::new()
    };
    let owner_name = permission.owner_name.trim().to_string();
    if server_id.is_empty() || owner_id.is_empty() || owner_name.is_empty() {
        return Err("无法确认房主或房间信息，请稍后重试".to_string());
    }
    Ok(RoomGiftContext {
        channel_id: requested,
        server_id,
        owner_id,
        owner_name,
        send_gift: permission.send_gift,
        has_msg_board: permission.has_msg_board,
    })
}
fn assert_room_gift_allowed(context: &RoomGiftContext) -> Result<(), String> {
    if context.has_msg_board == Some(false) {
        return Err("房间已关闭，不能赠送礼物".to_string());
    }
    if !context.send_gift {
        return Err("当前账号暂时不能在本房间赠送礼物".to_string());
    }
    Ok(())
}

async fn load_room_catalog(
    cache: &RoomCache,
    pocket: &GiftPocket<'_>,
    token: &str,
    channel_id: &str,
) -> Result<(RoomGiftCatalog, RoomGiftContext), String> {
    let context_future = load_room_context(cache, pocket, token, channel_id);
    let profile_future = load_gift_profile(pocket, token);
    let (context_result, profile_result) = tokio::join!(context_future, profile_future);
    let context = context_result?;
    let profile = profile_result?;
    assert_room_gift_allowed(&context)?;
    let data = read_content(
        pocket,
        token,
        LIVE_GIFT_LIST_URL,
        &json!({
            "businessCode": ROOM_GIFT_BUSINESS_CODE,
            "memberId": context.owner_id,
        }),
        "礼物信息加载失败",
    )
    .await?;
    let catalog = RoomGiftCatalog {
        channel_id: context.channel_id.clone(),
        member_id: context.owner_id.clone(),
        member_name: context.owner_name.clone(),
        account: pocket.account_key(),
        verification_issue: profile.verification_issue,
        gifts: normalize_gifts(&data, &profile.user),
    };
    Ok((catalog, context))
}

/// 房间礼物目录（不回传 serverId / ownerId 等路由字段）。
pub async fn get_room_gifts(
    cache: &RoomCache,
    pocket: &GiftPocket<'_>,
    channel_id: &str,
) -> Result<RoomGiftCatalog, String> {
    let token = pocket.token().unwrap_or_default();
    Ok(load_room_catalog(cache, pocket, &token, channel_id)
        .await?
        .0)
}

fn normalize_gift_id(gift_id: &str) -> Result<String, String> {
    let normalized = id(Some(&Value::String(gift_id.to_string())));
    if normalized.is_empty() || normalized != gift_id {
        return Err("礼物 ID 无效".to_string());
    }
    Ok(normalized)
}

/// 房间礼物数量取 APK 1.3.6 的客户端固定档位；不依赖直播侧额外的 quantity_select。
pub fn get_room_gift_quantities(gift_id: &str) -> Result<GiftQuantities, String> {
    normalize_gift_id(gift_id)?;
    Ok(GiftQuantities {
        choices: ROOM_GIFT_QUANTITIES.to_vec(),
        custom: true,
    })
}

async fn live_quantities(
    pocket: &GiftPocket<'_>,
    token: &str,
    gift_id: &str,
) -> Result<GiftQuantities, String> {
    let gift_id = normalize_gift_id(gift_id)?;
    let data = row(Some(
        &read_content(
            pocket,
            token,
            LIVE_GIFT_QUANTITY_URL,
            &json!({ "giftId": gift_id }),
            "礼物数量规则加载失败",
        )
        .await?,
    ));
    if let Some(value) = data.get("giftId")
        && !value.is_null()
        && id(Some(value)) != gift_id
    {
        return Err("礼物已变化，请重新选择".to_string());
    }
    let raw_custom = data.get("isCustomQuantity");
    let custom = raw_custom == Some(&Value::Bool(true)) || integer(raw_custom) == 1;
    let custom_undefined = !data.contains_key("isCustomQuantity");
    let custom_valid = raw_custom == Some(&Value::Bool(false)) || integer(raw_custom) == 0;
    if !custom_undefined && !custom && !custom_valid {
        return Err("无法确认礼物数量规则，请重新选择".to_string());
    }
    let items: Vec<&Value> = if custom && !data.contains_key("quantitySelectList") {
        Vec::new()
    } else {
        match data.get("quantitySelectList") {
            Some(Value::Array(list)) => list.iter().collect(),
            _ => return Err("无法确认礼物数量规则，请重新选择".to_string()),
        }
    };
    let mut choices = Vec::new();
    for item in items {
        let item = row(Some(item));
        let n = integer(item.get("quantity"));
        if n > 0 && n <= MAX_LIVE_GIFT_QUANTITY && !choices.contains(&n) {
            choices.push(n);
        }
    }
    if choices.is_empty() && !custom {
        return Err("该礼物暂无可选数量".to_string());
    }
    Ok(GiftQuantities { choices, custom })
}

pub async fn get_live_gift_quantities(
    pocket: &GiftPocket<'_>,
    gift_id: &str,
) -> Result<GiftQuantities, String> {
    let token = pocket.token().unwrap_or_default();
    live_quantities(pocket, &token, gift_id).await
}

// ===== 钱包严格余额 =====

async fn strict_money_total(pocket: &GiftPocket<'_>, token: &str) -> Result<f64, String> {
    let envelope = pocket
        .post_gift(USER_MONEY_URL, &json!({ "token": token }), token)
        .await?;
    if pocket.token().as_deref() != Some(token) {
        return Err("登录状态已变更，请重试".to_string());
    }
    if token_invalid(&envelope) {
        return Err(auth_expired(pocket));
    }
    let data = envelope.content.as_ref();
    let valid_data = data.is_some_and(Value::is_object);
    if !envelope_ok(&envelope)
        || (envelope.success.is_some() && envelope.success != Some(true))
        || !valid_data
    {
        return Err(envelope.message_or("暂时无法确认鸡腿余额"));
    }
    let empty = Map::new();
    let data = data.and_then(Value::as_object).unwrap_or(&empty);
    let total = wallet_amount(data.get("moneyTotal"));
    if let Some(total) = total {
        return Ok(total);
    }
    let pay = wallet_amount(data.get("moneyPay"));
    let free = wallet_amount(data.get("moneyFree"));
    let sum = pay.zip(free).and_then(|(a, b)| sum_amounts(a, b));
    let has_total = data.get("moneyTotal").is_some_and(|v| !v.is_null());
    if has_total || sum.is_none() {
        return Err("暂时无法确认鸡腿余额".to_string());
    }
    Ok(sum.unwrap_or(0.0))
}

/// 独立读取当前账号钱包：目录加载不等待它；钱包故障只返回 `None`，让付费礼物暂不可用。
pub async fn get_live_gift_balance(
    pocket: &GiftPocket<'_>,
    account: &str,
) -> Result<Option<f64>, String> {
    let token = pocket.token().unwrap_or_default();
    require_session(pocket, &token)?;
    if account != pocket.account_key() {
        return Err("账号已变化，请重新打开礼物面板".to_string());
    }
    match strict_money_total(pocket, &token).await {
        Ok(value) => Ok(Some(value)),
        Err(error) => {
            if pocket.token().as_deref() != Some(token.as_str()) {
                Err(error)
            } else {
                Ok(None)
            }
        }
    }
}

// ===== 待核对记录落盘 =====

fn safe_owner(owner: &str) -> String {
    owner
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

fn review_path(dir: &Path, owner: &str) -> PathBuf {
    dir.join(REVIEW_DIR)
        .join(format!("{}.json", safe_owner(owner)))
}

fn bak_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".bak");
    PathBuf::from(name)
}

fn read_json_object(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    parsed.is_object().then_some(parsed)
}

/// 与 Electron SafeJSONFileSync.read 同口径：主文件损坏/非对象时回退 .bak。
fn read_safe_object(path: &Path) -> Option<Value> {
    if let Some(value) = read_json_object(path) {
        return Some(value);
    }
    read_json_object(&bak_path(path))
}

/// 严格版安全读取：主文件与 `.bak` 均不存在才返回 `Ok(None)`；
/// 只要任一文件存在但两者均无法解析为合法 JSON 对象，则 fail-closed 返回错误。
fn read_safe_object_strict(path: &Path) -> Result<Option<Value>, String> {
    if let Some(value) = read_json_object(path) {
        return Ok(Some(value));
    }
    let bak = bak_path(path);
    if let Some(value) = read_json_object(&bak) {
        return Ok(Some(value));
    }
    let is_missing = |target: &Path| {
        matches!(
            fs::metadata(target),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound
        )
    };
    if is_missing(path) && is_missing(&bak) {
        Ok(None)
    } else {
        Err(REVIEW_CORRUPT.to_string())
    }
}

fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let parent = path.parent().ok_or_else(|| "存储路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|err| format!("创建目录失败: {err}"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data");
    let tmp = parent.join(format!(
        "{file_name}.{}.{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let payload = serde_json::to_vec(value).map_err(|err| format!("序列化失败: {err}"))?;
    let result = (|| -> Result<(), String> {
        let mut file = File::create(&tmp).map_err(|err| format!("写入失败: {err}"))?;
        file.write_all(&payload)
            .map_err(|err| format!("写入失败: {err}"))?;
        file.sync_all().map_err(|err| format!("写入失败: {err}"))?;
        drop(file);
        fs::rename(&tmp, path).map_err(|err| format!("写入失败: {err}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn write_safe_json(path: &Path, value: &Value) -> Result<(), String> {
    if path.exists() {
        let bak = bak_path(path);
        fs::copy(path, &bak).map_err(|err| format!("备份失败: {err}"))?;
    }
    atomic_write_json(path, value)
}

fn remove_safe_json(path: &Path) -> Result<(), String> {
    for target in [bak_path(path), path.to_path_buf()] {
        match fs::remove_file(&target) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("删除失败: {err}")),
        }
    }
    Ok(())
}

fn valid_base_pending(pending: &Map<String, Value>) -> bool {
    let id_ok = matches!(pending.get("id"), Some(Value::String(s)) if !s.is_empty());
    let created_ok = pending
        .get("createdAt")
        .and_then(Value::as_f64)
        .is_some_and(|n| n.is_finite() && n >= 0.0);
    let member_ok = matches!(pending.get("memberName"), Some(Value::String(_)));
    let gift_ok = matches!(pending.get("giftName"), Some(Value::String(_)));
    let quantity_ok = integer(pending.get("quantity")) > 0;
    let pocket_ok = matches!(pending.get("pocket"), Some(Value::Bool(_)));
    id_ok && created_ok && member_ok && gift_ok && quantity_ok && pocket_ok
}

fn parse_live_pending(pending: &Map<String, Value>) -> Option<LiveGiftPendingReview> {
    if !valid_base_pending(pending) {
        return None;
    }
    let live_id = match pending.get("liveId") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return None,
    };
    Some(LiveGiftPendingReview {
        id: text(pending.get("id")),
        created_at: pending.get("createdAt").and_then(Value::as_i64)?,
        live_id,
        member_name: pending.get("memberName")?.as_str()?.to_string(),
        gift_name: pending.get("giftName")?.as_str()?.to_string(),
        quantity: integer(pending.get("quantity")),
        pocket: matches!(pending.get("pocket"), Some(Value::Bool(true))),
    })
}

fn parse_room_pending(pending: &Map<String, Value>) -> Option<RoomGiftPendingReview> {
    if !valid_base_pending(pending) {
        return None;
    }
    let kind_ok = pending.get("kind").and_then(Value::as_str) == Some("room");
    let room_id = match pending.get("roomId") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return None,
    };
    if !kind_ok {
        return None;
    }
    Some(RoomGiftPendingReview {
        id: text(pending.get("id")),
        created_at: pending.get("createdAt").and_then(Value::as_i64)?,
        kind: "room".to_string(),
        room_id,
        member_name: pending.get("memberName")?.as_str()?.to_string(),
        gift_name: pending.get("giftName")?.as_str()?.to_string(),
        quantity: integer(pending.get("quantity")),
        pocket: matches!(pending.get("pocket"), Some(Value::Bool(true))),
    })
}

/// 读取该账号尚未解除的待核对赠送；不存在返回 `Ok(None)`，结构异常 fail-closed。
fn read_review(dir: &Path, owner: &str) -> Result<Option<GiftPendingReview>, String> {
    let path = review_path(dir, owner);
    let Some(stored) = read_safe_object_strict(&path)? else {
        return Ok(None);
    };
    let version = stored.get("version").and_then(Value::as_i64);
    let Some(pending) = stored.get("pending").and_then(Value::as_object) else {
        return Err(REVIEW_CORRUPT.to_string());
    };
    match version {
        Some(1) => parse_live_pending(pending)
            .map(GiftPendingReview::Live)
            .map(Some)
            .ok_or_else(|| REVIEW_CORRUPT.to_string()),
        Some(2) => parse_room_pending(pending)
            .map(GiftPendingReview::Room)
            .map(Some)
            .ok_or_else(|| REVIEW_CORRUPT.to_string()),
        _ => Err(REVIEW_CORRUPT.to_string()),
    }
}

/// 请求前同步落盘；写盘失败会返回错误，调用方必须取消发送。
fn begin_review(dir: &Path, owner: &str, review: &GiftPendingReview) -> Result<(), String> {
    let storage = match review {
        GiftPendingReview::Live(item) => json!({ "version": 1, "pending": item }),
        GiftPendingReview::Room(item) => json!({ "version": 2, "pending": item }),
    };
    write_safe_json(&review_path(dir, owner), &storage)
}

fn clear_review(dir: &Path, owner: &str) -> Result<(), String> {
    remove_safe_json(&review_path(dir, owner))
}

fn review_owner(pocket: &GiftPocket<'_>) -> Result<String, String> {
    let owner = pocket.owner_key();
    if owner.is_empty() {
        return Err("无法识别当前账号，请重新登录口袋48账号".to_string());
    }
    Ok(owner)
}

fn review_blocked(review: &GiftPendingReview) -> String {
    format!(
        "请勿重复赠送：{} × {} 的赠送结果待确认，请先在口袋48 App 核对送礼记录和余额，再解除限制",
        review.gift_name(),
        review.quantity()
    )
}

fn release_review(pocket: &GiftPocket<'_>, owner: &str) {
    if let Err(error) = clear_review(pocket.data_dir(), owner) {
        crate::app_log::log_line(&format!(
            "[live-gifts] 清除待核对记录失败，保留锁定: {error}"
        ));
    }
}

/// 当前账号是否有结果待确认的赠送；换号后按新账号隔离。
pub fn get_live_gift_review(
    pocket: &GiftPocket<'_>,
    account: &str,
) -> Result<Option<GiftPendingReview>, String> {
    let token = pocket.token().unwrap_or_default();
    require_session(pocket, &token)?;
    if account != pocket.account_key() {
        return Err("账号已变化，请重新打开礼物面板".to_string());
    }
    let owner = review_owner(pocket)?;
    read_review(pocket.data_dir(), &owner)
}

/// 用户已核对送礼记录和余额后，显式解除当前账号的待确认锁定。
pub fn clear_live_gift_review(
    pocket: &GiftPocket<'_>,
    account: &str,
    review_id: &str,
) -> Result<(), String> {
    let token = pocket.token().unwrap_or_default();
    require_session(pocket, &token)?;
    if account != pocket.account_key() {
        return Err("账号已变化，请重新打开礼物面板".to_string());
    }
    let owner = review_owner(pocket)?;
    let existing = read_review(pocket.data_dir(), &owner)?;
    let Some(review) = existing else {
        return Ok(());
    };
    if review.id() != review_id {
        return Err("待核对记录已变化，请重新打开礼物面板".to_string());
    }
    clear_review(pocket.data_dir(), &owner)
}

// ===== 送礼 =====

struct OrderCheck<'a> {
    member_id: &'a str,
    gift_id: &'a str,
    name: &'a str,
    pocket: bool,
    price: f64,
    quantity: f64,
}

/// 展示与提交共用的校验（与 `src/common/live-gift.ts` 的 giftOrderIssue 同口径）。
pub fn gift_order_issue(
    gift: &LiveGift,
    quantity: f64,
    choices: &GiftQuantities,
    balance: Option<f64>,
    balance_pending: bool,
    max_quantity: i64,
) -> String {
    if let Some(restriction) = gift.restriction.as_ref() {
        return restriction.clone();
    }
    let Some(count) = safe_int_f64(quantity) else {
        return format!("请输入 1–{max_quantity} 的整数");
    };
    if count < 1 || count > max_quantity {
        return format!("请输入 1–{max_quantity} 的整数");
    }
    if !choices.custom && !choices.choices.contains(&count) {
        return "请选择可赠送的数量".to_string();
    }
    if gift.pocket {
        return if count > gift.stock {
            "背包库存不足".to_string()
        } else {
            String::new()
        };
    }
    let Some(balance) = balance else {
        return if balance_pending {
            String::new()
        } else {
            "暂时无法确认鸡腿余额".to_string()
        };
    };
    let total = count as f64 * gift.price as f64;
    let safe = safe_int_f64(total).is_some();
    if !safe || total > balance {
        return "鸡腿不足，请在口袋48 App 内充值".to_string();
    }
    String::new()
}

struct CatalogCheck<'a> {
    member_id: &'a str,
    gifts: &'a [LiveGift],
    verification_issue: &'a str,
    max_quantity: i64,
}

async fn validate_gift_for_send(
    pocket: &GiftPocket<'_>,
    token: &str,
    catalog: CatalogCheck<'_>,
    order: &OrderCheck<'_>,
    limits: &GiftQuantities,
) -> Result<LiveGift, String> {
    if !catalog.verification_issue.is_empty() {
        return Err(catalog.verification_issue.to_string());
    }
    let gift = catalog
        .gifts
        .iter()
        .find(|gift| gift.id == order.gift_id && gift.pocket == order.pocket)
        .cloned();
    let Some(gift) = gift else {
        return Err("成员或礼物信息已变化，请重新选择".to_string());
    };
    if catalog.member_id != order.member_id
        || gift.price as f64 != order.price
        || gift.name != order.name
    {
        return Err("成员或礼物信息已变化，请重新选择".to_string());
    }
    let balance = if gift.pocket {
        None
    } else {
        Some(strict_money_total(pocket, token).await?)
    };
    let issue = gift_order_issue(
        &gift,
        order.quantity,
        limits,
        balance,
        false,
        catalog.max_quantity,
    );
    if !issue.is_empty() {
        return Err(issue);
    }
    Ok(gift)
}

fn assert_session_for_send(
    pocket: &GiftPocket<'_>,
    token: &str,
    account: &str,
) -> Result<(), String> {
    require_session(pocket, token)?;
    if pocket.account_key() != account {
        return Err("账号已切换，请重新确认".to_string());
    }
    Ok(())
}

fn matches_receipt(
    receipt: &Map<String, Value>,
    body: &Map<String, Value>,
    quantity: i64,
    live_id: Option<&str>,
) -> bool {
    if integer(receipt.get("giftNum")) != quantity {
        return false;
    }
    if let Some(value) = receipt.get("acceptUserId")
        && id(Some(value)) != id(body.get("acceptUserId"))
    {
        return false;
    }
    if let Some(value) = receipt.get("giftId")
        && id(Some(value)) != id(body.get("giftId"))
    {
        return false;
    }
    if let Some(value) = receipt.get("businessId")
        && id(Some(value)) != id(body.get("businessId"))
    {
        return false;
    }
    if let Some(expected) = live_id
        && let Some(value) = receipt.get("liveId")
        && id(Some(value)) != expected
    {
        return false;
    }
    if let Some(value) = receipt.get("businessCode")
        && integer(Some(value)) != integer(body.get("businessCode"))
    {
        return false;
    }
    if let Some(value) = receipt.get("isPocketGift")
        && integer(Some(value)) != integer(body.get("isPocketGift"))
    {
        return false;
    }
    if let Some(value) = receipt.get("money")
        && wallet_amount(Some(value)).is_none()
    {
        return false;
    }
    true
}

fn new_id() -> String {
    let bytes: [u8; 16] = rand::random();
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-4{}-a{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Default)]
struct SendState {
    pending: HashSet<String>,
    recent: HashMap<String, u64>,
}

fn send_state() -> &'static Mutex<SendState> {
    static STATE: OnceLock<Mutex<SendState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(SendState::default()))
}

struct PendingGuard {
    owner: String,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        let mut state = send_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.pending.remove(&self.owner);
    }
}

fn begin_gift_send(
    pocket: &GiftPocket<'_>,
    account: &str,
    key: &str,
) -> Result<(String, String, PendingGuard), String> {
    let token = pocket.token().unwrap_or_default();
    require_session(pocket, &token)?;
    if pocket.account_key() != account {
        return Err("账号已切换，请重新打开礼物面板".to_string());
    }
    let owner = pocket.owner_key();
    if owner.is_empty() {
        return Err("无法识别当前账号，请重新登录口袋48账号".to_string());
    }
    if let Some(existing) = read_review(pocket.data_dir(), &owner)? {
        return Err(review_blocked(&existing));
    }
    let mut send_state = send_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = now_ms().max(0) as u64;
    send_state.recent.retain(|_, until| *until > now);
    if send_state.pending.contains(&owner) || send_state.recent.contains_key(key) {
        return Err("请勿重复赠送，请先核对余额和送礼记录".to_string());
    }
    send_state.pending.insert(owner.clone());
    Ok((token, owner.clone(), PendingGuard { owner }))
}

fn sent_result(balance: Option<f64>) -> Value {
    let mut map = Map::new();
    map.insert("status".to_string(), json!("sent"));
    if let Some(balance) = balance {
        map.insert("balance".to_string(), balance_value(balance));
    }
    Value::Object(map)
}

fn uncertain_result(review: &GiftPendingReview) -> Value {
    let pending = serde_json::to_value(review).unwrap_or(Value::Null);
    json!({ "status": "uncertain", "pendingReview": pending })
}

async fn finish_gift_send(
    pocket: &GiftPocket<'_>,
    owner: &str,
    token: &str,
    key: &str,
    review: GiftPendingReview,
    body: Value,
    _guard: PendingGuard,
) -> Result<Value, String> {
    begin_review(pocket.data_dir(), owner, &review)?;
    let response = pocket
        .post_gift_send(LIVE_GIFT_SEND_URL, &body, token)
        .await;
    let Ok(response) = response else {
        return Ok(uncertain_result(&review));
    };
    let Some(status) = response.status else {
        return Ok(uncertain_result(&review));
    };
    if (500..600).contains(&status) {
        return Ok(uncertain_result(&review));
    }
    if TOKEN_INVALID_STATUSES.contains(&status) {
        release_review(pocket, owner);
        pocket.expire();
        return Err(AUTH_EXPIRED.to_string());
    }
    if response.content.is_none()
        && response.success == Some(false)
        && [400, 403, 404, 422].contains(&status)
    {
        release_review(pocket, owner);
        return Err(response.message_or("赠送失败，请重新检查礼物信息"));
    }
    let sent = envelope_ok(&response)
        && (response.success.is_none() || response.success == Some(true))
        && matches_receipt(
            &row(response.content.as_ref()),
            &row(Some(&body)),
            review.quantity(),
            review.live_id(),
        );
    if !sent {
        return Ok(uncertain_result(&review));
    }
    release_review(pocket, owner);
    {
        let mut send_state = send_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = now_ms().max(0) as u64;
        send_state
            .recent
            .insert(key.to_string(), now + RECENT_SEND_WINDOW_MS);
    }
    // 余额只供参考，不参与是否成功的判断；会话已切换时也不再用旧 token 查询。
    let latest_balance = if pocket.token().as_deref() == Some(token) {
        strict_money_total(pocket, token).await.ok()
    } else {
        None
    };
    Ok(sent_result(latest_balance))
}

fn live_duplicate_key(order: &LiveGiftOrder) -> String {
    json!([
        "live",
        order.account,
        order.live_id,
        order.gift_id,
        order.pocket,
        number_key_value(order.quantity),
    ])
    .to_string()
}

fn room_duplicate_key(order: &RoomGiftOrder) -> String {
    json!([
        "room",
        order.account,
        order.channel_id,
        order.gift_id,
        order.pocket,
        number_key_value(order.quantity),
    ])
    .to_string()
}

async fn prepare_live_gift(
    pocket: &GiftPocket<'_>,
    token: &str,
    order: &LiveGiftOrder,
) -> Result<(GiftPendingReview, Value), String> {
    let outcome = load_live_catalog(pocket, token, &order.live_id).await?;
    let limits = live_quantities(pocket, token, &order.gift_id).await?;
    let check = OrderCheck {
        member_id: &order.member_id,
        gift_id: &order.gift_id,
        name: &order.name,
        pocket: order.pocket,
        price: order.price,
        quantity: order.quantity,
    };
    let gift = validate_gift_for_send(
        pocket,
        token,
        CatalogCheck {
            member_id: &outcome.catalog.member_id,
            gifts: &outcome.catalog.gifts,
            verification_issue: &outcome.catalog.verification_issue,
            max_quantity: MAX_LIVE_GIFT_QUANTITY,
        },
        &check,
        &limits,
    )
    .await?;
    assert_session_for_send(pocket, token, &order.account)?;
    let quantity = safe_int_f64(order.quantity).unwrap_or(0);
    let review = GiftPendingReview::Live(LiveGiftPendingReview {
        id: new_id(),
        created_at: now_ms(),
        live_id: outcome.catalog.live_id.clone(),
        member_name: outcome.catalog.member_name.clone(),
        gift_name: gift.name.clone(),
        quantity,
        pocket: gift.pocket,
    });
    let mut body = Map::new();
    body.insert("acceptUserId".to_string(), json!(outcome.catalog.member_id));
    body.insert("businessId".to_string(), json!(outcome.catalog.live_id));
    body.insert("businessCode".to_string(), json!(outcome.business_code));
    body.insert("giftId".to_string(), json!(gift.id));
    body.insert("giftNum".to_string(), json!(quantity));
    body.insert(
        "isPocketGift".to_string(),
        json!(if gift.pocket { 1 } else { 0 }),
    );
    match outcome.routing {
        LiveGiftRouting::Crm(crm) => {
            body.insert("crm".to_string(), json!(crm));
        }
        LiveGiftRouting::SendToRoom(room_id) => {
            body.insert("sendToRoomId".to_string(), json!(room_id));
        }
    }
    Ok((review, Value::Object(body)))
}

pub fn send_live_gift<'a>(
    pocket: &'a GiftPocket<'_>,
    order: LiveGiftOrder,
) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
    let key = live_duplicate_key(&order);
    // 同步占住账号级在途锁：并发调用在返回 future 前就被互斥，与 Electron 立即执行的 Promise 同口径。
    let begun = begin_gift_send(pocket, &order.account, &key);
    Box::pin(async move {
        let (token, owner, guard) = begun?;
        let (review, body) = prepare_live_gift(pocket, &token, &order).await?;
        finish_gift_send(pocket, &owner, &token, &key, review, body, guard).await
    })
}

async fn prepare_room_gift(
    cache: &RoomCache,
    pocket: &GiftPocket<'_>,
    token: &str,
    order: &RoomGiftOrder,
) -> Result<(GiftPendingReview, Value), String> {
    let (catalog, context) = load_room_catalog(cache, pocket, token, &order.channel_id).await?;
    let limits = GiftQuantities {
        choices: ROOM_GIFT_QUANTITIES.to_vec(),
        custom: true,
    };
    let check = OrderCheck {
        member_id: &order.member_id,
        gift_id: &order.gift_id,
        name: &order.name,
        pocket: order.pocket,
        price: order.price,
        quantity: order.quantity,
    };
    let gift = validate_gift_for_send(
        pocket,
        token,
        CatalogCheck {
            member_id: &catalog.member_id,
            gifts: &catalog.gifts,
            verification_issue: &catalog.verification_issue,
            max_quantity: MAX_ROOM_GIFT_QUANTITY,
        },
        &check,
        &limits,
    )
    .await?;
    let gift_id = id(Some(&Value::String(gift.id.clone())));
    let business_id = context.server_id.parse::<i64>().ok().filter(|n| *n > 0);
    let send_to_room_id = context.channel_id.parse::<i64>().ok().filter(|n| *n > 0);
    let (Some(business_id), Some(send_to_room_id)) = (business_id, send_to_room_id) else {
        return Err("房间或礼物信息无效，请稍后重试".to_string());
    };
    if gift_id.is_empty() {
        return Err("房间或礼物信息无效，请稍后重试".to_string());
    }
    assert_session_for_send(pocket, token, &order.account)?;
    let quantity = safe_int_f64(order.quantity).unwrap_or(0);
    let review = GiftPendingReview::Room(RoomGiftPendingReview {
        id: new_id(),
        created_at: now_ms(),
        kind: "room".to_string(),
        room_id: context.channel_id.clone(),
        member_name: catalog.member_name.clone(),
        gift_name: gift.name.clone(),
        quantity,
        pocket: gift.pocket,
    });
    let body = json!({
        "acceptUserId": context.owner_id,
        "businessCode": ROOM_GIFT_BUSINESS_CODE,
        "businessId": business_id,
        "giftId": gift_id,
        "giftNum": quantity,
        "crm": "",
        "isPocketGift": if gift.pocket { 1 } else { 0 },
        "isScore": 0,
        "sendToRoomId": send_to_room_id,
        "tpNum": "0",
    });
    Ok((review, body))
}

pub fn send_room_gift<'a>(
    cache: &'a RoomCache,
    pocket: &'a GiftPocket<'_>,
    order: RoomGiftOrder,
) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
    let key = room_duplicate_key(&order);
    let begun = begin_gift_send(pocket, &order.account, &key);
    Box::pin(async move {
        let (token, owner, guard) = begun?;
        let (review, body) = prepare_room_gift(cache, pocket, &token, &order).await?;
        finish_gift_send(pocket, &owner, &token, &key, review, body, guard).await
    })
}

// ===== 理性消费提醒 =====

fn consume_day_key_at(timestamp_ms: i64) -> String {
    match Local.timestamp_millis_opt(timestamp_ms).single() {
        Some(value) => value.format("%Y-%m-%d").to_string(),
        None => String::new(),
    }
}

pub fn consume_day_key() -> String {
    consume_day_key_at(now_ms())
}

fn consume_path(dir: &Path, owner: &str) -> PathBuf {
    dir.join(CONSUME_DIR)
        .join(format!("{}.json", safe_owner(owner)))
}

fn is_suppressed_today(dir: &Path, owner: &str, date: &str) -> bool {
    let Some(stored) = read_safe_object(&consume_path(dir, owner)) else {
        return false;
    };
    stored.get("date").and_then(Value::as_str) == Some(date)
        && stored.get("consumeChecked") == Some(&Value::Bool(true))
}

fn suppress_today(dir: &Path, owner: &str, date: &str) -> Result<(), String> {
    write_safe_json(
        &consume_path(dir, owner),
        &json!({ "date": date, "consumeChecked": true }),
    )
}

fn consume_require_account(
    pocket: &GiftPocket<'_>,
    account: &str,
) -> Result<(String, String), String> {
    let token = pocket.token().unwrap_or_default();
    if token.is_empty() {
        return Err("登录状态已变化，请重新打开礼物面板".to_string());
    }
    if account != pocket.account_key() {
        return Err("账号已变化，请重新打开礼物面板".to_string());
    }
    let owner = pocket.owner_key();
    if owner.is_empty() {
        return Err("无法识别当前账号，请重新登录口袋48账号".to_string());
    }
    Ok((token, owner))
}

#[derive(Clone, Copy)]
struct ConsumeConfig {
    enabled: bool,
    send_gift: bool,
}

const DEFAULT_CONSUME_CONFIG: ConsumeConfig = ConsumeConfig {
    enabled: true,
    send_gift: true,
};

fn config_from(data: Option<&Value>) -> ConsumeConfig {
    let Some(Value::Object(data)) = data else {
        return DEFAULT_CONSUME_CONFIG;
    };
    let send_gift = data
        .get("scenesConfig")
        .and_then(Value::as_object)
        .and_then(|scenes| scenes.get("sendGift"))
        == Some(&Value::Bool(true));
    ConsumeConfig {
        enabled: data.get("consumptionGlobalEnabled") == Some(&Value::Bool(true)),
        send_gift,
    }
}

fn remainder_from(data: Option<&Value>) -> Option<f64> {
    let Some(Value::Object(data)) = data else {
        return None;
    };
    let Some(raw) = data.get("todayRemainder") else {
        return Some(0.0);
    };
    if raw.is_null() {
        return Some(0.0);
    }
    let value = match raw {
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty()
                || !t
                    .strip_prefix('-')
                    .unwrap_or(t)
                    .bytes()
                    .all(|b| b.is_ascii_digit())
            {
                return None;
            }
            t.parse::<f64>().ok()?
        }
        Value::Number(n) => n.as_f64()?,
        _ => return None,
    };
    value.is_finite().then_some(value)
}

/// 校验信封并返回 content；普通失败返回 None（调用方按默认值兜底）。
fn check_consume_envelope(
    pocket: &GiftPocket<'_>,
    token: &str,
    result: &Envelope,
) -> Result<Option<Value>, String> {
    require_unchanged(pocket, token)?;
    if token_invalid(result) {
        return Err(auth_expired(pocket));
    }
    if !envelope_ok(result) {
        return Ok(None);
    }
    Ok(Some(result.content.clone().unwrap_or(Value::Null)))
}

async fn load_consume_config(
    pocket: &GiftPocket<'_>,
    token: &str,
) -> Result<ConsumeConfig, String> {
    let result = match pocket
        .post_gift(CONSUMPTION_CONFIG_URL, &json!({}), token)
        .await
    {
        Ok(result) => result,
        Err(_) => {
            require_unchanged(pocket, token)?;
            return Ok(DEFAULT_CONSUME_CONFIG);
        }
    };
    let data = check_consume_envelope(pocket, token, &result)?;
    Ok(match data {
        Some(data) => config_from(Some(&data)),
        None => DEFAULT_CONSUME_CONFIG,
    })
}

async fn load_today_remainder(pocket: &GiftPocket<'_>, token: &str) -> Result<Option<f64>, String> {
    let result = match pocket
        .post_gift(CONSUMPTION_TODAY_URL, &json!({}), token)
        .await
    {
        Ok(result) => result,
        Err(_) => {
            require_unchanged(pocket, token)?;
            return Ok(None);
        }
    };
    let data = check_consume_envelope(pocket, token, &result)?;
    Ok(data.as_ref().and_then(|value| remainder_from(Some(value))))
}

/// 送礼前查询是否需要弹出理性消费提醒；返回文案表示需确认，None 表示可直接赠送。
pub async fn get_gift_consume_reminder(
    pocket: &GiftPocket<'_>,
    account: &str,
) -> Result<Option<String>, String> {
    let (token, owner) = consume_require_account(pocket, account)?;
    let config = load_consume_config(pocket, &token).await?;
    require_unchanged(pocket, &token)?;
    if !config.enabled || !config.send_gift {
        return Ok(None);
    }
    if is_suppressed_today(pocket.data_dir(), &owner, &consume_day_key()) {
        return Ok(None);
    }
    let remainder = load_today_remainder(pocket, &token).await?;
    require_unchanged(pocket, &token)?;
    match remainder {
        None => Ok(None),
        Some(value) if value > 0.0 => Ok(None),
        Some(_) => Ok(Some(GIFT_CONSUME_REMINDER.to_string())),
    }
}

/// 用户确认提醒并勾选「今日不再提醒」时记录；写盘失败只记日志，不阻断本次赠送。
pub fn remember_gift_consume_reminder(
    pocket: &GiftPocket<'_>,
    account: &str,
) -> Result<(), String> {
    let (_token, owner) = consume_require_account(pocket, account)?;
    if let Err(error) = suppress_today(pocket.data_dir(), &owner, &consume_day_key()) {
        crate::app_log::log_line(&format!("[gift-consume] 保存今日免提醒失败: {error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir()
                .join(format!("desktop48-{tag}-{}-{unique}", std::process::id()));
            let _ = fs::create_dir_all(&path);
            Self(path)
        }
    }
    impl std::ops::Deref for TempDir {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn parsed(raw: &str) -> Value {
        serde_json::from_str(raw).unwrap()
    }

    #[test]
    fn wallet_amount_keeps_exact_decimal_and_rejects_rounding() {
        assert_eq!(wallet_amount(Some(&parsed("\"50\""))), Some(50.0));
        assert_eq!(wallet_amount(Some(&parsed("50"))), Some(50.0));
        assert_eq!(wallet_amount(Some(&parsed("15.5"))), Some(15.5));
        assert_eq!(wallet_amount(Some(&parsed("49.99"))), Some(49.99));
        // JSON 数字原文保留后，49.999999999999999 不会静默向上舍入成 50。
        let value = parsed(r#"{"moneyTotal":49.999999999999999}"#);
        assert_eq!(wallet_amount(value.get("moneyTotal")), None);
        let value = parsed(r#"{"moneyPay":"49.99","moneyFree":"0.009999999999999"}"#);
        let pay = wallet_amount(value.get("moneyPay")).unwrap();
        let free = wallet_amount(value.get("moneyFree")).unwrap();
        assert_eq!(sum_amounts(pay, free), None);
        assert_eq!(wallet_amount(Some(&parsed("-1"))), None);
        assert_eq!(wallet_amount(Some(&parsed("\"\""))), None);
        assert_eq!(wallet_amount(Some(&parsed("true"))), None);
    }

    #[test]
    fn amounts_sum_exactly() {
        assert_eq!(sum_amounts(12.5, 3.0), Some(15.5));
        assert_eq!(sum_amounts(0.1, 0.2), Some(0.3));
    }

    #[test]
    fn gift_catalog_normalizes_common_and_pocket_gifts() {
        let data = parsed(
            r#"[
              {"typeName":"人气","giftList":[
                {"giftId":9,"giftName":"蛋糕","money":"10","picPath":"/cake.png"},
                {"giftId":9,"giftName":"蛋糕","money":"10","picPath":"/cake.png"},
                {"giftId":10,"giftName":"蛋糕","money":"10","adaptUser":1},
                {"giftId":11,"giftName":"技能","money":"10","hasSkill":1},
                {"giftId":12,"giftName":"附加","money":"10","additionalData":"1"},
                {"giftId":13,"giftName":"空背包","isPocketGift":1,"giftTotal":0},
                {"giftId":14,"giftName":"库存花","isPocketGift":"1","giftTotal":3,"picPath":"/flower.png"}
              ]},
              {"typeId":888,"giftList":[{"giftId":15,"giftName":"误入","money":"10"}]}
            ]"#,
        );
        let user = parsed(r#"{"vip":0,"card":1}"#);
        let gifts = normalize_gifts(&data, user.as_object().unwrap());
        assert_eq!(gifts.len(), 3);
        assert_eq!(gifts[0].id, "9");
        assert_eq!(gifts[0].category, "人气");
        assert_eq!(gifts[1].id, "10");
        assert_eq!(gifts[1].restriction.as_deref(), Some("VIP 专享"));
        assert_eq!(gifts[2].id, "14");
        assert_eq!(gifts[2].category, "背包");
        assert!(gifts[2].pocket);
        assert_eq!(gifts[2].price, 0);
        assert_eq!(gifts[2].stock, 3);
    }

    #[test]
    fn order_issue_matches_shared_rules() {
        let gift = LiveGift {
            id: "9".into(),
            name: "蛋糕".into(),
            image: String::new(),
            category: "人气".into(),
            price: 10,
            pocket: false,
            stock: 0,
            restriction: None,
        };
        let limits = GiftQuantities {
            choices: vec![1, 5],
            custom: false,
        };
        assert_eq!(gift_order_issue(&gift, 1.0, &limits, None, true, 999), "");
        assert!(gift_order_issue(&gift, 2.0, &limits, None, true, 999).contains("数量"));
        assert!(
            gift_order_issue(&gift, 1.0, &limits, None, false, 999)
                .contains("暂时无法确认鸡腿余额")
        );
        assert!(gift_order_issue(&gift, 1.0, &limits, Some(5.0), false, 999).contains("鸡腿不足"));
        assert!(gift_order_issue(&gift, 1.5, &limits, Some(50.0), false, 999).contains("1–999"));
        let pocket = LiveGift {
            pocket: true,
            price: 0,
            stock: 3,
            ..gift
        };
        let custom = GiftQuantities {
            choices: vec![1, 5],
            custom: true,
        };
        assert_eq!(
            gift_order_issue(&pocket, 3.0, &custom, None, false, 100),
            ""
        );
        assert!(gift_order_issue(&pocket, 4.0, &custom, None, false, 100).contains("库存不足"));
    }

    #[test]
    fn review_store_round_trips_and_keeps_legacy_v1() {
        let dir = TempDir::new("d48-gift-review");
        let live = GiftPendingReview::Live(LiveGiftPendingReview {
            id: "review-1".into(),
            created_at: 1_700_000_000_000,
            live_id: "1320895340900847616".into(),
            member_name: "星月".into(),
            gift_name: "蛋糕".into(),
            quantity: 5,
            pocket: false,
        });
        begin_review(&dir, "77", &live).unwrap();
        assert_eq!(read_review(&dir, "77").unwrap(), Some(live.clone()));
        assert_eq!(read_review(&dir, "88").unwrap(), None);
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(review_path(&dir, "77")).unwrap()).unwrap();
        assert_eq!(raw["version"], json!(1));
        assert!(raw["pending"].get("kind").is_none());

        let room = GiftPendingReview::Room(RoomGiftPendingReview {
            id: "room-review-1".into(),
            created_at: 1_700_000_000_000,
            kind: "room".into(),
            room_id: "1311973".into(),
            member_name: "星河".into(),
            gift_name: "蛋糕".into(),
            quantity: 20,
            pocket: false,
        });
        begin_review(&dir, "77", &room).unwrap();
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(review_path(&dir, "77")).unwrap()).unwrap();
        assert_eq!(raw["version"], json!(2));
        assert_eq!(read_review(&dir, "77").unwrap(), Some(room));
        clear_review(&dir, "77").unwrap();
        assert_eq!(read_review(&dir, "77").unwrap(), None);
        assert!(!review_path(&dir, "77").exists());
        assert!(!bak_path(&review_path(&dir, "77")).exists());
    }

    #[test]
    fn review_store_fails_closed_on_corrupt_structure() {
        let dir = TempDir::new("d48-gift-review-corrupt");
        let path = review_path(&dir, "77");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"version":99,"pending":{}}"#).unwrap();
        assert!(read_review(&dir, "77").is_err());
        fs::write(
            &path,
            r#"{"version":2,"pending":{"id":"x","createdAt":1,"kind":"room","roomId":"","memberName":"a","giftName":"b","quantity":1,"pocket":false}}"#,
        )
        .unwrap();
        assert!(read_review(&dir, "77").is_err());
    }

    #[test]
    fn consume_store_only_suppresses_today() {
        let dir = TempDir::new("d48-gift-consume");
        assert!(!is_suppressed_today(&dir, "77", "2026-12-20"));
        suppress_today(&dir, "77", "2026-12-20").unwrap();
        assert!(is_suppressed_today(&dir, "77", "2026-12-20"));
        assert!(!is_suppressed_today(&dir, "77", "2026-12-21"));
        assert!(!is_suppressed_today(&dir, "88", "2026-12-20"));
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(consume_path(&dir, "77")).unwrap()).unwrap();
        assert_eq!(raw, json!({ "date": "2026-12-20", "consumeChecked": true }));
        // 损坏记录按未设置处理。
        fs::write(consume_path(&dir, "88"), "{broken").unwrap();
        assert!(!is_suppressed_today(&dir, "88", "2026-12-20"));
    }

    #[test]
    fn consume_config_and_remainder_defaults() {
        assert!(config_from(None).enabled && config_from(None).send_gift);
        let disabled =
            parsed(r#"{"consumptionGlobalEnabled":false,"scenesConfig":{"sendGift":true}}"#);
        assert!(!config_from(Some(&disabled)).enabled);
        let no_scene = parsed(r#"{"consumptionGlobalEnabled":true,"scenesConfig":{}}"#);
        assert!(!config_from(Some(&no_scene)).send_gift);
        assert_eq!(remainder_from(Some(&parsed("{}"))), Some(0.0));
        assert_eq!(
            remainder_from(Some(&parsed(r#"{"todayRemainder":"-5"}"#))),
            Some(-5.0)
        );
        assert_eq!(
            remainder_from(Some(&parsed(r#"{"todayRemainder":0}"#))),
            Some(0.0)
        );
        assert_eq!(remainder_from(Some(&parsed("[]"))), None);
    }

    #[test]
    fn ids_and_receipts_keep_snowflakes() {
        let snowflake = json!("266587487300567040");
        assert_eq!(id(Some(&snowflake)), "266587487300567040");
        let float_int = parsed(r#"{"id":555.0}"#);
        assert_eq!(id(float_int.get("id")), "555");
        let exponent = parsed(r#"{"id":1e2}"#);
        assert_eq!(id(exponent.get("id")), "100");
        let numeric_snowflake = parsed(r#"{"giftId":266587487300567040}"#);
        assert_eq!(id(numeric_snowflake.get("giftId")), "266587487300567040");
        assert_eq!(safe_positive_id(Some(&json!(555))), "555");
        assert_eq!(
            safe_positive_id(Some(&json!(9_007_199_254_740_992_u64))),
            ""
        );
        assert_eq!(safe_positive_id(Some(&json!("abc"))), "");
        let receipt = parsed(r#"{"giftNum":"5"}"#);
        let body = parsed(
            r#"{"acceptUserId":"123","giftId":"9","businessId":"100","businessCode":0,"isPocketGift":0}"#,
        );
        assert!(matches_receipt(
            receipt.as_object().unwrap(),
            body.as_object().unwrap(),
            5,
            Some("100"),
        ));
        let bad = parsed(r#"{"giftNum":5,"giftId":"10"}"#);
        assert!(!matches_receipt(
            bad.as_object().unwrap(),
            body.as_object().unwrap(),
            5,
            Some("100"),
        ));
    }

    #[test]
    fn read_review_fails_closed_when_primary_and_backup_corrupt() {
        let dir = std::env::temp_dir().join(format!(
            "desktop48_gift_review_corrupt_{}_{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::create_dir_all(&dir);
        let owner = "12345";
        assert_eq!(read_review(&dir, owner), Ok(None));

        let primary = review_path(&dir, owner);
        let backup = bak_path(&primary);
        fs::create_dir_all(primary.parent().unwrap()).unwrap();

        fs::write(&primary, b"{broken json").unwrap();
        assert_eq!(read_review(&dir, owner), Err(REVIEW_CORRUPT.to_string()));

        fs::write(&backup, b"not json either").unwrap();
        assert_eq!(read_review(&dir, owner), Err(REVIEW_CORRUPT.to_string()));

        let valid = json!({
            "version": 1,
            "pending": {
                "id": "rev-1",
                "createdAt": 1_700_000_000_000_i64,
                "liveId": "999",
                "memberName": "成员A",
                "giftName": "荧光棒",
                "quantity": 1,
                "pocket": false
            }
        });
        fs::write(&backup, serde_json::to_vec(&valid).unwrap()).unwrap();
        assert!(matches!(
            read_review(&dir, owner),
            Ok(Some(GiftPendingReview::Live(_)))
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
