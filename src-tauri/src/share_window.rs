//! 网页分享（SHARE_WEB）应用内窗口（对照 Electron 版 `src/main/window/share-web-window.ts`）。
//!
//! 官方 H5（h5.48.cn）在 App 里依赖 dsbridge 的 `snhAppInfo` / `snhUserInfo` 取设备信息与登录 token；
//! 直接丢系统浏览器没有 bridge，会拿空 token 请求接口并显示「token解密失败」。
//! 这里用独立无痕 WebView 窗口 + 初始化脚本把当前账号的 snhAppInfo / snhUserInfo 注入页面主世界，
//! 页面即可按官方 App 同款链路正常加载；其他外链仍交系统浏览器。
//!
//! 安全边界：payload 只在创建窗口时构建并注入，仅对 h5.48.cn 主页面生效；窗口禁止离开受信任域名
//! （外部链接转系统浏览器）；账号切换 / 登出 / 失效时关闭窗口，避免残留旧账号 token。

use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::app_log::log_line;
use crate::pocket::PocketAuthState;

pub const SHARE_WINDOW_LABEL: &str = "share-web";
const SHARE_WINDOW_TITLE: &str = "网页分享";
/// 允许在应用内分享窗里注入口袋桥接的 H5 域名（仅 https）
const POCKET_SHARE_WEB_HOSTS: &[&str] = &["h5.48.cn"];

/// 是否受信任的口袋网页分享地址（仅 https + 白名单域名）
pub fn is_pocket_share_web_url(raw: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(raw.trim()) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.host_str().is_some_and(|host| {
            POCKET_SHARE_WEB_HOSTS.contains(&host.to_ascii_lowercase().as_str())
        })
}

/// 是否 http(s) 外链：非受信任分享域名交给系统浏览器前只放行这两种协议
pub fn is_http_web_url(raw: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(raw.trim()) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
}

/// 用系统默认浏览器打开 http(s) 外链；非 http(s) 静默忽略（不离开受信任页面）
pub(crate) fn open_in_browser(raw: &str) {
    let Ok(parsed) = tauri::Url::parse(raw.trim()) else {
        return;
    };
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return;
    }
    if let Err(err) = crate::platform::open_with_default_app(parsed.as_str()) {
        log_line(&format!("[share-web] 打开外部浏览器失败: {err}"));
    }
}

/// 组装注入给 H5 的 snhAppInfo / snhUserInfo 数据（与 Electron 版同形）。
/// token 只在创建窗口时注入到受信任页面，不落日志、不回传渲染层。
pub fn build_pocket_share_bridge_payload(
    auth: &PocketAuthState,
    token: &str,
    device_id: &str,
) -> Value {
    let mut app_info = crate::identity::app_info_value(device_id);
    if let Some(map) = app_info.as_object_mut() {
        map.insert("os".to_string(), json!("android"));
    }
    let user_id = auth.user_id.as_str();
    let nickname = auth.nickname.as_str();
    let avatar = auth.avatar.as_str();
    json!({
        "appInfo": app_info,
        "userInfo": {
            "token": token,
            "userInfo": {
                "userId": user_id,
                "nickname": nickname,
                "nickName": nickname,
                "avatar": avatar,
                "roleId": 1,
                "bigSmallInfo": {
                    "bigUserInfo": {
                        "userId": user_id,
                        "nickname": nickname,
                        "avatar": avatar,
                    }
                }
            }
        }
    })
}

/// 把 payload JSON 安全嵌进 JS 字面量：转义 U+2028 / U+2029（旧引擎字符串字面量里非法换行）
fn js_json_literal(payload: &Value) -> String {
    let mut text = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_string());
    text = text.replace('\u{2028}', "\\u2028");
    text = text.replace('\u{2029}', "\\u2029");
    text
}

/// 生成注入页面主世界的初始化脚本（Tauri `initialization_script`，每次顶层导航前执行）：
/// 1. 注入官方 H5 需要的 dsbridge 垫片（snhAppInfo / snhUserInfo / 导航）；
/// 2. 给移动端手势页补桌面鼠标输入：滚轮 / 按住拖动优先滚动原生可滚动容器，
///    没有可滚动容器时合成 touch 事件。
pub fn build_share_bridge_script(payload: &Value) -> String {
    SHARE_BRIDGE_SCRIPT_TEMPLATE.replacen("__POCKET_PAYLOAD__", &js_json_literal(payload), 1)
}

const SHARE_BRIDGE_SCRIPT_TEMPLATE: &str = r##"(() => {
  // 只在受信任的官方 H5 页面生效；其它来源即使误入也不暴露桥接数据
  if (window.location.hostname !== 'h5.48.cn')
    return

  const payload = __POCKET_PAYLOAD__;
  const appInfoJson = JSON.stringify(payload.appInfo || {});
  const userInfoJson = JSON.stringify(payload.userInfo || { token: '', userInfo: {} });

  // 官方 common_v1.js 的 isFromMobile() 判断 'ontouchstart' in window；桌面 WebView 没有触摸事件，
  // 补一个同名属性让它把当前窗口识别为移动端 App WebView（UA 仍是正常 Android UA）
  try {
    if (!('ontouchstart' in window))
      Object.defineProperty(window, 'ontouchstart', { value: null, configurable: true, writable: true });
  } catch (error) {
    try { window.ontouchstart = null; } catch (_) {}
  }

  const wrap = data => JSON.stringify({ data });
  const unwrap = (raw) => {
    try {
      const parsed = JSON.parse(String(raw == null ? '{}' : raw));
      return parsed && typeof parsed === 'object' ? parsed.data : undefined;
    } catch (error) {
      return undefined;
    }
  };

  window._dsbridge = {
    call(method, argsJson) {
      const name = String(method || '');
      if (name === 'snhAppInfo')
        return wrap(appInfoJson);
      if (name === 'snhUserInfo')
        return wrap(userInfoJson);
      if (name === '_dsb.hasNativeMethod')
        return wrap(false);
      if (name === 'snhOpenWebUrl' || name === 'snhOpenRouterPage') {
        const target = unwrap(argsJson);
        if (typeof target === 'string' && target) {
          try {
            // 只放行 http/https；受信任域在窗内导航，其它外链由 Rust on_navigation 拦下并交系统浏览器
            const next = new URL(target, window.location.href);
            if (next.protocol === 'http:' || next.protocol === 'https:')
              window.location.href = next.toString();
          } catch (error) {
            // 非 URL 动作（原生路由名等）忽略，不离开受信任页面
          }
        }
        return wrap(true);
      }
      if (name === 'snhGoBack') {
        try { window.history.back(); } catch (error) {}
        return wrap(true);
      }
      return wrap(null);
    },
  };

  // ===== 桌面鼠标输入兼容（滚轮 / 按住拖动）=====
  // H5 页面按移动端 App 编写，常见 overflow:hidden + touch-action:none + 只监听 touchstart/touchend。
  // 桌面窗口没有 touch 事件，这里把滚轮与鼠标拖动映射为滚动或合成 touch 事件。
  (function installMouseInputCompat() {
    if (typeof window === 'undefined' || typeof document === 'undefined')
      return

    var TOUCH_ID = 1
    var DRAG_THRESHOLD = 6
    var SWIPE_DISTANCE = 96
    var WHEEL_TRIGGER = 40
    var WHEEL_COOLDOWN_MS = 520
    var SKIP_DRAG_SELECTOR = 'button,a,input,textarea,select,option,label,[contenteditable="true"],video,audio'
    var SCROLLABLE_OVERFLOW = { auto: true, scroll: true, overlay: true }

    function elementOf(target) {
      return target && target.nodeType === 1 ? target : (document.body || document.documentElement)
    }

    function scrollCandidate(node, dx, dy) {
      if (!node || node.nodeType !== 1)
        return null
      var style = window.getComputedStyle(node)
      var root = node === document.scrollingElement || node === document.documentElement || node === document.body
      var allowY = SCROLLABLE_OVERFLOW[style.overflowY] === true || (root && style.overflowY === 'visible')
      var allowX = SCROLLABLE_OVERFLOW[style.overflowX] === true || (root && style.overflowX === 'visible')
      if (root) {
        var htmlStyle = window.getComputedStyle(document.documentElement)
        var bodyStyle = document.body ? window.getComputedStyle(document.body) : htmlStyle
        if (htmlStyle.overflowY === 'hidden' || bodyStyle.overflowY === 'hidden')
          allowY = false
        if (htmlStyle.overflowX === 'hidden' || bodyStyle.overflowX === 'hidden')
          allowX = false
      }
      if (dy && allowY && node.scrollHeight > node.clientHeight + 1) {
        if ((dy < 0 && node.scrollTop > 0) || (dy > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1))
          return { axis: 'y', element: node }
      }
      if (dx && allowX && node.scrollWidth > node.clientWidth + 1) {
        if ((dx < 0 && node.scrollLeft > 0) || (dx > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1))
          return { axis: 'x', element: node }
      }
      return null
    }

    function findScrollable(target, dx, dy) {
      var node = elementOf(target)
      while (node && node !== document.body && node !== document.documentElement) {
        var found = scrollCandidate(node, dx, dy)
        if (found)
          return found
        node = node.parentElement
      }
      var root = document.scrollingElement || document.documentElement
      var rootFound = scrollCandidate(root, dx, dy)
      if (rootFound)
        return rootFound
      if (document.body && document.body !== root)
        return scrollCandidate(document.body, dx, dy)
      return null
    }

    function dispatchTouch(type, target, x, y, active) {
      var node = elementOf(target)
      var touchInit = {
        identifier: TOUCH_ID,
        target: node,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        pageX: x + (window.scrollX || 0),
        pageY: y + (window.scrollY || 0),
      }
      var touch
      try {
        touch = typeof Touch === 'function' ? new Touch(touchInit) : touchInit
      } catch (error) {
        touch = touchInit
      }
      var init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        touches: active ? [touch] : [],
        targetTouches: active ? [touch] : [],
        changedTouches: [touch],
      }
      var event
      try {
        event = typeof TouchEvent === 'function'
          ? new TouchEvent(type, init)
          : new Event(type, { bubbles: true, cancelable: true, composed: true })
      } catch (error) {
        event = new Event(type, { bubbles: true, cancelable: true, composed: true })
      }
      if (typeof TouchEvent !== 'function') {
        try {
          Object.defineProperties(event, {
            touches: { value: init.touches },
            targetTouches: { value: init.targetTouches },
            changedTouches: { value: init.changedTouches },
          })
        } catch (error) {
          // 构造受限时忽略，页面仍可收到事件类型
        }
      }
      return node.dispatchEvent(event)
    }

    function clearSelection() {
      try {
        var selection = window.getSelection()
        if (selection && selection.removeAllRanges)
          selection.removeAllRanges()
      } catch (error) {
        // 忽略
      }
    }

    // ---- 滚轮：可原生滚动则放行，否则合成一次 touch 滑动 ----
    var wheelDX = 0
    var wheelDY = 0
    var wheelCooldownUntil = 0
    var wheelResetTimer = 0

    function resetWheelAccum() {
      wheelDX = 0
      wheelDY = 0
      if (wheelResetTimer) {
        clearTimeout(wheelResetTimer)
        wheelResetTimer = 0
      }
    }

    function onWheel(event) {
      if (event.ctrlKey || event.metaKey)
        return
      var scale = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? window.innerHeight : 1)
      var dx = (event.deltaX || 0) * scale
      var dy = (event.deltaY || 0) * scale
      if (!dx && !dy)
        return
      if (findScrollable(event.target, dx, dy))
        return
      event.preventDefault()
      var now = Date.now()
      if (now < wheelCooldownUntil)
        return
      wheelDX += dx
      wheelDY += dy
      if (wheelResetTimer)
        clearTimeout(wheelResetTimer)
      wheelResetTimer = setTimeout(resetWheelAccum, 140)
      if (Math.abs(wheelDX) < WHEEL_TRIGGER && Math.abs(wheelDY) < WHEEL_TRIGGER)
        return
      var vertical = Math.abs(wheelDY) >= Math.abs(wheelDX)
      var delta = vertical ? wheelDY : wheelDX
      var distance = Math.min(220, Math.max(SWIPE_DISTANCE, Math.abs(delta) * 0.8)) * (delta >= 0 ? 1 : -1)
      var target = elementOf(event.target)
      var startX = event.clientX
      var startY = event.clientY
      var endX = vertical ? startX : startX - distance
      var endY = vertical ? startY - distance : startY
      dispatchTouch('touchstart', target, startX, startY, true)
      dispatchTouch('touchmove', target, startX + (endX - startX) * 0.5, startY + (endY - startY) * 0.5, true)
      dispatchTouch('touchend', target, endX, endY, false)
      resetWheelAccum()
      wheelCooldownUntil = now + WHEEL_COOLDOWN_MS
      clearSelection()
    }

    // ---- 按住拖动：优先拖动原生滚动容器，否则合成 touchstart/move/end ----
    var drag = null
    var suppressClickUntil = 0

    function onMouseDown(event) {
      if (event.button !== 0 || event.ctrlKey || event.metaKey)
        return
      var target = elementOf(event.target)
      if (target.closest && target.closest(SKIP_DRAG_SELECTOR))
        return
      drag = {
        target: target,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        mode: null,
        scroll: null,
        startScrollTop: 0,
        startScrollLeft: 0,
      }
    }

    function beginDragMode(event, dx, dy) {
      var scroll = findScrollable(drag.target, -dx, -dy)
      if (scroll) {
        drag.mode = 'scroll'
        drag.scroll = scroll
        drag.startScrollTop = scroll.element.scrollTop
        drag.startScrollLeft = scroll.element.scrollLeft
      } else {
        drag.mode = 'touch'
        dispatchTouch('touchstart', drag.target, drag.startX, drag.startY, true)
      }
      clearSelection()
      if (event.cancelable)
        event.preventDefault()
    }

    function onMouseMove(event) {
      if (!drag)
        return
      var x = event.clientX
      var y = event.clientY
      if (!drag.mode) {
        var dx = x - drag.startX
        var dy = y - drag.startY
        if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD)
          return
        beginDragMode(event, dx, dy)
      }
      drag.lastX = x
      drag.lastY = y
      if (drag.mode === 'scroll') {
        var scroll = drag.scroll
        if (scroll.axis === 'y')
          scroll.element.scrollTop = drag.startScrollTop - (y - drag.startY)
        else
          scroll.element.scrollLeft = drag.startScrollLeft - (x - drag.startX)
      } else if (drag.mode === 'touch') {
        dispatchTouch('touchmove', drag.target, x, y, true)
      }
      if (event.cancelable)
        event.preventDefault()
    }

    function finishDrag(event, cancel) {
      if (!drag)
        return
      var current = drag
      drag = null
      if (!current.mode)
        return
      if (current.mode === 'touch') {
        var x = event && typeof event.clientX === 'number' ? event.clientX : current.lastX
        var y = event && typeof event.clientY === 'number' ? event.clientY : current.lastY
        if (cancel) {
          dispatchTouch('touchcancel', current.target, x, y, false)
        } else {
          dispatchTouch('touchmove', current.target, x, y, true)
          dispatchTouch('touchend', current.target, x, y, false)
        }
        suppressClickUntil = Date.now() + 260
      }
      if (event && event.cancelable)
        event.preventDefault()
    }

    window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mousemove', onMouseMove, true)
    window.addEventListener('mouseup', function (event) { finishDrag(event, false) }, true)
    window.addEventListener('click', function (event) {
      if (Date.now() < suppressClickUntil) {
        suppressClickUntil = 0
        event.preventDefault()
        event.stopPropagation()
      }
    }, true)
    window.addEventListener('blur', function () { finishDrag(null, true) })
    window.addEventListener('dragstart', function (event) { event.preventDefault() }, true)
  })()
})();"##;

/// 打开网页分享：h5.48.cn 走应用内带 bridge 的窗口；其他 http(s) 外链仍交系统浏览器。
pub fn open_share_web(app: &AppHandle, raw_url: &str, payload: &Value) -> Result<(), String> {
    let url = raw_url.trim();
    if !is_pocket_share_web_url(url) {
        if is_http_web_url(url) {
            open_in_browser(url);
        }
        return Ok(());
    }

    if let Some(existing) = app.get_webview_window(SHARE_WINDOW_LABEL) {
        if let Ok(parsed) = tauri::Url::parse(url) {
            let _ = existing.navigate(parsed);
        }
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let parsed = tauri::Url::parse(url).map_err(|err| format!("网页分享链接无效: {err}"))?;
    let script = build_share_bridge_script(payload);
    let user_agent = crate::identity::site_user_agent();
    let app_for_new_window = app.clone();

    let window = WebviewWindowBuilder::new(
        app,
        SHARE_WINDOW_LABEL,
        WebviewUrl::External(parsed.clone()),
    )
    .title(SHARE_WINDOW_TITLE)
    .inner_size(430.0, 860.0)
    .min_inner_size(360.0, 520.0)
    .resizable(true)
    .visible(false)
    .incognito(true)
    .background_color(tauri::window::Color(255, 255, 255, 255))
    .user_agent(&user_agent)
    .initialization_script(script)
    .on_navigation(|target| {
        let raw = target.as_str();
        if is_pocket_share_web_url(raw) || raw == "about:blank" {
            return true;
        }
        if is_http_web_url(raw) {
            open_in_browser(raw);
        }
        false
    })
    .on_new_window(move |target, _features| {
        let raw = target.as_str();
        if is_pocket_share_web_url(raw) {
            if let Some(win) = app_for_new_window.get_webview_window(SHARE_WINDOW_LABEL) {
                let _ = win.navigate(target);
            }
        } else if is_http_web_url(raw) {
            open_in_browser(raw);
        }
        tauri::webview::NewWindowResponse::Deny
    })
    .build()
    .map_err(|err| format!("打开网页分享窗口失败: {err}"))?;

    // 独立无痕会话 + 每次开窗前清一次，旧 H5 状态不带入；清完再导航一次确保首屏加载
    if let Err(err) = window.clear_all_browsing_data() {
        log_line(&format!("[share-web] 清理分享窗会话失败: {err}"));
    }
    let _ = window.navigate(parsed);
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// 关闭共享窗（账号切换 / 登出 / 失效 / 退出时调用，避免旧账号 token 残留）。
pub fn close_share_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SHARE_WINDOW_LABEL) {
        let _ = window.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth() -> PocketAuthState {
        PocketAuthState {
            account_id: "acc".to_string(),
            logged_in: true,
            nickname: "Mirtu".to_string(),
            avatar: "/a.jpg".to_string(),
            user_id: "8694792232".to_string(),
            mobile_masked: String::new(),
            client_profile: "pocket48".to_string(),
            plain_fallback: false,
            saved_at: 1,
        }
    }

    #[test]
    fn trusted_share_host_is_https_h5_only() {
        assert!(is_pocket_share_web_url(
            "https://h5.48.cn/2026apppage/christmas/report_star.html?starId=103679171"
        ));
        for bad in [
            "http://h5.48.cn/a",
            "https://h5.48.cn.evil.example/a",
            "https://evil.example/?next=h5.48.cn",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(!is_pocket_share_web_url(bad), "不应受信任: {bad}");
        }
    }

    #[test]
    fn external_link_gate_only_accepts_http_and_https() {
        assert!(is_http_web_url("https://www.48.cn/"));
        assert!(is_http_web_url("http://example.com/"));
        assert!(!is_http_web_url("javascript:alert(1)"));
        assert!(!is_http_web_url("file:///etc/passwd"));
        assert!(!is_http_web_url(""));
    }

    #[test]
    fn bridge_payload_matches_official_h5_shape() {
        let payload =
            build_pocket_share_bridge_payload(&auth(), "secret-token", "0123456789abcdef");
        assert_eq!(payload["appInfo"]["appName"], json!("pocket48"));
        assert_eq!(payload["appInfo"]["appVersion"], json!("7.1.44"));
        assert_eq!(payload["appInfo"]["os"], json!("android"));
        assert_eq!(payload["appInfo"]["deviceId"], json!("0123456789abcdef"));
        assert_eq!(payload["userInfo"]["token"], json!("secret-token"));
        assert_eq!(
            payload["userInfo"]["userInfo"]["userId"],
            json!("8694792232")
        );
        assert_eq!(payload["userInfo"]["userInfo"]["nickname"], json!("Mirtu"));
        assert_eq!(payload["userInfo"]["userInfo"]["nickName"], json!("Mirtu"));
        assert_eq!(payload["userInfo"]["userInfo"]["avatar"], json!("/a.jpg"));
        assert_eq!(payload["userInfo"]["userInfo"]["roleId"], json!(1));
        assert_eq!(
            payload["userInfo"]["userInfo"]["bigSmallInfo"]["bigUserInfo"]["userId"],
            json!("8694792232")
        );
    }

    #[test]
    fn bridge_script_embeds_payload_and_mouse_compat() {
        let script = build_share_bridge_script(&json!({
            "appInfo": { "appName": "pocket48" },
            "userInfo": { "token": "tok\n\u{2028}", "userInfo": {} },
        }));
        assert!(script.contains("window.location.hostname !== 'h5.48.cn'"));
        assert!(script.contains("window._dsbridge"));
        assert!(script.contains("snhAppInfo"));
        assert!(script.contains("snhUserInfo"));
        assert!(script.contains("addEventListener('wheel'"));
        assert!(script.contains("addEventListener('mousedown'"));
        assert!(script.contains("dispatchTouch('touchstart'"));
        assert!(script.contains("window.location.href = next.toString()"));
        assert!(!script.contains('\u{2028}'));
    }
}
