//! 设置页与账号：路径拼接、版本、直播转流、登录签到、窗口壳。
//!
//! 自动更新（检查 / 下载 / 安装）已整块移除：设置页只保留一个跳 GitHub Releases 的静态入口，
//! 该跳转走通用的 `openExternal` 通道，不需要这里再单独提供更新通道。
//!
//! 账号通道只由主窗发起（`FLOAT_WINDOW_CHANNELS` 里没有登录写操作）。
//! 事件与参数口径与 `src/bridge.ts` 的通道表一致；`mod.rs` 的 `dispatch_from` 只做权限收敛与转调。

use serde_json::{Value, json};

use super::super::{BridgeContext, arg, caller_label, to_value};
use crate::identity;
use crate::pocket::PocketAuthState;

#[derive(Clone)]
struct AuthSnapshot {
    state: PocketAuthState,
    generation: u64,
}

fn capture_auth(ctx: &BridgeContext) -> AuthSnapshot {
    AuthSnapshot {
        state: ctx.pocket.auth_state(),
        generation: ctx.pocket.session_generation(),
    }
}

fn reset_account_connections(
    ctx: &BridgeContext,
    account_id: Option<String>,
    identity: Option<String>,
    force: bool,
    clear_unread: bool,
) {
    ctx.room_cache.clear_account_cache();
    ctx.room_qchat.reset();
    ctx.room_alerts().reset();
    ctx.danmaku.reset();
    ctx.unread
        .set_active_account(account_id, identity, force, clear_unread);
    ctx.publish_unread();
}

/// 账号激活态变化后的统一收尾：重置长连接会话、切换未读文件、广播登录态与账号列表。
/// 以 sessionGeneration 为权威判据（token 更换、同账号重登也会变化）；状态字段比较作为兜底。
/// 没有实际变化（如刷新、移除未激活账号）时只同步账号列表，不打断连接。
fn after_active_account_changed(
    ctx: &BridgeContext,
    previous: AuthSnapshot,
    next: PocketAuthState,
) -> PocketAuthState {
    let changed = previous.generation != ctx.pocket.session_generation()
        || previous.state.account_id != next.account_id
        || previous.state.user_id != next.user_id
        || previous.state.saved_at != next.saved_at
        || previous.state.logged_in != next.logged_in;
    if changed {
        // 账号切换 / 登出后关掉旧身份的网页分享窗，避免页面里残留上一个账号的 token
        if let Ok(app) = ctx.app_handle() {
            crate::share_window::close_share_window(&app);
        }
        // 同一条目内大/小号原地切换（userId 变、accountId 不变）沿用同一未读文件会把旧身份水位带过去，
        // 必须清未读但保留频道缓存；同账号重登（userId 不变）则保留未读。
        let identity_changed =
            previous.state.account_id == next.account_id && previous.state.user_id != next.user_id;
        let account_id = if next.account_id.is_empty() {
            None
        } else {
            Some(next.account_id.clone())
        };
        let identity = if next.user_id.is_empty() {
            None
        } else {
            Some(next.user_id.clone())
        };
        reset_account_connections(ctx, account_id, identity, true, identity_changed);
        ctx.broadcast("pocketAuthChanged", json!(&next));
    }
    ctx.broadcast("pocketAccountsChanged", json!(ctx.pocket.list_accounts()));
    next
}

pub(crate) async fn dispatch(
    ctx: &BridgeContext,
    channel: &str,
    args: &[Value],
    caller: Option<&tauri::WebviewWindow>,
) -> Result<Value, String> {
    match channel {
        // ===== 设置页（对照 register-system-ipc.ts） =====
        "pathJoin" => {
            let mut joined = std::path::PathBuf::new();
            for (index, value) in args.iter().enumerate() {
                let part = value
                    .as_str()
                    .ok_or_else(|| format!("pathJoin 参数 #{} 必须是字符串", index + 1))?;
                joined.push(part);
            }
            Ok(Value::String(joined.to_string_lossy().to_string()))
        }
        "getAppVersion" => Ok(Value::String(env!("CARGO_PKG_VERSION").to_string())),
        // 仅开发模式：复制当前口袋48账号 Token 到剪贴板（生产构建该分支与通道都不注册）
        #[cfg(debug_assertions)]
        "devCopyPocketToken" => {
            let token = ctx.pocket.token().unwrap_or_default();
            if token.is_empty() {
                return Ok(json!({ "ok": false, "reason": "当前未登录口袋48账号" }));
            }
            let app = ctx.app_handle()?;
            // 剪贴板不是主线程安全的（Linux 主线程读写会死锁），与图片写剪贴板同走阻塞线程池
            let written = tokio::task::spawn_blocking(move || {
                use tauri_plugin_clipboard_manager::ClipboardExt;
                app.clipboard()
                    .write_text(token)
                    .map_err(|err| err.to_string())
            })
            .await
            .unwrap_or_else(|err| Err(err.to_string()));
            Ok(match written {
                Ok(()) => json!({ "ok": true }),
                Err(err) => json!({ "ok": false, "reason": format!("复制 Token 失败: {err}") }),
            })
        }
        "createLiveStream" => {
            let rtmp_url: String = arg(args, 0)?;
            let live_id: String = arg(args, 1)?;
            to_value(&ctx.media.create_session(&live_id, &rtmp_url)?)
        }
        "preventSleep" => {
            // 租约按窗口归属，销毁 / 重载时由 Rust 整窗回收。
            let id = ctx.sleep.prevent(&caller_label(caller))?;
            Ok(Value::Number(id.into()))
        }
        "allowSleep" => {
            let id = arg::<u64>(args, 0)?;
            ctx.sleep.allow(id as u32);
            Ok(Value::Null)
        }
        "stopLiveStream" => {
            let live_id: String = arg(args, 0)?;
            ctx.media.stop_session(&live_id);
            Ok(Value::Null)
        }

        // 凭证只在 Rust 侧；渲染层拿到的永远是脱敏后的状态（不含 token）。
        "pocketSendSms" => {
            let mobile: String = arg(args, 0)?;
            let area: Option<String> = arg(args, 1)?;
            let answer: Option<String> = arg(args, 2)?;
            let profile: Option<String> = arg(args, 3)?;
            to_value(&ctx.pocket.send_sms(&mobile, area, answer, profile).await?)
        }
        "pocketLoginByCode" => {
            let mobile: String = arg(args, 0)?;
            let code: String = arg(args, 1)?;
            let area: Option<String> = arg(args, 2)?;
            let profile: Option<String> = arg(args, 3)?;
            let previous = capture_auth(ctx);
            let state = ctx
                .pocket
                .login_by_code(&mobile, &code, area, profile)
                .await?;
            let next = after_active_account_changed(ctx, previous, state);
            ctx.refresh_unread_after_login();
            to_value(&next)
        }
        "pocketLoginByPassword" => {
            let mobile: String = arg(args, 0)?;
            let password: String = arg(args, 1)?;
            let previous = capture_auth(ctx);
            let state = ctx
                .pocket
                .login_by_password(&mobile, &password, None)
                .await?;
            let next = after_active_account_changed(ctx, previous, state);
            ctx.refresh_unread_after_login();
            to_value(&next)
        }
        "pocketLoginBySigua" => {
            let app = ctx.app_handle()?;
            let code = crate::sigua_login::login(&app).await?;
            let previous = capture_auth(ctx);
            let state = ctx.pocket.login_by_sigua_code(&code, None).await?;
            let next = after_active_account_changed(ctx, previous, state);
            ctx.refresh_unread_after_login();
            to_value(&next)
        }
        "pocketLoginByToken" => {
            let token: String = arg(args, 0)?;
            let mobile: Option<String> = arg(args, 1)?;
            let profile: Option<String> = arg(args, 2)?;
            let previous = capture_auth(ctx);
            let state = ctx.pocket.login_by_token(&token, mobile, profile).await?;
            let next = after_active_account_changed(ctx, previous, state);
            ctx.refresh_unread_after_login();
            to_value(&next)
        }
        // 网页分享：受信任口袋 H5 走应用内 dsbridge 分享窗，其他外链交系统浏览器
        "openShareWeb" => {
            let url: String = arg(args, 0)?;
            let url = url.trim();
            if crate::share_window::is_pocket_share_web_url(url) {
                let app = ctx.app_handle()?;
                let auth = ctx.pocket.auth_state();
                let token = ctx.pocket.token().unwrap_or_default();
                let payload = crate::share_window::build_pocket_share_bridge_payload(
                    &auth,
                    &token,
                    &ctx.device_id,
                );
                crate::share_window::open_share_web(&app, url, &payload)?;
            } else if crate::share_window::is_http_web_url(url) {
                crate::share_window::open_in_browser(url);
            }
            Ok(Value::Null)
        }
        // 主号 / 小号：列表读 user/info/reload 的 bigSmallInfo，切换由服务端换发 token。
        "pocketGetLinkedAccounts" => to_value(&ctx.pocket.linked_accounts().await?),
        "pocketSwitchLinkedAccount" => {
            let user_id: String = arg(args, 0)?;
            let previous = capture_auth(ctx);
            let state = ctx.pocket.switch_linked_account(&user_id).await?;
            to_value(&after_active_account_changed(ctx, previous, state))
        }
        "pocketListAccounts" => to_value(&ctx.pocket.list_accounts()),
        "pocketSwitchAccount" => {
            let account_id: String = arg(args, 0)?;
            let previous = capture_auth(ctx);
            let state = ctx.pocket.switch_account(&account_id)?;
            to_value(&after_active_account_changed(ctx, previous, state))
        }
        "pocketSwitchToGuest" => {
            let previous = capture_auth(ctx);
            let state = ctx.pocket.switch_to_guest()?;
            to_value(&after_active_account_changed(ctx, previous, state))
        }
        "pocketRemoveAccount" => {
            let account_id: String = arg(args, 0)?;
            let previous = capture_auth(ctx);
            let state = ctx.pocket.remove_account(&account_id)?;
            let next = after_active_account_changed(ctx, previous, state);
            ctx.unread.remove_account_unread(&account_id);
            to_value(&next)
        }
        "pocketGetAuthState" => to_value(&ctx.pocket.auth_state()),
        "pocketLogout" => {
            let previous = capture_auth(ctx);
            ctx.pocket.logout()?;
            let next = ctx.pocket.auth_state();
            let next = after_active_account_changed(ctx, previous.clone(), next);
            if !previous.state.account_id.is_empty() {
                ctx.unread.remove_account_unread(&previous.state.account_id);
            }
            let _ = next;
            Ok(Value::Null)
        }
        "pocketVerifyLogin" => {
            let previous = capture_auth(ctx);
            let result = ctx.pocket.verify_login().await?;
            if result.valid {
                let state = ctx.pocket.auth_state();
                let _ = after_active_account_changed(ctx, previous, state);
            }
            to_value(&result)
        }
        "pocketCheckIn" => to_value(&ctx.pocket.check_in().await?),
        "pocketGetFollowedIds" => {
            let account = account_arg_at(args, 0);
            Ok(json!(ctx.pocket.followed_ids(account.as_deref()).await?))
        }
        "pocketFollowMember" => {
            let user_id: i64 = arg(args, 0)?;
            ctx.pocket
                .follow_member(user_id, account_arg_at(args, 1).as_deref())
                .await?;
            // 关注名单变了：成员 → server 映射立即作废，下一次解析重拉映射
            ctx.room_cache.invalidate_star_server_map();
            Ok(Value::Null)
        }
        "pocketUnfollowMember" => {
            let user_id: i64 = arg(args, 0)?;
            ctx.pocket
                .unfollow_member(user_id, account_arg_at(args, 1).as_deref())
                .await?;
            ctx.room_cache.invalidate_star_server_map();
            Ok(Value::Null)
        }

        // 自检信息：确认 UI 确实经由 Rust。
        "getAppInfo" => Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "device": identity::device_label(),
            "deviceId": ctx.device_id,
        })),

        other => Err(format!("未实现的通道: {other}")),
    }
}

/// 指定下标的入参：发起时的口袋账号键（旧客户端 / 未登录调用不传）。
fn account_arg_at(args: &[Value], index: usize) -> Option<String> {
    args.get(index)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}
