//! AAC 基本流：ADTS 帧切分 + `AudioSpecificConfig` 构造。
//!
//! 回放源里的 AAC 是 **ADTS 封装**（每帧自带 7 字节头），MP4 要的是**裸 AAC 帧** + `esds`
//! 里的 ASC。所以这里只做两件事：按 ADTS 帧长切开、去头；从帧头推 ASC。

/// AAC 采样率表（ADTS / ASC 共用，索引 0–12）。
pub const SAMPLE_RATES: [u32; 13] = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/// 一个 ADTS 帧。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdtsFrame {
    pub sample_rate: u32,
    pub channels: u16,
    /// 音频对象类型（1 = AAC-LC，2 = AAC-LC 带 SBR 的显式分层…）
    pub object_type: u8,
    /// 裸帧在 ES 里的范围（已跳过 ADTS 头）
    pub start: usize,
    pub end: usize,
}

impl AdtsFrame {
    pub fn len(&self) -> usize {
        self.end - self.start
    }

    pub fn is_empty(&self) -> bool {
        self.end <= self.start
    }
}

/// 扫描 ADTS 帧。前导垃圾（偶发的 0 填充）会被跳过，遇到无法识别的字节返回错误。
pub fn frames(es: &[u8]) -> Result<Vec<AdtsFrame>, String> {
    let mut out = Vec::new();
    let mut index = 0;
    while index + 7 <= es.len() {
        if es[index] != 0xFF || (es[index + 1] & 0xF0) != 0xF0 {
            // 跳过 1 字节再找：TS 分片边界偶尔会带几个填充 0
            index += 1;
            continue;
        }
        let header = &es[index..index + 7];
        let protection_absent = header[1] & 0x01;
        let header_len = if protection_absent == 1 { 7 } else { 9 };
        let object_type = (header[2] >> 6) + 1;
        let sample_rate_index = usize::from((header[2] >> 2) & 0x0F);
        let Some(&sample_rate) = SAMPLE_RATES.get(sample_rate_index) else {
            return Err(format!("ADTS 采样率索引无效: {sample_rate_index}"));
        };
        let channels = u16::from((header[2] & 0x01) << 2 | (header[3] >> 6) & 0x03);
        let frame_len = (usize::from(header[3] & 0x03) << 11)
            | (usize::from(header[4]) << 3)
            | usize::from((header[5] >> 5) & 0x07);
        if frame_len < header_len || index + frame_len > es.len() {
            // 帧长越界：多半是假同步，按单字节滑窗继续找
            index += 1;
            continue;
        }
        out.push(AdtsFrame {
            sample_rate,
            channels,
            object_type,
            start: index + header_len,
            end: index + frame_len,
        });
        index += frame_len;
    }
    if out.is_empty() {
        return Err("分片里没有找到 ADTS 音频帧".to_string());
    }
    Ok(out)
}

/// 构造 `AudioSpecificConfig`（`esds` 里的 DecoderSpecificInfo）。
pub fn asc(object_type: u8, sample_rate: u32, channels: u16) -> Option<Vec<u8>> {
    let rate_index = SAMPLE_RATES
        .iter()
        .position(|candidate| *candidate == sample_rate)? as u8;
    if object_type == 0 || object_type > 31 || channels > 7 {
        return None;
    }
    let value = (u16::from(object_type) << 11) | (u16::from(rate_index) << 7) | (channels << 3);
    // GASpecificConfig 三位全 0（frameLengthFlag / dependsOnCoreCoder / extensionFlag）
    Some(value.to_be_bytes().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造一帧 ADTS（AAC-LC / 44.1k / 立体声 / 无 CRC）。
    fn adts_frame(payload: &[u8]) -> Vec<u8> {
        let frame_len = payload.len() + 7;
        let mut header = vec![
            0xFF,
            0xF1,
            (1 << 6) | (4 << 2), // profile=LC(1) + 44100(4)
            (0x02 << 6) | ((frame_len >> 11) as u8 & 0x03), // 2 声道
            ((frame_len >> 3) & 0xFF) as u8,
            (((frame_len & 0x07) as u8) << 5) | 0x1F,
            0xFC,
        ];
        header.extend_from_slice(payload);
        header
    }

    #[test]
    fn splits_frames_and_strips_header() {
        let mut es = adts_frame(&[1, 2, 3, 4, 5]);
        es.extend_from_slice(&adts_frame(&[6, 7]));
        let list = frames(&es).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(&es[list[0].start..list[0].end], &[1, 2, 3, 4, 5]);
        assert_eq!(&es[list[1].start..list[1].end], &[6, 7]);
        assert_eq!(list[0].sample_rate, 44100);
        assert_eq!(list[0].channels, 2);
        assert_eq!(list[0].object_type, 2);
    }

    #[test]
    fn skips_leading_padding_zeros() {
        let mut es = vec![0, 0, 0];
        es.extend_from_slice(&adts_frame(&[9]));
        assert_eq!(frames(&es).unwrap().len(), 1);
    }

    #[test]
    fn builds_asc_for_lc_stereo() {
        // AAC-LC / 44.1k / 2ch = 0x12 0x10
        assert_eq!(asc(2, 44100, 2).unwrap(), vec![0x12, 0x10]);
    }

    #[test]
    fn rejects_garbage() {
        assert!(frames(&[0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE]).is_err());
    }
}
