//! 口袋公开接口的 HTTP 调用上下文与 JSON 取值工具。
//!
//! 只负责网络与解析，不含任何 UI 运行时依赖；领域模块（直播 / 公演 / 专辑 /
//! 房间等）都通过 [`PocketApi`] 走共享的 [`net`] 出口闸门与身份头。

use std::collections::HashMap;

use std::sync::Arc;

use serde_json::Value;

use crate::net;

/// 共享的 HTTP 调用上下文：客户端、出口闸门与设备 ID。
pub struct PocketApi {
    pub client: reqwest::Client,
    pub gate: Arc<net::NetGate>,
    pub device_id: String,
}

impl PocketApi {
    pub fn new(client: reqwest::Client, device_id: String) -> Self {
        Self {
            client,
            gate: Arc::new(net::NetGate::new()),
            device_id,
        }
    }

    /// POST 一个口袋 JSON 接口，校验 `success == true` 后返回 `content`。
    pub async fn post_pocket(&self, url: &str, body: Value) -> Result<Value, String> {
        let response = net::request(
            &self.client,
            &self.gate,
            &self.device_id,
            &net::NetRequestOptions {
                url: url.to_string(),
                method: Some("POST".to_string()),
                headers: Some(HashMap::from([(
                    "Content-Type".to_string(),
                    "application/json; charset=UTF-8".to_string(),
                )])),
                body: Some(body.to_string()),
            },
        )
        .await?;
        if !(200..300).contains(&response.status) {
            return Err(format!("接口返回 HTTP {}（{url}）", response.status));
        }
        let envelope: Value = serde_json::from_str(&response.body)
            .map_err(|error| format!("接口 JSON 解析失败：{error}"))?;
        if envelope.get("success").and_then(Value::as_bool) != Some(true) {
            let status = json_scalar_text(envelope.get("status"));
            let message = json_scalar_text(envelope.get("message"));
            return Err(if message.is_empty() {
                format!("接口失败（status {status}）")
            } else {
                format!("接口失败：{message}（status {status}）")
            });
        }
        Ok(envelope.get("content").cloned().unwrap_or(Value::Null))
    }

    /// GET 一个公开 JSON 接口（无 `success` 信封）。
    pub async fn get_public(&self, url: &str) -> Result<Value, String> {
        let response = net::request(
            &self.client,
            &self.gate,
            &self.device_id,
            &net::NetRequestOptions {
                url: url.to_string(),
                method: Some("GET".to_string()),
                headers: Some(HashMap::new()),
                body: None,
            },
        )
        .await?;
        if !(200..300).contains(&response.status) {
            return Err(format!("公开接口返回 HTTP {}（{url}）", response.status));
        }
        serde_json::from_str(&response.body)
            .map_err(|error| format!("公开接口 JSON 解析失败：{error}"))
    }
}

/// 取字符串 / 数字 / 布尔的文本形式；空值与对象返回空串。
pub fn json_scalar_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_owned(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

/// 取整数（兼容数字与数字字符串）。
pub fn json_i64(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse().ok(),
        _ => None,
    }
}

/// 把口袋相对资源路径补全为 `https://source.48.cn` 绝对地址。
pub fn source_url(path: &str) -> String {
    let path = path.trim();
    if path.is_empty() {
        String::new()
    } else if path.contains("http") {
        path.to_owned()
    } else {
        format!("https://source.48.cn{path}")
    }
}
