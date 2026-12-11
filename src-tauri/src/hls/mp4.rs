//! 极简 MP4（ISO BMFF）封装器：`ftyp` + `mdat` + `moov`，非分片、单文件。
//!
//! 只覆盖本项目下载路径需要的组合：1 路 H.264（`avc1`）+ 1 路 AAC（`mp4a`）。
//! 每个采样自成一个 chunk（`stsc` 只需一条记录），代价是 `stco` 逐条记录偏移 ——
//! 换来的是「按 DTS 顺序写、音视频天然交错」，不用再做二次排序。
//!
//! `moov` 写在文件尾：本地播放器（mpv / VLC / 系统播放器）都支持，`+faststart` 需要
//! 额外搬一次数据，等真有需求再加（见 `docs/rust-native-feasibility.md` 的进度记录）。

use std::io::{self, Seek, SeekFrom, Write};

const MOVIE_TIMESCALE: u32 = 1000;
const VIDEO_TIMESCALE: u32 = 90_000;

pub struct VideoTrackInit {
    pub width: u16,
    pub height: u16,
    /// `avcC` 的 body（含 SPS/PPS）
    pub avcc: Vec<u8>,
}

pub struct AudioTrackInit {
    pub sample_rate: u32,
    pub channels: u16,
    pub asc: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Sample {
    /// 解码时间（轨道时基）
    dts: i64,
    /// 显示时间（轨道时基）
    pts: i64,
    offset: u64,
    size: u32,
    key: bool,
}

struct Track {
    id: u32,
    timescale: u32,
    kind: Kind,
    samples: Vec<Sample>,
}

enum Kind {
    Video {
        width: u16,
        height: u16,
        avcc: Vec<u8>,
    },
    Audio {
        sample_rate: u32,
        channels: u16,
        asc: Vec<u8>,
    },
}

impl Track {
    fn duration(&self) -> i64 {
        let Some(last) = self.samples.last() else {
            return 0;
        };
        let delta = if self.samples.len() >= 2 {
            let previous = self.samples[self.samples.len() - 2];
            (last.dts - previous.dts).max(1)
        } else {
            1024.min(self.timescale as i64).max(1)
        };
        last.dts + delta
    }

    fn movie_duration(&self) -> u32 {
        let duration = self.duration().max(0) as u128;
        ((duration * u128::from(MOVIE_TIMESCALE) + u128::from(self.timescale) / 2)
            / u128::from(self.timescale)) as u32
    }
}

/// 写完后的小结（日志 / 测试用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Summary {
    pub bytes: u64,
    pub video_samples: usize,
    pub audio_samples: usize,
    /// 视频时长（90kHz tick）
    pub video_duration_90k: i64,
}

pub struct Mp4Writer<W: Write + Seek> {
    writer: W,
    /// 已写字节数
    pos: u64,
    /// `mdat` 的 size 字段位置（64 位 largesize 在 +8）
    mdat_size_pos: u64,
    video: Option<Track>,
    audio: Option<Track>,
}

impl<W: Write + Seek> Mp4Writer<W> {
    pub fn new(
        mut writer: W,
        video: Option<VideoTrackInit>,
        audio: Option<AudioTrackInit>,
    ) -> io::Result<Self> {
        if video.is_none() && audio.is_none() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "MP4 至少要有一路轨道",
            ));
        }
        let mut pos = 0_u64;
        let ftyp = build_ftyp();
        writer.write_all(&ftyp)?;
        pos += ftyp.len() as u64;

        // mdat 用 64 位 largesize（size=1 + 'mdat' + 8 字节长度），收尾时回填
        let mdat_size_pos = pos;
        writer.write_all(&1_u32.to_be_bytes())?;
        writer.write_all(b"mdat")?;
        writer.write_all(&0_u64.to_be_bytes())?;
        pos += 16;

        // 轨道 id 从 1 起递增：MP4 里 0 是保留值
        let mut next_id = 1;
        let mut take_id = || {
            let id = next_id;
            next_id += 1;
            id
        };
        let video = video.map(|init| Track {
            id: take_id(),
            timescale: VIDEO_TIMESCALE,
            kind: Kind::Video {
                width: init.width,
                height: init.height,
                avcc: init.avcc,
            },
            samples: Vec::new(),
        });
        let audio = audio.map(|init| Track {
            id: take_id(),
            timescale: init.sample_rate,
            kind: Kind::Audio {
                sample_rate: init.sample_rate,
                channels: init.channels,
                asc: init.asc,
            },
            samples: Vec::new(),
        });

        Ok(Self {
            writer,
            pos,
            mdat_size_pos,
            video,
            audio,
        })
    }

    /// 写一帧视频（`data` 已是 4 字节长度前缀的 NAL 序列）。
    pub fn push_video(&mut self, dts: i64, pts: i64, key: bool, data: &[u8]) -> io::Result<()> {
        let Some(track) = self.video.as_mut() else {
            return Ok(());
        };
        self.writer.write_all(data)?;
        track.samples.push(Sample {
            dts,
            pts,
            offset: self.pos,
            size: data.len() as u32,
            key,
        });
        self.pos += data.len() as u64;
        Ok(())
    }

    /// 写一帧音频（`pts` 的单位是采样率）。
    pub fn push_audio(&mut self, pts: i64, data: &[u8]) -> io::Result<()> {
        let Some(track) = self.audio.as_mut() else {
            return Ok(());
        };
        self.writer.write_all(data)?;
        track.samples.push(Sample {
            dts: pts,
            pts,
            offset: self.pos,
            size: data.len() as u32,
            key: true,
        });
        self.pos += data.len() as u64;
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<(W, Summary)> {
        let data_end = self.pos;
        let moov = build_moov(self.video.as_ref(), self.audio.as_ref());
        self.writer.write_all(&moov)?;
        self.writer.flush()?;

        // 回填 mdat 长度（64 位 largesize 含 16 字节头）
        let mdat_size = data_end - self.mdat_size_pos;
        self.writer.seek(SeekFrom::Start(self.mdat_size_pos + 8))?;
        self.writer.write_all(&mdat_size.to_be_bytes())?;
        self.writer.flush()?;

        let video_duration = self.video.as_ref().map(Track::duration).unwrap_or(0);
        let summary = Summary {
            bytes: data_end + moov.len() as u64,
            video_samples: self
                .video
                .as_ref()
                .map(|track| track.samples.len())
                .unwrap_or(0),
            audio_samples: self
                .audio
                .as_ref()
                .map(|track| track.samples.len())
                .unwrap_or(0),
            video_duration_90k: video_duration,
        };
        Ok((self.writer, summary))
    }
}

fn build_ftyp() -> Vec<u8> {
    let mut body = Vec::with_capacity(24);
    body.extend_from_slice(b"isom");
    body.extend_from_slice(&512_u32.to_be_bytes());
    for brand in [b"isom", b"iso2", b"avc1", b"mp41"] {
        body.extend_from_slice(brand);
    }
    // ftyp 不是 full box：不能再塞 version/flags，否则 major_brand 会整体错位
    box_bytes(b"ftyp", &body)
}

fn build_moov(video: Option<&Track>, audio: Option<&Track>) -> Vec<u8> {
    let movie_duration = video
        .map(Track::movie_duration)
        .unwrap_or(0)
        .max(audio.map(Track::movie_duration).unwrap_or(0));
    let next_track_id = [video, audio]
        .into_iter()
        .flatten()
        .map(|t| t.id)
        .max()
        .unwrap_or(0)
        + 1;

    let mut body = build_mvhd(movie_duration, next_track_id);
    if let Some(track) = video {
        body.extend_from_slice(&build_trak(track, movie_duration));
    }
    if let Some(track) = audio {
        body.extend_from_slice(&build_trak(track, movie_duration));
    }
    box_bytes(b"moov", &body)
}

fn build_mvhd(duration: u32, next_track_id: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(100);
    body.extend_from_slice(&0_u32.to_be_bytes()); // creation_time
    body.extend_from_slice(&0_u32.to_be_bytes()); // modification_time
    body.extend_from_slice(&MOVIE_TIMESCALE.to_be_bytes());
    body.extend_from_slice(&duration.to_be_bytes());
    body.extend_from_slice(&0x0001_0000_u32.to_be_bytes()); // rate 1.0
    body.extend_from_slice(&0x0100_u16.to_be_bytes()); // volume 1.0
    body.extend_from_slice(&0_u16.to_be_bytes());
    body.extend_from_slice(&[0_u8; 8]);
    body.extend_from_slice(&matrix());
    body.extend_from_slice(&[0_u8; 24]); // pre_defined
    body.extend_from_slice(&next_track_id.to_be_bytes());
    full_box(b"mvhd", 0, 0, &body)
}

fn build_trak(track: &Track, movie_duration: u32) -> Vec<u8> {
    let mut body = build_tkhd(track, movie_duration);
    body.extend_from_slice(&build_mdia(track));
    box_bytes(b"trak", &body)
}

fn build_tkhd(track: &Track, movie_duration: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(84);
    body.extend_from_slice(&0_u32.to_be_bytes());
    body.extend_from_slice(&0_u32.to_be_bytes());
    body.extend_from_slice(&track.id.to_be_bytes());
    body.extend_from_slice(&0_u32.to_be_bytes());
    body.extend_from_slice(&movie_duration.to_be_bytes());
    body.extend_from_slice(&[0_u8; 8]);
    body.extend_from_slice(&0_u16.to_be_bytes()); // layer
    body.extend_from_slice(&0_u16.to_be_bytes()); // alternate_group
    let volume = match track.kind {
        Kind::Audio { .. } => 0x0100_u16,
        _ => 0,
    };
    body.extend_from_slice(&volume.to_be_bytes());
    body.extend_from_slice(&0_u16.to_be_bytes());
    body.extend_from_slice(&matrix());
    let (width, height) = match track.kind {
        Kind::Video { width, height, .. } => (u32::from(width), u32::from(height)),
        Kind::Audio { .. } => (0, 0),
    };
    body.extend_from_slice(&(width << 16).to_be_bytes());
    body.extend_from_slice(&(height << 16).to_be_bytes());
    // flags: enabled | in_movie
    full_box(b"tkhd", 0, 0x000003, &body)
}

fn build_mdia(track: &Track) -> Vec<u8> {
    let mut body = build_mdhd(track);
    let (handler, name) = match track.kind {
        Kind::Video { .. } => (b"vide", "VideoHandler"),
        Kind::Audio { .. } => (b"soun", "SoundHandler"),
    };
    body.extend_from_slice(&build_hdlr(handler, name));
    body.extend_from_slice(&build_minf(track));
    box_bytes(b"mdia", &body)
}

fn build_mdhd(track: &Track) -> Vec<u8> {
    let duration = track.duration().max(0) as u64;
    let mut body = Vec::with_capacity(32);
    if duration > u64::from(u32::MAX) {
        body.extend_from_slice(&0_u64.to_be_bytes());
        body.extend_from_slice(&0_u64.to_be_bytes());
        body.extend_from_slice(&track.timescale.to_be_bytes());
        body.extend_from_slice(&duration.to_be_bytes());
        body.extend_from_slice(&0x55C4_u16.to_be_bytes()); // 'und'
        body.extend_from_slice(&0_u16.to_be_bytes());
        return full_box(b"mdhd", 1, 0, &body);
    }
    body.extend_from_slice(&0_u32.to_be_bytes());
    body.extend_from_slice(&0_u32.to_be_bytes());
    body.extend_from_slice(&track.timescale.to_be_bytes());
    body.extend_from_slice(&(duration as u32).to_be_bytes());
    body.extend_from_slice(&0x55C4_u16.to_be_bytes());
    body.extend_from_slice(&0_u16.to_be_bytes());
    full_box(b"mdhd", 0, 0, &body)
}

fn build_hdlr(handler: &[u8; 4], name: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(32);
    body.extend_from_slice(&0_u32.to_be_bytes()); // pre_defined
    body.extend_from_slice(handler);
    body.extend_from_slice(&[0_u8; 12]); // reserved
    body.extend_from_slice(name.as_bytes());
    body.push(0);
    full_box(b"hdlr", 0, 0, &body)
}

fn build_minf(track: &Track) -> Vec<u8> {
    let mut body = match track.kind {
        Kind::Video { .. } => {
            // vmhd: graphicsmode 0 + opcolor
            let mut vmhd = vec![0_u8; 8];
            vmhd[0..2].copy_from_slice(&0_u16.to_be_bytes());
            vmhd[2..8].copy_from_slice(&[0_u8; 6]);
            full_box(b"vmhd", 0, 1, &vmhd)
        }
        Kind::Audio { .. } => full_box(b"smhd", 0, 0, &[0_u8; 4]),
    };
    // dinf → dref → url（self-contained）
    let url = full_box(b"url ", 0, 1, &[]);
    let mut dref = Vec::new();
    dref.extend_from_slice(&1_u32.to_be_bytes());
    dref.extend_from_slice(&url);
    let dref = full_box(b"dref", 0, 0, &dref);
    body.extend_from_slice(&box_bytes(b"dinf", &dref));
    body.extend_from_slice(&build_stbl(track));
    box_bytes(b"minf", &body)
}

fn build_stbl(track: &Track) -> Vec<u8> {
    let mut body = build_stsd(track);
    body.extend_from_slice(&build_stts(&track.samples));
    if let Some(ctts) = build_ctts(&track.samples) {
        body.extend_from_slice(&ctts);
    }
    if let Some(stss) = build_stss(&track.samples) {
        body.extend_from_slice(&stss);
    }
    body.extend_from_slice(&build_stsc());
    body.extend_from_slice(&build_stsz(&track.samples));
    body.extend_from_slice(&build_stco(&track.samples));
    box_bytes(b"stbl", &body)
}

fn build_stsd(track: &Track) -> Vec<u8> {
    let entry = match &track.kind {
        Kind::Video {
            width,
            height,
            avcc,
        } => {
            let mut body = Vec::with_capacity(78 + avcc.len());
            body.extend_from_slice(&[0_u8; 6]);
            body.extend_from_slice(&1_u16.to_be_bytes()); // data_reference_index
            body.extend_from_slice(&0_u16.to_be_bytes()); // pre_defined
            body.extend_from_slice(&0_u16.to_be_bytes()); // reserved
            body.extend_from_slice(&[0_u8; 12]); // pre_defined[3]
            body.extend_from_slice(&width.to_be_bytes());
            body.extend_from_slice(&height.to_be_bytes());
            body.extend_from_slice(&0x0048_0000_u32.to_be_bytes()); // 72dpi
            body.extend_from_slice(&0x0048_0000_u32.to_be_bytes());
            body.extend_from_slice(&0_u32.to_be_bytes()); // reserved
            body.extend_from_slice(&1_u16.to_be_bytes()); // frame_count
            body.extend_from_slice(&[0_u8; 32]); // compressorname
            body.extend_from_slice(&0x0018_u16.to_be_bytes()); // depth
            body.extend_from_slice(&0xFFFF_u16.to_be_bytes()); // pre_defined = -1
            body.extend_from_slice(&box_bytes(b"avcC", avcc));
            box_bytes(b"avc1", &body)
        }
        Kind::Audio {
            sample_rate,
            channels,
            asc,
        } => {
            let duration = track.duration().max(1) as u64;
            let bytes: u64 = track.samples.iter().map(|s| u64::from(s.size)).sum();
            let avg_bitrate =
                ((bytes * 8 * u64::from(track.timescale)) / duration).min(u64::from(u32::MAX));
            let mut body = Vec::with_capacity(28);
            body.extend_from_slice(&[0_u8; 6]);
            body.extend_from_slice(&1_u16.to_be_bytes());
            body.extend_from_slice(&[0_u8; 8]); // version / revision / vendor
            body.extend_from_slice(&channels.to_be_bytes());
            body.extend_from_slice(&16_u16.to_be_bytes()); // samplesize
            body.extend_from_slice(&0_u16.to_be_bytes());
            body.extend_from_slice(&0_u16.to_be_bytes());
            body.extend_from_slice(&(sample_rate << 16).to_be_bytes());
            body.extend_from_slice(&build_esds(asc, avg_bitrate as u32));
            box_bytes(b"mp4a", &body)
        }
    };
    let mut body = Vec::with_capacity(entry.len() + 8);
    body.extend_from_slice(&1_u32.to_be_bytes()); // entry_count
    body.extend_from_slice(&entry);
    full_box(b"stsd", 0, 0, &body)
}

fn build_esds(asc: &[u8], avg_bitrate: u32) -> Vec<u8> {
    let dsi = descriptor(0x05, asc);
    let mut config = Vec::with_capacity(13 + dsi.len());
    config.push(0x40); // MPEG-4 Audio
    config.push(0x15); // streamType=audio(5) << 2 | reserved=1
    config.extend_from_slice(&[0_u8; 3]); // bufferSizeDB
    config.extend_from_slice(&(avg_bitrate.max(1).saturating_mul(2)).to_be_bytes()); // maxBitrate
    config.extend_from_slice(&avg_bitrate.max(1).to_be_bytes());
    config.extend_from_slice(&dsi);
    let decoder = descriptor(0x04, &config);

    let mut es = Vec::with_capacity(3 + decoder.len() + 3);
    es.extend_from_slice(&0x0002_u16.to_be_bytes()); // ES_ID
    es.push(0); // flags
    es.extend_from_slice(&decoder);
    es.extend_from_slice(&descriptor(0x06, &[0x02]));
    full_box(b"esds", 0, 0, &descriptor(0x03, &es))
}

fn descriptor(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 5);
    out.push(tag);
    let length = body.len();
    if length < 0x80 {
        out.push(length as u8);
    } else if length < 0x4000 {
        out.push(0x80 | (length >> 7) as u8);
        out.push((length & 0x7F) as u8);
    } else {
        out.push(0x80 | (length >> 14) as u8);
        out.push(0x80 | ((length >> 7) & 0x7F) as u8);
        out.push((length & 0x7F) as u8);
    }
    out.extend_from_slice(body);
    out
}

fn build_stts(samples: &[Sample]) -> Vec<u8> {
    let mut entries: Vec<(u32, u32)> = Vec::new();
    for index in 0..samples.len() {
        let delta = if index + 1 < samples.len() {
            (samples[index + 1].dts - samples[index].dts).max(1) as u32
        } else if index > 0 {
            (samples[index].dts - samples[index - 1].dts).max(1) as u32
        } else {
            1
        };
        match entries.last_mut() {
            Some(entry) if entry.1 == delta => entry.0 += 1,
            _ => entries.push((1, delta)),
        }
    }
    let mut body = Vec::with_capacity(4 + entries.len() * 8);
    body.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for (count, delta) in entries {
        body.extend_from_slice(&count.to_be_bytes());
        body.extend_from_slice(&delta.to_be_bytes());
    }
    full_box(b"stts", 0, 0, &body)
}

fn build_ctts(samples: &[Sample]) -> Option<Vec<u8>> {
    let offsets: Vec<i64> = samples
        .iter()
        .map(|sample| sample.pts - sample.dts)
        .collect();
    if offsets.iter().all(|offset| *offset == 0) {
        return None;
    }
    let signed = offsets.iter().any(|offset| *offset < 0);
    let mut entries: Vec<(u32, i64)> = Vec::new();
    for offset in offsets {
        match entries.last_mut() {
            Some(entry) if entry.1 == offset => entry.0 += 1,
            _ => entries.push((1, offset)),
        }
    }
    let mut body = Vec::with_capacity(4 + entries.len() * 8);
    body.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for (count, offset) in entries {
        body.extend_from_slice(&count.to_be_bytes());
        body.extend_from_slice(&(offset as i32).to_be_bytes());
    }
    // version 1 允许负偏移（pts < dts 的异常流），version 0 只能无符号
    Some(full_box(b"ctts", if signed { 1 } else { 0 }, 0, &body))
}

fn build_stss(samples: &[Sample]) -> Option<Vec<u8>> {
    if samples.iter().all(|sample| sample.key) {
        return None;
    }
    let mut body = Vec::new();
    // 首帧必须是同步样本，否则部分播放器直接拒绝解码
    let mut indices: Vec<u32> = samples
        .iter()
        .enumerate()
        .filter(|(_, sample)| sample.key)
        .map(|(index, _)| index as u32 + 1)
        .collect();
    if indices.first() != Some(&1) {
        indices.insert(0, 1);
    }
    body.extend_from_slice(&(indices.len() as u32).to_be_bytes());
    for index in indices {
        body.extend_from_slice(&index.to_be_bytes());
    }
    Some(full_box(b"stss", 0, 0, &body))
}

fn build_stsc() -> Vec<u8> {
    // 每个采样一个 chunk：一条记录描述全部
    let mut body = Vec::with_capacity(16);
    body.extend_from_slice(&1_u32.to_be_bytes());
    body.extend_from_slice(&1_u32.to_be_bytes()); // first_chunk
    body.extend_from_slice(&1_u32.to_be_bytes()); // samples_per_chunk
    body.extend_from_slice(&1_u32.to_be_bytes()); // sample_description_index
    full_box(b"stsc", 0, 0, &body)
}

fn build_stsz(samples: &[Sample]) -> Vec<u8> {
    let mut body = Vec::with_capacity(8 + samples.len() * 4);
    body.extend_from_slice(&0_u32.to_be_bytes()); // sample_size = 0 → 逐条
    body.extend_from_slice(&(samples.len() as u32).to_be_bytes());
    for sample in samples {
        body.extend_from_slice(&sample.size.to_be_bytes());
    }
    full_box(b"stsz", 0, 0, &body)
}

fn build_stco(samples: &[Sample]) -> Vec<u8> {
    let needs_co64 = samples
        .iter()
        .any(|sample| sample.offset > u64::from(u32::MAX));
    let mut body = Vec::with_capacity(4 + samples.len() * 8);
    body.extend_from_slice(&(samples.len() as u32).to_be_bytes());
    for sample in samples {
        if needs_co64 {
            body.extend_from_slice(&sample.offset.to_be_bytes());
        } else {
            body.extend_from_slice(&(sample.offset as u32).to_be_bytes());
        }
    }
    if needs_co64 {
        full_box(b"co64", 0, 0, &body)
    } else {
        full_box(b"stco", 0, 0, &body)
    }
}

fn matrix() -> [u8; 36] {
    let values: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
    let mut out = [0_u8; 36];
    for (index, value) in values.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&value.to_be_bytes());
    }
    out
}

fn box_bytes(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out
}

fn full_box(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(4 + body.len());
    payload.push(version);
    payload.extend_from_slice(&flags.to_be_bytes()[1..]);
    payload.extend_from_slice(body);
    box_bytes(kind, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn tiny_video() -> VideoTrackInit {
        VideoTrackInit {
            width: 540,
            height: 960,
            avcc: vec![
                1, 0x64, 0, 0x1F, 0xFF, 0xE1, 0, 4, 0x67, 0x64, 0, 0x1F, 1, 0, 2, 0x68, 0xEB,
            ],
        }
    }

    fn tiny_audio() -> AudioTrackInit {
        AudioTrackInit {
            sample_rate: 44100,
            channels: 2,
            asc: vec![0x12, 0x10],
        }
    }

    /// 递归找 box：容器 box（moov/trak/mdia/minf/stbl/stsd…）继续往里扫。
    fn find_box(data: &[u8], kind: &[u8; 4]) -> bool {
        // 容器 box 都是普通 box（没有 version/flags，body 直接是子 box）
        const CONTAINERS: [&[u8; 4]; 7] = [
            b"moov", b"trak", b"mdia", b"minf", b"stbl", b"dinf", b"moof",
        ];
        let mut index = 0;
        while index + 8 <= data.len() {
            let size = u32::from_be_bytes([
                data[index],
                data[index + 1],
                data[index + 2],
                data[index + 3],
            ]) as usize;
            if size < 8 || index + size > data.len() {
                return false;
            }
            let name = &data[index + 4..index + 8];
            if name == kind {
                return true;
            }
            // 各容器的固定头长度：stsd 多 entry_count，avc1/mp4a 是采样条目
            let start = match name {
                b"stsd" => 8,
                b"avc1" => 78,
                b"mp4a" => 28,
                _ if CONTAINERS.iter().any(|container| *container == name) => 0,
                _ => {
                    index += size;
                    continue;
                }
            };
            let body = &data[index + 8..index + size];
            if body.len() > start && find_box(&body[start..], kind) {
                return true;
            }
            index += size;
        }
        false
    }

    #[test]
    fn writes_playable_structure() {
        let mut writer = Mp4Writer::new(
            Cursor::new(Vec::new()),
            Some(tiny_video()),
            Some(tiny_audio()),
        )
        .unwrap();
        for frame in 0..3 {
            writer
                .push_video(
                    frame * 4500,
                    frame * 4500,
                    frame == 0,
                    &[0, 0, 0, 4, 0x65, 1, 2, 3],
                )
                .unwrap();
            writer.push_audio(frame * 1024, &[0xAA; 10]).unwrap();
        }
        let (_out, summary) = writer.finish().unwrap();
        assert_eq!(summary.video_samples, 3);
        assert_eq!(summary.audio_samples, 3);
        assert_eq!(summary.video_duration_90k, 13500);
    }

    #[test]
    fn box_tree_contains_required_children() {
        let mut writer = Mp4Writer::new(
            Cursor::new(Vec::new()),
            Some(tiny_video()),
            Some(tiny_audio()),
        )
        .unwrap();
        writer
            .push_video(0, 0, true, &[0, 0, 0, 4, 0x65, 1, 2, 3])
            .unwrap();
        writer.push_audio(0, &[0xAA; 10]).unwrap();
        let moov = build_moov(writer.video.as_ref(), writer.audio.as_ref());
        for kind in [
            b"moov", b"mvhd", b"trak", b"tkhd", b"mdia", b"mdhd", b"hdlr", b"minf", b"stbl",
            b"stsd", b"avc1", b"avcC", b"mp4a", b"esds", b"stco", b"stsz", b"stsc", b"stts",
        ] {
            assert!(
                find_box(&moov, kind),
                "缺少 {}",
                String::from_utf8_lossy(kind)
            );
        }
    }

    #[test]
    fn ctts_only_when_pts_differs_from_dts() {
        let samples = vec![
            Sample {
                dts: 0,
                pts: 3000,
                offset: 0,
                size: 1,
                key: true,
            },
            Sample {
                dts: 3000,
                pts: 3000,
                offset: 1,
                size: 1,
                key: false,
            },
        ];
        assert!(build_ctts(&samples).is_some());
        let plain = vec![
            Sample {
                dts: 0,
                pts: 0,
                offset: 0,
                size: 1,
                key: true,
            },
            Sample {
                dts: 3000,
                pts: 3000,
                offset: 1,
                size: 1,
                key: false,
            },
        ];
        assert!(build_ctts(&plain).is_none());
    }

    #[test]
    fn stss_forced_to_start_at_one() {
        let samples = vec![
            Sample {
                dts: 0,
                pts: 0,
                offset: 0,
                size: 1,
                key: false,
            },
            Sample {
                dts: 3000,
                pts: 3000,
                offset: 1,
                size: 1,
                key: true,
            },
        ];
        let stss = build_stss(&samples).unwrap();
        // 布局：size(4) type(4) ver/flags(4) count(4) 条目...
        assert_eq!(&stss[12..16], &2_u32.to_be_bytes());
        // 首帧虽不是关键帧，也补进同步样本表（部分播放器要求首条为 1）
        assert_eq!(&stss[16..20], &1_u32.to_be_bytes());
        assert_eq!(&stss[20..24], &2_u32.to_be_bytes());
    }
}
