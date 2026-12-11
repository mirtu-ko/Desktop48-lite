//! 真实回放的端到端核对（需要网络，默认不跑）。
//!
//! 用法：
//! ```text
//! D48_HLS_URL='https://idol-vod.48.cn/…/xxx.m3u8' \
//!   cargo test --test hls_real -- --ignored --nocapture
//! ```
//! 产物落在 `std::env::temp_dir()/d48-hls-<n>.mp4`，可用
//! `ffprobe` / `ffmpeg -i out.mp4 -map 0:v -f framemd5 -` 与
//! `ffmpeg -i <m3u8> -c copy ref.mp4` 的对拍结果比较。

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use desktop48_lite_lib::hls;

#[tokio::test]
#[ignore = "需要网络与真实回放地址（D48_HLS_URL）"]
async fn downloads_real_playback() {
    let Ok(url) = std::env::var("D48_HLS_URL") else {
        eprintln!("未设置 D48_HLS_URL，跳过");
        return;
    };
    let output: PathBuf = std::env::temp_dir().join("d48-hls-real.mp4");
    let gate = Arc::new(desktop48_lite_lib::net::NetGate::new());
    let outcome = hls::download(
        &url,
        &output,
        gate,
        || false,
        |progress| {
            eprintln!(
                "[{}] {}/{} 分片 {}B",
                progress.elapsed,
                progress.segments,
                progress.total_segments,
                progress.downloaded_bytes
            );
        },
    )
    .await
    .expect("下载失败");
    eprintln!("完成: {outcome:?}");
    assert!(output.is_file());
    assert!(outcome.video_samples > 0);
    assert!(outcome.duration_90k > 0);
}

#[tokio::test]
#[ignore = "需要网络与真实回放地址（D48_HLS_URL）"]
async fn cancel_keeps_a_playable_partial() {
    let Ok(url) = std::env::var("D48_HLS_URL") else {
        eprintln!("未设置 D48_HLS_URL，跳过");
        return;
    };
    let output: PathBuf = std::env::temp_dir().join("d48-hls-partial.mp4");
    let _ = std::fs::remove_file(&output);
    let gate = Arc::new(desktop48_lite_lib::net::NetGate::new());
    // 写到第 20 个分片就当成用户点了「结束」
    let stop_after = 20;
    let written = Arc::new(AtomicUsize::new(0));
    let counter = written.clone();
    let outcome = hls::download(
        &url,
        &output,
        gate,
        move || counter.load(Ordering::Relaxed) >= stop_after,
        {
            let counter = written.clone();
            move |progress| counter.store(progress.segments, Ordering::Relaxed)
        },
    )
    .await
    .expect("取消后应当以成功收尾（保留已下载部分）");

    assert!(outcome.cancelled, "应当标记为取消");
    assert!(outcome.video_samples > 0);
    assert!(output.is_file(), "取消也要留下产物");
    let size = std::fs::metadata(&output).expect("产物存在").len();
    eprintln!(
        "取消保留: 分片={} 时长={:.2}s {}B",
        outcome.segments,
        outcome.duration_90k as f64 / 90000.0,
        size
    );
    assert!(size > 0);
    assert!(outcome.segments < 289, "应当提前停下");
}
