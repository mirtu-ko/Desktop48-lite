//! 房间域：频道解析、统一状态查询、消息历史、发言与删帖、QChat 订阅、未读提醒与小房间门禁。
//!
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
        // ===== 小房间（暗号频道） =====
        // 重新发现成员的小房间；force=true 用于频道刚失效（立刻枚举，不等检测轮）
        "pocketRefreshSmallChannel" => {
            let user_id: i64 = arg(args, 0)?;
            let force: bool = arg(args, 1).unwrap_or(false);
            let official_ids = ctx.official_ids();
            match ctx
                .unread
                .refresh_small_channel(&ctx.pocket, &ctx.room_cache, user_id, force, &official_ids)
                .await
            {
                Ok(Some(channel)) => to_value(&channel),
                Ok(None) => Ok(Value::Null),
                Err(err) => Err(err),
            }
        }
        // 作废成员的小房间归属（房主更新后旧频道失效）
        "pocketInvalidateSmallChannel" => {
            let user_id: i64 = arg(args, 0)?;
            ctx.unread.invalidate_small_channel(user_id);
            Ok(Value::Null)
        }
        // 开发调试：绕过门禁直读小房间 QChat 24/16 历史消息（仅 debug 构建）
        #[cfg(debug_assertions)]
        "devPocketRoomQChatHistory" => {
            let raw: Value = arg(args, 0)?;
            let subscriber = caller_label(caller);
            crate::room_qchat_dev::fetch_history(
                &ctx.pocket,
                &ctx.room_qchat,
                &ctx.device_id,
                &subscriber,
                raw,
            )
            .await
        }
        // 提交小房间暗号：服务端校验通过才放行
        "pocketCheckRoomAnswer" => {
            let channel_id: String = arg(args, 0)?;
            let question_id: String = arg(args, 1)?;
            let answer: String = arg(args, 2)?;
            crate::room::check_room_answer(
                &ctx.room_cache,
                &ctx.pocket,
                &channel_id,
                &question_id,
                &answer,
            )
            .await
        }

        // 全量快照：渲染层启动时回取一次，之后变化走 pocketUnreadBatch。
        // 顺带补同步一次系统角标：Windows 任务栏按钮在消息循环启动后才异步创建，
        // 冷启动 `setup()` 里的同步可能早于它就绪。
        "pocketUnreadState" => {
            ctx.sync_unread_badge();
            to_value(&ctx.unread.snapshot())
        }
        "pocketSetRoomAlerts" => {
            let account: String = arg(args, 0)?;
            let user_id: i64 = arg(args, 1)?;
            let alerts: crate::unread::PocketRoomAlerts = arg(args, 2)?;
            // 账号键形如 `<accountId>|<loggedIn>|...`；切号瞬间旧窗口的迟到请求不得写入新账号。
            let requested_account = account.split('|').next().unwrap_or("");
            let active_account = ctx.pocket.active_account_id();
            if active_account.is_empty() {
                return Err("请先登录口袋48账号".to_string());
            }
            if !requested_account.is_empty() && requested_account != active_account {
                return Err("账号已变更，请重试".to_string());
            }
            // 首次开启小房间提醒：主进程重新 inspect，不信任渲染层 disabled 或旧门禁缓存。
            let already_enabled = ctx
                .unread
                .room_alert_preferences(user_id)
                .and_then(|prefs| prefs.small)
                .unwrap_or(false);
            if alerts.small == Some(true) && !already_enabled {
                let Some((server_id, channel_id)) = ctx.unread.small_alert_channel(user_id) else {
                    return Err("请先解锁该成员的小房间".to_string());
                };
                let generation = ctx.pocket.session_generation();
                let identity = ctx.pocket.auth_state().user_id;
                let state = crate::room::inspect_room_channel(
                    &ctx.room_cache,
                    &ctx.pocket,
                    &channel_id,
                    true,
                )
                .await?;
                if ctx.pocket.session_generation() != generation
                    || ctx.pocket.active_account_id() != active_account
                    || ctx.pocket.auth_state().user_id != identity
                {
                    return Err("账号已变更，请重试".to_string());
                }
                if !inspected_small_alert_ready(user_id, &server_id, &channel_id, &state) {
                    ctx.publish_unread();
                    return Err("请先解锁该成员的小房间".to_string());
                }
            }
            ctx.unread.set_room_alerts(user_id, alerts)?;
            ctx.room_alerts()
                .refresh_notify_flags(&ctx.unread.push_targets());
            crate::room_alerts::trigger_sync(ctx);
            ctx.publish_unread();
            Ok(Value::Null)
        }
        "pocketSendTestRoomAlert" => {
            let user_id: i64 = arg(args, 0)?;
            let kind: Option<String> = arg(args, 1).unwrap_or_default();
            let name: Option<String> = arg(args, 2).unwrap_or_default();
            crate::room_alerts::send_test_notification(
                ctx,
                user_id,
                kind.as_deref().unwrap_or("room"),
                name.as_deref().unwrap_or(""),
            )?;
            Ok(Value::Null)
        }
        "pocketRoomAlertMembers" => to_value(&ctx.unread.room_alert_members()),
        // 页面正在观看且已就绪的房间：推送先暂存，等贴底 markRead 确认；2 秒未确认落入未读。
        "pocketSetRoomViewing" => {
            let user_id: Option<i64> = arg(args, 0)?;
            let kind: Option<String> = arg(args, 1).unwrap_or_default();
            let kind = kind.as_deref().unwrap_or("room");
            if ctx.unread.set_viewing(user_id, kind) {
                ctx.publish_unread();
            }
            Ok(Value::Null)
        }
        // 标记已读：拉一页最新消息对齐水位并清零该成员未读
        "pocketMarkRead" => {
            let user_id: i64 = arg(args, 0)?;
            let target: String = arg(args, 1).unwrap_or_else(|_| "room".to_string());
            let mark = ctx.unread.mark_read(&ctx.pocket, user_id, &target).await?;
            ctx.publish_unread();
            Ok(mark.unwrap_or(Value::Null))
        }
        // 一键已读：全部大小房间一次清零并先广播，再逐频道对齐水位（失败的挂起下轮补）
        "pocketMarkAllRead" => {
            let result = ctx
                .unread
                .mark_all_read(&ctx.pocket, || ctx.publish_unread())
                .await?;
            to_value(&result)
        }

        "pocketGetRoomChannel" => {
            let user_id: i64 = arg(args, 0)?;
            crate::room::room_channel(&ctx.pocket, user_id).await
        }
        // 批量解析关注成员的房间频道（左侧列表一次性要全部）
        "pocketGetRoomChannels" => {
            let user_ids: Vec<i64> = arg(args, 0)?;
            crate::room::room_channels_batch(&ctx.room_cache, &ctx.pocket, &user_ids).await
        }
        "pocketGetServerDetail" => {
            let server_id: String = arg(args, 0)?;
            let force: bool = arg(args, 1).unwrap_or(false);
            let detail =
                crate::room::server_detail(&ctx.room_cache, &ctx.pocket, &server_id, force).await?;
            if ctx
                .unread
                .remember_server_channel_names(&detail.server_id, &detail.channels)
            {
                ctx.room_alerts()
                    .refresh_notify_flags(&ctx.unread.push_targets());
            }
            to_value(&detail)
        }
        "pocketGetRoomServerIcons" => {
            let server_ids: Vec<String> = arg(args, 0)?;
            to_value(
                &crate::room::room_server_icons(&ctx.room_cache, &ctx.pocket, &server_ids).await?,
            )
        }
        // 房间频道统一状态查询（room/info）：权限 / 门禁 / 暗号题面 / 关闭态单出口。
        // force=true 绕过 5 秒短缓存；门禁真相源由统一出口观察者同步（旧在途回包不会改写）。
        "pocketInspectRoomChannel" => {
            let channel_id: String = arg(args, 0)?;
            let force: bool = arg(args, 1).unwrap_or(false);
            let state =
                crate::room::inspect_room_channel(&ctx.room_cache, &ctx.pocket, &channel_id, force)
                    .await?;
            Ok(state.to_value())
        }
        "pocketGetRoomMessages" => {
            let channel_id: String = arg(args, 0)?;
            let server_id: String = arg(args, 1)?;
            let next_time: f64 = arg(args, 2).unwrap_or(0.0);
            let scope: String = arg(args, 3).unwrap_or_else(|_| "member".to_string());
            match crate::room::room_messages(
                &ctx.pocket,
                &channel_id,
                &server_id,
                next_time,
                &scope,
            )
            .await
            {
                Ok(value) => Ok(value),
                Err(err) => {
                    if crate::room::is_room_access_denied_message(&err) {
                        ctx.room_cache.invalidate_room_info(Some(&channel_id));
                        ctx.unread.mark_small_channel_access_denied(&channel_id);
                    }
                    Err(err)
                }
            }
        }
        "pocketGetRoomEssenceMessages" => {
            let channel_id: String = arg(args, 0)?;
            let server_id: String = arg(args, 1)?;
            let next_time: f64 = arg(args, 2).unwrap_or(0.0);
            match crate::room::room_essence_messages(
                &ctx.pocket,
                &channel_id,
                &server_id,
                next_time,
            )
            .await
            {
                Ok(value) => Ok(value),
                Err(err) => {
                    if crate::room::is_room_access_denied_message(&err) {
                        ctx.room_cache.invalidate_room_info(Some(&channel_id));
                        ctx.unread.mark_small_channel_access_denied(&channel_id);
                    }
                    Err(err)
                }
            }
        }
        "pocketGetRoomLastMessages" => {
            let server_ids: Vec<String> = arg(args, 0)?;
            crate::room::room_last_messages(&ctx.pocket, &server_ids).await
        }
        // 房间 QChat 气泡皮肤：同步气泡 DB 资源表，下载并解包 qchatAndroidUrl 后回传可渲染形状。
        "pocketRoomBubbleSkin" => {
            let bubble_id: String = arg(args, 0)?;
            let skin = crate::pocket_bubble_skin::get_room_bubble_skin(
                &ctx.http,
                &ctx.gate,
                &ctx.pocket,
                &bubble_id,
            )
            .await?;
            to_value(&skin)
        }
        // 进房：起 QChat 双会话并订阅频道；事件经 pocketRoomBatch 推给订阅窗口
        "pocketRoomQChatEnter" => {
            let server_id: String = arg(args, 0)?;
            let channel_id: String = arg(args, 1)?;
            let force_reconnect: bool = arg(args, 2).unwrap_or(false);
            let prefer_visitor: bool = arg(args, 3).unwrap_or(false);
            let read_only: bool = arg(args, 4).unwrap_or(false);
            let subscriber = caller_label(caller);
            let auth_generation = ctx.pocket.session_generation();
            let credentials = if ctx.pocket.authorized() {
                match ctx.pocket.im_credentials().await {
                    Ok(pair) => Some(pair),
                    Err(err) => {
                        crate::app_log::log_line(&format!(
                            "[pocket-room-qchat] 获取 IM 凭据失败: {err}"
                        ));
                        None
                    }
                }
            } else {
                None
            };
            // 与凭据同轮快照：先读客户端身份再复核世代，不把「读 profile」留到二次校验之后
            let profile = ctx.pocket.auth_state().client_profile;
            let device_id = ctx.device_id.clone();
            if ctx.pocket.session_generation() != auth_generation {
                return Ok(json!({
                    "ok": false,
                    "message": "登录状态已变更，请重试"
                }));
            }
            let http = crate::net::new_nim_client()?;
            let app = ctx.app_handle().ok();
            let target = subscriber.clone();
            ctx.room_qchat
                .enter(
                    &server_id,
                    &channel_id,
                    &subscriber,
                    credentials,
                    &profile,
                    &device_id,
                    force_reconnect,
                    prefer_visitor,
                    read_only,
                    http,
                    move |batch| {
                        if let Some(app) = &app {
                            emit_to_window_label(app, &target, "pocketRoomBatch", &batch);
                        }
                    },
                )
                .await
                .map(|result| to_value(&result))
                .and_then(|result| result)
        }
        "pocketRoomQChatLeave" => {
            let server_id: String = arg(args, 0)?;
            let channel_id: String = arg(args, 1)?;
            let subscriber = caller
                .map(|window| window.label().to_string())
                .unwrap_or_else(|| "main".to_string());
            ctx.room_qchat
                .leave(&server_id, &channel_id, &subscriber)
                .await;
            Ok(Value::Null)
        }

        // ===== 发消息 / 删消息（写操作，仍只在 Rust 拼报文） =====
        "pocketSendRoomMessage" => {
            let server_id: String = arg(args, 0)?;
            let channel_id: String = arg(args, 1)?;
            let subscriber = caller_label(caller);
            ctx.room_qchat
                .assert_write_allowed(&channel_id, &subscriber)?;
            // 只允许发起窗口自己的普通、已确认订阅；只读预览或未订阅窗口不能借用同频道权限。
            let Some(subscription) = ctx.room_qchat.confirmed_subscription(
                &server_id,
                &channel_id,
                &subscriber,
                Some(false),
            ) else {
                return Err("房间连接已失效，请重新进入房间".to_string());
            };
            let text: String = arg(args, 2)?;
            let reply: Option<ReplyArgs> = arg(args, 3)?;
            let request_token = ctx
                .pocket
                .token()
                .ok_or_else(|| "未登录口袋48账号".to_string())?;
            let reply = reply.map(|reply| crate::room_send::ReplyTarget {
                msg_id_client: reply.msg_id_client,
                sender_name: reply.sender_name,
                text: reply.text,
                gift_info: reply.gift_info,
            });
            // 等资料 / 权限期间若切换账号，旧会话已被 reset：不要拿旧输入继续发到新账号。
            if ctx.pocket.token().as_deref() != Some(request_token.as_str()) {
                return Err("登录状态已变更，请重新进入房间".to_string());
            }
            if ctx.room_qchat.confirmed_subscription(
                &server_id,
                &channel_id,
                &subscriber,
                Some(false),
            ) != Some(subscription)
            {
                return Err("房间连接已变更，请重新进入房间".to_string());
            }
            // 发出前强制复核 room/info：门禁 / 关闭 / 禁言 / 频道归属变化都不能继续发。
            let state =
                crate::room::inspect_room_channel(&ctx.room_cache, &ctx.pocket, &channel_id, true)
                    .await?;
            if ctx.pocket.token().as_deref() != Some(request_token.as_str()) {
                return Err("登录状态已变更，请重新进入房间".to_string());
            }
            if ctx.room_qchat.confirmed_subscription(
                &server_id,
                &channel_id,
                &subscriber,
                Some(false),
            ) != Some(subscription)
            {
                return Err("房间连接已变更，请重新进入房间".to_string());
            }
            let (permission, closed) = match state {
                crate::room::RoomChannelState::Ok {
                    permission, closed, ..
                } => (permission, closed),
                crate::room::RoomChannelState::Gated { gate, .. } => {
                    return Err(if gate.message.trim().is_empty() {
                        "房间访问权限已变更".to_string()
                    } else {
                        gate.message
                    });
                }
                crate::room::RoomChannelState::Missing { message } => return Err(message),
            };
            let echoed_channel = permission
                .get("channelId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let echoed_server = permission
                .get("serverId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if echoed_channel != channel_id
                || (!echoed_server.is_empty() && echoed_server != server_id)
            {
                return Err("房间访问权限已变更".to_string());
            }
            if closed {
                return Err("房间已关闭，不能发言".to_string());
            }
            if permission.get("sendText").and_then(Value::as_bool) != Some(true) {
                return Err("当前房间禁止发言".to_string());
            }
            // 房间内生效装扮：传 starId=房间所属成员 ownerId，由服务端按「房间专属 > 通用 > 默认」解析；
            // 接口成功时以返回的生效值为准（空串代表未佩戴/默认，不回落旧缓存）；仅查询失败或无 starId（None）时
            // 回落全局资料与 room/info。回复消息与塞纳河 APK（sendReplyTextMsg）对齐，bubbleId 固定为 '0'。
            let owner_id = permission.get("ownerId").and_then(Value::as_i64);
            let meta_bubble_id = permission
                .get("bubbleId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let profile = ctx.pocket.sender_profile().await;
            let dress_up = ctx.pocket.room_effective_dress_up(owner_id).await;
            if ctx.pocket.token().as_deref() != Some(request_token.as_str()) {
                return Err("登录状态已变更，请重新进入房间".to_string());
            }
            if ctx.room_qchat.confirmed_subscription(
                &server_id,
                &channel_id,
                &subscriber,
                Some(false),
            ) != Some(subscription)
            {
                return Err("房间连接已变更，请重新进入房间".to_string());
            }
            let mut effective_profile = profile.clone();
            if let Some(dress) = &dress_up {
                effective_profile.pf_url = dress.avatar_frame.clone();
            }
            let bubble_id = if reply.is_some() {
                "0".to_string()
            } else if let Some(dress) = &dress_up {
                if dress.bubble_id.is_empty() {
                    "0".to_string()
                } else {
                    dress.bubble_id.clone()
                }
            } else if meta_bubble_id.is_empty() {
                "0".to_string()
            } else {
                meta_bubble_id
            };
            let input = crate::room_send::build_send_input(
                &server_id,
                &channel_id,
                &text,
                reply.as_ref(),
                &effective_profile,
                &bubble_id,
            )?;
            let cooldown = permission
                .get("cdTime")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value as u64)
                .unwrap_or(0);
            let accid = ctx
                .room_qchat
                .accid_for(&server_id, &channel_id)
                .unwrap_or_default();
            let echo_body = input.body.clone();
            let echo_attachment = input.attachment.clone();
            let echo_ext = input.ext.clone();
            let msg_type = input.msg_type;
            let msg_id_client = input.msg_id_client.clone();
            let result = ctx
                .room_qchat
                .send(input, cooldown, &subscriber, subscription)
                .await?;
            // 回显一条本地消息：界面不用等服务端推送就能看到自己发的话。
            let message = json!({
                "serverId": server_id,
                "channelId": channel_id,
                "fromAccount": accid,
                "fromClientType": 0,
                "fromNick": profile.nickname,
                "time": result.time,
                "type": msg_type,
                "body": echo_body,
                "attachment": echo_attachment,
                "ext": echo_ext,
                "msgIdClient": result.msg_id_client,
                "msgIdServer": result.msg_id_server,
            });
            let msg_id_client = if result.msg_id_client.is_empty() {
                msg_id_client
            } else {
                result.msg_id_client
            };
            Ok(json!({
                "msgIdClient": msg_id_client,
                "msgIdServer": result.msg_id_server,
                "time": result.time,
                "message": message,
            }))
        }
        "pocketDeleteRoomMessage" => {
            let channel_id: String = arg(args, 0)?;
            let subscriber = caller_label(caller);
            ctx.room_qchat
                .assert_write_allowed(&channel_id, &subscriber)?;
            let msg_id_client: String = arg(args, 1)?;
            let msg_time: i64 = arg(args, 2)?;
            let request_token = ctx
                .pocket
                .token()
                .ok_or_else(|| "未登录口袋48账号".to_string())?;
            let (accid, _) = ctx.pocket.im_credentials().await?;
            // IM 凭证请求期间若切换账号，旧 accId 不能配新账号的 token 使用。
            if ctx.pocket.token().as_deref() != Some(request_token.as_str()) {
                return Err("登录状态已变更，请重试".to_string());
            }
            // 删除同样在等待凭证后复核权限、频道归属与账号代际；结果回来后再确认仍有写权限。
            let state =
                crate::room::inspect_room_channel(&ctx.room_cache, &ctx.pocket, &channel_id, true)
                    .await?;
            if ctx.pocket.token().as_deref() != Some(request_token.as_str()) {
                return Err("登录状态已变更，请重试".to_string());
            }
            let permission = match state {
                crate::room::RoomChannelState::Ok { permission, .. } => permission,
                crate::room::RoomChannelState::Gated { gate, .. } => {
                    return Err(if gate.message.trim().is_empty() {
                        "房间访问权限已变更".to_string()
                    } else {
                        gate.message
                    });
                }
                crate::room::RoomChannelState::Missing { message } => return Err(message),
            };
            if permission
                .get("channelId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                != channel_id
            {
                return Err("房间访问权限已变更".to_string());
            }
            ctx.room_qchat
                .assert_write_allowed(&channel_id, &subscriber)?;
            let envelope = ctx
                .pocket
                .post_room(
                    crate::room::ROOM_MSG_DELETE_URL,
                    &json!({
                        "accId": accid,
                        "msgIdClient": msg_id_client,
                        "channelId": channel_id,
                        "msgTime": msg_time,
                    }),
                )
                .await?
                .ok_or_else(|| "请先登录口袋48账号".to_string())?;
            if !envelope.is_ok() {
                return Err(envelope.message_or("删除房间消息失败"));
            }
            Ok(Value::Null)
        }

        // ===== 私信（消息盒） =====
        "pocketGetConversations" => {
            let last_time: i64 = arg(args, 0).unwrap_or(0);
            crate::pocket_message::conversations(&ctx.pocket, last_time).await
        }
        "pocketGetConversationMessages" => {
            let target_user_id: String = arg(args, 0)?;
            let last_time: i64 = arg(args, 1).unwrap_or(0);
            crate::pocket_message::history(&ctx.pocket, &target_user_id, last_time).await
        }

        // ===== 翻牌（提问） =====
        "pocketGetFanpaiCosts" => {
            let member_id: String = arg(args, 0)?;
            to_value(&crate::pocket_fanpai::costs(&ctx.pocket, &member_id).await?)
        }
        "pocketSubmitFanpaiQuestion" => {
            let input: crate::pocket_fanpai::FanpaiQuestionInput = arg(args, 0)?;
            crate::pocket_fanpai::submit(&ctx.pocket, &input).await
        }
        "pocketGetSpeakPermission" => {
            let fresh: bool = arg(args, 0).unwrap_or(false);
            let fanpai: bool = arg(args, 1).unwrap_or(false);
            to_value(&crate::pocket_fanpai::speak_permission_of(&ctx.pocket, fresh, fanpai).await?)
        }

        other => Err(format!("未实现的通道: {other}")),
    }
}

/// 开启小房间提醒前的强复核：必须明确正常、归属一致、未关闭且仍有留言板。
fn inspected_small_alert_ready(
    user_id: i64,
    server_id: &str,
    channel_id: &str,
    state: &crate::room::RoomChannelState,
) -> bool {
    let crate::room::RoomChannelState::Ok { meta, closed, .. } = state else {
        return false;
    };
    if *closed {
        return false;
    }
    meta.get("channelId").and_then(Value::as_str) == Some(channel_id)
        && meta.get("ownerId").and_then(Value::as_i64) == Some(user_id)
        && meta
            .get("serverId")
            .and_then(Value::as_str)
            .is_none_or(|value| value.is_empty() || value == server_id)
        && meta.get("hasMsgBoard") != Some(&Value::Bool(false))
}

/// `pocketSendRoomMessage` 的回复摘要（camelCase；不回复时为 null）。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyArgs {
    #[serde(default)]
    msg_id_client: String,
    #[serde(default)]
    sender_name: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    gift_info: Option<Value>,
}

#[cfg(test)]
mod tests {
    use super::inspected_small_alert_ready;
    use crate::room::{RoomChannelState, RoomGate, RoomGateKind};
    use serde_json::json;

    #[test]
    fn small_room_alert_enable_requires_matching_unlocked_inspection() {
        let ok = RoomChannelState::Ok {
            meta: json!({
                "channelId": "small",
                "serverId": "s1",
                "ownerId": 63,
                "hasMsgBoard": true
            }),
            permission: json!({}),
            closed: false,
        };
        assert!(inspected_small_alert_ready(63, "s1", "small", &ok));
        assert!(!inspected_small_alert_ready(64, "s1", "small", &ok));
        assert!(!inspected_small_alert_ready(63, "s2", "small", &ok));
        assert!(!inspected_small_alert_ready(63, "s1", "other", &ok));
        let closed = RoomChannelState::Ok {
            meta: json!({
                "channelId": "small",
                "serverId": "s1",
                "ownerId": 63,
                "hasMsgBoard": true
            }),
            permission: json!({}),
            closed: true,
        };
        assert!(!inspected_small_alert_ready(63, "s1", "small", &closed));
        let gated = RoomChannelState::Gated {
            gate: RoomGate {
                kind: RoomGateKind::Question,
                status: None,
                message: String::new(),
            },
            question: serde_json::Value::Null,
        };
        assert!(!inspected_small_alert_ready(63, "s1", "small", &gated));
        let missing = RoomChannelState::Missing {
            message: "频道不存在".to_string(),
        };
        assert!(!inspected_small_alert_ready(63, "s1", "small", &missing));
    }
}
