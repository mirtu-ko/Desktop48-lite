/**
 * HLS 回放的内置下载器：m3u8 → TS 分片 → MP4，全程不依赖外部 ffmpeg。
 *
 * 只覆盖「回放」这一类源（VOD m3u8 收尾列表 + 明文 TS + H.264/AAC 直通），
 * 直播播放/录制走 `rtmp/`（见 `docs/rtmp-native-live.md`）。能力边界是刻意画的：
 * 加密、fMP4（EXT-X-MAP）、BYTERANGE 一律显式拒绝，而不是半吊子支持后产出坏文件。
 *
 * 编排思路：分片并发拉取（默认 4 路），**按序**解复用并写盘，
 * 因此内存里最多压着「并发数 + 1」个分片；进度按已写分片数上报。
 */
pub mod audio;
pub mod avc;
pub mod mp4;
pub mod playlist;
pub mod ts;

use std::collections::HashMap;
use std::io::{BufWriter, Seek, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinSet;

use crate::net;

/// 播放列表本身就是几百字节，给 4MB 已经很宽松
const PLAYLIST_MAX_BYTES: usize = 4 * 1024 * 1024;
/// 实测分片约 2.1MB；留足余量防止异常源把内存吃穿
const SEGMENT_MAX_BYTES: usize = 64 * 1024 * 1024;
/// 并发拉分片数：实测单片 7~14MB/s，4 路足够跑满家用带宽
const SEGMENT_CONCURRENCY: usize = 4;
const SEGMENT_RETRIES: u32 = 3;
const SEGMENT_TIMEOUT: Duration = Duration::from_secs(90);
const PLAYLIST_TIMEOUT: Duration = Duration::from_secs(20);
/// 「停止」的响应粒度：等分片途中每隔这么久看一眼取消标记
const CANCEL_POLL: Duration = Duration::from_millis(250);
const WRITE_BUFFER_BYTES: usize = 1 << 20;

/// 格式化耗时串（`HH:MM:SS.ss`），UI 直接展示。
pub fn format_elapsed(seconds: f64) -> String {
    let total = if seconds.is_finite() && seconds > 0.0 {
        seconds
    } else {
        0.0
    };
    let hours = (total / 3600.0).floor() as u64;
    let minutes = ((total - hours as f64 * 3600.0) / 60.0).floor() as u64;
    let secs = total - hours as f64 * 3600.0 - minutes as f64 * 60.0;
    format!("{hours:02}:{minutes:02}:{secs:05.2}")
}

/// 判断是不是 HLS 播放列表地址（内置下载器只处理这类源）。
pub fn is_hls_url(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    path.to_ascii_lowercase().ends_with(".m3u8")
}

/// 下载进度。`elapsed` 为 `HH:MM:SS.ss`，UI 无需感知实现细节。
#[derive(Debug, Clone, PartialEq)]
pub struct Progress {
    pub elapsed: String,
    pub downloaded_bytes: u64,
    /// 0 表示源没给 Content-Length，UI 只能显示已下载量
    pub total_bytes: u64,
    pub segments: usize,
    pub total_segments: usize,
}

/// 成功收尾后的事实（日志用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Outcome {
    /// 用户中途停止：产物已收尾（moov 已写），能播放，但时长只是已下载的部分
    pub cancelled: bool,
    pub bytes: u64,
    pub segments: usize,
    pub video_samples: usize,
    pub audio_samples: usize,
    /// 90kHz tick
    pub duration_90k: i64,
}

/// 下载一个回放。`cancelled` 用来响应「停止任务」，`progress` 每写完一个分片回调一次。
pub async fn download<C, P>(
    url: &str,
    output: &Path,
    gate: Arc<net::NetGate>,
    cancelled: C,
    progress: P,
) -> Result<Outcome, String>
where
    C: Fn() -> bool,
    P: Fn(Progress),
{
    run(url, output, gate, &cancelled, &progress).await
}

/// 中途失败时删掉「本次写的」半成品。
///
/// 只删 `.part` 临时文件：正式路径上的旧文件在整个过程里都不动，
/// 失败时用户原来的产物还在（以前是先截断再删，等于把旧文件一起吃了）。
struct PartialFile<'a> {
    path: &'a Path,
    keep: bool,
}

impl Drop for PartialFile<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(self.path);
        }
    }
}

async fn run<C, P>(
    url: &str,
    output: &Path,
    gate: Arc<net::NetGate>,
    cancelled: &C,
    progress: &P,
) -> Result<Outcome, String>
where
    C: Fn() -> bool,
    P: Fn(Progress),
{
    // 客户端超时给足：链路上限由每次请求自己的 timeout 决定
    let client = net::new_client_with_timeout(SEGMENT_TIMEOUT)?;

    let raw =
        net::fetch_bytes_with_timeout(&client, &gate, url, PLAYLIST_MAX_BYTES, PLAYLIST_TIMEOUT)
            .await?;
    let text = String::from_utf8(raw).map_err(|_| "播放列表不是有效的 UTF-8 内容".to_string())?;
    let list = playlist::parse(url, &text)?;
    if !list.ended {
        return Err("该播放列表还在更新（直播流），内置下载只支持已收尾的回放".to_string());
    }
    if list.segments.is_empty() {
        return Err("播放列表里没有任何分片".to_string());
    }

    let total_segments = list.segments.len();
    progress(Progress {
        elapsed: format_elapsed(0.0),
        downloaded_bytes: 0,
        total_bytes: 0,
        segments: 0,
        total_segments,
    });

    // 先写同目录的 .part，全部成功才替换正式文件：失败时不留半截、也不动旧文件
    let mut part_name = output.file_name().unwrap_or_default().to_os_string();
    part_name.push(".part");
    let part = output.with_file_name(part_name);
    let file = std::fs::File::create(&part).map_err(|err| format!("创建文件失败: {err}"))?;
    let mut partial = PartialFile {
        path: &part,
        keep: false,
    };
    // 文件句柄推迟到第一个分片解析出轨道信息后才交给写入器
    let mut file_slot = Some(file);
    let mut writer: Option<Mux<BufWriter<std::fs::File>>> = None;
    let mut demuxer = ts::Demuxer::new();
    let mut downloaded_bytes = 0_u64;
    let mut written_segments = 0_usize;

    // 分片乱序下载、顺序写盘：`buffered` 只在等待前一个分片时短暂堆积
    let mut pending: JoinSet<(usize, Result<Vec<u8>, String>)> = JoinSet::new();
    let mut buffered: HashMap<usize, Vec<u8>> = HashMap::new();
    let mut next_spawn = 0_usize;
    let mut next_write = 0_usize;
    // 暂停而不是丢弃：已经写进 MP4 的采样是完整的，收尾（写 moov）之后可以正常播放
    let mut stopped = false;

    while next_write < total_segments {
        if cancelled() {
            stopped = true;
            pending.abort_all();
            break;
        }
        while next_spawn < total_segments && pending.len() < SEGMENT_CONCURRENCY {
            let client = client.clone();
            let gate = gate.clone();
            let target = list.segments[next_spawn].uri.clone();
            let index = next_spawn;
            pending.spawn(async move {
                let result = fetch_segment(&client, &gate, &target).await;
                (index, result)
            });
            next_spawn += 1;
        }

        // 取消要能立刻生效：分片请求最长可能挂到 SEGMENT_TIMEOUT，
        // 只靠循环入口的检查会让「停止」看起来没反应，所以用 select 轮询取消标记
        let joined = tokio::select! {
            joined = pending.join_next() => joined,
            _ = tokio::time::sleep(CANCEL_POLL) => {
                if cancelled() {
                    stopped = true;
                    pending.abort_all();
                    break;
                }
                continue;
            }
        }
        .ok_or_else(|| "分片下载任务意外中断".to_string())?;
        let (index, result) = joined.map_err(|err| format!("分片下载任务失败: {err}"))?;
        let bytes = result?;
        downloaded_bytes += bytes.len() as u64;
        buffered.insert(index, bytes);

        // 顺序推进：只有当前应写的分片到齐了才动 demuxer
        while let Some(bytes) = buffered.remove(&next_write) {
            if cancelled() {
                stopped = true;
                pending.abort_all();
                break;
            }
            demuxer
                .push(&bytes)
                .map_err(|err| format!("第 {} 个分片解析失败: {err}", next_write + 1))?;
            let chunk = demuxer
                .end_segment()
                .map_err(|err| format!("第 {} 个分片解析失败: {err}", next_write + 1))?;
            if chunk.is_empty() && next_write == 0 {
                return Err("分片里没有找到音视频数据（源可能是 fMP4 或加密流）".to_string());
            }

            if writer.is_none() {
                let sink = file_slot
                    .take()
                    .ok_or_else(|| "MP4 写入器重复初始化".to_string())?;
                writer = Some(Mux::new(
                    BufWriter::with_capacity(WRITE_BUFFER_BYTES, sink),
                    demuxer.info(),
                )?);
            }
            let mux = writer.as_mut().expect("刚初始化");
            mux.write_chunk(&chunk)?;

            written_segments += 1;
            next_write += 1;
            progress(Progress {
                elapsed: format_elapsed(mux.elapsed_seconds()),
                downloaded_bytes,
                total_bytes: 0,
                segments: written_segments,
                total_segments,
            });
        }

        if stopped {
            break;
        }
    }

    // 一片都没写成就没什么可保留的：按取消报错（不留空文件）
    let mux = writer.ok_or_else(|| "下载已取消".to_string())?;
    let summary = mux.finish()?;
    // moov 在文件尾时网页/手机播放要先把索引拖下来才能开播：先重排成 faststart 布局
    mp4::faststart(&part).map_err(|err| format!("整理 MP4 索引失败: {err}"))?;
    // 换名之前旧文件一直保持可用（同盘 rename 是原子的）
    if output.exists() {
        std::fs::remove_file(output).map_err(|err| format!("替换旧文件失败: {err}"))?;
    }
    std::fs::rename(&part, output).map_err(|err| format!("重命名产物失败: {err}"))?;
    partial.keep = true;
    Ok(Outcome {
        cancelled: stopped,
        bytes: summary.bytes,
        segments: written_segments,
        video_samples: summary.video_samples,
        audio_samples: summary.audio_samples,
        duration_90k: summary.video_duration_90k,
    })
}

/// 单个分片：3 次尝试，指数退避。分片之间互不影响，所以重试可以很朴素。
async fn fetch_segment(
    client: &reqwest::Client,
    gate: &Arc<net::NetGate>,
    url: &str,
) -> Result<Vec<u8>, String> {
    let mut last = String::new();
    for attempt in 0..SEGMENT_RETRIES {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(300 * (1 << attempt))).await;
        }
        match net::fetch_bytes_with_timeout(client, gate, url, SEGMENT_MAX_BYTES, SEGMENT_TIMEOUT)
            .await
        {
            Ok(bytes) => return Ok(bytes),
            Err(err) => last = err,
        }
    }
    Err(format!("分片下载失败（重试 {SEGMENT_RETRIES} 次）: {last}"))
}

/// 音视频两条轨道的写入状态：把每路的第一帧对齐到 0，并按时间交错写。
struct Mux<W: Write + Seek> {
    writer: mp4::Mp4Writer<W>,
    /// 视频原点（90kHz）
    video_origin: i64,
    /// 音频原点（采样率 tick）
    audio_origin: i64,
    sample_rate: u32,
    last_video: i64,
    last_audio: i64,
}

impl<W: Write + Seek> Mux<W> {
    fn new(writer: W, info: &ts::Demuxed) -> Result<Self, String> {
        let has_video = info.sps.is_some() && info.pps.is_some();
        let video = if has_video {
            let sps = info.sps.clone().expect("checked");
            let pps = info.pps.clone().expect("checked");
            let size = info
                .video_size
                .ok_or_else(|| "无法从 SPS 解出视频分辨率".to_string())?;
            let avcc = avc::avcc_config(&sps, &pps)
                .ok_or_else(|| "构造 avcC 失败（SPS/PPS 不完整）".to_string())?;
            Some(mp4::VideoTrackInit {
                width: size.width,
                height: size.height,
                avcc,
            })
        } else {
            None
        };

        let sample_rate = info.sample_rate.unwrap_or(44_100);
        let audio = match (info.sample_rate, info.channels, info.object_type) {
            (Some(rate), Some(channels), Some(object_type)) => {
                let asc = audio::asc(object_type, rate, channels)
                    .ok_or_else(|| "不支持的 AAC 配置（只支持 AAC-LC）".to_string())?;
                Some(mp4::AudioTrackInit {
                    sample_rate: rate,
                    channels,
                    asc,
                })
            }
            _ => None,
        };

        if video.is_none() && audio.is_none() {
            return Err("分片里既没有 H.264 也没有 AAC".to_string());
        }

        let writer = mp4::Mp4Writer::new(writer, video, audio)
            .map_err(|err| format!("初始化 MP4 写入器失败: {err}"))?;
        Ok(Self {
            writer,
            // 真正的原点要等第一帧到手才知道，见 write_chunk
            video_origin: i64::MIN,
            audio_origin: i64::MIN,
            sample_rate,
            last_video: 0,
            last_audio: 0,
        })
    }

    fn write_chunk(&mut self, chunk: &ts::Chunk) -> Result<(), String> {
        let first_video = chunk.video.first().map(|sample| sample.dts);
        let first_audio = chunk.audio.first().map(|sample| sample.pts);
        if self.video_origin == i64::MIN {
            // 音视频共用 90kHz 原点：取两者中较早的一方，另一路补齐差值
            let origin = match (first_video, first_audio) {
                (Some(dts), Some(pts)) => dts.min(pts * 90_000 / self.sample_rate as i64),
                (Some(dts), None) => dts,
                (None, Some(pts)) => pts * 90_000 / self.sample_rate as i64,
                (None, None) => 0,
            };
            self.video_origin = origin;
            self.audio_origin = origin * self.sample_rate as i64 / 90_000;
        }

        let mut vi = 0_usize;
        let mut ai = 0_usize;
        while vi < chunk.video.len() || ai < chunk.audio.len() {
            let video_first = match (chunk.video.get(vi), chunk.audio.get(ai)) {
                (Some(video), Some(sound)) => {
                    (video.dts - self.video_origin) * self.sample_rate as i64
                        <= (sound.pts - self.audio_origin) * 90_000
                }
                (Some(_), None) => true,
                _ => false,
            };
            if video_first {
                let sample = &chunk.video[vi];
                let dts = (sample.dts - self.video_origin).max(self.last_video);
                let pts = (sample.pts - self.video_origin).max(dts);
                self.writer
                    .push_video(dts, pts, sample.key, &sample.data)
                    .map_err(|err| format!("写入视频帧失败: {err}"))?;
                self.last_video = dts;
                vi += 1;
            } else {
                let sample = &chunk.audio[ai];
                let pts = (sample.pts - self.audio_origin).max(self.last_audio);
                self.writer
                    .push_audio(pts, &sample.data)
                    .map_err(|err| format!("写入音频帧失败: {err}"))?;
                self.last_audio = pts;
                ai += 1;
            }
        }
        Ok(())
    }

    fn elapsed_seconds(&self) -> f64 {
        self.last_video as f64 / 90_000.0
    }

    fn finish(self) -> Result<mp4::Summary, String> {
        let (mut sink, summary) = self
            .writer
            .finish()
            .map_err(|err| format!("收尾 MP4 失败: {err}"))?;
        // BufWriter 出错才会走到这里：写盘失败必须报出来，不能当成下载成功
        sink.flush().map_err(|err| format!("写入文件失败: {err}"))?;
        Ok(summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hls_url_detection() {
        assert!(is_hls_url("https://x.snh48.com/a/b/index.m3u8"));
        assert!(is_hls_url("https://x.snh48.com/a/b/index.M3U8?token=1"));
        assert!(!is_hls_url("https://x.snh48.com/a/b/index.ts"));
        assert!(!is_hls_url("rtmp://x.snh48.com/live/1"));
    }

    /// 失败时只清 `.part`，正式文件必须原样留着（以前是先截断再删，等于把旧文件吃了）
    #[test]
    fn partial_file_never_touches_the_real_output() {
        let dir = std::env::temp_dir().join(format!("d48-partial-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let output = dir.join("old.mp4");
        std::fs::write(&output, b"previous").unwrap();
        let part = dir.join("old.mp4.part");
        std::fs::write(&part, b"half").unwrap();

        {
            let _guard = PartialFile {
                path: &part,
                keep: false,
            };
        }
        assert!(!part.exists(), "重试残留必须清掉");
        assert_eq!(std::fs::read(&output).unwrap(), b"previous");

        // 成功路径：keep 之后不删
        std::fs::write(&part, b"done").unwrap();
        {
            let guard = PartialFile {
                path: &part,
                keep: true,
            };
            drop(guard);
        }
        assert!(part.exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
