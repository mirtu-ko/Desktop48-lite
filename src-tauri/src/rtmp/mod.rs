//! 内置 RTMP 拉流：直播播放不再依赖外部 FFmpeg。
//!
//! 链路：`rtmp://` → TCP 握手 → `connect` / `createStream` / `play` → audio/video 消息
//! （消息体就是 FLV tag body）→ 补 tag 头 → 本地 axum 的 chunked 响应 → mpegts.js。
//! 全程只转发，没有解码/编码，画质与耗时和 `ffmpeg -c copy -f flv` 等价。

pub mod aac;
pub mod client;
pub mod flv;
mod url;

pub use url::{Target, parse};

/// 是否走内置 RTMP 拉流。只看协议：`rtmps://` 需要 TLS，明确不支持。
pub fn is_rtmp_url(url: &str) -> bool {
    url.trim().to_ascii_lowercase().starts_with("rtmp://")
}

#[cfg(test)]
pub(crate) mod loopback;

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::sync::{mpsc, watch};

    use super::loopback::{self, Tag};
    use super::{client, flv, url::Target};

    const VIDEO_SEQUENCE_HEADER: &[u8] = &[
        0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x64, 0x00, 0x1F, 0xFF, 0xE1, 0x00,
    ];
    const VIDEO_FRAME: &[u8] = &[0x27, 0x01, 0x00, 0x00, 0x00, 0x02, 0x09, 0x10];
    const AUDIO_FRAME: &[u8] = &[0xAF, 0x01, 0x02, 0x10];

    /// 三个 tag：视频 sequence header / 音频（缺 AAC sequence header 的裸帧）/ 视频帧，
    /// 时间戳从 7000 起。48 官方 Zego 推流的 audio 消息就是这样只有 `af 01 …`。
    fn sample_tags() -> Vec<Tag> {
        vec![
            (9, 7000, VIDEO_SEQUENCE_HEADER.to_vec()),
            (8, 7000, AUDIO_FRAME.to_vec()),
            (9, 7040, VIDEO_FRAME.to_vec()),
        ]
    }

    fn target(port: u16) -> Target {
        Target {
            host: "127.0.0.1".to_string(),
            port,
            app: "live".to_string(),
            stream_key: "abc".to_string(),
            tc_url: format!("rtmp://127.0.0.1:{port}/live"),
        }
    }

    #[test]
    fn detects_rtmp_urls() {
        assert!(super::is_rtmp_url("rtmp://a.48.cn/live/1"));
        assert!(super::is_rtmp_url("  RTMP://a.48.cn/live/1"));
        assert!(!super::is_rtmp_url("https://a.48.cn/live/1.m3u8"));
        assert!(!super::is_rtmp_url("rtmps://a.48.cn/live/1"));
    }

    #[tokio::test]
    async fn pulls_stream_and_muxes_flv() {
        let port = loopback::spawn(sample_tags()).await;
        let (tx, mut rx) = mpsc::channel(16);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        client::play(&target(port), Duration::from_secs(5), cancel_rx, tx)
            .await
            .expect("内置 RTMP 拉流应当成功");

        let mut stream = Vec::new();
        while let Some(chunk) = rx.recv().await {
            stream.extend_from_slice(&chunk.unwrap().bytes);
        }

        assert_eq!(&stream[..flv::HEADER_LEN], &flv::header());
        let tags = loopback::parse(&stream);
        assert_eq!(
            tags.len(),
            4,
            "缺 AAC 头时会在首个裸帧前补一条 sequence header"
        );
        assert_eq!(tags[0].0, flv::TAG_TYPE_VIDEO);
        assert_eq!(tags[0].1, 0, "第一个 tag 的时间戳被搬到 0");
        assert_eq!(tags[0].2, VIDEO_SEQUENCE_HEADER);
        assert_eq!(tags[1].0, flv::TAG_TYPE_AUDIO);
        assert_eq!(tags[1].1, 0, "同一起点的音频不倒退也不前移");
        assert_eq!(
            tags[1].2,
            [0xAF, 0x00, 0x12, 0x10],
            "补出的 AudioSpecificConfig：AAC-LC / 44.1k / stereo"
        );
        assert_eq!(tags[2].0, flv::TAG_TYPE_AUDIO);
        assert_eq!(tags[2].1, 0);
        assert_eq!(tags[2].2, AUDIO_FRAME, "音频负载原样转发，不做重编码");
        assert_eq!(tags[3].0, flv::TAG_TYPE_VIDEO);
        assert_eq!(tags[3].1, 40, "后续时间戳保持相对间隔");
        assert_eq!(tags[3].2, VIDEO_FRAME);
    }

    #[tokio::test]
    async fn stops_when_cancelled() {
        let port = loopback::spawn(sample_tags()).await;
        let (tx, _rx) = mpsc::channel(16);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let _ = cancel_tx.send(true);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            client::play(&target(port), Duration::from_secs(5), cancel_rx, tx),
        )
        .await
        .expect("取消后必须立即返回");
        assert!(result.is_ok());
    }

    /// 上游还没推任何数据就断开：客户端应当正常收尾，把「空」交给首帧门控。
    #[tokio::test]
    async fn ends_without_data_when_upstream_is_silent() {
        let port = loopback::spawn(Vec::new()).await;
        let (tx, mut rx) = mpsc::channel(16);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            client::play(&target(port), Duration::from_secs(5), cancel_rx, tx),
        )
        .await
        .expect("上游断开后不应挂住");
        assert!(result.is_ok());
        assert!(rx.recv().await.is_none(), "没有数据就不该有 chunk");
    }
}
