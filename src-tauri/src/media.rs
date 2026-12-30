//! 本地 HTTP-FLV 直播转流服务（对照 Electron `src/main/stream.ts` + `http-server.ts`）。
//!
//! 渲染层不直接接触 RTMP：`createLiveStream` 只登记 `liveId → rtmpUrl` 并返回本地地址，
//! 播放器 GET 本地地址时才由内置 RTMP 客户端（`crate::rtmp`）拉流并封装为 `video/x-flv` 输出。
//! 这样既能让 WebView 播放直播，也把拉流生命周期收在主进程里。
//!
//! 行为约定：
//! - 只监听 `127.0.0.1`，端口由系统分配（`bind :0`），不抢占固定 8080–8090；
//! - 播放路径带 per-session token：只有拿到 `createLiveStream` 返回值的一方才能触发拉流；
//! - Origin 白名单只放 Tauri WebView 与开发服务器；
//! - 每个播放请求一条拉流任务，客户端断开 / 10 秒无数据即结束响应并取消拉流；
//! - **首帧门控**：拿到第一块数据才发 200，上游拒连 / 未开播时回 502、迟迟不来回 504；
//! - `stopLiveStream` 立即撤销会话并中止所有在途拉流。

use std::collections::HashMap;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use bytes::Bytes;
use serde::Serialize;
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tokio_stream::wrappers::ReceiverStream;

use crate::app_log::perf_log;
use crate::net;

pub const SERVER_HOST: &str = "127.0.0.1";
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
/// 等首帧的上限：必须大于单个候选的请求超时（10s），否则首候选还在等响应时就被
/// 门控取消，既来不及切下一个候选，也走不到失败清理缓存。
#[cfg(not(test))]
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(25);
#[cfg(test)]
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(2);
/// 单场直播最多并发几条拉流：播放器重连时新旧连接可能短暂并存，
/// 留一点余量，防止本机循环 GET 把会话打满。
const MAX_STREAMS_PER_SESSION: usize = 3;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveStreamSession {
    pub url: String,
    /// B 站会话的本地 HLS 兜底地址（FLV 候选全挂时由前端切换）；48 源不返回该字段
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hls_url: Option<String>,
    pub live_id: String,
    /// B 站流实际画质（服务端可能降级）；48 源不返回该字段
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qn: Option<u32>,
    /// B 站当前可选画质档位（按 qn 降序）；48 源不返回该字段
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qualities: Option<Vec<crate::bilibili_live::BilibiliLiveQuality>>,
    /// 当前身份实际可用的最高 qn（超出档位置灰）；48 源不返回该字段
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_max_qn: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamKind {
    Rtmp,
    BilibiliFlv,
}

#[derive(Debug, Clone, Default)]
struct StreamExtras {
    qn: Option<u32>,
    qualities: Option<Vec<crate::bilibili_live::BilibiliLiveQuality>>,
    available_max_qn: Option<u32>,
    candidates: Vec<String>,
    fallback_candidates: Vec<String>,
    room_id: u64,
    referer: String,
}

#[derive(Debug, Clone)]
struct Session {
    input_url: String,
    /// 每次 `create_session` 重新生成；旧 token 立即失效（含在途连接的重连）。
    token: String,
    kind: StreamKind,
    candidates: Vec<String>,
    fallback_candidates: Vec<String>,
    room_id: u64,
    referer: String,
}

type ActiveEntry = (u64, watch::Sender<bool>);
type ActiveMap = Arc<Mutex<HashMap<String, Vec<ActiveEntry>>>>;

struct Inner {
    sessions: Mutex<HashMap<String, Session>>,
    active: ActiveMap,
    active_seq: AtomicU64,
    port: AtomicU16,
    started: AtomicBool,
    /// B 站缓存清理句柄：由 BridgeContext 在构造后注入（单测可不注入）
    bilibili_live: Mutex<Option<crate::bilibili_live::BilibiliLive>>,
}

impl Inner {
    fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            active: Arc::new(Mutex::new(HashMap::new())),
            active_seq: AtomicU64::new(0),
            port: AtomicU16::new(0),
            started: AtomicBool::new(false),
            bilibili_live: Mutex::new(None),
        }
    }

    fn register_active(&self, live_id: &str, sender: watch::Sender<bool>) -> u64 {
        let id = self.active_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(live_id.to_string())
            .or_default()
            .push((id, sender));
        id
    }

    fn unregister_active(&self, live_id: &str, id: u64) {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entries) = active.get_mut(live_id) {
            entries.retain(|(entry_id, _)| *entry_id != id);
            if entries.is_empty() {
                active.remove(live_id);
            }
        }
    }

    fn cancel_active(&self, live_id: &str) {
        let senders = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(live_id)
            .cloned()
            .unwrap_or_default();
        for (_, sender) in senders {
            let _ = sender.send(true);
        }
    }

    /// 该会话是否还能再起一条拉流。
    fn has_capacity(&self, live_id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(live_id)
            .map(|entries| entries.len() < MAX_STREAMS_PER_SESSION)
            .unwrap_or(true)
    }
}

/// 一个进程一份。`start()` 在 App setup 调用；探针可显式启动，单测默认不监听端口。
#[derive(Clone)]
pub struct MediaServer {
    inner: Arc<Inner>,
}

impl Default for MediaServer {
    fn default() -> Self {
        Self::new()
    }
}

impl MediaServer {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner::new()),
        }
    }

    /// 注入 B 站缓存句柄：拉流失败时清理 playurl 缓存，供下次重试重新解析。
    pub fn set_bilibili_live(&self, live: crate::bilibili_live::BilibiliLive) {
        if let Ok(mut guard) = self.inner.bilibili_live.lock() {
            *guard = Some(live);
        }
    }

    pub fn port(&self) -> u16 {
        self.inner.port.load(Ordering::SeqCst)
    }

    pub fn is_available(&self) -> bool {
        self.port() != 0
    }

    /// 绑定 `127.0.0.1:0`（系统分配端口）并启动 axum。重复调用直接返回当前端口。
    ///
    /// 以前固定 8080–8090 逐个尝试：端口被别的应用占满就整场直播不可用，
    /// 而且那个端口号会暴露给本机任何进程（它们可以直接往
    /// `127.0.0.1:8080/live/<liveId>.flv` 发请求，误伤和探测都无门槛）。
    /// 现在端口随机、路径带 token，两者都拿到才算授权。
    pub fn start(&self) -> Result<u16, String> {
        if self.is_available() {
            return Ok(self.port());
        }
        if self
            .inner
            .started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("本地流媒体服务正在启动中".to_string());
        }

        let listener = match TcpListener::bind((SERVER_HOST, 0)) {
            Ok(listener) => listener,
            Err(err) => {
                self.inner.started.store(false, Ordering::SeqCst);
                return Err(format!("本地流媒体服务启动失败: {err}"));
            }
        };
        let port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(err) => {
                self.inner.started.store(false, Ordering::SeqCst);
                return Err(format!("本地流媒体服务启动失败: {err}"));
            }
        };
        if let Err(err) = listener.set_nonblocking(true) {
            self.inner.started.store(false, Ordering::SeqCst);
            return Err(format!("本地流媒体服务启动失败: {err}"));
        }

        let inner = self.inner.clone();
        tauri::async_runtime::spawn(async move {
            let listener = match tokio::net::TcpListener::from_std(listener) {
                Ok(listener) => listener,
                Err(err) => {
                    eprintln!("[media] 接管监听端口失败: {err}");
                    return;
                }
            };
            let app = router(inner);
            if let Err(err) = axum::serve(listener, app).await {
                eprintln!("[media] 服务退出: {err}");
            }
        });

        self.inner.port.store(port, Ordering::SeqCst);
        eprintln!("[media] 本地流媒体服务器监听 {SERVER_HOST}:{port}");
        Ok(port)
    }

    /// 登记或复用直播会话；真正拉流由播放器 GET 时触发。
    ///
    /// 输入地址变化、或同一地址被重新登记时都会换发新 token：旧播放地址（含在途连接的重连）
    /// 立即失效，避免「已经切场了，旧页面还能把旧流拉起来」。
    pub fn create_session(
        &self,
        live_id: &str,
        input_url: &str,
    ) -> Result<LiveStreamSession, String> {
        if !net::is_allowed_stream_url(input_url) {
            return Err(format!("直播流地址不在允许范围内: {input_url}"));
        }
        if !crate::rtmp::is_rtmp_url(input_url) {
            return Err(format!("仅支持 RTMP 直播流: {input_url}"));
        }
        self.register_session(
            live_id,
            input_url,
            StreamKind::Rtmp,
            StreamExtras::default(),
        )
    }

    /// 登记 B 站直播会话：上游是 HTTP-FLV（bilivideo.com CDN），本机服务器原样转发 FLV 字节。
    /// 所有候选域名都要通过白名单；Cookie 只用于主进程 API 解析，不进 CDN 请求与渲染层。
    pub fn create_bilibili_session(
        &self,
        live_id: &str,
        stream: &crate::bilibili_live::BilibiliLiveStream,
    ) -> Result<LiveStreamSession, String> {
        if live_id.is_empty() {
            return Err("无效的直播标识".to_string());
        }
        let raw_candidates = if stream.candidates.is_empty() {
            vec![stream.url.clone()]
        } else {
            stream.candidates.clone()
        };
        let mut candidates: Vec<String> = Vec::new();
        for candidate in raw_candidates {
            if candidate.is_empty() || candidates.contains(&candidate) {
                continue;
            }
            if !net::is_allowed_bilibili_media_url(&candidate) {
                return Err("B 站直播流地址不在允许范围内".to_string());
            }
            candidates.push(candidate);
        }
        let Some(input_url) = candidates.first().cloned() else {
            return Err("未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）".to_string());
        };
        // HTTP-HLS(ts/avc) 兜底候选：只接受白名单内地址，非法项直接跳过，不影响 FLV 主链路
        let mut fallback_candidates: Vec<String> = Vec::new();
        for candidate in &stream.fallback_candidates {
            if candidate.is_empty()
                || candidates.contains(candidate)
                || fallback_candidates.contains(candidate)
                || !net::is_allowed_bilibili_media_url(candidate)
            {
                continue;
            }
            fallback_candidates.push(candidate.clone());
        }
        let referer = if stream.referer.is_empty() {
            "https://live.bilibili.com/".to_string()
        } else {
            stream.referer.clone()
        };
        let qualities = if stream.qualities.is_empty() {
            vec![crate::bilibili_live::BilibiliLiveQuality {
                qn: stream.qn,
                label: crate::bilibili_live::format_bilibili_qn_label(stream.qn),
            }]
        } else {
            stream.qualities.clone()
        };
        self.register_session(
            live_id,
            &input_url,
            StreamKind::BilibiliFlv,
            StreamExtras {
                qn: Some(stream.qn),
                qualities: Some(qualities),
                available_max_qn: stream.available_max_qn,
                candidates,
                fallback_candidates,
                room_id: stream.room_id,
                referer,
            },
        )
    }

    fn register_session(
        &self,
        live_id: &str,
        input_url: &str,
        kind: StreamKind,
        extras: StreamExtras,
    ) -> Result<LiveStreamSession, String> {
        if !self.is_available() {
            return Err("本地流媒体服务尚未启动，无法播放直播".to_string());
        }
        let safe_id = safe_live_id(live_id);
        let token = new_session_token();
        let mut sessions = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let changed = match sessions.get(&safe_id) {
            Some(session) => {
                session.input_url != input_url
                    || session.kind != kind
                    || session.candidates != extras.candidates
                    || session.fallback_candidates != extras.fallback_candidates
                    || session.room_id != extras.room_id
                    || session.referer != extras.referer
            }
            None => true,
        };
        if changed {
            drop(sessions);
            self.inner.cancel_active(&safe_id);
            sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        sessions.insert(
            safe_id.clone(),
            Session {
                input_url: input_url.to_string(),
                token: token.clone(),
                kind,
                candidates: extras.candidates,
                fallback_candidates: extras.fallback_candidates.clone(),
                room_id: extras.room_id,
                referer: extras.referer,
            },
        );
        drop(sessions);

        let hls_url = if extras.fallback_candidates.is_empty() {
            None
        } else {
            Some(format!(
                "http://{SERVER_HOST}:{}/live/{token}/{safe_id}.m3u8",
                self.port()
            ))
        };
        Ok(LiveStreamSession {
            url: format!(
                "http://{SERVER_HOST}:{}/live/{token}/{safe_id}.flv",
                self.port()
            ),
            hls_url,
            live_id: live_id.to_string(),
            qn: extras.qn,
            qualities: extras.qualities,
            available_max_qn: extras.available_max_qn,
        })
    }

    pub fn stop_session(&self, live_id: &str) {
        let safe_id = safe_live_id(live_id);
        let had_session = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&safe_id)
            .is_some();
        self.inner.cancel_active(&safe_id);
        if had_session {
            eprintln!("[media] 已移除直播会话: {live_id}");
        }
    }

    /// 应用退出前清理所有会话与在途拉流。
    pub fn cleanup(&self) {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        let ids: Vec<String> = self
            .inner
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .keys()
            .cloned()
            .collect();
        for id in ids {
            self.inner.cancel_active(&id);
        }
    }
}

/// 每条会话的路径令牌：16 字节随机数转 hex，既不可猜也不含路径分隔符。
fn new_session_token() -> String {
    let bytes: [u8; 16] = rand::random();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 定长比较：不因前缀相同而提前返回（路径里的 token 本来就是公开随机数，
/// 这里只是不给计时侧信道留口子，成本可以忽略）。
fn token_matches(expected: &str, candidate: &str) -> bool {
    if expected.len() != candidate.len() {
        return false;
    }
    expected
        .bytes()
        .zip(candidate.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

pub fn safe_live_id(live_id: &str) -> String {
    let safe: String = live_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        "live".to_string()
    } else {
        safe
    }
}

fn router(inner: Arc<Inner>) -> Router {
    Router::new()
        .route("/live/{token}/{file}", get(live_stream).options(preflight))
        .fallback(not_found)
        .with_state(inner)
}

fn allowed_origin(origin: &str) -> bool {
    // 放行 Tauri / Vite(1420) / file://；拒绝 "null" 以防本地沙箱页面跨源访问。
    origin.starts_with("file://")
        || origin == "tauri://localhost"
        || origin == "http://tauri.localhost"
        || origin == "https://tauri.localhost"
        || origin == "http://localhost:1420"
        || origin == "http://127.0.0.1:1420"
}

/// 本地服务只服务 Tauri WebView / 开发服务器。
/// 缺 Origin 的请求（curl、任意本机进程）一律拒绝：地址虽然只绑 127.0.0.1，
/// 但把「本机能访问」当成授权会把服务变成任意进程可用的 RTMP 代理。
fn require_webview_origin(headers: &HeaderMap) -> Result<&str, &'static str> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .ok_or("Forbidden origin: missing Origin header")?;
    if !allowed_origin(origin) {
        return Err("Forbidden origin");
    }
    Ok(origin)
}

fn apply_cors(mut response: Response, origin: Option<&str>) -> Response {
    if let Some(origin) = origin {
        let headers = response.headers_mut();
        if let Ok(value) = HeaderValue::from_str(origin) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Range"),
        );
    }
    response
}

fn no_cache_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate"),
    );
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(header::EXPIRES, HeaderValue::from_static("0"));
}

fn error_response(status: StatusCode, message: &str, origin: Option<&str>) -> Response {
    let mut response = (status, message.to_string()).into_response();
    no_cache_headers(response.headers_mut());
    if status != StatusCode::OK {
        // 文本错误体用 text/plain，避免浏览器按 FLV 解析。
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
    }
    apply_cors(response, origin)
}

async fn preflight(headers: HeaderMap) -> Response {
    let origin = match require_webview_origin(&headers) {
        Ok(origin) => origin,
        Err(message) => return error_response(StatusCode::FORBIDDEN, message, None),
    };
    let mut response = apply_cors(StatusCode::NO_CONTENT.into_response(), Some(origin));
    response.headers_mut().insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    response
}

async fn not_found(headers: HeaderMap) -> Response {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if let Some(origin) = origin
        && !allowed_origin(origin)
    {
        return error_response(StatusCode::FORBIDDEN, "Forbidden origin", None);
    }
    error_response(StatusCode::NOT_FOUND, "File not found", origin)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LiveFileKind {
    Flv,
    HlsPlaylist,
    HlsSegment,
}

async fn live_stream(
    State(inner): State<Arc<Inner>>,
    AxumPath((token, file)): AxumPath<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    let origin = match require_webview_origin(&headers) {
        Ok(origin) => Some(origin),
        Err(message) => return error_response(StatusCode::FORBIDDEN, message, None),
    };

    let (live_id, file_kind) = if let Some(id) = file.strip_suffix(".flv") {
        (id, LiveFileKind::Flv)
    } else if let Some(id) = file.strip_suffix(".m3u8") {
        (id, LiveFileKind::HlsPlaylist)
    } else if let Some(id) = file.strip_suffix(".ts") {
        (id, LiveFileKind::HlsSegment)
    } else {
        return error_response(StatusCode::NOT_FOUND, "File not found", origin);
    };
    if live_id.is_empty() {
        return error_response(StatusCode::NOT_FOUND, "File not found", origin);
    }

    // 会话 + token 必须在同一把锁里取：否则 stop / 重新登记后仍可能拿到旧会话。
    let session = {
        let sessions = inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sessions
            .get(live_id)
            .filter(|session| token_matches(&session.token, &token))
            .cloned()
    };
    // token 不匹配与「会话不存在」返回同一状态：不给本机进程留下「这个 liveId 存在」的信号。
    let Some(session) = session else {
        return error_response(
            StatusCode::NOT_FOUND,
            &format!("直播流不存在: {live_id}"),
            origin,
        );
    };

    match file_kind {
        LiveFileKind::HlsPlaylist => {
            return serve_hls_playlist(
                &inner,
                &session,
                live_id,
                query.get("u").map(String::as_str),
                origin,
                method,
            )
            .await;
        }
        LiveFileKind::HlsSegment => {
            let Some(upstream) = query.get("u").map(String::as_str) else {
                return error_response(StatusCode::BAD_REQUEST, "缺少 HLS 分片地址", origin);
            };
            return serve_hls_segment(&inner, &session, upstream, origin, method).await;
        }
        LiveFileKind::Flv => {}
    }

    // HEAD 不触发拉流：探测可用性不应产生拉流会话。
    if method == Method::HEAD {
        let mut response = StatusCode::OK.into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("video/x-flv"),
        );
        no_cache_headers(response.headers_mut());
        return apply_cors(response, origin);
    }

    if !inner.has_capacity(live_id) {
        return error_response(
            StatusCode::TOO_MANY_REQUESTS,
            &format!("同一场直播的并发拉流已达上限（{MAX_STREAMS_PER_SESSION}）"),
            origin,
        );
    }

    let request_started = Instant::now();
    eprintln!(
        "[media] 收到播放请求: /live/{live_id}.flv origin={}",
        origin.unwrap_or("-")
    );

    let (cancel_tx, cancel_rx) = watch::channel(false);
    let mut wait_cancel = cancel_rx.clone();
    let active_id = inner.register_active(live_id, cancel_tx.clone());
    // 首帧门控期间若客户端提前断开，drop 时立即取消拉流。
    let mut cancel_guard = CancelOnDrop {
        sender: cancel_tx.clone(),
        armed: true,
    };
    let (tx, mut rx) = mpsc::channel::<Result<crate::rtmp::client::Chunk, std::io::Error>>(16);

    if let Err(err) = spawn_native(&inner, live_id, &session, cancel_rx, tx, active_id) {
        inner.unregister_active(live_id, active_id);
        let _ = cancel_tx.send(true);
        eprintln!("[media] 启动拉流失败 ({live_id}): {err}");
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, &err, origin);
    }

    // 首帧门控：拿到第一块数据才发 200。
    // 直接回 200 + 空流的话，上游拒连 / 流已结束时播放器会先当成「流已建立」，
    // 一路走到响应自然结束才报错；这里让失败在响应头阶段就变成真实状态码。
    // 首块数据留在通道里，成功后原样拼到响应体最前面，不多拷一份。
    let first = tokio::select! {
        // 会话被 stop（切场 / 关播放器）：拉流已被取消，没有再等的意义
        _ = wait_cancel.changed() => {
            let _ = cancel_tx.send(true);
            return error_response(StatusCode::BAD_GATEWAY, "直播流已停止", origin);
        }
        first = tokio::time::timeout(FIRST_FRAME_TIMEOUT, rx.recv()) => first,
    };
    match first {
        Ok(Some(Ok(chunk))) => {
            cancel_guard.armed = false;
            let first_byte_ms = request_started.elapsed().as_millis() as u64;
            perf_log(
                "live-stream",
                json!({
                    "event": "first-frame",
                    "liveId": live_id,
                    "firstByteMs": first_byte_ms,
                }),
            );
            // 播放只吃字节：首块里的 elapsed 是录制才要的东西，这里直接丢
            let guard = StreamPerfGuard {
                live_id: live_id.to_string(),
                started_at: request_started,
                first_byte_ms,
                bytes_out: 0,
            };
            let stream = futures_util::stream::unfold(
                (Some(chunk.bytes), ReceiverStream::new(rx), guard),
                |(first, mut inner, mut guard)| async move {
                    let next = match first {
                        Some(bytes) => Some(Ok::<Bytes, std::io::Error>(bytes)),
                        None => futures_util::StreamExt::next(&mut inner)
                            .await
                            .map(|item| item.map(|chunk| chunk.bytes)),
                    };
                    match next {
                        Some(item) => {
                            if let Ok(bytes) = &item {
                                guard.bytes_out += bytes.len() as u64;
                            }
                            Some((item, (None, inner, guard)))
                        }
                        None => None,
                    }
                },
            );
            let mut response = Response::new(Body::from_stream(stream));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("video/x-flv"),
            );
            response
                .headers_mut()
                .insert(header::CONNECTION, HeaderValue::from_static("close"));
            no_cache_headers(response.headers_mut());
            apply_cors(response, origin)
        }
        Ok(Some(Err(err))) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("读取直播流失败: {err}"),
            origin,
        ),
        Ok(None) => {
            eprintln!("[media] {live_id} 未产出首帧即结束（上游未开播或推流已中断）");
            error_response(StatusCode::BAD_GATEWAY, "直播流未产出数据", origin)
        }
        Err(_) => {
            eprintln!(
                "[media] {live_id} 超过 {}ms 未等到首帧，结束响应",
                FIRST_FRAME_TIMEOUT.as_millis()
            );
            let _ = cancel_tx.send(true);
            // 门控超时属于拉流失败而非用户主动停止：清掉 playurl 缓存，
            // 避免下一次重试在 30s 强制冷却内继续拿到同一份坏候选。
            if matches!(session.kind, StreamKind::BilibiliFlv) {
                clear_bilibili_stream_cache(&inner, session.room_id);
            }
            error_response(StatusCode::GATEWAY_TIMEOUT, "等待直播流超时", origin)
        }
    }
}

/// 响应流结束 / 客户端断开时输出一行播放性能汇总。
struct StreamPerfGuard {
    live_id: String,
    started_at: Instant,
    first_byte_ms: u64,
    bytes_out: u64,
}

impl Drop for StreamPerfGuard {
    fn drop(&mut self) {
        let duration_ms = self.started_at.elapsed().as_millis() as u64;
        perf_log(
            "live-stream",
            json!({
                "event": "closed",
                "liveId": self.live_id,
                "durationMs": duration_ms,
                "firstByteMs": self.first_byte_ms,
                "bytesOut": self.bytes_out,
                "avgKbps": (self.bytes_out * 8).checked_div(duration_ms).unwrap_or(0),
                "hasReceivedData": self.bytes_out > 0,
            }),
        );
    }
}

/// 首帧门控期间若客户端提前断开，drop 时立即取消并结束上游。
struct CancelOnDrop {
    sender: watch::Sender<bool>,
    armed: bool,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.sender.send(true);
        }
    }
}

const BILIBILI_HLS_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn encode_query_value(value: &str) -> String {
    let mut url = reqwest::Url::parse("http://local/").expect("valid base url");
    url.query_pairs_mut().append_pair("u", value);
    // 必须取 query() 的原始（已编码）字符串；query_pairs() 会重新解码，
    // 导致上游 URL 里的 ?a=1&b=2 在本地查询串里变成未编码的 &，被 Axum 拆成独立参数。
    url.query()
        .and_then(|query| query.strip_prefix("u="))
        .unwrap_or_default()
        .to_string()
}

fn hls_url_kind(upstream: &str) -> Option<&'static str> {
    let path = reqwest::Url::parse(upstream)
        .ok()?
        .path()
        .to_ascii_lowercase();
    if path.ends_with(".m3u8") {
        Some("m3u8")
    } else if path.ends_with(".ts") {
        Some("ts")
    } else {
        None
    }
}

fn local_hls_url(token: &str, live_id: &str, port: u16, upstream: &str) -> String {
    let suffix = hls_url_kind(upstream).unwrap_or("ts");
    format!(
        "http://{SERVER_HOST}:{port}/live/{token}/{live_id}.{suffix}?u={}",
        encode_query_value(upstream)
    )
}

fn clear_bilibili_stream_cache(inner: &Arc<Inner>, room_id: u64) {
    let live = inner
        .bilibili_live
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(live) = live {
        live.clear_stream_cache(Some(room_id));
    }
}

fn rewrite_uri_attributes(
    line: &str,
    base: &reqwest::Url,
    token: &str,
    live_id: &str,
    port: u16,
) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = line;
    while let Some(index) = rest.find("URI=\"") {
        out.push_str(&rest[..index + 5]);
        let after = &rest[index + 5..];
        let Some(end) = after.find('"') else {
            out.push_str(after);
            rest = "";
            break;
        };
        let uri = &after[..end];
        let resolved = base
            .join(uri)
            .map_err(|_| "B 站 HLS 播放列表地址无效".to_string())?;
        if !net::is_allowed_bilibili_media_url(resolved.as_str()) {
            return Err("B 站直播流地址不在允许范围内".to_string());
        }
        // 只代理播放列表/分片；EXT-X-KEY / EXT-X-MAP 等 URI 保留原绝对地址，不能硬改成 .ts
        if hls_url_kind(resolved.as_str()).is_some() {
            out.push_str(&local_hls_url(token, live_id, port, resolved.as_str()));
        } else {
            out.push_str(resolved.as_str());
        }
        out.push('"');
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn rewrite_hls_playlist(
    text: &str,
    base: &reqwest::Url,
    token: &str,
    live_id: &str,
    port: u16,
) -> Result<String, String> {
    let mut out = String::with_capacity(text.len() + 1024);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            out.push_str(&rewrite_uri_attributes(
                trimmed, base, token, live_id, port,
            )?);
        } else {
            let resolved = base
                .join(trimmed)
                .map_err(|_| "B 站 HLS 播放列表地址无效".to_string())?;
            if !net::is_allowed_bilibili_media_url(resolved.as_str()) {
                return Err("B 站直播流地址不在允许范围内".to_string());
            }
            if hls_url_kind(resolved.as_str()).is_some() {
                out.push_str(&local_hls_url(token, live_id, port, resolved.as_str()));
            } else {
                out.push_str(resolved.as_str());
            }
        }
        out.push('\n');
    }
    Ok(out)
}

async fn fetch_hls_playlist(
    client: &reqwest::Client,
    url: &str,
    referer: &str,
) -> Result<(String, reqwest::Url), String> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(10))
        .header(reqwest::header::USER_AGENT, BILIBILI_HLS_USER_AGENT)
        .header(reqwest::header::REFERER, referer)
        .send()
        .await
        .map_err(|err| format!("请求 B 站 HLS 播放列表失败: {err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "B 站 HLS 播放列表返回 HTTP {}",
            response.status().as_u16()
        ));
    }
    let final_url = response.url().clone();
    let text = response
        .text()
        .await
        .map_err(|err| format!("读取 B 站 HLS 播放列表失败: {err}"))?;
    Ok((text, final_url))
}

async fn serve_hls_playlist(
    inner: &Arc<Inner>,
    session: &Session,
    live_id: &str,
    upstream: Option<&str>,
    origin: Option<&str>,
    method: Method,
) -> Response {
    // HEAD 也要先做白名单校验：不能对外宣称一个非法/不存在的上游地址可用。
    if let Some(url) = upstream {
        if !net::is_allowed_bilibili_media_url(url) {
            return error_response(
                StatusCode::FORBIDDEN,
                "B 站直播流地址不在允许范围内",
                origin,
            );
        }
    } else if !session
        .fallback_candidates
        .iter()
        .any(|url| net::is_allowed_bilibili_media_url(url))
    {
        return error_response(
            StatusCode::FORBIDDEN,
            "B 站直播流地址不在允许范围内",
            origin,
        );
    }
    if method == Method::HEAD {
        let mut response = StatusCode::OK.into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        no_cache_headers(response.headers_mut());
        return apply_cors(response, origin);
    }
    let client = match net::new_bilibili_media_client() {
        Ok(client) => client,
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, &err, origin),
    };
    let mut fetched = None;
    let mut last_error = String::from("未获取到 B 站 HLS 播放列表地址");
    let mut candidates: Vec<&str> = Vec::new();
    if let Some(url) = upstream {
        candidates.push(url);
    }
    for url in &session.fallback_candidates {
        let url = url.as_str();
        if !candidates.contains(&url) && net::is_allowed_bilibili_media_url(url) {
            candidates.push(url);
        }
    }
    if candidates.is_empty() {
        return error_response(StatusCode::BAD_GATEWAY, &last_error, origin);
    }
    for url in candidates {
        match fetch_hls_playlist(&client, url, &session.referer).await {
            Ok(value) => {
                fetched = Some(value);
                break;
            }
            Err(err) => last_error = err,
        }
    }
    let Some((text, final_url)) = fetched else {
        clear_bilibili_stream_cache(inner, session.room_id);
        return error_response(StatusCode::BAD_GATEWAY, &last_error, origin);
    };
    let body = match rewrite_hls_playlist(
        &text,
        &final_url,
        &session.token,
        live_id,
        inner.port.load(Ordering::SeqCst),
    ) {
        Ok(body) => body,
        Err(err) => {
            clear_bilibili_stream_cache(inner, session.room_id);
            return error_response(StatusCode::BAD_GATEWAY, &err, origin);
        }
    };
    let mut response = Response::new(Body::from(body));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.apple.mpegurl"),
    );
    no_cache_headers(response.headers_mut());
    apply_cors(response, origin)
}

async fn serve_hls_segment(
    inner: &Arc<Inner>,
    session: &Session,
    upstream: &str,
    origin: Option<&str>,
    method: Method,
) -> Response {
    if !net::is_allowed_bilibili_media_url(upstream) {
        return error_response(
            StatusCode::FORBIDDEN,
            "B 站直播流地址不在允许范围内",
            origin,
        );
    }
    if method == Method::HEAD {
        let mut response = StatusCode::OK.into_response();
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp2t"));
        no_cache_headers(response.headers_mut());
        return apply_cors(response, origin);
    }
    let client = match net::new_bilibili_media_client() {
        Ok(client) => client,
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, &err, origin),
    };
    let request = client
        .get(upstream)
        .header(reqwest::header::USER_AGENT, BILIBILI_HLS_USER_AGENT)
        .header(reqwest::header::REFERER, &session.referer);
    // 超时只约束等响应头；分片 body 可能持续数秒，不能用总超时把正常长分片掐断。
    let response = match tokio::time::timeout(Duration::from_secs(10), request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            clear_bilibili_stream_cache(inner, session.room_id);
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("请求 B 站 HLS 分片失败: {err}"),
                origin,
            );
        }
        Err(_) => {
            clear_bilibili_stream_cache(inner, session.room_id);
            return error_response(StatusCode::BAD_GATEWAY, "请求 B 站 HLS 分片超时", origin);
        }
    };
    if !response.status().is_success() {
        clear_bilibili_stream_cache(inner, session.room_id);
        return error_response(
            StatusCode::BAD_GATEWAY,
            &format!("B 站 HLS 分片返回 HTTP {}", response.status().as_u16()),
            origin,
        );
    }
    let status = response.status();
    let mut resp = Response::new(Body::from_stream(response.bytes_stream()));
    *resp.status_mut() = status;
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp2t"));
    no_cache_headers(resp.headers_mut());
    apply_cors(resp, origin)
}

/// 内置 RTMP 拉流：把 audio/video 消息补上 FLV tag 头推进响应通道；B 站源直接转发 HTTP-FLV 字节。
fn spawn_native(
    inner: &Arc<Inner>,
    live_id: &str,
    session: &Session,
    cancel: watch::Receiver<bool>,
    tx: mpsc::Sender<Result<crate::rtmp::client::Chunk, std::io::Error>>,
    active_id: u64,
) -> Result<(), String> {
    let inner = inner.clone();
    let live_id = live_id.to_string();
    let input_url = session.input_url.clone();
    let kind = session.kind;
    let candidates = session.candidates.clone();
    let referer = session.referer.clone();
    match kind {
        StreamKind::Rtmp => {
            let target = crate::rtmp::parse(&input_url)?;
            tokio::spawn(async move {
                match crate::rtmp::client::play(&target, STREAM_IDLE_TIMEOUT, cancel, tx).await {
                    Ok(()) => eprintln!("[media] {live_id} 内置 RTMP 拉流结束"),
                    Err(err) => eprintln!("[media] {live_id} 内置 RTMP 拉流失败: {err}"),
                }
                inner.unregister_active(&live_id, active_id);
            });
        }
        StreamKind::BilibiliFlv => {
            if candidates.is_empty() {
                return Err("未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）".to_string());
            }
            let room_id = session.room_id;
            let has_fallback = !session.fallback_candidates.is_empty();
            let bilibili_live = inner
                .bilibili_live
                .lock()
                .ok()
                .and_then(|guard| guard.clone());
            let client = net::new_bilibili_media_client()?;
            tokio::spawn(async move {
                match play_bilibili_flv(
                    &client,
                    &candidates,
                    &referer,
                    cancel,
                    tx,
                    room_id,
                    has_fallback,
                    bilibili_live,
                )
                .await
                {
                    Ok(()) => eprintln!("[media] {live_id} B 站 HTTP-FLV 拉流结束"),
                    Err(err) => eprintln!("[media] {live_id} B 站 HTTP-FLV 拉流失败: {err}"),
                }
                inner.unregister_active(&live_id, active_id);
            });
        }
    }
    Ok(())
}

/// 转发 B 站 CDN 的 HTTP-FLV 字节。只带 UA / Referer，不带任何 Cookie；
/// 尚未输出任何字节就失败的候选会按序切换下一个（与 FFmpeg 候选切换语义一致）。
/// 全部候选失败且非主动停止时清理该房间 playurl 缓存，供下次重试重新解析；
/// 但若还有 HLS 兜底候选且 FLV 连首帧都没产出，先保留缓存让 HLS 代理继续使用。
#[allow(clippy::too_many_arguments)]
async fn play_bilibili_flv(
    client: &reqwest::Client,
    candidates: &[String],
    referer: &str,
    cancel: watch::Receiver<bool>,
    tx: mpsc::Sender<Result<crate::rtmp::client::Chunk, std::io::Error>>,
    room_id: u64,
    has_fallback: bool,
    bilibili_live: Option<crate::bilibili_live::BilibiliLive>,
) -> Result<(), String> {
    let (result, had_output) =
        play_bilibili_flv_stream(client, candidates, referer, cancel, tx).await;
    // 已出画后的断流重试会重新解析 FLV，需要清缓存；未出画且存在 HLS 兜底时
    // 由 HLS 代理失败路径负责清缓存，避免过早清掉 HLS 正在使用的 playurl。
    if result.is_err()
        && (had_output || !has_fallback)
        && let Some(live) = bilibili_live
    {
        live.clear_stream_cache(Some(room_id));
    }
    result
}

async fn play_bilibili_flv_stream(
    client: &reqwest::Client,
    candidates: &[String],
    referer: &str,
    mut cancel: watch::Receiver<bool>,
    tx: mpsc::Sender<Result<crate::rtmp::client::Chunk, std::io::Error>>,
) -> (Result<(), String>, bool) {
    const BILIBILI_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
        AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    if candidates.is_empty() {
        return (
            Err("未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）".to_string()),
            false,
        );
    }
    let mut last_error = String::from("B 站直播流未产出数据");
    for url in candidates {
        if *cancel.borrow() {
            return (Ok(()), false);
        }
        let request = client
            .get(url)
            .header(reqwest::header::USER_AGENT, BILIBILI_USER_AGENT)
            .header(reqwest::header::REFERER, referer);
        let response = tokio::select! {
            _ = cancel.changed() => return (Ok(()), false),
            result = tokio::time::timeout(Duration::from_secs(10), request.send()) => {
                match result {
                    Err(_) => {
                        last_error = "请求 B 站直播流超时".to_string();
                        continue;
                    }
                    Ok(Err(err)) => {
                        last_error = format!("请求 B 站直播流失败: {err}");
                        continue;
                    }
                    Ok(Ok(response)) => response,
                }
            }
        };
        if !response.status().is_success() {
            last_error = format!("B 站直播流返回 HTTP {}", response.status().as_u16());
            continue;
        }
        let started = std::time::Instant::now();
        let mut stream = response.bytes_stream();
        let mut has_output = false;
        let attempt_error = loop {
            let item = tokio::select! {
                _ = cancel.changed() => return (Ok(()), has_output),
                item = tokio::time::timeout(
                    STREAM_IDLE_TIMEOUT,
                    futures_util::StreamExt::next(&mut stream),
                ) => item,
            };
            match item {
                Err(_) => break "读取 B 站直播流超时".to_string(),
                Ok(None) => {
                    if has_output {
                        return (Ok(()), true);
                    }
                    break "B 站直播流未产出数据即结束".to_string();
                }
                Ok(Some(Err(err))) => break format!("读取 B 站直播流失败: {err}"),
                Ok(Some(Ok(bytes))) => {
                    if bytes.is_empty() {
                        continue;
                    }
                    has_output = true;
                    let chunk = crate::rtmp::client::Chunk {
                        bytes,
                        elapsed_ms: started.elapsed().as_millis() as u32,
                    };
                    if tx.send(Ok(chunk)).await.is_err() {
                        return (Ok(()), true);
                    }
                }
            }
        };
        if has_output {
            return (Err(attempt_error), true);
        }
        last_error = attempt_error;
    }
    (Err(last_error), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 等拉流登记清空：错误响应返回后拉流任务是异步退出的。
    async fn wait_until_idle(media: &MediaServer) {
        for _ in 0..100 {
            if media.inner.active.lock().unwrap().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("拉流登记没有在 2s 内清空");
    }

    #[test]
    fn live_id_is_sanitized_like_electron() {
        assert_eq!(safe_live_id("1330968594399170560"), "1330968594399170560");
        assert_eq!(safe_live_id("a/b:c"), "a_b_c");
        assert_eq!(safe_live_id(""), "live");
    }

    #[test]
    fn rejects_non_allowlisted_stream_url() {
        assert!(!net::is_allowed_stream_url(
            "rtmp://evil.example.com/live/1"
        ));
        assert!(net::is_allowed_stream_url("rtmp://idol.tv.48.cn/live/1"));
    }

    #[tokio::test]
    async fn serves_flv_and_enforces_origin() {
        let video = vec![0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x64, 0x00, 0x1F];
        let audio = vec![0xAF, 0x00, 0x12, 0x10];
        let rtmp_port =
            crate::rtmp::loopback::spawn(vec![(9, 9000, video.clone()), (8, 9000, audio.clone())])
                .await;

        let media = MediaServer::new();
        let port = media.start().unwrap();
        let session = media
            .create_session(
                "test-live",
                &format!("rtmp://{SERVER_HOST}:{rtmp_port}/live/test"),
            )
            .unwrap();
        let base = format!("http://{SERVER_HOST}:{port}");
        let url = session.url.clone();
        let client = reqwest::Client::new();

        let response = client
            .get(&url)
            .header(header::ORIGIN, "http://localhost:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("video/x-flv")
        );
        assert_eq!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|value| value.to_str().ok()),
            Some("http://localhost:1420")
        );
        let body = response.bytes().await.unwrap();
        assert_eq!(
            &body[..crate::rtmp::flv::HEADER_LEN],
            &crate::rtmp::flv::header()
        );
        let tags = crate::rtmp::loopback::parse(&body);
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0], (9, 0, video));
        assert_eq!(tags[1], (8, 0, audio));

        let forbidden = client
            .get(&url)
            .header(header::ORIGIN, "https://evil.example.com")
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        let unknown = client
            .get(format!(
                "{base}/live/{}/missing.flv",
                session_token_of(&media, "test-live")
            ))
            .header(header::ORIGIN, "http://localhost:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

        // 没有 Origin 的本机进程（curl 等）不能借用拉流能力。
        let no_origin = client.get(&url).send().await.unwrap();
        assert_eq!(no_origin.status(), StatusCode::FORBIDDEN);

        wait_until_idle(&media).await;
        media.cleanup();
    }

    /// 上游未产出任何媒体帧即断开：首帧没到就不发 200，直接 502。
    #[tokio::test]
    async fn exits_before_first_frame_returns_502() {
        let rtmp_port = crate::rtmp::loopback::spawn(Vec::new()).await;
        let media = MediaServer::new();
        media.start().unwrap();
        let session = media
            .create_session(
                "dead-live",
                &format!("rtmp://{SERVER_HOST}:{rtmp_port}/live/dead"),
            )
            .unwrap();

        let response = reqwest::Client::new()
            .get(&session.url)
            .header(header::ORIGIN, "http://localhost:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        // 错误响应也要带 CORS：否则播放器连状态码都读不到，只能报「网络错误」
        assert_eq!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|value| value.to_str().ok()),
            Some("http://localhost:1420")
        );

        wait_until_idle(&media).await;
        media.cleanup();
    }

    /// 会话 token（测试用：直接读内部表，不经过 URL 解析）。
    fn session_token_of(media: &MediaServer, live_id: &str) -> String {
        media
            .inner
            .sessions
            .lock()
            .unwrap()
            .get(live_id)
            .map(|session| session.token.clone())
            .unwrap()
    }

    #[tokio::test]
    async fn wrong_or_missing_token_cannot_start_stream() {
        let media = MediaServer::new();
        let port = media.start().unwrap();
        media
            .create_session("live-a", "rtmp://idol.tv.48.cn/live/a")
            .unwrap();
        let base = format!("http://{SERVER_HOST}:{port}");
        let token = session_token_of(&media, "live-a");
        let client = reqwest::Client::new();

        // 猜错 token / 省略 token：一律 404，且不产生拉流任务。
        for path in [
            format!("/live/{}/live-a.flv", "0".repeat(32)),
            "/live/live-a.flv".to_string(),
            format!("/live/{token}x/live-a.flv"),
        ] {
            let response = client
                .get(format!("{base}{path}"))
                .header(header::ORIGIN, "http://localhost:1420")
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "路径 {path} 不应被接受"
            );
        }
        assert!(
            media.inner.active.lock().unwrap().is_empty(),
            "鉴权失败不能登记拉流"
        );

        media.cleanup();
    }

    #[test]
    fn session_urls_carry_a_fresh_token() {
        let media = MediaServer::new();
        media.start().unwrap();
        let first = media
            .create_session("66", "rtmp://idol.tv.48.cn/live/66")
            .unwrap();
        let second = media
            .create_session("66", "rtmp://idol.tv.48.cn/live/66")
            .unwrap();
        assert_ne!(first.url, second.url, "重新登记必须换发 token");
        assert!(first.url.contains("/live/"));
        assert!(first.url.ends_with("/66.flv"));
        let token = session_token_of(&media, "66");
        assert_eq!(token.len(), 32);
        assert!(token.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert!(second.url.contains(&token), "URL 里必须是当前有效 token");
        assert!(!first.url.contains(&token), "旧 URL 的 token 已失效");
        media.cleanup();
    }

    #[test]
    fn token_comparison_rejects_prefix_and_length_mismatch() {
        assert!(token_matches("abcd", "abcd"));
        assert!(!token_matches("abcd", "abce"));
        assert!(!token_matches("abcd", "abc"));
        assert!(!token_matches("abcd", ""));
    }

    #[test]
    fn started_port_is_system_assigned() {
        let media = MediaServer::new();
        let port = media.start().unwrap();
        assert_ne!(port, 0, "必须拿到真实端口");
        assert_eq!(media.start().unwrap(), port, "重复 start 应幂等");
        media.cleanup();
    }

    #[test]
    fn online_streams_are_capped_per_session() {
        let inner = Inner::new();
        assert!(inner.has_capacity("x"));
        for _ in 0..MAX_STREAMS_PER_SESSION {
            let (tx, _rx) = watch::channel(false);
            inner.register_active("x", tx);
        }
        assert!(!inner.has_capacity("x"), "达到上限后应拒绝新拉流");
        assert!(inner.has_capacity("y"), "上限按会话独立计算");
    }

    #[test]
    fn bilibili_session_validates_candidates_and_exposes_qualities() {
        let media = MediaServer::new();
        media.start().unwrap();
        let stream = crate::bilibili_live::BilibiliLiveStream {
            url: "https://fast.bilivideo.com/live/stream.flv?qn=250".to_string(),
            candidates: vec![
                "https://fast.bilivideo.com/live/stream.flv?qn=250".to_string(),
                "https://backup.bilivideo.com/live/stream.flv?qn=250".to_string(),
            ],
            fallback_candidates: vec![
                "https://hls.bilivideo.com/live/stream.m3u8?qn=250".to_string(),
            ],
            room_id: 5050,
            title: "测试直播".to_string(),
            qn: 250,
            available_max_qn: Some(250),
            qualities: vec![
                crate::bilibili_live::BilibiliLiveQuality {
                    qn: 10000,
                    label: "原画".to_string(),
                },
                crate::bilibili_live::BilibiliLiveQuality {
                    qn: 250,
                    label: "超清".to_string(),
                },
            ],
            referer: "https://live.bilibili.com/5050".to_string(),
        };
        let session = media.create_bilibili_session("bili-1", &stream).unwrap();
        assert_eq!(session.qn, Some(250));
        assert_eq!(session.qualities, Some(stream.qualities.clone()));
        assert!(
            session
                .hls_url
                .as_deref()
                .is_some_and(|url| url.ends_with(".m3u8"))
        );
        {
            let sessions = media.inner.sessions.lock().unwrap();
            let stored = sessions.get("bili-1").unwrap();
            assert_eq!(stored.candidates, stream.candidates);
            assert_eq!(stored.fallback_candidates, stream.fallback_candidates);
            assert_eq!(stored.room_id, 5050);
            assert_eq!(stored.referer, "https://live.bilibili.com/5050");
        }

        let mut bad = stream.clone();
        bad.candidates
            .push("https://evil.example.com/live/stream.flv".to_string());
        assert!(media.create_bilibili_session("bili-2", &bad).is_err());

        let legacy = crate::bilibili_live::BilibiliLiveStream {
            url: "https://cn-hbwh-cm-01-01.bilivideo.com/live/stream.flv?qn=250".to_string(),
            candidates: vec![],
            fallback_candidates: vec![],
            room_id: 5050,
            title: "测试直播".to_string(),
            qn: 250,
            qualities: vec![],
            available_max_qn: None,
            referer: String::new(),
        };
        let session = media.create_bilibili_session("bili-3", &legacy).unwrap();
        assert_eq!(
            session.qualities,
            Some(vec![crate::bilibili_live::BilibiliLiveQuality {
                qn: 250,
                label: "超清".to_string(),
            }])
        );
        {
            let sessions = media.inner.sessions.lock().unwrap();
            let stored = sessions.get("bili-3").unwrap();
            assert_eq!(stored.referer, "https://live.bilibili.com/");
        }
        media.cleanup();
    }

    #[test]
    fn rewrite_hls_playlist_proxies_segments_and_uri_attributes() {
        let base = reqwest::Url::parse("https://hls.bilivideo.com/live/index.m3u8?qn=250").unwrap();
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:2.0,\nseg-1.ts?a=1&b=2\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nsub/index.m3u8?x=1&y=2\n";
        let rewritten = rewrite_hls_playlist(text, &base, "tok", "bili-1", 1234).unwrap();
        assert!(
            rewritten.contains(
                "#EXT-X-KEY:METHOD=AES-128,URI=\"https://hls.bilivideo.com/live/key.bin\""
            )
        );
        assert!(rewritten.contains(
            "http://127.0.0.1:1234/live/tok/bili-1.ts?u=https%3A%2F%2Fhls.bilivideo.com%2Flive%2Fseg-1.ts%3Fa%3D1%26b%3D2"
        ));
        assert!(rewritten.contains(
            "http://127.0.0.1:1234/live/tok/bili-1.m3u8?u=https%3A%2F%2Fhls.bilivideo.com%2Flive%2Fsub%2Findex.m3u8%3Fx%3D1%26y%3D2"
        ));
        assert!(!rewritten.contains("URI=\"http://127.0.0.1:1234/live/tok/bili-1.ts?u=https%3A%2F%2Fhls.bilivideo.com%2Flive%2Fkey.bin"));
        assert!(rewritten.contains("https://hls.bilivideo.com/live/key.bin"));
        let bad = rewrite_hls_playlist(
            "https://evil.example.com/seg.ts\n",
            &base,
            "tok",
            "bili-1",
            1234,
        );
        assert!(bad.is_err());
    }

    #[test]
    fn encode_query_value_keeps_query_delimiters_encoded() {
        let encoded = encode_query_value("https://hls.bilivideo.com/live/seg.ts?a=1&b=2");
        assert_eq!(
            encoded,
            "https%3A%2F%2Fhls.bilivideo.com%2Flive%2Fseg.ts%3Fa%3D1%26b%3D2"
        );
        assert!(!encoded.contains('&'));
    }

    #[test]
    fn local_hls_url_uses_url_path_not_query() {
        let url = local_hls_url(
            "tok",
            "bili-1",
            1234,
            "https://hls.bilivideo.com/live/index.m3u8?token=seg.ts",
        );
        assert!(url.contains("/live/tok/bili-1.m3u8?u="), "{url}");
    }

    #[test]
    fn session_requires_started_server() {
        let media = MediaServer::new();
        let err = media
            .create_session("x", "rtmp://idol.tv.48.cn/live/x")
            .unwrap_err();
        assert!(err.contains("尚未启动"), "{err}");
    }
}
