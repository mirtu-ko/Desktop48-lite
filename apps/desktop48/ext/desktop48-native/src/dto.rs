//! nshm 对外 DTO 与核心领域模型的映射。
//!
//! 这里只做字段搬运：`JsObject` 是 nshm 的派生宏要求，核心 crate 不依赖 nshm，
//! 因此领域结构体在 `desktop48-core` 定义，由本文件转成 TSX 可见的类型。

use desktop48_core::{
    account, albums, bilibili, bilibili_live, bilibili_rooms, diagnose, live, media, members,
    pocket_auth, pocket_fanpai, pocket_message, recording_tasks, room_read, room_session, shows,
    unread,
};
use nsh_core::JsonValue;
use nsh_core::prelude::*;

/// 一个真实成员档案（数据库主表 + 官网匹配 + 用户标记）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct MemberRecord {
    pub user_id: i64,
    pub name: String,
    pub stage_name: String,
    pub pinyin: String,
    pub abbr: String,
    pub avatar_url: String,
    pub group: String,
    pub team: String,
    pub group_id: i64,
    pub team_id: i64,
    pub status: i64,
    pub team_color: String,
    pub team_badge: String,
    pub birthday: String,
    pub height: String,
    pub blood_type: String,
    pub constellation: String,
    pub birthplace: String,
    pub join_time: String,
    pub specialty: String,
    pub hobbies: String,
    pub wb_name: String,
    pub wb_uid: String,
    pub period_name: String,
    pub photos: Vec<String>,
    pub followed: bool,
    pub blocked: bool,
    pub sid: String,
    pub ranking: String,
    pub company: String,
    pub experience: String,
    pub catch_phrase: String,
    pub official_matched: bool,
}

impl From<members::MemberRecord> for MemberRecord {
    fn from(member: members::MemberRecord) -> Self {
        Self {
            user_id: member.user_id,
            name: member.name,
            stage_name: member.stage_name,
            pinyin: member.pinyin,
            abbr: member.abbr,
            avatar_url: member.avatar_url,
            group: member.group,
            team: member.team,
            group_id: member.group_id,
            team_id: member.team_id,
            status: member.status,
            team_color: member.team_color,
            team_badge: member.team_badge,
            birthday: member.birthday,
            height: member.height,
            blood_type: member.blood_type,
            constellation: member.constellation,
            birthplace: member.birthplace,
            join_time: member.join_time,
            specialty: member.specialty,
            hobbies: member.hobbies,
            wb_name: member.wb_name,
            wb_uid: member.wb_uid,
            period_name: member.period_name,
            photos: member.photos,
            followed: member.followed,
            blocked: member.blocked,
            sid: member.sid,
            ranking: member.ranking,
            company: member.company,
            experience: member.experience,
            catch_phrase: member.catch_phrase,
            official_matched: member.official_matched,
        }
    }
}

/// 官方账号（`officialInfo`：袋王 / 各团官方号）：不是成员，仅作房间左列取名与头像兜底。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct OfficialAccount {
    pub user_id: i64,
    pub name: String,
    pub avatar_url: String,
    pub followed: bool,
    pub blocked: bool,
}

impl From<members::OfficialAccount> for OfficialAccount {
    fn from(account: members::OfficialAccount) -> Self {
        Self {
            user_id: account.user_id,
            name: account.name,
            avatar_url: account.avatar_url,
            followed: account.followed,
            blocked: account.blocked,
        }
    }
}

/// 一项生效配置（键 + 生效值）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Setting {
    pub key: String,
    pub value: String,
}

impl From<members::SettingEntry> for Setting {
    fn from(entry: members::SettingEntry) -> Self {
        Self {
            key: entry.key,
            value: entry.value,
        }
    }
}

/// `backups/` 下的一个可用还原点。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Backup {
    pub name: String,
    pub path: String,
}

/// 一次数据库快照的 UI 视图。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Snapshot {
    pub ok: bool,
    #[prop(skip_none)]
    pub error: Option<String>,
    /// 当前数据目录（生产接管时即应用数据目录）。
    pub data_dir: String,
    /// 本次打开时的接管结果：`fresh` / `already` / `backed_up`。
    pub takeover_state: String,
    /// 首次接管创建的备份目录；未创建时为空。
    pub backup_dir: String,
    /// 本次是否从旧 Electron 数据目录完成了一次性导入。
    pub legacy_migrated: bool,
    /// 数据库健康度：`fresh` / `healthy` / `recovered` / `readonly`。
    pub health: String,
    /// 恢复提示或只读保护原因；正常为空。
    pub health_message: String,
    /// `backups/` 下可恢复的还原点，最新的在前。
    pub backups: Vec<Backup>,
    pub members: Vec<MemberRecord>,
    /// 官方账号（袋王 / 各团官方号），用于房间左列取名与头像兜底。
    pub officials: Vec<OfficialAccount>,
    pub member_count: u32,
    pub followed_count: u32,
    pub followed_resolved: u32,
    pub followed_ids: Vec<i64>,
    pub blocked_count: u32,
    pub extra_all_members_count: u32,
    pub settings: Vec<Setting>,
}

/// 一场直播 / 电台列表项。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveItem {
    pub live_id: String,
    pub title: String,
    pub anchor_name: String,
    pub user_id: String,
    pub cover_url: String,
    pub avatar_url: String,
    pub live_type: i64,
    pub live_mode: i64,
    pub online_user_num: i64,
    pub ctime_ms: i64,
    pub duration: String,
    pub status: i64,
}

impl From<live::LiveItem> for LiveItem {
    fn from(item: live::LiveItem) -> Self {
        Self {
            live_id: item.live_id,
            title: item.title,
            anchor_name: item.anchor_name,
            user_id: item.user_id,
            cover_url: item.cover_url,
            avatar_url: item.avatar_url,
            live_type: item.live_type,
            live_mode: item.live_mode,
            online_user_num: item.online_user_num,
            ctime_ms: item.ctime_ms,
            duration: item.duration,
            status: item.status,
        }
    }
}

/// 一页公开直播列表及聚合计数。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveFeed {
    pub items: Vec<LiveItem>,
    pub video_live_count: u32,
    pub screen_live_count: u32,
    pub radio_count: u32,
    pub online_total: i64,
    pub fetched_at_ms: i64,
    pub next: String,
}

impl From<live::LiveFeed> for LiveFeed {
    fn from(feed: live::LiveFeed) -> Self {
        Self {
            items: feed.items.into_iter().map(LiveItem::from).collect(),
            video_live_count: feed.video_live_count,
            screen_live_count: feed.screen_live_count,
            radio_count: feed.radio_count,
            online_total: feed.online_total,
            fetched_at_ms: feed.fetched_at_ms,
            next: feed.next,
        }
    }
}

/// 安全的直播详情；受保护流地址永不进入 DTO。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveDetail {
    pub live_id: String,
    pub title: String,
    pub anchor_name: String,
    pub avatar_url: String,
    pub cover_url: String,
    pub online_num: i64,
    pub live_type: i64,
    pub live_mode: i64,
    pub ctime_ms: i64,
    pub review: bool,
    pub carousel_urls: Vec<String>,
    pub carousel_interval_ms: i64,
    pub announcement: String,
    pub system_msg: String,
    pub room_id: String,
    pub stream_url_available: bool,
    /// 回放弹幕文件地址；空串 = 无回放弹幕。
    pub barrage_url: String,
    /// 主播 userId（仅用于直播禁言/拉黑通知的管理员操作者门控）。
    pub owner_user_id: String,
}

impl From<live::LiveDetail> for LiveDetail {
    fn from(detail: live::LiveDetail) -> Self {
        Self {
            live_id: detail.live_id,
            title: detail.title,
            anchor_name: detail.anchor_name,
            avatar_url: detail.avatar_url,
            cover_url: detail.cover_url,
            online_num: detail.online_num,
            live_type: detail.live_type,
            live_mode: detail.live_mode,
            ctime_ms: detail.ctime_ms,
            review: detail.review,
            carousel_urls: detail.carousel_urls,
            carousel_interval_ms: detail.carousel_interval_ms,
            announcement: detail.announcement,
            system_msg: detail.system_msg,
            room_id: detail.room_id,
            stream_url_available: detail.stream_url_available,
            barrage_url: detail.barrage_url,
            owner_user_id: detail.owner_user_id,
        }
    }
}

/// 单场直播的本地 HTTP-FLV 播放会话地址。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LivePlayback {
    pub live_id: String,
    pub local_url: String,
}

/// 打开直播浮窗前的一次性准备结果：详情与本地播放会话由同一次上游请求产生。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LivePlaybackBundle {
    pub detail: LiveDetail,
    pub playback: LivePlayback,
    /// 本地媒体服务/会话创建失败时的提示；空串表示无错误。
    pub error: String,
    /// 上游推流地址是否发生变化（换流重建时用于跳过无变化的重连）。
    pub stream_changed: bool,
}

/// 直播结束复盘中的用户资料。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveResultUser {
    pub user_id: String,
    pub user_name: String,
    pub user_avatar: String,
    pub level: i64,
}

/// 复盘榜单条目。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveResultTopUser {
    pub user: LiveResultUser,
    pub money: i64,
}

/// 直播结束复盘数据。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveResult {
    pub live_id: String,
    pub live_time: i64,
    pub live_online: i64,
    pub total_money: i64,
    pub user_name: String,
    pub top_users: Vec<LiveResultTopUser>,
}

impl From<live::LiveResult> for LiveResult {
    fn from(result: live::LiveResult) -> Self {
        Self {
            live_id: result.live_id,
            live_time: result.live_time,
            live_online: result.live_online,
            total_money: result.total_money,
            user_name: result.user_name,
            top_users: result
                .top_users
                .into_iter()
                .map(|entry| LiveResultTopUser {
                    user: LiveResultUser {
                        user_id: entry.user.user_id,
                        user_name: entry.user.user_name,
                        user_avatar: entry.user.user_avatar,
                        level: entry.user.level,
                    },
                    money: entry.money,
                })
                .collect(),
        }
    }
}

/// 一场录播回放的公开播放地址。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveReplay {
    pub live_id: String,
    pub playback_url: String,
}

/// 打开回放浮窗前的一次性准备结果：详情与录播地址由同一次上游请求产生。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveReplayBundle {
    pub detail: LiveDetail,
    pub replay: LiveReplay,
    /// 录播尚未生成或地址校验失败时的提示；空串表示无错误。
    pub error: String,
}

impl From<live::LiveReplay> for LiveReplay {
    fn from(replay: live::LiveReplay) -> Self {
        Self {
            live_id: replay.live_id,
            playback_url: replay.playback_url,
        }
    }
}

/// 一个原生 RTMP → FLV 录制任务的状态。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Recording {
    pub live_id: String,
    pub state: String,
    pub bytes: i64,
    pub elapsed_ms: i64,
    pub file_name: String,
    pub started_at_ms: i64,
    #[prop(skip_none)]
    pub error: Option<String>,
}

impl From<recording_tasks::RecordingTask> for Recording {
    fn from(task: recording_tasks::RecordingTask) -> Self {
        Self {
            live_id: task.live_id,
            state: task.state,
            bytes: task.bytes,
            elapsed_ms: task.elapsed_ms,
            file_name: task.file_name,
            started_at_ms: task.started_at_ms,
            error: task.error,
        }
    }
}

/// 下载 / 录制任务中心统一任务项（不携带受保护源地址）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct MediaTask {
    pub live_id: String,
    pub kind: String,
    pub file_name: String,
    pub file_path: String,
    pub save_directory: String,
    pub state: String,
    pub elapsed: String,
    pub bytes: i64,
    pub started_at_ms: i64,
    #[prop(skip_none)]
    pub error: Option<String>,
}

/// 请求真实登录短信的结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct SmsResult {
    pub need_captcha: bool,
    pub question: String,
    pub options: Vec<String>,
    pub message: String,
}

/// 安全的账号公开状态（永不含 token 与完整手机号）。
/// 从口袋账号拉取关注并合并进本地名单的结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct FollowSyncResult {
    /// 口袋账号返回的有效关注条数。
    pub pulled: u32,
    /// 本次新合并进本地关注名单的条数。
    pub added: u32,
    /// 合并后本地关注名单总数（含非成员账号 id）。
    pub total: u32,
    /// 合并后本地成员库能解析出档案的关注人数。
    pub resolved: u32,
    /// 本次从口袋账号拉到的完整关注成员 ID，供前端更新只读镜像，无须二次请求。
    pub ids: Vec<i64>,
    pub synced_at_ms: i64,
}

/// 房间服务器图标（`serverIcon` / `serverDefaultIcon` 归一化地址）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomServerIcon {
    pub server_id: String,
    pub icon: String,
}

/// 当前口袋账号关注的成员 ID 列表（账号维度只读镜像，不改本地名单）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PocketFollowedIds {
    pub ids: Vec<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Account {
    pub logged_in: bool,
    pub verified: bool,
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    pub mobile_masked: String,
    pub saved_at_ms: i64,
    pub message: String,
    /// 当前激活账号的稳定条目 ID（游客模式为空）。
    pub account_id: String,
    /// 系统钥匙串不可用时是否只能明文保存登录凭证。
    pub plain_fallback: bool,
}

/// 一个已保存的口袋48账号（不含 token）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct AccountEntry {
    pub id: String,
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    pub mobile_masked: String,
    pub plain_fallback: bool,
    pub expired: bool,
    pub last_used_at: i64,
    pub active: bool,
}

impl From<account::AccountEntry> for AccountEntry {
    fn from(entry: account::AccountEntry) -> Self {
        Self {
            id: entry.id,
            nickname: entry.nickname,
            avatar: entry.avatar,
            user_id: entry.user_id,
            mobile_masked: entry.mobile_masked,
            plain_fallback: entry.plain_fallback,
            expired: entry.expired,
            last_used_at: entry.last_used_at,
            active: entry.active,
        }
    }
}

/// 同一口袋账号下已绑定的主号 / 小号。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LinkedAccount {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    pub is_primary: bool,
}

impl From<pocket_auth::PocketLinkedAccount> for LinkedAccount {
    fn from(account: pocket_auth::PocketLinkedAccount) -> Self {
        Self {
            user_id: account.user_id,
            nickname: account.nickname,
            avatar: account.avatar,
            is_primary: account.is_primary,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LinkedAccountList {
    pub active_user_id: String,
    pub accounts: Vec<LinkedAccount>,
}

impl From<pocket_auth::PocketAccountList> for LinkedAccountList {
    fn from(list: pocket_auth::PocketAccountList) -> Self {
        Self {
            active_user_id: list.active_user_id,
            accounts: list.accounts.into_iter().map(LinkedAccount::from).collect(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct SpeakPermission {
    pub allowed: bool,
    pub reason: String,
    pub message: String,
    pub comment_status: i64,
    pub verified: bool,
}

impl From<pocket_fanpai::SpeakPermission> for SpeakPermission {
    fn from(speak: pocket_fanpai::SpeakPermission) -> Self {
        Self {
            allowed: speak.allowed,
            reason: speak.reason,
            message: speak.message,
            comment_status: speak.comment_status,
            verified: speak.verified,
        }
    }
}

/// 私信分页（条目保留服务端原始 JSON 形状，高位 ID 已字符串化）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PocketMessagePage {
    pub items: Vec<JsonValue>,
    pub last_time: i64,
}

impl From<pocket_message::MessagePage> for PocketMessagePage {
    fn from(page: pocket_message::MessagePage) -> Self {
        Self {
            items: page.items,
            last_time: page.last_time,
        }
    }
}

/// 一条翻牌回答形式的价格。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PocketFanpaiCost {
    pub answer_type: i64,
    pub base_cost: i64,
    pub normal_cost: i64,
    pub private_cost: i64,
    pub anonymity_cost: i64,
    pub status: i64,
}

impl From<pocket_fanpai::FanpaiCost> for PocketFanpaiCost {
    fn from(cost: pocket_fanpai::FanpaiCost) -> Self {
        Self {
            answer_type: cost.answer_type,
            base_cost: cost.base_cost,
            normal_cost: cost.normal_cost,
            private_cost: cost.private_cost,
            anonymity_cost: cost.anonymity_cost,
            status: cost.status,
        }
    }
}

/// 提交翻牌提问的输入。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PocketFanpaiQuestionInput {
    pub member_id: String,
    pub content: String,
    pub answer_type: i64,
    #[prop(rename = "type")]
    pub scope: i64,
    pub cost: i64,
    pub costs: Vec<PocketFanpaiCost>,
}

impl From<PocketFanpaiQuestionInput> for pocket_fanpai::FanpaiQuestionInput {
    fn from(input: PocketFanpaiQuestionInput) -> Self {
        Self {
            member_id: input.member_id,
            content: input.content,
            answer_type: input.answer_type,
            scope: input.scope,
            cost: input.cost,
            costs: input
                .costs
                .into_iter()
                .map(|cost| pocket_fanpai::FanpaiCost {
                    answer_type: cost.answer_type,
                    base_cost: cost.base_cost,
                    normal_cost: cost.normal_cost,
                    private_cost: cost.private_cost,
                    anonymity_cost: cost.anonymity_cost,
                    status: cost.status,
                })
                .collect(),
        }
    }
}

/// 翻牌提问成功结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PocketFanpaiResult {
    pub total_money: i64,
    pub cost: i64,
}

impl From<pocket_fanpai::FanpaiSubmitResult> for PocketFanpaiResult {
    fn from(result: pocket_fanpai::FanpaiSubmitResult) -> Self {
        Self {
            total_money: result.total_money,
            cost: result.cost,
        }
    }
}

/// 口袋登录状态校验结果（资料 + 互动/发言权限摘要）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct VerifyResult {
    pub valid: bool,
    pub nickname: String,
    pub user_id: String,
    pub level: String,
    pub im_ok: bool,
    pub im_accid: String,
    pub verified: bool,
    pub speak: SpeakPermission,
    pub money_ok: bool,
    pub money_pay: f64,
    pub money_free: f64,
    pub money_total: f64,
    pub support: String,
    pub fans: String,
    pub likes: String,
    pub signature: String,
    pub message: String,
}

impl From<pocket_auth::PocketVerifyResult> for VerifyResult {
    fn from(result: pocket_auth::PocketVerifyResult) -> Self {
        Self {
            valid: result.valid,
            nickname: result.nickname,
            user_id: result.user_id,
            level: result.level,
            im_ok: result.im_ok,
            im_accid: result.im_accid,
            verified: result.verified,
            speak: result.speak.into(),
            money_ok: result.money_ok,
            money_pay: result.money_pay,
            money_free: result.money_free,
            money_total: result.money_total,
            support: result.support,
            fans: result.fans,
            likes: result.likes,
            signature: result.signature,
            message: result.message,
        }
    }
}

/// 每日签到结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct CheckInResult {
    pub add_exp: f64,
    pub add_money: f64,
    pub add_support: f64,
    pub days: f64,
}

impl From<pocket_auth::PocketCheckInResult> for CheckInResult {
    fn from(result: pocket_auth::PocketCheckInResult) -> Self {
        Self {
            add_exp: result.add_exp,
            add_money: result.add_money,
            add_support: result.add_support,
            days: result.days,
        }
    }
}

/// B 站扫码登录二维码。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliLoginQr {
    pub qrcode_key: String,
    pub url: String,
    pub svg: String,
}

impl From<bilibili_live::BilibiliLoginQr> for BilibiliLoginQr {
    fn from(qr: bilibili_live::BilibiliLoginQr) -> Self {
        Self {
            qrcode_key: qr.qrcode_key,
            url: qr.url,
            svg: qr.svg,
        }
    }
}

/// B 站扫码登录轮询结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliLoginPoll {
    pub state: String,
    pub message: String,
    #[prop(skip_none)]
    pub status: Option<BilibiliCookieStatus>,
}

/// B 站登录 Cookie 保存状态（不包含 Cookie 内容）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliCookieStatus {
    pub configured: bool,
    pub encrypted: bool,
    pub updated_at: Option<i64>,
}

impl From<bilibili::BilibiliCookieStatus> for BilibiliCookieStatus {
    fn from(status: bilibili::BilibiliCookieStatus) -> Self {
        Self {
            configured: status.configured,
            encrypted: status.encrypted,
            updated_at: status.updated_at,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliCookieValidation {
    /// `valid` / `invalid` / `error`
    pub state: String,
    pub user_id: Option<u64>,
    pub user_name: Option<String>,
    pub message: String,
}

impl From<bilibili::BilibiliCookieValidation> for BilibiliCookieValidation {
    fn from(validation: bilibili::BilibiliCookieValidation) -> Self {
        Self {
            state: validation.state,
            user_id: validation.user_id,
            user_name: validation.user_name,
            message: validation.message,
        }
    }
}

impl From<bilibili_live::BilibiliCookieStatus> for BilibiliCookieStatus {
    fn from(status: bilibili_live::BilibiliCookieStatus) -> Self {
        Self {
            configured: status.configured,
            encrypted: status.encrypted,
            updated_at: status.updated_at.map(|value| value as i64),
        }
    }
}

impl From<bilibili_live::BilibiliCookieValidation> for BilibiliCookieValidation {
    fn from(validation: bilibili_live::BilibiliCookieValidation) -> Self {
        Self {
            state: validation.state,
            user_id: validation.user_id,
            user_name: validation.user_name,
            message: validation.message,
        }
    }
}

/// B 站官方直播间信息（公演匹配用）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliRoomInfo {
    pub room_id: u64,
    pub title: String,
    pub live_status: i64,
}

impl From<bilibili_rooms::BilibiliRoomInfo> for BilibiliRoomInfo {
    fn from(info: bilibili_rooms::BilibiliRoomInfo) -> Self {
        Self {
            room_id: info.room_id,
            title: info.title,
            live_status: info.live_status,
        }
    }
}

/// B 站「关注的直播」卡片。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliFollowedRoom {
    pub room_id: u64,
    pub title: String,
    pub uname: String,
    pub face: String,
    pub cover: String,
    pub live_status: i64,
    pub online: u64,
    pub area_name: String,
}

impl From<bilibili_live::BilibiliFollowedRoom> for BilibiliFollowedRoom {
    fn from(room: bilibili_live::BilibiliFollowedRoom) -> Self {
        Self {
            room_id: room.room_id,
            title: room.title,
            uname: room.uname,
            face: room.face,
            cover: room.cover,
            live_status: room.live_status,
            online: room.online,
            area_name: room.area_name,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliLiveQuality {
    pub qn: u32,
    pub label: String,
}

impl From<bilibili_live::BilibiliLiveQuality> for BilibiliLiveQuality {
    fn from(quality: bilibili_live::BilibiliLiveQuality) -> Self {
        Self {
            qn: quality.qn,
            label: quality.label,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliLiveErrorInfo {
    pub code: String,
    pub message: String,
    #[prop(skip_none)]
    pub retry_at: Option<u64>,
}

impl From<bilibili_live::BilibiliLiveError> for BilibiliLiveErrorInfo {
    fn from(error: bilibili_live::BilibiliLiveError) -> Self {
        Self {
            code: error.code.to_string(),
            message: error.message,
            retry_at: error.retry_at,
        }
    }
}

/// 本地 HTTP-FLV 播放会话（含 B 站画质元信息）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveStreamSession {
    pub url: String,
    pub live_id: String,
    #[prop(skip_none)]
    pub qn: Option<u32>,
    #[prop(skip_none)]
    pub qualities: Option<Vec<BilibiliLiveQuality>>,
    #[prop(skip_none)]
    pub available_max_qn: Option<u32>,
}

impl From<media::LiveStreamSession> for LiveStreamSession {
    fn from(session: media::LiveStreamSession) -> Self {
        Self {
            url: session.url,
            live_id: session.live_id,
            qn: session.qn,
            qualities: session
                .qualities
                .map(|items| items.into_iter().map(BilibiliLiveQuality::from).collect()),
            available_max_qn: session.available_max_qn,
        }
    }
}

/// `createBilibiliLiveStream` 的返回：成功带会话，失败带分类错误。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct CreateBilibiliLiveStreamResult {
    pub ok: bool,
    #[prop(skip_none)]
    pub session: Option<LiveStreamSession>,
    #[prop(skip_none)]
    pub error: Option<BilibiliLiveErrorInfo>,
}

/// B 站弹幕表情（占位符 -> 图片地址/尺寸）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliDanmakuEmote {
    pub name: String,
    pub url: String,
    pub width: u32,
    pub height: u32,
}

/// B 站直播弹幕单条。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliDanmakuItem {
    pub text: String,
    pub username: String,
    #[prop(skip_none)]
    pub user_id: Option<u64>,
    #[prop(skip_none)]
    pub emots: Option<Vec<BilibiliDanmakuEmote>>,
}

/// B 站直播弹幕批次（按房间）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BilibiliDanmakuBatch {
    pub room_id: u64,
    pub items: Vec<BilibiliDanmakuItem>,
}

/// 网络诊断中的单个目标探测结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct DiagnoseItem {
    pub label: String,
    pub url: String,
    pub status: Option<u16>,
    pub ms: u64,
    #[prop(skip_none)]
    pub error: Option<String>,
    #[prop(skip_none)]
    pub detail: Option<String>,
}

impl From<diagnose::DiagnoseItem> for DiagnoseItem {
    fn from(item: diagnose::DiagnoseItem) -> Self {
        Self {
            label: item.label,
            url: item.url,
            status: item.status,
            ms: item.ms,
            error: item.error,
            detail: item.detail,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomMapEntry {
    pub user_id: String,
    pub server_id: String,
    pub channel_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomChannel {
    pub channel_id: String,
    pub channel_name: String,
    pub last_message: String,
    pub last_sender: String,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomOverview {
    pub user_id: i64,
    pub server_id: String,
    pub server_name: String,
    pub server_icon: String,
    pub channels: Vec<RoomChannel>,
}

/// 当前账号已发现 / 刚枚举到的成员小房间频道（暗号或门禁频道）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomSmallChannel {
    pub server_id: String,
    pub channel_id: String,
}

/// `server/detail` 里的频道元数据（频道页签名称/图标）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomServerChannel {
    pub channel_id: String,
    pub channel_name: String,
    pub channel_type: i64,
    pub function_type: String,
    pub icon: String,
    pub owner_id: i64,
    /// `channelCustom` 原始 JSON（jumpPath / minaId / openType / channelStatus 等）；空串 = 缺失。
    pub channel_custom: String,
}

/// 房间服务器资料与频道列表（头部副标题 / 右侧频道卡）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomServerDetail {
    pub server_id: String,
    pub server_name: String,
    pub server_icon: String,
    /// `serverDefaultIcon`：serverIcon 缺失时的兜底头像。
    pub server_default_icon: String,
    pub server_bg_wall_img: String,
    pub server_owner: String,
    pub server_owner_name: String,
    pub fans_num: String,
    pub guard_num: String,
    pub guard_icon: String,
    pub guard_name: String,
    pub visitor_follow_days: String,
    pub visitor_card_month_days: String,
    pub channels: Vec<RoomServerChannel>,
}

impl From<room_read::ServerDetail> for RoomServerDetail {
    fn from(detail: room_read::ServerDetail) -> Self {
        Self {
            server_id: detail.server_id,
            server_name: detail.server_name,
            server_icon: detail.server_icon,
            server_default_icon: detail.server_default_icon,
            server_bg_wall_img: detail.server_bg_wall_img,
            server_owner: detail.server_owner,
            server_owner_name: detail.server_owner_name,
            fans_num: detail.fans_num,
            guard_num: detail.guard_num,
            guard_icon: detail.guard_icon,
            guard_name: detail.guard_name,
            visitor_follow_days: detail.visitor_follow_days,
            visitor_card_month_days: detail.visitor_card_month_days,
            channels: detail
                .channels
                .into_iter()
                .map(|channel| RoomServerChannel {
                    channel_id: channel.channel_id,
                    channel_name: channel.channel_name,
                    channel_type: channel.channel_type.unwrap_or(0),
                    function_type: channel.function_type,
                    icon: channel.icon,
                    owner_id: channel.owner_id.unwrap_or(0),
                    channel_custom: channel.channel_custom,
                })
                .collect(),
        }
    }
}

/// `room/info` 的发言权限与房间状态。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomPermission {
    pub send_text: bool,
    pub cd_time: i64,
    pub room_role: String,
    pub follow_flag: bool,
    pub has_msg_board: bool,
    pub has_msg_board_known: bool,
}

impl From<room_read::RoomPermission> for RoomPermission {
    fn from(permission: room_read::RoomPermission) -> Self {
        Self {
            send_text: permission.send_text,
            cd_time: permission.cd_time,
            room_role: permission.room_role,
            follow_flag: permission.follow_flag,
            has_msg_board: permission.has_msg_board.unwrap_or(true),
            has_msg_board_known: permission.has_msg_board.is_some(),
        }
    }
}

/// 小房间的暗号问题。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomQuestion {
    pub question_id: String,
    pub question: String,
}

/// 小房间门禁定性。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomGate {
    pub kind: String,
    pub message: String,
    pub status: i64,
}

impl From<room_read::RoomGate> for RoomGate {
    fn from(gate: room_read::RoomGate) -> Self {
        Self {
            kind: gate.kind.as_str().to_string(),
            message: gate.message,
            status: gate.status.unwrap_or(0),
        }
    }
}

/// 提交暗号的结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomAnswerResult {
    pub ok: bool,
    pub via: String,
    pub reason: String,
    pub message: String,
}

impl From<room_read::RoomAnswerResult> for RoomAnswerResult {
    fn from(result: room_read::RoomAnswerResult) -> Self {
        Self {
            ok: result.ok,
            via: result.via,
            reason: result.reason,
            message: result.message,
        }
    }
}

impl From<room_read::RoomQuestion> for RoomQuestion {
    fn from(question: room_read::RoomQuestion) -> Self {
        Self {
            question_id: question.question_id,
            question: question.question,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomMessage {
    pub id: String,
    pub msg_type: String,
    pub kind: String,
    pub text: String,
    pub user_id: String,
    pub nick: String,
    pub avatar: String,
    pub level: i64,
    pub role_id: i64,
    pub is_member: bool,
    pub msg_time_ms: i64,
    pub msg_id_server: String,
    pub msg_id_client: String,
    pub reply_to_name: String,
    pub reply_to_text: String,
    pub reply_to_message_id: String,
    pub reply_is_gift: bool,
    pub image_url: String,
    pub image_width: i64,
    pub image_height: i64,
    pub audio_url: String,
    pub audio_duration_ms: i64,
    pub video_url: String,
    pub video_poster: String,
    pub video_width: i64,
    pub video_height: i64,
    pub live_id: String,
    pub live_title: String,
    pub live_cover: String,
    pub live_short_path: String,
    pub live_type: i64,
    pub live_mode: i64,
    pub live_start_time: i64,
    pub live_is_playback: bool,
    pub gift_name: String,
    pub gift_count: i64,
    pub gift_icon: String,
    pub gift_user: String,
}

impl From<room_read::RoomMessage> for RoomMessage {
    fn from(message: room_read::RoomMessage) -> Self {
        Self {
            id: message.id,
            msg_type: message.msg_type,
            kind: message.kind,
            text: message.text,
            user_id: message.user_id,
            nick: message.nick,
            avatar: message.avatar,
            level: message.level,
            role_id: message.role_id,
            is_member: message.is_member,
            msg_time_ms: message.msg_time_ms,
            msg_id_server: message.msg_id_server,
            msg_id_client: message.msg_id_client,
            reply_to_name: message.reply_to_name,
            reply_to_text: message.reply_to_text,
            reply_to_message_id: message.reply_to_message_id,
            reply_is_gift: message.reply_is_gift,
            image_url: message.image_url,
            image_width: message.image_width,
            image_height: message.image_height,
            audio_url: message.audio_url,
            audio_duration_ms: message.audio_duration_ms,
            video_url: message.video_url,
            video_poster: message.video_poster,
            video_width: message.video_width,
            video_height: message.video_height,
            live_id: message.live_id,
            live_title: message.live_title,
            live_cover: message.live_cover,
            live_short_path: message.live_short_path,
            live_type: message.live_type,
            live_mode: message.live_mode,
            live_start_time: message.live_start_time,
            live_is_playback: message.live_is_playback,
            gift_name: message.gift_name,
            gift_count: message.gift_count,
            gift_icon: message.gift_icon,
            gift_user: message.gift_user,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomMessages {
    pub messages: Vec<RoomMessage>,
    pub next_time: String,
}

/// 远程图片下载到下载目录后的文件名。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct DownloadedImage {
    pub file_name: String,
}

/// 某成员大房间的频道定位（server jump 结果）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomChannelRef {
    pub server_id: String,
    pub channel_id: String,
}

/// 房间相册批量下载时的单张图片快照。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomAlbumDownloadSource {
    pub url: String,
    pub width: i64,
    pub height: i64,
    pub msg_time: i64,
    pub nickname: String,
    /// 前端生成的可读文件名主体（不含扩展名与批次序号）。
    pub stem: String,
}

/// 房间相册批量下载结果。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomAlbumDownloadResult {
    pub canceled: bool,
    pub directory: String,
    pub downloaded: i64,
    pub skipped: i64,
    pub failed: i64,
}

/// 房间相册批量下载进度。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomAlbumDownloadProgress {
    pub processed: i64,
    pub total: i64,
    pub downloaded: i64,
    pub skipped: i64,
    pub failed: i64,
}

/// 口袋直播聊天室的一条原始消息（由前端按原版规则归一为弹幕/礼物/榜单/系统）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveChatMessage {
    pub kind: String,
    pub uuid: String,
    pub msg_type: i64,
    pub attach: String,
    pub custom: String,
    pub text: String,
    pub from_nick: String,
    pub from_avatar: String,
    pub from: String,
    pub time: i64,
}

impl From<desktop48_core::nim::ChatMessage> for LiveChatMessage {
    fn from(message: desktop48_core::nim::ChatMessage) -> Self {
        Self {
            kind: message.kind,
            uuid: message.uuid,
            msg_type: message.msg_type,
            attach: message.attach,
            custom: message.custom,
            text: message.text,
            from_nick: message.from_nick,
            from_avatar: message.from_avatar,
            from: message.from,
            time: message.time,
        }
    }
}

/// 一次轮询拿到的聊天室事件：连接态 + 原始消息 + 需要展示一次的提示。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveChatroomBatch {
    pub connected: bool,
    pub status: String,
    pub messages: Vec<LiveChatMessage>,
    pub notices: Vec<String>,
}

/// 直播间弹幕发送回执。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LiveChatroomSendResult {
    pub uuid: String,
    pub time: i64,
}

impl From<desktop48_core::nim_chatroom::ChatroomSendResult> for LiveChatroomSendResult {
    fn from(result: desktop48_core::nim_chatroom::ChatroomSendResult) -> Self {
        Self {
            uuid: result.uuid,
            time: result.time,
        }
    }
}

/// 一次显式回复附带的目标消息摘要。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomReplyTarget {
    pub msg_id_client: String,
    pub sender_name: String,
    pub text: String,
    pub gift_name: String,
    pub gift_count: i64,
}

/// 一次成功发送的回显。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomSendResult {
    pub msg_id_client: String,
    pub msg_id_server: String,
    pub time: i64,
    pub message: RoomMessage,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomRealtimeStatus {
    pub connected: bool,
    pub status: String,
    pub message: String,
}

impl From<room_session::RoomRealtimeStatus> for RoomRealtimeStatus {
    fn from(status: room_session::RoomRealtimeStatus) -> Self {
        Self {
            connected: status.connected,
            status: status.status,
            message: status.message,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct RoomRealtimeBatch {
    pub connected: bool,
    pub status: String,
    pub message: String,
    pub messages: Vec<RoomMessage>,
}

impl From<room_session::RoomRealtimeBatch> for RoomRealtimeBatch {
    fn from(batch: room_session::RoomRealtimeBatch) -> Self {
        Self {
            connected: batch.connected,
            status: batch.status,
            message: batch.message,
            messages: batch.messages.into_iter().map(RoomMessage::from).collect(),
        }
    }
}

/// 公演条目上的团队信息。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowTeam {
    pub team_name: String,
    pub team_color: String,
    pub logo_url: String,
    pub group_id: i64,
}

impl From<shows::ShowTeam> for ShowTeam {
    fn from(team: shows::ShowTeam) -> Self {
        Self {
            team_name: team.team_name,
            team_color: team.team_color,
            logo_url: team.logo_url,
            group_id: team.group_id,
        }
    }
}

/// 一场公演排期或回放条目。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowItem {
    pub live_id: String,
    pub title: String,
    pub sub_title: String,
    pub cover_url: String,
    pub status: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub play_num: i64,
    pub teams: Vec<ShowTeam>,
}

impl From<shows::ShowItem> for ShowItem {
    fn from(item: shows::ShowItem) -> Self {
        Self {
            live_id: item.live_id,
            title: item.title,
            sub_title: item.sub_title,
            cover_url: item.cover_url,
            status: item.status,
            start_ms: item.start_ms,
            end_ms: item.end_ms,
            play_num: item.play_num,
            teams: item.teams.into_iter().map(ShowTeam::from).collect(),
        }
    }
}

/// 公开排期与回放两组列表。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowFeed {
    pub schedule: Vec<ShowItem>,
    pub replays: Vec<ShowItem>,
    pub fetched_at_ms: i64,
}

impl From<shows::ShowFeed> for ShowFeed {
    fn from(feed: shows::ShowFeed) -> Self {
        Self {
            schedule: feed.schedule.into_iter().map(ShowItem::from).collect(),
            replays: feed.replays.into_iter().map(ShowItem::from).collect(),
            fetched_at_ms: feed.fetched_at_ms,
        }
    }
}

/// 原版开演时间游标分页的一页公演。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowPage {
    pub items: Vec<ShowItem>,
    pub next: String,
}

impl From<shows::ShowPage> for ShowPage {
    fn from(page: shows::ShowPage) -> Self {
        Self {
            items: page.items.into_iter().map(ShowItem::from).collect(),
            next: page.next,
        }
    }
}

/// 一路公开 HTTPS 回放流。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowStream {
    pub url: String,
    pub stream_type: i64,
    pub stream_name: String,
}

impl From<shows::ShowStream> for ShowStream {
    fn from(stream: shows::ShowStream) -> Self {
        Self {
            url: stream.url,
            stream_type: stream.stream_type,
            stream_name: stream.stream_name,
        }
    }
}

/// 一场公演的安全详情。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ShowDetail {
    pub live_id: String,
    pub title: String,
    pub sub_title: String,
    pub cover_url: String,
    pub status: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub room_id: String,
    pub play_num: i64,
    pub replay_streams: Vec<ShowStream>,
    /// 公演回放弹幕文件地址；空串 = 无回放弹幕。
    pub barrage_url: String,
}

impl From<shows::ShowDetail> for ShowDetail {
    fn from(detail: shows::ShowDetail) -> Self {
        Self {
            live_id: detail.live_id,
            title: detail.title,
            sub_title: detail.sub_title,
            cover_url: detail.cover_url,
            status: detail.status,
            start_ms: detail.start_ms,
            end_ms: detail.end_ms,
            room_id: detail.room_id,
            play_num: detail.play_num,
            replay_streams: detail
                .replay_streams
                .into_iter()
                .map(ShowStream::from)
                .collect(),
            barrage_url: detail.barrage_url,
        }
    }
}

/// 专辑内一首曲目。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct AlbumSong {
    pub song_id: String,
    pub name: String,
    pub duration: String,
    pub audio_url: String,
    pub href: String,
}

impl From<albums::AlbumSong> for AlbumSong {
    fn from(song: albums::AlbumSong) -> Self {
        Self {
            song_id: song.song_id,
            name: song.name,
            duration: song.duration,
            audio_url: song.audio_url,
            href: song.href,
        }
    }
}

/// 一张真实专辑 / EP / 单曲。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Album {
    pub sid: String,
    pub title: String,
    pub singer: String,
    pub tag: String,
    pub cover_url: String,
    pub year: String,
    pub release_ms: i64,
    pub concept_url: String,
    pub shop_url: String,
    pub songs: Vec<AlbumSong>,
}

impl From<albums::Album> for Album {
    fn from(album: albums::Album) -> Self {
        Self {
            sid: album.sid,
            title: album.title,
            singer: album.singer,
            tag: album.tag,
            cover_url: album.cover_url,
            year: album.year,
            release_ms: album.release_ms,
            concept_url: album.concept_url,
            shop_url: album.shop_url,
            songs: album.songs.into_iter().map(AlbumSong::from).collect(),
        }
    }
}

/// 完整公开曲库及统计。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct AlbumCatalog {
    pub albums: Vec<Album>,
    pub album_count: u32,
    pub song_count: u32,
    pub playable_song_count: u32,
    pub fetched_at_ms: i64,
}

impl From<albums::AlbumCatalog> for AlbumCatalog {
    fn from(catalog: albums::AlbumCatalog) -> Self {
        Self {
            albums: catalog.albums.into_iter().map(Album::from).collect(),
            album_count: catalog.album_count,
            song_count: catalog.song_count,
            playable_song_count: catalog.playable_song_count,
            fetched_at_ms: catalog.fetched_at_ms,
        }
    }
}

/// 关注成员主房间的未读快照。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct UnreadRoom {
    pub user_id: String,
    pub channel_id: String,
    pub count: i64,
    pub big_count: i64,
    pub small_count: i64,
    pub latest_time: i64,
}

/// 频道最新一条消息（房间列表预览）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct UnreadPreview {
    pub channel_id: String,
    pub server_id: String,
    pub star_name: String,
    pub msg_content: String,
    pub msg_key: String,
    pub msg_time: i64,
    pub unread_count: i64,
}

/// 关闭过的房间频道线索（channelId → serverId）。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct UnreadClosedChannel {
    pub channel_id: String,
    pub server_id: String,
}

/// 未读全量快照。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct UnreadBatch {
    pub rooms: Vec<UnreadRoom>,
    pub previews: Vec<UnreadPreview>,
    pub closed_channels: Vec<UnreadClosedChannel>,
}

impl From<unread::UnreadBatch> for UnreadBatch {
    fn from(batch: unread::UnreadBatch) -> Self {
        Self {
            rooms: batch
                .rooms
                .into_iter()
                .map(|(user_id, room)| UnreadRoom {
                    user_id,
                    channel_id: room.channel_id,
                    count: room.count,
                    big_count: room.big_count,
                    small_count: room.small_count,
                    latest_time: room.latest_time,
                })
                .collect(),
            previews: batch
                .previews
                .into_iter()
                .map(|preview| UnreadPreview {
                    channel_id: preview.channel_id,
                    server_id: preview.server_id,
                    star_name: preview.star_name,
                    msg_content: preview.msg_content,
                    msg_key: preview.msg_key,
                    msg_time: preview.msg_time,
                    unread_count: preview.unread_count.unwrap_or(0),
                })
                .collect(),
            closed_channels: batch
                .closed_channels
                .into_iter()
                .map(|item| UnreadClosedChannel {
                    channel_id: item.channel_id,
                    server_id: item.server_id,
                })
                .collect(),
        }
    }
}

/// 标记已读返回的旧水位；`found = false` 表示频道未解析或从未锚定。
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct UnreadReadMark {
    pub found: bool,
    pub msg_time: i64,
    pub msg_id_server: String,
}
