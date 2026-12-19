//! H.264 基本流：Annex-B 切分、访问单元（AU）分组、SPS 解析、`avcC` 构造。
//!
//! TS 里的视频是 **Annex-B** 字节流（`00 00 01` / `00 00 00 01` 起始码），而 MP4 的 `avc1`
//! 采样要求 **4 字节长度前缀** + `avcC` 里的 SPS/PPS。转换本身不难，难的是别把
//! 「一帧」切错——切错的表现是花屏而不是报错，所以这里按 AUD 分组，退化时才按 PES 分组。

/// 一个 NAL 单元在 ES 里的位置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Nal {
    /// 起始码第一个字节（含前导的 0）
    pub code_start: usize,
    /// NAL 头字节位置（起始码之后）
    pub payload_start: usize,
    /// NAL 结束位置（不含）
    pub end: usize,
    pub nal_type: u8,
}

impl Nal {
    pub fn payload<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        &data[self.payload_start..self.end]
    }
}

/// 切出所有 NAL（起始码兼容 3 / 4 字节；尾部填充 0 归给下一个起始码）。
pub fn nals(data: &[u8]) -> Vec<Nal> {
    let mut out = Vec::new();
    let mut current: Option<(usize, usize)> = None;
    let mut index = 0;
    while index + 2 < data.len() {
        if data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 1 {
            // 4 字节起始码 = 多一个前导 0：归给下一个 NAL，避免它被当成上一帧的尾部
            let code_start = if index > 0 && data[index - 1] == 0 {
                index - 1
            } else {
                index
            };
            if let Some((prev_start, payload_start)) = current.take() {
                // 尾部填充 0 归给下一个起始码
                let mut end = code_start;
                while end > payload_start && data[end - 1] == 0 {
                    end -= 1;
                }
                if end > payload_start {
                    out.push(Nal {
                        code_start: prev_start,
                        payload_start,
                        end,
                        nal_type: data[payload_start] & 0x1F,
                    });
                }
            }
            current = Some((code_start, index + 3));
            index += 3;
            continue;
        }
        index += 1;
    }
    if let Some((code_start, payload_start)) = current {
        let mut end = data.len();
        while end > payload_start && data[end - 1] == 0 {
            end -= 1;
        }
        if end > payload_start {
            out.push(Nal {
                code_start,
                payload_start,
                end,
                nal_type: data[payload_start] & 0x1F,
            });
        }
    }
    out
}

/// 一个访问单元（= MP4 里的一帧）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessUnit {
    /// ES 内的字节范围（含起始码）
    pub start: usize,
    pub end: usize,
    /// 是否含 IDR（可作随机访问点）
    pub key: bool,
}

/// 按 AUD（`nal_type == 9`）把 ES 切成访问单元；没有 AUD 时整段算一帧。
///
/// 广播编码器（含本项目回放源）每个 PES 前都塞一个 AUD，所以正常路径就是「按 AUD 切」；
/// 没有 AUD 的编码器则遵守「一个 PES = 一帧」，由调用方按 PES 分组后传进来。
pub fn access_units(data: &[u8]) -> Vec<AccessUnit> {
    let list = nals(data);
    if list.is_empty() {
        return Vec::new();
    }
    let has_aud = list.iter().any(|nal| nal.nal_type == 9);
    if !has_aud {
        return vec![AccessUnit {
            start: 0,
            end: data.len(),
            key: list.iter().any(|nal| nal.nal_type == 5),
        }];
    }
    // delim 位置 = 起始码位置；用 `data.len()` 收尾
    let mut units: Vec<AccessUnit> = Vec::new();
    for (index, nal) in list.iter().enumerate() {
        if nal.nal_type != 9 {
            continue;
        }
        let start = nal.code_start;
        let next = list[index + 1..]
            .iter()
            .find(|candidate| candidate.nal_type == 9)
            .map(|candidate| candidate.code_start)
            .unwrap_or(data.len());
        let key = list[index + 1..]
            .iter()
            .take_while(|candidate| candidate.code_start < next)
            .any(|candidate| candidate.nal_type == 5);
        units.push(AccessUnit {
            start,
            end: next,
            key,
        });
    }
    units
}

/// 当前访问单元里第一个 SPS / PPS 的 NAL 载荷（用于构造 `avcC`）。
pub fn sequence_parameter_sets(data: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
    let mut sps = None;
    let mut pps = None;
    for nal in nals(data) {
        match nal.nal_type {
            7 if sps.is_none() => sps = Some(nal.payload(data).to_vec()),
            8 if pps.is_none() => pps = Some(nal.payload(data).to_vec()),
            _ => {}
        }
        if sps.is_some() && pps.is_some() {
            break;
        }
    }
    (sps, pps)
}

/// 把 ES 的一个切片转成 MP4 采样：每个 NAL 前置 4 字节大端长度。
///
/// 丢掉 AUD（`nal_type == 9`）：它是给 TS / 广播链路的对齐标记，MP4 里没有对应语义，
/// ffmpeg 的 mp4 muxer 默认也不写它。
pub fn to_length_prefixed(data: &[u8]) -> Vec<u8> {
    let list = nals(data);
    let mut out = Vec::with_capacity(data.len() + list.len() * 4);
    for nal in list {
        if nal.nal_type == 9 {
            continue;
        }
        let payload = nal.payload(data);
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
    }
    out
}

/// 视频尺寸（SPS 里含裁剪后的真实宽高）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoSize {
    pub width: u16,
    pub height: u16,
}

/// 从 SPS NAL（含 NAL 头字节）解析宽高。
pub fn parse_sps_size(sps: &[u8]) -> Option<VideoSize> {
    if sps.len() < 4 {
        return None;
    }
    let rbsp = rbsp(sps);
    let profile_idc = rbsp[1];
    let mut reader = BitReader::new(&rbsp);
    reader.skip_bits(8 + 8 + 8 + 8); // NAL 头 + profile_idc + constraint_flags + level_idc
    reader.ue()?; // seq_parameter_set_id

    let mut chroma_format_idc = 1;
    let mut separate_colour_plane = false;
    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma_format_idc = reader.ue()?;
        if chroma_format_idc == 3 {
            separate_colour_plane = reader.u(1)? == 1;
        }
        reader.ue()?; // bit_depth_luma_minus8
        reader.ue()?; // bit_depth_chroma_minus8
        reader.u(1)?; // qpprime_y_zero_transform_bypass_flag
        if reader.u(1)? == 1 {
            let count = if chroma_format_idc != 3 { 8 } else { 12 };
            for index in 0..count {
                if reader.u(1)? == 1 {
                    skip_scaling_list(&mut reader, if index < 6 { 16 } else { 64 })?;
                }
            }
        }
    }

    reader.ue()?; // log2_max_frame_num_minus4
    let pic_order_cnt_type = reader.ue()?;
    match pic_order_cnt_type {
        0 => {
            reader.ue()?; // log2_max_pic_order_cnt_lsb_minus4
        }
        1 => {
            reader.u(1)?; // delta_pic_order_always_zero_flag
            reader.se()?; // offset_for_non_ref_pic
            reader.se()?; // offset_for_top_to_bottom_field
            let cycle = reader.ue()?;
            if cycle > 256 {
                return None;
            }
            for _ in 0..cycle {
                reader.se()?;
            }
        }
        _ => {}
    }
    reader.ue()?; // max_num_ref_frames
    reader.u(1)?; // gaps_in_frame_num_value_allowed_flag
    let width_mbs = reader.ue()?.checked_add(1)?;
    let height_map_units = reader.ue()?.checked_add(1)?;
    let frame_mbs_only = reader.u(1)? == 1;
    if !frame_mbs_only {
        reader.u(1)?; // mb_adaptive_frame_field_flag
    }
    reader.u(1)?; // direct_8x8_inference_flag

    let mut crop_left = 0_i64;
    let mut crop_right = 0_i64;
    let mut crop_top = 0_i64;
    let mut crop_bottom = 0_i64;
    if reader.u(1)? == 1 {
        crop_left = reader.ue()? as i64;
        crop_right = reader.ue()? as i64;
        crop_top = reader.ue()? as i64;
        crop_bottom = reader.ue()? as i64;
    }

    let (crop_unit_x, crop_unit_y) = if chroma_format_idc == 0 || separate_colour_plane {
        (1, 2 - i64::from(frame_mbs_only))
    } else {
        let sub_width = if chroma_format_idc == 3 { 1 } else { 2 };
        let sub_height = if chroma_format_idc == 1 { 2 } else { 1 };
        (sub_width, sub_height * (2 - i64::from(frame_mbs_only)))
    };

    let width = width_mbs as i64 * 16 - (crop_left + crop_right) * crop_unit_x;
    let height = height_map_units as i64 * 16 * (2 - i64::from(frame_mbs_only))
        - (crop_top + crop_bottom) * crop_unit_y;
    if width <= 0 || height <= 0 || width > u16::MAX as i64 || height > u16::MAX as i64 {
        return None;
    }
    Some(VideoSize {
        width: width as u16,
        height: height as u16,
    })
}

/// 构造 `AVCDecoderConfigurationRecord`（`avcC` 的 body）。
pub fn avcc_config(sps: &[u8], pps: &[u8]) -> Option<Vec<u8>> {
    if sps.len() < 4
        || sps.len() > u16::MAX as usize
        || pps.is_empty()
        || pps.len() > u16::MAX as usize
    {
        return None;
    }
    let mut out = Vec::with_capacity(11 + sps.len() + pps.len());
    out.push(1); // configurationVersion
    out.push(sps[1]); // AVCProfileIndication
    out.push(sps[2]); // profile_compatibility
    out.push(sps[3]); // AVCLevelIndication
    out.push(0xFF); // 6 bits reserved + lengthSizeMinusOne = 3
    out.push(0xE1); // 3 bits reserved + numOfSequenceParameterSets = 1
    out.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    out.extend_from_slice(sps);
    out.push(1); // numOfPictureParameterSets
    out.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    out.extend_from_slice(pps);
    Some(out)
}

/// 去掉防竞争字节（`00 00 03` → `00 00`），保留 NAL 头。
fn rbsp(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &byte in nal {
        if zeros >= 2 && byte == 0x03 {
            zeros = 0;
            continue;
        }
        if byte == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
        out.push(byte);
    }
    out
}

fn skip_scaling_list(reader: &mut BitReader<'_>, size: usize) -> Option<()> {
    let mut last = 8_i64;
    let mut next = 8_i64;
    for _ in 0..size {
        if next != 0 {
            next = (last + reader.se()? + 256) % 256;
        }
        if next != 0 {
            last = next;
        }
    }
    Some(())
}

struct BitReader<'a> {
    data: &'a [u8],
    bit: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit: 0 }
    }

    fn u(&mut self, count: u32) -> Option<u32> {
        let mut value = 0_u32;
        for _ in 0..count {
            let byte = *self.data.get(self.bit / 8)?;
            let shift = 7 - (self.bit % 8);
            value = (value << 1) | u32::from((byte >> shift) & 1);
            self.bit += 1;
        }
        Some(value)
    }

    fn skip_bits(&mut self, count: u32) {
        self.bit += count as usize;
    }

    /// 无符号指数哥伦布
    fn ue(&mut self) -> Option<u64> {
        let mut zeros = 0;
        while self.u(1)? == 0 {
            zeros += 1;
            if zeros > 32 {
                return None;
            }
        }
        let rest = self.u(zeros)? as u64;
        Some((1_u64 << zeros) - 1 + rest)
    }

    /// 有符号指数哥伦布
    fn se(&mut self) -> Option<i64> {
        let value = self.ue()? as i64;
        let magnitude = (value + 1) / 2;
        Some(if value % 2 == 0 {
            -magnitude
        } else {
            magnitude
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_nals_and_skips_padding_zeros() {
        let data = [
            0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1F, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 1, 0x65,
            0x88, 0x84,
        ];
        let list = nals(&data);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].nal_type, 7);
        assert_eq!(list[1].nal_type, 8);
        assert_eq!(list[2].nal_type, 5);
        assert_eq!(list[0].payload(&data), &[0x67, 0x42, 0x00, 0x1F]);
    }

    #[test]
    fn groups_access_units_at_aud() {
        // AUD, IDR, AUD, P 帧
        let data = [
            0, 0, 0, 1, 0x09, 0xF0, 0, 0, 1, 0x65, 0x88, 0, 0, 1, 0x09, 0x30, 0, 0, 1, 0x41, 0x9A,
        ];
        let units = access_units(&data);
        assert_eq!(units.len(), 2);
        assert!(units[0].key);
        assert!(!units[1].key);
        assert_eq!(units[0].start, 0);
        assert_eq!(units[1].start, 11);
    }

    #[test]
    fn falls_back_to_single_unit_without_aud() {
        let data = [0, 0, 1, 0x65, 0x88, 0, 0, 1, 0x41, 0x9A];
        let units = access_units(&data);
        assert_eq!(units.len(), 1);
        assert!(units[0].key);
    }

    #[test]
    fn length_prefix_drops_aud() {
        let data = [0, 0, 1, 0x09, 0x30, 0, 0, 1, 0x65, 0x88, 0x84];
        let out = to_length_prefixed(&data);
        assert_eq!(&out[..4], &[0, 0, 0, 3]);
        assert_eq!(&out[4..7], &[0x65, 0x88, 0x84]);
        assert_eq!(out.len(), 7);
    }

    #[test]
    fn builds_avcc() {
        let sps = [0x67, 0x4D, 0x40, 0x1F];
        let pps = [0x68, 0xCE, 0x3C, 0x80];
        let avcc = avcc_config(&sps, &pps).unwrap();
        assert_eq!(avcc[0], 1);
        assert_eq!(&avcc[1..4], &[0x4D, 0x40, 0x1F]);
        assert_eq!(avcc[4], 0xFF);
        assert_eq!(avcc.len(), 11 + sps.len() + pps.len());
    }

    #[test]
    fn parses_sps_size_with_cropping() {
        // 真实素材：ffmpeg libx264 编的 540x960 High@3.1（宽 34 个宏块 544，右边裁 4 像素）
        let sps = [
            0x67, 0x64, 0x00, 0x1F, 0xAC, 0xB2, 0x01, 0x10, 0x3C, 0xF7, 0xE0, 0x22, 0x00, 0x00,
            0x03, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x50, 0x1E, 0x30, 0x64, 0x90,
        ];
        let size = parse_sps_size(&sps).expect("SPS 解析失败");
        assert_eq!(size.width, 540);
        assert_eq!(size.height, 960);
    }
}
