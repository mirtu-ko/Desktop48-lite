//! 48 直播（Zego RTMP 推流）的 AAC 头修复。
//!
//! Zego 推来的 audio 消息直接就是 `af 01 …` 的裸 AAC 帧，**没有** FLV 的 AAC
//! sequence header（AudioSpecificConfig）。原生 RTMP 转流按原样转发时，mpegts.js
//! 能建出视频轨，却永远不会 `_onTrackMetadata('audio')`：`audioCodec` 是 undefined，
//! 媒体信息不完整，既不派发音频元数据也不出初始化分段（无从谈有声）。
//! 老版本让 FFmpeg `-c:a copy` 转流时，FFmpeg 只能写出一个 `af 00` 的空头，
//! mpegts.js 会直接报 `Flv: Invalid AAC packet, missing AACPacketType or/and Data!`。
//!
//! 这类流的负载本身是标准的 AAC-LC 裸帧，FLV audio tag 头（`af`）里也带着
//! 采样率索引（44 kHz）与声道数（立体声），首个裸帧的语法元素（CPE）也和
//! 立体声一致。所以不需要重编码：在首个裸帧前补两字节 ASC（LC / 44.1 kHz /
//! stereo → `12 10`）即可让 mpegts.js 建出完整的音频轨，音频负载与解码结果
//! 保持逐字节不变。空头 / 非法头则丢掉，免得 mpegts.js 再报错。

use super::flv::{self, Muxer};

/// FLV AudioTagHeader 的 SoundFormat：10 = AAC
const AAC_SOUND_FORMAT: u8 = 10;
/// AACPacketType：0 = AudioSpecificConfig，1 = 裸 AAC 帧
const AAC_SEQUENCE_HEADER: u8 = 0;
const AAC_RAW_FRAME: u8 = 1;
/// Audio Object Type：2 = AAC-LC（这类直播的实际配置）
const AAC_LC_OBJECT_TYPE: u8 = 2;

/// 每个 RTMP 会话一份：记住是否已经给出过可用的 AudioSpecificConfig。
#[derive(Debug, Default)]
pub struct AacHeaderRepair {
    config_seen: bool,
}

impl AacHeaderRepair {
    pub fn new() -> Self {
        Self::default()
    }

    /// 处理一条 RTMP audio 消息（FLV audio tag body），按需补头后交给 `muxer`。
    ///
    /// 非 AAC 的音频（MP3 等）原样放行；AAC 在没有合法 ASC 时先补一个
    /// sequence header，再写这一帧（或丢掉空头/坏头）。
    pub fn push(&mut self, muxer: &mut Muxer, timestamp: u32, body: &[u8], out: &mut Vec<u8>) {
        let Some(&sound_spec) = body.first() else {
            return;
        };
        if sound_spec >> 4 != AAC_SOUND_FORMAT {
            muxer.push(flv::TAG_TYPE_AUDIO, timestamp, body, out);
            return;
        }

        match body.get(1).copied() {
            Some(AAC_SEQUENCE_HEADER) if valid_asc(&body[2..]) => {
                // 上游给了合法 ASC：原样转发；若之前补过头，mpegts.js 会按
                // 新旧 config 是否相等决定忽略或重建初始化分段。
                self.config_seen = true;
                muxer.push(flv::TAG_TYPE_AUDIO, timestamp, body, out);
            }
            Some(AAC_RAW_FRAME) => {
                if !self.config_seen {
                    let header = synthetic_sequence_header(sound_spec);
                    muxer.push(flv::TAG_TYPE_AUDIO, timestamp, &header, out);
                    self.config_seen = true;
                }
                muxer.push(flv::TAG_TYPE_AUDIO, timestamp, body, out);
            }
            _ => {
                // 空 ASC（`af 00`，旧 FFmpeg copy 的产物）/ 空的头 / 未知 packetType：
                // 都不要直接交给 mpegts.js。还没出过合法 config 就补一份。
                if !self.config_seen {
                    let header = synthetic_sequence_header(sound_spec);
                    muxer.push(flv::TAG_TYPE_AUDIO, timestamp, &header, out);
                    self.config_seen = true;
                }
            }
        }
    }
}

/// AudioSpecificConfig 是否至少能解析出对象类型 / 采样率索引 / 声道配置。
///
/// 空 ASC 与全 0 的假头都会在这里被拒；mpegts.js 的解析器用同样的前两字节
/// 取 `audioObjectType`、`samplingIndex`、`channelConfig`，非法索引会报
/// `Flv: AAC invalid sampling frequency index!` / `invalid channel configuration`。
fn valid_asc(asc: &[u8]) -> bool {
    if asc.len() < 2 {
        return false;
    }
    let object_type = asc[0] >> 3;
    let sampling_index = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
    let channel_config = (asc[1] >> 3) & 0x0f;
    object_type != 0 && sampling_index <= 12 && channel_config <= 7
}

/// 用 FLV audio tag 头的采样率位（0=5.5k、1=11k、2=22k、3=44k）与
/// SoundType 位（0=单声道、1=立体声）补一个 AAC-LC 的 sequence header。
///
/// 返回 FLV audio tag body：`[soundSpec, 0x00, ASC[0], ASC[1]]`。
fn synthetic_sequence_header(sound_spec: u8) -> [u8; 4] {
    let sampling_index: u8 = match (sound_spec >> 2) & 0x03 {
        0 => 11, // 5.5 kHz 不在 AAC 表里，退到 8 kHz
        1 => 10, // 11025
        2 => 7,  // 22050
        _ => 4,  // 44100（FLV 里 AAC 的常规值）
    };
    let channels: u8 = if sound_spec & 0x01 == 0 { 1 } else { 2 };
    let asc = (u16::from(AAC_LC_OBJECT_TYPE) << 11)
        | (u16::from(sampling_index) << 7)
        | (u16::from(channels) << 3);
    [sound_spec, AAC_SEQUENCE_HEADER, (asc >> 8) as u8, asc as u8]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flv_tags(bytes: &[u8]) -> Vec<(u8, u32, Vec<u8>)> {
        let mut tags = Vec::new();
        let mut index = flv::HEADER_LEN;
        while index + 11 <= bytes.len() {
            let kind = bytes[index];
            let size = ((bytes[index + 1] as usize) << 16)
                | ((bytes[index + 2] as usize) << 8)
                | bytes[index + 3] as usize;
            let stamp = ((bytes[index + 4] as u32) << 16)
                | ((bytes[index + 5] as u32) << 8)
                | bytes[index + 6] as u32
                | ((bytes[index + 7] as u32) << 24);
            tags.push((kind, stamp, bytes[index + 11..index + 11 + size].to_vec()));
            index += 11 + size + 4;
        }
        tags
    }

    #[test]
    fn missing_header_gets_aac_lc_stereo_asc_before_first_raw_frame() {
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        repair.push(&mut muxer, 5000, &[0xAF, 0x01, 0x02, 0x10], &mut out);
        repair.push(&mut muxer, 5023, &[0xAF, 0x01, 0x03, 0x11], &mut out);

        let tags = flv_tags(&out);
        assert_eq!(tags.len(), 3, "首帧前应插一条 ASC，后续帧不再重复插");
        assert_eq!(tags[0], (8, 0, vec![0xAF, 0x00, 0x12, 0x10]));
        assert_eq!(tags[1], (8, 0, vec![0xAF, 0x01, 0x02, 0x10]));
        assert_eq!(tags[2].2, vec![0xAF, 0x01, 0x03, 0x11]);
    }

    #[test]
    fn empty_sequence_header_is_replaced_not_forwarded() {
        // 旧 FFmpeg -c:a copy 的产物：af 00，没有 ASC 字节
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        repair.push(&mut muxer, 0, &[0xAF, 0x00], &mut out);
        repair.push(&mut muxer, 0, &[0xAF, 0x01, 0x02, 0x10], &mut out);

        let tags = flv_tags(&out);
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0].2, vec![0xAF, 0x00, 0x12, 0x10]);
        assert_eq!(tags[1].2, vec![0xAF, 0x01, 0x02, 0x10]);
    }

    #[test]
    fn valid_asc_is_forwarded_untouched_and_no_extra_header_is_injected() {
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        let real_header = [0xAF, 0x00, 0x11, 0x90, 0x56, 0xE5, 0x00]; // LC / 48k / stereo
        repair.push(&mut muxer, 100, &real_header, &mut out);
        repair.push(&mut muxer, 123, &[0xAF, 0x01, 0x02], &mut out);

        let tags = flv_tags(&out);
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0].2, real_header);
        assert_eq!(tags[1].2, vec![0xAF, 0x01, 0x02]);
    }

    #[test]
    fn empty_header_after_a_valid_one_is_dropped() {
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        repair.push(&mut muxer, 0, &[0xAF, 0x00, 0x12, 0x10], &mut out);
        repair.push(&mut muxer, 23, &[0xAF, 0x00], &mut out);
        repair.push(&mut muxer, 23, &[0xAF, 0x01, 0x02], &mut out);

        let tags = flv_tags(&out);
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0].2, vec![0xAF, 0x00, 0x12, 0x10]);
        assert_eq!(tags[1].2, vec![0xAF, 0x01, 0x02]);
    }

    #[test]
    fn mono_and_lower_rate_bits_are_carried_into_asc() {
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        // 0xAE = AAC / 44 kHz / 16 bit / mono → channel config 1
        repair.push(&mut muxer, 0, &[0xAE, 0x01, 0x02], &mut out);
        let tags = flv_tags(&out);
        assert_eq!(tags[0].2, vec![0xAE, 0x00, 0x12, 0x08]);

        // 0xA9 = AAC / 22 kHz / stereo → sampling index 7（0x1390 = 2 / 7 / 2）
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        repair.push(&mut muxer, 0, &[0xA9, 0x01, 0x02], &mut out);
        assert_eq!(flv_tags(&out)[0].2, vec![0xA9, 0x00, 0x13, 0x90]);
    }

    #[test]
    fn non_aac_audio_passes_through_unchanged() {
        let mut repair = AacHeaderRepair::new();
        let mut muxer = Muxer::new();
        let mut out = Vec::new();
        let mp3 = [0x2F, 0x00, 0x01, 0x02];
        repair.push(&mut muxer, 0, &mp3, &mut out);
        let tags = flv_tags(&out);
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].2, mp3);
    }

    #[test]
    fn invalid_asc_is_not_accepted() {
        assert!(!valid_asc(&[]));
        assert!(!valid_asc(&[0x12]));
        assert!(!valid_asc(&[0x00, 0x00]), "object type 0 非法");
        assert!(valid_asc(&[0x12, 0x10]), "LC / 44.1k / stereo 合法");
        assert!(!valid_asc(&[0x16, 0x90]), "采样率索引 13 越界");
        assert!(!valid_asc(&[0x12, 0x40]), "声道配置 8 越界");
    }
}
