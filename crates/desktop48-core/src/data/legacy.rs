//! 旧 Electron 数据的一次性导入（从 `src-tauri/src/migrate.rs` 下沉到共享核心）。
//!
//! 只搬「不需要重新登录就能复用」的数据：
//! - `database.json`（成员库 + 配置，配置就在这个文件的 `config` 字段里）
//! - `database.json.bak`（上一版已知良好数据，目标库损坏时的回退副本）
//! - `pocket48-device.json`（设备 ID：复用后服务端不会把用户当成新安装）
//!
//! **不搬**凭证与登录态（`pocket48-auth.json`、Tauri 的 `pocket48-accounts.json`、
//! B 站 cookie）：跨实现无法复用，首次引导重新登录。
//! 迁移幂等、只读旧目录、目标已存在则绝不覆盖，并留一份 `.legacy-migration.json` 记录。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::fsutil::{ensure_plain_path, restrict_directory, write_private_atomic};

const LEGACY_APP_DIR: &str = "Desktop48";
pub const LEGACY_MARKER_FILE: &str = ".legacy-migration.json";

const DEVICE_FILE: &str = "pocket48-device.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    /// 本次是否真的复制了文件（复查 / 无源目录时为 false）。
    pub migrated: bool,
    pub source_dir: String,
    pub files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl MigrationReport {
    pub(crate) fn skipped(source_dir: impl Into<String>, note: impl Into<String>) -> Self {
        Self {
            migrated: false,
            source_dir: source_dir.into(),
            files: Vec::new(),
            note: Some(note.into()),
        }
    }
}

/// 旧 Electron 版的数据目录（`app.getPath('userData')` 对应位置），与旧 Tauri 迁移口径一致。
pub fn legacy_data_dir() -> Option<PathBuf> {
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

    base.map(|base| base.join(LEGACY_APP_DIR))
}

/// 启动时调用：把旧目录数据搬进当前生产数据目录（`data_dir`）。
pub fn migrate_legacy_data(data_dir: &Path) -> MigrationReport {
    let Some(source) = legacy_data_dir() else {
        return MigrationReport::skipped("", "无法定位旧版数据目录");
    };
    migrate_from(data_dir, &source)
}

/// 可注入源目录的迁移实现（单测与生产接管共用）。
///
/// 只有「目标无 `database.json` 且无 `.legacy-migration.json`」时才执行；
/// 源目录只读；目标文件 0600 原子落盘；不覆盖任何已存在的目标文件。
pub fn migrate_from(data_dir: &Path, source: &Path) -> MigrationReport {
    let source_label = source.display().to_string();
    if !source.is_dir() {
        return MigrationReport::skipped(source_label, "未发现旧版数据目录（全新安装）");
    }

    let marker = data_dir.join(LEGACY_MARKER_FILE);
    let db_target = data_dir.join("database.json");
    for path in [&marker, &db_target] {
        if let Err(err) = ensure_plain_path(path) {
            return MigrationReport::skipped(source_label, format!("目标路径不可写：{err}"));
        }
    }
    if marker.exists() {
        return MigrationReport::skipped(source_label, "此前已完成迁移");
    }

    // 目标已有数据库：不覆盖（可能是用户已在新版里更新过数据）。
    if fs::symlink_metadata(&db_target).is_ok() {
        return MigrationReport::skipped(source_label, "目标目录已有数据库，跳过迁移");
    }

    // 主库损坏时用 .bak（与 Electron 的 SafeJSONFileSync 回退顺序一致）。
    let database = match read_valid_object(&source.join("database.json")) {
        Some(bytes) => Some(("database.json", bytes)),
        None => read_valid_object(&source.join("database.json.bak"))
            .map(|bytes| ("database.json.bak", bytes)),
    };

    let Some((from, database_bytes)) = database else {
        return MigrationReport::skipped(source_label, "旧版数据库不存在或无法解析，未迁移");
    };

    if let Err(err) = fs::create_dir_all(data_dir) {
        return MigrationReport::skipped(source_label, format!("创建目标目录失败: {err}"));
    }
    if let Err(err) = restrict_directory(data_dir) {
        return MigrationReport::skipped(source_label, err);
    }

    let mut files = Vec::new();
    if let Err(err) = write_private_atomic(&db_target, &database_bytes, "migrate", "database.json")
    {
        return MigrationReport::skipped(source_label, format!("写入 database.json 失败: {err}"));
    }
    files.push("database.json".to_string());
    if from != "database.json" {
        crate::app_log_line!("[migrate] 旧版主库不可解析，已从 .bak 恢复");
    }

    // .bak 只在自身可解析时复制，避免把损坏副本带进新目录。
    if from == "database.json"
        && let Some(bytes) = read_valid_object(&source.join("database.json.bak"))
        && write_private_atomic(
            &data_dir.join("database.json.bak"),
            &bytes,
            "migrate",
            "database.json.bak",
        )
        .is_ok()
    {
        files.push("database.json.bak".to_string());
    }

    // 设备 ID 单独判断：目标已存在则不覆盖（理论上前面已拦截，但保持幂等）。
    let device_target = data_dir.join(DEVICE_FILE);
    if fs::symlink_metadata(&device_target).is_err()
        && let Some(bytes) = read_valid_object(&source.join(DEVICE_FILE))
        && write_private_atomic(&device_target, &bytes, "migrate", "pocket48-device.json").is_ok()
    {
        files.push(DEVICE_FILE.to_string());
    }

    let marker_body = serde_json::json!({
        "sourceDir": source_label,
        "migratedAt": SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        "files": files,
        "skipped": [
            "pocket48-auth.json（随实现不同无法复用，需重新登录）",
            "pocket48-accounts.json / bilibili-cookie.json（凭证保留在原目录，不迁移）"
        ],
    });
    let _ = write_private_atomic(
        &marker,
        marker_body.to_string().as_bytes(),
        "migrate",
        LEGACY_MARKER_FILE,
    );

    crate::app_log_line!(
        "[migrate] 已从 {} 迁移 {} 个文件: {}",
        source_label,
        files.len(),
        files.join(", ")
    );

    MigrationReport {
        migrated: true,
        source_dir: source_label,
        files,
        note: None,
    }
}

/// 读文件并要求是 JSON 对象：宁可不迁移，也不把坏数据放进新目录；拒绝符号链接。
fn read_valid_object(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value.is_object().then_some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "desktop48-legacy-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_json(path: &Path, value: serde_json::Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value.to_string()).unwrap();
    }

    #[test]
    fn copies_database_and_device_id_without_touching_source() {
        let source = temp_dir("src");
        let target = temp_dir("dst");
        write_json(
            &source.join("database.json"),
            json!({ "config": { "danmakuPlacement": "video" }, "starInfo": [] }),
        );
        write_json(&source.join("database.json.bak"), json!({ "config": {} }));
        write_json(
            &source.join("pocket48-device.json"),
            json!({ "deviceId": "0123456789abcdef" }),
        );
        let source_before: Vec<_> = fs::read_dir(&source)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();

        let report = migrate_from(&target, &source);
        assert!(report.migrated);
        assert!(report.files.contains(&"database.json".to_string()));
        assert!(report.files.contains(&"pocket48-device.json".to_string()));
        assert!(target.join(".legacy-migration.json").exists());
        assert_eq!(
            fs::read_to_string(target.join("pocket48-device.json")).unwrap(),
            "{\"deviceId\":\"0123456789abcdef\"}"
        );
        // 源目录只读：文件集合不变。
        let source_after: Vec<_> = fs::read_dir(&source)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(source_before.len(), source_after.len());

        // 幂等：第二次不再复制。
        let second = migrate_from(&target, &source);
        assert!(!second.migrated);
        assert!(second.note.is_some());

        let _ = fs::remove_dir_all(&source);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn falls_back_to_bak_when_main_is_corrupt() {
        let source = temp_dir("src-bak");
        let target = temp_dir("dst-bak");
        fs::write(source.join("database.json"), "{ broken").unwrap();
        write_json(&source.join("database.json.bak"), json!({ "config": {} }));

        let report = migrate_from(&target, &source);
        assert!(report.migrated);
        assert!(read_valid_object(&target.join("database.json")).is_some());

        let _ = fs::remove_dir_all(&source);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn does_not_overwrite_existing_target_database() {
        let source = temp_dir("src-exist");
        let target = temp_dir("dst-exist");
        write_json(&source.join("database.json"), json!({ "starInfo": [1] }));
        write_json(&target.join("database.json"), json!({ "starInfo": [] }));

        let report = migrate_from(&target, &source);
        assert!(!report.migrated);
        assert_eq!(
            fs::read_to_string(target.join("database.json")).unwrap(),
            "{\"starInfo\":[]}"
        );

        let _ = fs::remove_dir_all(&source);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn legacy_dir_points_at_electron_app_folder() {
        if let Some(dir) = legacy_data_dir() {
            assert!(dir.ends_with(LEGACY_APP_DIR));
        }
    }

    #[test]
    fn missing_source_is_not_an_error() {
        let target = temp_dir("dst-missing").join("data");
        let source = temp_dir("src-missing").join("absent");
        let report = migrate_from(&target, &source);
        assert!(!report.migrated);
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn migrated_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let source = temp_dir("src-perm");
        let target = temp_dir("dst-perm").join("data");
        write_json(&source.join("database.json"), json!({ "starInfo": [] }));
        write_json(
            &source.join("pocket48-device.json"),
            json!({ "deviceId": "0123456789abcdef" }),
        );
        assert!(migrate_from(&target, &source).migrated);
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&target), 0o700);
        assert_eq!(mode(&target.join("database.json")), 0o600);
        assert_eq!(mode(&target.join("pocket48-device.json")), 0o600);
        assert_eq!(mode(&target.join(LEGACY_MARKER_FILE)), 0o600);
        let _ = fs::remove_dir_all(&source);
        let _ = fs::remove_dir_all(target.parent().unwrap());
    }
}
