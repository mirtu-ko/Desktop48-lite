//! 口袋直播弹幕：聊天室会话订阅 + 直播复盘。
//!
//! 事件经 `pocketDanmakuBatch` 只推给订阅了该聊天室的窗口。
//! 事件与参数口径与 `src/bridge.ts` 的通道表一致；`mod.rs` 的 `dispatch_from` 只做权限收敛与转调。

use serde_json::Value;
#[cfg(debug_assertions)]
use serde_json::json;

use super::super::{BridgeContext, arg, emit_to_window_label, to_value};

pub(crate) async fn dispatch(
    ctx: &BridgeContext,
    channel: &str,
    args: &[Value],
    caller: Option<&tauri::WebviewWindow>,
) -> Result<Value, String> {
    match channel {
        // false = 未登录 / 凭据失效 / 参数无效；事件经 pocketDanmakuBatch 推给订阅窗口
        "pocketDanmakuStart" => {
            let chatroom_id: String = arg(args, 0)?;
            let live_id: String = arg(args, 1)?;
            let subscriber = caller
                .map(|window| window.label().to_string())
                .unwrap_or_else(|| "main".to_string());
            let profile = ctx.pocket.auth_state().client_profile;
            // 未登录直接 false（不打扰用户）；已登录但凭据取不到同样降级为无会话
            let credentials = if ctx.pocket.authorized() {
                match ctx.pocket.im_credentials().await {
                    Ok(pair) => Some(pair),
                    Err(err) => {
                        crate::app_log::log_line(&format!(
                            "[pocket-danmaku] 获取 IM 凭据失败: {err}"
                        ));
                        None
                    }
                }
            } else {
                None
            };
            let device_id = ctx.device_id.clone();
            // 事件转发是长任务：只捕获 AppHandle 与 label，不借用 self / 局部变量
            let app = ctx.app_handle().ok();
            let target = subscriber.clone();
            let started = ctx.danmaku.start(
                crate::danmaku::ChatroomSlot {
                    chatroom_id: &chatroom_id,
                    live_id: &live_id,
                },
                &subscriber,
                credentials,
                &profile,
                &device_id,
                move |batch| {
                    if let Some(app) = &app {
                        emit_to_window_label(app, &target, "pocketDanmakuBatch", &batch);
                    }
                },
            )?;
            Ok(Value::Bool(started))
        }
        // 在已建立的会话上发弹幕；不建连、不重连
        "pocketDanmakuSend" => {
            let chatroom_id: String = arg(args, 0)?;
            let live_id: String = arg(args, 1)?;
            let text: String = arg(args, 2)?;
            let profile = ctx.pocket.sender_profile().await;
            let sender = crate::nim_chatroom::ChatroomSender {
                user_id: profile.user_id,
                nickname: profile.nickname,
                avatar: profile.avatar,
                level: profile.level,
                role_id: profile.role_id,
                vip: profile.vip,
                pf_url: profile.pf_url,
                team_logo: profile.team_logo,
                badge: profile.badge,
                app_name: crate::identity::app_name().to_string(),
                app_version: crate::identity::app_version().to_string(),
                device_model: crate::identity::device_model().to_string(),
                os_version: crate::identity::device_os_version().to_string(),
            };
            let result = ctx
                .danmaku
                .send(&chatroom_id, &live_id, &text, &sender)
                .await?;
            to_value(&result)
        }
        // 直播 ID → 聊天室 ID 与公告（与 Electron `getLiveRoom` 同源）
        "pocketGetLiveRoom" => {
            let live_id: String = arg(args, 0)?;
            let room = ctx.pocket.live_room(&live_id).await?;
            Ok(room.unwrap_or(Value::Null))
        }
        // 直播复盘（下播后的总观看 / 时长 / 礼物流水 / 榜单）
        "pocketGetLiveResult" => {
            let live_id: String = arg(args, 0)?;
            ctx.pocket.live_result(&live_id).await
        }
        "pocketDanmakuStop" => {
            let chatroom_id: String = arg(args, 0)?;
            let subscriber = caller
                .map(|window| window.label().to_string())
                .unwrap_or_else(|| "main".to_string());
            ctx.danmaku.stop(&chatroom_id, &subscriber);
            Ok(Value::Null)
        }
        // 直播弹幕富媒体资产：气泡皮肤 / 进场 PAG / 全屏礼物 PAG。
        // 下载、解包、白名单与 LRU 缓存都在 Rust；渲染层只消费可直接渲染的形状。
        "pocketBubbleSkin" => {
            let url: String = arg(args, 0)?;
            let skin =
                crate::pocket_bubble_skin::get_pocket_bubble_skin(&ctx.http, &ctx.gate, &url)
                    .await?;
            to_value(&skin)
        }
        "pocketEntryEffect" => {
            let url: String = arg(args, 0)?;
            let pag =
                crate::pocket_entry_effect::get_pocket_entry_effect(&ctx.http, &ctx.gate, &url)
                    .await?;
            let encoded = pag.map(crate::pocket_entry_effect::encode_entry_pag);
            to_value(&encoded)
        }
        "pocketGiftEffect" => {
            let request: crate::pocket_gift_effect::PocketGiftEffectRequest = arg(args, 0)?;
            let asset =
                crate::pocket_gift_effect::get_pocket_gift_effect(&ctx.http, &ctx.gate, &request)
                    .await?;
            to_value(&asset)
        }

        // 仅开发模式：设置 → 开发 → 模拟推送。
        // 会话与订阅窗口由 Rust 跨窗口持有（lite 的直播播放器在独立浮窗里），
        // 因此列表与注入都走 Rust：注入经既有 pocketDanmakuBatch 事件下发到订阅窗口。
        #[cfg(debug_assertions)]
        "devListPocketChatrooms" => to_value(&ctx.danmaku.list_sessions()),
        #[cfg(debug_assertions)]
        "devGetPocketDanmakuCapture" => to_value(&crate::pocket_capture::get_state()),
        #[cfg(debug_assertions)]
        "devSetPocketDanmakuCapture" => {
            let enabled: bool = arg(args, 0)?;
            to_value(&crate::pocket_capture::set_enabled(enabled))
        }
        #[cfg(debug_assertions)]
        "devInjectPocketRaw" => {
            let raw: Value = arg(args, 0)?;
            if !raw.is_object() {
                return Ok(json!({ "ok": false, "message": "报文必须是 JSON 对象" }));
            }
            let chatroom_id: Option<String> = arg(args, 1).unwrap_or(None);
            match ctx.danmaku.inject_raw(raw, chatroom_id.as_deref()) {
                Ok(target) => Ok(json!({
                    "ok": true,
                    "chatroomId": target,
                    "message": format!("已注入到聊天室 {target}"),
                })),
                Err(message) => Ok(json!({ "ok": false, "message": message })),
            }
        }

        // 房间相册批量下载：目录只在 Rust 侧弹一次，随后逐张请求并写盘。
        // 进度经 roomAlbumDownloadProgress 推给发起窗口（与原版 sendIpc 同口径）。
        "roomAlbumDownload" => {
            let sources: Vec<crate::room_album::AlbumSource> = arg(args, 0)?;
            let filter_small: bool = arg(args, 1).unwrap_or(false);
            let app = ctx.app.get().cloned();
            let picked = match app {
                Some(app) => {
                    let directory = tokio::task::spawn_blocking(move || {
                        use tauri_plugin_dialog::DialogExt;
                        app.dialog()
                            .file()
                            .set_title("选择相册图片保存目录")
                            .blocking_pick_folder()
                    })
                    .await
                    .map_err(|err| format!("目录选择失败: {err}"))?;
                    match directory {
                        Some(path) => Some(
                            path.into_path()
                                .map_err(|err| format!("目录路径无效: {err}"))?,
                        ),
                        None => None,
                    }
                }
                None => None,
            };
            let caller_label = caller.map(|window| window.label().to_string());
            let app = ctx.app.get().cloned();
            let result = crate::room_album::run_download(
                &ctx.http,
                &sources,
                filter_small,
                picked,
                |progress| {
                    if let (Some(app), Some(label)) = (app.as_ref(), caller_label.as_ref()) {
                        emit_to_window_label(app, label, "roomAlbumDownloadProgress", &progress);
                    }
                },
            )
            .await;
            to_value(&result)
        }

        other => Err(format!("未实现的通道: {other}")),
    }
}
