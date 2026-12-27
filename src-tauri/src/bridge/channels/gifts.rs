//! 礼物域：直播 / 房间送礼、余额、待核对记录与理性消费提醒。
//!
//! 渲染层只传展示数据与用户确认的选择，凭证与送礼路由都在 `pocket_gift` 内。

use serde_json::Value;

use super::super::{BridgeContext, arg, caller_label, to_value};
use crate::pocket_gift::{
    LiveGiftOrder, RoomGiftOrder, clear_live_gift_review, get_gift_consume_reminder,
    get_live_gift_balance, get_live_gift_quantities, get_live_gift_review, get_live_gifts,
    get_room_gift_quantities, get_room_gifts, remember_gift_consume_reminder, send_live_gift,
    send_room_gift,
};

pub(crate) async fn dispatch(
    ctx: &BridgeContext,
    channel: &str,
    args: &[Value],
    caller: Option<&tauri::WebviewWindow>,
) -> Result<Value, String> {
    match channel {
        "pocketGetLiveGifts" => {
            let live_id: String = arg(args, 0)?;
            to_value(&get_live_gifts(&ctx.pocket, &live_id).await?)
        }
        "pocketGetLiveGiftBalance" => {
            let account: String = arg(args, 0)?;
            to_value(&get_live_gift_balance(&ctx.pocket, &account).await?)
        }
        "pocketGetLiveGiftQuantities" => {
            let gift_id: String = arg(args, 0)?;
            to_value(&get_live_gift_quantities(&ctx.pocket, &gift_id).await?)
        }
        "pocketSendLiveGift" => {
            let order: LiveGiftOrder = arg(args, 0)?;
            send_live_gift(&ctx.pocket, order).await
        }
        "pocketGetRoomGifts" => {
            let channel_id: String = arg(args, 0)?;
            to_value(&get_room_gifts(&ctx.room_cache, &ctx.pocket, &channel_id).await?)
        }
        "pocketGetRoomGiftQuantities" => {
            let gift_id: String = arg(args, 0)?;
            to_value(&get_room_gift_quantities(&gift_id)?)
        }
        "pocketSendRoomGift" => {
            let order: RoomGiftOrder = arg(args, 0)?;
            ctx.room_qchat
                .assert_write_allowed(&order.channel_id, &caller_label(caller))?;
            send_room_gift(&ctx.room_cache, &ctx.pocket, order).await
        }
        "pocketCheckGiftConsumeReminder" => {
            let account: String = arg(args, 0)?;
            to_value(&get_gift_consume_reminder(&ctx.pocket, &account).await?)
        }
        "pocketRememberGiftConsumeReminder" => {
            let account: String = arg(args, 0)?;
            remember_gift_consume_reminder(&ctx.pocket, &account)?;
            Ok(Value::Null)
        }
        "pocketGetLiveGiftReview" => {
            let account: String = arg(args, 0)?;
            to_value(&get_live_gift_review(&ctx.pocket, &account)?)
        }
        "pocketClearLiveGiftReview" => {
            let account: String = arg(args, 0)?;
            let review_id: String = arg(args, 1)?;
            clear_live_gift_review(&ctx.pocket, &account, &review_id)?;
            Ok(Value::Null)
        }
        other => Err(format!("未实现的通道: {other}")),
    }
}
