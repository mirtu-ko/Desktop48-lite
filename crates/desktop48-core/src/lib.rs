//! Desktop48 Native 的共享领域核心。
//!
//! 这里只放不依赖 Tauri、NSH 或任何 UI 运行时的逻辑：数据语义、写盘顺序、客户端身份、
//! 网络出口规则、协议解析与任务生命周期。按领域分组目录组织，根模块保留对外稳定路径，
//! 供 `desktop48-native` 适配层与独立测试使用。
//!
//! 模块分组：
//! - [`data`]：`database.json` + `user-flags.json` 冷热双文件、旧库迁移、原子写与生产目录接管/备份；
//! - [`network`]：域名白名单、身份头、限流、公开接口上下文与网络诊断；
//! - [`accounts`]：口袋登录会话、资料合并、登录流程与 B 站 Cookie；
//! - [`catalog`]：直播、公演、专辑、成员等公开目录数据解析；
//! - [`rooms`]：QChat 实时会话、房间只读/发送、未读检测与 NIM 协议；
//! - [`streaming`]：媒体会话、原生 RTMP 拉流录制、HLS 回放下载与任务管理；
//! - [`support`]：时钟、哈希与平台防休眠等通用能力。

mod accounts;
mod catalog;
mod data;
pub mod gifts;
mod network;
mod rooms;
mod streaming;
mod support;

pub use accounts::{account, bilibili, bilibili_live, pocket_auth};
pub use catalog::{albums, bilibili_rooms, live, members, shows, videos};
pub use data::{database, fsutil, legacy, production};
pub use gifts as pocket_gift;
pub use network::{api, circuit, diagnose, identity, net};
pub use rooms::{
    nim, nim_chatroom, nim_qchat, nim_session, pocket_capture, pocket_fanpai, pocket_message,
    room_alerts, room_qchat_dev, room_read, room_send, room_session, unread,
};
pub use streaming::{
    bilibili_danmaku, download_tasks, hls, media, pocket_bubble_skin, pocket_entry_effect,
    pocket_gift_effect, pocket_zip, recording, recording_tasks, rtmp,
};
pub use support::{app_log, power, remote_config};
pub(crate) use support::{clock, sha256};

/// 写一行到共享运行日志（`logs/main.log` + stderr），与原有 `eprintln!` 同参。
#[macro_export]
macro_rules! app_log_line {
    ($($arg:tt)*) => {
        $crate::app_log::log_line(&format!($($arg)*))
    };
}
