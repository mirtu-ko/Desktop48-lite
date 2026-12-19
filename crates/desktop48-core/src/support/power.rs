//! 播放期间的防休眠租约（平台差异唯一出口）。
//!
//! macOS 用系统 `caffeinate` 在租约持有期间阻止空闲休眠；其他平台暂不支持，
//! 调用返回 `Ok(false)` 表示未持有租约。

/// 按 owner 持有/释放防休眠租约；返回释放后是否仍有其他 owner 持有。
pub fn set_prevent_sleep(owner: &str, enabled: bool) -> Result<bool, String> {
    let owner = owner.trim().to_string();
    if owner.is_empty() {
        return Err("防休眠租约 owner 不能为空".to_string());
    }
    imp::set(&owner, enabled)
}

#[cfg(target_os = "macos")]
mod imp {
    use std::collections::HashSet;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Mutex, OnceLock};

    struct WakeState {
        owners: HashSet<String>,
        child: Option<Child>,
    }

    fn state() -> &'static Mutex<WakeState> {
        static STATE: OnceLock<Mutex<WakeState>> = OnceLock::new();
        STATE.get_or_init(|| {
            Mutex::new(WakeState {
                owners: HashSet::new(),
                child: None,
            })
        })
    }

    pub fn set(owner: &str, enabled: bool) -> Result<bool, String> {
        let mut state = state()
            .lock()
            .map_err(|_| "防休眠状态锁已损坏".to_string())?;
        if enabled {
            if state.child.is_none() {
                let pid = std::process::id().to_string();
                let child = Command::new("/usr/bin/caffeinate")
                    .args(["-d", "-i", "-w", &pid])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|error| format!("启用防休眠失败：{error}"))?;
                state.child = Some(child);
            }
            state.owners.insert(owner.to_string());
            Ok(true)
        } else {
            state.owners.remove(owner);
            if state.owners.is_empty()
                && let Some(mut child) = state.child.take()
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            Ok(!state.owners.is_empty())
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn set(_owner: &str, _enabled: bool) -> Result<bool, String> {
        Ok(false)
    }
}
