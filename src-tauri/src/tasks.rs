//! 下载 / 录制任务：两组共用一套机制，差别只在产物与执行方式
//! （`downloadTask` HLS TS → MP4，`recordTask` RTMP → FLV），均由内置实现完成，不依赖外部 FFmpeg。
//!
//! 约束：`url` 必须过 `is_allowed_stream_url`；`filename` 必须是纯文件名；
//! 文件冲突时只有同一任务重启可覆盖；同一 `liveId` 的上一任务退出后才能重启；
//! 状态事件广播给全部窗口；停止时通过原子取消标记通知拉流/下载收尾。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, watch};

use crate::app_log::log_line;
use crate::net::NetGate;

/// 并发上限：达到即拒绝新任务（错误经 IPC 抛回渲染层，由 `use-tasks` 用消息提示）
pub const MAX_CONCURRENT_TASKS: usize = 5;
/// 强杀 / 取消请求的标记键
type KillFlag = Arc<std::sync::atomic::AtomicBool>;
/// 录制读超时：上游停推时拉流得自己收尾
const RECORD_IDLE_TIMEOUT: Duration = Duration::from_secs(20);
/// 录制进度上报间隔
const RECORD_PROGRESS_INTERVAL: Duration = Duration::from_millis(500);
/// 录制写盘缓冲：一路 3Mbps 直播，256KB 约 0.6s 的数据
const RECORD_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskSnapshot {
    pub live_id: String,
    /// `download` / `record`：任务列表按它区分两类任务（同一 liveId 只会有一条）。
    pub kind: String,
    pub url: String,
    pub filename: String,
    pub file_path: String,
    pub save_directory: String,
    /// `running` / `finish` / `cancelled` / `error`
    pub status: String,
    pub started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 任务事件（广播给全部窗口）。
#[derive(Debug, Clone)]
pub enum TaskEvent {
    Started {
        prefix: &'static str,
        snapshot: TaskSnapshot,
    },
    Progress {
        prefix: &'static str,
        live_id: String,
        time: String,
    },
    End {
        prefix: &'static str,
        live_id: String,
        file_path: String,
    },
    /// 任务失败结束。`cancelled` 区分「用户主动停止」与「真出错」：
    /// 两者都终止任务，但渲染层要给出不同状态（灰色「已取消」/ 红色「失败 + 原因」）。
    Error {
        prefix: &'static str,
        live_id: String,
        message: String,
        /// true = 用户主动点了停止（渲染层显示「已取消」，不当作故障）
        cancelled: bool,
        /// 取消后仍然有效的产物（下载中途停止会把已下部分收尾成可播放的 MP4）；
        /// 没有可用文件时为空串
        file_path: String,
    },
}

/// 任务类型：决定执行器（HLS 下载 / RTMP 录制）与通道名前缀。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskKind {
    Download,
    Record,
}

impl TaskKind {
    /// 快照里的类型标记（与渲染层 `TaskKind` 同值）
    pub fn slug(self) -> &'static str {
        match self {
            TaskKind::Download => "download",
            TaskKind::Record => "record",
        }
    }

    /// 通道名前缀（与 `ipc-contract.d.ts` 的 `TaskChannelPrefix` 同值）
    pub fn prefix(self) -> &'static str {
        match self {
            TaskKind::Download => "downloadTask",
            TaskKind::Record => "recordTask",
        }
    }
}

/// 单个运行中的任务。
struct RunningTask {
    /// 置位后由拉流 / 下载任务尽快收尾退出
    kill: KillFlag,
    /// 是否已下发过停止请求（多窗口同时点停止时保持幂等）
    stop_requested: bool,
}

/// 内部主键：`download:<liveId>` / `record:<liveId>`，避免同场直播的录制与回放下载互相覆盖。
fn task_key(kind: TaskKind, live_id: &str) -> String {
    format!("{}:{live_id}", kind.slug())
}

#[derive(Default)]
pub struct TaskRuntime {
    /// 快照表：按 `(kind, liveId)` 存储，渲染层刷新后据此恢复列表，直到显式 Remove 才删
    snapshots: Arc<Mutex<HashMap<String, TaskSnapshot>>>,
    /// 运行中的任务取消句柄（按 `(kind, liveId)` 存储）
    running: Arc<Mutex<HashMap<String, RunningTask>>>,
    /// 全局并发计数（与快照表分离：finish 的卡片还在列表里但任务已退出）
    active: Arc<AtomicUsize>,
    events: Arc<Mutex<Option<broadcast::Sender<TaskEvent>>>>,
    /// 内置 HLS 下载要自己发 HTTP：复用应用统一的白名单客户端与限速闸门
    gate: Arc<NetGate>,
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

impl TaskRuntime {
    pub fn new(gate: Arc<NetGate>) -> Self {
        let (sender, _) = broadcast::channel(256);
        Self {
            snapshots: Arc::new(Mutex::new(HashMap::new())),
            running: Arc::new(Mutex::new(HashMap::new())),
            active: Arc::new(AtomicUsize::new(0)),
            events: Arc::new(Mutex::new(Some(sender))),
            gate,
        }
    }

    pub fn subscribe(&self) -> Option<broadcast::Receiver<TaskEvent>> {
        self.events
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|sender| sender.subscribe()))
    }

    fn emit(&self, event: TaskEvent) {
        if let Ok(guard) = self.events.lock()
            && let Some(sender) = guard.as_ref()
        {
            let _ = sender.send(event);
        }
    }

    /// 该类型的任务快照。
    pub fn list(&self, kind: TaskKind) -> Vec<TaskSnapshot> {
        self.snapshots
            .lock()
            .map(|guard| {
                guard
                    .values()
                    .filter(|snapshot| snapshot.kind == kind.slug())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// 从快照表删除指定类型的任务（对应渲染层移除卡片）。
    pub fn remove(&self, kind: TaskKind, live_id: &str) {
        if let Ok(mut guard) = self.snapshots.lock() {
            guard.remove(&task_key(kind, live_id));
        }
    }

    /// 运行中的任务数。
    pub fn active_count(&self) -> usize {
        self.active.load(Ordering::Relaxed)
    }

    /// 停止指定类型的任务：置取消标记，由内置任务自行收尾。
    pub async fn stop(&self, kind: TaskKind, live_id: &str) -> bool {
        let key = task_key(kind, live_id);
        let kill = {
            let mut guard = match self.running.lock() {
                Ok(guard) => guard,
                Err(_) => return false,
            };
            match guard.get_mut(&key) {
                Some(task) => {
                    if task.stop_requested {
                        log_line(&format!("[task] 停止已在进行中，忽略重复请求 {key}"));
                        return true;
                    }
                    task.stop_requested = true;
                    task.kill.clone()
                }
                None => return false,
            }
        };
        log_line(&format!("[task] 已请求停止 {key}"));
        kill.store(true, Ordering::Relaxed);
        true
    }

    /// 应用退出：通知所有在途任务取消收尾。
    pub fn cleanup(&self) {
        let handles: Vec<(String, KillFlag)> = {
            let Ok(mut guard) = self.running.lock() else {
                return;
            };
            guard
                .iter_mut()
                .map(|(key, task)| {
                    task.stop_requested = true;
                    (key.clone(), task.kill.clone())
                })
                .collect()
        };
        for (key, kill) in handles {
            log_line(&format!("[task] 退出清理 {key}"));
            kill.store(true, Ordering::Relaxed);
        }
    }

    /// 启动一个下载或录制任务；返回输出文件的绝对路径。
    pub async fn start(
        &self,
        kind: TaskKind,
        url: &str,
        filename: &str,
        live_id: &str,
        save_dir: &str,
    ) -> Result<String, String> {
        // 1) 源地址白名单
        if !crate::net::is_allowed_stream_url(url) {
            return Err(format!("任务源地址不在允许范围内: {url}"));
        }
        // 2) 文件名必须是纯文件名：含路径分隔符或 '..' 时 join 会穿出下载目录
        if !is_plain_filename(filename) {
            return Err(format!("任务文件名不合法: {filename}"));
        }
        // 3) 保存目录与协议支持
        let save_path = Path::new(save_dir);
        if !save_path.is_dir() {
            return Err("保存目录不存在".to_string());
        }
        let is_record = match kind {
            TaskKind::Download => {
                if !crate::hls::is_hls_url(url) {
                    return Err(format!("不支持的回放下载地址（仅支持 HLS m3u8）: {url}"));
                }
                false
            }
            TaskKind::Record => {
                if !crate::rtmp::is_rtmp_url(url) {
                    return Err(format!("不支持的直播录制地址（仅支持 RTMP 流）: {url}"));
                }
                true
            }
        };

        let key = task_key(kind, live_id);
        // 4) 文件冲突：只有「同一任务重启」允许覆盖自己上次写的文件
        let intended = save_path.join(filename);
        let is_restart = self
            .snapshots
            .lock()
            .ok()
            .and_then(|guard| guard.get(&key).map(|snapshot| snapshot.file_path.clone()))
            .map(|previous| previous == intended.to_string_lossy())
            .unwrap_or(false);
        let file_path = if is_restart {
            intended.clone()
        } else {
            next_available_path(&intended)
        };
        if file_path != intended {
            log_line(&format!(
                "[task] 目标文件已存在，自动改用 {}",
                file_path.display()
            ));
        }

        // 5) 在同一把锁内原子完成查重占位与并发上限校验
        let kill: KillFlag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut guard = self
                .running
                .lock()
                .map_err(|_| "任务状态锁已损坏".to_string())?;
            if guard.contains_key(&key) {
                return Err("该任务已在运行，请先停止后再试".to_string());
            }
            if guard.len() >= MAX_CONCURRENT_TASKS {
                return Err(format!(
                    "下载/录制任务已达并发上限（{MAX_CONCURRENT_TASKS}），请先停止或等待部分任务完成"
                ));
            }
            guard.insert(
                key.clone(),
                RunningTask {
                    kill: kill.clone(),
                    stop_requested: false,
                },
            );
        }

        // 6) 录制立刻建文件：建不出来就回滚占位，避免在其它窗口留下失败卡片
        let record_file = if is_record {
            match std::fs::File::create(&file_path) {
                Ok(file) => Some(file),
                Err(err) => {
                    if let Ok(mut guard) = self.running.lock() {
                        guard.remove(&key);
                    }
                    return Err(format!("创建文件失败: {err}"));
                }
            }
        } else {
            None
        };

        let snapshot = TaskSnapshot {
            live_id: live_id.to_string(),
            kind: kind.slug().to_string(),
            url: url.to_string(),
            filename: file_path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default(),
            file_path: file_path.to_string_lossy().to_string(),
            save_directory: save_dir.to_string(),
            status: "running".to_string(),
            started_at: now_millis(),
            error: None,
        };
        if let Ok(mut guard) = self.snapshots.lock() {
            guard.insert(key.clone(), snapshot.clone());
        }
        self.active.fetch_add(1, Ordering::Relaxed);
        self.emit(TaskEvent::Started {
            prefix: kind.prefix(),
            snapshot,
        });

        let runtime_snapshots = self.snapshots.clone();
        let runtime_running = self.running.clone();
        let runtime_active = self.active.clone();
        let events = self.events.clone();
        let gate = self.gate.clone();
        let key_owned = key;
        let live_id_owned = live_id.to_string();
        let file_path_owned = file_path.to_string_lossy().to_string();
        let url_owned = url.to_string();
        let prefix = kind.prefix();
        let kill_for_run = kill.clone();

        tokio::spawn(async move {
            let emit = task_emitter(events.clone());
            let progress_emit = task_emitter(events.clone());
            let progress_live_id = live_id_owned.clone();
            let hls_progress = {
                let emit = progress_emit.clone();
                move |progress: crate::hls::Progress| {
                    emit(TaskEvent::Progress {
                        prefix,
                        live_id: progress_live_id.clone(),
                        time: progress.elapsed,
                    });
                }
            };
            let cancelled = {
                let kill = kill_for_run.clone();
                move || kill.load(Ordering::Relaxed)
            };
            let status = if let Some(file) = record_file {
                // 录制：RTMP 拉流 → FLV 落盘
                let job = RecordJob {
                    url: &url_owned,
                    file_path: Path::new(&file_path_owned),
                    kill: &kill_for_run,
                    prefix,
                    live_id: &live_id_owned,
                    emit: &progress_emit,
                };
                match record_native(&job, file).await {
                    Ok(recorded) => {
                        log_line(&format!(
                            "[{prefix}] 内置录制完成 liveId={live_id_owned} 时长={} {}B {}",
                            format_elapsed(f64::from(recorded.elapsed_ms) / 1000.0),
                            recorded.bytes,
                            file_path_owned
                        ));
                        Ok(())
                    }
                    Err(message) => Err(format!("[{prefix}] {message}")),
                }
            } else {
                let result = crate::hls::download(
                    &url_owned,
                    Path::new(&file_path_owned),
                    gate,
                    cancelled,
                    hls_progress,
                )
                .await;
                match result {
                    Ok(outcome) if outcome.cancelled => {
                        // 用户点了停止：已写入的采样已经收尾成可播放的 MP4，保留下来
                        log_line(&format!(
                            "[{prefix}] 已停止下载，保留已下载部分 liveId={live_id_owned} 分片={} 时长={:.2}s {}B {}",
                            outcome.segments,
                            outcome.duration_90k as f64 / 90000.0,
                            outcome.bytes,
                            file_path_owned
                        ));
                        Err(format!(
                            "[{prefix}] 已停止下载（已下载的部分已保留，可播放）"
                        ))
                    }
                    Ok(outcome) => {
                        log_line(&format!(
                            "[{prefix}] 内置下载完成 liveId={live_id_owned} 分片={} 视频帧={} 音频帧={} 时长={:.2}s {}B {}",
                            outcome.segments,
                            outcome.video_samples,
                            outcome.audio_samples,
                            outcome.duration_90k as f64 / 90000.0,
                            outcome.bytes,
                            file_path_owned
                        ));
                        Ok(())
                    }
                    Err(message) => Err(format!("[{prefix}] {message}")),
                }
            };
            let stopped = kill_for_run.load(Ordering::Relaxed);
            finish_task(
                status,
                stopped,
                &key_owned,
                &live_id_owned,
                &file_path_owned,
                prefix,
                &runtime_snapshots,
                &runtime_running,
                &runtime_active,
                move |event| emit(event),
            );
        });

        Ok(file_path.to_string_lossy().to_string())
    }
}

/// 事件发送器：把任务事件广播给所有窗口（`Arc` 便于在不同分支 / 任务间共享）。
type Emitter = Arc<dyn Fn(TaskEvent) + Send + Sync>;

fn task_emitter(events: Arc<Mutex<Option<broadcast::Sender<TaskEvent>>>>) -> Emitter {
    Arc::new(move |event: TaskEvent| {
        if let Ok(guard) = events.lock()
            && let Some(sender) = guard.as_ref()
        {
            let _ = sender.send(event);
        }
    })
}

/// 格式化耗时串（`HH:MM:SS.ss`），UI 直接展示。
pub(crate) fn format_elapsed(seconds: f64) -> String {
    let total = if seconds.is_finite() && seconds > 0.0 {
        seconds
    } else {
        0.0
    };
    let hours = (total / 3600.0).floor() as u64;
    let minutes = ((total - hours as f64 * 3600.0) / 60.0).floor() as u64;
    let secs = total - hours as f64 * 3600.0 - minutes as f64 * 60.0;
    format!("{hours:02}:{minutes:02}:{secs:05.2}")
}

/// 内置录制的产物信息。
struct Recorded {
    bytes: u64,
    elapsed_ms: u32,
}

/// 一次拉流的结果。`error` 为 `None` 表示上游正常结束或用户停止。
struct Pulled {
    bytes: u64,
    elapsed_ms: u32,
    error: Option<String>,
}

/// 一次内置录制要用到的外部状态（参数较多，打包成结构更好读）。
struct RecordJob<'a> {
    url: &'a str,
    file_path: &'a Path,
    kill: &'a KillFlag,
    prefix: &'static str,
    live_id: &'a str,
    emit: &'a Emitter,
}

/// 内置录制：RTMP 拉流 → FLV 落盘。
async fn record_native(job: &RecordJob<'_>, file: std::fs::File) -> Result<Recorded, String> {
    let pulled = pull_rtmp(job, file).await;
    if pulled.bytes > 0 {
        return match pulled.error {
            // 停止请求下「有数据就收尾」优先：用户点了停止，文件必须留着
            None => Ok(Recorded {
                bytes: pulled.bytes,
                elapsed_ms: pulled.elapsed_ms,
            }),
            Some(message) => Err(message),
        };
    }
    // 一个字节都没录到：这个文件是 spawn 前刚建的空壳，所有失败路径都清掉，
    // 否则上游没开播时每点一次就留一个空 .flv，还会被 next_available_path 判成冲突
    let _ = std::fs::remove_file(job.file_path);

    if job.kill.load(Ordering::Relaxed) {
        return Err("录制已停止".to_string());
    }
    Err(pulled
        .error
        .unwrap_or_else(|| "直播流未产出数据（上游未开播或推流已中断）".to_string()))
}

/// 拉流并写盘；所有失败都收进 [`Pulled::error`]。
async fn pull_rtmp(job: &RecordJob<'_>, file: std::fs::File) -> Pulled {
    let mut pulled = Pulled {
        bytes: 0,
        elapsed_ms: 0,
        error: None,
    };
    let target = match crate::rtmp::parse(job.url) {
        Ok(target) => target,
        Err(message) => {
            pulled.error = Some(message);
            return pulled;
        }
    };

    let (tx, mut rx) = mpsc::channel::<Result<crate::rtmp::client::Chunk, std::io::Error>>(16);
    let (cancel_tx, cancel_rx) = watch::channel(false);
    // stop() 置原子标记；这里把它桥成 watch 让拉流立刻收尾
    let watch_kill = job.kill.clone();
    let watcher = tokio::spawn(async move {
        loop {
            if watch_kill.load(Ordering::Relaxed) {
                let _ = cancel_tx.send(true);
                return;
            }
            if cancel_tx.is_closed() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
    let puller = tokio::spawn(async move {
        crate::rtmp::client::play(&target, RECORD_IDLE_TIMEOUT, cancel_rx, tx).await
    });

    let mut writer =
        tokio::io::BufWriter::with_capacity(RECORD_BUFFER_BYTES, tokio::fs::File::from_std(file));
    let mut last_emit = std::time::Instant::now();
    while let Some(item) = rx.recv().await {
        match item {
            Ok(chunk) => {
                if let Err(err) = writer.write_all(&chunk.bytes).await {
                    pulled.error = Some(format!("写入录制文件失败: {err}"));
                    break;
                }
                pulled.bytes += chunk.bytes.len() as u64;
                pulled.elapsed_ms = pulled.elapsed_ms.max(chunk.elapsed_ms);
                if last_emit.elapsed() >= RECORD_PROGRESS_INTERVAL {
                    last_emit = std::time::Instant::now();
                    (job.emit)(TaskEvent::Progress {
                        prefix: job.prefix,
                        live_id: job.live_id.to_string(),
                        time: format_elapsed(f64::from(pulled.elapsed_ms) / 1000.0),
                    });
                }
            }
            Err(err) => {
                pulled.error = Some(format!("读取直播流失败: {err}"));
                break;
            }
        }
    }

    // 松手让拉流任务看到「没人要了」；已经有错时不再等它（可能还卡在 20s 读超时里）
    drop(rx);
    let played = if pulled.error.is_none() {
        Some(puller.await)
    } else {
        puller.abort();
        let _ = puller.await;
        None
    };
    watcher.abort();
    if let Err(err) = writer.flush().await {
        let _ = pulled
            .error
            .get_or_insert(format!("写入录制文件失败: {err}"));
    }
    match played {
        None => {}
        Some(Ok(Ok(()))) => {}
        Some(Ok(Err(message))) => {
            let _ = pulled.error.get_or_insert(message);
        }
        Some(Err(_)) => {
            let _ = pulled
                .error
                .get_or_insert("RTMP 拉流任务异常结束".to_string());
        }
    }
    // 用户点停止：只要已经录到东西就是正常收尾
    if job.kill.load(Ordering::Relaxed) && pulled.bytes > 0 {
        pulled.error = None;
    }
    pulled
}

#[allow(clippy::too_many_arguments)]
fn finish_task(
    result: Result<(), String>,
    // 结束时停止标记是否已置位：置位 = 用户点了停止，此时失败只能算「取消」
    cancelled: bool,
    key: &str,
    live_id: &str,
    file_path: &str,
    prefix: &'static str,
    snapshots: &Arc<Mutex<HashMap<String, TaskSnapshot>>>,
    running: &Arc<Mutex<HashMap<String, RunningTask>>>,
    active: &Arc<AtomicUsize>,
    emit: impl Fn(TaskEvent),
) {
    active.fetch_sub(1, Ordering::Relaxed);
    if let Ok(mut guard) = running.lock() {
        guard.remove(key);
    }
    let set_status = |status: &str, error: Option<String>| {
        if let Ok(mut guard) = snapshots.lock()
            && let Some(snapshot) = guard.get_mut(key)
        {
            snapshot.status = status.to_string();
            snapshot.error = error;
        }
    };
    // 失败/取消时文件可能已被删掉（半截 MP4 打不开，删掉比留着强）：
    // 快照里的路径要跟着真相走，否则刷新后卡片还会给「打开文件夹」
    let kept_path = if std::path::Path::new(file_path).exists() {
        file_path.to_string()
    } else {
        String::new()
    };
    let set_kept_path = |path: &str| {
        if let Ok(mut guard) = snapshots.lock()
            && let Some(snapshot) = guard.get_mut(key)
        {
            snapshot.file_path = path.to_string();
        }
    };
    match result {
        Ok(()) => {
            log_line(&format!("[{prefix}] 任务完成 liveId={live_id} {file_path}"));
            set_status("finish", None);
            emit(TaskEvent::End {
                prefix,
                live_id: live_id.to_string(),
                file_path: file_path.to_string(),
            });
        }
        Err(message) => {
            log_line(&message);
            let status = if cancelled { "cancelled" } else { "error" };
            set_status(status, Some(message.clone()));
            set_kept_path(&kept_path);
            emit(TaskEvent::Error {
                prefix,
                live_id: live_id.to_string(),
                message,
                cancelled,
                file_path: kept_path,
            });
        }
    }
}

/// 事件 → (Tauri 事件名, 载荷)。事件名与 `IpcEventMap` 同形。
pub fn event_payload(event: &TaskEvent) -> (String, serde_json::Value) {
    // 两组任务共用同一套结构，事件名靠 prefix 区分（`downloadTask*` / `recordTask*`），
    // 否则渲染层无法把进度归到对应的卡片上
    let name = |suffix: &str, prefix: &str| format!("{prefix}{suffix}");
    match event {
        TaskEvent::Started { prefix, snapshot } => (
            name("Started", prefix),
            serde_json::to_value(snapshot).unwrap_or(serde_json::Value::Null),
        ),
        TaskEvent::Progress {
            prefix,
            live_id,
            time,
        } => (name("Progress", prefix), serde_json::json!([live_id, time])),
        TaskEvent::End {
            prefix,
            live_id,
            file_path,
        } => (name("End", prefix), serde_json::json!([live_id, file_path])),
        TaskEvent::Error {
            prefix,
            live_id,
            message,
            cancelled,
            file_path,
        } => (
            name("Error", prefix),
            // 第三个参数：true = 用户主动停止（渲染层显示「已取消」而不是红色失败）
            // 第四个参数：仍然有效的产物（中途停止的下载会把已下部分收尾成可播放的 MP4）
            serde_json::json!([live_id, message, cancelled, file_path]),
        ),
    }
}

/// `.part` 残留的判废阈值：内置下载先写 `<文件名>.part` 成功后才 rename（见 `crate::hls`），
/// 进程被强杀（App 退出 / 开发期重建）时这个半截文件会留在下载目录里。
const STALE_PART_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// 清理下载目录里超过一天的 `.part` 残留，返回删除个数。
///
/// 只在 App 启动时调用一次：任务都由本进程发起，运行中的 `.part` 必然是刚刚写入的，
/// 不会被误删（判据是修改时间而不是存在与否）。
pub fn cleanup_stale_parts(directory: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("part") {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > STALE_PART_AGE);
        if stale && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        log_line(&format!(
            "[task] 清理过期 .part 残留 {removed} 个: {}",
            directory.display()
        ));
    }
    removed
}

/// 文件名必须是纯文件名：无路径分隔符、非空、非 `.` / `..`。
fn is_plain_filename(filename: &str) -> bool {
    if filename.is_empty() || filename == "." || filename == ".." {
        return false;
    }
    if filename.contains('/') || filename.contains('\\') {
        return false;
    }
    // 平台归一化后再比一次：Windows 会把 `a/../b` 归一成 `b`
    Path::new(filename)
        .file_name()
        .map(|name| name == std::ffi::OsStr::new(filename))
        .unwrap_or(false)
}

/// 返回不与现有文件冲突的输出路径：冲突则追加 ` (n)`（从 2 起）直到可用。
pub fn next_available_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let text = path.to_string_lossy().to_string();
    let extension = text
        .rsplit_once('.')
        .filter(|(stem, ext)| {
            !stem.is_empty() && !ext.is_empty() && !ext.contains(['/', '\\']) && ext.len() <= 8
        })
        .map(|(_, ext)| format!(".{ext}"))
        .unwrap_or_default();
    let stem = text.strip_suffix(&extension).unwrap_or(&text).to_string();
    let mut seq = 2;
    loop {
        let candidate = PathBuf::from(format!("{stem} ({seq}){extension}"));
        if !candidate.exists() {
            return candidate;
        }
        seq += 1;
        if seq > 9999 {
            return candidate;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_filename_rejects_traversal() {
        assert!(is_plain_filename("视频.mp4"));
        assert!(is_plain_filename("a b.flv"));
        assert!(!is_plain_filename(""));
        assert!(!is_plain_filename("."));
        assert!(!is_plain_filename(".."));
        assert!(!is_plain_filename("../evil.mp4"));
        assert!(!is_plain_filename("dir/evil.mp4"));
        assert!(!is_plain_filename("dir\\evil.mp4"));
    }

    #[test]
    fn stale_part_files_are_cleaned_once() {
        let dir = std::env::temp_dir().join(format!(
            "d48-parts-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("旧.mp4.part");
        let fresh = dir.join("新.mp4.part");
        let done = dir.join("成品.mp4");
        for path in [&old, &fresh, &done] {
            std::fs::write(path, b"x").unwrap();
        }
        // 把「旧」的修改时间拨回两天：只有超过 STALE_PART_AGE 的才该被删
        let backdated = std::time::SystemTime::now() - Duration::from_secs(2 * 24 * 60 * 60);
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(backdated)
            .unwrap();

        assert_eq!(cleanup_stale_parts(&dir), 1);
        assert!(!old.exists());
        assert!(fresh.exists(), "刚写的 .part 正在被写，不能删");
        assert!(done.exists(), "成品文件不是 .part");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stop_native_task_sets_kill_flag_idempotently() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let kill: KillFlag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        runtime.running.lock().unwrap().insert(
            task_key(TaskKind::Download, "hls1"),
            RunningTask {
                kill: kill.clone(),
                stop_requested: false,
            },
        );

        assert!(runtime.stop(TaskKind::Download, "hls1").await);
        assert!(kill.load(Ordering::Relaxed));
        // 重复请求仍然幂等
        assert!(runtime.stop(TaskKind::Download, "hls1").await);
    }

    #[test]
    fn stop_marks_the_task_cancelled_not_failed() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let key = "download:cancel".to_string();
        runtime.active.store(1, Ordering::Relaxed);
        runtime.snapshots.lock().unwrap().insert(
            key.clone(),
            TaskSnapshot {
                live_id: "cancel".to_string(),
                kind: "download".to_string(),
                url: "https://idol-vod.48.cn/a.m3u8".to_string(),
                filename: "a.mp4".to_string(),
                file_path: "/tmp/a.mp4".to_string(),
                save_directory: "/tmp".to_string(),
                status: "running".to_string(),
                started_at: 0,
                error: None,
            },
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        let captured = seen.clone();
        finish_task(
            Err("[downloadTask] 下载已取消".to_string()),
            true,
            &key,
            "cancel",
            "/tmp/a.mp4",
            "downloadTask",
            &runtime.snapshots,
            &runtime.running,
            &runtime.active,
            move |event| captured.lock().unwrap().push(event),
        );

        let snapshot = runtime
            .snapshots
            .lock()
            .unwrap()
            .get(&key)
            .cloned()
            .expect("快照还在（等渲染层移除）");
        // 状态是 cancelled 而不是 error：App 重启恢复列表后也不能显示成红色「失败」
        assert_eq!(snapshot.status, "cancelled");
        match seen.lock().unwrap().first() {
            Some(TaskEvent::Error { cancelled, .. }) => assert!(*cancelled),
            other => panic!("期望 Error 事件，实际 {other:?}"),
        }
    }

    #[test]
    fn cancelled_error_event_carries_the_flag() {
        let event = TaskEvent::Error {
            prefix: "downloadTask",
            live_id: "abc".to_string(),
            message: "已停止下载（已下载的部分已保留，可播放）".to_string(),
            cancelled: true,
            file_path: "/tmp/abc.mp4".to_string(),
        };
        let (name, payload) = event_payload(&event);
        assert_eq!(name, "downloadTaskError");
        // 第三个参数区分「已取消」与「失败」，第四个参数让停止后的成品仍可打开
        assert_eq!(
            payload,
            serde_json::json!([
                "abc",
                "已停止下载（已下载的部分已保留，可播放）",
                true,
                "/tmp/abc.mp4"
            ])
        );
    }

    /// 取消时产物已被删掉（一片都没下完 / 下载被中断）：快照里的路径要清空，
    /// 否则刷新后卡片仍会给一个指向不存在文件的「打开文件夹」。
    #[test]
    fn cancelled_task_without_a_file_keeps_no_path() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let key = "download:nofile".to_string();
        runtime.active.store(1, Ordering::Relaxed);
        let missing = std::env::temp_dir().join(format!(
            "d48-missing-{}-{}.mp4",
            std::process::id(),
            now_millis()
        ));
        runtime.snapshots.lock().unwrap().insert(
            key.clone(),
            TaskSnapshot {
                live_id: "nofile".to_string(),
                kind: "download".to_string(),
                url: "https://idol-vod.48.cn/a.m3u8".to_string(),
                filename: "a.mp4".to_string(),
                file_path: missing.to_string_lossy().to_string(),
                save_directory: std::env::temp_dir().to_string_lossy().to_string(),
                status: "running".to_string(),
                started_at: 0,
                error: None,
            },
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        let captured = seen.clone();
        finish_task(
            Err("[downloadTask] 下载已取消".to_string()),
            true,
            &key,
            "nofile",
            &missing.to_string_lossy(),
            "downloadTask",
            &runtime.snapshots,
            &runtime.running,
            &runtime.active,
            move |event| captured.lock().unwrap().push(event),
        );

        let snapshot = runtime
            .snapshots
            .lock()
            .unwrap()
            .get(&key)
            .cloned()
            .unwrap();
        assert_eq!(snapshot.status, "cancelled");
        assert_eq!(snapshot.file_path, "");
        match seen.lock().unwrap().first() {
            Some(TaskEvent::Error {
                file_path,
                cancelled,
                ..
            }) => {
                assert!(cancelled);
                assert_eq!(file_path, "");
            }
            other => panic!("期望 Error 事件，实际 {other:?}"),
        }
    }

    #[test]
    fn next_available_path_appends_sequence() {
        let dir = std::env::temp_dir().join(format!(
            "d48-task-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let base = dir.join("video.mp4");
        // 不存在：原样返回
        assert_eq!(next_available_path(&base), base);
        std::fs::write(&base, b"x").unwrap();
        let second = next_available_path(&base);
        assert_eq!(second.file_name().unwrap(), "video (2).mp4");
        std::fs::write(&second, b"x").unwrap();
        assert_eq!(
            next_available_path(&base).file_name().unwrap(),
            "video (3).mp4"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 回归：`list(kind)` 曾经完全忽略参数，两个任务列表返回同一份混合快照，
    /// 导致任务中心里下载 / 录制互相串。这里固定「按 kind 过滤」。
    #[test]
    fn list_filters_by_kind() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let insert = |kind: TaskKind, live_id: &str| {
            let mut guard = runtime.snapshots.lock().unwrap();
            guard.insert(
                live_id.to_string(),
                TaskSnapshot {
                    live_id: live_id.to_string(),
                    kind: kind.slug().to_string(),
                    url: String::new(),
                    filename: String::new(),
                    file_path: String::new(),
                    save_directory: String::new(),
                    status: "running".to_string(),
                    started_at: 0,
                    error: None,
                },
            );
        };
        insert(TaskKind::Download, "live-a");
        insert(TaskKind::Download, "live-b");
        insert(TaskKind::Record, "live-c");

        let mut downloads: Vec<String> = runtime
            .list(TaskKind::Download)
            .into_iter()
            .map(|snapshot| snapshot.live_id)
            .collect();
        let mut records: Vec<String> = runtime
            .list(TaskKind::Record)
            .into_iter()
            .map(|snapshot| snapshot.live_id)
            .collect();
        downloads.sort();
        records.sort();
        assert_eq!(downloads, vec!["live-a", "live-b"]);
        assert_eq!(records, vec!["live-c"]);
    }

    #[test]
    fn snapshot_kind_matches_payload_kind() {
        assert_eq!(TaskKind::Download.slug(), "download");
        assert_eq!(TaskKind::Record.slug(), "record");
        assert_eq!(TaskKind::Download.prefix(), "downloadTask");
        assert_eq!(TaskKind::Record.prefix(), "recordTask");
    }

    #[tokio::test]
    async fn start_rejects_disallowed_url_before_spawn() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let err = runtime
            .start(
                TaskKind::Download,
                "https://evil.example.com/a.m3u8",
                "a.mp4",
                "live1",
                std::env::temp_dir().to_string_lossy().as_ref(),
            )
            .await
            .unwrap_err();
        assert!(err.contains("不在允许范围内"));
        assert_eq!(runtime.active_count(), 0);
    }

    #[tokio::test]
    async fn start_rejects_bad_filename_before_spawn() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let err = runtime
            .start(
                TaskKind::Download,
                "https://cyflv.48.cn/a.m3u8",
                "../evil.mp4",
                "live1",
                std::env::temp_dir().to_string_lossy().as_ref(),
            )
            .await
            .unwrap_err();
        assert!(err.contains("文件名不合法"));
    }

    #[tokio::test]
    async fn start_rejects_missing_directory() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let err = runtime
            .start(
                TaskKind::Download,
                "https://cyflv.48.cn/a.m3u8",
                "a.mp4",
                "live1",
                "/no/such/dir",
            )
            .await
            .unwrap_err();
        assert!(err.contains("保存目录不存在"));
    }

    #[tokio::test]
    async fn start_rejects_duplicate_live_id() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        runtime.running.lock().unwrap().insert(
            task_key(TaskKind::Record, "live1"),
            RunningTask {
                kill: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                stop_requested: false,
            },
        );
        let err = runtime
            .start(
                TaskKind::Record,
                "rtmp://idol.tv.48.cn/live/1",
                "a.flv",
                "live1",
                std::env::temp_dir().to_string_lossy().as_ref(),
            )
            .await
            .unwrap_err();
        assert!(err.contains("已在运行"));
        assert!(
            runtime
                .running
                .lock()
                .unwrap()
                .contains_key(&task_key(TaskKind::Record, "live1"))
        );
    }

    #[test]
    fn elapsed_formatting() {
        assert_eq!(format_elapsed(0.0), "00:00:00.00");
        assert_eq!(format_elapsed(5.85), "00:00:05.85");
        assert_eq!(format_elapsed(3725.5), "01:02:05.50");
        assert_eq!(format_elapsed(-3.0), "00:00:00.00");
    }

    /// 内置录制：RTMP 拉流直接落成 FLV。
    #[tokio::test]
    async fn records_rtmp_stream_to_flv() {
        const VIDEO_SEQUENCE_HEADER: &[u8] = &[0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x64, 0x00];
        const AUDIO_SEQUENCE_HEADER: &[u8] = &[0xAF, 0x00, 0x12, 0x10];
        const VIDEO_FRAME: &[u8] = &[0x27, 0x01, 0x00, 0x00, 0x00, 0x02, 0x09, 0x10, 0x11];

        let port = crate::rtmp::loopback::spawn(vec![
            (
                crate::rtmp::flv::TAG_TYPE_VIDEO,
                9000,
                VIDEO_SEQUENCE_HEADER.to_vec(),
            ),
            (
                crate::rtmp::flv::TAG_TYPE_AUDIO,
                9000,
                AUDIO_SEQUENCE_HEADER.to_vec(),
            ),
            (crate::rtmp::flv::TAG_TYPE_VIDEO, 9040, VIDEO_FRAME.to_vec()),
        ])
        .await;

        let dir = std::env::temp_dir().join(format!(
            "d48-record-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let mut events = runtime.subscribe().expect("事件通道");
        let url = format!("rtmp://127.0.0.1:{port}/live/abc");
        let path = runtime
            .start(
                TaskKind::Record,
                &url,
                "test.flv",
                "live-record",
                dir.to_str().unwrap(),
            )
            .await
            .expect("内置录制启动成功");

        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match events.recv().await {
                    Ok(TaskEvent::End { .. }) => break,
                    Ok(TaskEvent::Error { message, .. }) => panic!("录制失败: {message}"),
                    Ok(_) => {}
                    Err(err) => panic!("事件通道出错: {err}"),
                }
            }
        })
        .await
        .expect("录制应当在 10s 内结束");

        let body = std::fs::read(&path).expect("录制文件");
        assert_eq!(
            &body[..crate::rtmp::flv::HEADER_LEN],
            &crate::rtmp::flv::header()
        );
        let tags = crate::rtmp::loopback::parse(&body);
        assert_eq!(tags.len(), 3, "三段音视频消息都要落盘");
        assert_eq!(tags[0].2, VIDEO_SEQUENCE_HEADER);
        assert_eq!(tags[1].2, AUDIO_SEQUENCE_HEADER);
        assert_eq!(tags[2].2, VIDEO_FRAME);
        // 时间戳从 0 起算，保持相对间隔
        assert_eq!((tags[0].1, tags[1].1, tags[2].1), (0, 0, 40));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 上游一个字节都没给：失败归失败，但不能把 spawn 前的 0 字节空壳留在下载目录里，
    /// 否则每点一次录制多一个空 .flv，下次还被 next_available_path 判成冲突改名。
    #[tokio::test]
    async fn failed_record_leaves_no_empty_file() {
        let port = crate::rtmp::loopback::spawn(Vec::new()).await;
        let dir = std::env::temp_dir().join(format!(
            "d48-record-empty-{}-{}",
            std::process::id(),
            rand::random::<u16>()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
        let mut events = runtime.subscribe().expect("事件通道");
        let url = format!("rtmp://127.0.0.1:{port}/live/empty");
        let path = runtime
            .start(
                TaskKind::Record,
                &url,
                "empty.flv",
                "live-empty",
                dir.to_str().unwrap(),
            )
            .await
            .expect("占位成功");

        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match events.recv().await {
                    Ok(TaskEvent::Error { .. }) => break,
                    Ok(TaskEvent::End { .. }) => panic!("空流不该算录制成功"),
                    Ok(_) => {}
                    Err(err) => panic!("事件通道出错: {err}"),
                }
            }
        })
        .await
        .expect("空流应当在 10s 内失败");

        assert!(
            !std::path::Path::new(&path).exists(),
            "失败的录制不该留下空文件: {path}"
        );
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "目录里不该有残留"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stop_is_idempotent_and_cleanup_marks_all() {
        let runtime = TaskRuntime::new(Arc::new(NetGate::new()));

        let kill1: KillFlag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        runtime.running.lock().unwrap().insert(
            task_key(TaskKind::Record, "live1"),
            RunningTask {
                kill: kill1.clone(),
                stop_requested: false,
            },
        );
        assert!(runtime.stop(TaskKind::Record, "live1").await);
        assert!(kill1.load(Ordering::Relaxed));
        // 重复请求直接视为成功
        assert!(runtime.stop(TaskKind::Record, "live1").await);
        // 同 liveId 的 Download 不受 Record 影响
        assert!(!runtime.stop(TaskKind::Download, "live1").await);

        let kill2: KillFlag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        runtime.running.lock().unwrap().insert(
            task_key(TaskKind::Record, "live2"),
            RunningTask {
                kill: kill2.clone(),
                stop_requested: false,
            },
        );
        assert!(!runtime.stop(TaskKind::Record, "nope").await);

        // cleanup 必须置位全部在途任务的取消标记
        runtime.cleanup();
        assert!(kill2.load(Ordering::Relaxed));
    }
}
