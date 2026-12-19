//! 数据目录里的直播录制任务：RTMP → FLV 落盘、状态持久化与文件管理。
//!
//! 每个任务一个独立线程 + current_thread Tokio runtime；进度直接写在共享内存里，
//! 供 UI 轮询。任务清单落在 `<数据目录>/recordings/recording-tasks.json`，重启可恢复。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::media::safe_live_id;
use crate::recording::record_rtmp_to_flv;

/// 录制任务的可持久化状态。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RecordingTask {
    pub live_id: String,
    /// `recording` / `stopping` / `stopped` / `completed` / `failed` / `interrupted`。
    pub state: String,
    pub bytes: i64,
    pub elapsed_ms: i64,
    pub file_name: String,
    /// 产物所在目录（用户下载目录）；旧版记录为空时回退数据目录 recordings/。
    #[serde(default)]
    pub save_directory: String,
    pub started_at_ms: i64,
    pub error: Option<String>,
}

struct Entry {
    cancel: Option<tokio::sync::watch::Sender<bool>>,
    info: RecordingTask,
}

/// 数据目录内录制任务的拥有者；克隆共享同一份任务表。
#[derive(Clone)]
pub struct RecordingTasks {
    data_dir: PathBuf,
    entries: Arc<Mutex<std::collections::HashMap<String, Entry>>>,
    /// 串行化任务清单的“取最新快照 → 写临时文件 → rename”，避免并发落盘丢记录或写坏 JSON。
    persist_lock: Arc<Mutex<()>>,
}

static CATALOG_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

impl RecordingTasks {
    /// 从数据目录恢复任务清单（含旧版孤立的 FLV 归档与中断任务标记）。
    pub fn load(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            entries: Arc::new(Mutex::new(load_recordings(data_dir))),
            persist_lock: Arc::new(Mutex::new(())),
        }
    }

    /// 当前状态（已存在的录制任务直接返回，不重复开线程）。
    pub fn status(&self, live_id: &str) -> Option<RecordingTask> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(live_id)
            .map(|entry| entry.info.clone())
    }

    /// 为一次真实直播拉流建立录制任务（默认落盘到数据目录 recordings/，兼容旧调用）。
    pub fn start(&self, recording_id: &str, input_url: &str) -> Result<RecordingTask, String> {
        let directory = self.data_dir.join("recordings");
        self.start_in_dir(recording_id, input_url, &directory)
    }

    /// 为一次真实直播拉流建立录制任务，产物写入指定保存目录（用户下载目录）。
    pub fn start_in_dir(
        &self,
        recording_id: &str,
        input_url: &str,
        directory: &Path,
    ) -> Result<RecordingTask, String> {
        self.start_named_in_dir(recording_id, input_url, directory, None)
    }

    /// 指定展示文件名的录制任务（原版命名：`主播名 YYYYMMDDHHmm.flv`）。
    pub fn start_named_in_dir(
        &self,
        recording_id: &str,
        input_url: &str,
        directory: &Path,
        requested_name: Option<&str>,
    ) -> Result<RecordingTask, String> {
        let directory = directory.to_path_buf();
        fs::create_dir_all(&directory).map_err(|error| format!("创建录制目录失败：{error}"))?;
        let requested = match requested_name
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            Some(name) => {
                validate_file_name(name)?;
                if name.to_ascii_lowercase().ends_with(".flv") {
                    name.to_string()
                } else {
                    format!("{name}.flv")
                }
            }
            None => format!("desktop48-{}-{}.flv", safe_live_id(recording_id), now_ms()),
        };
        let file_name = unique_recording_file_name(&directory, &requested);
        let file_path = directory.join(&file_name);
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let initial = RecordingTask {
            live_id: recording_id.to_string(),
            state: "recording".to_string(),
            bytes: 0,
            elapsed_ms: 0,
            file_name,
            save_directory: directory.to_string_lossy().into_owned(),
            started_at_ms: now_ms(),
            error: None,
        };
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.insert(
                recording_id.to_string(),
                Entry {
                    cancel: Some(cancel_tx),
                    info: initial.clone(),
                },
            );
        }
        let catalog_path = recording_catalog_path(&self.data_dir);
        persist_recordings(&catalog_path, &self.entries, &self.persist_lock);
        let thread_recordings = self.entries.clone();
        let thread_persist_lock = self.persist_lock.clone();
        let thread_id = recording_id.to_string();
        let input_url = input_url.to_string();
        let spawn_result = std::thread::Builder::new()
            .name("desktop48-recording".to_string())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        let mut map = thread_recordings
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if let Some(entry) = map.get_mut(&thread_id) {
                            entry.info.state = "failed".to_string();
                            entry.info.error = Some(format!("创建录制运行时失败：{error}"));
                            entry.cancel = None;
                        }
                        drop(map);
                        let _ = persist_recordings_to(
                            &catalog_path,
                            &thread_recordings,
                            &thread_persist_lock,
                        );
                        return;
                    }
                };
                let progress_recordings = thread_recordings.clone();
                let progress_id = thread_id.clone();
                let result = runtime.block_on(record_rtmp_to_flv(
                    &input_url,
                    &file_path,
                    cancel_rx,
                    |bytes, elapsed_ms| {
                        let mut map = progress_recordings
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if let Some(entry) = map.get_mut(&progress_id) {
                            entry.info.bytes = bytes as i64;
                            entry.info.elapsed_ms = i64::from(elapsed_ms);
                        }
                    },
                ));
                let mut map = thread_recordings
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(entry) = map.get_mut(&thread_id) {
                    entry.cancel = None;
                    match result {
                        Ok(outcome) => {
                            entry.info.bytes = outcome.bytes as i64;
                            entry.info.elapsed_ms = i64::from(outcome.elapsed_ms);
                            entry.info.state = if entry.info.state == "stopping" {
                                "stopped".to_string()
                            } else {
                                "completed".to_string()
                            };
                            entry.info.error = None;
                        }
                        Err(error) => {
                            entry.info.state = if entry.info.state == "stopping" {
                                "stopped".to_string()
                            } else {
                                "failed".to_string()
                            };
                            entry.info.error = Some(error);
                        }
                    }
                }
                drop(map);
                let _ =
                    persist_recordings_to(&catalog_path, &thread_recordings, &thread_persist_lock);
            });
        if let Err(error) = spawn_result {
            self.entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(recording_id);
            return Err(format!("启动录制线程失败：{error}"));
        }
        Ok(initial)
    }

    /// 所有任务，按开始时间倒序。
    pub fn list(&self) -> Vec<RecordingTask> {
        let mut list: Vec<RecordingTask> = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|entry| entry.info.clone())
            .collect();
        list.sort_by_key(|info| -info.started_at_ms);
        list
    }

    /// 请求取消一个任务并立刻返回当前状态。
    pub fn stop(&self, live_id: &str) -> Result<RecordingTask, String> {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = map
            .get_mut(live_id)
            .ok_or_else(|| "没有找到该直播的录制任务".to_string())?;
        if entry.info.state == "recording" {
            if let Some(cancel) = &entry.cancel {
                let _ = cancel.send(true);
            }
            entry.info.state = "stopping".to_string();
        }
        Ok(entry.info.clone())
    }

    /// 把已登记的文件名解析为该任务保存目录内的绝对路径；拒绝路径分隔、穿越与符号链接。
    pub fn file_path(&self, file_name: &str) -> Result<PathBuf, String> {
        validate_file_name(file_name)?;
        let save_directory = {
            let entries = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = entries
                .values()
                .find(|entry| entry.info.file_name == file_name)
            else {
                return Err("没有找到该录制任务".to_string());
            };
            entry.info.save_directory.clone()
        };
        let directory = if save_directory.trim().is_empty() {
            if self.data_dir.as_os_str().is_empty() {
                return Err("数据目录不可用".to_string());
            }
            self.data_dir.join("recordings")
        } else {
            PathBuf::from(save_directory)
        };
        let file = directory.join(file_name);
        let metadata =
            fs::symlink_metadata(&file).map_err(|_| "录制文件不存在或已被移除".to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("录制文件不是保存目录内的普通文件".to_string());
        }
        let canonical_dir =
            fs::canonicalize(&directory).map_err(|error| format!("无法定位录制目录：{error}"))?;
        let canonical_file =
            fs::canonicalize(&file).map_err(|error| format!("无法定位录制文件：{error}"))?;
        if !canonical_file.starts_with(&canonical_dir) {
            return Err("录制文件不在保存目录内".to_string());
        }
        Ok(canonical_file)
    }

    /// 任务中心「移除」：只移除任务记录（保留已录文件）；进行中的任务必须先停止。
    pub fn forget(&self, live_id: &str) -> Result<Vec<RecordingTask>, String> {
        let live_id = live_id.trim();
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = map.get(live_id) else {
                return Err("没有找到该录制任务".to_string());
            };
            if entry.info.state == "recording" || entry.info.state == "stopping" {
                return Err("录制任务仍在进行，请先停止并等待收尾".to_string());
            }
            map.remove(live_id);
        }
        let catalog_path = recording_catalog_path(&self.data_dir);
        persist_recordings_to(&catalog_path, &self.entries, &self.persist_lock)?;
        Ok(self.list())
    }

    /// 删除一个已结束 / 失败 / 中断任务的录制文件与记录；进行中的任务必须先停止。
    pub fn delete(&self, file_name: &str) -> Result<Vec<RecordingTask>, String> {
        validate_file_name(file_name)?;
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let key = map
                .iter()
                .find(|(_, entry)| entry.info.file_name == file_name)
                .map(|(live_id, _)| live_id.clone())
                .ok_or_else(|| "没有找到该录制任务".to_string())?;
            let info = map
                .get(&key)
                .map(|entry| entry.info.clone())
                .ok_or_else(|| "没有找到该录制任务".to_string())?;
            if info.state == "recording" || info.state == "stopping" {
                return Err("录制任务仍在进行，请先在直播页停止并等待收尾".to_string());
            }
            let directory = if info.save_directory.trim().is_empty() {
                if self.data_dir.as_os_str().is_empty() {
                    return Err("数据目录不可用".to_string());
                }
                self.data_dir.join("recordings")
            } else {
                PathBuf::from(&info.save_directory)
            };
            let file = directory.join(file_name);
            match fs::symlink_metadata(&file) {
                Ok(metadata) => {
                    if metadata.file_type().is_symlink() || !metadata.is_file() {
                        return Err("录制文件不是保存目录内的普通文件".to_string());
                    }
                    fs::remove_file(&file).map_err(|error| format!("删除录制文件失败：{error}"))?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("无法读取录制文件信息：{error}")),
            }
            map.remove(&key);
        }
        let catalog_path = recording_catalog_path(&self.data_dir);
        persist_recordings_to(&catalog_path, &self.entries, &self.persist_lock)?;
        Ok(self.list())
    }
}

fn unique_recording_file_name(directory: &Path, requested: &str) -> String {
    if !directory.join(requested).exists() {
        return requested.to_string();
    }
    let path = Path::new(requested);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("recording");
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_else(|| ".flv".to_string());
    for counter in 1..10_000 {
        let candidate = format!("{stem}-{counter}{extension}");
        if !directory.join(&candidate).exists() {
            return candidate;
        }
    }
    format!("{stem}-{}{extension}", now_ms())
}

fn validate_file_name(file_name: &str) -> Result<(), String> {
    if file_name.is_empty()
        || file_name.starts_with('.')
        || file_name.contains(['/', '\\'])
        || file_name.contains("..")
        || Path::new(file_name).components().count() != 1
    {
        return Err("录制文件名无效".to_string());
    }
    Ok(())
}

fn recording_catalog_path(data_dir: &Path) -> PathBuf {
    data_dir.join("recordings").join("recording-tasks.json")
}

fn persist_recordings_to(
    path: &Path,
    recordings: &Arc<Mutex<std::collections::HashMap<String, Entry>>>,
    persist_lock: &Mutex<()>,
) -> Result<(), String> {
    // 锁顺序固定为 persist_lock → entries；所有调用方都在调用前释放了 entries。
    let _persist_guard = persist_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let list: Vec<RecordingTask> = {
        let mut list: Vec<RecordingTask> = recordings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|entry| entry.info.clone())
            .collect();
        list.sort_by_key(|info| -info.started_at_ms);
        list
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建录制任务目录失败：{error}"))?;
    }
    let bytes =
        serde_json::to_vec_pretty(&list).map_err(|error| format!("序列化录制任务失败：{error}"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("recording-tasks.json");
    let seq = CATALOG_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_file_name(format!(
        ".{file_name}.catalog-{}-{seq}.tmp",
        std::process::id()
    ));
    if let Err(error) = fs::write(&temp, bytes) {
        let _ = fs::remove_file(&temp);
        return Err(format!("写入录制任务目录失败：{error}"));
    }
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("落盘录制任务目录失败：{error}"));
    }
    Ok(())
}

fn persist_recordings(
    path: &Path,
    recordings: &Arc<Mutex<std::collections::HashMap<String, Entry>>>,
    persist_lock: &Mutex<()>,
) {
    if let Err(error) = persist_recordings_to(path, recordings, persist_lock) {
        crate::app_log_line!("[desktop48-preview] 保存录制任务目录失败：{error}");
    }
}

fn load_recordings(data_dir: &Path) -> std::collections::HashMap<String, Entry> {
    let directory = data_dir.join("recordings");
    let mut map: std::collections::HashMap<String, Entry> = std::collections::HashMap::new();
    let mut known_files = std::collections::BTreeSet::new();
    let catalog_path = recording_catalog_path(data_dir);
    if let Ok(raw) = fs::read_to_string(&catalog_path)
        && let Ok(mut list) = serde_json::from_str::<Vec<RecordingTask>>(&raw)
    {
        for mut info in list.drain(..) {
            if info.file_name.is_empty() || info.file_name.contains(['/', '\\']) {
                continue;
            }
            if info.save_directory.trim().is_empty() {
                info.save_directory = directory.to_string_lossy().into_owned();
            }
            let file = PathBuf::from(&info.save_directory).join(&info.file_name);
            if info.save_directory == directory.to_string_lossy() {
                known_files.insert(info.file_name.clone());
            }
            if let Ok(metadata) = fs::metadata(&file) {
                info.bytes = metadata.len() as i64;
            } else if info.state == "completed" || info.state == "stopped" {
                info.state = "failed".to_string();
                info.error = Some("录制文件已不在保存目录中".to_string());
            }
            if info.state == "recording" || info.state == "stopping" {
                info.state = "interrupted".to_string();
                info.error =
                    Some("上次应用退出时录制未正常收尾，已保留的 FLV 可尝试播放".to_string());
            }
            map.insert(info.live_id.clone(), Entry { cancel: None, info });
        }
    }
    // 首次升级：归档没有任务元数据的旧 FLV 文件。
    if let Ok(entries) = fs::read_dir(&directory) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".flv") || known_files.contains(&name) {
                continue;
            }
            let Some(stem) = name
                .strip_prefix("desktop48-")
                .and_then(|value| value.strip_suffix(".flv"))
            else {
                continue;
            };
            let Some((live_id, started)) = stem.rsplit_once('-') else {
                continue;
            };
            if live_id.is_empty() {
                continue;
            }
            let bytes = entry
                .metadata()
                .map(|metadata| metadata.len() as i64)
                .unwrap_or(0);
            let started_at_ms = started.parse::<i64>().unwrap_or(0);
            let owned_id = live_id.to_string();
            map.entry(owned_id.clone()).or_insert_with(|| Entry {
                cancel: None,
                info: RecordingTask {
                    live_id: owned_id,
                    state: "stopped".to_string(),
                    bytes,
                    elapsed_ms: 0,
                    file_name: name,
                    save_directory: directory.to_string_lossy().into_owned(),
                    started_at_ms,
                    error: None,
                },
            });
        }
    }
    map
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDataDir {
        root: PathBuf,
    }

    impl TempDataDir {
        fn new(name: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "desktop48-recording-tasks-{name}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&root).unwrap();
            Self { root }
        }
    }

    impl Drop for TempDataDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn recording_file_management_stays_inside_the_data_dir() {
        let data_dir = TempDataDir::new("files");
        let directory = data_dir.root.join("recordings");
        fs::create_dir_all(&directory).unwrap();
        let file_name = "demo-live.flv";
        fs::write(directory.join(file_name), b"real-flv-bytes").unwrap();
        fs::write(directory.join("active.flv"), b"still-recording").unwrap();
        let catalog = vec![
            RecordingTask {
                live_id: "demo-live".to_string(),
                state: "completed".to_string(),
                bytes: 14,
                elapsed_ms: 1000,
                file_name: file_name.to_string(),
                save_directory: String::new(),
                started_at_ms: 123,
                error: None,
            },
            RecordingTask {
                live_id: "active-live".to_string(),
                state: "recording".to_string(),
                file_name: "active.flv".to_string(),
                started_at_ms: 456,
                ..RecordingTask::default()
            },
        ];
        fs::write(
            directory.join("recording-tasks.json"),
            serde_json::to_vec(&catalog).unwrap(),
        )
        .unwrap();

        let tasks = RecordingTasks::load(&data_dir.root);
        let resolved = tasks.file_path(file_name).unwrap();
        assert!(resolved.ends_with(file_name));
        assert!(tasks.file_path("../escape.flv").is_err());
        assert!(tasks.file_path("nested/file.flv").is_err());
        let removed = tasks.delete(file_name).unwrap();
        assert_eq!(removed.len(), 1);
        assert!(!directory.join(file_name).exists());
        let persisted = fs::read_to_string(directory.join("recording-tasks.json")).unwrap();
        assert!(!persisted.contains(file_name));
        // 重新加载会把遗留的 recording 标记为 interrupted；这里直接放入进行中任务验证守卫。
        tasks.entries.lock().unwrap().insert(
            "active-live".to_string(),
            Entry {
                cancel: None,
                info: RecordingTask {
                    live_id: "active-live".to_string(),
                    state: "recording".to_string(),
                    file_name: "active.flv".to_string(),
                    started_at_ms: 456,
                    ..RecordingTask::default()
                },
            },
        );
        assert!(tasks.delete("active.flv").is_err());
        assert!(directory.join("active.flv").exists());
    }

    #[test]
    fn concurrent_catalog_persists_stay_valid_and_keep_every_task() {
        let data_dir = TempDataDir::new("concurrent-catalog");
        let tasks = RecordingTasks::load(&data_dir.root);
        let entries = tasks.entries.clone();
        let persist_lock = tasks.persist_lock.clone();
        let path = recording_catalog_path(&data_dir.root);
        let mut handles = Vec::new();
        for worker in 0..8 {
            let entries = entries.clone();
            let persist_lock = persist_lock.clone();
            let path = path.clone();
            handles.push(std::thread::spawn(move || {
                for item in 0..20 {
                    let live_id = format!("live-{worker}-{item}");
                    {
                        let mut map = entries.lock().unwrap();
                        map.insert(
                            live_id.clone(),
                            Entry {
                                cancel: None,
                                info: RecordingTask {
                                    live_id: live_id.clone(),
                                    state: "completed".to_string(),
                                    file_name: format!("{live_id}.flv"),
                                    started_at_ms: (worker * 100 + item) as i64,
                                    ..RecordingTask::default()
                                },
                            },
                        );
                    }
                    persist_recordings_to(&path, &entries, &persist_lock).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        let raw = fs::read_to_string(&path).unwrap();
        let persisted: Vec<RecordingTask> = serde_json::from_str(&raw).unwrap();
        assert_eq!(persisted.len(), 8 * 20);
        let ids: std::collections::HashSet<&str> =
            persisted.iter().map(|task| task.live_id.as_str()).collect();
        assert!(ids.contains("live-0-0"));
        assert!(ids.contains("live-7-19"));
    }
}
