//! 测试用临时目录：Drop 时递归删除，避免 `cargo test` 长期在系统临时目录残留 d48-* 目录。

use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub(crate) struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub(crate) fn new(prefix: &str) -> Self {
        Self::make(prefix, None)
    }

    pub(crate) fn with_tag(prefix: &str, tag: &str) -> Self {
        Self::make(prefix, Some(tag))
    }

    fn make(prefix: &str, tag: Option<&str>) -> Self {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = match tag {
            Some(tag) => format!("{prefix}-{tag}-{unique}-{seq}"),
            None => format!("{prefix}-{unique}-{seq}"),
        };
        Self {
            path: std::env::temp_dir().join(name),
        }
    }
}

impl Deref for TempDir {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for TempDir {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}
