//! Native Rust exports for the Desktop48 Native NSH app.
//!
//! 这一层只是 nshm 适配：`dto` 把 `desktop48-core` 的领域模型转成 TSX 可见的
//! `JsObject`，`backend` 里的 `Desktop48Backend` 负责数据目录装配与薄转发。业务规则
//! 在 `desktop48-core` 各领域模块里。凭证与受保护流地址不进入任何 DTO。

use nsh_base::theme;
use nsh_core::prelude::*;

mod backend;
mod dto;
mod paths;
pub use backend::Desktop48Backend;
pub use dto::{
    Account, AccountEntry, Album, AlbumCatalog, AlbumSong, Backup, BilibiliCookieStatus,
    BilibiliCookieValidation, BilibiliDanmakuBatch, BilibiliDanmakuEmote, BilibiliDanmakuItem,
    BilibiliFollowedRoom, BilibiliLiveErrorInfo, BilibiliLiveQuality, BilibiliLoginPoll,
    BilibiliLoginQr, BilibiliRoomInfo, CheckInResult, CreateBilibiliLiveStreamResult, DiagnoseItem,
    DownloadedImage, FollowSyncResult, GiftPendingReview, GiftQuantities, GiftSendResult,
    LinkedAccount, LinkedAccountList, LiveDetail, LiveFeed, LiveGift, LiveGiftCatalog,
    LiveGiftOrder, LiveItem, LivePlayback, LivePlaybackBundle, LiveReplay, LiveReplayBundle,
    LiveResult, LiveResultTopUser, LiveResultUser, LiveStreamSession, MarkAllReadResult, MediaTask,
    MemberRecord, OfficialAccount, PocketFanpaiCost, PocketFanpaiQuestionInput, PocketFanpaiResult,
    PocketFollowedIds, PocketMessagePage, Recording, RoomAlbumDownloadProgress,
    RoomAlbumDownloadResult, RoomAlbumDownloadSource, RoomAnswerResult, RoomChannel,
    RoomChannelRef, RoomGate, RoomGiftCatalog, RoomGiftOrder, RoomMapEntry, RoomMessage,
    RoomMessages, RoomOverview, RoomPermission, RoomQChatHistoryPage, RoomQuestion,
    RoomRealtimeBatch, RoomRealtimeStatus, RoomReplyTarget, RoomSendResult, RoomServerChannel,
    RoomServerDetail, RoomServerIcon, RoomSmallChannel, Setting, ShowDetail, ShowFeed, ShowItem,
    ShowPage, ShowStream, ShowTeam, SmsResult, Snapshot, SpeakPermission, UnreadBatch,
    UnreadClosedChannel, UnreadPreview, UnreadReadMark, UnreadRoom, VerifyResult,
};

/// Exports available to TSX as `desktop48-native`.
#[native_module("desktop48-native")]
fn native(registry: &mut Registry) {
    registry
        .register::<Badge>()
        .module::<Probe>()
        .class::<Desktop48Backend>()
        .class::<Counter>();
}

/// The props of [`Badge`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct BadgeProps {
    /// The text.
    pub label: Prop<SharedString>,
}

/// The events of a [`Badge`].
#[derive(Debug, Clone, PartialEq, Event)]
pub enum BadgeEvent {
    /// The badge was pressed.
    Press,
}

/// A pill with a label; pressing it reports `onPress`.
#[component]
pub fn Badge(props: BadgeProps, cx: Scope<BadgeEvent>) -> impl IntoElement {
    view()
        .px_4()
        .py_2()
        .rounded_full()
        .bg(move || theme().primary)
        .active(|s| s.bg(move || theme().primary.opacity(0.9)))
        .on_press(move || cx.emit(BadgeEvent::Press))
        .child(text(props.label).text_color(move || theme().primary_foreground))
}

/// Host facts exposed to the TSX migration dashboard.
#[module]
pub struct Probe;

// Native Rust calls that do not depend on Tauri or a browser.
#[module]
impl Probe {
    /// `std::env::consts::OS`, e.g. `macos`.
    pub fn os() -> String {
        std::env::consts::OS.to_owned()
    }

    /// `std::env::consts::ARCH`, e.g. `aarch64`.
    pub fn arch() -> String {
        std::env::consts::ARCH.to_owned()
    }

    /// The NSH host process id.
    pub fn pid() -> u32 {
        std::process::id()
    }

    /// A line that proves a cross-language call reached native Rust.
    pub fn runtime_line() -> String {
        format!(
            "{} / {} · pid {} · Rust {}",
            std::env::consts::OS,
            std::env::consts::ARCH,
            std::process::id(),
            env!("CARGO_PKG_VERSION")
        )
    }

    /// Compact byte count for fixture labels.
    pub fn bytes_label(bytes: u64) -> String {
        if bytes >= 1_048_576 {
            format!("{:.1} MiB", bytes as f64 / 1_048_576.0)
        } else {
            format!("{:.1} KiB", bytes as f64 / 1024.0)
        }
    }
}

/// A count kept in Rust to test TSX state/event bridging.
#[class]
pub struct Counter {
    count: u32,
}

#[class]
impl Counter {
    /// A counter at 0.
    pub fn new() -> Self {
        Counter { count: 0 }
    }

    /// Adds one; returns the new count.
    pub fn increment(&mut self) -> u32 {
        self.count += 1;
        self.count
    }

    /// Current count.
    #[getter]
    pub fn count(&self) -> u32 {
        self.count
    }
}

impl Default for Counter {
    fn default() -> Self {
        Self::new()
    }
}
