//! 播放器侧零散通道：下架广播中转、B 站弹幕、B 站房间信息。
//!
//! 播放窗与主窗不共享 EventBus，跨窗事件必须经主进程转发。
//! 事件与参数口径与 `src/bridge.ts` 的通道表一致；`mod.rs` 的 `dispatch_from` 只做权限收敛与转调。

use serde_json::{Value, json};

use super::super::{BridgeContext, arg, caller_label, emit_to_window_label, to_value};

pub(crate) async fn dispatch(
    ctx: &BridgeContext,
    channel: &str,
    args: &[Value],
    caller: Option<&tauri::WebviewWindow>,
) -> Result<Value, String> {
    match channel {
        // 播放窗 → 主进程 → 主窗口：跨渲染进程的 live-unavailable 中转。
        // 两个窗口不共享 EventBus，必须经主进程转发，列表页才能刷新。
        "notifyLiveUnavailable" => {
            let live_id: String = arg(args, 0)?;
            ctx.broadcast("liveUnavailable", json!(live_id));
            Ok(Value::Null)
        }

        // ===== B 站直播弹幕 =====
        // false = 握手失败（房间号取不到 / WBI 被拒 / 网络异常），渲染层据此提示一次。
        // 订阅者 = 发起窗口的 label：同一房间多窗口共用一条连接，按窗口 fan-out
        "danmakuStart" => {
            let room_id: u64 = arg(args, 0)?;
            let subscriber = caller_label(caller);
            let app = ctx.app_handle().ok();
            let target = subscriber.clone();
            match ctx
                .danmaku_sessions
                .start(
                    room_id,
                    &subscriber,
                    ctx.bilibili_http.clone(),
                    ctx.bilibili_live.clone(),
                    move |batch| {
                        if let Some(app) = &app {
                            emit_to_window_label(app, &target, "danmakuBatch", &batch);
                        }
                    },
                )
                .await
            {
                Ok(()) => Ok(Value::Bool(true)),
                Err(err) => {
                    crate::app_log::log_line(&format!("[danmaku] 房间 {room_id} 握手失败: {err}"));
                    Ok(Value::Bool(false))
                }
            }
        }
        "danmakuStop" => {
            let room_id: u64 = arg(args, 0)?;
            // 只退自己这个窗口的订阅：另一个窗口还开着同一场时连接要继续
            ctx.danmaku_sessions.stop(room_id, &caller_label(caller));
            Ok(Value::Null)
        }
        // 房间信息：渲染层以实时标题 + 开播态裁决该不该接这间房的弹幕；
        // force=true 供「开播瞬间标题未改」的退避重试绕过缓存
        "bilibiliRoomInfos" => {
            let force = args.first().and_then(Value::as_bool).unwrap_or(false);
            to_value(&ctx.bilibili.room_infos(&ctx.bilibili_http, force).await)
        }

        // ===== B 站直播：Cookie / 关注开播列表 / playurl =====
        "getBilibiliCookieStatus" => to_value(&ctx.bilibili_live.cookie_status()),
        "validateBilibiliCookie" => {
            to_value(&ctx.bilibili_live.validate_cookie(&ctx.bilibili_http).await)
        }
        "saveBilibiliCookie" => {
            let cookie: String = arg(args, 0)?;
            let status = ctx.bilibili_live.save_cookie(&cookie)?;
            ctx.bilibili_live.mark_cookie_changed();
            to_value(&status)
        }
        "clearBilibiliCookie" => {
            let status = ctx.bilibili_live.clear_cookie()?;
            ctx.bilibili_live.mark_cookie_changed();
            to_value(&status)
        }
        "openBilibiliCookieLogin" => {
            let app = ctx.app.get().cloned().ok_or("窗口尚未就绪")?;
            let status = crate::bilibili_live::open_cookie_login(&app, &ctx.bilibili_live).await?;
            if status.is_some() {
                ctx.bilibili_live.mark_cookie_changed();
            }
            to_value(&status)
        }
        "getBilibiliFollowedLiveRooms" => {
            let force = args.first().and_then(Value::as_bool).unwrap_or(false);
            let rooms = ctx
                .bilibili_live
                .followed_rooms(&ctx.bilibili_http, force)
                .await
                .map_err(|err| err.message)?;
            to_value(&rooms)
        }
        "createBilibiliLiveStream" => {
            let room_id: u64 = arg(args, 0)?;
            let live_id: String = arg(args, 1)?;
            if live_id.is_empty() {
                return Err("无效的直播标识".to_string());
            }
            let force = args.get(2).and_then(Value::as_bool).unwrap_or(false);
            let qn = match args.get(3) {
                Some(Value::Number(number)) => {
                    let number = number.as_f64().unwrap_or(f64::NAN);
                    if number.is_finite()
                        && number.fract() == 0.0
                        && number > 0.0
                        && number <= u32::MAX as f64
                    {
                        Some(number as u32)
                    } else {
                        return Err("无效的 B 站直播画质".to_string());
                    }
                }
                _ => None,
            };
            let stream = match ctx
                .bilibili_live
                .resolve_stream(&ctx.bilibili_http, room_id, qn, force)
                .await
            {
                Ok(stream) => stream,
                Err(err) => {
                    let error = match err.retry_at {
                        Some(retry_at) => json!({
                            "code": err.code,
                            "message": err.message,
                            "retryAt": retry_at,
                        }),
                        None => json!({
                            "code": err.code,
                            "message": err.message,
                        }),
                    };
                    return Ok(json!({ "ok": false, "error": error }));
                }
            };
            let session = ctx.media.create_bilibili_session(&live_id, &stream)?;
            to_value(&json!({ "ok": true, "session": session }))
        }

        other => Err(format!("未实现的通道: {other}")),
    }
}
