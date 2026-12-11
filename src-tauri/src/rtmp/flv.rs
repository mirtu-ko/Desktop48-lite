//! FLV 封装：RTMP 的 audio/video 消息体就是 FLV tag body，这里只补 tag 头与流头。
//!
//! RTMP 的时间戳是「服务器开机以来的毫秒数」，玩家看到的时间轴必须从 0 起，
//! 所以第一个 tag 的时间戳被当成原点，后续一律减去它；时间戳回退时夹住而不是倒退，
//! 否则 mpegts.js 会把时间轴判定为异常。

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
#[derive(Debug, Default)]
pub struct Muxer {
    origin: Option<u32>,
    last: u32,
    started: bool,
    written: usize,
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
        self.last
    }

    /// 追加一个 tag；流头在第一个 tag 前写入，保证不会单独发出一个空头
    pub fn push(&mut self, tag_type: u8, timestamp: u32, body: &[u8], out: &mut Vec<u8>) {
        if body.is_empty() || body.len() > MAX_BODY_LEN {
            return;
        }
        let origin = *self.origin.get_or_insert(timestamp);
        let relative = timestamp.wrapping_sub(origin);
        // 回绕式倒退照上一条算；真隔了很久（上游停顿后恢复）则保留真实间隔
        let relative = if relative > WRAP_THRESHOLD {
            self.last
        } else {
            relative
        };
        let stamp = relative.max(self.last);
        if !self.started {
            out.extend_from_slice(&header());
            self.started = true;
        }
        push_tag(out, tag_type, stamp, body);
        self.last = stamp;
        self.written += 1;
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
        assert_eq!(stamps, vec![0, 10, 10]);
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
