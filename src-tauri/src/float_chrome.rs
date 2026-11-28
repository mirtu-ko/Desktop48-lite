//! 播放窗外观收尾：藏掉 macOS 系统交通灯（Tauri 未暴露该开关）。
//!
//! `traffic_light_position` 只在重绘时生效、`minimizable(false)` 只禁用不隐藏，
//! 透明播放窗上两个都留了按钮，所以直接调 `standardWindowButton().setHidden(true)`。

/// 必须在窗口上屏后调用；调用方在 `Resized` 时补调一次（AppKit 会复位按钮）。
#[cfg(target_os = "macos")]
pub fn hide_macos_traffic_lights(window: &tauri::WebviewWindow<tauri::Wry>) {
    use objc2_app_kit::{NSWindow, NSWindowButton};
    use tauri::Manager as _;

    let label = window.label().to_string();
    let app = window.app_handle().clone();
    let _ = window.app_handle().run_on_main_thread(move || {
        // 在主线程按 label 重新取窗口，避免异步投递期间窗口关闭造成悬垂指针 UAF。
        let Some(window) = app.get_webview_window(&label) else {
            return;
        };
        let Ok(raw) = window.ns_window() else {
            return;
        };
        // SAFETY: 指针由仍在存活的 `window.ns_window()` 在主线程现场取得。
        let ns_window: &NSWindow = unsafe { &*(raw as *const NSWindow) };
        for button in [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ] {
            if let Some(view) = ns_window.standardWindowButton(button) {
                view.setHidden(true);
            }
        }
    });
}

/// 非 macOS 空实现，调用点无需 `cfg`。
#[cfg(not(target_os = "macos"))]
pub fn hide_macos_traffic_lights(_window: &tauri::WebviewWindow<tauri::Wry>) {}
