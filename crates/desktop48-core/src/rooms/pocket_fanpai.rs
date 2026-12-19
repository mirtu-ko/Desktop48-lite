//! 口袋48 发言门禁（`commentStatus` + 实名校验）。
//!
//! 与旧 Tauri 版 `pocket_fanpai.rs` 的 `speak_permission` 同源：只读展示当前账号
//! 的发言状态，不发起任何网络请求。

use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speak_permission_matches_account_domain_rules() {
        let unknown = speak_permission(None, false);
        assert!(unknown.allowed);
        assert_eq!(unknown.comment_status, -1);
        assert!(speak_permission(Some(99), false).allowed);
        assert_eq!(speak_permission(Some(44), false).reason, "realname");
        let muted = speak_permission(Some(44), true);
        assert!(!muted.allowed);
        assert_eq!(muted.reason, "muted");
        assert_eq!(speak_permission(Some(1), false).reason, "realname");
        assert_eq!(speak_permission(Some(0), true).reason, "profile");
        assert!(speak_permission(Some(-1), true).allowed);
    }
}
