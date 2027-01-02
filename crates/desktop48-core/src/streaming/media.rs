//! 本地 HTTP-FLV 直播转流服务（对照 Electron `src/main/stream.ts` + `http-server.ts`）。
//!
//! 渲染层不直接接触 RTMP：`createLiveStream` 只登记 `liveId → rtmpUrl` 并返回本地地址，
//! 播放器 GET 本地地址时才由内置 RTMP 客户端（`crate::rtmp`）拉流并封装为 `video/x-flv` 输出。
//! 这样既能让 WebView 播放直播，也把拉流生命周期收在主进程里。
//!
//! 行为约定：
//! - 只监听 `127.0.0.1`，端口由系统分配（`bind :0`），不抢占固定 8080–8090；
//! - 播放路径带 per-session token：只有拿到 `createLiveStream` 返回值的一方才能触发拉流；
//! - Origin 白名单只放 NSH 内联播放器、旧 Tauri WebView 与开发服务器；
//! - 每个播放请求一条拉流任务，客户端断开 / 10 秒无数据即结束响应并取消拉流；
//! - **首帧门控**：拿到第一块数据才发 200，上游拒连 / 未开播时回 502、迟迟不来回 504；
//! - `stopLiveStream` 立即撤销会话并中止所有在途拉流。

use std::collections::{HashMap, VecDeque};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use bytes::Bytes;
use serde::Serialize;
use tokio::sync::{mpsc, watch};
use tokio_stream::StreamExt;
use tokio_stream::wrappers::ReceiverStream;

use crate::net;

pub const SERVER_HOST: &str = "127.0.0.1";
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
/// 等首帧的上限，**必须小于** `STREAM_IDLE_TIMEOUT`：拉流任务自己的空闲超时也会在
/// 首块数据前触发，两个计时器同时到点就分不清该回 504 还是 502 了。
#[cfg(not(test))]
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(test)]
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(2);
/// 单场直播最多并发几条拉流：播放器重连时新旧连接可能短暂并存，
/// 留一点余量，防止本机循环 GET 把会话打满。
const MAX_STREAMS_PER_SESSION: usize = 3;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveStreamSession {
    pub url: String,
    /// B 站本地 HLS 兜底地址（仅 FLV 候选全部失败前由前端切换）；48 源不返回该字段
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
    referer: String,
}

type ActiveEntry = (u64, watch::Sender<bool>);
type ActiveMap = Arc<Mutex<HashMap<String, Vec<ActiveEntry>>>>;

/// 本地 PAG 特效缓存槽上限：进场与全屏礼物共享，避免长直播无限累积内存。
const MAX_PAG_ASSETS: usize = 48;

struct PagAssetEntry {
    key: String,
    token: String,
    bytes: Bytes,
}

struct Inner {
    sessions: Mutex<HashMap<String, Session>>,
    pag_assets: Mutex<VecDeque<PagAssetEntry>>,
    bilibili_client: Mutex<Option<reqwest::Client>>,
    active: ActiveMap,
    active_seq: AtomicU64,
    port: AtomicU16,
    started: AtomicBool,
}

impl Inner {
    fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            pag_assets: Mutex::new(VecDeque::new()),
            bilibili_client: Mutex::new(None),
            active: Arc::new(Mutex::new(HashMap::new())),
            active_seq: AtomicU64::new(0),
            port: AtomicU16::new(0),
            started: AtomicBool::new(false),
        }
    }

    fn bilibili_client(&self) -> Result<reqwest::Client, String> {
        let mut guard = self
            .bilibili_client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(client) = guard.as_ref() {
            return Ok(client.clone());
        }
        let client = net::new_bilibili_media_client()?;
        *guard = Some(client.clone());
        Ok(client)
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

    pub fn port(&self) -> u16 {
        self.inner.port.load(Ordering::SeqCst)
    }

    pub fn is_available(&self) -> bool {
        self.port() != 0
    }

    /// 播放器静态运行时的本地基址（如 `http://127.0.0.1:端口/player`）。
    /// 运行时不再作为 TSX 字符串随每个 WebView HTML 传递。
    pub fn player_assets_base_url(&self) -> Result<String, String> {
        let port = self.start()?;
        Ok(format!("http://{SERVER_HOST}:{port}/player"))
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
        std::thread::Builder::new()
            .name("desktop48-media-server".to_string())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(err) => {
                        crate::app_log_line!("[media] 创建本地服务运行时失败: {err}");
                        return;
                    }
                };
                runtime.block_on(async move {
                    let listener = match tokio::net::TcpListener::from_std(listener) {
                        Ok(listener) => listener,
                        Err(err) => {
                            crate::app_log_line!("[media] 接管监听端口失败: {err}");
                            return;
                        }
                    };
                    let app = router(inner);
                    if let Err(err) = axum::serve(listener, app).await {
                        crate::app_log_line!("[media] 服务退出: {err}");
                    }
                });
            })
            .map_err(|err| {
                self.inner.started.store(false, Ordering::SeqCst);
                format!("本地流媒体服务线程启动失败: {err}")
            })?;

        self.inner.port.store(port, Ordering::SeqCst);
        crate::app_log_line!("[media] 本地流媒体服务器监听 {SERVER_HOST}:{port}");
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

    /// 已存在会话的本地播放地址；没有则 None。
    pub fn session_url(&self, live_id: &str) -> Option<String> {
        let safe_id = safe_live_id(live_id);
        let sessions = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = sessions.get(&safe_id)?;
        Some(format!(
            "http://{SERVER_HOST}:{}/live/{}/{safe_id}.flv",
            self.port(),
            session.token
        ))
    }

    /// 当前会话是否已经使用同一上游地址（换流信号用于判断是否需要重建流）。
    pub fn session_matches(&self, live_id: &str, input_url: &str) -> bool {
        let safe_id = safe_live_id(live_id);
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&safe_id)
            .is_some_and(|session| session.input_url == input_url)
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
            crate::app_log_line!("[media] 已移除直播会话: {live_id}");
        }
    }

    /// 登记一份已解包并校验过的 `.pag` 特效字节，返回本机带随机 token 的 HTTP 地址。
    /// 相同 `cache_key` 复用现有 token，避免多窗口或重复进场/送礼重复占用内存。
    pub fn register_pag_asset(&self, cache_key: &str, bytes: Vec<u8>) -> Result<String, String> {
        let port = self.start()?;
        let mut guard = self
            .inner
            .pag_assets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !cache_key.is_empty()
            && let Some(index) = guard.iter().position(|entry| entry.key == cache_key)
        {
            let entry = guard.remove(index).expect("checked index");
            let token = entry.token.clone();
            guard.push_back(entry);
            return Ok(format!("http://{SERVER_HOST}:{port}/pag/{token}.pag"));
        }
        let token = new_session_token();
        guard.push_back(PagAssetEntry {
            key: cache_key.to_string(),
            token: token.clone(),
            bytes: Bytes::from(bytes),
        });
        while guard.len() > MAX_PAG_ASSETS {
            guard.pop_front();
        }
        Ok(format!("http://{SERVER_HOST}:{port}/pag/{token}.pag"))
    }

    /// 应用退出前清理所有会话与在途拉流。
    pub fn cleanup(&self) {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        self.inner
            .pag_assets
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
        .route("/live/{token}/{file}", get(live_flv).options(preflight))
        .route("/pag/{file}", get(pag_asset).options(preflight))
        .route("/player/{file}", get(player_asset))
        .fallback(not_found)
        .with_state(inner)
}

async fn pag_asset(
    State(inner): State<Arc<Inner>>,
    headers: HeaderMap,
    AxumPath(file): AxumPath<String>,
) -> Response {
    let origin = match require_webview_origin(&headers) {
        Ok(origin) => origin,
        Err(msg) => return error_response(StatusCode::FORBIDDEN, msg, None),
    };
    let token = file.strip_suffix(".pag").unwrap_or(file.as_str());
    let bytes = inner
        .pag_assets
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .find(|entry| token_matches(&entry.token, token))
        .map(|entry| entry.bytes.clone());
    let Some(bytes) = bytes else {
        return error_response(StatusCode::NOT_FOUND, "PAG asset not found", Some(origin));
    };
    let mut response = Response::new(Body::from(bytes));
    let res_headers = response.headers_mut();
    res_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    res_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=600"),
    );
    res_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    apply_cors(response, Some(origin))
}

/// 播放器运行时是纯静态、非敏感的随包资源。WebView 通过经典 `<script src>` 与 WASM fetch 加载，
/// 不依赖 Origin/CORS；不可变文件名允许各浮窗和 WebView 共享长期缓存。
async fn player_asset(AxumPath(file): AxumPath<String>) -> Response {
    let (bytes, content_type): (&'static [u8], &'static str) = match file.as_str() {
        "mpegts-1.8.2.js" => (
            include_bytes!("player_assets/mpegts-1.8.2.js"),
            "application/javascript; charset=utf-8",
        ),
        "hls-1.7.4.js" => (
            include_bytes!("player_assets/hls-1.7.4.js"),
            "application/javascript; charset=utf-8",
        ),
        "libpag-4.5.106.min.js" => (
            include_bytes!("player_assets/libpag-4.5.106.min.js"),
            "application/javascript; charset=utf-8",
        ),
        "libpag-4.5.106.wasm" => (
            include_bytes!("player_assets/libpag-4.5.106.wasm"),
            "application/wasm",
        ),
        _ => return error_response(StatusCode::NOT_FOUND, "File not found", None),
    };
    let mut response = Response::new(Body::from(Bytes::from_static(bytes)));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn allowed_origin(origin: &str) -> bool {
    // 放行 NSH 内联播放器（直播 HTTP、VOD HTTPS）/ 旧 Tauri / Vite(1420) / file://；
    // 拒绝 "null" 以防本地沙箱页面跨源访问。直播必须用 HTTP 页面来源，否则
    // WKWebView 会拦截到本机 HTTP-FLV 的混合内容请求。
    origin == "http://desktop48.invalid"
        || origin == "https://desktop48.invalid"
        || origin.starts_with("file://")
        || origin == "tauri://localhost"
        || origin == "http://tauri.localhost"
        || origin == "https://tauri.localhost"
        || origin == "http://localhost:1420"
        || origin == "http://127.0.0.1:1420"
}

/// 本地服务只服务 NSH 播放器 / 旧 Tauri WebView / 开发服务器。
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

async fn live_flv(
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
            if session.kind != StreamKind::BilibiliFlv {
                return error_response(StatusCode::NOT_FOUND, "File not found", origin);
            }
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
            if session.kind != StreamKind::BilibiliFlv {
                return error_response(StatusCode::NOT_FOUND, "File not found", origin);
            }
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

    crate::app_log_line!(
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
        crate::app_log_line!("[media] 启动拉流失败 ({live_id}): {err}");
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
            // 播放只吃字节：首块里的 elapsed 是录制才要的东西，这里直接丢
            let stream = tokio_stream::once(Ok::<Bytes, std::io::Error>(chunk.bytes))
                .chain(ReceiverStream::new(rx).map(|item| item.map(|chunk| chunk.bytes)));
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
            crate::app_log_line!("[media] {live_id} 未产出首帧即结束（上游未开播或推流已中断）");
            error_response(StatusCode::BAD_GATEWAY, "直播流未产出数据", origin)
        }
        Err(_) => {
            crate::app_log_line!(
                "[media] {live_id} 超过 {}ms 未等到首帧，结束响应",
                FIRST_FRAME_TIMEOUT.as_millis()
            );
            let _ = cancel_tx.send(true);
            error_response(StatusCode::GATEWAY_TIMEOUT, "等待直播流超时", origin)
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

const MAX_HLS_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;

async fn fetch_hls_playlist(
    client: &reqwest::Client,
    url: &str,
    referer: &str,
) -> Result<(String, reqwest::Url), String> {
    let mut response = client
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
    if let Some(length) = response.content_length()
        && length > MAX_HLS_PLAYLIST_BYTES as u64
    {
        return Err("B 站 HLS 播放列表超过大小上限".to_string());
    }
    let final_url = response.url().clone();
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("读取 B 站 HLS 播放列表失败: {err}"))?
    {
        data.extend_from_slice(&chunk);
        if data.len() > MAX_HLS_PLAYLIST_BYTES {
            return Err("B 站 HLS 播放列表超过大小上限".to_string());
        }
    }
    let text = String::from_utf8(data)
        .map_err(|err| format!("B 站 HLS 播放列表不是有效的 UTF-8: {err}"))?;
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
    let client = match inner.bilibili_client() {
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
    let client = match inner.bilibili_client() {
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
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("请求 B 站 HLS 分片失败: {err}"),
                origin,
            );
        }
        Err(_) => {
            return error_response(StatusCode::BAD_GATEWAY, "请求 B 站 HLS 分片超时", origin);
        }
    };
    if !response.status().is_success() {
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
                    Ok(()) => crate::app_log_line!("[media] {live_id} 内置 RTMP 拉流结束"),
                    Err(err) => crate::app_log_line!("[media] {live_id} 内置 RTMP 拉流失败: {err}"),
                }
                inner.unregister_active(&live_id, active_id);
            });
        }
        StreamKind::BilibiliFlv => {
            if candidates.is_empty() {
                return Err("未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）".to_string());
            }
            let client = inner.bilibili_client()?;
            tokio::spawn(async move {
                match play_bilibili_flv(&client, &candidates, &referer, cancel, tx).await {
                    Ok(()) => crate::app_log_line!("[media] {live_id} B 站 HTTP-FLV 拉流结束"),
                    Err(err) => {
                        crate::app_log_line!("[media] {live_id} B 站 HTTP-FLV 拉流失败: {err}")
                    }
                }
                inner.unregister_active(&live_id, active_id);
            });
        }
    }
    Ok(())
}

/// 转发 B 站 CDN 的 HTTP-FLV 字节。只带 UA / Referer，不带任何 Cookie；
/// 尚未输出任何字节就失败的候选会按序切换下一个。
async fn play_bilibili_flv(
    client: &reqwest::Client,
    candidates: &[String],
    referer: &str,
    mut cancel: watch::Receiver<bool>,
    tx: mpsc::Sender<Result<crate::rtmp::client::Chunk, std::io::Error>>,
) -> Result<(), String> {
    const BILIBILI_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
        AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    if candidates.is_empty() {
        return Err("未获取到 B 站直播流地址（可能尚未开播或需要登录 Cookie）".to_string());
    }
    let mut last_error = String::from("B 站直播流未产出数据");
    for url in candidates {
        if *cancel.borrow() {
            return Ok(());
        }
        let request = client
            .get(url)
            .header(reqwest::header::USER_AGENT, BILIBILI_USER_AGENT)
            .header(reqwest::header::REFERER, referer);
        let response = tokio::select! {
            _ = cancel.changed() => return Ok(()),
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
                _ = cancel.changed() => return Ok(()),
                item = tokio::time::timeout(
                    STREAM_IDLE_TIMEOUT,
                    futures_util::StreamExt::next(&mut stream),
                ) => item,
            };
            match item {
                Err(_) => break "读取 B 站直播流超时".to_string(),
                Ok(None) => {
                    if has_output {
                        return Ok(());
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
                        return Ok(());
                    }
                }
            }
        };
        if has_output {
            return Err(attempt_error);
        }
        last_error = attempt_error;
    }
    Err(last_error)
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
    fn allows_only_known_player_origins() {
        assert!(allowed_origin("http://desktop48.invalid"));
        assert!(allowed_origin("https://desktop48.invalid"));
        assert!(allowed_origin("http://localhost:1420"));
        assert!(allowed_origin("tauri://localhost"));
        assert!(!allowed_origin("http://desktop48.invalid.evil.example"));
        assert!(!allowed_origin("https://evil.example.com"));
        assert!(!allowed_origin("null"));
    }

    #[tokio::test]
    async fn serves_bundled_player_runtimes_with_immutable_cache_headers() {
        let media = MediaServer::new();
        let base = media.player_assets_base_url().unwrap();
        let client = reqwest::Client::new();

        for (file, marker) in [("mpegts-1.8.2.js", "mpegts"), ("hls-1.7.4.js", "Hls")] {
            let response = client.get(format!("{base}/{file}")).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                response
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok()),
                Some("application/javascript; charset=utf-8")
            );
            assert!(
                response
                    .headers()
                    .get(header::CACHE_CONTROL)
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value.contains("immutable"))
            );
            let body = response.text().await.unwrap();
            assert!(body.contains(marker));
            assert!(body.len() > 250_000);
        }

        let missing = client
            .get(format!("{base}/missing.js"))
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        media.cleanup();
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
    fn session_requires_started_server() {
        let media = MediaServer::new();
        let err = media
            .create_session("x", "rtmp://idol.tv.48.cn/live/x")
            .unwrap_err();
        assert!(err.contains("尚未启动"), "{err}");
    }
}
