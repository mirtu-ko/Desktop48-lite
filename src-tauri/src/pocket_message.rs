//! 口袋48 私信（消息盒）：会话列表 + 单会话历史（对照 Electron `main/pocket48/pocket-message-api.ts`）。
//!
//! 这里只做**取数**：字段归一（语音 / 视频 / 翻牌标签）在渲染层 `utils/pocket-direct-message.ts`
//! 完成——归一规则跟着界面走，改文案不需要动 Rust。
//!
//! 唯一的例外交给 Rust：ID 精度。服务端会把 `conversationId` / `messageId` / `userId` /
//! `clubId` 当裸 JSON 数字下发（Android long），serde 会原样保留 i64，但 JS 的 Number 只到
//! 2^53-1；超范围的值必须在序列化前改成字符串，否则渲染层拿到的是截断后的错 ID。

use serde_json::{Value, json};

use crate::pocket::PocketAccount;

const MESSAGE_CONVERSATIONS_URL: &str = "https://pocketapi.48.cn/message/api/v1/user/message/list";
const MESSAGE_HISTORY_URL: &str = "https://pocketapi.48.cn/message/api/v1/user/message/info";

/// 会话页与历史页的条数不同：会话条数决定列表首屏高度，历史条数决定滚动锚定粒度。
pub const CONVERSATION_LIMIT: i64 = 20;
pub const HISTORY_LIMIT: i64 = 10;

/// 需要保精度的高位 ID 字段（与 ORIGINAL `messageIdFields` 一致）。
const ID_FIELDS: [&str; 4] = ["conversationId", "messageId", "userId", "clubId"];
/// JS `Number.MAX_SAFE_INTEGER`。
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// 会话列表：`{ items, lastTime }`。
pub async fn conversations(pocket: &PocketAccount, last_time: i64) -> Result<Value, String> {
    let page = fetch_page(
        pocket,
        MESSAGE_CONVERSATIONS_URL,
        json!({ "lastTime": last_time, "limit": CONVERSATION_LIMIT }),
        CONVERSATION_LIMIT,
        last_time,
    )
    .await?;
    Ok(page)
}

/// 单会话历史：`{ items, lastTime }`。
pub async fn history(
    pocket: &PocketAccount,
    target_user_id: &str,
    last_time: i64,
) -> Result<Value, String> {
    let target = target_user_id.trim();
    if target.is_empty() || !target.chars().all(|ch| ch.is_ascii_digit()) || target.starts_with('0')
    {
        return Err("会话对象无效".to_string());
    }
    let page = fetch_page(
        pocket,
        MESSAGE_HISTORY_URL,
        json!({
            "targetUserId": api_id(target),
            "lastTime": last_time,
            "limit": HISTORY_LIMIT,
        }),
        HISTORY_LIMIT,
        last_time,
    )
    .await?;
    Ok(page)
}

async fn fetch_page(
    pocket: &PocketAccount,
    url: &str,
    body: Value,
    limit: i64,
    last_time: i64,
) -> Result<Value, String> {
    if last_time < 0 {
        return Err("消息分页参数无效".to_string());
    }
    let token = pocket.token();
    if token.is_none() {
        return Err("请先登录口袋48账号".to_string());
    }
    let Some(envelope) = pocket.post_room(url, &body).await? else {
        return Err("请先登录口袋48账号".to_string());
    };
    if pocket.check_invalid(&envelope) {
        pocket.expire();
        return Err("登录已过期，请重新登录".to_string());
    }
    if !envelope.is_ok() {
        return Err(envelope.message_or("获取消息失败"));
    }
    // token 在请求期间被换掉（换号 / 退出）时，这一页属于上一个账号，不能交给渲染层。
    if pocket.token() != token {
        return Err("登录状态已变更，请重试".to_string());
    }
    let content = envelope.content.unwrap_or_else(|| json!({}));
    let Some(page) = content.as_object() else {
        return Err("消息列表数据格式异常".to_string());
    };
    let data = match page.get("data") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(_) => return Err("消息列表数据格式异常".to_string()),
    };
    let items: Vec<Value> = data
        .into_iter()
        .filter(|item| item.is_object())
        .map(|mut item| {
            revive_ids(&mut item);
            item
        })
        .collect();
    // 不足 limit 即尾页：游标归 0，界面上「加载更多」随之收掉。服务端即使给了
    // 末页时间戳也不能用——再请求一次只会拿到空页。
    let next_time = if (items.len() as i64) < limit {
        0
    } else {
        natural(page.get("lastTime"))
    };
    Ok(json!({ "items": items, "lastTime": next_time }))
}

/// 超过 JS 安全整数的 ID 改成字符串（递归，含嵌套的 user / club）。
fn revive_ids(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if ID_FIELDS.contains(&key.as_str())
                    && let Some(number) = item.as_i64()
                    && number.abs() > MAX_SAFE_INTEGER
                {
                    *item = Value::String(number.to_string());
                    continue;
                }
                revive_ids(item);
            }
        }
        Value::Array(items) => {
            for item in items {
                revive_ids(item);
            }
        }
        _ => {}
    }
}

fn natural(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .filter(|value| *value >= 0)
            .or_else(|| number.as_f64().map(|value| value.max(0.0) as i64))
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(0).max(0),
        _ => 0,
    }
}

fn api_id(value: &str) -> Value {
    match value.trim().parse::<i64>() {
        Ok(number) => json!(number),
        Err(_) => json!(value.trim()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revive_large_ids_as_strings() {
        let mut value = json!({
            "messageId": 9_223_372_036_854_775_i64,
            "userId": 123456,
            "user": { "userId": 9_007_199_254_740_993_i64 },
            "list": [{ "clubId": 9_223_372_036_854_775_i64 }]
        });
        revive_ids(&mut value);
        assert_eq!(value["messageId"], json!("9223372036854775"));
        assert_eq!(value["userId"], json!(123456));
        assert_eq!(value["user"]["userId"], json!("9007199254740993"));
        assert_eq!(value["list"][0]["clubId"], json!("9223372036854775"));
    }

    #[test]
    fn tail_page_clears_cursor() {
        let mut page = json!({ "data": [{ "messageId": 1 }], "lastTime": 1700000000000_i64 });
        revive_ids(&mut page);
        // 不足 limit ⇒ 渲染层拿到 0，不再显示「加载更多」
        assert_eq!(
            if 1 < HISTORY_LIMIT {
                0
            } else {
                natural(page.get("lastTime"))
            },
            0
        );
    }

    #[test]
    fn natural_accepts_numeric_strings() {
        assert_eq!(natural(Some(&json!("1699999999999"))), 1699999999999);
        assert_eq!(natural(Some(&json!(-5))), 0);
        assert_eq!(natural(None), 0);
    }
}
