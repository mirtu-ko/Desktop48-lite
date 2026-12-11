//! 下载 / 录制任务：回放走内置 HLS 下载，直播录制走内置 RTMP 拉流，均不依赖 FFmpeg。
//!
//! 事件与参数口径与 `src/bridge.ts` 的通道表一致；`mod.rs` 的 `dispatch_from` 只做权限收敛与转调。

use serde_json::Value;

use super::super::{BridgeContext, arg, to_value};

pub(crate) async fn dispatch(
    ctx: &BridgeContext,
    channel: &str,
    args: &[Value],
    _caller: Option<&tauri::WebviewWindow>,
) -> Result<Value, String> {
    match channel {
        // ===== 下载 / 录制任务 =====
        // 两组共用同一套机制，差别只在产物格式（见 tasks.rs 的 TaskKind）
        "downloadTaskStart" | "recordTaskStart" => {
            let kind = if channel == "recordTaskStart" {
                crate::tasks::TaskKind::Record
            } else {
                crate::tasks::TaskKind::Download
            };
            let url: String = arg(args, 0)?;
            let filename: String = arg(args, 1)?;
            let live_id: String = arg(args, 2)?;
            let save_dir = ctx
                .db
                .with(|db| db.config("downloadDirectory"))?
                .as_str()
                .unwrap_or_default()
                .to_string();
            ctx.tasks
                .start(kind, &url, &filename, &live_id, &save_dir)
                .await
                .map(Value::String)
        }
        "downloadTaskStop" | "recordTaskStop" => {
            let kind = if channel == "recordTaskStop" {
                crate::tasks::TaskKind::Record
            } else {
                crate::tasks::TaskKind::Download
            };
            let live_id: String = arg(args, 0)?;
            ctx.tasks.stop(kind, &live_id).await;
            Ok(Value::Null)
        }
        "downloadTaskList" => to_value(&ctx.tasks.list(crate::tasks::TaskKind::Download)),
        "recordTaskList" => to_value(&ctx.tasks.list(crate::tasks::TaskKind::Record)),
        "downloadTaskRemove" | "recordTaskRemove" => {
            let kind = if channel == "recordTaskRemove" {
                crate::tasks::TaskKind::Record
            } else {
                crate::tasks::TaskKind::Download
            };
            let live_id: String = arg(args, 0)?;
            ctx.tasks.remove(kind, &live_id);
            Ok(Value::Null)
        }

        other => Err(format!("未实现的通道: {other}")),
    }
}
