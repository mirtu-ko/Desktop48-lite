//! 数据目录里的口袋48账号会话：多账号持久化、资料合并与账号派生。
//!
//! token 优先保存在系统钥匙串；系统钥匙串不可用时降级到数据目录私有文件（0600），
//! 并仅把降级状态（`plain_fallback`）暴露给界面。token 绝不进入任何对外 DTO。
//! 旧版单账号文件 `pocket-session.json` 会在首次加载时迁移进 `pocket48-accounts.json`。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::vault::{KEYRING_SERVICE, KeyringVault, SecretVault};
use crate::fsutil::atomic_temp_path;
use crate::identity;
use crate::pocket_auth::{PocketProfile, mask_mobile};
use crate::room_send::RoomSenderProfile;

const SESSION_FILE: &str = "pocket-session.json";
const ACCOUNTS_FILE: &str = "pocket48-accounts.json";

/// 持久化的登录会话（字段与旧版预览文件兼容，同时作为多账号条目的凭证资料）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StoredSession {
    pub token: String,
    pub mobile: String,
    pub area: String,
    pub profile: String,
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    pub saved_at_ms: i64,
    /// 已通过 `user/info/reload` 取得完整发送者资料。
    pub sender_profile_loaded: bool,
    pub level: i64,
    pub role_id: i64,
    pub vip: bool,
    pub pf_url: String,
    pub team_logo: String,
    pub badge: Vec<String>,
    /// 服务端最近一次下发的 `klbrsk` 密钥 / 版本。
    pub post_key: String,
    pub post_key_version: String,
}

/// 多账号文件中的单条账号：稳定条目 id / 最近使用时间 / 失效标记 + 凭证资料。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredAccount {
    id: String,
    last_used_at: i64,
    /// token 已失效，仅保留资料
    expired: bool,
    /// 凭证里应有一条该账号的 token
    has_token: bool,
    #[serde(flatten)]
    auth: StoredSession,
}

/// 多账号文件：`activeId = null` 表示游客态；账号条目保留。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct AccountsFile {
    version: u32,
    active_id: Option<String>,
    accounts: Vec<StoredAccount>,
}

/// 供设置页多账号列表展示的脱敏条目（不含 token）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountEntry {
    pub id: String,
    pub nickname: String,
    pub avatar: String,
    pub user_id: String,
    pub mobile_masked: String,
    /// true = 平台无加密能力，该账号 token 以明文落盘
    pub plain_fallback: bool,
    /// true = token 已失效，仅保留资料，点击需重新登录
    pub expired: bool,
    pub last_used_at: i64,
    /// 当前激活账号
    pub active: bool,
}

/// 账号会话的内存状态 + 落盘。
pub struct AccountStore {
    data_dir: PathBuf,
    active_id: String,
    accounts: Vec<StoredAccount>,
    session: Option<StoredSession>,
    verified: bool,
    vault: Arc<dyn SecretVault>,
}

impl AccountStore {
    /// 从数据目录恢复账号（未向服务器校验），凭证使用系统钥匙串。
    pub fn load(data_dir: &Path) -> Self {
        Self::load_with_vault(data_dir, Arc::new(KeyringVault::new(KEYRING_SERVICE)))
    }

    /// 使用指定凭证存储恢复账号（测试注入内存 / 失败实现，避免触碰真实钥匙串）。
    pub fn load_with_vault(data_dir: &Path, vault: Arc<dyn SecretVault>) -> Self {
        let mut store = Self {
            data_dir: data_dir.to_path_buf(),
            active_id: String::new(),
            accounts: Vec::new(),
            session: None,
            verified: false,
            vault,
        };
        store.restore();
        store
    }

    fn restore(&mut self) {
        let mut persist_needed = false;
        let mut active_token: Option<String> = None;
        if let Some(file) = read_accounts_file(&self.data_dir) {
            self.accounts = file
                .accounts
                .into_iter()
                .filter(|account| !account.id.trim().is_empty())
                .collect();
            self.active_id = file.active_id.unwrap_or_default().trim().to_string();
            if let Some(index) = self
                .accounts
                .iter()
                .position(|account| !self.active_id.is_empty() && account.id == self.active_id)
            {
                let id = self.accounts[index].id.clone();
                if self.accounts[index].expired {
                    // 失效账号仅保留资料。
                } else if !self.accounts[index].auth.token.trim().is_empty() {
                    // 历史明文 token：先尝试迁入钥匙串，成功后才清掉明文；失败继续使用明文。
                    let plain = self.accounts[index].auth.token.clone();
                    match self.vault.save(&id, &plain) {
                        Ok(()) => {
                            self.accounts[index].auth.token.clear();
                            self.accounts[index].has_token = true;
                            self.accounts[index].expired = false;
                            active_token = Some(plain);
                            persist_needed = true;
                        }
                        Err(error) => {
                            crate::app_log_line!(
                                "[desktop48] 明文 token 迁回系统钥匙串失败，继续使用明文：{error}"
                            );
                            self.accounts[index].has_token = true;
                            active_token = Some(plain);
                        }
                    }
                } else if self.accounts[index].has_token {
                    match self.vault.load(&id) {
                        Ok(Some(token)) if !token.trim().is_empty() => {
                            active_token = Some(token);
                        }
                        Ok(_) => {
                            // 钥匙串里确实没有这条凭证：账号标记失效，但保留资料。
                            crate::app_log_line!("[desktop48] 系统钥匙串缺少当前账号凭证");
                            self.accounts[index].expired = true;
                            self.accounts[index].has_token = false;
                            persist_needed = true;
                        }
                        Err(error) => {
                            // 钥匙串被锁 / 未授权可能只是临时状态，不改写账号文件。
                            crate::app_log_line!(
                                "[desktop48] 读取系统钥匙串失败（按未登录处理）：{error}"
                            );
                        }
                    }
                }
            }
        } else if let Some(session) = load_session(&self.data_dir) {
            // 旧版单会话文件：迁入多账号文件并删除旧文件。
            let id = new_account_id();
            let token = session.token.clone();
            let has_token = !token.trim().is_empty();
            let mut auth = session;
            let mut stored_in_vault = false;
            if has_token {
                match self.vault.save(&id, &token) {
                    Ok(()) => {
                        auth.token.clear();
                        stored_in_vault = true;
                    }
                    Err(error) => {
                        crate::app_log_line!(
                            "[desktop48] 旧版明文 token 迁回系统钥匙串失败，继续使用明文：{error}"
                        );
                    }
                }
            }
            let account = StoredAccount {
                id: id.clone(),
                last_used_at: auth.saved_at_ms,
                expired: !has_token,
                has_token,
                auth,
            };
            self.accounts = vec![account];
            self.active_id = if has_token { id.clone() } else { String::new() };
            match persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts) {
                Ok(()) => clear_session(&self.data_dir),
                Err(error) => {
                    crate::app_log_line!("[desktop48] 旧版单会话迁移写盘失败，保留旧文件：{error}");
                    if stored_in_vault {
                        let _ = self.vault.delete(&id);
                    }
                }
            }
            if has_token {
                active_token = Some(token);
            }
        }
        if let Some(token) = active_token {
            if let Some(account) = self
                .accounts
                .iter()
                .find(|account| !self.active_id.is_empty() && account.id == self.active_id)
            {
                let mut session = account.auth.clone();
                session.token = token;
                self.session = Some(session);
            } else {
                self.active_id.clear();
                self.session = None;
            }
        } else {
            self.active_id.clear();
            self.session = None;
        }
        if persist_needed
            && let Err(error) =
                persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)
        {
            crate::app_log_line!("[desktop48] 启动回写账号文件失败：{error}");
        }
        self.verified = false;
    }

    pub fn verified(&self) -> bool {
        self.verified
    }

    pub fn session(&self) -> Option<&StoredSession> {
        self.session.as_ref()
    }

    pub fn active_id(&self) -> Option<String> {
        (!self.active_id.is_empty()).then(|| self.active_id.clone())
    }

    /// 当前激活账号是否因系统钥匙串不可用而把 token 以明文落盘。
    pub fn plain_fallback(&self) -> bool {
        self.session.is_some()
            && self
                .accounts
                .iter()
                .find(|account| !self.active_id.is_empty() && account.id == self.active_id)
                .is_some_and(|account| !account.auth.token.trim().is_empty())
    }

    /// 当前可用 token；未登录时返回统一的错误文案。
    pub fn token(&self) -> Result<String, String> {
        self.session
            .as_ref()
            .map(|session| session.token.clone())
            .ok_or_else(|| "请先登录 Pocket 账号".to_string())
    }

    /// 已保存账号列表（脱敏，供多账号切换弹窗使用）。
    pub fn list_accounts(&self) -> Vec<AccountEntry> {
        self.accounts
            .iter()
            .map(|account| AccountEntry {
                id: account.id.clone(),
                nickname: account.auth.nickname.clone(),
                avatar: account.auth.avatar.clone(),
                user_id: account.auth.user_id.clone(),
                mobile_masked: mask_mobile(&account.auth.mobile, &account.auth.area),
                plain_fallback: !account.auth.token.trim().is_empty(),
                expired: account.expired
                    || (!account.has_token && account.auth.token.trim().is_empty()),
                last_used_at: if account.last_used_at > 0 {
                    account.last_used_at
                } else {
                    account.auth.saved_at_ms
                },
                active: !self.active_id.is_empty() && account.id == self.active_id,
            })
            .collect()
    }

    /// 记录一次成功登录：先尝试写入钥匙串，再落盘，最后更新内存。
    pub fn set_login(&mut self, session: StoredSession) -> Result<(), String> {
        let mut session = session;
        let matching = self.accounts.iter().position(|account| {
            !session.user_id.trim().is_empty() && account.auth.user_id == session.user_id
        });
        if let Some(index) = matching
            && session.post_key.trim().is_empty()
            && !self.accounts[index].auth.post_key.trim().is_empty()
        {
            session.post_key = self.accounts[index].auth.post_key.clone();
            session.post_key_version = self.accounts[index].auth.post_key_version.clone();
        }
        let target_id = match matching {
            Some(index) => self.accounts[index].id.clone(),
            None => new_account_id(),
        };
        let nonempty_token = !session.token.trim().is_empty();
        let mut disk_auth = session.clone();
        let mut stored_in_vault = false;
        if nonempty_token {
            match self.vault.save(&target_id, &session.token) {
                Ok(()) => {
                    disk_auth.token.clear();
                    stored_in_vault = true;
                }
                Err(error) => {
                    crate::app_log_line!(
                        "[desktop48] 登录 token 写入系统钥匙串失败，降级为明文保存：{error}"
                    );
                    let _ = self.vault.delete(&target_id);
                }
            }
        }
        let target = match matching {
            Some(index) => {
                let existing = &mut self.accounts[index];
                existing.auth = disk_auth;
                existing.expired = false;
                existing.has_token = nonempty_token;
                existing.last_used_at = now_ms();
                index
            }
            None => {
                self.accounts.push(StoredAccount {
                    id: target_id.clone(),
                    last_used_at: now_ms(),
                    expired: false,
                    has_token: nonempty_token,
                    auth: disk_auth,
                });
                self.accounts.len() - 1
            }
        };
        let previous_active = self.active_id.clone();
        self.active_id = self.accounts[target].id.clone();
        if let Err(error) = persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts) {
            if stored_in_vault {
                let _ = self.vault.delete(&target_id);
            }
            self.active_id = previous_active;
            return Err(error);
        }
        self.session = Some(session);
        self.verified = true;
        restore_identity_keys(&self.accounts[target].auth);
        Ok(())
    }

    /// 用服务器返回的资料刷新指定会话并落盘，返回更新后的会话。
    pub fn apply_refresh(
        &mut self,
        existing: &StoredSession,
        profile: &PocketProfile,
    ) -> Result<StoredSession, String> {
        let mut next = existing.clone();
        apply_profile(&mut next, profile);
        self.write_active_session(&next)?;
        Ok(next)
    }

    /// 发送前补齐发送者资料：仅当当前会话 token 仍等于 `token` 时更新并落盘。
    /// 返回更新后的会话；`user_id` 仍为空时报错。
    pub fn apply_sender_profile(
        &mut self,
        token: &str,
        profile: &PocketProfile,
    ) -> Result<StoredSession, String> {
        let Some(current) = self.session.as_ref() else {
            return Err("登录状态已变更，请重新连接实时后再发送".to_string());
        };
        if current.token != token {
            return Err("登录状态已变更，请重新连接实时后再发送".to_string());
        }
        let mut next = current.clone();
        apply_profile(&mut next, profile);
        if next.user_id.trim().is_empty() {
            return Err("账号资料缺少用户 ID，无法发送房间消息".to_string());
        }
        next.sender_profile_loaded = true;
        self.write_active_session(&next)?;
        Ok(next)
    }

    fn write_active_session(&mut self, next: &StoredSession) -> Result<(), String> {
        let active_id = self.active_id.clone();
        let previous_token = self
            .session
            .as_ref()
            .map(|session| session.token.clone())
            .unwrap_or_default();
        if !active_id.is_empty()
            && let Some(index) = self
                .accounts
                .iter()
                .position(|account| account.id == active_id)
        {
            let plain_fallback = !self.accounts[index].auth.token.trim().is_empty();
            let mut disk_auth = next.clone();
            if !plain_fallback {
                if !next.token.trim().is_empty() && next.token != previous_token {
                    match self.vault.save(&active_id, &next.token) {
                        Ok(()) => disk_auth.token.clear(),
                        Err(error) => {
                            crate::app_log_line!(
                                "[desktop48] 更新系统钥匙串 token 失败，降级为明文保存：{error}"
                            );
                            let _ = self.vault.delete(&active_id);
                        }
                    }
                } else {
                    // 钥匙串已持有该 token，资料刷新时不要把 token 写回账号文件。
                    disk_auth.token.clear();
                }
            }
            self.accounts[index].auth = disk_auth;
        }
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        self.session = Some(next.clone());
        self.verified = true;
        Ok(())
    }

    /// 把 `klbrsk` 动态密钥变化回写到当前激活条目。
    pub fn sync_post_key(&mut self) -> Result<(), String> {
        if self.active_id.is_empty() {
            return Ok(());
        }
        let (key, version) = identity::current_pa_key();
        let Some(index) = self
            .accounts
            .iter()
            .position(|account| account.id == self.active_id)
        else {
            return Ok(());
        };
        let account = &mut self.accounts[index];
        if account.auth.post_key == key && account.auth.post_key_version == version {
            return Ok(());
        }
        account.auth.post_key = key;
        account.auth.post_key_version = version;
        if let Some(session) = self.session.as_mut() {
            session.post_key = account.auth.post_key.clone();
            session.post_key_version = account.auth.post_key_version.clone();
        }
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)
    }

    /// 统一清理会话（内存 + 凭证文件 + 钥匙串条目），用于退出登录或服务器拒绝会话。
    pub fn clear(&mut self) {
        let account_ids: Vec<String> = self
            .accounts
            .iter()
            .map(|account| account.id.clone())
            .collect();
        if !self.data_dir.as_os_str().is_empty() {
            clear_session(&self.data_dir);
            clear_accounts_file(&self.data_dir);
        }
        self.accounts.clear();
        self.active_id.clear();
        self.session = None;
        self.verified = false;
        for id in account_ids {
            self.delete_vault_entry(&id);
        }
    }

    fn delete_vault_entry(&self, id: &str) {
        if id.trim().is_empty() {
            return;
        }
        if let Err(error) = self.vault.delete(id) {
            crate::app_log_line!("[desktop48] 删除系统钥匙串条目失败：{error}");
        }
    }

    /// 切换到另一个已保存账号（未失效才可切换）。
    pub fn switch_account(&mut self, id: &str) -> Result<(), String> {
        let id = id.trim();
        let Some(index) = self.accounts.iter().position(|account| account.id == id) else {
            return Err("该账号不存在或已被移除".to_string());
        };
        let account_id = self.accounts[index].id.clone();
        let plain_token = self.accounts[index].auth.token.clone();
        let has_plain = !plain_token.trim().is_empty();
        if self.accounts[index].expired || (!self.accounts[index].has_token && !has_plain) {
            return Err("该账号登录已失效，请重新登录".to_string());
        }
        let mut auth = self.accounts[index].auth.clone();
        if has_plain {
            // 明文账号在钥匙串恢复可用时顺手迁回钥匙串。
            if self.vault.save(&account_id, &plain_token).is_ok() {
                auth.token.clear();
                self.accounts[index].auth.token.clear();
                self.accounts[index].has_token = true;
                self.accounts[index].expired = false;
            }
        } else {
            match self.vault.load(&account_id) {
                Ok(Some(token)) if !token.trim().is_empty() => {
                    auth.token = token;
                }
                Ok(_) => {
                    self.accounts[index].expired = true;
                    self.accounts[index].has_token = false;
                    let _ = persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts);
                    return Err("该账号登录已失效，请重新登录".to_string());
                }
                Err(error) => {
                    return Err(format!("读取系统钥匙串失败，无法切换账号：{error}"));
                }
            }
        }
        self.accounts[index].last_used_at = now_ms();
        self.active_id = account_id;
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        self.session = Some(auth.clone());
        self.verified = true;
        restore_identity_keys(&auth);
        Ok(())
    }

    /// 切到游客模式：保留已保存账号，只清当前激活态。
    pub fn switch_to_guest(&mut self) -> Result<(), String> {
        self.active_id.clear();
        self.session = None;
        self.verified = false;
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        clear_identity_keys();
        Ok(())
    }

    /// 移除指定已保存账号；若移除的是当前账号则同时清会话。
    pub fn remove_account(&mut self, id: &str) -> Result<(), String> {
        let id = id.trim().to_string();
        let before = self.accounts.len();
        self.accounts.retain(|account| account.id != id);
        if self.accounts.len() == before {
            return Ok(());
        }
        if self.active_id == id {
            self.active_id.clear();
            self.session = None;
            self.verified = false;
            clear_identity_keys();
        }
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        self.delete_vault_entry(&id);
        Ok(())
    }

    /// 仅退出当前激活账号；其它已保存账号保留。
    pub fn logout_active(&mut self) -> Result<(), String> {
        let active = self.active_id.clone();
        if !active.is_empty() {
            self.accounts.retain(|account| account.id != active);
        }
        self.active_id.clear();
        self.session = None;
        self.verified = false;
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        self.delete_vault_entry(&active);
        clear_identity_keys();
        Ok(())
    }

    /// 把当前激活账号标记为失效（保留资料与其它账号），清 token。
    pub fn expire_active(&mut self) -> Result<(), String> {
        let active = self.active_id.clone();
        if !active.is_empty()
            && let Some(account) = self
                .accounts
                .iter_mut()
                .find(|account| account.id == active)
        {
            account.expired = true;
            account.has_token = false;
            account.auth.token.clear();
            account.auth.sender_profile_loaded = false;
        }
        self.active_id.clear();
        self.session = None;
        self.verified = false;
        persist_accounts_file(&self.data_dir, &self.active_id, &self.accounts)?;
        self.delete_vault_entry(&active);
        clear_identity_keys();
        Ok(())
    }

    /// 服务端换发新 token 后激活目标账号（同 userId 复用条目）。
    /// `expected_token` 非空时要求当前 token 未变，防止并发切号覆盖。
    pub fn adopt_session(
        &mut self,
        session: StoredSession,
        expected_token: Option<&str>,
    ) -> Result<(), String> {
        if let Some(expected) = expected_token
            && self.session.as_ref().map(|current| current.token.as_str()) != Some(expected)
        {
            return Err("登录状态已变更，请重试".to_string());
        }
        self.set_login(session)
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn clear_identity_keys() {
    identity::clear_post_key();
    identity::clear_im_key();
}

fn restore_identity_keys(auth: &StoredSession) {
    clear_identity_keys();
    if !auth.post_key.trim().is_empty() {
        identity::restore_post_key(&auth.post_key, &auth.post_key_version);
    }
}

/// 把服务器资料合并进会话（空字段不覆盖已有值）。
pub fn apply_profile(session: &mut StoredSession, profile: &PocketProfile) {
    if !profile.nickname.is_empty() {
        session.nickname = profile.nickname.clone();
    }
    if !profile.avatar.is_empty() {
        session.avatar = profile.avatar.clone();
    }
    if !profile.user_id.is_empty() {
        session.user_id = profile.user_id.clone();
    }
    if !profile.user_id.is_empty() || profile.level > 0 || profile.role_id > 0 {
        session.level = profile.level;
        session.role_id = profile.role_id;
        session.vip = profile.vip;
        session.pf_url = profile.pf_url.clone();
        session.team_logo = profile.team_logo.clone();
        session.badge = profile.badge.clone();
    }
    if !session.user_id.trim().is_empty()
        && (profile.level > 0
            || profile.role_id > 0
            || !profile.badge.is_empty()
            || session.sender_profile_loaded)
    {
        session.sender_profile_loaded = true;
    }
}

/// 会话 → 房间发送者资料。
pub fn sender_profile(session: &StoredSession) -> RoomSenderProfile {
    RoomSenderProfile {
        user_id: session.user_id.clone(),
        nickname: session.nickname.clone(),
        avatar: session.avatar.clone(),
        level: session.level,
        role_id: session.role_id,
        vip: session.vip,
        pf_url: session.pf_url.clone(),
        team_logo: session.team_logo.clone(),
        badge: session.badge.clone(),
    }
}

fn new_account_id() -> String {
    let bytes: [u8; 16] = rand::random();
    let mut value = bytes;
    value[6] = (value[6] & 0x0f) | 0x40;
    value[8] = (value[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        value[0],
        value[1],
        value[2],
        value[3],
        value[4],
        value[5],
        value[6],
        value[7],
        value[8],
        value[9],
        value[10],
        value[11],
        value[12],
        value[13],
        value[14],
        value[15]
    )
}

fn session_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SESSION_FILE)
}

fn accounts_path(data_dir: &Path) -> PathBuf {
    data_dir.join(ACCOUNTS_FILE)
}

fn load_session(data_dir: &Path) -> Option<StoredSession> {
    let raw = fs::read_to_string(session_path(data_dir)).ok()?;
    let session = serde_json::from_str::<StoredSession>(&raw).ok()?;
    if session.token.trim().is_empty() {
        None
    } else {
        Some(session)
    }
}

fn read_accounts_file(data_dir: &Path) -> Option<AccountsFile> {
    let raw = fs::read_to_string(accounts_path(data_dir)).ok()?;
    // 旧 Tauri 留下同名但结构不同的文件时不要误认作我们的账号表。
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("accounts")?.as_array()?;
    serde_json::from_value::<AccountsFile>(value).ok()
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temp = atomic_temp_path(path, "session");
    fs::write(&temp, bytes).map_err(|error| format!("写入登录会话失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temp, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("设置登录会话权限失败：{error}"))?;
    }
    fs::rename(&temp, path).map_err(|error| format!("落盘登录会话失败：{error}"))
}

fn persist_accounts_file(
    data_dir: &Path,
    active_id: &str,
    accounts: &[StoredAccount],
) -> Result<(), String> {
    if data_dir.as_os_str().is_empty() {
        return Ok(());
    }
    let path = accounts_path(data_dir);
    if accounts.is_empty() {
        clear_accounts_file(data_dir);
        return Ok(());
    }
    let file = AccountsFile {
        version: 1,
        active_id: (!active_id.trim().is_empty()).then(|| active_id.to_string()),
        accounts: accounts.to_vec(),
    };
    let bytes =
        serde_json::to_vec_pretty(&file).map_err(|error| format!("序列化账号列表失败：{error}"))?;
    write_private_atomic(&path, &bytes)
}

fn clear_accounts_file(data_dir: &Path) {
    let path = accounts_path(data_dir);
    if let Err(error) = fs::remove_file(&path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        crate::app_log_line!("[desktop48-preview] 清除账号文件失败：{error}");
    }
}

fn clear_session(data_dir: &Path) {
    let path = session_path(data_dir);
    if let Err(error) = fs::remove_file(&path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        crate::app_log_line!("[desktop48-preview] 清除预览登录会话失败：{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::vault::{FailingVault, MemoryVault};

    #[test]
    fn sender_profile_uses_full_pocket_user_snapshot() {
        let mut session = StoredSession {
            token: "token".to_string(),
            nickname: "旧昵称".to_string(),
            ..Default::default()
        };
        let legacy: StoredSession =
            serde_json::from_str(r#"{"token":"old","nickname":"n"}"#).unwrap();
        assert!(!legacy.sender_profile_loaded);

        let profile = PocketProfile {
            nickname: "新昵称".to_string(),
            avatar: "/avatar.jpg".to_string(),
            user_id: "186515495".to_string(),
            level: 1,
            role_id: 1,
            vip: true,
            pf_url: "https://pocket48.com/186515495".to_string(),
            team_logo: "/team.png".to_string(),
            badge: vec!["SNH48".to_string()],
        };
        apply_profile(&mut session, &profile);
        assert_eq!(session.user_id, "186515495");
        assert_eq!(session.level, 1);
        assert_eq!(session.role_id, 1);
        assert!(session.vip);
        assert_eq!(session.pf_url, profile.pf_url);
        assert_eq!(session.team_logo, "/team.png");
        assert_eq!(session.badge, vec!["SNH48".to_string()]);
        assert!(session.sender_profile_loaded);

        let sender = sender_profile(&session);
        assert_eq!(sender.user_id, "186515495");
        assert_eq!(sender.nickname, "新昵称");
        assert_eq!(sender.level, 1);
        assert_eq!(sender.role_id, 1);
        assert!(sender.vip);
        let ext = crate::room_send::build_sender_ext(&sender, "0");
        let ext: serde_json::Value = serde_json::from_str(&ext).unwrap();
        assert_eq!(ext["user"]["userId"], 186515495);
        assert_eq!(ext["user"]["roleId"], 1);

        let encoded = serde_json::to_string(&session).unwrap();
        let restored: StoredSession = serde_json::from_str(&encoded).unwrap();
        assert_eq!(sender_profile(&restored), sender);
    }

    #[test]
    fn multi_account_switches_and_keeps_other_accounts_on_logout() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let vault = Arc::new(MemoryVault::new());
        let mut store = AccountStore::load_with_vault(&dir, vault.clone());
        store
            .set_login(StoredSession {
                token: "token-a".into(),
                user_id: "1001".into(),
                nickname: "主号".into(),
                saved_at_ms: 10,
                ..Default::default()
            })
            .unwrap();
        store
            .set_login(StoredSession {
                token: "token-b".into(),
                user_id: "1002".into(),
                nickname: "小号".into(),
                saved_at_ms: 20,
                ..Default::default()
            })
            .unwrap();
        let accounts = store.list_accounts();
        assert_eq!(accounts.len(), 2);
        assert!(accounts.iter().all(|account| !account.plain_fallback));
        let first = accounts
            .iter()
            .find(|account| account.user_id == "1001")
            .cloned()
            .unwrap();
        let second = accounts
            .iter()
            .find(|account| account.user_id == "1002")
            .cloned()
            .unwrap();
        assert_eq!(vault.secret(&first.id).as_deref(), Some("token-a"));
        assert_eq!(vault.secret(&second.id).as_deref(), Some("token-b"));
        let raw = fs::read_to_string(dir.join(ACCOUNTS_FILE)).unwrap();
        assert!(!raw.contains("token-a"));
        assert!(!raw.contains("token-b"));

        store.switch_account(&first.id).unwrap();
        assert_eq!(store.token().unwrap(), "token-a");

        let reloaded = AccountStore::load_with_vault(&dir, vault.clone());
        assert_eq!(reloaded.token().unwrap(), "token-a");
        assert_eq!(reloaded.list_accounts().len(), 2);
        assert!(!reloaded.plain_fallback());

        let mut store = reloaded;
        store.logout_active().unwrap();
        assert!(store.session().is_none());
        assert!(!vault.contains(&first.id));
        let remaining = store.list_accounts();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].user_id, "1002");
        assert!(!remaining[0].active);

        store.switch_account(&remaining[0].id).unwrap();
        store.expire_active().unwrap();
        assert!(store.session().is_none());
        assert!(!vault.contains(&second.id));
        let expired = store.list_accounts();
        assert_eq!(expired.len(), 1);
        assert!(expired[0].expired);
        assert!(matches!(
            store.switch_account(&expired[0].id),
            Err(message) if message.contains("登录已失效")
        ));
        store.remove_account(&expired[0].id).unwrap();
        assert!(store.list_accounts().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_single_session_file() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(SESSION_FILE),
            r#"{"token":"legacy","mobile":"13800000000","area":"86","userId":"1001"}"#,
        )
        .unwrap();
        let vault = Arc::new(MemoryVault::new());
        let store = AccountStore::load_with_vault(&dir, vault.clone());
        assert_eq!(store.token().unwrap(), "legacy");
        assert_eq!(store.list_accounts().len(), 1);
        assert!(dir.join(ACCOUNTS_FILE).exists());
        assert!(!dir.join(SESSION_FILE).exists());
        let active_id = store.active_id().unwrap();
        assert_eq!(vault.secret(&active_id).as_deref(), Some("legacy"));
        let raw = fs::read_to_string(dir.join(ACCOUNTS_FILE)).unwrap();
        assert!(!raw.contains("legacy"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_plaintext_account_token_to_keyring() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let account = StoredAccount {
            id: "account-1".into(),
            last_used_at: 1,
            expired: false,
            has_token: true,
            auth: StoredSession {
                token: "plain-secret".into(),
                user_id: "1001".into(),
                ..Default::default()
            },
        };
        persist_accounts_file(&dir, "account-1", &[account]).unwrap();
        assert!(
            fs::read_to_string(dir.join(ACCOUNTS_FILE))
                .unwrap()
                .contains("plain-secret")
        );

        let vault = Arc::new(MemoryVault::new());
        let store = AccountStore::load_with_vault(&dir, vault.clone());
        assert_eq!(store.token().unwrap(), "plain-secret");
        assert_eq!(vault.secret("account-1").as_deref(), Some("plain-secret"));
        assert!(!store.plain_fallback());
        let entry = store.list_accounts().remove(0);
        assert!(!entry.plain_fallback);
        assert!(!entry.expired);
        let raw = fs::read_to_string(dir.join(ACCOUNTS_FILE)).unwrap();
        assert!(!raw.contains("plain-secret"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failing_vault_keeps_plaintext_fallback_and_reloads_it() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let vault = Arc::new(FailingVault);
        let mut store = AccountStore::load_with_vault(&dir, vault.clone());
        store
            .set_login(StoredSession {
                token: "fallback-secret".into(),
                user_id: "1001".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(store.plain_fallback());
        assert!(store.list_accounts()[0].plain_fallback);
        assert!(
            fs::read_to_string(dir.join(ACCOUNTS_FILE))
                .unwrap()
                .contains("fallback-secret")
        );

        let reloaded = AccountStore::load_with_vault(&dir, vault);
        assert_eq!(reloaded.token().unwrap(), "fallback-secret");
        assert!(reloaded.plain_fallback());
        assert!(reloaded.list_accounts()[0].plain_fallback);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_keyring_entry_marks_reloaded_account_expired() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let vault = Arc::new(MemoryVault::new());
        let mut store = AccountStore::load_with_vault(&dir, vault.clone());
        store
            .set_login(StoredSession {
                token: "token-a".into(),
                user_id: "1001".into(),
                ..Default::default()
            })
            .unwrap();
        let id = store.active_id().unwrap();
        vault.delete(&id).unwrap();

        let reloaded = AccountStore::load_with_vault(&dir, vault);
        assert!(reloaded.session().is_none());
        assert!(reloaded.active_id().is_none());
        let entry = reloaded.list_accounts().remove(0);
        assert!(entry.expired);
        assert!(!entry.active);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_rotation_updates_keyring_without_writing_plaintext() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let vault = Arc::new(MemoryVault::new());
        let mut store = AccountStore::load_with_vault(&dir, vault.clone());
        store
            .set_login(StoredSession {
                token: "token-a".into(),
                user_id: "1001".into(),
                ..Default::default()
            })
            .unwrap();
        let id = store.active_id().unwrap();
        let mut next = store.session().cloned().unwrap();
        next.token = "token-b".into();
        next.nickname = "新昵称".into();

        store.write_active_session(&next).unwrap();
        assert_eq!(store.token().unwrap(), "token-b");
        assert_eq!(vault.secret(&id).as_deref(), Some("token-b"));
        assert!(!store.plain_fallback());
        let raw = fs::read_to_string(dir.join(ACCOUNTS_FILE)).unwrap();
        assert!(!raw.contains("token-a"));
        assert!(!raw.contains("token-b"));

        let reloaded = AccountStore::load_with_vault(&dir, vault);
        assert_eq!(reloaded.token().unwrap(), "token-b");
        assert_eq!(reloaded.session().unwrap().nickname, "新昵称");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_account_and_clearing_clean_up_keyring_entries() {
        let dir = std::env::temp_dir().join(format!("desktop48-account-{}", new_account_id()));
        fs::create_dir_all(&dir).unwrap();
        let vault = Arc::new(MemoryVault::new());
        let mut store = AccountStore::load_with_vault(&dir, vault.clone());
        store
            .set_login(StoredSession {
                token: "token-a".into(),
                user_id: "1001".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .set_login(StoredSession {
                token: "token-b".into(),
                user_id: "1002".into(),
                ..Default::default()
            })
            .unwrap();
        let first = store
            .list_accounts()
            .into_iter()
            .find(|account| account.user_id == "1001")
            .unwrap();
        let second = store
            .list_accounts()
            .into_iter()
            .find(|account| account.user_id == "1002")
            .unwrap();

        store.remove_account(&first.id).unwrap();
        assert!(!vault.contains(&first.id));
        assert!(vault.contains(&second.id));

        store.clear();
        assert!(!vault.contains(&second.id));
        assert!(store.session().is_none());
        assert!(!dir.join(ACCOUNTS_FILE).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
