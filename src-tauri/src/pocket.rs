//! 口袋48 账号域（对照 Electron `main/pocket48/pocket-auth.ts`）。
//!
//! - **token 不落明文**：优先存系统钥匙串；不可用时退回 `pocket48-auth.json` 的 `tokenPlain`
//!   并置 `plainFallback=true`。
//! - 凭证文件只存展示用资料，磁盘是唯一事实来源。
//! - token 失效即清空凭证并广播 `pocketAuthExpired`。
//!
//! 旧版 `safeStorage` 密文无法跨实现解密，因此不导入旧凭证：首次启动需重新登录或粘贴 token。

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes::cipher::{BlockEncrypt, KeyInit, generic_array::GenericArray};
use base64::Engine as _;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter};

use crate::identity;

const ORIGIN: &str = "https://pocketapi.48.cn";
const SMS_SEND_URL: &str = "https://pocketapi.48.cn/user/api/v2/sms/send_sms";
const SMS_LOGIN_URL: &str = "https://pocketapi.48.cn/user/api/v2/login/app/app_login";
const TOKEN_CHECK_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/info/reload";
const USER_MONEY_URL: &str = "https://pocketapi.48.cn/user/api/v1/user/money";
const CHECKIN_URL: &str = "https://pocketapi.48.cn/user/api/v1/checkin";
const FRIENDS_IDS_URL: &str = "https://pocketapi.48.cn/user/api/v1/friendships/friends/id";
const FRIEND_ADD_URL: &str = "https://pocketapi.48.cn/user/api/v2/friendships/friends/add";
const FRIEND_REMOVE_URL: &str = "https://pocketapi.48.cn/user/api/v2/friendships/friends/remove";
const IM_USER_INFO_URL: &str = "https://pocketapi.48.cn/im/api/v1/im/userinfo";
pub const LIVE_LIST_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveList";
const LIVE_ONE_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/getLiveOne";
const LIVE_RESULT_URL: &str = "https://pocketapi.48.cn/live/api/v1/live/result";
/// 主号 / 小号切换（`bigSmallInfo` 同一份 reload 回包给出账号列表）。
const SWITCH_LINKED_ACCOUNT_URL: &str = "https://pocketapi.48.cn/user/api/v1/bigsmall/switch/user";

const AUTH_FILE_NAME: &str = "pocket48-auth.json";
/// 钥匙串条目：service 用应用标识，account 固定，一个安装只有一份登录态。
const KEYRING_SERVICE: &str = "com.desktop48.lite.pocket48";
const KEYRING_ACCOUNT: &str = "pocket48-auth";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const TOKEN_INVALID_STATUSES: [i64; 3] = [401003, 401004, 401005];
/// 反爬问答题：`message` 为内嵌 JSON `{question, answer:[...]}`。
const CAPTCHA_STATUS: i64 = 2001;
const FOLLOW_TO_TYPE_MEMBER: i64 = 1;

/// 写入请求头：同名覆盖，非法头名/值忽略（都是代码内常量，正常不会走到忽略分支）。
fn insert_header(headers: &mut HeaderMap, name: &str, value: String) {
    if let (Ok(name), Ok(value)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(&value),
    ) {
        headers.insert(name, value);
    }
}

// ===== 钥匙串抽象：生产走系统钥匙串，单测走内存，避免触摸真实钥匙串 =====

pub trait TokenVault: Send + Sync {
    fn save(&self, token: &str) -> Result<(), String>;
    fn load(&self) -> Result<Option<String>, String>;
    fn delete(&self) -> Result<(), String>;
}

/// macOS Keychain / Linux Secret Service / Windows Credential Manager。
pub struct KeyringVault;

impl TokenVault for KeyringVault {
    fn save(&self, token: &str) -> Result<(), String> {
        entry()?
            .set_password(token)
            .map_err(|err| format!("写入系统钥匙串失败: {err}"))
    }

    fn load(&self) -> Result<Option<String>, String> {
        match entry()?.get_password() {
            Ok(token) => Ok(Some(token)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(format!("读取系统钥匙串失败: {err}")),
        }
    }

    fn delete(&self) -> Result<(), String> {
        match entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(format!("删除系统钥匙串条目失败: {err}")),
        }
    }
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|err| format!("系统钥匙串不可用: {err}"))
}

/// **开发期专用**：强制走明文降级。
///
/// macOS Keychain 的 ACL 绑定创建该条目的二进制，debug 构建每次重编译都换 cdhash，
/// 于是每次都弹密码框。开发期走已有的明文降级路径即可，正式版仍用 `KeyringVault`。
pub struct PlainOnlyVault;

impl TokenVault for PlainOnlyVault {
    fn save(&self, _token: &str) -> Result<(), String> {
        Err("开发模式不写入系统钥匙串".to_string())
    }

    fn load(&self) -> Result<Option<String>, String> {
        Err("开发模式不读取系统钥匙串".to_string())
    }

    fn delete(&self) -> Result<(), String> {
        Ok(())
    }
}

/// 单测 / 探针用：不写系统钥匙串。
#[derive(Default)]
pub struct MemoryVault {
    token: Mutex<Option<String>>,
}

impl TokenVault for MemoryVault {
    fn save(&self, token: &str) -> Result<(), String> {
        *self
            .token
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(token.to_string());
        Ok(())
    }

    fn load(&self) -> Result<Option<String>, String> {
        Ok(self
            .token
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone())
    }

    fn delete(&self) -> Result<(), String> {
        *self
            .token
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        Ok(())
    }
}

// ===== 对外结构（字段名与 Electron `ipc-contract.d.ts` 一致） =====

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketAuthState {
    pub logged_in: bool,
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    pub mobile_masked: String,
    pub client_profile: String,
    /// true = 系统钥匙串不可用，token 以明文落盘（仅提示用）
    pub plain_fallback: bool,
    pub saved_at: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PocketLinkedAccount {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    /// 主号（`bigSmallInfo.bigUserInfo`）为 true；小号为 false。
    pub is_primary: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketAccountList {
    pub active_user_id: String,
    pub accounts: Vec<PocketLinkedAccount>,
}

/// 房间发言者资料快照（QChat `ext.user` 用）。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RoomSenderProfile {
    pub user_id: String,
    pub nickname: String,
    pub avatar: String,
    pub level: i64,
    pub role_id: i64,
    pub vip: bool,
    pub pf_url: String,
    pub team_logo: String,
    pub badge: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketSmsResult {
    pub need_captcha: bool,
    pub question: String,
    pub options: Vec<String>,
    pub message: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketVerifyResult {
    pub valid: bool,
    pub nickname: String,
    pub user_id: String,
    pub level: String,
    pub im_ok: bool,
    pub im_accid: String,
    /// 是否已实名（user/info/reload 的 verification）；发言闸门依赖它
    pub verified: bool,
    /// 当前账号能否发言：commentStatus + verification 换算（reason/message 可直接展示）
    pub speak: crate::pocket_fanpai::SpeakPermission,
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

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PocketCheckInResult {
    pub add_exp: f64,
    pub add_money: f64,
    pub add_support: f64,
    pub days: f64,
}

// ===== 凭证文件 =====

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct StoredAuth {
    #[serde(default)]
    mobile: String,
    #[serde(default)]
    area: String,
    #[serde(default = "default_profile")]
    client_profile: String,
    /// 仅当系统钥匙串不可用时才有值。
    #[serde(default)]
    token_plain: String,
    #[serde(default)]
    nickname: String,
    #[serde(default)]
    avatar: String,
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    saved_at: u64,
    /// 服务端最近一次下发的 `klbrsk` 密钥 / 版本；旧凭证文件没有这两项。
    #[serde(default)]
    post_key: String,
    #[serde(default)]
    post_key_version: String,
}

fn default_profile() -> String {
    identity::PROFILE_POCKET48.to_string()
}

#[derive(Default)]
struct Inner {
    stored: Option<StoredAuth>,
    token: String,
    /// 凭证状态是否已从钥匙串 / 磁盘装载完成。装载前 `logged_in` 恒为 false，
    /// 渲染层据此区分「真没登录」与「还没读完」。
    loaded: bool,
}

pub struct PocketAccount {
    dir: PathBuf,
    device_id: String,
    http: reqwest::Client,
    vault: Box<dyn TokenVault>,
    inner: Mutex<Inner>,
    /// 切换账号为单飞：并发的第二次点击直接拿到「正在切换账号」。
    switch_busy: AtomicBool,
    /// 房间发言资料快照：一次登录内只补全一次，换号 / 注销即作废。
    sender_profile: Mutex<Option<RoomSenderProfile>>,
    app: OnceLock<AppHandle>,
}

impl PocketAccount {
    /// 构造并读取凭证：**同步读钥匙串**，阻塞到用户做出选择为止。
    ///
    /// 这是启动流程里的第一个交互点：系统会弹「是否允许访问钥匙串」，
    /// 用户同意就拿到 token，拒绝则降级为未登录（两种结果都返回 `Self`，启动继续）。
    /// 因此必须在**显示主窗之前**调用，用户看到的第一屏才是应用，而不是一个等待中的空窗口。
    pub fn load(
        dir: PathBuf,
        device_id: String,
        http: reqwest::Client,
        vault: Box<dyn TokenVault>,
    ) -> Self {
        let stored = read_auth(&dir);
        let account = Self {
            dir,
            device_id,
            http,
            vault,
            inner: Mutex::new(Inner {
                stored,
                token: String::new(),
                loaded: false,
            }),
            switch_busy: AtomicBool::new(false),
            sender_profile: Mutex::new(None),
            app: OnceLock::new(),
        };
        account.unlock_vault();
        account
    }

    /// 读钥匙串里的 token（或把历史遗留的明文迁回钥匙串），完成后标记已装载。
    ///
    /// 阻塞调用：钥匙串被锁 / 首次授权时会一直等到用户在系统弹窗上做出选择。
    /// 用户拒绝时返回未登录，不算启动失败。
    pub fn unlock_vault(&self) {
        let started = std::time::Instant::now();
        let mut stored = read_auth(&self.dir);
        let mut token = String::new();
        if let Some(auth) = stored.as_ref() {
            if auth.token_plain.is_empty() {
                match self.vault.load() {
                    Ok(Some(value)) => token = value,
                    Ok(None) => {}
                    Err(err) => eprintln!("[pocket] 读取钥匙串失败（按未登录处理）: {err}"),
                }
            } else {
                // 历史遗留的明文 token：先试着迁回钥匙串，成功才清掉明文。
                // 迁移失败（钥匙串不可用）就继续用明文——这正是降级路径的语义，
                // 不能因为迁移失败让用户掉登录。
                let plain = auth.token_plain.clone();
                match self.vault.save(&plain) {
                    Ok(()) => {
                        token = plain;
                        if let Some(auth) = stored.as_mut() {
                            auth.token_plain = String::new();
                        }
                        if let Some(auth) = stored.as_ref() {
                            if let Err(err) = write_auth(&self.dir.join(AUTH_FILE_NAME), auth) {
                                eprintln!("[pocket] 明文凭证迁移后回写失败: {err}");
                            } else {
                                eprintln!("[pocket] 已把明文 token 迁回系统钥匙串");
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[pocket] 明文 token 迁回钥匙串失败，继续用明文: {err}");
                        token = plain;
                    }
                }
            }
        }
        let saved_post_key = stored
            .as_ref()
            .map(|auth| (auth.post_key.clone(), auth.post_key_version.clone()));
        {
            let mut inner = self.inner();
            inner.stored = stored;
            inner.token = token;
            inner.loaded = true;
        }
        if let Some((key, version)) = saved_post_key {
            identity::restore_post_key(&key, &version);
        }
        crate::app_log::log_line(&format!(
            "[pocket] 凭证已就绪（{}）：{}ms",
            if self.authorized() {
                "已登录"
            } else {
                "未登录"
            },
            started.elapsed().as_millis()
        ));
    }

    /// 凭证状态是否已装载完成（false = 还在后台读钥匙串）。
    pub fn is_loaded(&self) -> bool {
        self.inner().loaded
    }

    /// 已装载且持有 token。
    ///
    /// 所有「需要登录才能做」的路径都用它，而不是 `auth_state().logged_in`：
    /// 后者在装载完成前恒为 false，直接用会闪一下未登录（比如弹幕进房）。
    pub fn authorized(&self) -> bool {
        let inner = self.inner();
        inner.loaded && !inner.token.is_empty()
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn auth_path(&self) -> PathBuf {
        self.dir.join(AUTH_FILE_NAME)
    }

    /// 设备 ID：seine 等特殊接口需要单独覆盖身份头时用。
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn auth_state(&self) -> PocketAuthState {
        let inner = self.inner();
        let stored = inner.stored.as_ref();
        PocketAuthState {
            logged_in: !inner.token.is_empty(),
            nickname: stored.map(|s| s.nickname.clone()).unwrap_or_default(),
            avatar: stored.map(|s| s.avatar.clone()).unwrap_or_default(),
            user_id: stored.map(|s| s.user_id.clone()).unwrap_or_default(),
            mobile_masked: stored
                .map(|s| mask_mobile(&s.mobile, &s.area))
                .unwrap_or_default(),
            client_profile: identity::resolve_client_profile(
                stored.map(|s| s.client_profile.as_str()),
            )
            .to_string(),
            plain_fallback: stored.map(|s| !s.token_plain.is_empty()).unwrap_or(false),
            saved_at: stored.map(|s| s.saved_at).unwrap_or(0),
        }
    }

    fn current_profile(&self) -> &'static str {
        let inner = self.inner();
        identity::resolve_client_profile(
            inner
                .stored
                .as_ref()
                .map(|stored| stored.client_profile.as_str()),
        )
    }

    /// 取 token + 档位；未登录直接报错（错误文案与渲染层 `pocketAuthErrorMessage` 对齐）。
    fn session(&self) -> Result<(String, &'static str), String> {
        let inner = self.inner();
        if inner.token.is_empty() {
            return Err("未登录口袋48账号".to_string());
        }
        Ok((
            inner.token.clone(),
            identity::resolve_client_profile(
                inner
                    .stored
                    .as_ref()
                    .map(|stored| stored.client_profile.as_str()),
            ),
        ))
    }

    pub(crate) fn token(&self) -> Option<String> {
        let inner = self.inner();
        if inner.token.is_empty() {
            None
        } else {
            Some(inner.token.clone())
        }
    }

    // ===== 登录态写盘 / 注销 =====

    fn save_auth(
        &self,
        mobile: &str,
        token: &str,
        info: &PocketUserInfo,
        area: &str,
        profile: &str,
        expected_token: Option<&str>,
    ) -> Result<(), String> {
        // 换号 / 登录可能并发：写盘前确认当前 token 没有被别的流程换掉，
        // 否则会把旧流程的结果覆盖到新账号上（ORIGINAL 同口径）。
        if let Some(expected) = expected_token
            && self.token().as_deref() != Some(expected)
        {
            return Err("登录状态已变更，请重试".to_string());
        }
        let (plain_fallback, token_plain) = match self.vault.save(token) {
            Ok(()) => (false, String::new()),
            Err(err) => {
                // 钥匙串写失败不能让用户登不上；降级为明文并明确标记。
                eprintln!("[pocket] 钥匙串写入失败，降级明文: {err}");
                let _ = self.vault.delete();
                (true, token.to_string())
            }
        };
        let (post_key, post_key_version) = identity::current_pa_key();
        let stored = StoredAuth {
            mobile: mobile.trim().to_string(),
            area: normalize_area(area),
            client_profile: identity::resolve_client_profile(Some(profile)).to_string(),
            token_plain,
            nickname: info.nickname.clone(),
            avatar: info.avatar.clone(),
            user_id: info.user_id.clone(),
            saved_at: now_ms(),
            post_key,
            post_key_version,
        };
        if let Err(err) = write_auth(&self.auth_path(), &stored) {
            if !plain_fallback {
                let _ = self.vault.delete();
            }
            return Err(err);
        }
        let mut inner = self.inner();
        inner.token = token.to_string();
        inner.stored = Some(stored);
        inner.loaded = true;
        drop(inner);
        self.reset_sender_profile();
        Ok(())
    }

    fn update_profile(&self, info: &PocketUserInfo) {
        let stored = {
            let mut inner = self.inner();
            let Some(stored) = inner.stored.as_mut() else {
                return;
            };
            if stored.nickname == info.nickname
                && stored.avatar == info.avatar
                && stored.user_id == info.user_id
            {
                return;
            }
            stored.nickname = info.nickname.clone();
            stored.avatar = info.avatar.clone();
            stored.user_id = info.user_id.clone();
            stored.clone()
        };
        if let Err(err) = write_auth(&self.auth_path(), &stored) {
            eprintln!("[pocket] 回写资料失败（不影响登录态）: {err}");
        }
    }

    /// 凭证失效：清内存 + 删文件 + 删钥匙串，然后广播给所有窗口。
    pub fn expire(&self) {
        {
            let mut inner = self.inner();
            inner.token.clear();
            inner.stored = None;
            inner.loaded = true;
        }
        self.reset_sender_profile();
        crate::identity::clear_post_key();
        crate::identity::clear_im_key();
        let _ = fs::remove_file(self.auth_path());
        if let Err(err) = self.vault.delete() {
            eprintln!("[pocket] {err}");
        }
        if let Some(app) = self.app.get() {
            let _ = app.emit("pocketAuthExpired", ());
        }
    }

    pub fn logout(&self) -> Result<(), String> {
        // 先删磁盘再清内存：删除失败时仍保留登录态，避免出现「界面已退出但磁盘还有 token」。
        match fs::remove_file(self.auth_path()) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("删除登录凭证失败: {err}")),
        }
        let mut inner = self.inner();
        inner.token.clear();
        inner.stored = None;
        inner.loaded = true;
        drop(inner);
        self.reset_sender_profile();
        crate::identity::clear_post_key();
        crate::identity::clear_im_key();
        if let Err(err) = self.vault.delete() {
            eprintln!("[pocket] {err}");
        }
        Ok(())
    }

    // ===== HTTP =====

    /// 动态 `klbrsk` 变化后回写凭证文件；未登录（还没有凭证）时什么都不做。
    fn persist_post_key(&self) {
        let (post_key, post_key_version) = crate::identity::current_pa_key();
        let snapshot = {
            let mut inner = self.inner();
            let Some(stored) = inner.stored.as_mut() else {
                return;
            };
            if stored.post_key == post_key && stored.post_key_version == post_key_version {
                return;
            }
            stored.post_key = post_key;
            stored.post_key_version = post_key_version;
            stored.clone()
        };
        if let Err(err) = write_auth(&self.auth_path(), &snapshot) {
            eprintln!("[pocket] 回写 postKey 失败（不影响本次请求）: {err}");
        }
    }

    async fn post(
        &self,
        url: &str,
        body: &Value,
        token: Option<&str>,
        profile: &str,
        extra: &[(&str, &str)],
    ) -> Result<Envelope, String> {
        if !url.starts_with(ORIGIN) {
            return Err("账号接口地址越界".to_string());
        }
        let request = self.http.post(url);
        let _ = profile; // 身份已收敛为单档，保留形参只为不改调用点
        // 先收进 HeaderMap 再一次性写入：extra 需要覆盖同名公共头（如 seine 的 UA / appInfo），
        // 直接逐个 append 会发出两个同名头，服务端取到哪一个不确定。
        let mut headers = HeaderMap::new();
        for (name, value) in identity::identity_headers(&self.device_id) {
            insert_header(&mut headers, name, value);
        }
        if let Some(token) = token {
            insert_header(&mut headers, "token", token.to_string());
        }
        for (name, value) in extra {
            insert_header(&mut headers, name, (*value).to_string());
        }
        let payload =
            serde_json::to_string(body).map_err(|err| format!("请求序列化失败: {err}"))?;
        let response = request
            .headers(headers)
            .body(payload)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|err| {
                if err.is_timeout() {
                    "请求超时，请检查网络".to_string()
                } else {
                    format!("网络请求失败: {err}")
                }
            })?;
        // 服务端可能在任何响应里刷新 `klbrsk`（`postKey|postKeyVersion`），
        // 后续请求的 `pa` 要用最新值；缺失时沿用上一次 / 2021 年快照。
        if let Some(raw) = response
            .headers()
            .get("klbrsk")
            .and_then(|value| value.to_str().ok())
            && crate::identity::update_post_key(raw)
        {
            self.persist_post_key();
        }
        // `klbrmk` 是聊天室 imKey（`key|version`），发弹幕算 md5 用；与 `klbrsk` 不是一回事。
        if let Some(raw) = response
            .headers()
            .get("klbrmk")
            .and_then(|value| value.to_str().ok())
        {
            crate::identity::update_im_key(raw);
        }
        let status = response.status();
        if !status.is_success() {
            return Err(format!("接口异常（HTTP {}）", status.as_u16()));
        }
        let text = response
            .text()
            .await
            .map_err(|err| format!("读取响应失败: {err}"))?;
        serde_json::from_str::<Envelope>(&text).map_err(|err| format!("接口返回数据异常: {err}"))
    }

    /// 房间域用的 POST：未登录返回 `Ok(None)`；token 失效走统一 expire。
    ///
    /// 与 `post` 的唯一差别是「未登录不是错误」——房间页在未登录时应当安静地什么都不显示，
    /// 而不是弹一次「未登录口袋48账号」。
    pub async fn post_room(&self, url: &str, body: &Value) -> Result<Option<Envelope>, String> {
        let Some(token) = self.token() else {
            return Ok(None);
        };
        let profile = self.current_profile();
        let envelope = self.post(url, body, Some(&token), profile, &[]).await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        Ok(Some(envelope))
    }

    /// 房间域 POST；`extra` 覆盖同名公共头（seine 接口要用塞纳河48 特征）。
    pub async fn post_room_with_headers(
        &self,
        url: &str,
        body: &Value,
        extra: &[(&str, &str)],
    ) -> Result<Option<Envelope>, String> {
        let Some(token) = self.token() else {
            return Ok(None);
        };
        let profile = self.current_profile();
        let envelope = self.post(url, body, Some(&token), profile, extra).await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        Ok(Some(envelope))
    }

    pub(crate) fn check_invalid(&self, envelope: &Envelope) -> bool {
        envelope
            .status
            .map(|status| TOKEN_INVALID_STATUSES.contains(&status))
            .unwrap_or(false)
    }

    // ===== 发码 / 登录 =====

    /// 密码加密：官方客户端（APK 7.1.44）用 AES/ECB/PKCS5Padding + Base64(NO_WRAP)，
    /// 密钥是硬编码的 16 字节串，不是哈希。桌面端照抄协议，别改成 MD5/bcrypt。
    fn encrypt_password(password: &str) -> String {
        const KEY: &[u8; 16] = b"7yy4tjcw12aipo2c";
        let cipher = aes::Aes128::new(GenericArray::from_slice(KEY));
        let mut data = password.as_bytes().to_vec();
        // PKCS#7：整块时补满一整块（与官方 PKCS5Padding 等价）
        let pad = 16 - data.len() % 16;
        data.extend(std::iter::repeat_n(pad as u8, pad));
        for chunk in data.chunks_mut(16) {
            cipher.encrypt_block(GenericArray::from_mut_slice(chunk));
        }
        base64::engine::general_purpose::STANDARD.encode(data)
    }

    /// 登录成功后的共用收尾：拉资料（失败不阻断）→ 落盘 → 回读登录态。
    async fn finalize_login(
        &self,
        mobile: &str,
        token: &str,
        area: &str,
        profile: &str,
    ) -> Result<PocketAuthState, String> {
        let info = match self
            .post(
                TOKEN_CHECK_URL,
                &json!({ "from": "appstart" }),
                Some(token),
                profile,
                &[],
            )
            .await
        {
            Ok(check) if check.success == Some(true) => pick_user_info(check.content.as_ref()),
            Ok(_) => PocketUserInfo::default(),
            Err(err) => {
                eprintln!("[pocket] 登录后拉取资料失败（不阻断登录）: {err}");
                PocketUserInfo::default()
            }
        };
        self.save_auth(mobile, token, &info, area, profile, None)?;
        Ok(self.auth_state())
    }

    /// 密码登录：官方密码页没有区号选择，仅支持大陆 11 位手机号。
    /// 密码按官方实现加密后提交；intelligenceToken / deviceToken 对应顶象风控与设备指纹，
    /// 桌面端无法复现，留空（实测可到账号密码校验阶段）。
    pub async fn login_by_password(
        &self,
        mobile: &str,
        password: &str,
        profile: Option<String>,
    ) -> Result<PocketAuthState, String> {
        let mobile = mobile.trim();
        let password = password.trim();
        if !is_valid_mobile(mobile, "86") {
            return Err("请输入 11 位手机号".to_string());
        }
        if password.is_empty() {
            return Err("请输入密码".to_string());
        }
        let profile = identity::resolve_client_profile(profile.as_deref());
        let body = json!({
            "loginType": "MOBILE_PWD",
            "loginMobile": {
                "mobile": mobile,
                "pwd": Self::encrypt_password(password),
            },
            "intelligenceToken": "",
            "deviceToken": "",
        });
        let envelope = self.post(SMS_LOGIN_URL, &body, None, profile, &[]).await?;
        let token = envelope
            .content
            .as_ref()
            .and_then(|content| content.get("token"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !envelope.is_ok() || token.is_empty() {
            return Err(envelope.message_or("手机号不存在或密码不正确"));
        }
        self.finalize_login(mobile, &token, "86", profile).await
    }

    pub async fn send_sms(
        &self,
        mobile: &str,
        area: Option<String>,
        answer: Option<String>,
        profile: Option<String>,
    ) -> Result<PocketSmsResult, String> {
        let area = normalize_area(area.as_deref().unwrap_or(""));
        let mobile = mobile.trim();
        if !is_valid_mobile(mobile, &area) {
            return Err(if area == "86" {
                "请输入 11 位手机号".to_string()
            } else {
                "请输入有效的手机号".to_string()
            });
        }
        let profile = identity::resolve_client_profile(profile.as_deref());
        let body = match answer.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
            Some(answer) => json!({ "mobile": mobile, "area": area, "answer": answer }),
            None => json!({
                "mobile": mobile,
                "area": area,
                "businessCode": 1,
                "intelligenceToken": "",
            }),
        };
        let envelope = self.post(SMS_SEND_URL, &body, None, profile, &[]).await?;
        if envelope.status == Some(CAPTCHA_STATUS) {
            let raw = envelope.message.unwrap_or_default();
            let parsed = serde_json::from_str::<Value>(&raw).ok();
            let question = parsed
                .as_ref()
                .and_then(|v| v.get("question"))
                .and_then(Value::as_str)
                .unwrap_or(&raw)
                .to_string();
            let options = parsed
                .as_ref()
                .and_then(|v| v.get("answer"))
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            return Ok(PocketSmsResult {
                need_captcha: true,
                question,
                options,
                message: "需要完成验证".to_string(),
            });
        }
        if envelope.is_ok() {
            return Ok(PocketSmsResult {
                message: "验证码已发送".to_string(),
                ..PocketSmsResult::default()
            });
        }
        Err(envelope.message_or("验证码发送失败"))
    }

    pub async fn login_by_code(
        &self,
        mobile: &str,
        code: &str,
        area: Option<String>,
        profile: Option<String>,
    ) -> Result<PocketAuthState, String> {
        let area = normalize_area(area.as_deref().unwrap_or(""));
        let mobile = mobile.trim();
        let code = code.trim();
        if !is_valid_mobile(mobile, &area) {
            return Err(if area == "86" {
                "请输入 11 位手机号".to_string()
            } else {
                "请输入有效的手机号".to_string()
            });
        }
        if code.is_empty() {
            return Err("请输入验证码".to_string());
        }
        let profile = identity::resolve_client_profile(profile.as_deref());
        let body = json!({
            "mobileCodeLogin": { "mobile": mobile, "code": code, "area": area },
            "loginType": "MOBILE_SMS_CODE",
            "deviceToken": "",
        });
        let envelope = self.post(SMS_LOGIN_URL, &body, None, profile, &[]).await?;
        let token = envelope
            .content
            .as_ref()
            .and_then(|content| content.get("token"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !envelope.is_ok() || token.is_empty() {
            return Err(envelope.message_or("验证码错误或已过期"));
        }
        self.finalize_login(mobile, &token, &area, profile).await
    }

    pub async fn login_by_token(
        &self,
        token: &str,
        mobile: Option<String>,
        profile: Option<String>,
    ) -> Result<PocketAuthState, String> {
        let token = token.trim();
        if token.is_empty() {
            return Err("请输入 token".to_string());
        }
        let profile = identity::resolve_client_profile(profile.as_deref());
        let envelope = self
            .post(
                TOKEN_CHECK_URL,
                &json!({ "from": "appstart" }),
                Some(token),
                profile,
                &[],
            )
            .await?;
        if !envelope.is_ok() {
            return Err(if self.check_invalid(&envelope) {
                "token 无效或已过期".to_string()
            } else {
                envelope.message_or("token 校验失败")
            });
        }
        let info = pick_user_info(envelope.content.as_ref());
        let mobile = mobile.unwrap_or_default();
        self.save_auth(mobile.trim(), token, &info, "86", profile, None)?;
        Ok(self.auth_state())
    }

    // ===== 校验 / 资料 / 签到 =====

    /// 校验登录并拉取展示资料；`imOk`/`moneyOk` 失败只降级对应条目，不影响登录态。
    pub async fn verify_login(&self) -> Result<PocketVerifyResult, String> {
        let (token, profile) = match self.session() {
            Ok(session) => session,
            Err(_) => {
                return Ok(PocketVerifyResult {
                    message: "未登录口袋48账号".to_string(),
                    ..PocketVerifyResult::default()
                });
            }
        };
        let envelope = self
            .post(
                TOKEN_CHECK_URL,
                &json!({ "from": "appstart" }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Ok(PocketVerifyResult {
                message: "登录已过期，请重新登录".to_string(),
                ..PocketVerifyResult::default()
            });
        }
        if !envelope.is_ok() {
            return Ok(PocketVerifyResult {
                message: envelope.message_or("token 校验失败"),
                ..PocketVerifyResult::default()
            });
        }
        let content = envelope.content.clone().unwrap_or_else(|| json!({}));
        let info = pick_user_info(Some(&content));
        let user = user_object(&content);
        let social = pick_social_stats(&user);
        let support = pick_number(&user, &["support"]);
        let verified = user.get("verification") == Some(&Value::Bool(true))
            || optional_int(user.get("verification")) == Some(1);
        let speak = crate::pocket_fanpai::speak_permission(
            optional_int(user.get("commentStatus")),
            verified,
        );
        // 校验通过即回写服务端最新资料（头像/昵称可能已改），token 不动。
        self.update_profile(&info);

        let mut im_ok = false;
        let mut im_accid = String::new();
        let mut im_message = String::new();
        match self.im_credentials().await {
            Ok((accid, _)) => {
                im_ok = true;
                im_accid = accid;
            }
            Err(err) => im_message = err,
        }

        let mut money_ok = false;
        let mut money = Money::default();
        match self
            .post(
                USER_MONEY_URL,
                &json!({ "token": token }),
                Some(&token),
                profile,
                &[],
            )
            .await
        {
            Ok(money_envelope) if money_envelope.is_ok() => {
                money = pick_money(money_envelope.content.as_ref());
                money_ok = true;
            }
            Ok(_) => {}
            Err(err) => eprintln!("[pocket] 钱包接口失败（不影响登录态）: {err}"),
        }

        Ok(PocketVerifyResult {
            valid: true,
            nickname: info.nickname,
            user_id: info.user_id,
            level: pick_number(&user, &["level"]),
            im_ok,
            im_accid,
            verified,
            speak,
            money_ok,
            money_pay: money.money_pay,
            money_free: money.money_free,
            money_total: money.money_total,
            support,
            fans: social.fans,
            likes: social.likes,
            signature: social.signature,
            message: if im_ok {
                "登录有效".to_string()
            } else {
                format!("登录有效，但互动消息凭据获取失败：{im_message}")
            },
        })
    }

    pub async fn check_in(&self) -> Result<PocketCheckInResult, String> {
        let (token, profile) = self.session()?;
        let envelope = self
            .post(CHECKIN_URL, &json!({}), Some(&token), profile, &[])
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if !envelope.is_ok() {
            return Err(envelope.message_or("签到失败"));
        }
        let content = envelope.content.unwrap_or_else(|| json!({}));
        Ok(PocketCheckInResult {
            add_exp: non_negative(&content, "addExp"),
            add_money: non_negative(&content, "addMoney"),
            add_support: non_negative(&content, "addSupport"),
            days: non_negative(&content, "days"),
        })
    }

    /// 直播 ID → 聊天室 ID（`getLiveOne`）。未登录返回 `Ok(None)`。
    ///
    /// `chatroomId` 为空时兜底 `roomId`：**0 表示无聊天室，绝不能当真值**
    /// （`'0'` 拿去连聊天室必然失败）。
    pub async fn live_chatroom_id(&self, live_id: &str) -> Result<Option<String>, String> {
        let Some(token) = self.token() else {
            return Ok(None);
        };
        let profile = self.current_profile();
        let envelope = self
            .post(
                LIVE_ONE_URL,
                &json!({ "type": 1, "userId": "0", "liveId": live_id }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if envelope.success == Some(false) {
            return Err(envelope.message_or("获取直播聊天室 ID 失败"));
        }
        let content = envelope.content.clone().unwrap_or_else(|| json!({}));
        // 字段类型以报文为准：实测 `roomId` 是**字符串**（"16285946319"），
        // 直接 `as_i64()` 会拿到 None。与 Electron `Number(content.roomId)` 同口径做宽松解析。
        let chatroom = content
            .get("chatroomId")
            .map(loose_number_text)
            .unwrap_or_default();
        if !chatroom.is_empty() && chatroom != "0" {
            return Ok(Some(chatroom));
        }
        // 兜底 roomId（yaya 同款）：**0 表示无聊天室，绝不能当真值**
        let room = content
            .get("roomId")
            .map(loose_number_text)
            .unwrap_or_default();
        let room_number = room.parse::<f64>().unwrap_or(0.0);
        Ok((room_number > 0.0).then(|| format!("{}", room_number as i64)))
    }

    /// 直播结束复盘（`live/result`）：必须带 token；进行中也可查。
    pub async fn live_result(&self, live_id: &str) -> Result<Value, String> {
        let Some(token) = self.token() else {
            return Err("未登录口袋48账号".to_string());
        };
        let profile = self.current_profile();
        let envelope = self
            .post(
                LIVE_RESULT_URL,
                &json!({ "liveId": live_id }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if envelope.success == Some(false) {
            return Err(envelope.message_or("获取直播复盘失败"));
        }
        Ok(envelope.content.unwrap_or_else(|| json!({})))
    }

    /// 网易云信登录凭据；token 失效时清凭证并报「登录已过期」。
    /// 供 `pocketDanmakuStart` 起聊天室会话用：凭据不出 Rust。
    pub async fn im_credentials(&self) -> Result<(String, String), String> {
        let (token, profile) = self.session()?;
        let envelope = self
            .post(IM_USER_INFO_URL, &json!({}), Some(&token), profile, &[])
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        let content = envelope.content.clone().unwrap_or_else(|| json!({}));
        let object = content.as_object().cloned().unwrap_or_default();
        let accid = first_string(&object, &["accid", "accId", "imUserId"]);
        let im_token = first_string(&object, &["pwd", "token", "imPwd"]);
        if !envelope.is_ok() || accid.is_empty() || im_token.is_empty() {
            return Err(envelope.message_or("获取直播聊天室凭据失败"));
        }
        Ok((accid, im_token))
    }

    // ===== 关注列表（账号维度） =====

    pub async fn followed_ids(&self, account: Option<&str>) -> Result<Vec<i64>, String> {
        self.check_account(account)?;
        let Some(token) = self.token() else {
            return Ok(Vec::new());
        };
        let profile = self.current_profile();
        let envelope = self
            .post(FRIENDS_IDS_URL, &json!({}), Some(&token), profile, &[])
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if envelope.success == Some(false) {
            return Err(envelope.message_or("获取关注列表失败"));
        }
        let ids = envelope
            .content
            .as_ref()
            .and_then(|content| content.get("data"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| match item {
                        Value::Number(number) => number.as_i64(),
                        Value::String(text) => text.parse::<i64>().ok(),
                        _ => None,
                    })
                    .filter(|id| *id > 0)
                    .collect()
            })
            .unwrap_or_default();
        Ok(ids)
    }

    pub async fn follow_member(&self, user_id: i64, account: Option<&str>) -> Result<(), String> {
        self.check_account(account)?;
        self.post_follow(FRIEND_ADD_URL, user_id, "关注").await
    }

    pub async fn unfollow_member(&self, user_id: i64, account: Option<&str>) -> Result<(), String> {
        self.check_account(account)?;
        self.post_follow(FRIEND_REMOVE_URL, user_id, "取消关注")
            .await
    }

    /// 关注是账号维度状态：调用方带上发起时的账号键，切换后旧回包不得写进新账号。
    fn check_account(&self, account: Option<&str>) -> Result<(), String> {
        let Some(account) = account else {
            return Ok(());
        };
        if account == crate::pocket::account_key(&self.auth_state()) {
            Ok(())
        } else {
            Err("口袋账号已切换，请重试".to_string())
        }
    }

    async fn post_follow(&self, url: &str, user_id: i64, action: &str) -> Result<(), String> {
        let (token, profile) = self.session()?;
        let envelope = self
            .post(
                url,
                &json!({ "toSourceId": user_id, "toType": FOLLOW_TO_TYPE_MEMBER }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if !envelope.is_ok() {
            return Err(envelope.message_or(&format!("{action}失败")));
        }
        Ok(())
    }
}

// ===== 主号 / 小号（bigSmall）：列表 + 切换 =====

/// 账号维度键：与渲染层 `pocketAccountKey` 同口径。
///
/// 换号、重新登录、同一账号重新落盘都会让 `saved_at` 变，故它天然是「凭证版本号」：
/// 关注 / 未读 / 房间缓存都用它判断「这份数据属于哪个账号」。
pub fn account_key(state: &PocketAuthState) -> String {
    let identity = if state.user_id.is_empty() {
        format!("{}|{}", state.mobile_masked, state.nickname)
    } else {
        state.user_id.clone()
    };
    format!("{}|{}|{}", state.logged_in, identity, state.saved_at)
}

/// 数字型 ID 按 JS 习惯还原：纯数字串转 Number，其余原样。
fn api_id(value: &str) -> Value {
    let trimmed = value.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 18
        && trimmed.chars().all(|ch| ch.is_ascii_digit())
        && let Ok(number) = trimmed.parse::<i64>()
    {
        return json!(number);
    }
    json!(trimmed)
}

impl PocketAccount {
    fn stored_auth(&self) -> Option<StoredAuth> {
        self.inner().stored.clone()
    }

    fn reset_sender_profile(&self) {
        if let Ok(mut guard) = self.sender_profile.lock() {
            *guard = None;
        }
    }

    /// 当前账号维度键（关注 / 未读等写操作据此拒绝「换号后的旧请求」）。
    pub fn lock_account_key(&self) -> String {
        account_key(&self.auth_state())
    }

    /// 已绑定的大号 / 小号列表：复用 `user/info/reload` 的 `bigSmallInfo`。
    pub async fn linked_accounts(&self) -> Result<PocketAccountList, String> {
        let (token, profile) = self.session()?;
        let envelope = self
            .post(
                TOKEN_CHECK_URL,
                &json!({ "from": "appstart" }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if !envelope.is_ok() {
            return Err(envelope.message_or("获取已绑定账号失败"));
        }
        let content = envelope.content.unwrap_or_else(|| json!({}));
        Ok(build_account_list(&content, &self.auth_state()))
    }

    /// 切换到大号 / 小号：服务端换发新 token，落盘后由调用方广播 `pocketAuthChanged`。
    pub async fn switch_linked_account(
        &self,
        target_user_id: &str,
    ) -> Result<PocketAuthState, String> {
        let target = target_user_id.trim().to_string();
        if target.is_empty() {
            return Err("该账号未绑定到当前口袋48账号".to_string());
        }
        // 单飞：双击 / 两个入口同时点，只让第一个进去，避免两次切换互相覆盖凭证。
        if self.switch_busy.swap(true, Ordering::SeqCst) {
            return Err("正在切换账号".to_string());
        }
        let result = self.switch_linked_account_inner(&target).await;
        self.switch_busy.store(false, Ordering::SeqCst);
        result
    }

    async fn switch_linked_account_inner(
        &self,
        target_user_id: &str,
    ) -> Result<PocketAuthState, String> {
        let Some(token) = self.token() else {
            return Err("未登录口袋48账号".to_string());
        };
        let Some(stored) = self.stored_auth() else {
            return Err("未登录口袋48账号".to_string());
        };
        let list = self.linked_accounts().await?;
        let Some(target) = list
            .accounts
            .iter()
            .find(|account| account.user_id == target_user_id)
            .cloned()
        else {
            return Err("该账号未绑定到当前口袋48账号".to_string());
        };
        if list.active_user_id == target.user_id {
            // 已经是当前账号：不回写凭证（否则 saved_at 变动会让全量缓存白失效）。
            return Ok(self.auth_state());
        }
        // 列表加载期间可能被别的流程登出 / 换号。
        if self.token().as_deref() != Some(token.as_str()) {
            return Err("登录状态已变更，请重试".to_string());
        }
        let envelope = self
            .post(
                SWITCH_LINKED_ACCOUNT_URL,
                &json!({ "toUserId": api_id(&target.user_id), "token": token }),
                Some(&token),
                self.current_profile(),
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if !envelope.is_ok() {
            return Err(envelope.message_or("切换账号失败"));
        }
        let content = envelope.content.unwrap_or_else(|| json!({}));
        let next_token = content
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let next_user_id = loose_number_text(content.get("userId").unwrap_or(&Value::Null));
        // 结果不完整就拒绝落盘：半套凭证比切不回去更难排查。
        if next_token.is_empty() || (!next_user_id.is_empty() && next_user_id != target.user_id) {
            return Err("口袋48返回的切换结果不完整，请重试".to_string());
        }
        let info = pick_user_info(Some(&content));
        let info = PocketUserInfo {
            nickname: if info.nickname.is_empty() {
                target.nickname.clone()
            } else {
                info.nickname
            },
            avatar: if info.avatar.is_empty() {
                target.avatar.clone()
            } else {
                info.avatar
            },
            user_id: if info.user_id.is_empty() {
                target.user_id.clone()
            } else {
                info.user_id
            },
        };
        self.save_auth(
            &stored.mobile,
            &next_token,
            &info,
            &stored.area,
            &stored.client_profile,
            Some(&token),
        )?;
        Ok(self.auth_state())
    }

    /// 钱包余额（鸡腿）：接口失败一律 `None`，由调用方跳过余额校验。
    pub async fn money_total(&self) -> Option<f64> {
        let token = self.token()?;
        let envelope = self
            .post(
                USER_MONEY_URL,
                &json!({ "token": token }),
                Some(&token),
                self.current_profile(),
                &[],
            )
            .await
            .ok()?;
        if !envelope.is_ok() {
            return None;
        }
        Some(pick_money(envelope.content.as_ref()).money_total)
    }

    /// `user/info/reload` 的 content（发言门禁 / 发言者资料 / 翻牌资料都读它）。
    pub async fn user_reload(&self) -> Result<Value, String> {
        let (token, profile) = self.session()?;
        let envelope = self
            .post(
                TOKEN_CHECK_URL,
                &json!({ "from": "appstart" }),
                Some(&token),
                profile,
                &[],
            )
            .await?;
        if self.check_invalid(&envelope) {
            self.expire();
            return Err("登录已过期，请重新登录".to_string());
        }
        if !envelope.is_ok() {
            return Err(envelope.message_or("获取账号资料失败"));
        }
        Ok(envelope.content.unwrap_or_else(|| json!({})))
    }

    /// 房间发言者资料（QChat `ext.user`）：基础字段来自凭证，等级类字段一次 reload 补全。
    /// 补全失败不写缓存（瞬时失败不该让整个登录会话都是降级值）。
    pub async fn sender_profile(&self) -> RoomSenderProfile {
        if let Ok(guard) = self.sender_profile.lock()
            && let Some(profile) = guard.clone()
        {
            return profile;
        }
        let state = self.auth_state();
        let mut base = RoomSenderProfile {
            user_id: state.user_id,
            nickname: state.nickname,
            avatar: state.avatar,
            ..Default::default()
        };
        let Ok(content) = self.user_reload().await else {
            return base;
        };
        let user = user_object(&content);
        base.level = first_number(&user, &["level"])
            .parse::<i64>()
            .unwrap_or_default();
        base.role_id = first_number(&user, &["roleId"])
            .parse::<i64>()
            .unwrap_or_default();
        base.vip = user.get("vip") == Some(&Value::Bool(true));
        base.pf_url = first_string(&user, &["pfUrl"]);
        base.team_logo = first_string(&user, &["teamLogo"]);
        base.badge = user
            .get("badge")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(loose_number_text).collect())
            .unwrap_or_default();
        if let Ok(mut guard) = self.sender_profile.lock() {
            *guard = Some(base.clone());
        }
        base
    }
}

/// `bigSmallInfo` → 账号列表：主号在前、小号在后，去重；当前账号不在表里时补一行。
fn build_account_list(content: &Value, state: &PocketAuthState) -> PocketAccountList {
    let info = content
        .get("bigSmallInfo")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut rows: Vec<(&Value, bool)> = Vec::new();
    if let Some(primary) = info.get("bigUserInfo").filter(|value| value.is_object()) {
        rows.push((primary, true));
    }
    if let Some(small) = info.get("smallUserInfo").and_then(Value::as_array) {
        for item in small.iter().filter(|item| item.is_object()) {
            rows.push((item, false));
        }
    }
    let mut accounts: Vec<PocketLinkedAccount> = Vec::new();
    for (row, is_primary) in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let user_id = first_string(object, &["userId", "id"]);
        if user_id.is_empty() || accounts.iter().any(|item| item.user_id == user_id) {
            continue;
        }
        accounts.push(PocketLinkedAccount {
            user_id,
            nickname: first_string(object, &["nickname", "nickName", "userName"]),
            avatar: first_string(object, &["avatar", "userAvatar"]),
            is_primary,
        });
    }
    let active_user_id = state.user_id.clone();
    if !active_user_id.is_empty() && !accounts.iter().any(|item| item.user_id == active_user_id) {
        accounts.push(PocketLinkedAccount {
            user_id: active_user_id.clone(),
            nickname: state.nickname.clone(),
            avatar: state.avatar.clone(),
            // 没有主号信息时（单号账号）当前账号就当主号。
            is_primary: !accounts.iter().any(|item| item.is_primary),
        });
    }
    PocketAccountList {
        active_user_id,
        accounts,
    }
}

// ===== 回包与字段解析 =====

#[derive(Deserialize, Default, Clone)]
pub struct Envelope {
    #[serde(default)]
    pub status: Option<i64>,
    #[serde(default)]
    pub success: Option<bool>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub content: Option<Value>,
}

impl Envelope {
    /// v2 信封只有 status，旧接口才有 success；`status=200` 且显式 `success=false` 才算失败。
    pub(crate) fn is_ok(&self) -> bool {
        self.status == Some(200) && self.success != Some(false)
    }

    pub fn message_or(&self, fallback: &str) -> String {
        match self.message.as_deref() {
            Some(message) if !message.trim().is_empty() => message.to_string(),
            _ => fallback.to_string(),
        }
    }
}

#[derive(Default, Clone)]
struct PocketUserInfo {
    nickname: String,
    avatar: String,
    user_id: String,
}

#[derive(Default)]
struct Money {
    money_pay: f64,
    money_free: f64,
    money_total: f64,
}

fn pick_user_info(content: Option<&Value>) -> PocketUserInfo {
    let content = content.cloned().unwrap_or_else(|| json!({}));
    let user = user_object(&content);
    PocketUserInfo {
        nickname: first_string(&user, &["nickname", "nickName", "userName"]),
        avatar: first_string(&user, &["avatar", "userAvatar"]),
        user_id: first_string(&user, &["userId", "id"]),
    }
    .normalized()
}

impl PocketUserInfo {
    fn normalized(mut self) -> Self {
        self.nickname = self.nickname.trim().to_string();
        self.avatar = self.avatar.trim().to_string();
        self.user_id = self.user_id.trim().to_string();
        self
    }
}

fn user_object(content: &Value) -> Map<String, Value> {
    for key in ["userInfo", "user"] {
        if let Some(object) = content.get(key).and_then(Value::as_object) {
            return object.clone();
        }
    }
    content.as_object().cloned().unwrap_or_default()
}

/// JS `Number(...)` 同口径的宽松数字取值：数字直取、字符串（含空白）trim 后原样返回，
/// 其余（对象 / 数组 / 布尔 / null）当空。
fn loose_number_text(value: &Value) -> String {
    match value {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.trim().to_string(),
        _ => String::new(),
    }
}

fn first_string(object: &Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        match object.get(*key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return text.trim().to_string(),
            Some(Value::Number(number)) => return number.to_string(),
            _ => {}
        }
    }
    String::new()
}

fn pick_number(object: &Map<String, Value>, keys: &[&str]) -> String {
    first_string(object, keys)
}

/// 服务端数字字段有时是字符串：统一取 i64（布尔 true 视作 1）。
fn optional_int(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        Value::Bool(flag) => Some(i64::from(*flag)),
        _ => None,
    }
}

struct SocialStats {
    fans: String,
    likes: String,
    signature: String,
}

fn pick_social_stats(object: &Map<String, Value>) -> SocialStats {
    SocialStats {
        fans: first_number(object, &["fansNum", "fansTimes", "fans", "follower"]),
        likes: first_number(
            object,
            &["likeCount", "bePraisedTimes", "praisedTimes", "likesNum"],
        ),
        signature: first_string(
            object,
            &["signature", "autograph", "introduce", "description"],
        ),
    }
}

fn first_number(object: &Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        let Some(value) = object.get(*key) else {
            continue;
        };
        let parsed = match value {
            Value::Number(number) => number.as_f64(),
            Value::String(text) => text.trim().parse::<f64>().ok(),
            _ => None,
        };
        if let Some(number) = parsed
            && number.is_finite()
        {
            return trim_number(number);
        }
    }
    String::new()
}

fn trim_number(number: f64) -> String {
    if number.fract() == 0.0 && number.abs() < 1e15 {
        format!("{}", number as i64)
    } else {
        format!("{number}")
    }
}

fn pick_money(content: Option<&Value>) -> Money {
    let content = content.cloned().unwrap_or_else(|| json!({}));
    let money_pay = non_negative(&content, "moneyPay");
    let money_free = non_negative(&content, "moneyFree");
    let total = non_negative(&content, "moneyTotal");
    Money {
        money_pay,
        money_free,
        money_total: if total > 0.0 {
            total
        } else {
            money_pay + money_free
        },
    }
}

fn non_negative(content: &Value, key: &str) -> f64 {
    let parsed = match content.get(key) {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => text.trim().parse::<f64>().ok(),
        _ => None,
    };
    match parsed {
        Some(number) if number.is_finite() && number >= 0.0 => number,
        _ => 0.0,
    }
}

// ===== 凭证文件读写 =====

fn read_auth(dir: &Path) -> Option<StoredAuth> {
    let path = dir.join(AUTH_FILE_NAME);
    let text = fs::read_to_string(&path).ok()?;
    match serde_json::from_str::<StoredAuth>(&text) {
        Ok(stored) => Some(stored),
        Err(err) => {
            eprintln!("[pocket] 凭证文件解析失败（按未登录处理）: {err}");
            None
        }
    }
}

/// 原子写：tmp + fsync + rename；Unix 上文件权限固定 0600（token 可能明文）。
fn write_auth(path: &Path, stored: &StoredAuth) -> Result<(), String> {
    let serialized =
        serde_json::to_string(stored).map_err(|err| format!("凭证序列化失败: {err}"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建数据目录失败: {err}"))?;
    }
    let tmp = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(serialized.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入登录凭证失败: {err}"));
    }
    Ok(())
}

// ===== 小工具 =====

fn normalize_area(area: &str) -> String {
    let trimmed = area.trim().trim_start_matches('+');
    if trimmed.is_empty() {
        "86".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_valid_mobile(mobile: &str, area: &str) -> bool {
    if area == "86" {
        mobile.len() == 11 && mobile.chars().all(|c| c.is_ascii_digit())
    } else {
        let len = mobile.chars().count();
        (4..=15).contains(&len) && mobile.chars().all(|c| c.is_ascii_digit())
    }
}

fn mask_mobile(mobile: &str, area: &str) -> String {
    let area = normalize_area(area);
    if area != "86" {
        if mobile.chars().count() < 5 {
            return String::new();
        }
        let prefix: String = mobile.chars().take(2).collect();
        let suffix: String = mobile
            .chars()
            .rev()
            .take(2)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return format!("+{area} {prefix}****{suffix}");
    }
    if mobile.chars().count() < 7 {
        return String::new();
    }
    let prefix: String = mobile.chars().take(3).collect();
    let suffix: String = mobile
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{prefix}****{suffix}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    struct FailingVault;

    impl TokenVault for FailingVault {
        fn save(&self, _: &str) -> Result<(), String> {
            Err("no keyring".to_string())
        }
        fn load(&self) -> Result<Option<String>, String> {
            Err("no keyring".to_string())
        }
        fn delete(&self) -> Result<(), String> {
            Ok(())
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("d48-pocket-{tag}-{unique}"))
    }

    /// 构造并**同步**装载钥匙串（生产里由后台线程调用）。
    fn account(dir: &Path, vault: Box<dyn TokenVault>) -> Arc<PocketAccount> {
        let account = Arc::new(PocketAccount::load(
            dir.to_path_buf(),
            "0123456789abcdef".to_string(),
            reqwest::Client::new(),
            vault,
        ));
        account.unlock_vault();
        account
    }

    fn info() -> PocketUserInfo {
        PocketUserInfo {
            nickname: "测试".to_string(),
            avatar: "https://example.com/a.png".to_string(),
            user_id: "42".to_string(),
        }
    }

    #[test]
    fn auth_roundtrips_and_masks_mobile() {
        let dir = temp_dir("roundtrip");
        let pocket = account(&dir, Box::new(MemoryVault::default()));
        assert!(!pocket.auth_state().logged_in);
        pocket
            .save_auth("13912345678", "token-1", &info(), "86", "pocket48", None)
            .unwrap();
        let state = pocket.auth_state();
        assert!(state.logged_in);
        assert_eq!(state.mobile_masked, "139****5678");
        assert_eq!(state.nickname, "测试");
        assert_eq!(state.user_id, "42");
        assert!(!state.plain_fallback);

        // 重新加载：token 来自（内存）钥匙串，而不是凭证文件。
        let reloaded = account(&dir, Box::new(MemoryVault::default()));
        assert!(
            !reloaded.auth_state().logged_in,
            "新钥匙串实例读不到旧 token"
        );
    }

    #[test]
    fn plain_fallback_when_keyring_is_unavailable() {
        let dir = temp_dir("fallback");
        let pocket = account(&dir, Box::new(FailingVault));
        // 旧凭证写着 seine48：落盘可以带旧值，但读回来一律是 pocket48
        pocket
            .save_auth("13912345678", "token-2", &info(), "86", "pocket48", None)
            .unwrap();
        let state = pocket.auth_state();
        assert!(state.logged_in);
        assert!(state.plain_fallback);
        assert_eq!(state.client_profile, "pocket48");

        let text = fs::read_to_string(dir.join(AUTH_FILE_NAME)).unwrap();
        assert!(text.contains("token-2"), "钥匙串不可用时应降级明文");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(AUTH_FILE_NAME))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // 明文回退可以从磁盘恢复登录态。
        let reloaded = account(&dir, Box::new(FailingVault));
        assert!(reloaded.auth_state().logged_in);
        assert_eq!(reloaded.token().as_deref(), Some("token-2"));
    }

    /// 记录写入的假钥匙串：用于验证「明文 token 迁回钥匙串」。
    struct RecordingVault {
        saved: Mutex<Option<String>>,
    }

    impl RecordingVault {
        fn new() -> Self {
            Self {
                saved: Mutex::new(None),
            }
        }
    }

    impl TokenVault for RecordingVault {
        fn save(&self, token: &str) -> Result<(), String> {
            *self.saved.lock().unwrap() = Some(token.to_string());
            Ok(())
        }
        fn load(&self) -> Result<Option<String>, String> {
            Ok(self.saved.lock().unwrap().clone())
        }
        fn delete(&self) -> Result<(), String> {
            *self.saved.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn plaintext_token_is_migrated_back_to_keyring() {
        let dir = temp_dir("migrate-plain");
        // 造一份「明文 token」的凭证文件（模拟上一版留下的状态）
        let stored = StoredAuth {
            mobile: "13912345678".to_string(),
            area: "86".to_string(),
            client_profile: "pocket48".to_string(),
            token_plain: "legacy-plain-token".to_string(),
            nickname: "海市".to_string(),
            avatar: String::new(),
            user_id: "42".to_string(),
            saved_at: 1,
            post_key: String::new(),
            post_key_version: String::new(),
        };
        write_auth(&dir.join(AUTH_FILE_NAME), &stored).unwrap();

        let pocket = account(&dir, Box::new(RecordingVault::new()));
        // 加载时应当把明文迁回钥匙串，并清空文件里的 tokenPlain
        assert!(pocket.auth_state().logged_in);
        let text = fs::read_to_string(dir.join(AUTH_FILE_NAME)).unwrap();
        assert!(
            !text.contains("legacy-plain-token"),
            "迁移后文件不该再有明文 token"
        );
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["tokenPlain"], "");

        // 迁移失败（钥匙串不可用）时继续用明文，不能让用户掉登录
        let dir2 = temp_dir("migrate-fail");
        write_auth(&dir2.join(AUTH_FILE_NAME), &stored).unwrap();
        let fallback = account(&dir2, Box::new(FailingVault));
        assert!(fallback.auth_state().logged_in);
        assert!(fallback.auth_state().plain_fallback);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    /// 回归：钥匙串读取可能阻塞数十秒，所以启动时只做同步构造，装载放到后台。
    /// 装载前必须「不登录」但「不是已装载」，否则未读检测会把刚启动的账号当成登出清空。
    #[test]
    fn vault_is_read_during_construction() {
        // 启动时序：钥匙串在 `PocketAccount::load` 里同步读完（用户授权就发生在这一步），
        // 之后主窗才显示。这里固定「构造完成即已装载」，防止又退回后台延时读取。
        let dir = temp_dir("eager-vault");
        let stored = StoredAuth {
            mobile: "13912345678".to_string(),
            area: "86".to_string(),
            client_profile: "pocket48".to_string(),
            token_plain: String::new(),
            nickname: "海市".to_string(),
            avatar: String::new(),
            user_id: "42".to_string(),
            saved_at: 1,
            post_key: String::new(),
            post_key_version: String::new(),
        };
        write_auth(&dir.join(AUTH_FILE_NAME), &stored).unwrap();

        let pocket = PocketAccount::load(
            dir.clone(),
            "0123456789abcdef".to_string(),
            reqwest::Client::new(),
            Box::new(MemoryVault::default()),
        );
        assert!(pocket.is_loaded(), "构造完成就应该读完钥匙串");
        // 凭证文件里没有明文 token，新钥匙串实例读不到 → 未登录
        assert!(!pocket.authorized());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn logout_clears_file_and_memory() {
        let dir = temp_dir("logout");
        let pocket = account(&dir, Box::new(MemoryVault::default()));
        pocket
            .save_auth("13912345678", "token-3", &info(), "86", "pocket48", None)
            .unwrap();
        assert!(dir.join(AUTH_FILE_NAME).exists());
        pocket.logout().unwrap();
        assert!(!dir.join(AUTH_FILE_NAME).exists());
        assert!(!pocket.auth_state().logged_in);
        assert!(pocket.token().is_none());
    }

    #[test]
    fn post_key_roundtrips_through_auth_file() {
        struct ClearPostKey;
        impl Drop for ClearPostKey {
            fn drop(&mut self) {
                crate::identity::clear_post_key();
            }
        }
        let _guard = ClearPostKey;

        let dir = temp_dir("post-key");
        let pocket = account(&dir, Box::new(MemoryVault::default()));
        pocket
            .save_auth("13912345678", "token-5", &info(), "86", "pocket48", None)
            .unwrap();
        assert!(crate::identity::update_post_key("dynamic-key|2024010101"));
        pocket.persist_post_key();

        let stored = read_auth(&dir).expect("凭证文件应存在");
        assert_eq!(stored.post_key, "dynamic-key");
        assert_eq!(stored.post_key_version, "2024010101");

        // 重新装载凭证时应把动态密钥恢复到进程内
        crate::identity::clear_post_key();
        let _reloaded = account(&dir, Box::new(MemoryVault::default()));
        assert_eq!(
            crate::identity::current_pa_key(),
            ("dynamic-key".to_string(), "2024010101".to_string())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn expire_clears_credentials() {
        let dir = temp_dir("expire");
        let pocket = account(&dir, Box::new(MemoryVault::default()));
        pocket
            .save_auth("13912345678", "token-4", &info(), "86", "pocket48", None)
            .unwrap();
        pocket.expire();
        assert!(!dir.join(AUTH_FILE_NAME).exists());
        assert!(!pocket.auth_state().logged_in);
    }

    #[test]
    fn identity_headers_are_pocket48_only() {
        let headers = crate::identity::identity_headers("0123456789abcdef");
        assert_eq!(
            headers.len(),
            5,
            "只剩 content-type / ua / appinfo / lang / pa"
        );
        assert!(
            headers
                .iter()
                .any(|(_, value)| value.contains("PocketFans201807/7.1.44_26092001"))
        );
        assert!(
            !headers
                .iter()
                .any(|(name, _)| *name == "x-custom-device-type")
        );
    }

    #[test]
    fn loose_number_text_matches_js_number() {
        // 实测 getLiveOne 的 roomId 是字符串："16285946319"；as_i64() 会拿到 None
        assert_eq!(loose_number_text(&json!("16285946319")), "16285946319");
        assert_eq!(loose_number_text(&json!("  16285946319  ")), "16285946319");
        assert_eq!(loose_number_text(&json!(16285946319i64)), "16285946319");
        assert_eq!(loose_number_text(&json!(0)), "0");
        // 非数值一律当空（不要拼出 "null" / "[object Object]" 去连聊天室）
        assert_eq!(loose_number_text(&json!(null)), "");
        assert_eq!(loose_number_text(&json!({})), "");
        assert_eq!(loose_number_text(&json!([])), "");
    }

    #[test]
    fn mobile_validation_and_area_mask() {
        assert!(is_valid_mobile("13912345678", "86"));
        assert!(!is_valid_mobile("1391234567", "86"));
        assert!(is_valid_mobile("123456", "852"));
        assert_eq!(mask_mobile("13912345678", "86"), "139****5678");
        assert_eq!(mask_mobile("123456789", "852"), "+852 12****89");
        assert_eq!(normalize_area("+852"), "852");
        assert_eq!(normalize_area(""), "86");
    }
}
