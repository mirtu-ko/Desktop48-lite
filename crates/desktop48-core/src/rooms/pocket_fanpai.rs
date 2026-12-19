//! 口袋48 翻牌（提问）：价格表 / 发言门禁 / 提交（对照旧 Tauri 版 `pocket_fanpai.rs`）。
//!
//! 三道闸门按 Android 的顺序过：**实名**（入口）→ **commentStatus**（提交）→ **服务端**。
//! 渲染层负责把用户能看懂的原因显示出来，这里只保证「不该发出去的请求没有发出去」。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::net::NetGate;
use crate::pocket_auth;

const FANPAI_COST_URL: &str = "https://pocketapi.48.cn/idolanswer/api/idolanswer/v2/custom/index";
const FANPAI_QUESTION_URL: &str =
    "https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/question";

/// 发言门禁缓存：一次提交流程会问两遍（弹窗前 + 提交兜底），只该打一次接口。
const SPEAK_CACHE_MS: u64 = 30_000;
/// 同成员同内容的防重窗口（Android 用单例去重表，桌面端只挡连点）。
const DUPLICATE_WINDOW_MS: u64 = 10_000;
/// Android 输入框硬上限。
const MAX_CONTENT_LENGTH: usize = 200;

/// commentStatus 语义：99 正常 / 44 未实名或禁言 / 1 未实名 / 0 未绑手机。
const SPEAK_OK: i64 = 99;
const SPEAK_REALNAME_OR_MUTED: i64 = 44;
const SPEAK_REALNAME: i64 = 1;
const SPEAK_NEED_PROFILE: i64 = 0;

/// `commentStatus` + 实名状态 → 能否发言。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakPermission {
    pub allowed: bool,
    pub reason: String,
    pub message: String,
    pub comment_status: i64,
    pub verified: bool,
}

impl Default for SpeakPermission {
    /// 未登录 / 校验失败时沿用「未知 → 放行」：不误报禁言，提交时以服务端为准。
    fn default() -> Self {
        speak_permission(None, false)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FanpaiCost {
    pub answer_type: i64,
    pub base_cost: i64,
    pub normal_cost: i64,
    pub private_cost: i64,
    pub anonymity_cost: i64,
    pub status: i64,
}

#[derive(Deserialize, Default, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FanpaiQuestionInput {
    pub member_id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub answer_type: i64,
    #[serde(default, rename = "type")]
    pub scope: i64,
    #[serde(default)]
    pub cost: i64,
    /// 页面已经拉过价格表时可以带上来，省一次往返。
    #[serde(default)]
    pub costs: Vec<FanpaiCost>,
}

/// 提问成功结果：`totalMoney` 为服务端返回的剩余鸡腿总数。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FanpaiSubmitResult {
    pub total_money: i64,
    pub cost: i64,
}

struct SpeakCache {
    token: String,
    at: u64,
    value: SpeakPermission,
}

static SPEAK_CACHE: Mutex<Option<SpeakCache>> = Mutex::new(None);
static RECENT_SUBMISSIONS: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn natural(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value as i64))
            .unwrap_or(0)
            .max(0),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(0).max(0),
        _ => 0,
    }
}

/// 整数取值；缺失 / 非整数返回 `None`（风控里 0 有含义，不能和「缺失」混为一谈）。
fn optional_int(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

/// 数字型 ID 按 JS 习惯还原（服务端接受 number 或字符串）。
fn api_id(value: &str) -> Value {
    match value.trim().parse::<i64>() {
        Ok(number) => json!(number),
        Err(_) => json!(value.trim()),
    }
}

/// `commentStatus` + 实名状态 → 能否发言（分派规则对齐旧版 `pocket_fanpai.rs`）。
pub fn speak_permission(comment_status: Option<i64>, verified: bool) -> SpeakPermission {
    let status = comment_status.unwrap_or(-1);
    let deny = |reason: &str, message: &str| SpeakPermission {
        allowed: false,
        reason: reason.to_string(),
        message: message.to_string(),
        comment_status: status,
        verified,
    };
    match comment_status {
        // 拿不到状态就放行，交给服务端兜底。
        None => SpeakPermission {
            allowed: true,
            reason: "unknown".to_string(),
            message: String::new(),
            comment_status: -1,
            verified,
        },
        Some(SPEAK_OK) => SpeakPermission {
            allowed: true,
            reason: String::new(),
            message: String::new(),
            comment_status: status,
            verified,
        },
        Some(SPEAK_REALNAME_OR_MUTED) if verified => deny("muted", "您已被禁言，暂时无法提问"),
        Some(SPEAK_REALNAME_OR_MUTED) | Some(SPEAK_REALNAME) => deny(
            "realname",
            "该功能仅对实名用户开放，请在口袋48 App 内完成实名认证",
        ),
        Some(SPEAK_NEED_PROFILE) => deny("profile", "请先在口袋48 App 内绑定手机并完成实名认证"),
        Some(_) => SpeakPermission {
            allowed: true,
            reason: "unknown".to_string(),
            message: String::new(),
            comment_status: status,
            verified,
        },
    }
}

/// 翻牌入口闸门：**先过实名**，再看 commentStatus（Android 的 `/memberflipcard/ask` 拦截器）。
pub fn fanpai_permission(comment_status: Option<i64>, verified: bool) -> SpeakPermission {
    if !verified {
        return SpeakPermission {
            allowed: false,
            reason: "realname".to_string(),
            message: "该功能仅对实名用户开放，请实名认证后使用完整功能".to_string(),
            comment_status: comment_status.unwrap_or(-1),
            verified,
        };
    }
    speak_permission(comment_status, verified)
}

/// 当前账号的发言门禁结论（`fresh` 跳过 30s 缓存）。
pub async fn speak_permission_of(
    client: &Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    fresh: bool,
    fanpai: bool,
) -> Result<SpeakPermission, String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("请先登录口袋48账号".to_string());
    }
    if !fresh
        && let Ok(guard) = SPEAK_CACHE.lock()
        && let Some(cache) = guard.as_ref()
        && cache.token == token
        && now_ms().saturating_sub(cache.at) < SPEAK_CACHE_MS
    {
        return Ok(cache.value.clone());
    }
    let content = match pocket_auth::reload_user_content(client, gate, device_id, token).await {
        Ok(content) => content,
        Err(err) => {
            // 登录类错误照常抛出；资料接口抖动一律「未知 → 放行」。
            if err.contains("登录已过期") || err.contains("登录状态已变更") {
                return Err(err);
            }
            return Ok(speak_permission(None, false));
        }
    };
    let user = user_map(&content);
    let comment_status = optional_int(user.get("commentStatus"));
    let verified = user.get("verification") == Some(&Value::Bool(true))
        || optional_int(user.get("verification")) == Some(1);
    let value = if fanpai {
        fanpai_permission(comment_status, verified)
    } else {
        speak_permission(comment_status, verified)
    };
    if let Ok(mut guard) = SPEAK_CACHE.lock() {
        *guard = Some(SpeakCache {
            token: token.to_string(),
            at: now_ms(),
            value: value.clone(),
        });
    }
    Ok(value)
}

fn user_map(content: &Value) -> Map<String, Value> {
    for key in ["userInfo", "user"] {
        if let Some(object) = content.get(key).and_then(Value::as_object) {
            return object.clone();
        }
    }
    content.as_object().cloned().unwrap_or_default()
}

/// 发一个需登录的口袋 POST 并返回 `content`；保留旧版 `post_room` 的失败兜底文案。
async fn post_content(
    client: &Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    url: &str,
    body: &Value,
    fallback_error: &str,
) -> Result<Value, String> {
    if token.trim().is_empty() {
        return Err("请先登录口袋48账号".to_string());
    }
    match pocket_auth::call_api_detailed(client, gate, device_id, token, url, body, &[]).await {
        Ok(content) => Ok(content),
        Err((message, _)) => {
            if message == pocket_auth::API_FAILURE_FALLBACK {
                Err(fallback_error.to_string())
            } else {
                Err(message)
            }
        }
    }
}

/// 翻牌价格表（只保留 1 文字 / 2 语音 / 3 视频）。
pub async fn costs(
    client: &Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    member_id: &str,
) -> Result<Vec<FanpaiCost>, String> {
    let content = post_content(
        client,
        gate,
        device_id,
        token,
        FANPAI_COST_URL,
        &json!({ "memberId": api_id(member_id) }),
        "获取翻牌价格失败",
    )
    .await?;
    let rows = content
        .get("customs")
        .and_then(Value::as_array)
        .or_else(|| content.get("list").and_then(Value::as_array))
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    Ok(rows
        .iter()
        .filter_map(|row| {
            let object = row.as_object()?;
            let answer_type = natural(object.get("answerType"));
            if !(1..=3).contains(&answer_type) {
                return None;
            }
            Some(FanpaiCost {
                answer_type,
                base_cost: natural(object.get("baseCost")),
                normal_cost: natural(object.get("normalCost")),
                private_cost: natural(object.get("privateCost")),
                anonymity_cost: natural(object.get("anonymityCost")),
                status: natural(object.get("status")),
            })
        })
        .collect())
}

/// 最低鸡腿：公开看 normalCost、匿名看 anonymityCost、其余（私密）看 privateCost。
pub fn min_cost_for(cost: &FanpaiCost, scope: i64) -> i64 {
    match scope {
        1 => cost.normal_cost,
        3 => cost.anonymity_cost,
        _ => cost.private_cost,
    }
}

/// 提交翻牌提问：校验 → 价格 → 余额 → 发言门禁 → 防重 → 提交。
pub async fn submit(
    client: &Client,
    gate: &NetGate,
    device_id: &str,
    token: &str,
    input: &FanpaiQuestionInput,
) -> Result<FanpaiSubmitResult, String> {
    let member_id = input.member_id.trim().to_string();
    if member_id.is_empty() {
        return Err("成员无效".to_string());
    }
    let content = input.content.trim().to_string();
    if content.is_empty() {
        return Err("内容不能为空".to_string());
    }
    if content.chars().count() > MAX_CONTENT_LENGTH {
        return Err("不能超过200字".to_string());
    }
    if !(1..=3).contains(&input.answer_type) {
        return Err("请选择回答形式".to_string());
    }
    if !(1..=3).contains(&input.scope) {
        return Err("请选择公开范围".to_string());
    }
    if input.cost <= 0 {
        return Err("请输入鸡腿".to_string());
    }
    let request_token = token.trim();
    if request_token.is_empty() {
        return Err("请先登录口袋48账号".to_string());
    }
    let price_list = if input.costs.is_empty() {
        costs(client, gate, device_id, request_token, &member_id).await?
    } else {
        input.costs.clone()
    };
    let Some(price) = price_list
        .iter()
        .find(|item| item.answer_type == input.answer_type)
    else {
        return Err("该成员暂不支持这种回答形式".to_string());
    };
    let minimum = min_cost_for(price, input.scope);
    if minimum > input.cost {
        return Err(format!("低于设定鸡腿数（最低 {minimum}）"));
    }
    if let Ok(balance) = pocket_auth::money_total(client, gate, device_id, request_token).await
        && balance < input.cost as f64
    {
        return Err("鸡腿不足请充值".to_string());
    }
    let permission =
        speak_permission_of(client, gate, device_id, request_token, false, true).await?;
    if !permission.allowed {
        return Err(permission.message);
    }
    let guard_key = acquire_duplicate_guard(request_token, &member_id, &content)?;
    let result = post_content(
        client,
        gate,
        device_id,
        request_token,
        FANPAI_QUESTION_URL,
        &json!({
            "type": input.scope,
            "answerType": input.answer_type,
            "content": content,
            "cost": input.cost,
            "memberId": api_id(&member_id),
        }),
        "提问失败",
    )
    .await;
    let content = match result {
        Ok(content) => content,
        Err(error) => {
            release_duplicate_guard(&guard_key);
            return Err(error);
        }
    };
    let total_money = content
        .get("totalMoney")
        .map(|value| natural(Some(value)))
        .unwrap_or(0);
    Ok(FanpaiSubmitResult {
        total_money,
        cost: input.cost,
    })
}

fn acquire_duplicate_guard(token: &str, member_id: &str, content: &str) -> Result<String, String> {
    let key = format!("{token}\n{member_id}\n{content}");
    let now = now_ms();
    let mut guard = RECENT_SUBMISSIONS
        .lock()
        .map_err(|_| "翻牌提交状态异常".to_string())?;
    let entries = guard.get_or_insert_with(HashMap::new);
    entries.retain(|_, at| now.saturating_sub(*at) <= DUPLICATE_WINDOW_MS);
    if entries.contains_key(&key) {
        return Err("请勿重复提交".to_string());
    }
    entries.insert(key.clone(), now);
    Ok(key)
}

fn release_duplicate_guard(key: &str) {
    if let Ok(mut guard) = RECENT_SUBMISSIONS.lock()
        && let Some(entries) = guard.as_mut()
    {
        entries.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speak_gate_maps_comment_status() {
        assert!(speak_permission(Some(99), false).allowed);
        assert_eq!(speak_permission(Some(44), false).reason, "realname");
        assert_eq!(speak_permission(Some(44), true).reason, "muted");
        assert_eq!(speak_permission(Some(1), true).reason, "realname");
        assert_eq!(speak_permission(Some(0), true).reason, "profile");
        assert!(speak_permission(None, false).allowed);
    }

    #[test]
    fn fanpai_entry_requires_realname() {
        let blocked = fanpai_permission(Some(99), false);
        assert!(!blocked.allowed);
        assert!(blocked.message.contains("实名"));
        assert!(fanpai_permission(Some(99), true).allowed);
    }

    #[test]
    fn min_cost_picks_by_scope() {
        let cost = FanpaiCost {
            answer_type: 1,
            base_cost: 100,
            normal_cost: 200,
            private_cost: 500,
            anonymity_cost: 900,
            status: 1,
        };
        assert_eq!(min_cost_for(&cost, 1), 200);
        assert_eq!(min_cost_for(&cost, 2), 500);
        assert_eq!(min_cost_for(&cost, 3), 900);
    }

    #[test]
    fn duplicate_guard_blocks_repeat_then_releases() {
        let key = acquire_duplicate_guard("token", "m1", "内容").expect("first");
        assert!(acquire_duplicate_guard("token", "m1", "内容").is_err());
        release_duplicate_guard(&key);
        assert!(acquire_duplicate_guard("token", "m1", "内容").is_ok());
    }

    #[test]
    fn natural_reads_numbers_and_strings() {
        assert_eq!(natural(Some(&json!("42"))), 42);
        assert_eq!(natural(Some(&json!(7))), 7);
        assert_eq!(natural(Some(&json!(-1))), 0);
        assert_eq!(optional_int(Some(&json!(-1))), Some(-1));
        assert_eq!(optional_int(Some(&json!(true))), None);
    }

    #[tokio::test]
    async fn submit_validates_before_network() {
        let client = crate::net::new_client().unwrap();
        let gate = NetGate::new();
        let base = FanpaiQuestionInput {
            member_id: "100".to_string(),
            content: "你好".to_string(),
            answer_type: 1,
            scope: 1,
            cost: 10,
            costs: vec![FanpaiCost {
                answer_type: 1,
                base_cost: 1,
                normal_cost: 10,
                private_cost: 20,
                anonymity_cost: 30,
                status: 1,
            }],
        };
        let cases: Vec<(FanpaiQuestionInput, &str)> = vec![
            (
                FanpaiQuestionInput {
                    member_id: " ".into(),
                    ..base.clone()
                },
                "成员无效",
            ),
            (
                FanpaiQuestionInput {
                    content: " ".into(),
                    ..base.clone()
                },
                "内容不能为空",
            ),
            (
                FanpaiQuestionInput {
                    content: "字".repeat(201),
                    ..base.clone()
                },
                "不能超过200字",
            ),
            (
                FanpaiQuestionInput {
                    answer_type: 4,
                    ..base.clone()
                },
                "请选择回答形式",
            ),
            (
                FanpaiQuestionInput {
                    scope: 0,
                    ..base.clone()
                },
                "请选择公开范围",
            ),
            (
                FanpaiQuestionInput {
                    cost: 0,
                    ..base.clone()
                },
                "请输入鸡腿",
            ),
            (
                FanpaiQuestionInput {
                    costs: vec![FanpaiCost {
                        answer_type: 2,
                        base_cost: 1,
                        normal_cost: 10,
                        private_cost: 20,
                        anonymity_cost: 30,
                        status: 1,
                    }],
                    ..base.clone()
                },
                "该成员暂不支持这种回答形式",
            ),
            (
                FanpaiQuestionInput {
                    cost: 9,
                    ..base.clone()
                },
                "低于设定鸡腿数（最低 10）",
            ),
        ];
        for (input, expected) in cases {
            let error = submit(&client, &gate, "device", "token", &input)
                .await
                .unwrap_err();
            assert_eq!(error, expected);
        }
        let error = submit(&client, &gate, "device", " ", &base)
            .await
            .unwrap_err();
        assert_eq!(error, "请先登录口袋48账号");
    }
}
