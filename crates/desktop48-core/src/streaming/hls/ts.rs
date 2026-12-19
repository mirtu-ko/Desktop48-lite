//! MPEG-TS 解复用：PAT → PMT → PES → 基本流（H.264 / AAC）。
//!
//! 只做下载路径需要的事：拿到「按帧切好的 H.264（4 字节长度前缀）」和「裸 AAC 帧」，
//! 带上 PTS / DTS。刻意不解析 PCR——时间轴来自 PES 头，PCR 只影响播放器的缓冲抖动，
//! 对落盘的 MP4 没有意义。

use super::audio;
use super::avc;

pub const PACKET_SIZE: usize = 188;

const PID_PAT: u16 = 0x0000;
const STREAM_TYPE_H264: u8 = 0x1B;
const STREAM_TYPE_AAC: u8 = 0x0F;

#[derive(Debug, Clone, PartialEq)]
pub struct VideoSample {
    /// 显示时间戳（90kHz）
    pub pts: i64,
    /// 解码时间戳（90kHz），无 B 帧时等于 pts
    pub dts: i64,
    pub key: bool,
    /// 已转成 4 字节长度前缀的 NAL 序列（MP4 采样格式）
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioSample {
    /// 采样时间戳，单位 = 采样率（即 1 个样本 1 个 tick）
    pub pts: i64,
    /// 裸 AAC 帧
    pub data: Vec<u8>,
}

#[derive(Debug, Default)]
pub struct Demuxed {
    pub video: Vec<VideoSample>,
    pub audio: Vec<AudioSample>,
    pub video_size: Option<avc::VideoSize>,
    pub sps: Option<Vec<u8>>,
    pub pps: Option<Vec<u8>>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    pub object_type: Option<u8>,
}

/// 一个分片吐出的采样；元信息留在 `Demuxer` 里跨分片复用。
#[derive(Debug, Default)]
pub struct Chunk {
    pub video: Vec<VideoSample>,
    pub audio: Vec<AudioSample>,
}

impl Chunk {
    pub fn is_empty(&self) -> bool {
        self.video.is_empty() && self.audio.is_empty()
    }
}

#[derive(Default)]
struct PesBuffer {
    /// 已收到 PUSI，正在累积
    active: bool,
    pts: Option<i64>,
    dts: Option<i64>,
    data: Vec<u8>,
    /// 头还没解析出来（PES 头理论上可能跨包）
    header_pending: bool,
}

impl PesBuffer {
    fn reset(&mut self) {
        self.active = false;
        self.pts = None;
        self.dts = None;
        self.data.clear();
        self.header_pending = false;
    }

    /// 喂一段 TS 负载。返回 false 表示包头非法（通常是遇到别的小流）。
    fn feed(&mut self, payload: &[u8]) -> bool {
        self.data.extend_from_slice(payload);
        if !self.header_pending {
            return true;
        }
        if self.data.len() < 9 {
            return true;
        }
        if self.data[0] != 0 || self.data[1] != 0 || self.data[2] != 1 {
            self.reset();
            return false;
        }
        let header_len = usize::from(self.data[8]);
        let total = 9 + header_len;
        if self.data.len() < total {
            return true;
        }
        let flags = self.data[7];
        let length = usize::from(u16::from_be_bytes([self.data[4], self.data[5]]));
        // PES_packet_length 为 0 表示「长度不限」（视频常见），按后续包累积即可；
        // 非 0 时表示第 6 字节之后的总长度（已含 3 字节头与 header_len）
        let limit = if length > 0 { Some(6 + length) } else { None };
        let pts_dts_flags = (flags >> 6) & 0x03;
        if pts_dts_flags & 0x02 != 0 && header_len >= 5 && self.data.len() >= 14 {
            self.pts = Some(read_timestamp(&self.data[9..14]));
            if pts_dts_flags == 0x03 && header_len >= 10 && self.data.len() >= 19 {
                self.dts = Some(read_timestamp(&self.data[14..19]));
            }
        }
        let rest = self.data.split_off(total);
        self.data = rest;
        if let Some(limit) = limit {
            self.data.truncate(limit.saturating_sub(total));
        }
        self.header_pending = false;
        true
    }
}

fn read_timestamp(bytes: &[u8]) -> i64 {
    (i64::from((bytes[0] >> 1) & 0x07) << 30)
        | (i64::from(bytes[1]) << 22)
        | (i64::from((bytes[2] >> 1) & 0x7F) << 15)
        | (i64::from(bytes[3]) << 7)
        | i64::from((bytes[4] >> 1) & 0x7F)
}

/// PAT / PMT 的 section 拼装（单包够用的场合直接返回，跨包也能拼）。
#[derive(Default)]
struct SectionBuf {
    data: Vec<u8>,
}

impl SectionBuf {
    fn push(&mut self, pusi: bool, payload: &[u8]) -> Option<Vec<u8>> {
        let mut payload = payload;
        if pusi {
            self.data.clear();
            let pointer = usize::from(*payload.first()?);
            payload = payload.get(1 + pointer..)?;
        } else if self.data.is_empty() {
            return None;
        }
        self.data.extend_from_slice(payload);
        if self.data.len() < 3 {
            return None;
        }
        let total = 3 + (usize::from(self.data[1] & 0x0F) << 8 | usize::from(self.data[2]));
        if self.data.len() < total {
            return None;
        }
        let section = self.data[..total].to_vec();
        self.data.clear();
        Some(section)
    }
}

pub struct Demuxer {
    pmt_pid: Option<u16>,
    video_pid: Option<u16>,
    audio_pid: Option<u16>,
    pat: SectionBuf,
    pmt: SectionBuf,
    video: PesBuffer,
    audio: PesBuffer,
    out: Demuxed,
    last_video_dts: Option<i64>,
    video_delta: i64,
    last_audio_pts: Option<i64>,
}

impl Default for Demuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl Demuxer {
    pub fn new() -> Self {
        Self {
            pmt_pid: None,
            video_pid: None,
            audio_pid: None,
            pat: SectionBuf::default(),
            pmt: SectionBuf::default(),
            video: PesBuffer::default(),
            audio: PesBuffer::default(),
            out: Demuxed::default(),
            last_video_dts: None,
            video_delta: 3000,
            last_audio_pts: None,
        }
    }

    /// 解一个分片（`data.len()` 必须是 188 的整数倍）。
    pub fn push(&mut self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Err("分片内容为空".to_string());
        }
        if !data.len().is_multiple_of(PACKET_SIZE) {
            return Err(format!(
                "分片长度不是 {PACKET_SIZE} 的整数倍（{} 字节）",
                data.len()
            ));
        }
        if data[0] != 0x47 {
            return Err("分片不是 MPEG-TS（缺少 0x47 同步字节）".to_string());
        }
        for packet in data.as_chunks::<PACKET_SIZE>().0 {
            self.packet(packet)?;
        }
        Ok(())
    }

    fn packet(&mut self, packet: &[u8]) -> Result<(), String> {
        if packet[0] != 0x47 {
            return Err("TS 包同步丢失".to_string());
        }
        let pusi = packet[1] & 0x40 != 0;
        let pid = (u16::from(packet[1] & 0x1F) << 8) | u16::from(packet[2]);
        let adaptation = (packet[3] >> 4) & 0x03;
        let has_payload = adaptation & 0x01 != 0;
        let mut offset = 4;
        if adaptation & 0x02 != 0 {
            offset = 5 + usize::from(packet[4]);
        }
        if !has_payload || offset >= PACKET_SIZE {
            return Ok(());
        }
        let payload = &packet[offset..];

        match Some(pid) {
            Some(pid) if pid == PID_PAT => {
                if let Some(section) = self.pat.push(pusi, payload) {
                    self.parse_pat(&section);
                }
            }
            Some(pid) if Some(pid) == self.pmt_pid => {
                if let Some(section) = self.pmt.push(pusi, payload) {
                    self.parse_pmt(&section)?;
                }
            }
            _ if Some(pid) == self.video_pid => {
                if pusi {
                    self.flush_video()?;
                    self.video.reset();
                    self.video.active = true;
                    self.video.header_pending = true;
                }
                if self.video.active && !self.video.feed(payload) {
                    // 不是 PES（比如同 PID 上的 PSI），丢弃这段
                    self.video.reset();
                }
            }
            _ if Some(pid) == self.audio_pid => {
                if pusi {
                    self.flush_audio()?;
                    self.audio.reset();
                    self.audio.active = true;
                    self.audio.header_pending = true;
                }
                if self.audio.active && !self.audio.feed(payload) {
                    self.audio.reset();
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn parse_pat(&mut self, section: &[u8]) {
        if section.first() != Some(&0x00) {
            return;
        }
        // 8 字节固定头（table_id..last_section_number），末尾 4 字节 CRC
        let end = section.len().saturating_sub(4);
        let mut index = 8;
        while index + 4 <= end {
            let program = u16::from_be_bytes([section[index], section[index + 1]]);
            let pid = (u16::from(section[index + 2] & 0x1F) << 8) | u16::from(section[index + 3]);
            if program != 0 {
                self.pmt_pid = Some(pid);
                return;
            }
            index += 4;
        }
    }

    fn parse_pmt(&mut self, section: &[u8]) -> Result<(), String> {
        if section.first() != Some(&0x02) {
            return Ok(());
        }
        let end = section.len().saturating_sub(4);
        if section.len() < 12 {
            return Ok(());
        }
        let program_info_len = usize::from(u16::from_be_bytes([section[10], section[11]]) & 0x0FFF);
        let mut index = 12 + program_info_len;
        while index + 5 <= end {
            let stream_type = section[index];
            let pid = (u16::from(section[index + 1] & 0x1F) << 8) | u16::from(section[index + 2]);
            let info_len =
                usize::from(u16::from_be_bytes([section[index + 3], section[index + 4]]) & 0x0FFF);
            match stream_type {
                STREAM_TYPE_H264 if self.video_pid.is_none() => self.video_pid = Some(pid),
                STREAM_TYPE_AAC if self.audio_pid.is_none() => self.audio_pid = Some(pid),
                _ => {}
            }
            index += 5 + info_len;
        }
        Ok(())
    }

    fn flush_video(&mut self) -> Result<(), String> {
        if self.video.data.is_empty() {
            self.video.reset();
            return Ok(());
        }
        let es = std::mem::take(&mut self.video.data);
        let pes_dts = self.video.dts.or(self.video.pts);
        let pes_pts = self.video.pts.or(pes_dts);

        // 帧间隔：优先用相邻 PES 的实际差值（20fps = 4500），发现跳变就退回默认值
        if let (Some(previous), Some(current)) = (self.last_video_dts, pes_dts) {
            let delta = current - previous;
            if (1..=30000).contains(&delta) {
                self.video_delta = delta;
            }
        }

        let (sps, pps) = avc::sequence_parameter_sets(&es);
        if self.out.sps.is_none()
            && let Some(sps) = sps
            && let Some(pps) = pps
        {
            self.out.video_size = avc::parse_sps_size(&sps);
            self.out.sps = Some(sps);
            self.out.pps = Some(pps);
        }

        let units = avc::access_units(&es);
        if units.is_empty() {
            return Ok(());
        }
        let mut dts = pes_dts.unwrap_or(0);
        let mut pts = pes_pts.unwrap_or(dts);
        if let Some(last) = self.last_video_dts {
            // 断点（码流不连续 / 分片时间戳重置）：差值不合理就压缩成「一帧之后」，
            // 否则 stts 里会留下几秒的空洞，播放器表现为卡住不动。
            if dts > last + self.video_delta * 10 || dts <= last {
                let shift = last + self.video_delta - dts;
                dts += shift;
                pts += shift;
            }
        } else if dts < 0 {
            // PTS 回绕的极端情况：先抬到 0 以上，绝对原点交给调用方对齐音轨
            let shift = -dts;
            dts += shift;
            pts += shift;
        }
        for (index, unit) in units.iter().enumerate() {
            let data = avc::to_length_prefixed(&es[unit.start..unit.end]);
            if data.is_empty() {
                continue;
            }
            if index > 0 {
                dts += self.video_delta;
                pts += self.video_delta;
            }
            self.out.video.push(VideoSample {
                pts,
                dts,
                key: unit.key,
                data,
            });
            self.last_video_dts = Some(dts);
        }
        self.video.reset();
        Ok(())
    }

    fn flush_audio(&mut self) -> Result<(), String> {
        if self.audio.data.is_empty() {
            self.audio.reset();
            return Ok(());
        }
        let es = std::mem::take(&mut self.audio.data);
        let frames = audio::frames(&es)?;
        let first = frames[0];
        if let Some(rate) = self.out.sample_rate {
            if rate != first.sample_rate {
                return Err(format!(
                    "音频采样率在分片之间变化（{rate} → {}），内置下载不支持",
                    first.sample_rate
                ));
            }
        } else {
            self.out.sample_rate = Some(first.sample_rate);
            self.out.channels = Some(first.channels);
            self.out.object_type = Some(first.object_type);
        }
        let rate = i64::from(first.sample_rate);
        let mut pts = match self.audio.pts {
            Some(pts90k) => pts90k * rate / 90_000,
            None => self.last_audio_pts.unwrap_or(0),
        };
        for frame in &frames {
            if let Some(last) = self.last_audio_pts {
                // 与视频同理：断点压缩，避免 stts 里出现几秒的空隙
                if pts > last + 4096 {
                    pts = last + 1024;
                }
                if pts < last + 1024 {
                    pts = last + 1024;
                }
            }
            if let Some(channels) = self.out.channels
                && channels != frame.channels
            {
                return Err("音频声道数在分片之间变化，内置下载不支持".to_string());
            }
            self.out.audio.push(AudioSample {
                pts,
                data: es[frame.start..frame.end].to_vec(),
            });
            self.last_audio_pts = Some(pts);
            pts += 1024;
        }
        self.audio.reset();
        Ok(())
    }

    /// 收尾一个分片：吐掉挂着的 PES，把采样交出去（元信息留在 demuxer 里）。
    pub fn end_segment(&mut self) -> Result<Chunk, String> {
        if self.video.active {
            self.flush_video()?;
        }
        if self.audio.active {
            self.flush_audio()?;
        }
        Ok(Chunk {
            video: std::mem::take(&mut self.out.video),
            audio: std::mem::take(&mut self.out.audio),
        })
    }

    /// 流的元信息（SPS/PPS、尺寸、采样率）；分片之间保持一致。
    pub fn info(&self) -> &Demuxed {
        &self.out
    }

    /// 收尾：最后一个 PES 也要吐出来。
    pub fn finish(mut self) -> Result<Demuxed, String> {
        let chunk = self.end_segment()?;
        if chunk.is_empty() {
            return Err("分片里没有找到 H.264 / AAC 基本流".to_string());
        }
        self.out.video = chunk.video;
        self.out.audio = chunk.audio;
        Ok(self.out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 组装一个 TS 包（适配域 + 负载）。
    fn packet(pid: u16, pusi: bool, payload: &[u8], counter: u8) -> Vec<u8> {
        let mut out = Vec::with_capacity(PACKET_SIZE);
        out.push(0x47);
        out.push((if pusi { 0x40 } else { 0x00 }) | ((pid >> 8) as u8 & 0x1F));
        out.push(pid as u8);
        // 0x10 = 仅有负载（不写适配域；AFC=3 时第 5 字节会被当成 adaptation_field_length）
        out.push(0x10 | (counter & 0x0F));
        out.extend_from_slice(payload);
        assert!(out.len() <= PACKET_SIZE);
        out.resize(PACKET_SIZE, 0xFF);
        out
    }

    fn pat(program: u16, pmt_pid: u16) -> Vec<u8> {
        let mut section = vec![0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00];
        section.extend_from_slice(&program.to_be_bytes());
        section.extend_from_slice(&(0xE000 | pmt_pid).to_be_bytes());
        section.extend_from_slice(&[0, 0, 0, 0]); // CRC（不校验）
        let mut payload = vec![0x00];
        payload.extend_from_slice(&section);
        packet(0x0000, true, &payload, 0)
    }

    fn pmt(streams: &[(u8, u16)]) -> Vec<u8> {
        let section_length = 9 + streams.len() * 5 + 4;
        let mut section = vec![
            0x02,
            0xB0 | ((section_length >> 8) as u8 & 0x0F),
            section_length as u8,
            0x00,
            0x01,
            0xC1,
            0x00,
            0x00,
            0xE0,
            0x00,
            0xF0,
            0x00,
        ];
        for (stream_type, pid) in streams {
            section.extend_from_slice(&[*stream_type]);
            section.extend_from_slice(&(0xE000 | pid).to_be_bytes());
            section.extend_from_slice(&[0xF0, 0x00]);
        }
        section.extend_from_slice(&[0, 0, 0, 0]);
        let mut payload = vec![0x00];
        payload.extend_from_slice(&section);
        packet(0x0100, true, &payload, 0)
    }

    fn pes(stream_id: u8, pts: i64, dts: Option<i64>, body: &[u8]) -> Vec<u8> {
        let mut out = vec![0x00, 0x00, 0x01, stream_id, 0, 0, 0x80, 0x00, 0x00];
        let write = |value: i64| -> [u8; 5] {
            let value = value as u64;
            [
                0x21 | ((value >> 29) as u8 & 0x0E),
                (value >> 22) as u8,
                0x01 | ((value >> 14) as u8 & 0xFE),
                (value >> 7) as u8,
                0x01 | ((value << 1) as u8 & 0xFE),
            ]
        };
        match dts {
            Some(dts) => {
                out[7] = 0xC0;
                out[8] = 10;
                out.extend_from_slice(&write(pts));
                out.extend_from_slice(&write(dts));
            }
            None => {
                out[7] = 0x80;
                out[8] = 5;
                out.extend_from_slice(&write(pts));
            }
        }
        out.extend_from_slice(body);
        let length = out.len() - 6;
        out[4..6].copy_from_slice(&(length as u16).to_be_bytes());
        out
    }

    #[test]
    fn demuxes_video_and_audio() {
        let mut streaming = pat(1, 0x0100);
        streaming.extend_from_slice(&pmt(&[
            (STREAM_TYPE_H264, 0x0101),
            (STREAM_TYPE_AAC, 0x0102),
        ]));
        // 一帧 IDR（含 SPS/PPS）+ AUD；SPS/PPS 取自真实素材
        let idr = [
            0x00, 0x00, 0x00, 0x01, 0x09, 0xF0, 0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F,
            0xAC, 0xB2, 0x01, 0x10, 0x3C, 0xF7, 0xE0, 0x22, 0x00, 0x00, 0x03, 0x00, 0x02, 0x00,
            0x00, 0x03, 0x00, 0x50, 0x1E, 0x30, 0x64, 0x90, 0x00, 0x00, 0x00, 0x01, 0x68, 0xEB,
            0xC3, 0xCB, 0x22, 0xC0, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
        ];
        let video_pes = pes(0xE0, 9000, Some(9000), &idr);
        streaming.extend_from_slice(&packet(0x0101, true, &video_pes, 1));

        // ADTS 头里的帧长字段写 11（7 字节头 + 4 字节负载）
        let mut adts = vec![0xFF, 0xF1, 0x50, 0x80, 0x01, 0x60, 0xFC];
        adts.extend_from_slice(&[1, 2, 3, 4]);
        let audio_pes = pes(0xC0, 9000, None, &adts);
        streaming.extend_from_slice(&packet(0x0102, true, &audio_pes, 2));

        let mut demuxer = Demuxer::new();
        demuxer.push(&streaming).unwrap();
        let out = demuxer.finish().unwrap();

        assert_eq!(out.video.len(), 1);
        assert!(out.video[0].key);
        // PES 时间戳原样保留（绝对原点由编排层对齐），这里就是 9000
        assert_eq!(out.video[0].dts, 9000);
        assert_eq!(
            out.video_size,
            Some(avc::VideoSize {
                width: 540,
                height: 960
            })
        );
        assert_eq!(out.sample_rate, Some(44100));
        assert_eq!(out.channels, Some(2));
        assert_eq!(out.audio.len(), 1);
        assert_eq!(out.audio[0].pts, 4410);
        assert_eq!(out.audio[0].data, vec![1, 2, 3, 4]);
    }

    #[test]
    fn rejects_misaligned_segment() {
        assert!(Demuxer::new().push(&[0x47; 100]).is_err());
    }
}
