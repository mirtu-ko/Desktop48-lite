use std::sync::Arc;

use futures_util::StreamExt;
use serde_json::json;

use crate::app_log::perf_log;
use crate::pocket::PocketAccount;
use crate::room::{
    ROOM_MESSAGE_LIMIT, RoomGateKind, RoomInfoError, room_channel, room_channel_cached,
    room_last_messages, room_messages,
};

use super::*;

impl UnreadTracker {
    /// 标记已读：拉一页最新消息取水位（对齐到「此刻」），并清零该成员未读。
    pub async fn mark_read(
        &self,
        pocket: &PocketAccount,
        user_id: i64,
        target: &str,
    ) -> Result<Option<Value>, String> {
        // 目标频道：小房间走 small_channels，大房间走 channels（与 Electron 同口径）
        let channel = {
            let guard = self.lock();
            let key = user_id.to_string();
            let entry = if target == "small" {
                guard.small_channels.get(&key)
            } else {
                guard.channels.get(&key)
            };
            entry
                .filter(|channel| !channel.channel_id.is_empty())
                .cloned()
        };
        // 频道不存在（如小房间还没被归属自愈发现）：无从对齐，无事可做
        let Some(channel) = channel else {
            return Ok(None);
        };

        // 先递增世代号（无论当前有没有未读）：此刻可能正好有一轮探测在途，
        // 它按旧水位算出的回包落地后必须作废，否则刚标完已读的角标又会复活
        let epoch = if let Ok(mut map) = self.mark_epoch.lock() {
            let value = map.entry(channel.channel_id.clone()).or_insert(0);
            *value += 1;
            *value
        } else {
            0
        };

        // **先取旧水位**：渲染层要用它裁「分割线」——分割线画在旧水位那条之后。
        // 拿新水位返回的话分割线永远落在列表末尾（等于画不出来）。
        let previous = {
            let guard = self.lock();
            guard.read_marks.get(&channel.channel_id).cloned()
        };
        let prev_value = previous.map(|mark| {
            json!({
                "msgTime": mark.msg_time,
                // 落盘的占位 id "0" 归一成空串
                "msgIdServer": if mark.msg_id_server == "0" { String::new() } else { mark.msg_id_server },
            })
        });

        let viewed_mark = self.take_viewed_mark(
            user_id,
            if target == "small" { "small" } else { "room" },
            &channel.channel_id,
        );
        // 清零该频道计数（另一路保留），立即重建快照
        let (had_unread, mut confirmed_push) = {
            let mut guard = self.lock();
            let had = guard
                .unread_channels
                .get(&channel.channel_id)
                .map(|entry| entry.count > 0)
                .unwrap_or(false);
            guard.unread_channels.remove(&channel.channel_id);
            let confirmed = had
                .then(|| guard.pushed_marks.remove(&channel.channel_id))
                .flatten();
            (had, confirmed)
        };
        if let Some(viewed) = viewed_mark
            && confirmed_push
                .as_ref()
                .is_none_or(|confirmed| viewed.msg_time > confirmed.msg_time)
        {
            confirmed_push = Some(viewed);
        }
        let push_confirmed = confirmed_push.is_some();
        if let Some(mark) = confirmed_push {
            let mut guard = self.lock();
            guard.read_marks.insert(channel.channel_id.clone(), mark);
            guard.seen_keys.remove(&channel.channel_id);
            guard.pending_align.remove(&channel.channel_id);
        }
        self.persist();
        if !had_unread || push_confirmed {
            // 本就没未读：不必再拉一页列表，水位还在原处，新消息照常由检测轮数出来
            // 推送已确认到具体消息：直接用推送水位，不让滞后的 HTTP 页回退水位。
            return Ok(prev_value);
        }

        // 把水位推到「当下」：拉一页最新消息，取最新一条
        let result = room_messages(
            pocket,
            &channel.channel_id,
            &channel.server_id,
            0.0,
            "member",
        )
        .await;
        // 对齐在途期间又有推送进入：新推送已递增世代号并建立新计数，旧 HTTP 页不得回退水位。
        if self.current_epoch(&channel.channel_id) != epoch {
            return Ok(prev_value);
        }
        match result {
            Ok(messages) => {
                let newest = messages
                    .get("messages")
                    .and_then(Value::as_array)
                    .and_then(|list| list.first())
                    .cloned();
                {
                    let mut guard = self.lock();
                    apply_read_alignment(&mut guard, &channel.channel_id, newest.as_ref());
                }
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 已读：user={user_id} channel={}",
                    channel.channel_id
                ));
            }
            Err(err) => {
                // 对齐失败挂起：下一轮检测先对齐水位再计数，免得刚读过的消息被当成未读复活
                {
                    let mut guard = self.lock();
                    guard.pending_align.insert(channel.channel_id.clone());
                }
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 已读水位对齐失败（挂起，下一轮重试）channel={}: {err}",
                    channel.channel_id
                ));
            }
        }
        Ok(prev_value)
    }

    /// 单频道水位对齐：拉一页最新消息，把水位推到当下并失效预览触发锚。
    async fn align_read_mark(
        &self,
        pocket: &PocketAccount,
        channel: &StoredChannel,
    ) -> Result<(), String> {
        let messages = room_messages(
            pocket,
            &channel.channel_id,
            &channel.server_id,
            0.0,
            "member",
        )
        .await?;
        let newest = messages
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|list| list.first())
            .cloned();
        {
            let mut guard = self.lock();
            if let Some(newest) = newest.as_ref() {
                apply_read_alignment(&mut guard, &channel.channel_id, Some(newest));
            } else {
                // 请求成功但频道暂无房主发言：不必下一轮强行挂起，只失效触发锚。
                guard.seen_keys.remove(&channel.channel_id);
                guard.pending_align.remove(&channel.channel_id);
            }
        }
        if let Ok(mut map) = self.probe_at.lock() {
            map.insert(channel.channel_id.clone(), Instant::now());
        }
        self.persist();
        log_line(&format!(
            "[pocket-unread] 一键已读水位对齐完成 channel={} -> {}",
            channel.channel_id,
            newest
                .as_ref()
                .and_then(|message| message.get("msgTime"))
                .and_then(Value::as_f64)
                .map(|time| time.to_string())
                .unwrap_or_else(|| "-".to_string())
        ));
        Ok(())
    }

    /// 频道已删除（小房间被房主更新）：作废对应小房间归属，避免把水位对齐挂在死频道上。
    fn drop_small_channel_by_channel_id(&self, channel_id: &str) -> bool {
        let removed = {
            let mut guard = self.lock();
            let owner_key = guard
                .small_channels
                .iter()
                .find(|(_, channel)| channel.channel_id == channel_id)
                .map(|(key, _)| key.clone());
            match owner_key {
                Some(key) => {
                    let channel = guard.small_channels.remove(&key);
                    if let Some(channel) = &channel {
                        self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
                        guard.small_discover_at.remove(&channel.server_id);
                    }
                    channel
                }
                None => None,
            }
        };
        match removed {
            Some(channel) => {
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 一键已读发现小房间已删除，作废归属 channel={}",
                    channel.channel_id
                ));
                true
            }
            None => false,
        }
    }

    /// 一键已读：一次清零所有有未读的频道并落盘，再按并发上限逐频道对齐水位。
    ///
    /// `on_cleared` 在清零落盘后、对齐开始前调用，让界面与系统角标立即同步消失；
    /// 对齐失败的频道进入 `pending_align`，下一轮检测先对齐水位再计数，不会「已读复活」。
    pub async fn mark_all_read<F: FnOnce()>(
        &self,
        pocket: &PocketAccount,
        on_cleared: F,
    ) -> Result<PocketMarkAllReadResult, String> {
        // 观看中、2 秒确认窗口里的推送也属于当前未读集合，先结算再统一清零。
        let _ = self.flush_viewing();
        let (rooms, targets) = {
            let mut guard = self.lock();
            clear_all_unread(&mut guard)
        };
        if targets.is_empty() {
            return Ok(PocketMarkAllReadResult::default());
        }
        let channels = targets.len();
        if let Ok(mut map) = self.mark_epoch.lock() {
            for (channel_id, _) in &targets {
                *map.entry(channel_id.clone()).or_insert(0) += 1;
            }
        }
        self.persist();
        on_cleared();
        let auth_expired = Arc::new(AtomicBool::new(false));
        let _ = futures_util::stream::iter(targets.into_iter().map(|(channel_id, channel)| {
            let auth_expired = Arc::clone(&auth_expired);
            async move {
                let Some(channel) = channel else {
                    return;
                };
                if auth_expired.load(Ordering::Relaxed) {
                    self.lock().pending_align.insert(channel_id);
                    self.persist();
                    return;
                }
                match self.align_read_mark(pocket, &channel).await {
                    Ok(()) => {}
                    Err(err) => {
                        // 登录过期只影响水位对齐（计数已清零）：不让整批已读报失败，
                        // 挂起后下一轮先对齐水位；后续频道不再白打接口。
                        if err.contains("登录已过期") {
                            auth_expired.store(true, Ordering::Relaxed);
                        }
                        if !(err.contains("频道不存在")
                            && self.drop_small_channel_by_channel_id(&channel_id))
                        {
                            self.lock().pending_align.insert(channel_id.clone());
                            self.persist();
                            log_line(&format!(
                                "[pocket-unread] 一键已读后对齐水位失败（下一轮补对齐）{channel_id}: {err}"
                            ));
                        }
                    }
                }
            }
        }))
        .buffer_unordered(3)
        .collect::<Vec<_>>()
        .await;
        Ok(PocketMarkAllReadResult { rooms, channels })
    }

    /// 清空账号相关未读（登出 / token 失效）：清未读计数、水位、触发锚与预览；
    /// 频道归属与账号无关，保留。
    pub fn clear_account_unread(&self) -> bool {
        self.clear_viewing_state();
        // 世代号随账号清空：换号后旧频道的在途探测更不该影响新账号的角标
        if let Ok(mut map) = self.mark_epoch.lock() {
            map.clear();
        }
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.clear();
        }
        if let Ok(mut set) = self.uncertain_discover_servers.lock() {
            set.clear();
        }
        // 新账号的首轮同样享受首轮名额与并发（探测时刻刚清空，轮转没有依据）。
        self.probe_round.store(0, Ordering::Relaxed);
        let changed = {
            let mut guard = self.lock();
            let had = !guard.unread_channels.is_empty()
                || !guard.read_marks.is_empty()
                || !guard.seen_keys.is_empty()
                || !guard.pushed_marks.is_empty()
                || !guard.previews.is_empty()
                || !guard.small_discover_at.is_empty();
            guard.unread_channels.clear();
            guard.read_marks.clear();
            guard.seen_keys.clear();
            guard.pushed_marks.clear();
            guard.pending_align.clear();
            guard.small_discover_at.clear();
            // 预览是上一个账号的房间进度，留着会在登出后继续显示。
            guard.previews.clear();
            had
        };
        if changed {
            self.persist();
        }
        if let Ok(mut seen) = self.push_seen.lock() {
            seen.clear();
        }
        changed
    }

    /// 一轮检测；返回快照是否变化。
    /// `followed_loaded` 为 `false` 时跳过差集清理，避免拉取失败误清缓存与水位。
    pub async fn tick(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        {
            let mut ticking = self
                .ticking
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if *ticking {
                return Ok(false);
            }
            *ticking = true;
        }
        struct TickGuard<'a>(&'a Mutex<bool>);
        impl Drop for TickGuard<'_> {
            fn drop(&mut self) {
                let mut ticking = self
                    .0
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *ticking = false;
            }
        }
        let _guard = TickGuard(&self.ticking);
        self.tick_inner(pocket, cache, followed_ids, followed_loaded, blocked_ids)
            .await
    }

    async fn tick_inner(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        followed_ids: &[i64],
        followed_loaded: bool,
        blocked_ids: &[i64],
    ) -> Result<bool, String> {
        const EMPTY_TTL: i64 = 30 * 60 * 1000;
        /// 连续解析失败达上限后按 `EMPTY_TTL` 退避。
        const RESOLVE_FAIL_LIMIT: u32 = 3;
        // 凭证还在后台装载时既不算「已登录」也不能清空：等它读完再决定。
        if !pocket.is_loaded() {
            return Ok(false);
        }
        if !pocket.authorized() {
            return Ok(self.clear_account_unread());
        }
        let blocked: HashSet<i64> = blocked_ids.iter().copied().collect();
        let targets: Vec<i64> = followed_ids
            .iter()
            .copied()
            .filter(|id| !blocked.contains(id))
            .collect();
        let target_keys: HashSet<String> = targets.iter().map(i64::to_string).collect();

        let started_at = Instant::now();
        let mut phase_at = started_at;
        let mut lap = || {
            let now = Instant::now();
            let elapsed = now.duration_since(phase_at).as_millis();
            phase_at = now;
            elapsed
        };
        let mut changed = false;
        let mut dirty = false;

        // 0) 剔除已取关或已屏蔽成员（仅在权威列表载入时执行）
        if followed_loaded {
            let (pruned_changed, pruned_dirty) = self.prune_unfollowed(&target_keys);
            changed |= pruned_changed;
            dirty |= pruned_dirty;
        }

        // 1) 确保关注成员的频道已解析（有效缓存命中不打接口；空占位按来源 TTL 重试；
        //    有关注成员映射时先筛掉无房间成员，避免逐个 server/jump；单条失败不中断整轮）
        let now = now_millis();
        let missing: Vec<i64> = targets
            .iter()
            .copied()
            .filter(|user_id| {
                let guard = self.lock();
                guard
                    .channels
                    .get(&user_id.to_string())
                    .map(|channel| {
                        if !channel.channel_id.is_empty() {
                            return false;
                        }
                        let ttl = if channel.negative_source.as_deref() == Some("star-map") {
                            STAR_MAP_MISS_TTL_MS
                        } else {
                            EMPTY_TTL
                        };
                        !(channel.resolved_at > 0 && now - channel.resolved_at < ttl)
                    })
                    .unwrap_or(true)
            })
            .collect();
        if !missing.is_empty() {
            let candidates = match crate::room::star_server_map(cache, pocket).await {
                Ok(map) if !map.is_empty() => {
                    let mut candidates = Vec::new();
                    for user_id in &missing {
                        if map.contains_key(&user_id.to_string()) {
                            candidates.push(*user_id);
                        } else {
                            let (changed, logged) = {
                                let mut guard = self.lock();
                                renew_star_map_miss(&mut guard.channels, *user_id)
                            };
                            if logged {
                                log_line(&format!(
                                    "[pocket-unread] 成员不在 server 映射中，按短 TTL 无房间占位 {user_id}"
                                ));
                            }
                            if changed {
                                dirty = true;
                            }
                        }
                    }
                    candidates
                }
                Ok(_) => missing,
                Err(err) if err.contains("登录已过期") || err.contains("登录状态已变更") =>
                {
                    return Err(err);
                }
                Err(err) => {
                    log_line(&format!(
                        "[pocket-unread] 获取关注成员房间映射失败，回退逐成员解析: {err}"
                    ));
                    missing
                }
            };
            // 串行逐个 server/jump 在首轮（无缓存）会把几十个成员的 RTT 累加；
            // 按域名在途上限并发解析，结果统一回到本任务里写状态，锁不跨 await。
            let pending: Vec<i64> = candidates
                .into_iter()
                .filter(|user_id| {
                    // 进入队列前先复核：并发窗口 / 别的入口可能已经填上有效频道
                    let guard = self.lock();
                    !guard
                        .channels
                        .get(&user_id.to_string())
                        .map(|channel| !channel.channel_id.is_empty())
                        .unwrap_or(false)
                })
                .collect();
            if !pending.is_empty() {
                let results: Vec<(i64, Result<Value, String>)> = {
                    use futures_util::StreamExt;
                    futures_util::stream::iter(pending)
                        .map(|user_id| async move {
                            let result = room_channel_cached(cache, pocket, user_id).await;
                            (user_id, result)
                        })
                        .buffer_unordered(CHANNEL_RESOLVE_CONCURRENCY)
                        .collect()
                        .await
                };
                let mut auth_error: Option<String> = None;
                for (user_id, result) in results {
                    match result {
                        Ok(channel) => {
                            let mut guard = self.lock();
                            // 并发窗口内可能已被别的入口填上有效频道，不覆盖新结果
                            if guard
                                .channels
                                .get(&user_id.to_string())
                                .map(|channel| !channel.channel_id.is_empty())
                                .unwrap_or(false)
                            {
                                continue;
                            }
                            let server_id = channel
                                .get("serverId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let channel_id = channel
                                .get("channelId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            guard.channels.insert(
                                user_id.to_string(),
                                StoredChannel {
                                    server_id,
                                    channel_id,
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: None,

                                    ..Default::default()
                                },
                            );
                            dirty = true;
                        }
                        Err(err) => {
                            if err.contains("登录已过期") || err.contains("登录状态已变更")
                            {
                                auth_error.get_or_insert(err);
                                continue;
                            }
                            log_line(&format!(
                                "[pocket-unread] 频道解析失败（下轮再试）user={user_id}: {err}"
                            ));
                            // 连续失败达上限后写入 resolved_at 按 EMPTY_TTL 退避
                            let mut guard = self.lock();
                            let key = user_id.to_string();
                            match guard.channels.get_mut(&key) {
                                Some(entry) => {
                                    let count = entry.fail_count.unwrap_or(0) + 1;
                                    entry.fail_count = Some(count);
                                    entry.negative_source = None;
                                    if count >= RESOLVE_FAIL_LIMIT {
                                        // 写 resolved_at：下次重试要等 EMPTY_TTL
                                        entry.resolved_at = now_millis();
                                        dirty = true;
                                    }
                                }
                                None => {
                                    guard.channels.insert(
                                        key,
                                        StoredChannel {
                                            server_id: String::new(),
                                            channel_id: String::new(),
                                            resolved_at: 0,
                                            fail_count: Some(1),
                                            negative_source: None,
                                            gate: None,

                                            ..Default::default()
                                        },
                                    );
                                    dirty = true;
                                }
                            }
                        }
                    }
                }
                if let Some(err) = auth_error {
                    return Err(err);
                }
            }
        }

        let resolve_ms = lap();

        // 2) 归属表（覆盖大房间与小房间）：channelId → (userId, serverId)
        let (server_ids, owner, server_of) = {
            let guard = self.lock();
            let mut servers: Vec<String> = Vec::new();
            let mut owner = HashMap::new();
            let mut server_of = HashMap::new();
            for (user_id, channel) in guard.channels.iter().chain(guard.small_channels.iter()) {
                if channel.channel_id.is_empty() {
                    continue;
                }
                if !channel.server_id.is_empty() && !servers.contains(&channel.server_id) {
                    servers.push(channel.server_id.clone());
                }
                owner.insert(channel.channel_id.clone(), user_id.clone());
                server_of.insert(channel.channel_id.clone(), channel.server_id.clone());
            }
            (servers, owner, server_of)
        };
        if server_ids.is_empty() {
            if dirty {
                self.persist();
            }
            return Ok(changed);
        }

        // 3) 批量预览：谁有新消息（只作触发，不参与计数）
        let previews = room_last_messages(pocket, &server_ids).await?;
        let previews = previews.as_array().cloned().unwrap_or_default();
        let preview_ms = lap();
        let mut pending: Vec<ProbeCandidate> = Vec::new();
        let mut preview_keys: HashMap<String, String> = HashMap::new();
        let previews_changed = {
            let mut guard = self.lock();
            let diff = guard.previews != previews;
            if diff {
                guard.previews = previews.clone();
            }
            diff
        };
        {
            let guard = self.lock();
            for item in &previews {
                let channel_id = item
                    .get("channelId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if !owner.contains_key(&channel_id) {
                    continue;
                }
                let msg_key = item
                    .get("msgKey")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let server_id = item
                    .get("serverId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .filter(|text| !text.is_empty())
                    .or_else(|| server_of.get(&channel_id).cloned())
                    .unwrap_or_default();
                if server_id.is_empty() {
                    continue;
                }
                preview_keys.insert(channel_id.clone(), msg_key.clone());
                let needs_align = guard.pending_align.contains(&channel_id);
                match guard.seen_keys.get(&channel_id) {
                    Some(seen) if seen == &msg_key && !needs_align => {}
                    _ => pending.push(ProbeCandidate {
                        channel_id,
                        server_id,
                        preview_key: msg_key.clone(),
                        preview_time: item.get("msgTime").and_then(Value::as_f64).unwrap_or(0.0)
                            as i64,
                    }),
                }
            }
        }

        // 4) 补探：有未读又久未探测、或挂起水位对齐的频道重算一次
        {
            let guard = self.lock();
            let mut extra = Vec::new();
            for channel_id in &guard.pending_align {
                if !pending.iter().any(|item| item.channel_id == *channel_id)
                    && let Some(server_id) = server_of.get(channel_id)
                {
                    extra.push(ProbeCandidate {
                        channel_id: channel_id.clone(),
                        server_id: server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    });
                }
            }
            for (channel_id, entry) in &guard.unread_channels {
                if entry.count <= 0 || pending.iter().any(|item| item.channel_id == *channel_id) {
                    continue;
                }
                let stale = self
                    .probe_at
                    .lock()
                    .map(|map| {
                        map.get(channel_id)
                            .map(|at| at.elapsed().as_millis() as i64 > STALE_UNREAD_PROBE_MS)
                            .unwrap_or(true)
                    })
                    .unwrap_or(false);
                if stale && let Some(server_id) = server_of.get(channel_id) {
                    extra.push(ProbeCandidate {
                        channel_id: channel_id.clone(),
                        server_id: server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    });
                }
            }
            pending.extend(extra);
        }

        // 4.5) 归属自愈：把预览里出现但归属表没有的频道补上
        //      （大房间 / 小房间 / 关闭中的历史频道三种结果）
        let mut healed = false;
        match self
            .heal_channel_owners(pocket, cache, &previews, followed_ids)
            .await
        {
            Ok(changed) => healed = changed,
            Err(err) => {
                if err.contains("登录已过期") {
                    return Err(err);
                }
                log_line(&format!(
                    "[pocket-unread] 频道归属自愈失败（下一轮再试）: {err}"
                ));
            }
        }
        if healed {
            changed = true;
        }
        let heal_ms = lap();

        // 4.6) 定期复核：成员换房后旧频道若没有未读，补探永远轮不到它，缓存终生不校正。
        //      每轮只复核最久未复核的几个，失败保留缓存并把 resolvedAt 顺延，不形成重试风暴。
        {
            let recheck: Vec<(String, StoredChannel)> = {
                let guard = self.lock();
                let cutoff = now_millis() - CHANNEL_RECHECK_TTL_MS;
                let mut list: Vec<(String, StoredChannel)> = guard
                    .channels
                    .iter()
                    .filter(|(_, channel)| {
                        !channel.channel_id.is_empty() && channel.resolved_at <= cutoff
                    })
                    .map(|(user_id, channel)| (user_id.clone(), channel.clone()))
                    .collect();
                list.sort_by_key(|(_, channel)| channel.resolved_at);
                list.truncate(CHANNEL_RECHECK_PER_TICK);
                list
            };
            for (user_id, channel) in recheck {
                let user_id_num: i64 = user_id.parse().unwrap_or(0);
                if user_id_num <= 0 {
                    continue;
                }
                match room_channel(pocket, user_id_num).await {
                    Ok(fresh) => {
                        let server_id = loose_text(fresh.get("serverId"));
                        let channel_id = loose_text(fresh.get("channelId"));
                        if self.reconcile_channel(user_id_num, &server_id, &channel_id) {
                            cache.invalidate_channel(user_id_num);
                            changed = true;
                        }
                    }
                    Err(err) => {
                        if err.contains("登录已过期") {
                            return Err(err);
                        }
                        log_line(&format!(
                            "[pocket-unread] 频道归属定期复核失败（按 TTL 再试）user={user_id}: {err}"
                        ));
                    }
                }
                // 复核结果无变化时也推后 resolved_at，避免同一批成员每轮重试
                let mut guard = self.lock();
                if let Some(entry) = guard.channels.get_mut(&user_id)
                    && entry.channel_id == channel.channel_id
                {
                    entry.resolved_at = now_millis();
                }
            }
        }

        let recheck_ms = lap();

        // 5) 计数：首轮 60 个（并发 6），常态 12 个（并发 3）
        // 暂无权限的频道先排掉：探测必然失败，冷却期内白花一轮接口预算
        pending.retain(|item| !self.access_denied(&item.channel_id));
        let round = self.probe_round.load(Ordering::Relaxed);
        let boot_round = round == 0;
        // 小房间降频：非小房间轮次把已探过的小房间从队列摘掉（不推进 seen_key，留给下轮）。
        // 从没探过（刚发现）或水位对齐挂起的小房间不降频：它们要尽快锚定 / 补对齐。
        if !round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) {
            let (small_ids, align_pending): (HashSet<String>, BTreeSet<String>) = {
                let guard = self.lock();
                (
                    guard
                        .small_channels
                        .values()
                        .map(|channel| channel.channel_id.clone())
                        .filter(|channel_id| !channel_id.is_empty())
                        .collect(),
                    guard.pending_align.clone(),
                )
            };
            if !small_ids.is_empty() {
                let probed: HashSet<String> = self
                    .probe_at
                    .lock()
                    .map(|map| map.keys().cloned().collect())
                    .unwrap_or_default();
                pending.retain(|item| {
                    !small_ids.contains(&item.channel_id)
                        || should_probe_small(
                            round,
                            probed.contains(&item.channel_id),
                            align_pending.contains(&item.channel_id),
                        )
                });
            }
        }
        self.probe_round.fetch_add(1, Ordering::Relaxed);
        let probe_limit = if boot_round {
            BOOT_MAX_MESSAGE_PROBES
        } else {
            MAX_MESSAGE_PROBES
        };
        pending.sort_by(|a, b| {
            if boot_round {
                // 首轮没有探测时刻可轮转：按预览时间从新到旧，先点亮最上面的几行
                b.preview_time.cmp(&a.preview_time)
            } else {
                let a_at = self
                    .probe_at
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&a.channel_id).copied())
                    .map(|at| at.elapsed().as_millis())
                    .unwrap_or(u128::MAX);
                let b_at = self
                    .probe_at
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&b.channel_id).copied())
                    .map(|at| at.elapsed().as_millis())
                    .unwrap_or(u128::MAX);
                b_at.cmp(&a_at)
            }
        });
        pending.truncate(probe_limit);
        let concurrency = if boot_round {
            BOOT_PROBE_CONCURRENCY
        } else {
            PROBE_CONCURRENCY
        };
        let (probe_changed, probe_dirty) = self
            .probe_candidates(pocket, cache, &pending, concurrency)
            .await?;
        changed |= probe_changed;
        dirty |= probe_dirty;

        // 首轮收尾：本轮才被发现 / 自愈出来的频道还没探过（小房间通常没有预览条目，
        // 触发锚永远等不到），趁首轮名额宽裕一并锚定。
        if boot_round {
            let known: HashSet<String> = owner.keys().cloned().collect();
            let tail: Vec<ProbeCandidate> = {
                let guard = self.lock();
                guard
                    .channels
                    .values()
                    .chain(guard.small_channels.values())
                    .filter(|channel| {
                        !channel.channel_id.is_empty() && !known.contains(&channel.channel_id)
                    })
                    .filter(|channel| !self.access_denied(&channel.channel_id))
                    .take(BOOT_MAX_MESSAGE_PROBES)
                    .map(|channel| ProbeCandidate {
                        channel_id: channel.channel_id.clone(),
                        server_id: channel.server_id.clone(),
                        preview_key: String::new(),
                        preview_time: 0,
                    })
                    .collect()
            };
            if !tail.is_empty() {
                let (tail_changed, tail_dirty) = self
                    .probe_candidates(pocket, cache, &tail, BOOT_PROBE_CONCURRENCY)
                    .await?;
                changed |= tail_changed;
                dirty |= tail_dirty;
            }
        }
        let probe_ms = lap();
        let probe_count = pending.len();
        let persist_started = Instant::now();
        if changed || previews_changed || dirty {
            self.persist();
        }
        perf_log(
            "room-unread",
            json!({
                "totalMs": started_at.elapsed().as_millis() as u64,
                "resolveMs": resolve_ms as u64,
                "previewMs": preview_ms as u64,
                "probeMs": probe_ms as u64,
                "healMs": heal_ms as u64,
                "recheckMs": recheck_ms as u64,
                "persistMs": persist_started.elapsed().as_millis() as u64,
                "servers": server_ids.len(),
                "previews": previews.len(),
                "probes": probe_count,
                "unread": self.snapshot().rooms.values().map(|room| room.count).sum::<i64>(),
            }),
        );
        Ok(changed || previews_changed)
    }

    /// 并发拉取一组频道的消息列表并写回计数；被名额挤掉的不推进触发锚。
    async fn probe_candidates(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        candidates: &[ProbeCandidate],
        concurrency: usize,
    ) -> Result<(bool, bool), String> {
        use futures_util::StreamExt;

        let owned: Vec<(String, String, String)> = candidates
            .iter()
            .filter(|candidate| !self.is_closed_small_channel_id(&candidate.channel_id))
            .map(|candidate| {
                (
                    candidate.channel_id.clone(),
                    candidate.server_id.clone(),
                    candidate.preview_key.clone(),
                )
            })
            .collect();
        let results = futures_util::stream::iter(owned.into_iter().map(
            |(channel_id, server_id, preview_key)| async move {
                let result = tokio::time::timeout(
                    Duration::from_secs(30),
                    room_messages(pocket, &channel_id, &server_id, 0.0, "member"),
                )
                .await;
                (channel_id, preview_key, result)
            },
        ))
        .buffer_unordered(concurrency.max(1))
        .collect::<Vec<_>>()
        .await;

        let mut changed = false;
        let mut dirty = false;
        for (channel_id, preview_key, result) in results {
            let epoch = self.current_epoch(&channel_id);
            match result {
                Ok(Ok(messages)) => {
                    // 探测在途期间发生过 mark_read：本轮结果基于旧水位，放弃写回
                    if self.current_epoch(&channel_id) == epoch {
                        changed |= self.apply_probe(&channel_id, &messages);
                        // 探测成功后落盘触发锚，下一轮预览未变时不再重复拉消息
                        if !preview_key.is_empty() {
                            let mut guard = self.lock();
                            if guard.seen_keys.get(&channel_id) != Some(&preview_key) {
                                guard.seen_keys.insert(channel_id.clone(), preview_key);
                                dirty = true;
                            }
                        }
                    }
                    // 探测成功即清零失败计数（否则跨场累计会误判成换房）
                    self.clear_channel_failure(&channel_id);
                    self.clear_access_denied(&channel_id);
                }
                Ok(Err(err)) => {
                    if err.contains("登录已过期") {
                        return Err(err);
                    }
                    let message = single_line_error(&err);
                    // 暂无权限 / 门禁拒绝：不是频道坏了，拉长重试间隔，别每轮都打
                    if is_permission_denied_message(&err) {
                        self.note_access_denied(&channel_id);
                        log_line(&format!(
                            "[pocket-unread] 暂无权限访问频道，进入冷却 {channel_id}: {message}"
                        ));
                    } else if self.is_small_channel_id(&channel_id) {
                        // 小房间（门禁频道）走短冷却重试，不参与大房间失败计数
                        self.note_access_denied_for(&channel_id, SMALL_CHANNEL_ERROR_COOLDOWN);
                        log_line(&format!(
                            "[pocket-unread] 拉取小房间消息失败，短冷却重试 {channel_id}: {message}"
                        ));
                    } else {
                        // 大房间：成员换房 / 关房后旧频道会一直失败，连续失败达上限即作废重解析
                        if self.note_channel_failure_with_cache(&channel_id, Some(cache)) {
                            dirty = true;
                        }
                        log_line(&format!(
                            "[pocket-unread] 拉取房间消息失败（下一轮重试） {channel_id}: {message}"
                        ));
                    }
                }
                Err(_) => {
                    log_line(&format!("[pocket-unread] 频道 {channel_id} 探测超时"));
                }
            }
            if let Ok(mut map) = self.probe_at.lock() {
                map.insert(channel_id, Instant::now());
            }
        }
        Ok((changed, dirty))
    }

    /// 应用一次探测结果：数出比水位更新的条数并写入未读。
    pub(super) fn apply_probe(&self, channel_id: &str, payload: &Value) -> bool {
        let messages: Vec<Value> = payload
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        // 官方系统账号不计入未读
        let countable: Vec<&Value> = messages
            .iter()
            .filter(|message| {
                message
                    .get("userId")
                    .map(|value| match value {
                        Value::String(text) => text != OFFICIAL_POCKET_USER_ID,
                        Value::Number(number) => number.to_string() != OFFICIAL_POCKET_USER_ID,
                        _ => true,
                    })
                    .unwrap_or(true)
            })
            .collect();
        let mut guard = self.lock();
        // 推送可能比 HTTP 消息页更新：短暂宽限期内不能用旧页把推送计数抹小。
        if let Some(pushed) = guard.pushed_marks.get(channel_id).cloned() {
            let newest_time = countable
                .first()
                .map(|message| {
                    message
                        .get("msgTime")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0) as i64
                })
                .unwrap_or(0);
            if pushed.msg_time > newest_time {
                if now_millis().saturating_sub(pushed.msg_time) < PUSH_HTTP_GRACE_MS {
                    return false;
                }
            } else {
                guard.pushed_marks.remove(channel_id);
            }
        }
        // 上次 mark_read 对齐水位失败被挂起：先把水位锚到最新一条，再按正常流程计数（通常归零）
        let was_pending_align = guard.pending_align.remove(channel_id);
        // 首见锚定或挂起对齐：把水位锚到最新一条
        if (was_pending_align || !guard.read_marks.contains_key(channel_id))
            && let Some(newest) = countable.first()
        {
            guard.read_marks.insert(
                channel_id.to_string(),
                ReadMark {
                    msg_time: newest.get("msgTime").and_then(Value::as_f64).unwrap_or(0.0) as i64,
                    msg_id_server: text_of(newest.get("msgIdServer")),
                },
            );
        }
        let mark = guard
            .read_marks
            .get(channel_id)
            .cloned()
            .unwrap_or_default();
        let (count, latest_time) = count_newer(&countable, &mark);
        let mut counted_push_ids: Vec<String> = Vec::new();
        if count > 0 {
            for message in countable.iter().take(count as usize) {
                let server_id = text_of(message.get("msgIdServer"));
                if !server_id.is_empty() && server_id != "0" {
                    counted_push_ids.push(format!("{channel_id}:s:{server_id}"));
                }
                let client_id = text_of(
                    message
                        .get("msgIdClient")
                        .or_else(|| message.get("msgidClient")),
                );
                if !client_id.is_empty() && client_id != "0" {
                    counted_push_ids.push(format!("{channel_id}:c:{client_id}"));
                }
            }
        }
        let before = guard.unread_channels.get(channel_id).cloned();
        let after = if count > 0 {
            Some(ChannelUnread { count, latest_time })
        } else {
            None
        };
        if after.is_none() {
            guard.pushed_marks.remove(channel_id);
        }
        let changed = before != after;
        match after {
            Some(entry) => {
                guard.unread_channels.insert(channel_id.to_string(), entry);
            }
            None => {
                guard.unread_channels.remove(channel_id);
            }
        }
        drop(guard);
        // HTTP 探测已计数的消息同步写入推送去重集，防止迟到的 QChat 推送重复 +1。
        if !counted_push_ids.is_empty()
            && let Ok(mut seen) = self.push_seen.lock()
        {
            for id in counted_push_ids {
                seen.insert(id);
            }
        }
        changed
    }
}

/// 已确认的非聊天频道功能类型（H5 信息 / 问答 / 用户直播，不是聊天频道）。
const NON_CHAT_CHANNEL_FUNCTION_TYPES: [&str; 3] = ["H5_INFO", "ANSWER_INFO", "USER_LIVE"];

/// seine 频道元数据可提前排除的非房间频道：系统频道（type=0）或已知非聊天功能。
/// 元数据缺失或值不认识时一律保留探测，宁可多探一次 room/info，也不要漏掉小房间。
pub(super) fn is_room_probe_candidate(candidate: &PocketServerChannel) -> bool {
    if candidate.channel_type == Some(0) {
        return false;
    }
    if let Some(function_type) = candidate
        .channel_custom
        .as_ref()
        .and_then(|custom| custom.channel_function_type.as_deref())
        && NON_CHAT_CHANNEL_FUNCTION_TYPES.contains(&function_type)
    {
        return false;
    }
    true
}

/// 反查失败是否说明「房间还在、只是进不去」。
///
/// 门禁（暗号 / 鸡腿 / 贡献 / 守护）与「暂无权限」都说明频道本身还在——房间真的关闭时
/// `room/info` 回的是「关闭」原文。这种失败不能算关闭，历史登记必须作废，否则「已关闭」
/// 标签会跟着成员一直显示（重启也不消失，因为关闭记录是落盘的）。
pub(super) fn is_access_denied(err: &RoomInfoError) -> bool {
    if !matches!(err.gate.kind, RoomGateKind::Unknown) {
        return true;
    }
    let message = err.message.trim();
    message.contains("权限") || message.contains("无权")
}

/// 探测接口返回的原始错误是否属于「暂无权限 / 门禁拒绝」。
pub(super) fn is_permission_denied_message(message: &str) -> bool {
    let gate = crate::room::classify_room_gate(None, message);
    !matches!(gate.kind, RoomGateKind::Unknown)
        || message.contains("暂无权限")
        || message.contains("无权限")
        || message.contains("没有权限")
}

pub(super) fn single_line_error(message: &str) -> String {
    message.replace(['\r', '\n'], " ").trim().to_string()
}

/// 成员不在关注映射里：写入 / 续期短 TTL 空占位。
/// 返回 `(需要落盘, 需要打日志)`；已有同源 star-map 空占位只推进内存 resolvedAt，不重复日志与落盘。
pub(super) fn renew_star_map_miss(
    channels: &mut BTreeMap<String, StoredChannel>,
    user_id: i64,
) -> (bool, bool) {
    let key = user_id.to_string();
    let existing = channels.get(&key);
    if existing
        .map(|channel| !channel.channel_id.is_empty())
        .unwrap_or(false)
    {
        return (false, false);
    }
    let already_miss =
        existing.and_then(|channel| channel.negative_source.as_deref()) == Some("star-map");
    channels.insert(
        key,
        StoredChannel {
            server_id: String::new(),
            channel_id: String::new(),
            resolved_at: now_millis(),
            fail_count: None,
            negative_source: Some("star-map".to_string()),
            gate: None,

            ..Default::default()
        },
    );
    (!already_miss, !already_miss)
}

/// 小房间降频的判据：本轮要不要探一个小房间。
///
/// 只在「小房间轮次」（每 `SMALL_PROBE_EVERY_ROUNDS` 轮一个）才探；但从没探过（刚发现，
/// 还没有触发锚可依靠）或水位对齐挂起的例外——它们要尽快锚定，不能陪跑 4 轮。
pub(super) fn should_probe_small(round: usize, probed_before: bool, align_pending: bool) -> bool {
    round.is_multiple_of(SMALL_PROBE_EVERY_ROUNDS) || align_pending || !probed_before
}

/// 关闭频道的快照形态（渲染层据此标记左列并恢复按日期查看）。
pub(super) fn closed_channel_list(state: &StoredUnread) -> Vec<Value> {
    state
        .closed_channel_map
        .iter()
        .map(|(channel_id, info)| {
            json!({
                "channelId": channel_id,
                "serverId": info.get("serverId").cloned().unwrap_or(json!("")),
            })
        })
        .collect()
}

/// 一键已读的同步部分：统计有未读的房间数、取出待对齐频道的归属并一次性清空全部未读计数。
pub(super) fn clear_all_unread(
    guard: &mut StoredUnread,
) -> (usize, Vec<(String, Option<StoredChannel>)>) {
    let mut channels_by_id: HashMap<String, StoredChannel> = HashMap::new();
    for channel in guard.channels.values().chain(guard.small_channels.values()) {
        if !channel.channel_id.is_empty() {
            channels_by_id.insert(channel.channel_id.clone(), channel.clone());
        }
    }
    let candidates: Vec<(String, Option<StoredChannel>)> = guard
        .unread_channels
        .iter()
        .filter(|(_, entry)| entry.count > 0)
        .map(|(channel_id, _)| (channel_id.clone(), channels_by_id.get(channel_id).cloned()))
        .collect();
    if candidates.is_empty() {
        guard.pushed_marks.clear();
        return (0, Vec::new());
    }
    let rooms = aggregate(guard)
        .values()
        .filter(|entry| entry.count > 0)
        .count();
    let mut targets = Vec::with_capacity(candidates.len());
    for (channel_id, channel) in candidates {
        // 有实时推送水位就按它确认已读，不再让滞后的 HTTP 页写回水位。
        let confirmed = guard.pushed_marks.remove(&channel_id);
        if let Some(pushed) = confirmed {
            guard.read_marks.insert(channel_id.clone(), pushed);
            guard.seen_keys.remove(&channel_id);
            guard.pending_align.remove(&channel_id);
            targets.push((channel_id.clone(), None));
        } else {
            targets.push((channel_id.clone(), channel));
        }
        guard.unread_channels.remove(&channel_id);
    }
    guard.pushed_marks.clear();
    (rooms, targets)
}

/// 已读水位对齐成功后的落盘变更：更新水位、解除挂起并失效该频道的预览触发锚。
///
/// 预览接口 `msgTime` 恒为 0 时，同文新消息会得到相同的 `msgKey`；不清 `seen_keys`
/// 下一轮比对会认为预览没变而跳过探测，导致新消息一直不计未读。
pub(super) fn apply_read_alignment(
    state: &mut StoredUnread,
    channel_id: &str,
    newest: Option<&Value>,
) {
    let mark = match newest {
        Some(message) => ReadMark {
            msg_time: message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64,
            msg_id_server: loose_text(message.get("msgIdServer")),
        },
        None => ReadMark {
            msg_time: now_millis(),
            msg_id_server: String::new(),
        },
    };
    state.read_marks.insert(channel_id.to_string(), mark);
    state.seen_keys.remove(channel_id);
    state.pending_align.remove(channel_id);
    state.pushed_marks.remove(channel_id);
}

/// 清掉某频道的未读 / 水位 / 触发锚：频道失效或换成新频道时调用，大房间不走这里。
pub(super) fn clear_channel_runtime(state: &mut StoredUnread, channel_id: &str) {
    state.unread_channels.remove(channel_id);
    state.read_marks.remove(channel_id);
    state.seen_keys.remove(channel_id);
    state.pending_align.remove(channel_id);
    state.pushed_marks.remove(channel_id);
    state.probe_at_placeholder(channel_id);
}

impl StoredUnread {
    /// `last_probe_at` 是落盘字段，探测时刻另有一份内存表；这里只清落盘那份。
    fn probe_at_placeholder(&mut self, channel_id: &str) {
        self.last_probe_at.remove(channel_id);
    }
}

/// 数出比已读水位更新的条数（列表按 msgTime 倒序，最新在前）。
///
/// 优先按消息 id 定位水位那条：找到了，它前面的就是未读；找不到说明水位那条已沉到
/// 本页之外，整页都比它新 —— 条数封顶 `ROOM_MESSAGE_LIMIT`（渲染层据此显示 50+）。
pub(super) fn count_newer(messages: &[&Value], mark: &ReadMark) -> (i64, i64) {
    if messages.is_empty() {
        return (0, 0);
    }
    let latest = messages
        .first()
        .map(|message| {
            message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64
        })
        .unwrap_or(0);
    let mark_id = mark.msg_id_server.trim();
    let use_id = !mark_id.is_empty()
        && mark_id != "0"
        && !text_of(messages[0].get("msgIdServer")).is_empty();
    if use_id {
        let index = messages
            .iter()
            .position(|message| text_of(message.get("msgIdServer")) == mark_id);
        let count = match index {
            Some(index) => index as i64,
            None => messages.len().min(ROOM_MESSAGE_LIMIT as usize) as i64,
        };
        return (count, latest);
    }
    let newer = messages
        .iter()
        .filter(|message| {
            (message
                .get("msgTime")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as i64)
                > mark.msg_time
        })
        .count() as i64;
    (newer.min(ROOM_MESSAGE_LIMIT), latest)
}

/// 按频道归属聚合为「成员 → 未读快照」（大房间与小房间分别计入 `big_count` / `small_count`）。
pub(super) fn aggregate(state: &StoredUnread) -> BTreeMap<String, UnreadRoomState> {
    // channelId → (userId, is_small)
    let mut owner: HashMap<&str, (&str, bool)> = HashMap::new();
    for (user_id, channel) in &state.channels {
        if !channel.channel_id.is_empty() {
            owner.insert(channel.channel_id.as_str(), (user_id.as_str(), false));
        }
    }
    for (user_id, channel) in &state.small_channels {
        if !channel.channel_id.is_empty() {
            owner.insert(channel.channel_id.as_str(), (user_id.as_str(), true));
        }
    }
    let mut out: BTreeMap<String, UnreadRoomState> = BTreeMap::new();
    for (channel_id, unread) in &state.unread_channels {
        if unread.count <= 0 {
            continue;
        }
        let Some((user_id, is_small)) = owner.get(channel_id.as_str()) else {
            continue;
        };
        let entry = out.entry((*user_id).to_string()).or_default();
        entry.count += unread.count;
        if *is_small {
            entry.small_count += unread.count;
        } else {
            entry.big_count += unread.count;
        }
        entry.latest_time = entry.latest_time.max(unread.latest_time);
    }
    out
}

pub(super) fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}
