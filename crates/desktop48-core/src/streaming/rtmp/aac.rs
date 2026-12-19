//! 48 官方直播（Zego 推流）AAC 音轨修复：解码后重编码为 AAC-LC。
//!
//! Zego 推流的 AAC 音轨经常缺少合法的 `AudioSpecificConfig`（FLV 序列头只有 `af 00`），
//! 直通给 mpegts.js 会丢弃音轨元数据，部分 WebView 直接整路无法起播；同时上游音频时间戳
//! 按 50ms 取整，同一时间戳会出现多帧。这里在 FLV 封装前用纯 Rust `ruaac` 解码并按
//! 采样率重新编码，生成合法 ASC 与单调递增的音频时间戳。无法解码的流自动退回直通，
//! 避免影响非 AAC / 异常样本。

use ruaac::{AacDecoder, AacEncoder, AudioSpecificConfig, EncoderOptions};

const AAC_SOUND_FORMAT: u8 = 10;
const AAC_FRAME_SAMPLES: u64 = 1024;
const AAC_SEQUENCE_HEADER: u8 = 0;
const AAC_RAW: u8 = 1;
const BITRATE_PER_STEREO_PAIR: u32 = 64_000;

#[derive(Default)]
pub struct AacTranscoder {
    state: Option<TranscodeState>,
    passthrough: bool,
}

struct TranscodeState {
    decoder: AacDecoder,
    encoder: AacEncoder,
    config_bytes: Vec<u8>,
    channels: usize,
    sample_rate: u32,
    header_byte: u8,
    header_emitted: bool,
    /// 第一条真实音频帧的 RTMP 绝对时间戳；输出时间戳从这里起算。
    base_ts: Option<u32>,
    out_frames: u64,
}

impl AacTranscoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// 处理一条 RTMP 音频消息体，返回需要写出的 `(时间戳, FLV 音频 tag body)`。
    ///
    /// 序列头可能被替换为合成的合法 ASC；音频帧会被重编码并重新分配时间戳。
    pub fn process(&mut self, timestamp: u32, body: &[u8]) -> Vec<(u32, Vec<u8>)> {
        let passthrough_tag = |body: &[u8]| vec![(timestamp, body.to_vec())];
        if body.len() < 2 || (body[0] >> 4) != AAC_SOUND_FORMAT {
            return passthrough_tag(body);
        }
        match body[1] {
            AAC_SEQUENCE_HEADER => self.on_sequence_header(timestamp, body),
            AAC_RAW => self.on_raw_frame(timestamp, body),
            _ => passthrough_tag(body),
        }
    }

    /// 直播结束时冲刷编码器延迟中的最后几帧。
    pub fn flush(&mut self) -> Vec<(u32, Vec<u8>)> {
        let mut tags = Vec::new();
        let Some(state) = self.state.as_mut() else {
            return tags;
        };
        if !state.header_emitted {
            return tags;
        }
        loop {
            let mut au = Vec::new();
            match state.encoder.finish(&mut au) {
                Ok(true) => {
                    let Some(tag) = state.encoded_tag(&au) else {
                        break;
                    };
                    tags.push(tag);
                }
                _ => break,
            }
        }
        tags
    }

    fn on_sequence_header(&mut self, timestamp: u32, body: &[u8]) -> Vec<(u32, Vec<u8>)> {
        let parsed = if body.len() > 2 {
            AudioSpecificConfig::parse(&body[2..]).ok()
        } else {
            None
        };
        let config = match parsed {
            Some(config) => Some(config),
            None => fallback_config(body[0])
                .and_then(|(rate, channels)| AudioSpecificConfig::lc(rate, channels).ok()),
        };
        let Some(config) = config else {
            self.passthrough = true;
            return vec![(timestamp, body.to_vec())];
        };
        let Ok(probe) = TranscodeState::new(&config) else {
            self.passthrough = true;
            return vec![(timestamp, body.to_vec())];
        };
        // 同一路流中途重复发送相同序列头（Zego 常见）时不重建编解码器，避免吞掉一帧。
        if let Some(existing) = self.state.as_ref()
            && existing.config_bytes == probe.config_bytes
        {
            return Vec::new();
        }
        let mut state = probe;
        let header = state.sequence_tag();
        state.header_emitted = true;
        self.state = Some(state);
        vec![(timestamp, header)]
    }

    fn on_raw_frame(&mut self, timestamp: u32, body: &[u8]) -> Vec<(u32, Vec<u8>)> {
        if self.passthrough {
            return vec![(timestamp, body.to_vec())];
        }
        if self.state.is_none() {
            let Some((rate, channels)) = fallback_config(body[0]) else {
                self.passthrough = true;
                return vec![(timestamp, body.to_vec())];
            };
            let Ok(config) = AudioSpecificConfig::lc(rate, channels) else {
                self.passthrough = true;
                return vec![(timestamp, body.to_vec())];
            };
            match TranscodeState::new(&config) {
                Ok(state) => self.state = Some(state),
                Err(()) => {
                    self.passthrough = true;
                    return vec![(timestamp, body.to_vec())];
                }
            }
        }

        let mut tags = Vec::new();
        let state = self.state.as_mut().expect("state initialized above");
        let frame_len = state.decoder.frame_length();
        let mut pcm = vec![0.0f32; state.channels * frame_len];
        if state.decoder.decode(&body[2..], &mut pcm).is_err() {
            if !state.header_emitted {
                // 无显式序列头的合成流：首帧解不开说明并不是可识别的 AAC-LC，整体退回直通。
                self.state = None;
                self.passthrough = true;
                return vec![(timestamp, body.to_vec())];
            }
            return tags;
        }
        state.base_ts.get_or_insert(timestamp);
        if !state.header_emitted {
            tags.push((timestamp, state.sequence_tag()));
            state.header_emitted = true;
        }
        let mut au = Vec::new();
        match state.encoder.encode(&pcm, &mut au) {
            Ok(true) => {
                if let Some(tag) = state.encoded_tag(&au) {
                    tags.push(tag);
                }
            }
            Ok(false) => {}
            Err(_) => {}
        }
        tags
    }
}

impl TranscodeState {
    fn new(config: &AudioSpecificConfig) -> Result<Self, ()> {
        let sample_rate = config.sample_rate();
        let channels = config.channels();
        if channels == 0 || channels > 2 {
            return Err(());
        }
        let decoder = AacDecoder::new(config).map_err(|_| ())?;
        let bitrate = BITRATE_PER_STEREO_PAIR * ((channels as u32).div_ceil(2));
        let encoder = AacEncoder::new(&EncoderOptions::new(sample_rate, channels).bitrate(bitrate))
            .map_err(|_| ())?;
        let config_bytes = encoder.config().to_bytes();
        Ok(Self {
            decoder,
            encoder,
            config_bytes,
            channels,
            sample_rate,
            header_byte: flv_aac_header(sample_rate, channels),
            header_emitted: false,
            base_ts: None,
            out_frames: 0,
        })
    }

    fn sequence_tag(&self) -> Vec<u8> {
        let mut body = Vec::with_capacity(2 + self.config_bytes.len());
        body.push(self.header_byte);
        body.push(AAC_SEQUENCE_HEADER);
        body.extend_from_slice(&self.config_bytes);
        body
    }

    fn encoded_tag(&mut self, au: &[u8]) -> Option<(u32, Vec<u8>)> {
        let base = self.base_ts?;
        let offset = (self.out_frames * AAC_FRAME_SAMPLES * 1000 / self.sample_rate as u64) as u32;
        let timestamp = base.wrapping_add(offset);
        self.out_frames += 1;
        let mut body = Vec::with_capacity(2 + au.len());
        body.push(self.header_byte);
        body.push(AAC_RAW);
        body.extend_from_slice(au);
        Some((timestamp, body))
    }
}

/// 从 FLV AAC 音频头低 4 位推断 AAC-LC 采样率与声道数（仅在 ASC 缺失时兜底）。
fn fallback_config(header: u8) -> Option<(u32, u8)> {
    let rate = match (header >> 2) & 0x03 {
        0 => 5512,
        1 => 11025,
        2 => 22050,
        _ => 44100,
    };
    if rate == 5512 {
        return None;
    }
    let channels = if header & 0x01 == 0 { 1 } else { 2 };
    Some((rate, channels))
}

fn flv_aac_header(sample_rate: u32, channels: usize) -> u8 {
    // FLV SoundRate：0=5.5k、1=11k、2=22k、3=44k（44.1k/48k 都落 3）。
    let rate_bits = if sample_rate <= 8000 {
        0
    } else if sample_rate <= 12000 {
        1
    } else if sample_rate <= 24000 {
        2
    } else {
        3
    };
    let channels_bit = if channels >= 2 { 1 } else { 0 };
    (AAC_SOUND_FORMAT << 4) | (rate_bits << 2) | 0x02 | channels_bit
}
