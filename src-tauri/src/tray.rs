//! 主窗口关闭后的后台驻留与托盘入口。
//!
//! 关闭主窗口只隐藏窗口，不结束进程；QChat、未读与提醒订阅继续运行。
//! 只有托盘“退出应用”（或系统明确退出）才进入真正的退出流程。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::AppHandle;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

use crate::app_log;

static QUITTING: AtomicBool = AtomicBool::new(false);
static TRAY_READY: AtomicBool = AtomicBool::new(false);

/// 是否已经进入显式退出流程：主窗关闭拦截据此放行。
pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// 托盘是否成功创建：失败时不拦截主窗关闭，避免应用无退出入口。
pub fn is_available() -> bool {
    TRAY_READY.load(Ordering::SeqCst)
}

fn mark_quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

/// 安装托盘：左键唤回主窗，菜单提供“显示主窗口 / 退出应用”。
///
/// 托盘创建失败（例如 Linux 桌面环境没有 StatusNotifier 支持）只记日志，不阻断启动：
/// 主窗口仍保持“关闭即隐藏”，用户可再次启动单实例唤回。
pub fn setup(app: &AppHandle) {
    let show = match MenuItem::with_id(app, "tray-show-main", "显示主窗口", true, None::<&str>)
    {
        Ok(item) => item,
        Err(err) => {
            app_log::log_line(&format!("[tray] 创建菜单项失败: {err}"));
            return;
        }
    };
    let quit = match MenuItem::with_id(app, "tray-quit", "退出应用", true, None::<&str>) {
        Ok(item) => item,
        Err(err) => {
            app_log::log_line(&format!("[tray] 创建退出菜单项失败: {err}"));
            return;
        }
    };
    let menu = match Menu::with_items(app, &[&show, &quit]) {
        Ok(menu) => menu,
        Err(err) => {
            app_log::log_line(&format!("[tray] 创建托盘菜单失败: {err}"));
            return;
        }
    };
    let mut builder = TrayIconBuilder::with_id("desktop48-main")
        .tooltip("Desktop48 lite")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show-main" => crate::windows::show_main_window(app),
            "tray-quit" => {
                mark_quitting();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::windows::show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    match builder.build(app) {
        Ok(_) => TRAY_READY.store(true, Ordering::SeqCst),
        Err(err) => app_log::log_line(&format!("[tray] 创建托盘图标失败: {err}")),
    }
}
