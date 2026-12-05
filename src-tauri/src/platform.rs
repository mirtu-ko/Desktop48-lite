//! 平台差异的唯一出口。
//!
//! 其它模块**不允许**再写 `#[cfg(target_os = ...)]`：需要按平台分叉的行为统统收在这里，
//! 这样「这个项目到底依赖哪些系统能力」可以一个文件看完，砍平台 / 加平台也只动这里。
//!
//! 目前收编的几件小事：防休眠的外部工具、打开外部程序、大小写敏感、
//! 旧 Electron 版的数据目录、窗口未读角标同步。

use std::path::PathBuf;
use std::process::Command;
#[cfg(target_os = "windows")]
use std::sync::OnceLock;

/// 同步主窗口未读角标：macOS 走原生角标文案（超过 99 显示 `99+`），Linux 走原生数字角标，Windows 走任务栏静态红点 Overlay Icon。
pub fn sync_window_unread_badge(window: &tauri::WebviewWindow, total: i64) {
    #[cfg(target_os = "windows")]
    {
        let icon = (total > 0).then(windows_unread_badge_icon);
        let _ = window.set_overlay_icon(icon);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = window.set_badge_label(macos_unread_badge_label(total));
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = window.set_badge_count((total > 0).then_some(total));
    }
}

/// 格式化 macOS Dock 未读角标文案：<=0 清空，1..=99 显示原数字，>99 显示 `99+`。
#[cfg(any(target_os = "macos", test))]
fn macos_unread_badge_label(total: i64) -> Option<String> {
    if total <= 0 {
        None
    } else if total > 99 {
        Some("99+".to_string())
    } else {
        Some(total.to_string())
    }
}

#[cfg(target_os = "windows")]
fn windows_unread_badge_icon() -> tauri::image::Image<'static> {
    static RED_DOT_RGBA: OnceLock<Vec<u8>> = OnceLock::new();
    let rgba = RED_DOT_RGBA.get_or_init(|| red_dot_badge_rgba(UNREAD_BADGE_SIZE));
    tauri::image::Image::new(rgba.as_slice(), UNREAD_BADGE_SIZE, UNREAD_BADGE_SIZE)
}

#[cfg(any(target_os = "windows", test))]
const UNREAD_BADGE_SIZE: u32 = 32;

/// 生成抗锯齿的红底白边圆点 RGBA8 缓冲，用于 Windows 任务栏 Overlay Icon。
#[cfg(any(target_os = "windows", test))]
fn red_dot_badge_rgba(size: u32) -> Vec<u8> {
    let mut rgba = vec![0u8; (size * size * 4) as usize];
    let center = size as f32 / 2.0;
    let outer_radius = size as f32 * 0.30;
    let inner_radius = size as f32 * 0.22;

    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 + 0.5 - center;
            let dy = y as f32 + 0.5 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let outer_alpha = (outer_radius + 0.5 - dist).clamp(0.0, 1.0);
            if outer_alpha <= 0.0 {
                continue;
            }
            let inner_mix = (inner_radius + 0.5 - dist).clamp(0.0, 1.0);
            let idx = ((y * size + x) * 4) as usize;
            rgba[idx] = 255;
            rgba[idx + 1] = (255.0 + (59.0 - 255.0) * inner_mix).round() as u8;
            rgba[idx + 2] = (255.0 + (48.0 - 255.0) * inner_mix).round() as u8;
            rgba[idx + 3] = (outer_alpha * 255.0).round() as u8;
        }
    }
    rgba
}

/// 防休眠句柄：Unix 是带租约的外部命令（见 `unix_sleep`），Windows 是持有系统状态的专用线程。
#[cfg(target_os = "windows")]
pub type SleepBlockerHandle = windows_sleep::Guard;
#[cfg(not(target_os = "windows"))]
pub type SleepBlockerHandle = unix_sleep::Guard;

/// 请求系统保持唤醒；返回的句柄必须交给 [`release_sleep_blocker`]。
pub fn acquire_sleep_blocker() -> Result<SleepBlockerHandle, String> {
    #[cfg(target_os = "windows")]
    {
        windows_sleep::acquire()
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_sleep::acquire()
    }
}

/// 释放防休眠断言；id 不匹配时由调用方决定，这里只负责清掉传入的句柄。
pub fn release_sleep_blocker(handle: SleepBlockerHandle) {
    #[cfg(target_os = "windows")]
    {
        windows_sleep::release(handle);
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_sleep::release(handle);
    }
}

#[cfg(target_os = "windows")]
mod windows_sleep {
    use std::sync::mpsc::{Sender, channel};
    use std::thread;
    use windows_sys::Win32::System::Power::{
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
    };

    /// `SetThreadExecutionState` 是线程级状态：acquire / release 必须在同一线程调用，
    /// 因此由专用线程持有状态，收到释放信号后在同一线程清除。
    pub struct Guard(Sender<()>);

    pub fn acquire() -> Result<Guard, String> {
        let (release_tx, release_rx) = channel::<()>();
        let (result_tx, result_rx) = channel::<Result<(), String>>();
        thread::Builder::new()
            .name("D48 sleep blocker".into())
            .spawn(move || {
                // SAFETY: 只传入本模块定义的位标志，无指针参数。
                let previous = unsafe {
                    SetThreadExecutionState(
                        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
                    )
                };
                let _ = result_tx.send(if previous == 0 {
                    Err("SetThreadExecutionState 调用失败".to_string())
                } else {
                    Ok(())
                });
                let _ = release_rx.recv();
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS);
                }
            })
            .map_err(|err| format!("启动防休眠线程失败: {err}"))?;
        result_rx
            .recv()
            .map_err(|_| "防休眠线程未返回结果".to_string())??;
        Ok(Guard(release_tx))
    }

    pub fn release(guard: Guard) {
        let _ = guard.0.send(());
    }
}

/// 外部命令形式的防休眠（Unix）。
///
/// 命令带租约时长：宿主进程被强杀时断言会自行到期，不会留下永久孤儿进程
/// （裸 `Child` 的 Drop 不杀子进程，靠显式 kill 兜不住 SIGKILL）。
/// 存活期间由本模块的线程在租约到期前换新，保持断言不断档。
#[cfg(not(target_os = "windows"))]
mod unix_sleep {
    use std::process::{Child, Command};
    use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
    use std::thread;
    use std::time::{Duration, Instant};

    /// 单条断言租约时长：到点后 `caffeinate -t` / 被包裹的 `sleep` 自行退出。
    const LEASE_SECS: u64 = 300;
    /// 续期检查间隔，需小于租约时长。
    const REFRESH: Duration = Duration::from_secs(60);
    /// 换新时点（租约 300s − 检查间隔 60s）：早于旧断言失效，保证不断档。
    const RENEW_AFTER: Duration = Duration::from_secs(240);

    pub struct Guard(Sender<()>);

    pub fn acquire() -> Result<Guard, String> {
        let (stop_tx, stop_rx) = channel::<()>();
        let (ready_tx, ready_rx) = channel::<Result<(), String>>();
        thread::Builder::new()
            .name("D48 sleep blocker".into())
            .spawn(move || {
                let mut child = match spawn() {
                    Ok(child) => child,
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));
                let mut renewed_at = Instant::now();
                loop {
                    // 停止信号与「句柄被丢弃」都要收掉子进程再退出
                    match stop_rx.recv_timeout(REFRESH) {
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                    // 到期换新；命令被外部杀掉也立即补一条。
                    // 换新失败就留到下一轮，不能先把旧断言扔掉。
                    let stale = renewed_at.elapsed() >= RENEW_AFTER
                        || matches!(child.try_wait(), Ok(Some(_)));
                    if stale && let Ok(fresh) = spawn() {
                        let _ = child.kill();
                        let _ = child.wait();
                        child = fresh;
                        renewed_at = Instant::now();
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
            })
            .map_err(|err| format!("启动防休眠线程失败: {err}"))?;
        ready_rx
            .recv()
            .map_err(|_| "防休眠线程未返回结果".to_string())??;
        Ok(Guard(stop_tx))
    }

    pub fn release(guard: Guard) {
        let _ = guard.0.send(());
    }

    /// 启动一条带租约的防休眠命令。
    fn spawn() -> Result<Child, String> {
        #[cfg(target_os = "macos")]
        {
            let lease = LEASE_SECS.to_string();
            let child = Command::new("caffeinate")
                .args(["-d", "-t", lease.as_str()])
                .spawn()
                .map_err(|err| format!("启动 caffeinate 失败: {err}"))?;
            ensure_running(child)
        }
        #[cfg(target_os = "linux")]
        {
            // systemd-inhibit 的锁跟随被包裹命令的生命周期：`sleep` 到点退出，锁随之释放。
            let lease = LEASE_SECS.to_string();
            let child = Command::new("systemd-inhibit")
                .args([
                    "--what=idle",
                    "--who=Desktop48 lite",
                    "--why=正在播放",
                    "--mode=block",
                    "sleep",
                    lease.as_str(),
                ])
                .spawn()
                .map_err(|err| format!("启动 systemd-inhibit 失败: {err}"))?;
            ensure_running(child)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            Err("当前平台不支持防休眠".to_string())
        }
    }

    /// 命令立刻退出（缺 caffeinate / systemd-inhibit）不该被当成成功。
    fn ensure_running(mut child: Child) -> Result<Child, String> {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("防休眠命令提前退出: {status}"));
        }
        Ok(child)
    }
}

/// 用系统默认程序打开一个路径或 URL（调用方负责先做白名单 / scheme 校验）。
///
/// 参数只通过进程参数传递，不拼 shell，避免路径或 URL 里的 `&` / `|` 被当成命令分隔符。
/// Windows 用 `rundll32`：`cmd /C start` 会把 URL 里的 `&` 当命令分隔符。
pub fn open_with_default_app(target: &str) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", target])
            .status()
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(target).status()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(target).status()
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        Err(std::io::Error::other("当前平台不支持打开外部程序"))
    }
}

/// Windows 下隐藏控制台子进程窗口（如 `ffmpeg.exe`）。
pub fn hide_console_window(command: &mut tokio::process::Command) {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = command;
    }
}

/// 文件系统是否按大小写不敏感比较（Windows）。
pub fn path_case_insensitive() -> bool {
    cfg!(target_os = "windows")
}

/// 旧 Electron 版的数据目录（`app.getPath('userData')` 对应位置）。
pub fn legacy_data_dir(legacy_dir_name: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Library/Application Support"));
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")));
    #[cfg(not(any(unix, target_os = "windows")))]
    let base: Option<PathBuf> = None;

    base.map(|base| base.join(legacy_dir_name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_data_dir_joins_the_app_name() {
        let dir = legacy_data_dir("Desktop48");
        if let Some(dir) = dir {
            assert!(dir.ends_with("Desktop48"), "{dir:?}");
        }
    }

    #[test]
    fn red_dot_badge_rgba_renders_centered_red_circle_with_white_border() {
        let size = UNREAD_BADGE_SIZE;
        let rgba = red_dot_badge_rgba(size);
        assert_eq!(rgba.len(), (size * size * 4) as usize);

        // 四角保持全透明
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);

        // 圆心为不透明红色
        let center_idx = (((size / 2) * size + (size / 2)) * 4) as usize;
        assert_eq!(rgba[center_idx], 255);
        assert_eq!(rgba[center_idx + 1], 59);
        assert_eq!(rgba[center_idx + 2], 48);
        assert_eq!(rgba[center_idx + 3], 255);

        // 外环为白色描边（center + ~26% 半径处）
        let ring_x = (size as f32 * 0.5 + size as f32 * 0.26) as u32;
        let ring_idx = (((size / 2) * size + ring_x) * 4) as usize;
        assert_eq!(&rgba[ring_idx..ring_idx + 4], &[255, 255, 255, 255]);
    }

    #[test]
    fn macos_unread_badge_label_caps_above_99() {
        assert_eq!(macos_unread_badge_label(-1), None);
        assert_eq!(macos_unread_badge_label(0), None);
        assert_eq!(macos_unread_badge_label(1).as_deref(), Some("1"));
        assert_eq!(macos_unread_badge_label(99).as_deref(), Some("99"));
        assert_eq!(macos_unread_badge_label(100).as_deref(), Some("99+"));
        assert_eq!(macos_unread_badge_label(999).as_deref(), Some("99+"));
    }
}
