//! RTMP 地址解析：把「一个播放地址」拆成 RTMP 协议要的 app / stream key。
//!
//! `rtmp://host[:port]/app/stream?token=…` —— 应用名只取第一段，剩下的全是流名，
//! 查询串并入流名（绝大多数服务端按「流名 + 参数」校验 token）。

/// RTMP 默认端口
pub const DEFAULT_PORT: u16 = 1935;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
    /// 应用名：`rtmp://host/live/stream` 里的 `live`
    pub app: String,
    /// 流名（含查询串）：`stream?token=…`
    pub stream_key: String,
    /// `connect` 命令里的 tcUrl
    pub tc_url: String,
}

impl Target {
    /// 日志用：主机 + 端口（不带流名里的 token）
    pub fn authority(&self) -> String {
        if self.port == DEFAULT_PORT {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

pub fn parse(url: &str) -> Result<Target, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("rtmp://") {
        &trimmed["rtmp://".len()..]
    } else if lower.starts_with("rtmps://") {
        // 加密 RTMP 需要 TLS 握手，协议层完全不同，不做半吊子支持
        return Err("暂不支持 rtmps 加密直播流".to_string());
    } else {
        return Err(format!("不是 RTMP 地址: {url}"));
    };

    // 查询串归到流名，主机与路径里都不会出现 `?`
    let (rest, query) = match rest.split_once('?') {
        Some((head, query)) => (head, Some(query)),
        None => (rest, None),
    };
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, path),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err(format!("RTMP 地址缺少主机名: {url}"));
    }
    if authority.contains('@') {
        return Err("RTMP 地址不支持用户名/密码".to_string());
    }
    let (host, port) = split_authority(authority)?;

    let (app, stream) = match path.split_once('/') {
        Some((app, stream)) => (app, stream),
        None => (path, ""),
    };
    if app.is_empty() {
        return Err(format!("RTMP 地址缺少应用名: {url}"));
    }
    let stream = stream.trim_end_matches('/');
    if stream.is_empty() {
        return Err(format!("RTMP 地址缺少流名: {url}"));
    }
    let stream_key = match query {
        Some(query) if !query.is_empty() => format!("{stream}?{query}"),
        _ => stream.to_string(),
    };
    let tc_url = if port == DEFAULT_PORT {
        format!("rtmp://{host}/{app}")
    } else {
        format!("rtmp://{host}:{port}/{app}")
    };

    Ok(Target {
        host,
        port,
        app: app.to_string(),
        stream_key,
        tc_url,
    })
}

/// `host`、`host:port`、`[::1]`、`[::1]:1935`
fn split_authority(authority: &str) -> Result<(String, u16), String> {
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let Some((host, tail)) = rest.split_once(']') else {
            return Err(format!("RTMP 地址里的 IPv6 主机名不完整: {authority}"));
        };
        let port = tail.strip_prefix(':').unwrap_or("");
        (format!("[{host}]"), port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), port),
            None => (authority.to_string(), ""),
        }
    };
    if host.trim_matches(['[', ']']).is_empty() {
        return Err(format!("RTMP 地址缺少主机名: {authority}"));
    }
    if port.is_empty() {
        return Ok((host, DEFAULT_PORT));
    }
    let port = port
        .parse::<u16>()
        .map_err(|_| format!("RTMP 端口无效: {port}"))?;
    if port == 0 {
        return Err("RTMP 端口不能为 0".to_string());
    }
    Ok((host, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_url() {
        let target = parse("rtmp://idol.tv.48.cn/live/12345").unwrap();
        assert_eq!(target.host, "idol.tv.48.cn");
        assert_eq!(target.port, DEFAULT_PORT);
        assert_eq!(target.app, "live");
        assert_eq!(target.stream_key, "12345");
        assert_eq!(target.tc_url, "rtmp://idol.tv.48.cn/live");
    }

    #[test]
    fn keeps_query_in_stream_key() {
        let target = parse("rtmp://a.48.cn/live/abc?token=x&t=1").unwrap();
        assert_eq!(target.app, "live");
        assert_eq!(target.stream_key, "abc?token=x&t=1");
        assert_eq!(target.tc_url, "rtmp://a.48.cn/live");
    }

    #[test]
    fn stream_key_may_have_slashes() {
        let target = parse("rtmp://a.48.cn/live/sub/dir/abc").unwrap();
        assert_eq!(target.app, "live");
        assert_eq!(target.stream_key, "sub/dir/abc");
    }

    #[test]
    fn honours_custom_port_and_ipv6() {
        let target = parse("rtmp://a.48.cn:1936/live/x").unwrap();
        assert_eq!(target.port, 1936);
        assert_eq!(target.tc_url, "rtmp://a.48.cn:1936/live");
        assert_eq!(target.authority(), "a.48.cn:1936");

        let target = parse("rtmp://[::1]:1940/live/x").unwrap();
        assert_eq!(target.host, "[::1]");
        assert_eq!(target.port, 1940);
    }

    #[test]
    fn rejects_what_it_cannot_play() {
        assert!(parse("rtmps://a.48.cn/live/x").is_err());
        assert!(parse("rtmp://a.48.cn/live/").is_err());
        assert!(parse("rtmp://a.48.cn/").is_err());
        assert!(parse("rtmp://a.48.cn").is_err());
        assert!(parse("rtmp:///live/x").is_err());
        assert!(parse("rtmp://a.48.cn:0/live/x").is_err());
        assert!(parse("rtmp://a.48.cn:abc/live/x").is_err());
        assert!(parse("http://a.48.cn/live/x").is_err());
    }
}
