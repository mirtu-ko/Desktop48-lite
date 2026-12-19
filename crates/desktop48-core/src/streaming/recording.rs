//! Shared native RTMP → FLV recording core.
//!
//! NSH uses this directly from the preview backend. The existing Tauri task
//! runtime currently has its equivalent implementation in `tasks.rs`; this
//! module is the first reusable extraction used by NSH without copying any
//! upstream URLs or credentials into TSX.

use std::path::Path;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch};

/// Result of a recording that wrote at least one byte of FLV.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RecordingOutcome {
    /// Bytes written (including the FLV header).
    pub bytes: u64,
    /// Last media timestamp reported by the RTMP puller.
    pub elapsed_ms: u32,
}

/// Pull one RTMP stream and write FLV bytes to `output`.
///
/// `cancel` is forwarded to the shared RTMP client. Progress is reported after
/// each written chunk. If no bytes arrive (or the user cancels before first
/// frame), the empty output file is removed and an error is returned.
pub async fn record_rtmp_to_flv<F>(
    input_url: &str,
    output: &Path,
    cancel: watch::Receiver<bool>,
    mut progress: F,
) -> Result<RecordingOutcome, String>
where
    F: FnMut(u64, u32),
{
    let target = crate::rtmp::parse(input_url)?;
    let file = tokio::fs::File::create(output)
        .await
        .map_err(|error| format!("创建录制文件失败：{error}"))?;
    let (tx, mut rx) = mpsc::channel::<Result<crate::rtmp::client::Chunk, std::io::Error>>(16);
    let puller = tokio::spawn(async move {
        crate::rtmp::client::play(&target, Duration::from_secs(10), cancel, tx).await
    });

    let mut writer = tokio::io::BufWriter::with_capacity(256 * 1024, file);
    let mut bytes = 0u64;
    let mut elapsed_ms = 0u32;
    let mut stream_error: Option<String> = None;
    let mut write_error: Option<String> = None;

    while let Some(item) = rx.recv().await {
        match item {
            Ok(chunk) => {
                if let Err(error) = writer.write_all(&chunk.bytes).await {
                    write_error = Some(format!("写入录制文件失败：{error}"));
                    break;
                }
                bytes += chunk.bytes.len() as u64;
                elapsed_ms = elapsed_ms.max(chunk.elapsed_ms);
                progress(bytes, elapsed_ms);
            }
            Err(error) => {
                stream_error = Some(format!("读取直播流失败：{error}"));
                break;
            }
        }
    }

    drop(rx);
    if write_error.is_none() {
        match puller.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => stream_error = Some(error),
            Err(error) => stream_error = Some(format!("拉流任务异常：{error}")),
        }
    } else {
        puller.abort();
        let _ = puller.await;
    }
    if let Err(error) = writer.flush().await
        && write_error.is_none()
    {
        write_error = Some(format!("刷新录制文件失败：{error}"));
    }
    drop(writer);

    if let Some(error) = write_error {
        let _ = tokio::fs::remove_file(output).await;
        return Err(error);
    }
    if bytes == 0 {
        let _ = tokio::fs::remove_file(output).await;
        return Err(
            stream_error.unwrap_or_else(|| "直播流未产出数据（可能已下播或已停止）".to_string())
        );
    }
    // Preserve the bytes already written even if the upstream ended with an
    // error; this mirrors the Tauri recording runtime's "有数据就收尾" rule.
    let _ = stream_error;
    Ok(RecordingOutcome { bytes, elapsed_ms })
}
