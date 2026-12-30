use std::sync::Arc;

use crate::pocket::PocketAccount;

use super::*;

/// 多账号未读门面：每个账号独立文件（`pocket48-unread/<accountId>.json`），
/// 同一时间只持有当前激活账号的 `UnreadTracker`；切走后的旧 tracker 标记 inactive，
/// 在途轮询只改旧对象、不落盘，避免旧账号回包污染新账号角标。
pub struct UnreadStore {
    dir: PathBuf,
    current: Mutex<CurrentUnread>,
}

struct CurrentUnread {
    account_id: Option<String>,
    account: Option<Arc<UnreadTracker>>,
}

fn sanitize_account_id(account_id: &str) -> String {
    account_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

impl UnreadStore {
    pub fn load(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.to_path_buf(),
            current: Mutex::new(CurrentUnread {
                account_id: None,
                account: None,
            }),
        }
    }

    fn account_path(&self, account_id: &str) -> PathBuf {
        self.dir
            .join("pocket48-unread")
            .join(format!("{}.json", sanitize_account_id(account_id)))
    }

    fn load_account(&self, account_id: &str) -> Arc<UnreadTracker> {
        let path = self.account_path(account_id);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // 旧版单文件在首个激活账号挂载时迁入该账号文件；目标已存在时以目标为准。
        if !path.exists() {
            let legacy = self.dir.join(UNREAD_FILE);
            if let Ok(text) = std::fs::read_to_string(&legacy)
                && serde_json::from_str::<StoredUnread>(&text).is_ok()
                && std::fs::write(&path, text).is_ok()
            {
                let _ = std::fs::remove_file(&legacy);
                log_line("[pocket-unread] 旧版未读文件已迁移到当前账号");
            }
        }
        Arc::new(UnreadTracker::load_path(path))
    }

    pub(super) fn current_account(&self) -> Option<Arc<UnreadTracker>> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account
            .clone()
    }

    /// 设置当前未读所属账号（`None` = 未登录 / 游客态）。
    ///
    /// `clear_unread` 用于同一条目内大/小号原地切换：清未读 / 水位 / 触发锚，保留频道解析缓存。
    pub fn set_active_account(
        &self,
        account_id: Option<String>,
        identity: Option<String>,
        force: bool,
        clear_unread: bool,
    ) {
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = account_id.filter(|id| !id.is_empty());
        let next_identity = identity.unwrap_or_default();
        if !force
            && !clear_unread
            && state.account_id == next
            && (next.is_none() || state.account.is_some())
        {
            if let Some(account) = &state.account {
                account.set_active_identity(&next_identity);
            }
            return;
        }
        if let Some(old) = state.account.take() {
            old.active.store(false, Ordering::SeqCst);
            old.clear_viewing_state();
        }
        if let Some(id) = next {
            let account = self.load_account(&id);
            if clear_unread {
                account.clear_account_unread();
            }
            account.set_active_identity(&next_identity);
            state.account_id = Some(id);
            state.account = Some(account);
        } else {
            state.account_id = None;
            state.account = None;
        }
    }

    /// 当前激活账号 id（测试 / 桥层自查用）。
    pub fn current_account_id(&self) -> Option<String> {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .account_id
            .clone()
    }

    /// 账号条目被移除后删掉它的未读文件（当前账号则同时取消挂载）。
    pub fn remove_account_unread(&self, account_id: &str) {
        if account_id.is_empty() {
            return;
        }
        let path = self.account_path(account_id);
        if let Err(err) = std::fs::remove_file(&path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            log_line(&format!(
                "[pocket-unread] 删除账号未读文件失败 {account_id}: {err}"
            ));
        }
        let mut state = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.account_id.as_deref() == Some(account_id) {
            if let Some(old) = state.account.take() {
                old.active.store(false, Ordering::SeqCst);
                old.clear_viewing_state();
            }
            state.account_id = None;
        }
    }

    pub fn snapshot(&self) -> PocketUnreadBatch {
        self.current_account()
            .map(|account| account.snapshot())
            .unwrap_or_default()
    }

    pub fn record_push_message(
        &self,
        channel_id: &str,
        sender_user_id: i64,
        msg_id_server: &str,
        msg_id_client: &str,
        raw_time: i64,
    ) -> PushRecordOutcome {
        self.current_account()
            .map(|account| {
                account.record_push_message(
                    channel_id,
                    sender_user_id,
                    msg_id_server,
                    msg_id_client,
                    raw_time,
                )
            })
            .unwrap_or(PushRecordOutcome::Ignored)
    }

    pub fn set_viewing(&self, user_id: Option<i64>, kind: &str) -> bool {
        self.current_account()
            .is_some_and(|account| account.set_viewing(user_id, kind))
    }

    pub fn flush_viewing(&self) -> bool {
        self.current_account()
            .is_some_and(|account| account.flush_viewing())
    }

    pub fn live_alert_user_ids(&self) -> Vec<i64> {
        self.current_account()
            .map(|account| account.live_alert_user_ids())
            .unwrap_or_default()
    }

    pub fn set_room_alerts(&self, user_id: i64, prefs: PocketRoomAlerts) -> Result<(), String> {
        let account = self
            .current_account()
            .ok_or_else(|| "请先登录口袋48账号".to_string())?;
        account.set_room_alerts(user_id, prefs)
    }

    pub fn room_alert_preferences(&self, user_id: i64) -> Option<PocketRoomAlerts> {
        self.current_account()
            .and_then(|account| account.room_alert_preferences(user_id))
    }

    pub fn small_alert_channel(&self, user_id: i64) -> Option<(String, String)> {
        self.current_account()
            .and_then(|account| account.small_alert_channel(user_id))
    }

    pub fn room_alert_members(&self) -> Vec<PocketRoomAlertMember> {
        self.current_account()
            .map(|account| account.room_alert_members())
            .unwrap_or_default()
    }

    pub fn push_targets(&self) -> Vec<RoomAlertTarget> {
        self.current_account()
            .map(|account| account.push_targets())
            .unwrap_or_default()
    }

    pub fn alert_targets(&self) -> Vec<RoomAlertTarget> {
        self.current_account()
            .map(|account| account.alert_targets())
            .unwrap_or_default()
    }

    pub fn remember_channel_name(&self, server_id: &str, channel_id: &str, name: &str) -> bool {
        self.current_account()
            .is_some_and(|account| account.remember_channel_name(server_id, channel_id, name))
    }

    pub fn remember_server_channel_names(
        &self,
        server_id: &str,
        channels: &[PocketServerChannel],
    ) -> bool {
        self.current_account()
            .is_some_and(|account| account.remember_server_channel_names(server_id, channels))
    }

    pub fn clear_account_unread(&self) -> bool {
        self.current_account()
            .map(|account| account.clear_account_unread())
            .unwrap_or(false)
    }

    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        self.current_account()
            .map(|account| account.invalidate_small_channel(user_id))
            .unwrap_or(false)
    }

    pub fn sync_small_channel_gate(&self, channel_id: &str, gate: Option<&str>) {
        if let Some(account) = self.current_account() {
            account.sync_small_channel_gate(channel_id, gate);
        }
    }

    pub fn mark_small_channel_access_denied(&self, channel_id: &str) {
        if let Some(account) = self.current_account() {
            account.mark_small_channel_access_denied(channel_id);
        }
    }

    pub async fn refresh_small_channel(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        user_id: i64,
        force: bool,
        official_ids: &[i64],
    ) -> Result<Option<SmallChannelInfo>, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .refresh_small_channel(pocket, cache, user_id, force, official_ids)
                    .await
            }
            None => Ok(None),
        }
    }

    pub async fn discover_small_channels(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        targets: Option<i64>,
        force: bool,
        official_ids: &[i64],
        extra_channel: Option<&(i64, String, String)>,
    ) -> Result<bool, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .discover_small_channels(
                        pocket,
                        cache,
                        targets,
                        force,
                        official_ids,
                        extra_channel,
                    )
                    .await
            }
            None => Ok(false),
        }
    }

    pub async fn mark_read(
        &self,
        pocket: &PocketAccount,
        user_id: i64,
        target: &str,
    ) -> Result<Option<Value>, String> {
        match self.current_account() {
            Some(account) => account.mark_read(pocket, user_id, target).await,
            None => Ok(None),
        }
    }

    pub async fn mark_all_read<F: FnOnce()>(
        &self,
        pocket: &PocketAccount,
        on_cleared: F,
    ) -> Result<PocketMarkAllReadResult, String> {
        match self.current_account() {
            Some(account) => account.mark_all_read(pocket, on_cleared).await,
            None => Ok(PocketMarkAllReadResult::default()),
        }
    }

    pub async fn tick(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        match self.current_account() {
            Some(account) => {
                account
                    .tick(pocket, cache, followed_ids, followed_loaded, blocked_ids)
                    .await
            }
            None => Ok(false),
        }
    }
}
