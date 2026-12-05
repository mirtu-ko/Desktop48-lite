//! 播放防休眠：持有系统级断言，直到显式释放或持有者消失。
//!
//! Electron 版用 `powerSaveBlocker.start('prevent-display-sleep')`；Tauri 没有等价 API，
//! 这里按平台持有系统断言（实现统一在 `platform`）：
//! - macOS：`caffeinate -d -t`（阻止显示器休眠；带租约，持有者被强杀后自行到期）
//! - Linux：`systemd-inhibit --what=idle ... sleep`（阻止空闲休眠）
//! - Windows：`SetThreadExecutionState`（专用线程持有，释放时在同一线程清除）。

use std::collections::HashMap;
use std::sync::Mutex;

use crate::platform::{SleepBlockerHandle, acquire_sleep_blocker, release_sleep_blocker};

struct Inner {
    next_id: u32,
    /// 租约 id → 归属窗口 label
    holders: HashMap<u32, String>,
    /// 系统级防休眠句柄（`holders` 0 → 1 获取，1 → 0 释放）
    handle: Option<SleepBlockerHandle>,
}

/// 多窗口引用计数的防休眠管理器。
pub struct SleepBlocker {
    inner: Mutex<Inner>,
}

impl SleepBlocker {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                next_id: 1,
                holders: HashMap::new(),
                handle: None,
            }),
        }
    }

    /// 按窗口 `owner` 申请一条防休眠租约，返回独立 id。
    pub fn prevent(&self, owner: &str) -> Result<u32, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "防休眠状态锁已损坏".to_string())?;
        if inner.handle.is_none() {
            inner.handle = Some(acquire_sleep_blocker()?);
        }
        let mut id = inner.next_id;
        while id == 0 || inner.holders.contains_key(&id) {
            id = id.wrapping_add(1);
        }
        inner.next_id = id.wrapping_add(1);
        inner.holders.insert(id, owner.to_string());
        Ok(id)
    }

    /// 释放指定 id 的租约；仅当最后一个持有者离开时才释放底层系统断言。
    pub fn allow(&self, id: u32) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.holders.remove(&id).is_none() {
            return;
        }
        if inner.holders.is_empty()
            && let Some(handle) = inner.handle.take()
        {
            release_sleep_blocker(handle);
        }
    }

    /// 窗口销毁 / 重载兜底：释放该窗口名下全部租约，返回释放条数。
    pub fn release_window(&self, owner: &str) -> usize {
        let Ok(mut inner) = self.inner.lock() else {
            return 0;
        };
        let before = inner.holders.len();
        inner.holders.retain(|_, holder| holder != owner);
        let released = before - inner.holders.len();
        if released > 0
            && inner.holders.is_empty()
            && let Some(handle) = inner.handle.take()
        {
            release_sleep_blocker(handle);
        }
        released
    }

    /// 应用退出兜底：清空全部租约并释放底层系统断言。
    pub fn cleanup(&self) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        inner.holders.clear();
        if let Some(handle) = inner.handle.take() {
            release_sleep_blocker(handle);
        }
    }
}

impl Default for SleepBlocker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn multi_window_refcount_keeps_blocker_until_last_release() {
        let blocker = SleepBlocker::new();
        let first = blocker.prevent("main").expect("caffeinate 应可用");
        let second = blocker.prevent("live:1").expect("第二窗口应分配独立 id");
        assert_ne!(first, second);
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 第一窗口释放后，第二窗口仍在播，底层断言必须保持
        blocker.allow(first);
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 未知 id 不应误杀现有断言
        blocker.allow(first.saturating_add(99));
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 最后一个窗口释放后，底层断言才释放
        blocker.allow(second);
        assert!(blocker.inner.lock().unwrap().handle.is_none());
        assert!(blocker.inner.lock().unwrap().holders.is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn release_window_drops_only_that_windows_leases() {
        let blocker = SleepBlocker::new();
        let main = blocker.prevent("main").expect("caffeinate 应可用");
        let float = blocker.prevent("live:1").expect("浮窗应分配独立 id");
        assert_ne!(main, float);
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 浮窗被销毁（页面刷新后渲染层不会再来 allow）：只回收它名下的租约
        assert_eq!(blocker.release_window("live:1"), 1);
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 主窗仍在播：再回收一次同名窗口不该误伤
        assert_eq!(blocker.release_window("live:1"), 0);
        assert!(blocker.inner.lock().unwrap().handle.is_some());

        // 主窗收尾释放，底层断言才退出
        blocker.allow(main);
        assert!(blocker.inner.lock().unwrap().handle.is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn stale_id_after_window_release_does_not_kill_others() {
        let blocker = SleepBlocker::new();
        let float = blocker.prevent("live:1").expect("caffeinate 应可用");
        let main = blocker.prevent("main").expect("主窗应分配独立 id");
        // 窗口销毁已回收浮窗租约，随后页面又发来迟到的 allow：不能误杀主窗的断言
        assert_eq!(blocker.release_window("live:1"), 1);
        blocker.allow(float);
        assert!(blocker.inner.lock().unwrap().handle.is_some());
        blocker.allow(main);
        assert!(blocker.inner.lock().unwrap().handle.is_none());
    }

    #[test]
    fn cleanup_is_safe_when_idle() {
        let blocker = SleepBlocker::new();
        blocker.cleanup();
    }
}
