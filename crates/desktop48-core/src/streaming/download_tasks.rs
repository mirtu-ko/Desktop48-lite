//! 回放下载任务：HLS（m3u8 → TS → MP4）原生落盘与任务状态。
//!
//! 与录制任务一样每个任务一个独立线程 + current_thread Tokio runtime，进度写入共享内存
//! 供 UI 轮询；任务状态在进程内保留到用户显式移除，停止时保留已下载的可播放 MP4。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::net::NetGate;
use serde::{Deserialize, Serialize};

pub const MAX_CONCURRENT_DOWNLOADS: usize = 5;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DownloadTask {
    pub live_id: String,
    /// `running` / `stopping` / `completed` / `stopped` / `failed`
    pub state: String,
    pub bytes: i64,
    pub elapsed: String,
    pub file_name: String,
    pub file_path: String,
    pub save_directory: String,
    pub started_at_ms: i64,
    pub error: Option<String>,
}

struct Entry {
    cancel: Arc<AtomicBool>,
    info: DownloadTask,
}

#[derive(Clone, Default)]
pub struct DownloadTasks {
    entries: Arc<Mutex<HashMap<String, Entry>>>,
    active: Arc<AtomicUsize>,
}

impl DownloadTasks {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn status(&self, live_id: &str) -> Option<DownloadTask> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(live_id.trim())
            .map(|entry| entry.info.clone())
    }

    pub fn list(&self) -> Vec<DownloadTask> {
        let mut list: Vec<DownloadTask> = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|entry| entry.info.clone())
            .collect();
        list.sort_by_key(|task| -task.started_at_ms);
        list
    }

    pub fn stop(&self, live_id: &str) -> Result<DownloadTask, String> {
        let live_id = live_id.trim();
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = map
            .get_mut(live_id)
            .ok_or_else(|| "没有找到该回放的下载任务".to_string())?;
        if entry.info.state == "running" || entry.info.state == "stopping" {
            entry.cancel.store(true, Ordering::Relaxed);
            entry.info.state = "stopping".to_string();
        }
        Ok(entry.info.clone())
    }

    /// 移除任务卡片（不删除已下载文件）；运行中的任务必须先停止。
    pub fn remove(&self, live_id: &str) -> Result<Vec<DownloadTask>, String> {
        let live_id = live_id.trim();
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = map.get(live_id) else {
                return Err("没有找到该回放的下载任务".to_string());
            };
            if entry.info.state == "running" || entry.info.state == "stopping" {
                return Err("下载任务仍在进行，请先停止并等待收尾".to_string());
            }
            map.remove(live_id);
        }
        Ok(self.list())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start(
        &self,
        live_id: &str,
        url: &str,
        filename: &str,
        save_dir: &Path,
        gate: Arc<NetGate>,
    ) -> Result<DownloadTask, String> {
        let live_id = live_id.trim();
        if live_id.is_empty() {
            return Err("回放 liveId 不能为空".to_string());
        }
        if !crate::hls::is_hls_url(url) {
            return Err("不支持的回放下载地址（仅支持 HLS m3u8）".to_string());
        }
        if !crate::net::is_allowed_http_url(url) {
            return Err("回放地址不在允许范围内".to_string());
        }
        let filename = filename.trim();
        if !is_plain_filename(filename) {
            return Err("下载文件名不合法".to_string());
        }
        std::fs::create_dir_all(save_dir).map_err(|error| format!("创建下载目录失败：{error}"))?;
        let is_restart = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(live_id)
            .map(|entry| {
                entry.info.state != "running"
                    && entry.info.state != "stopping"
                    && entry.info.file_path == save_dir.join(filename).to_string_lossy()
            })
            .unwrap_or(false);
        if self.active.load(Ordering::Relaxed) >= MAX_CONCURRENT_DOWNLOADS {
            return Err(format!(
                "下载/录制任务已达并发上限（{MAX_CONCURRENT_DOWNLOADS}），请先停止或等待部分任务完成"
            ));
        }
        let intended = save_dir.join(filename);
        let file_path = if is_restart {
            intended
        } else {
            next_available_path(&intended)
        };
        let file_name = file_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(filename)
            .to_string();
        let initial = DownloadTask {
            live_id: live_id.to_string(),
            state: "running".to_string(),
            bytes: 0,
            elapsed: crate::hls::format_elapsed(0.0),
            file_name,
            file_path: file_path.to_string_lossy().to_string(),
            save_directory: save_dir.to_string_lossy().to_string(),
            started_at_ms: now_ms(),
            error: None,
        };
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.insert(
                live_id.to_string(),
                Entry {
                    cancel: cancel.clone(),
                    info: initial.clone(),
                },
            );
        }
        self.active.fetch_add(1, Ordering::Relaxed);

        let thread_entries = self.entries.clone();
        let thread_active = self.active.clone();
        let thread_live_id = live_id.to_string();
        let url = url.to_string();
        let spawn_result = std::thread::Builder::new()
            .name("desktop48-download".to_string())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        finish_download(
                            &thread_entries,
                            &thread_live_id,
                            Err(format!("创建下载运行时失败：{error}")),
                            false,
                        );
                        thread_active.fetch_sub(1, Ordering::Relaxed);
                        return;
                    }
                };
                let progress_entries = thread_entries.clone();
                let progress_live_id = thread_live_id.clone();
                let cancel_for_run = cancel.clone();
                let result = runtime.block_on(crate::hls::download(
                    &url,
                    &file_path,
                    gate,
                    move || cancel_for_run.load(Ordering::Relaxed),
                    move |progress: crate::hls::Progress| {
                        let mut map = progress_entries
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if let Some(entry) = map.get_mut(&progress_live_id) {
                            entry.info.bytes = progress.downloaded_bytes as i64;
                            entry.info.elapsed = progress.elapsed;
                        }
                    },
                ));
                let cancelled = cancel.load(Ordering::Relaxed);
                let outcome = match result {
                    Ok(outcome) => {
                        let stopped = outcome.cancelled;
                        let mut map = thread_entries
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if let Some(entry) = map.get_mut(&thread_live_id) {
                            entry.info.bytes = outcome.bytes as i64;
                            entry.info.state = if stopped {
                                "stopped".to_string()
                            } else {
                                "completed".to_string()
                            };
                            entry.info.error = None;
                            if !file_path.exists() {
                                entry.info.file_path = String::new();
                            }
                        }
                        Ok(())
                    }
                    Err(message) => Err(message),
                };
                if let Err(message) = outcome {
                    finish_download(&thread_entries, &thread_live_id, Err(message), cancelled);
                }
                thread_active.fetch_sub(1, Ordering::Relaxed);
            });
        if let Err(error) = spawn_result {
            self.active.fetch_sub(1, Ordering::Relaxed);
            self.entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(live_id);
            return Err(format!("启动下载线程失败：{error}"));
        }
        Ok(initial)
    }
}

fn finish_download(
    entries: &Arc<Mutex<HashMap<String, Entry>>>,
    live_id: &str,
    result: Result<(), String>,
    cancelled: bool,
) {
    if let Ok(mut map) = entries.lock()
        && let Some(entry) = map.get_mut(live_id)
    {
        let error = result.err();
        if cancelled {
            entry.info.state = "stopped".to_string();
            entry.info.error = None;
        } else if error.is_some() {
            entry.info.state = "failed".to_string();
            entry.info.error = error;
        } else {
            entry.info.state = "completed".to_string();
            entry.info.error = None;
        }
        if !Path::new(&entry.info.file_path).exists() {
            entry.info.file_path = String::new();
        }
    }
}

fn is_plain_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.contains("..")
        && !name.chars().any(|ch| ch.is_control())
        && Path::new(name).components().count() == 1
}

fn next_available_path(intended: &Path) -> PathBuf {
    if !intended.exists() {
        return intended.to_path_buf();
    }
    let stem = intended
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("download");
    let extension = intended
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    let directory = intended.parent().unwrap_or_else(|| Path::new(""));
    for counter in 1..10_000 {
        let candidate = directory.join(format!("{stem}-{counter}{extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    directory.join(format!("{stem}-{}{extension}", now_ms()))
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

    #[test]
    fn rejects_unsupported_source_and_bad_names() {
        let tasks = DownloadTasks::new();
        let gate = Arc::new(NetGate::new());
        let dir = std::env::temp_dir().join(format!("d48-dl-{}", std::process::id()));
        assert!(
            tasks
                .start(
                    "1",
                    "rtmp://idol.tv.48.cn/live/a",
                    "a.mp4",
                    &dir,
                    gate.clone()
                )
                .is_err()
        );
        assert!(
            tasks
                .start(
                    "1",
                    "https://x.snh48.com/a.m3u8",
                    "../a.mp4",
                    &dir,
                    gate.clone()
                )
                .is_err()
        );
        assert!(
            tasks
                .start("", "https://x.snh48.com/a.m3u8", "a.mp4", &dir, gate)
                .is_err()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn next_available_path_avoids_overwriting_other_files() {
        let dir = std::env::temp_dir().join(format!("d48-dl-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = dir.join("replay.mp4");
        std::fs::write(&first, b"old").unwrap();
        let next = next_available_path(&first);
        assert_eq!(next, dir.join("replay-1.mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
