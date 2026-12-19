//! 生产数据目录接管：单实例锁、权限收紧、首次备份与标记、数据加载装配。
//!
//! 直接打开既有数据目录（同 app id 原地接管）：
//! 1. 目录与自有文件收紧为 0700 / 0600，拒绝符号链接；
//! 2. 对 `.desktop48.lock` 取独占 advisory lock；
//! 3. 仅在首次接管且已有数据时做一次备份并写 `.nsh-takeover.json`（幂等）；
//! 4. 从旧 Electron 目录导入（若目标无库且无导入标记）；
//! 5. 以 [`Database::load_production`] 加载，主库与备份都损坏时只读保护。
//!
//! Tauri 的凭证与运行态文件（`pocket48-accounts.json`、`bilibili-cookie.json` 等）
//! 不读、不写、不删，留给回滚与未迁移功能；也不参与权限收紧。

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::database::{Database, DatabaseHealth};
use crate::fsutil::{ensure_plain_path, restrict_directory, restrict_file, write_private_atomic};
use crate::identity;
use crate::legacy::{self, MigrationReport};
use crate::{clock, sha256};

pub const LOCK_FILE_NAME: &str = ".desktop48.lock";
pub const TAKEOVER_MARKER_NAME: &str = ".nsh-takeover.json";
pub const BACKUPS_DIR_NAME: &str = "backups";
/// 保留的接管备份份数（超出按名称中的 UTC 时间清理最旧的）。
pub const MAX_BACKUPS: usize = 3;

const TAKEOVER_PREFIX: &str = "takeover-";
const PRE_RESTORE_PREFIX: &str = "pre-restore-";

/// 接管时备份的数据文件；不含 Tauri 凭证与运行态。
const BACKUP_FILES: &[&str] = &[
    "database.json",
    "database.json.bak",
    "user-flags.json",
    "user-flags.json.bak",
    "pocket48-device.json",
];

/// 接管时统一收紧为 0600 的文件；不含 Tauri 凭证文件。
const MANAGED_FILES: &[&str] = &[
    "database.json",
    "database.json.bak",
    "user-flags.json",
    "user-flags.json.bak",
    "pocket48-device.json",
    LOCK_FILE_NAME,
    TAKEOVER_MARKER_NAME,
    legacy::LEGACY_MARKER_FILE,
];

/// 需要拒绝符号链接的目录内路径（含目录本身与 `backups/`）。
const CHECKED_NAMES: &[&str] = &[
    "database.json",
    "database.json.bak",
    "user-flags.json",
    "user-flags.json.bak",
    "pocket48-device.json",
    LOCK_FILE_NAME,
    TAKEOVER_MARKER_NAME,
    legacy::LEGACY_MARKER_FILE,
    BACKUPS_DIR_NAME,
];

/// 本次打开时接管步骤的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Takeover {
    /// 全新安装：无既有数据文件，不备份；已写 marker（`fresh: true`）保证幂等。
    FreshInstall,
    /// 此前已接管过：不重复备份、不导入。
    AlreadyTakenOver,
    /// 本次首次接管，已生成备份目录并写入 marker。
    BackedUp { backup_dir: PathBuf },
}

/// 写入 `.nsh-takeover.json` 的单个备份文件记录。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

/// `backups/` 下的一个可用还原点。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub name: String,
    pub path: PathBuf,
}

/// 生产数据目录的打开结果：持有目录锁、数据库与设备 ID。
/// 离开作用域时释放锁；需要落盘名单时退出前调用 `database().flush()`。
pub struct ProductionData {
    dir: PathBuf,
    _lock: File,
    database: Database,
    device_id: String,
    takeover: Takeover,
    legacy: MigrationReport,
}

impl ProductionData {
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn takeover(&self) -> &Takeover {
        &self.takeover
    }

    pub fn legacy_report(&self) -> &MigrationReport {
        &self.legacy
    }

    pub fn health(&self) -> DatabaseHealth {
        self.database.health()
    }

    /// `backups/` 下含主库的还原点，最新的在前。
    pub fn backups(&self) -> Vec<BackupSummary> {
        list_backups(&self.dir)
    }

    /// 用 `backups/<name>` 覆盖当前 `database.json` / `user-flags.json`（及对应 `.bak`），
    /// 然后重新加载数据库。覆盖前会把当前数据另存为 `backups/pre-restore-<UTC>`；
    /// 备份中主库或名单无法解析时拒绝恢复，不改动当前文件。设备 ID 不在恢复范围内。
    pub fn restore_backup(&mut self, name: &str) -> Result<(), String> {
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name == "."
            || name == ".."
        {
            return Err("备份名称无效".to_string());
        }
        let backup = self
            .backups()
            .into_iter()
            .find(|entry| entry.name == name)
            .ok_or_else(|| format!("未找到备份 {name}"))?;
        let db_bytes = read_backup_json(&backup.path.join("database.json"), "database.json")?
            .ok_or_else(|| format!("备份 {name} 缺少 database.json"))?;
        let flags_bytes =
            read_backup_json(&backup.path.join("user-flags.json"), "user-flags.json")?;
        let mut paired = Vec::new();
        for file in ["database.json.bak", "user-flags.json.bak"] {
            let bytes = read_backup_json(&backup.path.join(file), file)?;
            paired.push((file, bytes));
        }

        save_pre_restore(&self.dir)?;

        write_private_atomic(
            &self.dir.join("database.json"),
            &db_bytes,
            "restore",
            "database.json",
        )?;
        sync_optional_file(&self.dir.join("user-flags.json"), flags_bytes.as_deref())?;
        for (file, bytes) in paired {
            sync_optional_file(&self.dir.join(file), bytes.as_deref())?;
        }
        restrict_directory(&self.dir)?;
        tighten_managed_files(&self.dir)?;
        self.database = Database::load_production(self.dir.join("database.json"));
        Ok(())
    }
}

fn backup_stamp(name: &str) -> &str {
    let trimmed = name
        .strip_prefix(TAKEOVER_PREFIX)
        .or_else(|| name.strip_prefix(PRE_RESTORE_PREFIX))
        .unwrap_or(name);
    trimmed.split('-').next().unwrap_or(trimmed)
}

/// 列出 `backups/` 下直接子目录（非符号链接）且含普通 `database.json` 的还原点。
pub fn list_backups(dir: &Path) -> Vec<BackupSummary> {
    let root = dir.join(BACKUPS_DIR_NAME);
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut backups = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let has_database = fs::symlink_metadata(path.join("database.json"))
            .is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink());
        if has_database {
            backups.push(BackupSummary { name, path });
        }
    }
    backups.sort_by(|left, right| {
        (backup_stamp(&right.name), &right.name).cmp(&(backup_stamp(&left.name), &left.name))
    });
    backups
}

/// 读取备份中的 JSON 对象文件；不存在返回 `None`，存在但无法解析则报错。
fn read_backup_json(path: &Path, label: &str) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取备份 {label} 失败：{err}")),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(format!("备份中的 {label} 不是普通文件"));
        }
        Ok(_) => {}
    }
    let bytes = fs::read(path).map_err(|err| format!("读取备份 {label} 失败：{err}"))?;
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) if value.is_object() => Ok(Some(bytes)),
        _ => Err(format!("备份中的 {label} 无法解析，拒绝恢复")),
    }
}

/// 恢复前把当前数据另存一份，避免恢复覆盖后无法回头。
fn save_pre_restore(dir: &Path) -> Result<Option<PathBuf>, String> {
    let existing: Vec<&str> = BACKUP_FILES
        .iter()
        .copied()
        .filter(|name| fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.is_file()))
        .collect();
    if existing.is_empty() {
        return Ok(None);
    }
    let backups_root = dir.join(BACKUPS_DIR_NAME);
    fs::create_dir_all(&backups_root)
        .map_err(|err| format!("无法创建备份目录 {}：{err}", backups_root.display()))?;
    restrict_directory(&backups_root)?;
    let stamp = clock::utc_stamp(SystemTime::now());
    let backup_dir = unique_child(&backups_root, PRE_RESTORE_PREFIX, &stamp);
    fs::create_dir(&backup_dir)
        .map_err(|err| format!("无法创建恢复前备份目录 {}：{err}", backup_dir.display()))?;
    restrict_directory(&backup_dir)?;
    let result = (|| -> Result<(), String> {
        for name in &existing {
            let source = dir.join(name);
            ensure_plain_path(&source)?;
            let bytes = fs::read(&source).map_err(|err| format!("读取 {name} 失败：{err}"))?;
            write_private_atomic(&backup_dir.join(name), &bytes, "pre-restore", name)?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_dir_all(&backup_dir);
        return Err(format!("保存恢复前备份失败：{err}"));
    }
    Ok(Some(backup_dir))
}

fn sync_optional_file(target: &Path, bytes: Option<&[u8]>) -> Result<(), String> {
    match bytes {
        Some(bytes) => {
            let label = target
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "文件".to_string());
            write_private_atomic(target, bytes, "restore", &label)
        }
        None => {
            if let Ok(meta) = fs::symlink_metadata(target)
                && meta.is_file()
            {
                fs::remove_file(target)
                    .map_err(|err| format!("移除 {} 失败：{err}", target.display()))?;
            }
            Ok(())
        }
    }
}

/// 打开生产数据目录；旧 Electron 数据目录按平台约定定位。
pub fn open(dir: &Path) -> Result<ProductionData, String> {
    let source = legacy::legacy_data_dir();
    open_with_legacy_source(dir, source.as_deref())
}

/// 可注入旧 Electron 目录的实现（单测与显式来源用）；`legacy_source = None` 跳过旧版导入。
pub fn open_with_legacy_source(
    dir: &Path,
    legacy_source: Option<&Path>,
) -> Result<ProductionData, String> {
    if dir.as_os_str().is_empty() {
        return Err("数据目录为空".to_string());
    }
    prepare_dir(dir)?;
    for name in CHECKED_NAMES {
        ensure_plain_path(&dir.join(name))?;
    }

    let lock = acquire_lock(dir)?;
    tighten_managed_files(dir)?;

    let marker_path = dir.join(TAKEOVER_MARKER_NAME);
    let takeover_done = fs::symlink_metadata(&marker_path).is_ok();
    let legacy = if takeover_done {
        MigrationReport::skipped("", "此前已完成接管，不再导入旧版目录")
    } else if let Some(source) = legacy_source {
        legacy::migrate_from(dir, source)
    } else {
        MigrationReport::skipped("", "未提供旧版数据目录，跳过导入")
    };

    let takeover = if takeover_done {
        Takeover::AlreadyTakenOver
    } else {
        start_takeover(dir)?
    };

    let database = Database::load_production(dir.join("database.json"));
    let device_id = identity::load_or_create_device_id(dir);
    tighten_managed_files(dir)?;

    Ok(ProductionData {
        dir: dir.to_path_buf(),
        _lock: lock,
        database,
        device_id,
        takeover,
        legacy,
    })
}

fn prepare_dir(dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(format!("数据目录不能是符号链接：{}", dir.display()));
        }
        Ok(meta) if !meta.is_dir() => {
            return Err(format!("数据目录路径不是目录：{}", dir.display()));
        }
        _ => {}
    }
    fs::create_dir_all(dir).map_err(|err| format!("无法创建数据目录 {}：{err}", dir.display()))?;
    restrict_directory(dir)
}

/// 把目录内已有的自有数据文件收紧为 0600（不触碰 Tauri 凭证等外来文件）。
fn tighten_managed_files(dir: &Path) -> Result<(), String> {
    for name in MANAGED_FILES {
        let path = dir.join(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => restrict_file(&path)?,
            _ => {}
        }
    }
    Ok(())
}

fn acquire_lock(dir: &Path) -> Result<File, String> {
    let path = dir.join(LOCK_FILE_NAME);
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(&path)
        .map_err(|err| format!("无法打开数据目录锁文件 {}：{err}", path.display()))?;
    restrict_file(&path)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(fs::TryLockError::WouldBlock) => {
            Err("另一个 Desktop48 lite 正在使用数据目录".to_string())
        }
        Err(fs::TryLockError::Error(err)) => {
            Err(format!("无法锁定数据目录 {}：{err}", dir.display()))
        }
    }
}

fn start_takeover(dir: &Path) -> Result<Takeover, String> {
    let now = SystemTime::now();
    let stamp = clock::utc_stamp(now);
    let created_at = now
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let existing: Vec<&str> = BACKUP_FILES
        .iter()
        .copied()
        .filter(|name| fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.is_file()))
        .collect();
    let marker_path = dir.join(TAKEOVER_MARKER_NAME);
    if existing.is_empty() {
        let body = json!({
            "version": 1,
            "createdAt": created_at,
            "createdAtUtc": stamp,
            "fresh": true,
            "backupDir": Value::Null,
            "files": [],
        });
        write_private_atomic(
            &marker_path,
            body.to_string().as_bytes(),
            "takeover",
            TAKEOVER_MARKER_NAME,
        )?;
        return Ok(Takeover::FreshInstall);
    }

    let backups_root = dir.join(BACKUPS_DIR_NAME);
    fs::create_dir_all(&backups_root)
        .map_err(|err| format!("无法创建备份目录 {}：{err}", backups_root.display()))?;
    restrict_directory(&backups_root)?;
    let backup_dir = unique_child(&backups_root, TAKEOVER_PREFIX, &stamp);
    fs::create_dir(&backup_dir)
        .map_err(|err| format!("无法创建接管备份目录 {}：{err}", backup_dir.display()))?;
    restrict_directory(&backup_dir)?;

    let result = (|| -> Result<(), String> {
        let mut entries = Vec::new();
        for name in &existing {
            let source = dir.join(name);
            ensure_plain_path(&source)?;
            let bytes = fs::read(&source).map_err(|err| format!("读取 {name} 失败：{err}"))?;
            let target = backup_dir.join(name);
            write_private_atomic(&target, &bytes, "backup", name)?;
            entries.push(BackupEntry {
                name: (*name).to_string(),
                bytes: bytes.len() as u64,
                sha256: sha256::hex(&bytes),
            });
        }
        let relative_backup = format!(
            "{BACKUPS_DIR_NAME}/{}",
            backup_dir
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        );
        let body = json!({
            "version": 1,
            "createdAt": created_at,
            "createdAtUtc": stamp,
            "fresh": false,
            "backupDir": relative_backup,
            "files": entries,
        });
        write_private_atomic(
            &marker_path,
            body.to_string().as_bytes(),
            "takeover",
            TAKEOVER_MARKER_NAME,
        )?;
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_dir_all(&backup_dir);
        return Err(format!("首次接管备份失败：{err}"));
    }
    prune_backups(&backups_root);
    Ok(Takeover::BackedUp { backup_dir })
}

fn unique_child(parent: &Path, prefix: &str, stamp: &str) -> PathBuf {
    let mut candidate = parent.join(format!("{prefix}{stamp}"));
    let mut suffix = 2;
    while fs::symlink_metadata(&candidate).is_ok() {
        candidate = parent.join(format!("{prefix}{stamp}-{suffix}"));
        suffix += 1;
    }
    candidate
}

/// 只清理 `backups/` 下直接子目录、且以 `takeover-` 开头的旧备份；其它内容不碰。
fn prune_backups(backups_root: &Path) {
    let Ok(entries) = fs::read_dir(backups_root) else {
        return;
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(TAKEOVER_PREFIX) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        names.push(name);
    }
    names.sort();
    names.reverse();
    for name in names.into_iter().skip(MAX_BACKUPS) {
        let _ = fs::remove_dir_all(backups_root.join(name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "desktop48-production-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fixture() -> Value {
        json!({
            "starInfo": [
                { "userId": 1, "realName": "A", "groupId": 10, "teamId": 1008 },
                { "userId": 2, "realName": "B", "groupId": 10, "teamId": 1008 }
            ],
            "teamInfo": [{ "teamId": 1008, "teamColor": "#abcdef" }],
            "groupInfo": [{ "groupId": 10, "groupName": "SNH48" }],
            "config": { "danmakuPlacement": "left" }
        })
    }

    fn write_loose(path: &Path, bytes: &[u8]) {
        fs::write(path, bytes).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
        }
    }

    fn mode(path: &Path) -> u32 {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            return fs::metadata(path).unwrap().permissions().mode() & 0o777;
        }
        #[allow(unreachable_code)]
        0
    }

    #[test]
    fn takeover_backs_up_once_and_leaves_tauri_files_alone() {
        let dir = temp_dir("takeover");
        let db_bytes = fixture().to_string().into_bytes();
        let flags_bytes = json!({ "followedMemberIds": [1] }).to_string().into_bytes();
        write_loose(&dir.join("database.json"), &db_bytes);
        write_loose(&dir.join("user-flags.json"), &flags_bytes);
        write_loose(
            &dir.join("pocket48-device.json"),
            br#"{"deviceId":"0123456789abcdef"}"#,
        );
        // Tauri 凭证：不读不写不删。
        write_loose(&dir.join("pocket48-accounts.json"), b"tauri-secrets");

        let data = open_with_legacy_source(&dir, None).unwrap();
        assert_eq!(data.device_id(), "0123456789abcdef");
        assert_eq!(data.database().member_count(), 2);
        assert_eq!(
            data.database().member_flag_ids("followed").unwrap(),
            vec![1]
        );
        let backup_dir = match data.takeover() {
            Takeover::BackedUp { backup_dir } => backup_dir.clone(),
            other => panic!("expected backup, got {other:?}"),
        };
        assert!(backup_dir.starts_with(dir.join(BACKUPS_DIR_NAME)));
        assert_eq!(
            fs::read(backup_dir.join("database.json")).unwrap(),
            db_bytes
        );
        assert_eq!(
            fs::read(backup_dir.join("user-flags.json")).unwrap(),
            flags_bytes
        );
        assert_eq!(
            fs::read(backup_dir.join("pocket48-device.json")).unwrap(),
            br#"{"deviceId":"0123456789abcdef"}"#
        );
        // 不复制 Tauri 凭证。
        assert!(!backup_dir.join("pocket48-accounts.json").exists());
        assert_eq!(
            fs::read_to_string(dir.join("pocket48-accounts.json")).unwrap(),
            "tauri-secrets"
        );

        let marker: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(TAKEOVER_MARKER_NAME)).unwrap())
                .unwrap();
        assert_eq!(marker["version"], json!(1));
        assert_eq!(marker["fresh"], json!(false));
        assert_eq!(
            marker["backupDir"],
            json!(format!(
                "backups/{}",
                backup_dir.file_name().unwrap().to_string_lossy()
            ))
        );
        let files = marker["files"].as_array().unwrap();
        let db_entry = files
            .iter()
            .find(|entry| entry["name"] == json!("database.json"))
            .unwrap();
        assert_eq!(db_entry["bytes"], json!(db_bytes.len() as u64));
        assert_eq!(db_entry["sha256"], json!(sha256::hex(&db_bytes)));

        #[cfg(unix)]
        {
            assert_eq!(mode(&dir), 0o700);
            assert_eq!(mode(&dir.join("database.json")), 0o600);
            assert_eq!(mode(&dir.join("user-flags.json")), 0o600);
            assert_eq!(mode(&dir.join("pocket48-device.json")), 0o600);
            assert_eq!(mode(&dir.join(LOCK_FILE_NAME)), 0o600);
            assert_eq!(mode(&dir.join(TAKEOVER_MARKER_NAME)), 0o600);
            assert_eq!(mode(&dir.join(BACKUPS_DIR_NAME)), 0o700);
            assert_eq!(mode(&backup_dir), 0o700);
            assert_eq!(mode(&backup_dir.join("database.json")), 0o600);
        }

        drop(data);
        let again = open_with_legacy_source(&dir, None).unwrap();
        assert_eq!(again.takeover(), &Takeover::AlreadyTakenOver);
        let backup_count = fs::read_dir(dir.join(BACKUPS_DIR_NAME)).unwrap().count();
        assert_eq!(backup_count, 1);
    }

    #[test]
    fn fresh_install_skips_backup_and_first_write_lands_private() {
        let root = temp_dir("fresh");
        let dir = root.join("data");
        let data = open_with_legacy_source(&dir, None).unwrap();
        assert_eq!(data.takeover(), &Takeover::FreshInstall);
        assert_eq!(data.health(), DatabaseHealth::Fresh);
        assert!(!dir.join(BACKUPS_DIR_NAME).exists());
        let marker: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(TAKEOVER_MARKER_NAME)).unwrap())
                .unwrap();
        assert_eq!(marker["fresh"], json!(true));
        assert_eq!(marker["files"], json!([]));

        data.database()
            .set_config("danmakuPlacement", "left")
            .unwrap();
        assert!(dir.join("database.json").exists());
        assert_eq!(
            data.database().config("danmakuPlacement").unwrap(),
            json!("left")
        );
        #[cfg(unix)]
        {
            assert_eq!(mode(&dir), 0o700);
            assert_eq!(mode(&dir.join("database.json")), 0o600);
        }
        drop(data);

        let again = open_with_legacy_source(&dir, None).unwrap();
        assert_eq!(again.takeover(), &Takeover::AlreadyTakenOver);
        assert!(!dir.join(BACKUPS_DIR_NAME).exists());
        assert_eq!(
            again.database().config("danmakuPlacement").unwrap(),
            json!("left")
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_main_recovers_and_preserves_evidence() {
        let dir = temp_dir("recover");
        fs::write(dir.join("database.json"), "{ broken").unwrap();
        let backup_bytes = fixture().to_string().into_bytes();
        fs::write(dir.join("database.json.bak"), &backup_bytes).unwrap();

        let data = open_with_legacy_source(&dir, None).unwrap();
        let preserved = match data.health() {
            DatabaseHealth::RecoveredFromBackup {
                preserved_corrupt: Some(path),
            } => path,
            other => panic!("expected recovered state, got {other:?}"),
        };
        assert_eq!(fs::read_to_string(&preserved).unwrap(), "{ broken");
        assert!(
            preserved
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("database.json.corrupt-")
        );
        #[cfg(unix)]
        assert_eq!(mode(&preserved), 0o600);
        assert_eq!(data.database().member_count(), 2);

        data.database().set_config("floatTopmost", "never").unwrap();
        // 好备份没有被损坏主库覆盖，也没有被首次写入覆盖。
        assert_eq!(
            fs::read(dir.join("database.json.bak")).unwrap(),
            backup_bytes
        );
        let main: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("database.json")).unwrap()).unwrap();
        assert_eq!(main["config"]["floatTopmost"], json!("never"));
        drop(data);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_main_and_backup_enters_read_only_protection() {
        let dir = temp_dir("readonly");
        fs::write(dir.join("database.json"), "{ broken").unwrap();
        fs::write(dir.join("database.json.bak"), "also broken").unwrap();

        let data = open_with_legacy_source(&dir, None).unwrap();
        assert!(matches!(data.health(), DatabaseHealth::ReadOnly { .. }));
        let err = data
            .database()
            .set_config("danmakuPlacement", "left")
            .unwrap_err();
        assert!(err.contains("只读保护"), "{err}");
        assert!(
            data.database()
                .save_member_data(&json!({ "starInfo": [] }))
                .is_err()
        );
        assert!(data.database().add_member_flag("followed", 1).is_err());
        // 现场原样保留：没有新文件、没有损坏副本、原文件字节不变。
        assert_eq!(
            fs::read_to_string(dir.join("database.json")).unwrap(),
            "{ broken"
        );
        assert_eq!(
            fs::read_to_string(dir.join("database.json.bak")).unwrap(),
            "also broken"
        );
        assert!(!dir.join("user-flags.json").exists());
        let corrupt_copies = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .count();
        assert_eq!(corrupt_copies, 0);
        drop(data);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn external_modification_is_rejected_until_reopen() {
        let dir = temp_dir("external");
        fs::write(dir.join("database.json"), fixture().to_string()).unwrap();
        let data = open_with_legacy_source(&dir, None).unwrap();
        data.database()
            .set_config("danmakuPlacement", "left")
            .unwrap();
        // 另一个句柄改写主库。
        fs::write(
            dir.join("database.json"),
            json!({ "starInfo": [], "config": { "danmakuPlacement": "video" } }).to_string(),
        )
        .unwrap();
        let err = data
            .database()
            .set_config("floatTopmost", "never")
            .unwrap_err();
        assert!(err.contains("被其他程序修改"), "{err}");
        assert!(
            fs::read_to_string(dir.join("database.json"))
                .unwrap()
                .contains("\"video\"")
        );
        drop(data);

        let reopened = open_with_legacy_source(&dir, None).unwrap();
        reopened
            .database()
            .set_config("floatTopmost", "never")
            .unwrap();
        let main: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("database.json")).unwrap()).unwrap();
        assert_eq!(main["config"]["floatTopmost"], json!("never"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn external_flags_modification_is_rejected() {
        let dir = temp_dir("external-flags");
        fs::write(dir.join("database.json"), fixture().to_string()).unwrap();
        let data = open_with_legacy_source(&dir, None).unwrap();
        data.database().add_member_flag("followed", 1).unwrap();
        fs::write(
            dir.join("user-flags.json"),
            json!({ "followedMemberIds": [9] }).to_string(),
        )
        .unwrap();
        // 名单写入有 300ms 防抖：真正落盘（flush）时才检查外部修改。
        data.database().add_member_flag("followed", 2).unwrap();
        let err = data.database().flush().unwrap_err();
        assert!(err.contains("被其他程序修改"), "{err}");
        assert!(
            fs::read_to_string(dir.join("user-flags.json"))
                .unwrap()
                .contains("[9]")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_is_exclusive_and_released_on_drop() {
        let dir = temp_dir("lock");
        let first = open_with_legacy_source(&dir, None).unwrap();
        let err = open_with_legacy_source(&dir, None).err().unwrap();
        assert!(err.contains("正在使用数据目录"), "{err}");
        drop(first);
        let second = open_with_legacy_source(&dir, None).unwrap();
        assert_eq!(second.takeover(), &Takeover::AlreadyTakenOver);
        drop(second);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn electron_legacy_import_runs_when_target_is_empty() {
        let root = temp_dir("legacy-import");
        let target = root.join("data");
        let source = root.join("legacy");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("database.json"), fixture().to_string()).unwrap();
        fs::write(
            source.join("pocket48-device.json"),
            br#"{"deviceId":"fedcba9876543210"}"#,
        )
        .unwrap();

        let data = open_with_legacy_source(&target, Some(&source)).unwrap();
        assert!(data.legacy_report().migrated);
        assert_eq!(data.database().member_count(), 2);
        assert_eq!(data.device_id(), "fedcba9876543210");
        assert!(target.join(legacy::LEGACY_MARKER_FILE).exists());
        assert!(matches!(data.takeover(), Takeover::BackedUp { .. }));
        drop(data);

        // 已接管：不再导入也不再备份。
        let again = open_with_legacy_source(&target, Some(&source)).unwrap();
        assert!(!again.legacy_report().migrated);
        assert_eq!(again.takeover(), &Takeover::AlreadyTakenOver);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn backup_retention_keeps_latest_three() {
        let dir = temp_dir("retention");
        fs::write(dir.join("database.json"), fixture().to_string()).unwrap();
        let backups = dir.join(BACKUPS_DIR_NAME);
        fs::create_dir_all(&backups).unwrap();
        for old in [
            "takeover-20200101T000000Z",
            "takeover-20200102T000000Z",
            "takeover-20200103T000000Z",
        ] {
            fs::create_dir(backups.join(old)).unwrap();
        }
        let data = open_with_legacy_source(&dir, None).unwrap();
        assert!(matches!(data.takeover(), Takeover::BackedUp { .. }));
        let mut names: Vec<String> = fs::read_dir(&backups)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names.len(), MAX_BACKUPS);
        assert!(!names.contains(&"takeover-20200101T000000Z".to_string()));
        assert!(names.contains(&"takeover-20200102T000000Z".to_string()));
        assert!(names.contains(&"takeover-20200103T000000Z".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_files_and_directories() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("symlink");
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let victim = outside.join("victim.json");
        fs::write(&victim, "outside").unwrap();

        // 数据文件是符号链接（路径逃逸到目录外）。
        let escaped = root.join("escaped");
        fs::create_dir_all(&escaped).unwrap();
        symlink(&victim, escaped.join("database.json")).unwrap();
        let err = open_with_legacy_source(&escaped, None).err().unwrap();
        assert!(err.contains("符号链接"), "{err}");
        assert_eq!(fs::read_to_string(&victim).unwrap(), "outside");
        assert!(!escaped.join(TAKEOVER_MARKER_NAME).exists());

        // backups 目录是符号链接。
        let backups_link = root.join("backups-link");
        fs::create_dir_all(&backups_link).unwrap();
        fs::write(backups_link.join("database.json"), fixture().to_string()).unwrap();
        symlink(&outside, backups_link.join(BACKUPS_DIR_NAME)).unwrap();
        let err = open_with_legacy_source(&backups_link, None).err().unwrap();
        assert!(err.contains("符号链接"), "{err}");
        assert!(!backups_link.join(TAKEOVER_MARKER_NAME).exists());

        // 数据目录本身是符号链接。
        let real = root.join("real");
        fs::create_dir_all(&real).unwrap();
        let link = root.join("link");
        symlink(&real, &link).unwrap();
        let err = open_with_legacy_source(&link, None).err().unwrap();
        assert!(err.contains("符号链接"), "{err}");
        assert!(!real.join(TAKEOVER_MARKER_NAME).exists());
        assert!(!real.join(LOCK_FILE_NAME).exists());

        let _ = fs::remove_dir_all(&root);
    }

    fn backup_name_of(data: &ProductionData) -> String {
        match data.takeover() {
            Takeover::BackedUp { backup_dir } => backup_dir
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            other => panic!("expected backup, got {other:?}"),
        }
    }

    #[test]
    fn restore_backup_restores_snapshot_and_saves_pre_restore_copy() {
        let dir = temp_dir("restore");
        let original = fixture().to_string().into_bytes();
        fs::write(dir.join("database.json"), &original).unwrap();
        fs::write(
            dir.join("user-flags.json"),
            json!({ "followedMemberIds": [1], "blockedMemberIds": [] }).to_string(),
        )
        .unwrap();

        let mut data = open_with_legacy_source(&dir, None).unwrap();
        let backup_name = backup_name_of(&data);
        data.database().add_member_flag("followed", 2).unwrap();
        data.database().flush().unwrap();
        data.database()
            .set_config("danmakuPlacement", "video")
            .unwrap();
        assert_eq!(
            data.database().member_flag_ids("followed").unwrap(),
            vec![1, 2]
        );
        let changed_db = fs::read(dir.join("database.json")).unwrap();

        let summaries = data.backups();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].name, backup_name);

        data.restore_backup(&backup_name).unwrap();
        assert_eq!(
            data.database().member_flag_ids("followed").unwrap(),
            vec![1]
        );
        assert_eq!(
            data.database().config("danmakuPlacement").unwrap(),
            json!("left")
        );
        assert_eq!(fs::read(dir.join("database.json")).unwrap(), original);
        assert!(matches!(data.health(), DatabaseHealth::Healthy));

        // 恢复前的数据另存为 pre-restore 备份。
        let summaries = data.backups();
        let pre_restore = summaries
            .iter()
            .find(|entry| entry.name.starts_with(PRE_RESTORE_PREFIX))
            .unwrap();
        assert_eq!(
            fs::read(pre_restore.path.join("database.json")).unwrap(),
            changed_db
        );
        assert!(pre_restore.path.join("user-flags.json").exists());
        #[cfg(unix)]
        {
            assert_eq!(mode(&pre_restore.path), 0o700);
            assert_eq!(mode(&pre_restore.path.join("database.json")), 0o600);
        }
        // 恢复后仍可正常写入。
        data.database().set_config("floatTopmost", "never").unwrap();
        drop(data);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_backup_rejects_invalid_names_and_corrupt_backup() {
        let dir = temp_dir("restore-bad");
        let original = fixture().to_string().into_bytes();
        fs::write(dir.join("database.json"), &original).unwrap();
        let mut data = open_with_legacy_source(&dir, None).unwrap();
        assert!(data.restore_backup("../escape").is_err());
        assert!(data.restore_backup("").is_err());
        assert!(data.restore_backup("missing").is_err());

        let bad_dir = dir.join(BACKUPS_DIR_NAME).join("takeover-20200101T000000Z");
        fs::create_dir_all(&bad_dir).unwrap();
        fs::write(bad_dir.join("database.json"), "{ broken").unwrap();
        let err = data
            .restore_backup("takeover-20200101T000000Z")
            .unwrap_err();
        assert!(err.contains("无法解析"), "{err}");
        assert_eq!(fs::read(dir.join("database.json")).unwrap(), original);
        drop(data);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_backup_recovers_from_read_only_protection() {
        let dir = temp_dir("restore-readonly");
        fs::write(dir.join("database.json"), fixture().to_string()).unwrap();
        let backup_name = {
            let data = open_with_legacy_source(&dir, None).unwrap();
            backup_name_of(&data)
        };
        // 主库与 .bak 都被写坏；marker 已存在，重启不会产生新备份。
        fs::write(dir.join("database.json"), "{ broken").unwrap();
        fs::write(dir.join("database.json.bak"), "also broken").unwrap();
        let mut data = open_with_legacy_source(&dir, None).unwrap();
        assert!(matches!(data.health(), DatabaseHealth::ReadOnly { .. }));
        assert!(
            data.database()
                .set_config("danmakuPlacement", "left")
                .is_err()
        );

        data.restore_backup(&backup_name).unwrap();
        assert!(matches!(data.health(), DatabaseHealth::Healthy));
        assert_eq!(data.database().member_count(), 2);
        data.database().set_config("floatTopmost", "never").unwrap();
        drop(data);
        let again = open_with_legacy_source(&dir, None).unwrap();
        assert!(matches!(again.health(), DatabaseHealth::Healthy));
        assert_eq!(
            again.database().config("floatTopmost").unwrap(),
            json!("never")
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
