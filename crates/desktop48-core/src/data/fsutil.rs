//! 数据文件落盘的共享工具：0700/0600 权限、符号链接拒绝与私有原子写。
//!
//! 所有落盘都走临时文件 + fsync + rename；调用方负责业务校验。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// 与目标同目录的唯一临时文件名（含进程号与用途标签）。
pub(crate) fn atomic_temp_path(target: &Path, tag: &str) -> PathBuf {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    target.with_file_name(format!(".{name}.{tag}-{}.tmp", std::process::id()))
}

#[cfg(unix)]
pub(crate) fn restrict_file(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("无法设置文件权限 {}：{error}", path.display()))
}

#[cfg(not(unix))]
pub(crate) fn restrict_file(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
pub(crate) fn restrict_directory(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("无法设置目录权限 {}：{error}", path.display()))
}

#[cfg(not(unix))]
pub(crate) fn restrict_directory(_path: &Path) -> Result<(), String> {
    Ok(())
}

pub(crate) fn sync_parent(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        use std::fs::File;

        let _ = File::open(parent).and_then(|dir| dir.sync_all());
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub(crate) fn ensure_plain_path(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("拒绝通过符号链接读写数据文件：{}", path.display()))
        }
        _ => Ok(()),
    }
}

/// 以 0600 新建临时文件、fsync 后 rename 覆盖目标；失败时清理临时文件。
pub fn write_private_atomic(
    target: &Path,
    bytes: &[u8],
    tag: &str,
    label: &str,
) -> Result<(), String> {
    if target.as_os_str().is_empty() {
        return Err(format!("{label} 路径为空"));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建数据目录失败：{error}"))?;
    }
    ensure_plain_path(target)?;
    let temp = atomic_temp_path(target, tag);
    let _ = fs::remove_file(&temp);
    let result = (|| -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options
            .open(&temp)
            .map_err(|error| format!("创建 {} 失败：{error}", temp.display()))?;
        output
            .write_all(bytes)
            .map_err(|error| format!("写入 {label} 失败：{error}"))?;
        output
            .sync_all()
            .map_err(|error| format!("同步 {} 失败：{error}", temp.display()))?;
        drop(output);
        restrict_file(&temp)?;
        fs::rename(&temp, target)
            .map_err(|error| format!("落盘 {label} 失败 {}：{error}", target.display()))?;
        sync_parent(target);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
