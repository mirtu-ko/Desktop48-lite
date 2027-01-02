//! 数据目录的平台路径解析（平台差异唯一出口）。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

/// 解析结果：数据目录路径 + 是否允许从旧 Electron 目录导入。
pub struct ResolvedDataDir {
    pub dir: PathBuf,
    /// 只有真实应用数据目录（NSH 提供）才做旧 Electron 导入；显式覆盖与测试兜底不导入。
    pub import_legacy: bool,
    /// 测试兜底临时目录：后端实例释放时删除，避免无头测试在系统临时目录堆积。
    pub ephemeral: bool,
}

/// 数据目录：显式环境变量 > NSH 数据目录 > 测试进程临时目录。
///
/// 测试兜底目录每次调用都不同：无头测试不提供应用数据目录，避免同进程多个实例
/// 争用同一个 `.desktop48.lock`，也避免碰到真实旧版数据。
pub fn resolve_data_dir() -> Result<ResolvedDataDir, String> {
    if let Some(explicit) = std::env::var_os("DESKTOP48_DATA_DIR")
        && !explicit.is_empty()
    {
        return Ok(ResolvedDataDir {
            dir: PathBuf::from(explicit),
            import_legacy: false,
            ephemeral: false,
        });
    }
    if let Some(dir) = nsh_core::data_dir() {
        return Ok(ResolvedDataDir {
            dir,
            import_legacy: true,
            ephemeral: false,
        });
    }
    static FALLBACK_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = FALLBACK_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(ResolvedDataDir {
        dir: std::env::temp_dir().join(format!(
            "desktop48-native-nsh-data-{}-{seq}",
            std::process::id()
        )),
        import_legacy: false,
        ephemeral: true,
    })
}
