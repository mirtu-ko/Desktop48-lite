//! 通用 IPC 桥（对照 Electron 版 `src/preload/index.ts` 的 `mainAPI` 契约）。
//!
//! 渲染层只认一个 command：`invoke('main_api', { channel, args })`。
//!
//! 本文件只放三件事：上下文 `BridgeContext`、窗口权限表（`FLOAT_WINDOW_CHANNELS` /
//! `channel_allowed_for_window`）、以及按通道名路由到各域的 `dispatch_from`。
//! 具体通道实现在 `channels/` 下按域分文件（net / data / media / danmaku / rooms /
//! float / system / tasks / player / settings），每个文件一个 `match`。
//!
//! 新增通道：在对应域加分支 → `CHANNELS` 补名字 →（仅播放窗可用时）补 `FLOAT_WINDOW_CHANNELS`
//! → `src/bridge.ts` 补类型。参数与返回值仍以契约文件为唯一事实来源。

/// 按域的通道实现：每个文件一个 `dispatch`，`mod.rs` 只做权限收敛与路由。
mod channels;

use std::path::Path;
use std::sync::{Arc, OnceLock};

use tauri::{AppHandle, Manager};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::{
    allowed_path, bilibili, identity, image_file, media, migrate, net, pocket,
    power_save::SleepBlocker,
};

/// 已实现的通道清单（`probe` 与文档共用；也是契约覆盖率的检查锚点）。
pub const CHANNELS: &[&str] = &[
    "netRequest",
    "imageDataUrl",
    "bilibiliImageDataUrl",
    "netDiagnose",
    "getAppInfo",
    // 仅开发模式：复制当前账号 Token、聊天室模拟推送（生产构建不注册）
    #[cfg(debug_assertions)]
    "devCopyPocketToken",
    #[cfg(debug_assertions)]
    "devListPocketChatrooms",
    #[cfg(debug_assertions)]
    "devInjectPocketRaw",
    #[cfg(debug_assertions)]
    "devGetPocketDanmakuCapture",
    #[cfg(debug_assertions)]
    "devSetPocketDanmakuCapture",
    #[cfg(debug_assertions)]
    "devPocketRoomQChatHistory",
    // database.json 只读（成员 / 名单 / 配置 / 成员树）
    "hasMembers",
    "getAllMembers",
    "getMemberInfo",
    "getMemberFlags",
    "getConfig",
    "getMemberTree",
    "setConfig",
    "setMemberFlags",
    "addMemberFlag",
    "addMemberFlags",
    "removeMemberFlag",
    "saveMemberData",
    // 目录选择与直播本地转流
    "selectDirectory",
    "createLiveStream",
    "createBilibiliLiveStream",
    "stopLiveStream",
    "preventSleep",
    "allowSleep",
    // 系统集成：打开本地路径 / 外链 / 图片剪贴板 / 保存图片 / B 站房间信息
    "openPath",
    "openExternal",
    "openShareWeb",
    "copyImageToClipboard",
    "saveImageFile",
    // 下载 / 录制任务（内置 HLS / RTMP；事件走 downloadTask* / recordTask* 广播）
    "downloadTaskStart",
    "downloadTaskStop",
    "downloadTaskList",
    "downloadTaskRemove",
    "recordTaskStart",
    "recordTaskStop",
    "recordTaskList",
    "recordTaskRemove",
    "bilibiliRoomInfos",
    // B 站直播弹幕（WSS + brotli，事件走 danmakuBatch）
    "notifyLiveUnavailable",
    "danmakuStart",
    "danmakuStop",
    // B 站登录 Cookie / 关注开播列表（主窗口设置与公演页）
    "getBilibiliCookieStatus",
    "openBilibiliCookieLogin",
    "validateBilibiliCookie",
    "saveBilibiliCookie",
    "clearBilibiliCookie",
    "getBilibiliFollowedLiveRooms",
    // 设置页：路径拼接 / 版本号
    // （自动更新已整块移除：设置页只留一个跳 GitHub Releases 的静态入口，不再有检查/下载通道）
    "pathJoin",
    "getAppVersion",
    "getRemoteConfig",
    // 置顶偏好：设置页写入，独立播放窗按它决定默认层级
    "floatWindowSetTopmostPreference",
    // 独立播放窗：创建 / 载荷回取 / 按比例定形 / 播放状态 / 本窗置顶
    "openFloatWindow",
    "floatPlayerGetPayload",
    "floatWindowFitAspect",
    "floatWindowSetPlaying",
    "floatWindowGetTopmost",
    "floatWindowSetTopmost",
    // 账号域（发码 / 登录 / 校验 / 签到 / 关注同步）
    "pocketSendSms",
    "pocketLoginByCode",
    "pocketLoginByPassword",
    "pocketLoginBySigua",
    "pocketLoginByToken",
    "pocketGetAuthState",
    "pocketListAccounts",
    "pocketSwitchAccount",
    "pocketSwitchToGuest",
    "pocketRemoveAccount",
    "pocketLogout",
    "pocketVerifyLogin",
    "pocketCheckIn",
    "pocketGetLiveResult",
    "pocketGetFollowedIds",
    "pocketFollowMember",
    "pocketUnfollowMember",
    // 口袋聊天室弹幕（Rust 持有 TCP 长连接，事件走 pocketDanmakuBatch）
    "pocketGetLiveRoom",
    "pocketDanmakuStart",
    "pocketDanmakuSend",
    "pocketDanmakuStop",
    "pocketBubbleSkin",
    "pocketEntryEffect",
    "pocketGiftEffect",
    // 房间域（频道解析 / 状态统一查询 / 历史 / 精华 / 末条 / 发言删帖 + QChat 订阅）
    "pocketGetRoomChannel",
    "pocketGetRoomChannels",
    "pocketGetServerDetail",
    "pocketGetRoomServerIcons",
    "pocketInspectRoomChannel",
    "pocketGetRoomMessages",
    "pocketGetRoomEssenceMessages",
    "pocketGetRoomLastMessages",
    "pocketRoomBubbleSkin",
    "pocketUnreadState",
    "pocketSetRoomAlerts",
    "pocketSendTestRoomAlert",
    "pocketRoomAlertMembers",
    "pocketSetRoomViewing",
    "pocketMarkRead",
    "pocketMarkAllRead",
    // 小房间（门禁频道）：发现 / 作废 / 暗号提交
    "pocketRefreshSmallChannel",
    "pocketInvalidateSmallChannel",
    "pocketCheckRoomAnswer",
    "roomAlbumDownload",
    "pocketRoomQChatEnter",
    "pocketRoomQChatLeave",
    "pocketGetLinkedAccounts",
    "pocketSwitchLinkedAccount",
    "pocketSendRoomMessage",
    "pocketDeleteRoomMessage",
    "pocketGetConversations",
    "pocketGetConversationMessages",
    "pocketGetFanpaiCosts",
    "pocketSubmitFanpaiQuestion",
    "pocketGetSpeakPermission",
    // 直播 / 房间送礼（共用账号级待核对锁与钱包）
    "pocketGetLiveGifts",
    "pocketGetLiveGiftBalance",
    "pocketGetLiveGiftQuantities",
    "pocketSendLiveGift",
    "pocketGetRoomGifts",
    "pocketGetRoomGiftQuantities",
    "pocketSendRoomGift",
    "pocketCheckGiftConsumeReminder",
    "pocketRememberGiftConsumeReminder",
    "pocketGetLiveGiftReview",
    "pocketClearLiveGiftReview",
];

/// 独立播放窗（label = `live:<id>` / `playback:<id>` / `video:<id>`）允许调用的通道。
///
/// 播放器与主窗复用同一份渲染层，但实际调用面只有播放、弹幕、下载/录制任务和窗口壳。
/// 这里按「最小可用集合」收敛：账号写操作、成员库写入、图片保存、反馈 / 更新等
/// 不开放给播放窗；新增播放器功能时要同步补这份清单。
const FLOAT_WINDOW_CHANNELS: &[&str] = &[
    // 窗口壳（浮窗自己的标题栏与全屏）
    // 浮窗载荷 / 几何 / 置顶
    "floatPlayerGetPayload",
    "floatWindowFitAspect",
    "floatWindowSetPlaying",
    "floatWindowGetTopmost",
    "floatWindowSetTopmost",
    // 播放会话与防休眠
    "createLiveStream",
    "createBilibiliLiveStream",
    "stopLiveStream",
    "preventSleep",
    "allowSleep",
    "notifyLiveUnavailable",
    // 播放器数据面：详情走通用 HTTP 代理，头像 / 封面允许转 data URL
    "netRequest",
    "imageDataUrl",
    "openExternal",
    // 配置：弹幕摆放 / 下载目录读取
    "getConfig",
    "setConfig",
    "pathJoin",
    "openPath",
    // 下载 / 录制任务（播放器内的录制与回放下载按钮）
    "downloadTaskStart",
    "downloadTaskStop",
    "downloadTaskList",
    "downloadTaskRemove",
    "recordTaskStart",
    "recordTaskStop",
    "recordTaskList",
    "recordTaskRemove",
    // 弹幕与登录态只读
    "pocketGetAuthState",
    "pocketGetLiveRoom",
    "pocketGetLiveResult",
    // 直播弹幕发送前的成员房间禁言检测（channel 解析 + room/info 权限）
    "pocketGetRoomChannel",
    "pocketInspectRoomChannel",
    "pocketDanmakuStart",
    "pocketDanmakuSend",
    "pocketDanmakuStop",
    "pocketBubbleSkin",
    "pocketEntryEffect",
    "pocketGiftEffect",
    "danmakuStart",
    "danmakuStop",
    "bilibiliRoomInfos",
    // 直播送礼（浮窗内的 LivePlayer 同样提供礼物面板）
    "pocketGetLiveGifts",
    "pocketGetLiveGiftBalance",
    "pocketGetLiveGiftQuantities",
    "pocketSendLiveGift",
    "pocketCheckGiftConsumeReminder",
    "pocketRememberGiftConsumeReminder",
    "pocketGetLiveGiftReview",
    "pocketClearLiveGiftReview",
];

/// 通道是否允许由该窗口发起：`main` 全放行，`live:*` / `playback:*` / `video:*` 只放行
/// [`FLOAT_WINDOW_CHANNELS`]，其它 label 默认拒绝。无窗口上下文的调用不走这里。
fn channel_allowed_for_window(label: &str, channel: &str) -> bool {
    if label == "main" {
        return true;
    }
    if crate::float_window::split_label(label).is_some() {
        return FLOAT_WINDOW_CHANNELS.contains(&channel);
    }
    false
}

fn unread_total(snapshot: &crate::unread::PocketUnreadBatch) -> i64 {
    snapshot.rooms.values().map(|room| room.count).sum()
}

/// 桥的后端上下文：设备身份、业务 API 客户端、HTTP 出口闸门。
/// 一个进程一份，由 Tauri 的 `manage` 持有。
pub struct BridgeContext {
    gate: Arc<net::NetGate>,
    http: reqwest::Client,
    /// 诊断用短超时客户端（8s，见 `diagnose`）。
    diagnose_http: reqwest::Client,
    /// 本地 HTTP-FLV 服务；`new_isolated` 默认不监听，App setup / 探针显式 `start_media()`。
    media: media::MediaServer,
    sleep: SleepBlocker,
    /// 账号域：凭证读盘 / 系统钥匙串 / 登录态广播。
    pocket: Arc<pocket::PocketAccount>,
    /// 成员库：启动时由后台线程装载，装载完成前为空库（`has_members() == false`）。
    db: Arc<crate::db_slot::DatabaseSlot>,
    /// B 站官方直播间信息缓存（5 分钟）。
    bilibili: bilibili::BilibiliRoomCache,
    /// B 站出口客户端：不走 pocketapi 白名单（对照 Electron 的直连 fetch）。
    bilibili_http: reqwest::Client,
    /// B 站 Cookie / 关注直播列表 / playurl 解析缓存（Cookie 只留本机）。
    bilibili_live: crate::bilibili_live::BilibiliLive,
    /// 独立播放窗：载荷表 + 各窗的尺寸 / 置顶状态。
    floats: crate::float_window::FloatWindows,
    /// 聊天室弹幕会话：按 chatroomId 复用连接，窗口只是订阅者。
    danmaku: crate::danmaku::DanmakuSessions,
    /// 房间域 HTTP 缓存（发言权限 30s / server 频道列表 5min）。
    room_cache: Arc<crate::room::RoomCache>,
    /// 房间 QChat 会话表（账号维度，按频道订阅）。
    room_qchat: crate::room_qchat::RoomQChatSessions,
    /// 房间提醒：按偏好持有后台 QChat 订阅并投递桌面通知。
    room_alerts: Arc<crate::room_alerts::RoomAlertRuntime>,
    /// 房间未读检测（Rust 是唯一真相，渲染层只做镜像）。
    unread: Arc<crate::unread::UnreadStore>,
    /// B 站弹幕会话（按房间复用一条 WSS 连接）。
    danmaku_sessions: crate::bilibili_danmaku::DanmakuSessions,
    /// 下载 / 录制任务（内置 HLS / RTMP，事件广播给全部窗口）。
    tasks: crate::tasks::TaskRuntime,
    /// 远程配置（紧急开关）：拉取 / 本地缓存 / 定时刷新。
    remote_config: Arc<crate::remote_config::RemoteConfigStore>,
    app: OnceLock<AppHandle>,
    device_id: String,
}

impl BridgeContext {
    pub fn new(data_dir: &Path) -> Result<Self, String> {
        // 先迁移旧版数据，再读设备 ID：复用旧设备 ID 才不会让服务端当成新安装。
        let report = migrate::migrate_legacy_data(data_dir);
        if let Some(note) = report.note
            && !report.migrated
        {
            eprintln!("[migrate] 跳过: {note}");
        }

        // 默认一律走系统钥匙串（与 Electron 版一致）。
        //
        // 仅在显式设置 `D48_PLAIN_VAULT=1` 时才退化为明文：debug 二进制每次重编译都会换
        // cdhash，macOS Keychain 会认为换了应用而反复弹密码框，本地高频调试时可以临时用它绕开。
        // **这是仅供开发的逃逸口，不是默认行为**——生产构建里这个变量无效。
        #[cfg(debug_assertions)]
        let plain_vault = std::env::var("D48_PLAIN_VAULT").as_deref() == Ok("1");
        #[cfg(not(debug_assertions))]
        let plain_vault = false;

        let (vault, bilibili_vault): (Box<dyn pocket::TokenVault>, Box<dyn pocket::TokenVault>) =
            if plain_vault {
                crate::app_log::log_line(
                    "[pocket] D48_PLAIN_VAULT=1：本次运行使用明文凭证（仅调试用）",
                );
                (
                    Box::new(pocket::PlainOnlyVault),
                    Box::new(pocket::PlainOnlyVault),
                )
            } else {
                (
                    Box::new(pocket::KeyringVault),
                    Box::new(pocket::KeyringVault),
                )
            };
        Self::build(data_dir, vault, bilibili_vault)
    }

    /// 不触发旧数据迁移的构造：单测与探针用，避免把本机真实 `database.json` 复制进临时目录。
    pub fn new_isolated(data_dir: &Path) -> Result<Self, String> {
        // 单测 / 探针不触碰真实系统钥匙串，凭证只活在本进程内存。
        Self::build(
            data_dir,
            Box::new(pocket::MemoryVault::default()),
            Box::new(pocket::MemoryVault::default()),
        )
    }

    fn build(
        data_dir: &Path,
        vault: Box<dyn pocket::TokenVault>,
        bilibili_vault: Box<dyn pocket::TokenVault>,
    ) -> Result<Self, String> {
        let device_id = identity::load_or_create_device_id(data_dir);
        let http = net::new_client()?;
        let pocket = pocket::PocketAccount::load(
            data_dir.to_path_buf(),
            device_id.clone(),
            http.clone(),
            vault,
        );
        // 未读按账号分文件：启动时挂载当前激活账号（旧版单文件会在这里迁入）。
        let active_account = pocket.active_account_id();
        let pocket = Arc::new(pocket);
        let room_cache = Arc::new(crate::room::RoomCache::load(data_dir));
        let room_qchat = crate::room_qchat::RoomQChatSessions::new();
        {
            let auth_pocket = pocket.clone();
            room_qchat.set_auth_expired_handler(Arc::new(move || auth_pocket.expire()));
            room_qchat.set_room_access(room_cache.clone(), pocket.clone());
        }
        let unread = Arc::new(crate::unread::UnreadStore::load(data_dir));
        unread.set_active_account(
            (!active_account.is_empty()).then_some(active_account),
            (!pocket.auth_state().user_id.is_empty()).then_some(pocket.auth_state().user_id),
            true,
            false,
        );
        {
            // room/info 单一出口观察者：只有当前缓存回包才改门禁真相源；旧在途回包不得清掉新门禁 / 冷却。
            let unread_for_inspect = unread.clone();
            room_cache.set_inspect_listener(Some(Arc::new(move |channel_id, state| match state {
                crate::room::RoomChannelState::Ok { meta, .. } => {
                    unread_for_inspect.sync_small_channel_gate(channel_id, None);
                    if let Some(name) = meta.get("channelName").and_then(Value::as_str) {
                        let server_id = meta
                            .get("serverId")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        unread_for_inspect.remember_channel_name(server_id, channel_id, name);
                    }
                }
                crate::room::RoomChannelState::Gated { gate, .. } => {
                    unread_for_inspect
                        .sync_small_channel_gate(channel_id, Some(gate.kind.as_str()));
                }
                crate::room::RoomChannelState::Missing { .. } => {}
            })));
        }
        // 出口闸门被任务下载器共用，先落地再分发
        let gate = Arc::new(net::NetGate::new());
        let bilibili_live = crate::bilibili_live::BilibiliLive::new(data_dir, bilibili_vault);
        let media = media::MediaServer::new();
        media.set_bilibili_live(bilibili_live.clone());
        Ok(Self {
            gate: gate.clone(),
            http,
            diagnose_http: net::new_client_with_timeout(std::time::Duration::from_secs(8))?,
            // 迁移完成后再装载；只读，不创建/改写数据库文件。
            // 装载放在后台（见 lib.rs setup），这里先给空库，首屏不用等 1.6 MB 解析。
            db: Arc::new(crate::db_slot::DatabaseSlot::empty()),
            media,
            sleep: SleepBlocker::new(),
            pocket,
            bilibili: bilibili::BilibiliRoomCache::new(),
            // B 站出口单独一份策略：它的 CDN 跳转不在 48 系白名单里（见 `net::new_bilibili_client`）
            bilibili_http: net::new_bilibili_client()?,
            bilibili_live,
            floats: crate::float_window::FloatWindows::new(),
            danmaku: crate::danmaku::DanmakuSessions::new(),
            room_cache,
            room_qchat,
            room_alerts: Arc::new(crate::room_alerts::RoomAlertRuntime::default()),
            unread,
            danmaku_sessions: crate::bilibili_danmaku::DanmakuSessions::new(),
            // 下载任务的 HLS 请求与服务端请求共用同一道出口闸门
            tasks: crate::tasks::TaskRuntime::new(gate.clone()),
            remote_config: Arc::new(crate::remote_config::RemoteConfigStore::load(data_dir)),
            app: OnceLock::new(),
            device_id,
        })
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn gate(&self) -> &net::NetGate {
        &self.gate
    }

    /// 成员库句柄（后台装载完成后指向真实库；装载前读到的是一份空库快照）。
    pub fn database_slot(&self) -> &crate::db_slot::DatabaseSlot {
        &self.db
    }

    /// 读一条配置（测试 / 探针用）。读接口一律走 [`Self::database_slot`] 的 `with`。
    #[cfg(any(test, debug_assertions))]
    pub fn debug_config(&self, key: &str) -> Result<Value, String> {
        self.db.with(|db| db.config(key))
    }

    pub fn sleep(&self) -> &SleepBlocker {
        &self.sleep
    }

    pub fn pocket(&self) -> &pocket::PocketAccount {
        &self.pocket
    }

    /// 后台装载凭证（钥匙串可能阻塞，只交给阻塞线程池）。
    pub fn pocket_handle(&self) -> Arc<pocket::PocketAccount> {
        Arc::clone(&self.pocket)
    }

    /// 成员库句柄（退出前 flush 防抖写入）。
    pub fn db(&self) -> &crate::db_slot::DatabaseSlot {
        &self.db
    }

    pub fn media(&self) -> &media::MediaServer {
        &self.media
    }

    /// 下载 / 录制任务表（退出时清理）。
    pub fn tasks(&self) -> &crate::tasks::TaskRuntime {
        &self.tasks
    }

    /// 远程配置存储（Rust 持有快照，渲染层经 getRemoteConfig / remoteConfigChanged 消费）。
    pub fn remote_config(&self) -> Arc<crate::remote_config::RemoteConfigStore> {
        Arc::clone(&self.remote_config)
    }

    /// B 站弹幕会话表（退出时清理）。
    pub fn bilibili_danmaku(&self) -> &crate::bilibili_danmaku::DanmakuSessions {
        &self.danmaku_sessions
    }

    /// B 站 Cookie / 关注直播 / playurl 服务。
    pub fn bilibili_live(&self) -> &crate::bilibili_live::BilibiliLive {
        &self.bilibili_live
    }

    /// 房间未读检测器（App 启动时挂轮询；测试 / 探针可直接读快照）。
    pub fn unread(&self) -> &crate::unread::UnreadStore {
        &self.unread
    }

    pub fn room_cache(&self) -> &crate::room::RoomCache {
        &self.room_cache
    }

    /// 成员库里的官方账号 userId 列表（小房间发现区分官方 server 副频道用）。
    pub fn official_ids(&self) -> Vec<i64> {
        self.db.with(|db| db.official_ids())
    }

    /// 账号凭证失效（可能发生在任意请求里）：当前未读挂载卸下、长连接重置并广播账号列表。
    pub fn handle_auth_expired(&self) {
        if let Some(app) = self.app.get() {
            crate::share_window::close_share_window(app);
        }
        self.room_cache.clear_account_cache();
        self.room_qchat.reset();
        self.room_alerts.reset();
        self.danmaku.reset();
        self.unread.set_active_account(None, None, true, false);
        self.publish_unread();
        if let Ok(accounts) = to_value(&self.pocket.list_accounts()) {
            self.broadcast("pocketAccountsChanged", accounts);
        }
    }

    /// 一轮未读检测：关注 = 口袋关注 ∪ 本地关注 − 屏蔽（与渲染层房间页同口径）。
    pub async fn unread_tick(&self) -> Result<bool, String> {
        // 区分「无关注」与「拉取失败」，避免后者误触发差集清理清空缓存和水位。
        let (pocket_ids, followed_loaded) = match self.pocket.followed_ids(None).await {
            Ok(ids) => (ids, true),
            Err(err) => {
                crate::app_log::log_line(&format!(
                    "[pocket-unread] 关注列表拉取失败，本轮不清理频道缓存: {err}"
                ));
                (Vec::new(), false)
            }
        };
        let local_ids = self
            .db
            .with(|db| db.member_flag_ids("followed").unwrap_or_default());
        let blocked = self
            .db
            .with(|db| db.member_flag_ids("blocked").unwrap_or_default());
        let mut followed: Vec<i64> = pocket_ids;
        for id in local_ids {
            if !followed.contains(&id) {
                followed.push(id);
            }
        }
        let changed = self
            .unread
            .tick(
                &self.pocket,
                &self.room_cache,
                &followed,
                followed_loaded,
                &blocked,
            )
            .await?;
        // 小房间发现排在计数之后：它要读 channels 里已解析的大房间，也要把新频道纳入下一轮计数。
        // 失败只记日志——小房间拿不到不该影响大房间未读。
        let official_ids = self.official_ids();
        let discovered = match self
            .unread
            .discover_small_channels(
                &self.pocket,
                &self.room_cache,
                None,
                false,
                &official_ids,
                None,
            )
            .await
        {
            Ok(dirty) => dirty,
            Err(err) => {
                crate::app_log::log_line(&format!(
                    "[pocket-unread] 小房间枚举失败（下一轮再试）: {err}"
                ));
                false
            }
        };
        if changed || discovered {
            self.publish_unread();
        }
        Ok(changed || discovered)
    }

    /// 登录成功后立刻补一轮未读，别等下一轮轮询（最坏 60s+）。
    ///
    /// 失败只记日志：拉不到未读不影响登录本身成功。
    fn refresh_unread_after_login(&self) {
        let handle = self.app.get();
        let Some(app) = handle else {
            return;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let Some(context) = app.try_state::<BridgeContext>() else {
                return;
            };
            if let Err(err) = context.unread_tick().await {
                crate::app_log::log_line(&format!("[pocket-unread] 登录后首轮检测失败: {err}"));
            }
        });
    }

    /// 同步主窗口系统未读角标（冷启动窗口显形后也需补调一次，避免 Windows 任务栏按钮尚未创建时丢失）。
    pub fn sync_unread_badge(&self) {
        self.apply_unread_badge(unread_total(&self.unread.snapshot()));
    }

    fn apply_unread_badge(&self, total: i64) {
        if let Some(app) = self.app.get()
            && let Some(window) = app.get_webview_window("main")
        {
            crate::platform::sync_window_unread_badge(&window, total);
        }
    }

    /// 广播未读快照并同步系统角标（未读变化的唯一入口）。
    pub fn publish_unread(&self) {
        let snapshot = self.unread.snapshot();
        self.apply_unread_badge(unread_total(&snapshot));
        match to_value(&snapshot) {
            Ok(snapshot) => self.broadcast("pocketUnreadBatch", snapshot),
            Err(err) => crate::app_log::log_line(&format!(
                "[pocket-unread] 快照序列化失败，跳过本轮广播: {err}"
            )),
        }
    }

    /// 聊天室弹幕会话表（测试 / 探针的清理入口）。
    pub fn danmaku(&self) -> &crate::danmaku::DanmakuSessions {
        &self.danmaku
    }

    /// 房间 QChat 会话表（退出清理入口）。
    pub fn room_qchat(&self) -> &crate::room_qchat::RoomQChatSessions {
        &self.room_qchat
    }

    pub fn room_alerts(&self) -> Arc<crate::room_alerts::RoomAlertRuntime> {
        Arc::clone(&self.room_alerts)
    }

    /// 独立播放窗状态表（窗口生命周期与置顶策略）。
    pub fn float_windows(&self) -> &crate::float_window::FloatWindows {
        &self.floats
    }

    /// 发起请求的窗口：窗口控制通道按它定位，而不是主窗口。
    /// 由 App setup 注入；隔离测试/探针没有 AppHandle，下载进度自然丢弃。
    pub fn set_app_handle(&self, app: AppHandle) {
        self.pocket.set_app_handle(app.clone());
        let _ = self.app.set(app);
    }

    pub(crate) fn app_handle(&self) -> Result<AppHandle, String> {
        self.app
            .get()
            .cloned()
            .ok_or_else(|| "窗口尚未就绪".to_string())
    }

    /// 只推给指定窗口（例如图钉状态只属于那一扇窗）。
    fn broadcast_to(&self, label: &str, event: &str, payload: Value) {
        if let Some(app) = self.app.get() {
            use tauri::Emitter;
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.emit(event, payload);
            }
        }
    }

    /// 广播事件到全部窗口（主窗与独立播放窗共用同一份状态）。
    pub(crate) fn broadcast(&self, event: &str, payload: Value) {
        if let Some(app) = self.app.get() {
            use tauri::Emitter;
            let _ = app.emit(event, payload);
        }
    }

    /// 系统标准用户目录 + 用户配置的目录（与 Electron `registerSystemIpc` 的放行根一致）。
    fn allowed_open_roots(&self) -> Vec<std::path::PathBuf> {
        let mut roots: Vec<std::path::PathBuf> = Vec::new();
        let home = std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .or_else(dirs_home);
        if let Some(home) = home {
            for name in [
                "Desktop",
                "Downloads",
                "Documents",
                "Movies",
                "Pictures",
                "Music",
            ] {
                roots.push(home.join(name));
            }
        }
        if let Some(app) = self.app.get()
            && let Ok(dir) = app.path().app_data_dir()
        {
            roots.push(dir);
        }
        if let Ok(Value::String(dir)) = self.db.with(|db| db.config("downloadDirectory"))
            && !dir.is_empty()
        {
            roots.push(std::path::PathBuf::from(dir));
        }
        roots
    }

    /// `openPath`：先过白名单，再用系统默认程序打开；失败以错误返回（不静默丢失）。
    fn open_path(&self, file_path: &str) -> Result<(), String> {
        let roots = self.allowed_open_roots();
        if !allowed_path::is_path_in_allowed_roots(
            file_path,
            &roots,
            allowed_path::case_insensitive(),
        ) {
            return Err(format!("路径不在允许范围内: {file_path}"));
        }
        let status = crate::platform::open_with_default_app(file_path);
        match status {
            Ok(status) if status.success() => Ok(()),
            Ok(status) => Err(format!("打开路径失败: 退出码 {status}")),
            Err(err) => Err(format!("打开路径失败: {err}")),
        }
    }

    /// 把 PNG 字节写进系统剪贴板（经 `tauri-plugin-clipboard-manager`）。
    ///
    /// 以前用 `osascript` / PowerShell 临时文件绕过：既多一次子进程和磁盘写，
    /// Linux 又直接不支持。插件底层是 arboard，三平台同一套代码。
    /// 剪贴板不是主线程安全的（Linux 上在主线程读会死锁），放到阻塞线程池里写。
    async fn copy_png_to_clipboard(&self, bytes: Vec<u8>) -> Result<(), String> {
        let app = self
            .app
            .get()
            .cloned()
            .ok_or_else(|| "复制图片仅在桌面应用内可用".to_string())?;
        let image = crate::image_file::decode_png_to_rgba(&bytes)?;
        tokio::task::spawn_blocking(move || {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            app.clipboard()
                .write_image(&image)
                .map_err(|err| format!("复制图片失败: {err}"))
        })
        .await
        .map_err(|err| format!("复制图片失败: {err}"))?
    }

    /// 原生保存对话框（无父窗口：frameless 主窗在有父窗口的模态对话框期间会刷白）。
    async fn save_png(&self, bytes: Vec<u8>, file_name: String) -> Result<Option<String>, String> {
        let app = self
            .app
            .get()
            .cloned()
            .ok_or_else(|| "保存图片仅在桌面应用内可用".to_string())?;
        let dialog = tokio::task::spawn_blocking(move || {
            use tauri_plugin_dialog::DialogExt;
            app.dialog()
                .file()
                .set_title("保存生日贺卡")
                .set_file_name(&file_name)
                .add_filter("PNG 图片", &["png"])
                .blocking_save_file()
        })
        .await
        .map_err(|err| format!("保存对话框失败: {err}"))?;
        let Some(target) = dialog else {
            return Ok(None);
        };
        let path = target
            .into_path()
            .map_err(|err| format!("保存路径无效: {err}"))?;
        let final_path = image_file::ensure_png_extension(&path.to_string_lossy());
        std::fs::write(&final_path, &bytes).map_err(|err| format!("写入图片失败: {err}"))?;
        Ok(Some(final_path))
    }

    /// App setup / 探针显式启动本地流服务；失败只影响直播，不影响其余通道。
    pub fn start_media(&self) -> Result<u16, String> {
        self.media.start()
    }

    /// 通道分发：args 为位置参数数组，与 Electron `InvokeSpec<[...]>` 一一对应。
    pub async fn dispatch(&self, channel: &str, args: &[Value]) -> Result<Value, String> {
        self.dispatch_from(channel, args, None).await
    }

    /// 带发起窗口的通道分发：窗口控制 / 浮窗通道需要知道是哪个窗在问。
    pub async fn dispatch_from(
        &self,
        channel: &str,
        args: &[Value],
        caller: Option<&tauri::WebviewWindow>,
    ) -> Result<Value, String> {
        // 主窗与独立播放窗共用同一份渲染层，但能力面不同：按发起窗口的 label 收敛通道，
        // 避免播放窗（以及将来任何新窗口）悄悄拿到账号 / 文件 / 任务写的全量权限。
        if let Some(window) = caller
            && !channel_allowed_for_window(window.label(), channel)
        {
            return Err(format!(
                "通道 {channel} 不允许在窗口 {} 中调用",
                window.label()
            ));
        }

        match channel {
            // 通用 HTTP 代理：白名单 / 限流 / 身份头都在 net 模块，桥只转发。
            "netRequest" | "imageDataUrl" | "bilibiliImageDataUrl" | "netDiagnose" => {
                channels::net::dispatch(self, channel, args, caller).await
            }
            // 成员库 / 配置
            "hasMembers" | "getAllMembers" | "getMemberInfo" | "getMemberFlags" | "getConfig"
            | "getMemberTree" | "setConfig" | "setMemberFlags" | "addMemberFlag"
            | "addMemberFlags" | "removeMemberFlag" | "saveMemberData" => {
                channels::data::dispatch(self, channel, args, caller).await
            }
            // 媒体目录选择
            "selectDirectory" => channels::media::dispatch(self, channel, args, caller).await,
            // 仅开发模式：跨窗口聊天室列表 / 模拟推送（生产构建整段不编译）
            #[cfg(debug_assertions)]
            "devListPocketChatrooms"
            | "devInjectPocketRaw"
            | "devGetPocketDanmakuCapture"
            | "devSetPocketDanmakuCapture" => {
                channels::danmaku::dispatch(self, channel, args, caller).await
            }
            #[cfg(debug_assertions)]
            "devPocketRoomQChatHistory" => {
                channels::rooms::dispatch(self, channel, args, caller).await
            }
            // 口袋直播弹幕
            "pocketDanmakuStart"
            | "pocketDanmakuSend"
            | "pocketGetLiveRoom"
            | "pocketGetLiveResult"
            | "pocketDanmakuStop"
            | "pocketBubbleSkin"
            | "pocketEntryEffect"
            | "pocketGiftEffect"
            | "roomAlbumDownload" => channels::danmaku::dispatch(self, channel, args, caller).await,
            // 房间域
            "pocketRefreshSmallChannel"
            | "pocketInvalidateSmallChannel"
            | "pocketCheckRoomAnswer"
            | "pocketUnreadState"
            | "pocketSetRoomAlerts"
            | "pocketSendTestRoomAlert"
            | "pocketRoomAlertMembers"
            | "pocketSetRoomViewing"
            | "pocketMarkRead"
            | "pocketMarkAllRead"
            | "pocketGetRoomChannel"
            | "pocketGetRoomChannels"
            | "pocketGetServerDetail"
            | "pocketGetRoomServerIcons"
            | "pocketInspectRoomChannel"
            | "pocketGetRoomMessages"
            | "pocketGetRoomEssenceMessages"
            | "pocketGetRoomLastMessages"
            | "pocketRoomBubbleSkin"
            | "pocketRoomQChatEnter"
            | "pocketRoomQChatLeave"
            | "pocketSendRoomMessage"
            | "pocketDeleteRoomMessage"
            | "pocketGetConversations"
            | "pocketGetConversationMessages"
            | "pocketGetFanpaiCosts"
            | "pocketSubmitFanpaiQuestion"
            | "pocketGetSpeakPermission" => {
                channels::rooms::dispatch(self, channel, args, caller).await
            }
            // 礼物域（直播 / 房间送礼与理性消费提醒）
            "pocketGetLiveGifts"
            | "pocketGetLiveGiftBalance"
            | "pocketGetLiveGiftQuantities"
            | "pocketSendLiveGift"
            | "pocketGetRoomGifts"
            | "pocketGetRoomGiftQuantities"
            | "pocketSendRoomGift"
            | "pocketCheckGiftConsumeReminder"
            | "pocketRememberGiftConsumeReminder"
            | "pocketGetLiveGiftReview"
            | "pocketClearLiveGiftReview" => {
                channels::gifts::dispatch(self, channel, args, caller).await
            }
            // 独立播放窗
            "openFloatWindow"
            | "floatPlayerGetPayload"
            | "floatWindowFitAspect"
            | "floatWindowSetPlaying"
            | "floatWindowGetTopmost"
            | "floatWindowSetTopmost"
            | "floatWindowSetTopmostPreference" => {
                channels::float::dispatch(self, channel, args, caller).await
            }
            // 系统集成
            "openPath"
            | "openExternal"
            | "copyImageToClipboard"
            | "saveImageFile"
            | "getRemoteConfig" => channels::system::dispatch(self, channel, args, caller).await,
            // 下载 / 录制任务
            "downloadTaskStart" | "downloadTaskStop" | "downloadTaskList"
            | "downloadTaskRemove" | "recordTaskStart" | "recordTaskStop" | "recordTaskList"
            | "recordTaskRemove" => channels::tasks::dispatch(self, channel, args, caller).await,
            // 播放器侧零散通道：下架中转 / B 站弹幕 / B 站直播与 Cookie
            "notifyLiveUnavailable"
            | "danmakuStart"
            | "danmakuStop"
            | "bilibiliRoomInfos"
            | "getBilibiliCookieStatus"
            | "validateBilibiliCookie"
            | "saveBilibiliCookie"
            | "clearBilibiliCookie"
            | "openBilibiliCookieLogin"
            | "getBilibiliFollowedLiveRooms"
            | "createBilibiliLiveStream" => {
                channels::player::dispatch(self, channel, args, caller).await
            }
            // 仅开发模式：复制当前账号 Token（生产构建整段不编译）
            #[cfg(debug_assertions)]
            "devCopyPocketToken" => channels::settings::dispatch(self, channel, args, caller).await,
            // 设置页 / 账号 / 窗口壳
            "pathJoin"
            | "getAppVersion"
            | "createLiveStream"
            | "stopLiveStream"
            | "preventSleep"
            | "allowSleep"
            | "pocketSendSms"
            | "openShareWeb"
            | "pocketLoginByCode"
            | "pocketLoginByPassword"
            | "pocketLoginBySigua"
            | "pocketLoginByToken"
            | "pocketGetAuthState"
            | "pocketListAccounts"
            | "pocketSwitchAccount"
            | "pocketSwitchToGuest"
            | "pocketRemoveAccount"
            | "pocketGetLinkedAccounts"
            | "pocketSwitchLinkedAccount"
            | "pocketLogout"
            | "pocketVerifyLogin"
            | "pocketCheckIn"
            | "pocketGetFollowedIds"
            | "pocketFollowMember"
            | "pocketUnfollowMember"
            | "getAppInfo" => channels::settings::dispatch(self, channel, args, caller).await,

            other => Err(format!("未实现的通道: {other}")),
        }
    }
}

fn arg<T: DeserializeOwned>(args: &[Value], index: usize) -> Result<T, String> {
    serde_json::from_value(args.get(index).cloned().unwrap_or(Value::Null))
        .map_err(|err| format!("参数 #{} 解析失败: {err}", index + 1))
}

/// 发起窗口的 label：多窗口订阅、防休眠租约都按它归属（无窗口调用点归到主窗）。
pub(super) fn caller_label(caller: Option<&tauri::WebviewWindow>) -> String {
    caller
        .map(|window| window.label().to_string())
        .unwrap_or_else(|| "main".to_string())
}

/// `openExternal` 的 URL 闸门：只放行 http/https，拒绝 `file:` / `javascript:` 等。
pub(super) fn validate_external_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url).map_err(|err| format!("URL 无效: {err}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("只允许打开 http/https 链接: {url}"));
    }
    if parsed.host_str().is_none() {
        return Err(format!("URL 缺少主机名: {url}"));
    }
    Ok(parsed)
}

/// 用系统默认浏览器打开外链。
///
/// 参数只通过进程参数传递，不拼 shell，避免 URL 里的 `&` / `|` 被解释成命令分隔符。
pub(super) fn open_external_url(url: &str) -> Result<(), String> {
    let parsed = validate_external_url(url)?;
    // 用规范化后的字符串：URL 里的空格 / 非 ASCII 已被 percent-encode。
    let url = parsed.as_str();
    let status = crate::platform::open_with_default_app(url);
    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("打开外链失败: 退出码 {status}")),
        Err(err) => Err(format!("打开外链失败: {err}")),
    }
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("回包序列化失败: {err}"))
}

/// 推一条事件给指定窗口（订阅者模型：弹幕只发给订阅了该聊天室的窗口）。
fn emit_to_window_label<T: Serialize>(app: &AppHandle, label: &str, event: &str, payload: &T) {
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    match serde_json::to_value(payload) {
        Ok(value) => {
            let _ = window.emit(event, value);
        }
        Err(err) => crate::app_log::log_line(&format!("[event] {event} 序列化失败: {err}")),
    }
}

/// 系统标准用户目录的锚点（macOS / Linux 看 HOME，Windows 看 USERPROFILE）。
fn dirs_home() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE").map(std::path::PathBuf::from)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::test_temp::TempDir;

    /// 把临时目录生命期绑在上下文上：ctx 释放时同步删掉 d48-bridge-* 目录。
    struct TestContext {
        inner: BridgeContext,
        _dir: TempDir,
    }

    impl std::ops::Deref for TestContext {
        type Target = BridgeContext;

        fn deref(&self) -> &BridgeContext {
            &self.inner
        }
    }

    fn context() -> TestContext {
        // 每个用例独立目录：并行执行时不能共用设备 ID 文件。
        let dir = TempDir::new("d48-bridge");
        let ctx = BridgeContext::new_isolated(&dir).unwrap();
        // 生产环境由 setup 的后台线程装载成员库；测试里同步装好。
        // 数据目录不存在时 `Database::load` 给出可写的空库（与生产首次启动同一条路径）。
        ctx.database_slot()
            .store(crate::database::Database::load(dir.join("database.json")));
        TestContext {
            inner: ctx,
            _dir: dir,
        }
    }

    #[tokio::test]
    async fn unknown_channel_is_reported() {
        let ctx = context();
        let err = ctx.dispatch("noSuchChannel", &[]).await.unwrap_err();
        assert!(err.contains("未实现的通道"));
    }

    #[tokio::test]
    async fn open_path_rejects_foreign_paths() {
        let ctx = context();
        let err = ctx
            .dispatch("openPath", &[json!("/etc/hosts")])
            .await
            .unwrap_err();
        assert!(err.contains("路径不在允许范围内"));
    }

    #[tokio::test]
    async fn topmost_preference_is_persisted_with_enum_check() {
        let ctx = context();
        ctx.dispatch("floatWindowSetTopmostPreference", &[json!("always")])
            .await
            .unwrap();
        assert_eq!(ctx.debug_config("floatTopmost").unwrap(), json!("always"));
        // 枚举外的取值不落盘
        let err = ctx
            .dispatch("floatWindowSetTopmostPreference", &[json!("bogus")])
            .await
            .unwrap_err();
        assert!(err.contains("Invalid config value"));
        assert_eq!(ctx.debug_config("floatTopmost").unwrap(), json!("always"));
    }

    #[tokio::test]
    async fn image_channels_reject_non_png() {
        let ctx = context();
        let err = ctx
            .dispatch(
                "copyImageToClipboard",
                &[json!("data:image/jpeg;base64,AAAA")],
            )
            .await
            .unwrap_err();
        assert!(err.contains("图片数据格式不正确"));
        let err = ctx
            .dispatch("saveImageFile", &[json!("not-a-data-url"), json!("x.png")])
            .await
            .unwrap_err();
        assert!(err.contains("图片数据格式不正确"));
    }

    #[tokio::test]
    async fn app_info_reports_rust_side() {
        let ctx = context();
        let value = ctx.dispatch("getAppInfo", &[]).await.unwrap();
        assert_eq!(value["deviceId"], ctx.device_id());
        assert_eq!(value["platform"], std::env::consts::OS);
    }

    #[tokio::test]
    async fn missing_argument_is_rejected_before_network() {
        let ctx = context();
        let err = ctx.dispatch("imageDataUrl", &[]).await.unwrap_err();
        assert!(err.contains("参数 #1"));
    }

    #[tokio::test]
    async fn config_write_roundtrips_through_dispatch() {
        let ctx = context();
        ctx.dispatch("setConfig", &[json!("danmakuPlacement"), json!("left")])
            .await
            .unwrap();
        let value = ctx
            .dispatch("getConfig", &[json!("danmakuPlacement")])
            .await
            .unwrap();
        assert_eq!(value, json!("left"));
        assert!(
            ctx.dispatch("setConfig", &[json!("danmakuPlacement"), json!("maybe")])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn image_data_url_rejects_host_outside_whitelist() {
        let ctx = context();
        let err = ctx
            .dispatch("imageDataUrl", &[json!("https://example.com/a.png")])
            .await
            .unwrap_err();
        assert!(err.contains("白名单"));
    }

    #[tokio::test]
    async fn allow_sleep_without_active_blocker_is_noop() {
        let ctx = context();
        let result = ctx
            .dispatch("allowSleep", &[serde_json::json!(12345)])
            .await;
        assert!(result.is_ok(), "释放不存在的防休眠句柄不应报错: {result:?}");
    }

    #[tokio::test]
    async fn select_directory_requires_desktop_app() {
        let ctx = context();
        let err = ctx.dispatch("selectDirectory", &[]).await.unwrap_err();
        assert!(err.contains("桌面应用"));
    }

    #[tokio::test]
    async fn pocket_auth_state_is_logged_out_without_credentials() {
        let ctx = context();
        let value = ctx.dispatch("pocketGetAuthState", &[]).await.unwrap();
        assert_eq!(value["loggedIn"], json!(false));
        assert_eq!(value["clientProfile"], json!("pocket48"));
        assert_eq!(value["mobileMasked"], json!(""));
        assert!(ctx.dispatch("pocketLogout", &[]).await.is_ok());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn dev_channels_are_debug_only_and_main_window_only() {
        for channel in [
            "devCopyPocketToken",
            "devListPocketChatrooms",
            "devInjectPocketRaw",
            "devGetPocketDanmakuCapture",
            "devSetPocketDanmakuCapture",
            "devPocketRoomQChatHistory",
        ] {
            assert!(CHANNELS.contains(&channel), "开发通道未注册: {channel}");
            assert!(channel_allowed_for_window("main", channel));
            assert!(!channel_allowed_for_window("live:63", channel));
            assert!(!channel_allowed_for_window("playback:63", channel));
        }
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn dev_token_copy_reports_logged_out_without_touching_clipboard() {
        let ctx = context();
        let result = ctx.dispatch("devCopyPocketToken", &[]).await.unwrap();
        assert_eq!(result["ok"], json!(false));
        assert!(result["reason"].as_str().unwrap_or("").contains("未登录"));
    }

    #[tokio::test]
    async fn room_server_detail_and_icons_work_without_login() {
        let ctx = context();
        let detail = ctx
            .dispatch("pocketGetServerDetail", &[json!("s1")])
            .await
            .unwrap();
        assert_eq!(detail["serverId"], json!("s1"));
        assert_eq!(detail["channels"], json!([]));
        let icons = ctx
            .dispatch("pocketGetRoomServerIcons", &[json!(["s1", " "])])
            .await
            .unwrap();
        assert_eq!(icons, json!([]));
    }

    #[test]
    fn channel_list_covers_system_surface() {
        for channel in [
            "netRequest",
            "imageDataUrl",
            "netDiagnose",
            "getAppInfo",
            "selectDirectory",
            "createLiveStream",
            "stopLiveStream",
            "preventSleep",
            "allowSleep",
            "openPath",
            "openExternal",
            "openShareWeb",
            "copyImageToClipboard",
            "saveImageFile",
            "bilibiliRoomInfos",
            "notifyLiveUnavailable",
            "danmakuStart",
            "danmakuStop",
            "openFloatWindow",
            "floatPlayerGetPayload",
            "floatWindowFitAspect",
            "floatWindowSetPlaying",
            "floatWindowGetTopmost",
            "floatWindowSetTopmost",
            "floatWindowSetTopmostPreference",
            "pocketGetAuthState",
            "pocketGetServerDetail",
            "pocketGetRoomServerIcons",
            "pocketListAccounts",
            "pocketSwitchAccount",
            "pocketSwitchToGuest",
            "pocketRemoveAccount",
            "pocketSendSms",
            "pocketGetServerDetail",
            "pocketGetRoomServerIcons",
            "pocketLoginByCode",
            "pocketLoginByPassword",
            "pocketLoginBySigua",
            "pocketLoginByToken",
            "pocketLogout",
            "pocketVerifyLogin",
            "pocketCheckIn",
            "pocketGetFollowedIds",
            "pocketFollowMember",
            "pocketUnfollowMember",
        ] {
            assert!(CHANNELS.contains(&channel));
        }
    }

    #[test]
    fn external_url_gate_only_accepts_http_and_https() {
        for url in ["https://weibo.com/u/123", "http://example.com/a?b=1&c=2"] {
            assert!(validate_external_url(url).is_ok(), "应放行: {url}");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/file",
            "https://",
        ] {
            assert!(validate_external_url(url).is_err(), "应拒绝: {url}");
        }
    }

    #[tokio::test]
    async fn open_external_rejects_non_http_before_spawning_browser() {
        let ctx = context();
        let err = ctx
            .dispatch("openExternal", &[json!("file:///etc/passwd")])
            .await
            .unwrap_err();
        assert!(
            err.contains("http/https"),
            "错误应说明只允许 http/https: {err}"
        );
    }

    #[test]
    fn float_window_channel_scope_is_deny_by_default() {
        // 主窗放行全部；播放窗只放行播放器实际用到的能力。
        assert!(channel_allowed_for_window("main", "pocketLoginByToken"));
        assert!(channel_allowed_for_window("main", "saveImageFile"));

        for channel in [
            "createLiveStream",
            "stopLiveStream",
            "pocketGetLiveRoom",
            "pocketDanmakuStart",
            "pocketDanmakuSend",
            "danmakuStart",
            "downloadTaskStart",
            "recordTaskStart",
            "getConfig",
            "setConfig",
            "openPath",
            "openExternal",
            "floatPlayerGetPayload",
        ] {
            assert!(
                channel_allowed_for_window("live:63", channel),
                "播放窗应允许 {channel}"
            );
            assert!(
                channel_allowed_for_window("playback:63", channel),
                "回放窗应允许 {channel}"
            );
            assert!(
                channel_allowed_for_window("video:3407", channel),
                "官方视频窗应允许 {channel}"
            );
        }

        for channel in [
            "pocketSendSms",
            "pocketLoginByCode",
            "pocketLoginByPassword",
            "pocketLoginBySigua",
            "pocketLoginByToken",
            "openShareWeb",
            "pocketListAccounts",
            "pocketSwitchAccount",
            "pocketSwitchToGuest",
            "pocketRemoveAccount",
            "pocketLogout",
            "pocketCheckIn",
            "pocketFollowMember",
            "setMemberFlags",
            "saveMemberData",
            "saveImageFile",
            "copyImageToClipboard",
            "openFloatWindow",
            "pocketUnreadState",
            "pocketCheckRoomAnswer",
        ] {
            assert!(
                !channel_allowed_for_window("live:63", channel),
                "播放窗不应允许 {channel}"
            );
            assert!(
                !channel_allowed_for_window("playback:63", channel),
                "回放窗不应允许 {channel}"
            );
            assert!(
                !channel_allowed_for_window("video:3407", channel),
                "官方视频窗不应允许 {channel}"
            );
        }

        // 将来新增窗口必须先登记，不能因为 label 不在已知列表里就默认放行。
        assert!(!channel_allowed_for_window("settings", "getConfig"));
    }

    /// 独立播放窗的拖拽 / 关闭等原生窗口能力由 capabilities 按 label 授予；
    /// 新增播放窗类型时漏登这里，窗口会渲染正常但既拖不动也关不掉。
    #[test]
    fn capability_grants_window_controls_to_every_float_kind() {
        let raw = include_str!("../../capabilities/default.json");
        let value: Value = serde_json::from_str(raw).unwrap();
        let windows = value["windows"].as_array().unwrap();
        for pattern in ["main", "live:*", "playback:*", "video:*"] {
            assert!(
                windows.iter().any(|item| item.as_str() == Some(pattern)),
                "capabilities 缺少窗口 {pattern}"
            );
        }
    }

    #[test]
    fn float_window_allowlist_entries_exist_in_registry() {
        for channel in FLOAT_WINDOW_CHANNELS {
            assert!(
                CHANNELS.contains(channel),
                "播放窗白名单里的通道未注册: {channel}"
            );
        }
    }

    #[tokio::test]
    async fn danmaku_rich_asset_channels_are_routed_to_danmaku_dispatcher() {
        let ctx = context();
        let err = ctx
            .dispatch("pocketBubbleSkin", &[json!("")])
            .await
            .unwrap_err();
        assert!(
            err.contains("白名单"),
            "pocketBubbleSkin 应已路由到 danmaku: {err}"
        );

        let err = ctx
            .dispatch("pocketEntryEffect", &[json!("")])
            .await
            .unwrap_err();
        assert!(
            err.contains("白名单"),
            "pocketEntryEffect 应已路由到 danmaku: {err}"
        );

        let err = ctx
            .dispatch("pocketGiftEffect", &[json!({ "zipPath": "" })])
            .await
            .unwrap_err();
        assert!(
            err.contains("白名单"),
            "pocketGiftEffect 应已路由到 danmaku: {err}"
        );
    }
}
