//! FLV 封装：RTMP 的 audio/video 消息体就是 FLV tag body，这里补 tag 头与流头，
//! 并对 48 官方直播的 AAC 音轨做解码重编码（见 [`super::aac`]），生成合法
//! `AudioSpecificConfig` 与单调音频时间戳。
//!
//! RTMP 的时间戳是「服务器开机以来的毫秒数」，玩家看到的时间轴必须从 0 起，
//! 所以第一个 tag 的时间戳被当成原点，后续一律减去它；时间戳回退时夹住而不是倒退，
//! 否则 mpegts.js 会把时间轴判定为异常。

use super::aac::AacTranscoder;

pub const TAG_TYPE_AUDIO: u8 = 8;
pub const TAG_TYPE_VIDEO: u8 = 9;
/// FLV 流头（9 字节 body + 4 字节 PreviousTagSize0）
pub const HEADER_LEN: usize = 13;
/// tag 头 11 字节 + 尾部 PreviousTagSize 4 字节
#[cfg(test)]
const TAG_OVERHEAD: usize = 15;
/// FLV tag 的数据长度字段只有 3 字节
const MAX_BODY_LEN: usize = 0xFF_FFFF;
/// `wrapping_sub` 结果超过一半量程就说明是「倒退」，不是真的隔了 24 天
///
/// 典型来源是音视频起点不齐（首条音频 5000、首条视频 4990）：直接当相对时间写进文件，
/// 时间轴会跳到 49.7 天。按倒退处理（夹到上一条）才是播放器期望的语义。
const WRAP_THRESHOLD: u32 = u32::MAX / 2;

/// 流头。音视频标志位一律置为 1：直播流几乎都是双路，
/// 而「声明没有音轨」会让播放器直接丢掉后到的音频 tag。
pub fn header() -> [u8; HEADER_LEN] {
    [
        b'F', b'L', b'V', 0x01, // 签名 + 版本 1
        0x05, // 有音频 + 有视频
        0x00, 0x00, 0x00, 0x09, // 数据偏移
        0x00, 0x00, 0x00, 0x00, // PreviousTagSize0
    ]
}

pub fn push_tag(out: &mut Vec<u8>, tag_type: u8, timestamp: u32, body: &[u8]) {
    if body.len() > MAX_BODY_LEN {
        return;
    }
    let size = body.len() as u32;
    out.push(tag_type);
    out.extend_from_slice(&size.to_be_bytes()[1..]);
    out.extend_from_slice(&timestamp.to_be_bytes()[1..]);
    out.push((timestamp >> 24) as u8);
    out.extend_from_slice(&[0, 0, 0]); // stream id
    out.extend_from_slice(body);
    out.extend_from_slice(&(size + 11).to_be_bytes());
}

/// 把 RTMP 的绝对时间戳搬到从 0 起的 FLV 时间轴
#[derive(Default)]
pub struct Muxer {
    origin: Option<u32>,
    /// 音视频各自维护上一条时间戳：互不钳制，否则重编码后的音频会被视频时间戳
    /// 压成重复时间戳（mpegts/ffmpeg 都会判定 DTS 非单调）。
    last_audio: u32,
    last_video: u32,
    started: bool,
    written: usize,
    audio: AacTranscoder,
}

impl Muxer {
    pub fn new() -> Self {
        Self::default()
    }

    /// 已写出的 tag 数（含 sequence header），用于日志/判定是否真的拿到了流
    pub fn tags(&self) -> usize {
        self.written
    }

    /// 已写入的最后一个 tag 的时间戳（毫秒，相对流起点）。
    ///
    /// 录制用它当进度：和 ffmpeg `time=` 的含义一致，都是「落到文件里的时长」。
    pub fn elapsed_ms(&self) -> u32 {
        self.last_audio.max(self.last_video)
    }

    /// 追加一个 tag；流头在第一个 tag 前写入，保证不会单独发出一个空头
    pub fn push(&mut self, tag_type: u8, timestamp: u32, body: &[u8], out: &mut Vec<u8>) {
        if body.is_empty() || body.len() > MAX_BODY_LEN {
            return;
        }
        let origin = *self.origin.get_or_insert(timestamp);
        let relative = timestamp.wrapping_sub(origin);
        let last = match tag_type {
            TAG_TYPE_AUDIO => &mut self.last_audio,
            _ => &mut self.last_video,
        };
        // 回绕式倒退照本轨上一条算；真隔了很久（上游停顿后恢复）则保留真实间隔
        let relative = if relative > WRAP_THRESHOLD {
            *last
        } else {
            relative
        };
        let stamp = relative.max(*last);
        *last = stamp;
        if !self.started {
            out.extend_from_slice(&header());
            self.started = true;
        }
        push_tag(out, tag_type, stamp, body);
        self.written += 1;
    }

    /// 处理一条音频 tag：AAC 走重编码修复序列头/时间戳，其余格式原样写出。
    pub fn push_audio(&mut self, timestamp: u32, body: &[u8], out: &mut Vec<u8>) {
        let tags = self.audio.process(timestamp, body);
        for (stamp, tag) in tags {
            self.push(TAG_TYPE_AUDIO, stamp, &tag, out);
        }
    }

    /// 冲刷音频编码器最后几帧（直播结束 / 录制收尾）。
    pub fn finish(&mut self, out: &mut Vec<u8>) {
        let tags = self.audio.flush();
        for (stamp, tag) in tags {
            self.push(TAG_TYPE_AUDIO, stamp, &tag, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_matches_flv_spec() {
        let header = header();
        assert_eq!(&header[..4], b"FLV\x01");
        assert_eq!(header[4], 0x05);
        assert_eq!(&header[5..9], &[0, 0, 0, 9]);
        assert_eq!(&header[9..], &[0, 0, 0, 0]);
    }

    #[test]
    fn tag_layout_is_exact() {
        let mut out = Vec::new();
        push_tag(&mut out, TAG_TYPE_VIDEO, 0x010203, &[0x17, 0x01, 0xAA]);
        assert_eq!(out.len(), 3 + TAG_OVERHEAD);
        assert_eq!(out[0], TAG_TYPE_VIDEO);
        assert_eq!(&out[1..4], &[0, 0, 3]); // data size
        assert_eq!(&out[4..7], &[0x01, 0x02, 0x03]); // timestamp low
        assert_eq!(out[7], 0x00); // timestamp extended
        assert_eq!(&out[8..11], &[0, 0, 0]); // stream id
        assert_eq!(&out[11..14], &[0x17, 0x01, 0xAA]);
        assert_eq!(&out[14..], &[0, 0, 0, 14]); // previous tag size = 11 + 3
    }

    #[test]
    fn timestamp_uses_extension_byte() {
        let mut out = Vec::new();
        push_tag(&mut out, TAG_TYPE_AUDIO, 0x01020304, &[0xAF]);
        assert_eq!(&out[4..7], &[0x02, 0x03, 0x04]);
        assert_eq!(out[7], 0x01);
    }

    #[test]
    fn muxer_rebases_and_never_rewinds() {
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        muxer.push(TAG_TYPE_VIDEO, 5_000, &[0x17], &mut out);
        muxer.push(TAG_TYPE_AUDIO, 5_010, &[0xAF], &mut out);
        // 回退的时间戳被夹住，不产生倒退
        muxer.push(TAG_TYPE_VIDEO, 5_003, &[0x27], &mut out);

        assert_eq!(&out[..HEADER_LEN], &header());
        let stamps: Vec<u32> = [0, 1, 2]
            .iter()
            .map(|index| {
                let start = HEADER_LEN + index * (1 + TAG_OVERHEAD);
                ((out[start + 4] as u32) << 16)
                    | ((out[start + 5] as u32) << 8)
                    | (out[start + 6] as u32)
                    | ((out[start + 7] as u32) << 24)
            })
            .collect();
        // 各轨独立防倒退：视频 5003 仍比本轨上一条 5000 晚 3ms，音频 5010 独立为 10ms
        assert_eq!(stamps, vec![0, 10, 3]);
        assert_eq!(muxer.tags(), 3);
    }

    #[test]
    fn muxer_clamps_wrapped_timestamps() {
        // 起点由第一条音频定（5000），随后视频比它早 10ms：wrapping_sub 会得到
        // 4294967286 这种回绕大数，必须按「倒退」处理而不是写进文件
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        muxer.push(TAG_TYPE_AUDIO, 5_000, &[0xAF], &mut out);
        muxer.push(TAG_TYPE_VIDEO, 4_990, &[0x17], &mut out);
        assert_eq!(muxer.elapsed_ms(), 0);

        // 真隔了 10 秒（上游停顿后恢复）保留真实间隔，不压缩
        muxer.push(TAG_TYPE_VIDEO, 15_000, &[0x27], &mut out);
        assert_eq!(muxer.elapsed_ms(), 10_000);

        // 正常前进照旧
        muxer.push(TAG_TYPE_AUDIO, 15_040, &[0xAF], &mut out);
        assert_eq!(muxer.elapsed_ms(), 10_040);
    }

    #[test]
    fn muxer_writes_header_once_and_skips_empty_bodies() {
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        muxer.push(TAG_TYPE_VIDEO, 0, &[], &mut out);
        assert!(out.is_empty());
        muxer.push(TAG_TYPE_VIDEO, 100, &[0x17], &mut out);
        muxer.push(TAG_TYPE_VIDEO, 200, &[0x27], &mut out);
        assert_eq!(&out[..HEADER_LEN], &header());
        // 两个 tag，头部只出现一次
        assert_eq!(out.len(), HEADER_LEN + 2 * (1 + TAG_OVERHEAD));
    }

    #[test]
    fn transcodes_aac_with_missing_asc_and_monotonic_timestamps() {
        use ruaac::{AacEncoder, EncoderOptions};

        // 用合法编码器先造几帧 AAC-LC 原始帧，模拟 Zego 推流里的 AAC 负载。
        let mut source = AacEncoder::new(&EncoderOptions::new(44_100, 2).bitrate(64_000)).unwrap();
        let pcm: Vec<f32> = (0..2048)
            .map(|i| ((i as f32) * 0.03).sin() * 0.25)
            .collect();
        let mut units = Vec::new();
        let mut au = Vec::new();
        for _ in 0..5 {
            if source.encode(&pcm, &mut au).unwrap() {
                units.push(au.clone());
            }
        }
        while source.finish(&mut au).unwrap() {
            units.push(au.clone());
        }
        assert!(units.len() >= 3);

        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        muxer.push(TAG_TYPE_VIDEO, 7000, &[0x17, 0x00], &mut out);
        // 官方推流的空 AudioSpecificConfig：只有 `af 00`，没有 ASC 字节。
        muxer.push_audio(7000, &[0xAF, 0x00], &mut out);
        // 上游原始音频时间戳按 50ms 取整，多帧共享同一时间戳。
        for (index, unit) in units.iter().enumerate() {
            let mut body = vec![0xAF, 0x01];
            body.extend_from_slice(unit);
            muxer.push_audio(7000 + ((index / 2) as u32) * 50, &body, &mut out);
        }
        // 中途重复的合法序列头被忽略，不重建编码器。
        muxer.push_audio(7100, &[0xAF, 0x00, 0x12, 0x10], &mut out);
        for unit in &units {
            let mut body = vec![0xAF, 0x01];
            body.extend_from_slice(unit);
            muxer.push_audio(7150, &body, &mut out);
        }
        muxer.finish(&mut out);

        let tags = crate::rtmp::loopback::parse(&out);
        let audio: Vec<&(u8, u32, Vec<u8>)> =
            tags.iter().filter(|tag| tag.0 == TAG_TYPE_AUDIO).collect();
        assert_eq!(
            audio[0].2,
            vec![0xAF, 0x00, 0x12, 0x10],
            "空序列头必须被补成合法 ASC"
        );
        assert_eq!(
            audio.iter().filter(|tag| tag.2.get(1) == Some(&0)).count(),
            1,
            "重复序列头不应再次写出"
        );
        assert!(audio.len() >= 4);
        assert_eq!(audio[1].2[1], 0x01, "重编码帧仍是 AAC raw");
        let mut previous = audio[1].1;
        for tag in &audio[2..] {
            assert_eq!(tag.2[1], 0x01);
            assert!(
                tag.1 > previous,
                "重编码后的音频时间戳必须严格递增: {} <= {}",
                tag.1,
                previous
            );
            previous = tag.1;
        }
    }

    #[test]
    fn timestamp_wraparound_stays_monotonic() {
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        muxer.push(TAG_TYPE_VIDEO, u32::MAX - 5, &[0x17], &mut out);
        muxer.push(TAG_TYPE_VIDEO, 3, &[0x27], &mut out); // 跨越 32 位回绕
        let start = HEADER_LEN + (1 + TAG_OVERHEAD);
        let stamp = ((out[start + 4] as u32) << 16)
            | ((out[start + 5] as u32) << 8)
            | (out[start + 6] as u32)
            | ((out[start + 7] as u32) << 24);
        assert_eq!(stamp, 9); // (3 + 2^32) - (2^32 - 6)
    }
}
