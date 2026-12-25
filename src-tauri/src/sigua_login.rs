//! 丝瓜账号 OAuth 登录窗（对照 Electron 版 `src/main/window/sigua-login-window.ts`）。
//!
//! 官方 App 的丝瓜登录并不是账号密码 API，而是打开 `user.48.cn` 的 OAuth 页面；网页登录成功后
//! 通过 dsbridge 把一次性 code 交给原生端，原生端再调口袋 `app_login` 换 token。桌面端没有
//! dsbridge，因此在页面主世界注入 `window._dsbridge` 垫片，轮询垫片记录的 bridge 调用，
//! 解析出 code 后关闭窗口，交给 pocket-auth-session 换 token。
//!
//! 安全边界：窗口无痕隔离、不允许离开 user.48.cn / h5.48.cn；丝瓜账号密码只留在官方页面内，
//! 主进程只接触 code。

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::watch;

use crate::app_log::log_line;

/// 官方登录入口（APK `r9.龘颱鼕鼕竈癵`）
const SIGUA_OAUTH_URL: &str =
    "https://user.48.cn/Oauth2/authorize?client_id=2020060301358&response_type=code";

/// 移动端浏览器 UA：网页按移动布局渲染，避免桌面布局把登录表单撑成两栏
const SIGUA_USER_AGENT: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 \
    (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

/// 登录窗口最长存活时间：用户中途放弃时不能永远挂着一个 IPC 请求
const SIGUA_LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const POLL_INTERVAL: Duration = Duration::from_millis(400);
const EVAL_TIMEOUT: Duration = Duration::from_millis(900);

const SIGUA_WINDOW_LABEL: &str = "sigua-login";
const SIGUA_WINDOW_TITLE: &str = "丝瓜账号登录";
/// OAuth 页内容是固定宽度的移动端卡片，窗口宽度保持稳定；高度按页面内容自适应
const SIGUA_WINDOW_WIDTH: f64 = 480.0;
const SIGUA_MIN_WIDTH: f64 = 380.0;
const SIGUA_MIN_CONTENT_HEIGHT: f64 = 400.0;
const SIGUA_INITIAL_CONTENT_HEIGHT: f64 = 480.0;

/// 允许在登录窗内导航的站点；其余外链一律交给系统浏览器
const SIGUA_ALLOWED_HOSTS: &[&str] = &["user.48.cn", "h5.48.cn"];

/// 官方 H5 登录成功后通过 dsbridge 调用的方法名
pub const SIGUA_LOGIN_BRIDGE_METHOD: &str = "snhSiguaLoginParams";

/// 注入到页面主世界的 dsbridge 垫片：只记录登录回调，不执行页面传来的任何代码
const INSTALL_BRIDGE_JS: &str = r#"(() => {
  if (location.hostname !== 'user.48.cn' && location.hostname !== 'h5.48.cn')
    return
  window.__pocketSiguaBridgeCall = window.__pocketSiguaBridgeCall || null
  window._dsbridge = {
    call(method, argsJson) {
      if (method === 'snhSiguaLoginParams') {
        try {
          window.__pocketSiguaBridgeCall = {
            method: String(method),
            args: String(argsJson == null ? '{}' : argsJson),
          }
        } catch (error) {}
      }
      return JSON.stringify({ data: null })
    },
  }
})()"#;

/// 读取 bridge 记录 + 页面实际内容高度（移动端 CSS 把 .page/.container 设为 100% 高，不能量它们）
const READ_PAGE_STATE_JS: &str = r#"(() => {
  try {
    const page = document.querySelector('.page')
    const body = document.body
    const root = document.documentElement
    let height = 0
    if (page) {
      // 只量有实际高度的内容块：移动端 .login/.register 是绝对定位，.page 高度却是 inherit，
      // 直接量 .page 会得到当前视口高度，窗口就再也缩不回去。
      let bottom = 0
      for (const el of page.querySelectorAll('h1, .login:not(.hidden), .register:not(.hidden), footer')) {
        const rect = el.getBoundingClientRect()
        if (rect.height > 0)
          bottom = Math.max(bottom, rect.bottom + window.scrollY)
      }
      if (bottom > 0) {
        const paddingBottom = Number.parseFloat(getComputedStyle(page).paddingBottom) || 0
        height = Math.ceil(bottom + Math.max(24, paddingBottom))
      }
    }
    if (!height)
      height = Math.max(body ? body.scrollHeight : 0, root ? root.scrollHeight : 0)
    const raw = window.__pocketSiguaBridgeCall || null
    const bridge = raw && typeof raw.method === 'string' && typeof raw.args === 'string'
      ? { method: raw.method, args: raw.args }
      : null
    return JSON.stringify({ bridge, height })
  } catch (error) {
    return JSON.stringify({ bridge: null, height: 0 })
  }
})()"#;

struct ActiveSigua {
    tx: watch::Sender<Option<Result<String, String>>>,
}

static ACTIVE_SIGUA: OnceLock<Mutex<Option<ActiveSigua>>> = OnceLock::new();

fn active_slot() -> &'static Mutex<Option<ActiveSigua>> {
    ACTIVE_SIGUA.get_or_init(|| Mutex::new(None))
}

enum StartOutcome {
    Existing(watch::Receiver<Option<Result<String, String>>>),
    New {
        window: Box<WebviewWindow>,
        rx: watch::Receiver<Option<Result<String, String>>>,
    },
}

/// 是否允许在丝瓜登录窗内导航（仅 https + user.48.cn / h5.48.cn）
pub fn is_allowed_sigua_url(raw: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(raw.trim()) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed
            .host_str()
            .is_some_and(|host| SIGUA_ALLOWED_HOSTS.contains(&host.to_ascii_lowercase().as_str()))
}

/// 从 bridge 方法名 + 参数 JSON 中取一次性 OAuth code；非登录方法 / 非法 JSON / 缺 code 均返回空串
pub fn extract_sigua_code(method: &str, args_json: &str) -> String {
    if method != SIGUA_LOGIN_BRIDGE_METHOD {
        return String::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(args_json) else {
        return String::new();
    };
    let Some(payload) = parsed.as_object() else {
        return String::new();
    };
    let data = payload
        .get("data")
        .and_then(Value::as_object)
        .unwrap_or(payload);
    data.get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

/// eval_with_callback 在不同平台回传的可能是 JSON 字面量，也可能再包一层 JSON 字符串；
/// 逐层剥到对象 `{ bridge, height }` 为止。
fn parse_eval_value(raw: &str) -> Option<Value> {
    let mut text = raw.trim().to_string();
    for _ in 0..3 {
        if text.is_empty() {
            return None;
        }
        let parsed: Value = serde_json::from_str(&text).ok()?;
        match parsed {
            Value::String(inner) => text = inner,
            other => return Some(other),
        }
    }
    None
}

#[derive(Debug, Default, Clone, PartialEq)]
struct PageState {
    call: Option<(String, String)>,
    height: f64,
}

fn parse_page_state(raw: &str) -> PageState {
    let Some(value) = parse_eval_value(raw) else {
        return PageState::default();
    };
    let Some(object) = value.as_object() else {
        return PageState::default();
    };
    let call = object
        .get("bridge")
        .and_then(Value::as_object)
        .and_then(|bridge| {
            let method = bridge.get("method")?.as_str()?;
            let args = bridge.get("args")?.as_str()?;
            Some((method.to_string(), args.to_string()))
        });
    let height = object
        .get("height")
        .and_then(Value::as_f64)
        .filter(|height| height.is_finite())
        .unwrap_or(0.0);
    PageState { call, height }
}

fn start_or_join(app: &AppHandle) -> Result<StartOutcome, String> {
    let mut guard = active_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(active) = guard.as_ref() {
        if let Some(window) = app.get_webview_window(SIGUA_WINDOW_LABEL) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            return Ok(StartOutcome::Existing(active.tx.subscribe()));
        }
        // 窗口已被用户手动关闭但清理任务尚未跑完：清掉陈旧会话，重新建窗
        *guard = None;
    }

    let oauth_url =
        tauri::Url::parse(SIGUA_OAUTH_URL).map_err(|err| format!("丝瓜登录地址无效: {err}"))?;
    let window = WebviewWindowBuilder::new(
        app,
        SIGUA_WINDOW_LABEL,
        WebviewUrl::External(oauth_url.clone()),
    )
    .title(SIGUA_WINDOW_TITLE)
    .inner_size(SIGUA_WINDOW_WIDTH, SIGUA_INITIAL_CONTENT_HEIGHT)
    .min_inner_size(SIGUA_MIN_WIDTH, SIGUA_MIN_CONTENT_HEIGHT)
    .resizable(false)
    .maximizable(false)
    .closable(true)
    .visible(false)
    .incognito(true)
    .background_color(tauri::window::Color(255, 255, 255, 255))
    .user_agent(SIGUA_USER_AGENT)
    .initialization_script(INSTALL_BRIDGE_JS)
    .on_navigation(|target| {
        let raw = target.as_str();
        if raw == "about:blank" || is_allowed_sigua_url(raw) {
            return true;
        }
        if crate::share_window::is_http_web_url(raw) {
            crate::share_window::open_in_browser(raw);
        }
        false
    })
    .on_new_window(|target, _features| {
        let raw = target.as_str();
        if crate::share_window::is_http_web_url(raw) {
            crate::share_window::open_in_browser(raw);
        }
        tauri::webview::NewWindowResponse::Deny
    })
    .build()
    .map_err(|err| format!("打开丝瓜登录窗口失败: {err}"))?;

    // 独立无痕会话 + 每次开窗清一次；清完再导航一次确保首屏加载
    if let Err(err) = window.clear_all_browsing_data() {
        log_line(&format!("[sigua-login] 清理登录会话失败: {err}"));
    }
    let _ = window.navigate(oauth_url);
    let _ = window.show();
    let _ = window.set_focus();

    let (tx, rx) = watch::channel(None);
    *guard = Some(ActiveSigua { tx });
    Ok(StartOutcome::New {
        window: Box::new(window),
        rx,
    })
}

async fn eval_page_state(window: &WebviewWindow) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // eval 回调签名是 Fn（可能被多次调用）：Sender 放进 Option 保证只消费一次
    let tx = Mutex::new(Some(tx));
    window
        .eval_with_callback(READ_PAGE_STATE_JS, move |raw| {
            let sender = tx
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(sender) = sender {
                let _ = sender.send(raw);
            }
        })
        .ok()?;
    match tokio::time::timeout(EVAL_TIMEOUT, rx).await {
        Ok(Ok(raw)) => Some(raw),
        _ => None,
    }
}

fn sync_content_height(window: &WebviewWindow, raw_height: f64, last_height: &mut f64) {
    if !raw_height.is_finite() || raw_height < SIGUA_MIN_CONTENT_HEIGHT {
        return;
    }
    let max_height = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let work = monitor.work_area();
            work.size.height as f64 / scale - 80.0
        })
        .unwrap_or(800.0)
        .max(SIGUA_MIN_CONTENT_HEIGHT);
    let next_height = raw_height.round().min(max_height);
    if (next_height - *last_height).abs() < 4.0 {
        return;
    }
    *last_height = next_height;
    let scale = window.scale_factor().unwrap_or(1.0);
    let width = window
        .inner_size()
        .map(|size| size.width as f64 / scale)
        .unwrap_or(SIGUA_WINDOW_WIDTH);
    let _ = window.set_size(tauri::LogicalSize::new(width, next_height));
}

async fn poll_until_done(app: &AppHandle, window: &WebviewWindow) -> Result<String, String> {
    let started = Instant::now();
    let mut last_height = 0.0;
    loop {
        if started.elapsed() >= SIGUA_LOGIN_TIMEOUT {
            return Err("丝瓜登录超时，请重试".to_string());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
        if app.get_webview_window(SIGUA_WINDOW_LABEL).is_none() {
            return Err("已取消丝瓜账号登录".to_string());
        }
        let Some(raw) = eval_page_state(window).await else {
            continue;
        };
        let state = parse_page_state(&raw);
        sync_content_height(window, state.height, &mut last_height);
        if let Some((method, args)) = state.call {
            let code = extract_sigua_code(&method, &args);
            if !code.is_empty() {
                return Ok(code);
            }
        }
    }
}

async fn run_polling(app: AppHandle, window: WebviewWindow) {
    let result = poll_until_done(&app, &window).await;
    match &result {
        Ok(_) => log_line("[sigua-login] 已取得 OAuth code，关闭登录窗"),
        Err(message) if !message.contains("已取消") => {
            log_line(&format!("[sigua-login] 失败: {message}"));
        }
        Err(_) => {}
    }
    // 先清会话并关窗，再唤醒等待方：避免结果刚返回、旧窗尚未销毁时再次开窗撞 label
    let _ = window.clear_all_browsing_data();
    if app.get_webview_window(SIGUA_WINDOW_LABEL).is_some() {
        let _ = window.close();
    }
    {
        let mut guard = active_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(active) = guard.take() {
            let _ = active.tx.send(Some(result));
        }
    }
}

async fn wait_result(
    rx: &mut watch::Receiver<Option<Result<String, String>>>,
) -> Result<String, String> {
    loop {
        let current = rx.borrow().clone();
        if let Some(result) = current {
            return result;
        }
        if rx.changed().await.is_err() {
            return Err("已取消丝瓜账号登录".to_string());
        }
    }
}

/// 打开丝瓜 OAuth 登录窗并等待 code。
///
/// 同一时间只允许一个登录窗：重复调用会聚焦已有窗口并复听同一个结果，
/// 避免用户连点按钮开出多个窗口、或多个请求争抢同一登录态。
pub async fn login(app: &AppHandle) -> Result<String, String> {
    match start_or_join(app)? {
        StartOutcome::Existing(mut rx) => wait_result(&mut rx).await,
        StartOutcome::New { window, mut rx } => {
            let app_handle = app.clone();
            let window = *window;
            tauri::async_runtime::spawn(async move {
                run_polling(app_handle, window).await;
            });
            wait_result(&mut rx).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_code_parses_dsbridge_wrapped_and_unwrapped_payloads() {
        let wrapped = serde_json::json!({
            "data": { "code": "  oauth-code  ", "validationType": "sgLogin" }
        })
        .to_string();
        assert_eq!(
            extract_sigua_code(SIGUA_LOGIN_BRIDGE_METHOD, &wrapped),
            "oauth-code"
        );
        assert_eq!(
            extract_sigua_code(
                SIGUA_LOGIN_BRIDGE_METHOD,
                &serde_json::json!({ "code": "abc" }).to_string()
            ),
            "abc"
        );
    }

    #[test]
    fn extract_code_ignores_other_methods_bad_json_and_missing_code() {
        assert_eq!(
            extract_sigua_code(
                "snhSiguaBindParams",
                &serde_json::json!({ "data": { "code": "abc" } }).to_string()
            ),
            ""
        );
        assert_eq!(
            extract_sigua_code(SIGUA_LOGIN_BRIDGE_METHOD, "not-json"),
            ""
        );
        assert_eq!(
            extract_sigua_code(
                SIGUA_LOGIN_BRIDGE_METHOD,
                &serde_json::json!({ "data": {} }).to_string()
            ),
            ""
        );
        assert_eq!(
            extract_sigua_code(
                SIGUA_LOGIN_BRIDGE_METHOD,
                &serde_json::json!({ "code": 42 }).to_string()
            ),
            ""
        );
    }

    #[test]
    fn sigua_window_navigation_only_allows_https_official_hosts() {
        assert!(is_allowed_sigua_url(
            "https://user.48.cn/Oauth2/authorize?client_id=2020060301358&response_type=code"
        ));
        assert!(is_allowed_sigua_url("https://h5.48.cn/login"));
        for bad in [
            "http://user.48.cn/Oauth2/authorize",
            "https://user.48.cn.evil.example/",
            "https://evil.example/?next=user.48.cn",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(!is_allowed_sigua_url(bad), "不应允许导航: {bad}");
        }
    }

    #[test]
    fn page_state_parser_unwraps_eval_callback_json_layers() {
        let state = serde_json::json!({
            "bridge": {
                "method": SIGUA_LOGIN_BRIDGE_METHOD,
                "args": serde_json::json!({ "data": { "code": "oauth-code" } }).to_string(),
            },
            "height": 512.5,
        });
        let serialized = state.to_string();
        let parsed = parse_page_state(&serialized);
        assert_eq!(
            parsed.call,
            Some((
                SIGUA_LOGIN_BRIDGE_METHOD.to_string(),
                serde_json::json!({ "data": { "code": "oauth-code" } }).to_string()
            ))
        );
        assert_eq!(parsed.height, 512.5);
        // eval_with_callback callback 给的是 JS 字符串的 JSON 字面量（再包一层引号与转义）
        let wrapped = serde_json::to_string(&serialized).unwrap();
        assert_eq!(parse_page_state(&wrapped), parsed);
        // 页面脚本写坏 bridge 类型 / 非法 JSON 时安全退回默认值
        assert_eq!(parse_page_state("not-json"), PageState::default());
        assert_eq!(
            parse_page_state(&serde_json::json!({ "bridge": 1, "height": "x" }).to_string()),
            PageState::default()
        );
    }
}
