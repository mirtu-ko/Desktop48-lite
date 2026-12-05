//! 设置页与账号：路径拼接、版本、直播转流、登录签到、窗口壳。
//!
//! 自动更新（检查 / 下载 / 安装）已整块移除：设置页只保留一个跳 GitHub Releases 的静态入口，
//! 该跳转走通用的 `openExternal` 通道，不需要这里再单独提供更新通道。
//!
//! 账号通道只由主窗发起（`FLOAT_WINDOW_CHANNELS` 里没有登录写操作）。
//! 事件与参数口径与 `src/bridge.ts` 的通道表一致；`mod.rs` 的 `dispatch_from` 只做权限收敛与转调。

use serde_json::{Value, json};

use super::super::{BridgeContext, arg, caller_label, to_value};
use crate::{ffmpeg, identity};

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
        "createLiveStream" => {
            let rtmp_url: String = arg(args, 0)?;
            let live_id: String = arg(args, 1)?;
            let directory = ctx.db.with(ffmpeg::ffmpeg_dir);
            let binary = ffmpeg::resolve(&directory)
                .map_err(|reason| format!("{reason}，请在「设置」中下载或重新选择 FFmpeg 目录"))?;
            to_value(&ctx.media.create_session(&live_id, &rtmp_url, binary)?)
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
            let state = ctx
                .pocket
                .login_by_code(&mobile, &code, area, profile)
                .await?;
            ctx.room_cache.clear_account_cache();
            ctx.room_qchat.reset();
            ctx.danmaku.reset();
            ctx.refresh_unread_after_login();
            to_value(&state)
        }
        "pocketLoginByPassword" => {
            let mobile: String = arg(args, 0)?;
            let password: String = arg(args, 1)?;
            let state = ctx
                .pocket
                .login_by_password(&mobile, &password, None)
                .await?;
            ctx.room_cache.clear_account_cache();
            ctx.room_qchat.reset();
            ctx.danmaku.reset();
            ctx.refresh_unread_after_login();
            to_value(&state)
        }
        "pocketLoginByToken" => {
            let token: String = arg(args, 0)?;
            let mobile: Option<String> = arg(args, 1)?;
            let profile: Option<String> = arg(args, 2)?;
            let state = ctx.pocket.login_by_token(&token, mobile, profile).await?;
            ctx.room_cache.clear_account_cache();
            ctx.room_qchat.reset();
            ctx.danmaku.reset();
            ctx.refresh_unread_after_login();
            to_value(&state)
        }
        // 主号 / 小号：列表读 user/info/reload 的 bigSmallInfo，切换由服务端换发 token。
        "pocketGetLinkedAccounts" => to_value(&ctx.pocket.linked_accounts().await?),
        "pocketSwitchLinkedAccount" => {
            let user_id: String = arg(args, 0)?;
            let previous = ctx.pocket.auth_state();
            let state = ctx.pocket.switch_linked_account(&user_id).await?;
            // 只有「真换了账号」才清缓存：重复点同一个号时 saved_at 不变，缓存不该白失效。
            if previous.user_id != state.user_id || previous.saved_at != state.saved_at {
                ctx.room_cache.clear_account_cache();
                ctx.room_qchat.reset();
                ctx.danmaku.reset();
                ctx.unread.clear_account_unread();
                ctx.publish_unread();
                ctx.broadcast("pocketAuthChanged", json!(state));
            }
            to_value(&state)
        }
        "pocketGetAuthState" => to_value(&ctx.pocket.auth_state()),
        "pocketLogout" => {
            ctx.pocket.logout()?;
            // 退出后断开旧账号的实时推送连接，并清空未读与预览。
            ctx.room_cache.clear_account_cache();
            ctx.room_qchat.reset();
            ctx.danmaku.reset();
            ctx.unread.clear_account_unread();
            ctx.publish_unread();
            Ok(Value::Null)
        }
        "pocketVerifyLogin" => to_value(&ctx.pocket.verify_login().await?),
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
            Ok(Value::Null)
        }
        "pocketUnfollowMember" => {
            let user_id: i64 = arg(args, 0)?;
            ctx.pocket
                .unfollow_member(user_id, account_arg_at(args, 1).as_deref())
                .await?;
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
