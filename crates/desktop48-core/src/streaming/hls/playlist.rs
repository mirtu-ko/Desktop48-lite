//! HLS 媒体播放列表（`#EXTM3U`）解析。
//!
//! 只覆盖「回放下载」需要的子集：**明文 TS 分片**的媒体播放列表。
//! 遇到加密 / fMP4 / 字节范围分片 / 多码率主列表一律返回错误——这些情况必须回落到
//! 外部 ffmpeg，静默降级只会产出一个「看着下完了、实际打不开」的文件。

/// 一个分片。
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    /// 已解析成绝对地址（播放列表里经常是 `/fragments/...` 这种站内绝对路径）
    pub uri: String,
    pub duration: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Playlist {
    pub segments: Vec<Segment>,
    /// `#EXT-X-TARGETDURATION`，缺省时按最长分片估算
    pub target_duration: f64,
    /// 是否以 `#EXT-X-ENDLIST` 收尾：直播列表没有它，不能当下载源
    pub ended: bool,
}

impl Playlist {
    /// 分片时长之和（秒）。进度条的总长用它，比字节数更稳（分片大小不均）。
    pub fn total_duration(&self) -> f64 {
        self.segments.iter().map(|segment| segment.duration).sum()
    }
}

/// 解析播放列表。`base_url` 是播放列表自身的地址，用来补全相对 / 站内绝对 URI。
pub fn parse(base_url: &str, text: &str) -> Result<Playlist, String> {
    let text = text.trim_start_matches('\u{feff}');
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err("不是有效的 HLS 播放列表（缺少 #EXTM3U）".to_string());
    }

    let mut segments: Vec<Segment> = Vec::new();
    let mut target_duration: Option<f64> = None;
    let mut ended = false;
    let mut pending_duration: Option<f64> = None;

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(tag) = line.strip_prefix('#') {
            let (name, value) = match tag.split_once(':') {
                Some((name, value)) => (name, Some(value)),
                None => (tag, None),
            };
            match name {
                "EXTM3U" => {}
                "EXTINF" => {
                    // `#EXTINF:<duration>,<title>`；部分站点会写 `#EXTINF:5.85,`
                    let value = value.ok_or_else(|| "EXTINF 缺少时长".to_string())?;
                    let duration = value.split(',').next().unwrap_or_default().trim();
                    let duration = duration
                        .parse::<f64>()
                        .map_err(|_| format!("EXTINF 时长无法解析: {value}"))?;
                    pending_duration = Some(duration);
                }
                "EXT-X-TARGETDURATION" => {
                    target_duration = value.and_then(|value| value.trim().parse::<f64>().ok());
                }
                "EXT-X-ENDLIST" => ended = true,
                "EXT-X-KEY" => {
                    let method = attribute(value.unwrap_or_default(), "METHOD")
                        .unwrap_or_else(|| "UNKNOWN".to_string());
                    if method.eq_ignore_ascii_case("NONE") {
                        continue;
                    }
                    return Err(format!("回放已加密（{method}），当前内置下载不支持"));
                }
                "EXT-X-MAP" => {
                    return Err("回放为 fMP4 分片，当前内置下载不支持".to_string());
                }
                "EXT-X-BYTERANGE" => {
                    return Err("回放使用字节范围分片，当前内置下载不支持".to_string());
                }
                "EXT-X-STREAM-INF" => {
                    return Err("这是多码率主列表，不是可直接下载的媒体列表".to_string());
                }
                "EXT-X-MEDIA" => {
                    return Err("回放带独立音轨（EXT-X-MEDIA），内置下载不支持".to_string());
                }
                // 其余标签（版本 / 序列号 / 不连续标记 / 独立分片…）下载时无需处理：
                // DISCONTINUITY 只在首次出现时才有意义，而我们按时间戳串时间轴
                _ => {}
            }
            continue;
        }

        // 分片 URI
        let duration = pending_duration.take().unwrap_or(0.0);
        let uri = resolve_url(base_url, line)?;
        if !crate::net::is_allowed_http_url(&uri) {
            return Err(format!("分片地址不在允许范围内: {uri}"));
        }
        segments.push(Segment { uri, duration });
    }

    if segments.is_empty() {
        return Err("播放列表里没有分片".to_string());
    }
    if pending_duration.is_some() {
        return Err("播放列表结尾有不完整的分片（有 EXTINF 但没有地址）".to_string());
    }
    let target_duration = target_duration.unwrap_or_else(|| {
        segments
            .iter()
            .map(|segment| segment.duration)
            .fold(0.0_f64, f64::max)
    });
    Ok(Playlist {
        segments,
        target_duration,
        ended,
    })
}

/// 取 `KEY=VALUE` 形式的属性值（HLS 属性列表用逗号分隔，值可能带引号）。
fn attribute(list: &str, key: &str) -> Option<String> {
    for item in list.split(',') {
        let (name, value) = item.split_once('=')?;
        if name.trim() == key {
            return Some(value.trim().trim_matches('"').to_string());
        }
    }
    None
}

/// 把分片 URI 补成绝对地址。
///
/// 不支持 `Url::join` 的目录语义：本项目的回放列表里是 `/fragments/...` 这种**站内绝对路径**，
/// 按 RFC 3986 它属于「绝对路径引用」，join 也能拼对；但递归 join 遇到 `?query` 时行为不符合
/// 站点预期，所以这里按三种形态显式处理，出问题容易定位。
fn resolve_url(base_url: &str, uri: &str) -> Result<String, String> {
    if uri.starts_with("http://") || uri.starts_with("https://") {
        return Ok(uri.to_string());
    }
    if uri.starts_with("//") {
        let scheme = base_url
            .split_once("://")
            .map(|(scheme, _)| scheme)
            .unwrap_or("https");
        return Ok(format!("{scheme}:{uri}"));
    }
    let base = reqwest::Url::parse(base_url).map_err(|err| format!("播放列表地址无效: {err}"))?;
    if uri.starts_with('/') {
        return Ok(format!("{}://{}{uri}", base.scheme(), base.authority()));
    }
    // 相对地址：拼到播放列表所在目录
    let path = base.path();
    let dir = match path.rfind('/') {
        Some(index) => &path[..=index],
        None => "/",
    };
    Ok(format!(
        "{}://{}{dir}{uri}",
        base.scheme(),
        base.authority()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://live.48.cn/fragments/abc/index.m3u8?token=1";

    #[test]
    fn parses_segments_with_absolute_paths() {
        let text = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n\
                    #EXT-X-MEDIA-SEQUENCE:0\n\
                    #EXTINF:5.85,\n/fragments/abc/1001.ts\n\
                    #EXTINF:5.85,\n/fragments/abc/1002.ts\n#EXT-X-ENDLIST\n";
        let playlist = parse(BASE, text).expect("解析失败");
        assert!(playlist.ended);
        assert_eq!(playlist.segments.len(), 2);
        assert_eq!(
            playlist.segments[0].uri,
            "https://live.48.cn/fragments/abc/1001.ts"
        );
        assert!((playlist.total_duration() - 11.7).abs() < 1e-9);
        assert_eq!(playlist.target_duration, 10.0);
    }

    #[test]
    fn resolves_relative_and_absolute_uris() {
        assert_eq!(
            resolve_url(BASE, "1001.ts").unwrap(),
            "https://live.48.cn/fragments/abc/1001.ts"
        );
        assert_eq!(
            resolve_url(BASE, "https://cdn.example.com/a.ts").unwrap(),
            "https://cdn.example.com/a.ts"
        );
        assert_eq!(
            resolve_url(BASE, "//cdn.example.com/a.ts").unwrap(),
            "https://cdn.example.com/a.ts"
        );
    }

    #[test]
    fn handles_discontinuity_after_first_segment() {
        // 首片之前的不连续标记无害：它表示「从这里换码流」，第一片本来就是时间轴起点
        let text = "#EXTM3U\n#EXT-X-DISCONTINUITY\n#EXTINF:5.85,\n/fragments/a/1.ts\n";
        let playlist = parse(BASE, text).unwrap();
        assert_eq!(playlist.segments.len(), 1);
        assert!(!playlist.ended, "没有 ENDLIST 的列表是直播列表");
    }

    #[test]
    fn rejects_encrypted_fmp4_and_byterange() {
        let key = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:1,\n/a.ts\n";
        assert!(parse(BASE, key).unwrap_err().contains("加密"));

        let map = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:1,\n/a.m4s\n";
        assert!(parse(BASE, map).unwrap_err().contains("fMP4"));

        let range = "#EXTM3U\n#EXT-X-BYTERANGE:1000@0\n#EXTINF:1,\n/a.ts\n";
        assert!(parse(BASE, range).unwrap_err().contains("字节范围"));

        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/a.m3u8\n";
        assert!(parse(BASE, master).unwrap_err().contains("主列表"));
    }

    #[test]
    fn rejects_foreign_host_segments() {
        let text = "#EXTM3U\n#EXTINF:1,\nhttps://example.com/a.ts\n";
        assert!(parse(BASE, text).unwrap_err().contains("不在允许范围内"));
    }

    #[test]
    fn key_none_is_not_encryption() {
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\n/a.ts\n";
        assert_eq!(parse(BASE, text).unwrap().segments.len(), 1);
    }

    #[test]
    fn rejects_plain_text() {
        assert!(parse(BASE, "<html>404</html>").is_err());
    }
}
