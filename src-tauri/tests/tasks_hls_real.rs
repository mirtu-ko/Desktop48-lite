//! 用真实回放地址跑一遍「任务」路径（和 App 里点下载完全同一条代码），
//! 确认结束事件里的文件真的存在。默认忽略：
//!
//! ```sh
//! D48_HLS_URL='https://…/xxx.m3u8' cargo test --test tasks_hls_real -- --ignored --nocapture
//! ```
use std::sync::Arc;
use std::time::Duration;

use desktop48_lite_lib::net::NetGate;
use desktop48_lite_lib::tasks::{TaskEvent, TaskKind, TaskRuntime};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn app_path_writes_the_final_file() {
    let url = std::env::var("D48_HLS_URL").expect("需要 D48_HLS_URL");
    let dir = std::env::temp_dir().join(format!("d48-tasks-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let dir_text = dir.to_string_lossy().to_string();

    let runtime = TaskRuntime::new(Arc::new(NetGate::new()));
    let mut events = runtime.subscribe().expect("订阅事件");

    let path = runtime
        .start(
            TaskKind::Download,
            &url,
            "probe.mp4",
            "probe-live",
            &dir_text,
        )
        .await
        .expect("启动任务");
    println!("start -> {path}");

    let finish = tokio::time::timeout(Duration::from_secs(600), async {
        loop {
            match events.recv().await {
                Ok(TaskEvent::End { file_path, .. }) => break Some(file_path),
                Ok(TaskEvent::Error { message, .. }) => {
                    println!("error event: {message}");
                    break None;
                }
                Ok(_) | Err(_) => {}
            }
        }
    })
    .await
    .expect("任务超时");

    println!("end event path: {finish:?}");
    let entries: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            format!(
                "{:?} {}B",
                entry.file_name(),
                entry.metadata().unwrap().len()
            )
        })
        .collect();
    println!("dir entries: {entries:?}");

    let expected = finish.expect("任务失败");
    let size = std::fs::metadata(&expected)
        .expect("结束事件里的文件必须存在")
        .len();
    assert!(size > 0, "文件必须非空: {expected} ({size}B)");
    assert_eq!(expected, path, "end 事件路径应与 start 返回一致");
    let leftovers: Vec<_> = entries
        .iter()
        .filter(|name| name.contains(".part"))
        .collect();
    assert!(leftovers.is_empty(), "不应残留 .part: {leftovers:?}");
}
