use serde_json::json;

use crate::pocket::PocketAccount;
use crate::room::RoomGateKind;

use super::marks::{is_access_denied, is_room_probe_candidate};
use super::*;

impl UnreadTracker {
    /// 频道归属自愈：把 `lastMsgList` 里出现、但归属表里没有的频道补上。
    ///
    /// 正常回包补齐大房间；带 `questionId` 信封的归为小房间；报「关闭」记进关闭集；
    /// 报「频道不存在」进负缓存（按 TTL 重试）。已关闭频道到期也要复核——
    /// 房间重开后旧频道会从 `lastMsgList` 消失，只等未知列表的话「已关闭」标记会永久残留。
    pub async fn heal_channel_owners(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        last_messages: &[Value],
        followed_ids: &[i64],
    ) -> Result<bool, String> {
        const EMPTY_TTL: i64 = 30 * 60 * 1000;
        let now = now_millis();

        // 归属表：已登记的大房间与小房间频道
        let attributed: HashSet<String> = {
            let guard = self.lock();
            guard
                .channels
                .values()
                .chain(guard.small_channels.values())
                .filter(|channel| !channel.channel_id.is_empty())
                .map(|channel| channel.channel_id.clone())
                .collect()
        };

        // 候选：未知频道 + 到期的关闭记录
        let mut to_resolve: Vec<String> = Vec::new();
        {
            let guard = self.lock();
            for message in last_messages {
                let channel_id = loose_text(message.get("channelId"));
                if channel_id.is_empty() || attributed.contains(&channel_id) {
                    continue;
                }
                if to_resolve.contains(&channel_id) {
                    continue;
                }
                let closed_recently = guard
                    .closed_channel_map
                    .get(&channel_id)
                    .and_then(|info| info.get("resolvedAt").and_then(Value::as_i64))
                    .map(|at| now - at <= EMPTY_TTL)
                    .unwrap_or(false);
                if closed_recently {
                    continue;
                }
                let cached = guard.room_owners.get(&channel_id);
                match cached {
                    None => to_resolve.push(channel_id),
                    Some(info) => {
                        // 正向归属终身复用；负缓存按 TTL 重试（明确的负缓存有更长的 expiresAt）
                        let owner = info.get("ownerId").and_then(Value::as_i64).unwrap_or(0);
                        if owner == 0 && !negative_cache_active(info, now) {
                            to_resolve.push(channel_id);
                        }
                    }
                }
            }
            // 到期的关闭记录（房间可能已重开）
            for channel_id in guard.closed_channel_map.keys() {
                if to_resolve.contains(channel_id) {
                    continue;
                }
                let at = guard
                    .closed_channel_map
                    .get(channel_id)
                    .and_then(|info| info.get("resolvedAt").and_then(Value::as_i64))
                    .unwrap_or(0);
                if now - at > EMPTY_TTL {
                    to_resolve.push(channel_id.clone());
                }
            }
        }

        if to_resolve.is_empty() {
            return Ok(false);
        }
        // 频道归属反查前，先用 server/detail 的频道元数据排除系统 / 非聊天频道：
        // 这些频道不该逐个打 room/info 反查房主。
        let mut server_by_channel: HashMap<String, String> = HashMap::new();
        for message in last_messages {
            let channel_id = loose_text(message.get("channelId"));
            let server_id = loose_text(message.get("serverId"));
            if !channel_id.is_empty() && !server_id.is_empty() {
                server_by_channel.insert(channel_id, server_id);
            }
        }
        {
            let guard = self.lock();
            for (channel_id, info) in &guard.closed_channel_map {
                let server_id = loose_text(info.get("serverId"));
                if !server_id.is_empty() && !server_by_channel.contains_key(channel_id) {
                    server_by_channel.insert(channel_id.clone(), server_id);
                }
            }
        }
        let mut server_ids: Vec<String> = Vec::new();
        for channel_id in &to_resolve {
            if let Some(server_id) = server_by_channel.get(channel_id)
                && !server_ids.contains(server_id)
            {
                server_ids.push(server_id.clone());
            }
        }
        let mut non_room_channels: HashSet<String> = HashSet::new();
        for server_id in &server_ids {
            match crate::room::server_detail(cache, pocket, server_id, false).await {
                Ok(detail) => {
                    for channel in detail.channels {
                        if !channel.channel_id.is_empty() && !is_room_probe_candidate(&channel) {
                            non_room_channels.insert(channel.channel_id);
                        }
                    }
                }
                Err(err) => {
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    // 元数据失败不影响自愈：退回逐个 room/info 探测
                    log_line(&format!(
                        "[pocket-unread] 频道元数据拉取失败，自愈保持逐个探测 server={server_id}: {err}"
                    ));
                }
            }
        }
        let mut dirty = false;
        if !non_room_channels.is_empty() {
            let mut guard = self.lock();
            let mut filtered = Vec::with_capacity(to_resolve.len());
            for channel_id in to_resolve {
                if non_room_channels.contains(&channel_id) {
                    // 系统频道 / 明确非聊天频道不是成员小房间：记负缓存，避免下轮再为它拉元数据并反查
                    guard.room_owners.insert(
                        channel_id.clone(),
                        json!({
                            "ownerId": 0,
                            "resolvedAt": now_millis(),
                            "expiresAt": now_millis() + NEGATIVE_CHANNEL_TTL_MS,
                        }),
                    );
                    guard.closed_channel_map.remove(&channel_id);
                    dirty = true;
                    log_line(&format!(
                        "[pocket-unread] 频道非聊天类型（元数据排除），跳过房主反查并记负缓存 {channel_id}"
                    ));
                } else {
                    filtered.push(channel_id);
                }
            }
            drop(guard);
            to_resolve = filtered;
        }
        if !to_resolve.is_empty() {
            log_line(&format!(
                "[pocket-unread] 未归属频道自愈：{}",
                to_resolve.join(",")
            ));
        }

        for channel_id in to_resolve {
            let from_response = last_messages
                .iter()
                .find(|item| loose_text(item.get("channelId")) == channel_id)
                .map(|item| loose_text(item.get("serverId")))
                .unwrap_or_default();
            match crate::room::room_channel_owner(cache, pocket, &channel_id).await {
                Ok(info) => {
                    let meta = RoomOwnerMeta::from_value(&channel_id, &info);
                    let owner_id = meta.owner_id;
                    let server_id = loose_text(info.get("serverId"));
                    let mut owner_entry = json!({
                        "ownerId": owner_id,
                        "resolvedAt": now_millis(),
                    });
                    if let Some(object) = owner_entry.as_object_mut() {
                        for key in [
                            "channelName",
                            "functionType",
                            "channelPocketType",
                            "pocketAccessMode",
                            "hasMsgBoard",
                            "serverType",
                            "bgImg",
                            "userChatConfigBgImg",
                            "roomBgImg",
                            "bubbleId",
                        ] {
                            if let Some(value) = info.get(key).filter(|value| !value.is_null()) {
                                object.insert(key.to_string(), value.clone());
                            }
                        }
                        if let Some(owner_name) = &meta.owner_name {
                            object.insert("ownerName".to_string(), json!(owner_name));
                        }
                    }
                    let mut guard = self.lock();
                    // 复核时房间已重开：关闭集合里的旧记录作废
                    guard.closed_channel_map.remove(&channel_id);
                    guard.room_owners.insert(channel_id.clone(), owner_entry);
                    dirty = true;
                    if owner_id > 0 && followed_ids.contains(&owner_id) {
                        let owner_key = owner_id.to_string();
                        // 必须也允许补空占位：owner 解析失败时 channels 里已存在
                        // channelId = ''，只补「不存在」的 key 会让自愈被旧占位永久挡住
                        let needs = guard
                            .channels
                            .get(&owner_key)
                            .map(|channel| channel.channel_id.is_empty())
                            .unwrap_or(true);
                        if needs {
                            // room/info 的频道元数据也要约束大房间归属：小房间 / 非聊天频道 / 官方副频道不能顶替大房间
                            if !is_likely_big_room_channel(&meta) {
                                log_line(&format!(
                                    "[pocket-unread] 频道不是主房间，跳过归属补全 owner={owner_id} channel={channel_id} pocketType={:?} functionType={:?} serverType={:?}",
                                    meta.channel_pocket_type, meta.function_type, meta.server_type
                                ));
                            } else {
                                guard.channels.insert(
                                    owner_key,
                                    StoredChannel {
                                        server_id: if server_id.is_empty() {
                                            from_response.clone()
                                        } else {
                                            server_id
                                        },
                                        channel_id: channel_id.clone(),
                                        resolved_at: now_millis(),
                                        fail_count: None,
                                        negative_source: None,
                                        gate: None,
                                        channel_name: meta.channel_name.clone(),
                                        channel_pocket_type: meta.channel_pocket_type,
                                        pocket_access_mode: meta.pocket_access_mode,
                                        has_msg_board: meta.has_msg_board,
                                        server_type: meta.server_type,
                                        ..Default::default()
                                    },
                                );
                                log_line(&format!(
                                    "[pocket-unread] 频道归属补全 owner={owner_id} channel={channel_id}"
                                ));
                            }
                        }
                    }
                }
                Err(err) => {
                    if err.is_login_expired() {
                        return Err(err.to_string());
                    }
                    // 房间还在、只是打不开（门禁 / 暂无权限）：这不是「已关闭」的证据。
                    // 早期把这类结果当成关闭登记过（例如小房间后来加了权限），
                    // 不清掉的话渲染层会把该成员的房间一直标成「已关闭」。
                    if is_access_denied(&err) && self.forget_closed(&channel_id) {
                        dirty = true;
                        log_line(&format!(
                            "[pocket-unread] 频道 {channel_id} 只是打不开（{}），清掉关闭登记",
                            err.message
                        ));
                    }
                    if let Some(gate) = err.small_room_gate() {
                        // 门禁拦下 = 成员的小房间（拿不到 ownerId 的不只暗号：
                        // 赠送鸡腿 / 贡献 / 守护同样拦）：
                        // 按「同 server 的唯一关注成员」归属，多成员时不猜
                        let gate_kind = gate.kind.as_str();
                        let mut guard = self.lock();
                        let owners: Vec<String> = guard
                            .channels
                            .iter()
                            .filter(|(_, channel)| {
                                !channel.channel_id.is_empty() && channel.server_id == from_response
                            })
                            .map(|(user_id, _)| user_id.clone())
                            .collect();
                        if owners.len() == 1 && !guard.small_channels.contains_key(&owners[0]) {
                            let owner = owners[0].clone();
                            guard.small_channels.insert(
                                owner.clone(),
                                StoredChannel {
                                    server_id: from_response.clone(),
                                    channel_id: channel_id.clone(),
                                    resolved_at: now_millis(),
                                    fail_count: None,
                                    negative_source: None,
                                    gate: Some(gate_kind.to_string()),
                                    ..Default::default()
                                },
                            );
                            log_line(&format!(
                                "[pocket-unread] 小房间归属补全 user={owner} channel={channel_id} gate={gate_kind}"
                            ));
                        } else {
                            // 归属不唯一或已登记：记负缓存，避免每轮重打
                            guard.room_owners.insert(
                                channel_id.clone(),
                                json!({ "ownerId": 0, "resolvedAt": now_millis() }),
                            );
                        }
                        dirty = true;
                    } else if err.message.contains("关闭") {
                        // 房间关闭中：登记后供渲染层恢复按日期查看
                        let mut guard = self.lock();
                        if !from_response.is_empty() {
                            guard.closed_channel_map.insert(
                                channel_id.clone(),
                                json!({
                                    "serverId": from_response,
                                    "resolvedAt": now_millis(),
                                }),
                            );
                            dirty = true;
                        }
                        log_line(&format!(
                            "[pocket-unread] 房间已关闭，登记历史频道 {channel_id}"
                        ));
                    } else if err.message.contains("频道不存在") {
                        // 翻牌 / 礼物回复等非成员房间：明确负缓存按 6 小时 TTL 重试
                        let mut guard = self.lock();
                        guard.closed_channel_map.remove(&channel_id);
                        guard.room_owners.insert(
                            channel_id.clone(),
                            json!({
                                "ownerId": 0,
                                "resolvedAt": now_millis(),
                                "expiresAt": now_millis() + NEGATIVE_CHANNEL_TTL_MS,
                            }),
                        );
                        dirty = true;
                    } else {
                        // 网络类失败不记缓存，下轮重试
                        log_line(&format!(
                            "[pocket-unread] 频道归属反查失败（下轮重试）{channel_id}: {err}"
                        ));
                    }
                }
            }
        }
        if dirty {
            self.persist();
        }
        Ok(dirty)
    }

    /// 作废某频道的关闭登记（反查证明它只是打不开、不是关闭）。返回是否真的删掉了。
    pub(super) fn forget_closed(&self, channel_id: &str) -> bool {
        self.lock().closed_channel_map.remove(channel_id).is_some()
    }

    /// 用实时解析结果校正大房间频道缓存（`server/jump` 才是权威，缓存只为省重解析）。
    ///
    /// 成员换房后 `channel_id` 会变，旧频道仍能读到历史消息、探测不失败，未读就一直算在它头上。
    /// 解析回空 = 房间已关闭，同样按失效处理。返回是否有变化（决定落盘与广播）。
    pub fn reconcile_channel(&self, user_id: i64, server_id: &str, channel_id: &str) -> bool {
        let server_id = server_id.trim();
        let channel_id = channel_id.trim();
        let mut guard = self.lock();
        let key = user_id.to_string();
        let Some(stored) = guard.channels.get(&key).cloned() else {
            // 未登记（未关注成员 / 临时房间）：没有缓存与未读可校正。
            // 别顺手写一条进去——下一轮 ensureChannels 会把它当「已取关」删掉
            return false;
        };
        if server_id.is_empty() || channel_id.is_empty() {
            // 解析成功但没有频道：房间已关闭 / 已不存在
            if stored.channel_id.is_empty() {
                return false;
            }
            self.clear_channel_runtime_with_maps(&mut guard, &stored.channel_id);
            guard.channels.insert(
                key,
                StoredChannel {
                    server_id: String::new(),
                    channel_id: String::new(),
                    resolved_at: now_millis(),
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
            drop(guard);
            self.persist();
            log_line(&format!(
                "[pocket-unread] 房间已不存在，清掉频道缓存与未读 user={user_id} channel={}",
                stored.channel_id
            ));
            return true;
        }
        if stored.channel_id == channel_id && stored.server_id == server_id {
            return false;
        }
        if !stored.channel_id.is_empty() {
            self.clear_channel_runtime_with_maps(&mut guard, &stored.channel_id);
        }
        guard.channels.insert(
            key,
            StoredChannel {
                server_id: server_id.to_string(),
                channel_id: channel_id.to_string(),
                resolved_at: now_millis(),
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        drop(guard);
        self.persist();
        log_line(&format!(
            "[pocket-unread] 房间频道已变更，未读改挂新频道 user={user_id} {} -> {channel_id}",
            stored.channel_id
        ));
        true
    }

    /// 暂无权限 / 门禁拒绝的频道在冷却期内跳过探测（频道本身活着，只是当前账号进不去）。
    pub(super) fn access_denied(&self, channel_id: &str) -> bool {
        let Ok(mut map) = self.access_denied_until.lock() else {
            return false;
        };
        match map.get(channel_id) {
            Some(until) if *until > Instant::now() => true,
            Some(_) => {
                map.remove(channel_id);
                false
            }
            None => false,
        }
    }

    pub(super) fn note_access_denied(&self, channel_id: &str) {
        self.note_access_denied_for(channel_id, ACCESS_DENIED_COOLDOWN);
    }

    pub(super) fn note_access_denied_for(&self, channel_id: &str, duration: Duration) {
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.insert(channel_id.to_string(), Instant::now() + duration);
        }
    }

    pub(super) fn clear_access_denied(&self, channel_id: &str) {
        if let Ok(mut map) = self.access_denied_until.lock() {
            map.remove(channel_id);
        }
    }

    /// 写入某 server 的小房间发现时间戳；返回是否真的发生了变化。
    pub(super) fn set_discover_at(&self, server_id: &str, at: i64) -> bool {
        let mut guard = self.lock();
        if guard.small_discover_at.get(server_id).copied() == Some(at) {
            return false;
        }
        guard.small_discover_at.insert(server_id.to_string(), at);
        true
    }

    fn clear_discover_at(&self, server_id: &str) -> bool {
        self.lock().small_discover_at.remove(server_id).is_some()
    }

    pub(super) fn set_discover_uncertain(&self, server_id: &str, uncertain: bool) {
        if let Ok(mut set) = self.uncertain_discover_servers.lock() {
            if uncertain {
                set.insert(server_id.to_string());
            } else {
                set.remove(server_id);
            }
        }
    }

    pub(super) fn is_small_channel_id(&self, channel_id: &str) -> bool {
        self.lock()
            .small_channels
            .values()
            .any(|channel| channel.channel_id == channel_id)
    }

    /// 该小房间是否已关闭（hasMsgBoard=false）：关闭期间不再探测消息未读，等发现轮复核重开
    pub(super) fn is_closed_small_channel_id(&self, channel_id: &str) -> bool {
        self.lock()
            .small_channels
            .values()
            .any(|channel| channel.channel_id == channel_id && channel.closed == Some(true))
    }

    /// 探测失败累计：大房间连续失败达上限即作废（旧频道不再终身复用）。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn note_channel_failure(&self, channel_id: &str) -> bool {
        self.note_channel_failure_with_cache(channel_id, None)
    }

    /// 探测失败累计：达上限作废大房间归属，并同步失效 `RoomCache`，避免下轮重解析再拿到旧频道。
    pub(super) fn note_channel_failure_with_cache(
        &self,
        channel_id: &str,
        cache: Option<&crate::room::RoomCache>,
    ) -> bool {
        let mut guard = self.lock();
        let hit = guard
            .channels
            .iter()
            .find(|(_, channel)| channel.channel_id == channel_id)
            .map(|(user_id, channel)| (user_id.clone(), channel.clone()));
        let Some((user_id, channel)) = hit else {
            return false;
        };
        let count = channel.fail_count.unwrap_or(0) + 1;
        if count < CHANNEL_FAIL_LIMIT {
            if let Some(entry) = guard.channels.get_mut(&user_id) {
                entry.fail_count = Some(count);
            }
            return true;
        }
        // 作废重解析：置空占位且 resolved_at = 0，下一轮立即重解析，不必等占位 TTL
        self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
        guard.channels.insert(
            user_id.clone(),
            StoredChannel {
                server_id: String::new(),
                channel_id: String::new(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        drop(guard);
        if let Some(cache) = cache
            && let Ok(user_id_num) = user_id.parse::<i64>()
        {
            cache.invalidate_channel(user_id_num);
        }
        self.persist();
        log_line(&format!(
            "[pocket-unread] 大房间频道连续探测失败，作废重解析 user={user_id} channel={}",
            channel.channel_id
        ));
        true
    }

    /// 探测成功即清零失败计数。
    pub(super) fn clear_channel_failure(&self, channel_id: &str) -> bool {
        let mut guard = self.lock();
        let mut touched = false;
        // 分两次借用：同一个 guard 上不能同时可变借两个字段的迭代器
        let channels = &mut guard.channels;
        for channel in channels.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        let small = &mut guard.small_channels;
        for channel in small.values_mut() {
            if channel.channel_id == channel_id && channel.fail_count.is_some() {
                channel.fail_count = None;
                touched = true;
            }
        }
        touched
    }

    /// 成员的小房间频道（未发现 / 已作废时为 `None`）。
    pub fn small_channel(&self, user_id: i64) -> Option<SmallChannelInfo> {
        let guard = self.lock();
        let channel = guard.small_channels.get(&user_id.to_string())?;
        if channel.channel_id.is_empty() {
            return None;
        }
        Some(SmallChannelInfo {
            server_id: channel.server_id.clone(),
            channel_id: channel.channel_id.clone(),
            channel_name: channel.channel_name.clone(),
            channel_pocket_type: channel.channel_pocket_type,
            pocket_access_mode: channel.pocket_access_mode,
            closed: channel.closed,
            bg_img: channel.bg_img.clone(),
            user_chat_config_bg_img: channel.user_chat_config_bg_img.clone(),
            room_bg_img: channel.room_bg_img.clone(),
            bubble_id: channel.bubble_id.clone(),
        })
    }

    /// 作废成员的小房间归属（房主更新小房间后旧频道会失效）。
    ///
    /// 清掉该频道的未读 / 水位 / 触发锚，并放开该 server 的发现间隔让下一轮立刻重找；
    /// 大房间不动。
    pub fn invalidate_small_channel(&self, user_id: i64) -> bool {
        let removed = {
            let mut guard = self.lock();
            let removed = guard.small_channels.remove(&user_id.to_string());
            if let Some(channel) = &removed {
                self.clear_channel_runtime_with_maps(&mut guard, &channel.channel_id);
                guard.small_discover_at.remove(&channel.server_id);
            }
            removed
        };
        match removed {
            Some(channel) => {
                self.persist();
                log_line(&format!(
                    "[pocket-unread] 作废小房间归属 user={user_id} channel={}",
                    channel.channel_id
                ));
                true
            }
            None => false,
        }
    }

    /// 同步小房间门禁定性（`None` = 无门禁）：只更新已发现的小房间条目，
    /// 门禁解除时一并清掉该频道的权限拒绝冷却。
    pub fn sync_small_channel_gate(&self, channel_id: &str, gate: Option<&str>) {
        if channel_id.is_empty() {
            return;
        }
        let mut changed = false;
        {
            let mut guard = self.lock();
            for channel in guard.small_channels.values_mut() {
                if channel.channel_id != channel_id {
                    continue;
                }
                match gate {
                    None => {
                        if channel.gate.is_some() {
                            channel.gate = None;
                            changed = true;
                        }
                    }
                    Some(kind) => {
                        if channel.gate.as_deref() != Some(kind) {
                            channel.gate = Some(kind.to_string());
                            changed = true;
                        }
                    }
                }
            }
        }
        if gate.is_none() {
            self.clear_access_denied(channel_id);
        }
        if changed {
            self.persist();
            log_line(&format!(
                "[pocket-unread] 小房间门禁已同步 channel={channel_id} gate={}",
                gate.unwrap_or("none")
            ));
        }
    }

    /// 标记小房间频道暂无权限（403 / 权限拒绝）：冷却期内跳过探测。
    pub fn mark_small_channel_access_denied(&self, channel_id: &str) {
        if channel_id.is_empty() {
            return;
        }
        self.note_access_denied(channel_id);
    }

    /// 重新发现成员的小房间并返回结果。
    ///
    /// `force = false` 走 server 级间隔（反复选中同一成员不会反复打接口）；
    /// `force = true` 用于频道刚失效——立刻枚举，不等检测轮。
    pub async fn refresh_small_channel(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        user_id: i64,
        force: bool,
        official_ids: &[i64],
    ) -> Result<Option<SmallChannelInfo>, String> {
        if !pocket.authorized() {
            return Ok(None);
        }
        // 临时房间 / 未关注成员没有大房间缓存：临时解析一次参与本轮枚举，不写入关注频道缓存
        let needs_extra = self
            .lock()
            .channels
            .get(&user_id.to_string())
            .map(|channel| channel.channel_id.is_empty())
            .unwrap_or(true);
        let mut extra_channel: Option<(i64, String, String)> = None;
        if needs_extra {
            match crate::room::room_channel_cached(cache, pocket, user_id).await {
                Ok(channel) => {
                    let server_id = loose_text(channel.get("serverId"));
                    let channel_id = loose_text(channel.get("channelId"));
                    if !server_id.is_empty() && !channel_id.is_empty() {
                        extra_channel = Some((user_id, server_id, channel_id));
                    }
                }
                Err(err) => {
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    log_line(&format!(
                        "[pocket-unread] 临时成员大房间解析失败，跳过小房间发现 user={user_id}: {err}"
                    ));
                }
            }
        }
        self.discover_small_channels(
            pocket,
            cache,
            Some(user_id),
            force,
            official_ids,
            extra_channel.as_ref(),
        )
        .await?;
        Ok(self.small_channel(user_id))
    }

    /// 主动发现小房间（门禁频道）。
    ///
    /// 用 `server/detail` 枚举该 server 的全部频道，逐个 `room/info` 试探：正常回包是普通频道
    /// 或已解锁小房间，被暗号 / 赠送鸡腿门禁拦下即小房间（未通过门禁的账号拿不到 `channelInfo`）。
    /// 只枚举「一个 server 下只有一个关注成员」的情况，多成员共用时无法归属。
    #[allow(clippy::too_many_arguments)]
    pub async fn discover_small_channels(
        &self,
        pocket: &PocketAccount,
        cache: &crate::room::RoomCache,
        targets: Option<i64>,
        force: bool,
        official_ids: &[i64],
        extra_channel: Option<&(i64, String, String)>,
    ) -> Result<bool, String> {
        struct DiscoverEntry {
            server_id: String,
            owners: Vec<String>,
            target_owners: Vec<String>,
            main_channels: HashSet<String>,
        }
        let target_key = targets.map(|id| id.to_string());
        let now = now_millis();
        let official_set: HashSet<String> = official_ids.iter().map(i64::to_string).collect();
        let previews: Vec<Value> = self.lock().previews.clone();
        let uncertain_servers: HashSet<String> = self
            .uncertain_discover_servers
            .lock()
            .map(|set| set.clone())
            .unwrap_or_default();
        let (grouped, checked_map, small_channel_keys): (
            Vec<DiscoverEntry>,
            BTreeMap<String, i64>,
            HashSet<String>,
        ) = {
            let guard = self.lock();
            // 临时房间 / 未进入关注名单的成员：用本轮临时解析的大房间频道参与枚举，不写入 channels
            let mut channels: BTreeMap<String, (String, String)> = guard
                .channels
                .iter()
                .filter(|(_, channel)| {
                    !channel.server_id.is_empty() && !channel.channel_id.is_empty()
                })
                .map(|(user_id, channel)| {
                    (
                        user_id.clone(),
                        (channel.server_id.clone(), channel.channel_id.clone()),
                    )
                })
                .collect();
            if let Some((extra_user_id, server_id, channel_id)) = extra_channel {
                channels
                    .entry(extra_user_id.to_string())
                    .or_insert_with(|| (server_id.clone(), channel_id.clone()));
            }
            let mut owners_by_server: HashMap<String, Vec<String>> = HashMap::new();
            for (user_id, (server_id, _)) in &channels {
                owners_by_server
                    .entry(server_id.clone())
                    .or_default()
                    .push(user_id.clone());
            }
            let mut by_server: Vec<DiscoverEntry> = Vec::new();
            let mut index: HashMap<String, usize> = HashMap::new();
            for (user_id, (server_id, _)) in &channels {
                if let Some(target) = &target_key
                    && user_id != target
                {
                    continue;
                }
                let entry_index = match index.get(server_id) {
                    Some(index) => *index,
                    None => {
                        let owners = owners_by_server.get(server_id).cloned().unwrap_or_default();
                        let mut main_channels = HashSet::new();
                        for owner in &owners {
                            if let Some((_, main)) = channels.get(owner)
                                && !main.is_empty()
                            {
                                main_channels.insert(main.clone());
                            }
                        }
                        let position = by_server.len();
                        index.insert(server_id.clone(), position);
                        by_server.push(DiscoverEntry {
                            server_id: server_id.clone(),
                            owners,
                            target_owners: Vec::new(),
                            main_channels,
                        });
                        position
                    }
                };
                let entry = &mut by_server[entry_index];
                if !entry.target_owners.contains(user_id) {
                    entry.target_owners.push(user_id.clone());
                }
            }
            (
                by_server,
                guard.small_discover_at.clone(),
                guard.small_channels.keys().cloned().collect(),
            )
        };

        let eligible: Vec<DiscoverEntry> = grouped
            .into_iter()
            .filter(|entry| {
                if force {
                    return true;
                }
                // 用户点选成员（targets）触发的发现：若上次是瞬态失败，绕过 5 分钟间隔立即重试
                let user_retry = targets.is_some() && uncertain_servers.contains(&entry.server_id);
                if user_retry {
                    return true;
                }
                // 官方账号副频道以前被误排除，可能留下「刚枚举过但没记录」的缓存：
                // 点选官方账号且尚无小房间记录时绕过一次间隔
                let official_unresolved = targets.is_some()
                    && entry.target_owners.iter().any(|owner| {
                        target_key.as_deref() == Some(owner.as_str())
                            && official_set.contains(owner)
                            && !small_channel_keys.contains(owner)
                    });
                if official_unresolved {
                    return true;
                }
                !checked_map
                    .get(&entry.server_id)
                    .map(|checked_at| now - *checked_at <= SMALL_DISCOVER_TTL_MS)
                    .unwrap_or(false)
            })
            .collect();
        if eligible.len() > MAX_DISCOVER_SERVERS_PER_ROUND {
            log_line(&format!(
                "[pocket-unread] 小房间枚举本轮达上限，其余顺延下一轮 {} -> {}",
                eligible.len(),
                MAX_DISCOVER_SERVERS_PER_ROUND
            ));
        }
        let pending: Vec<DiscoverEntry> = eligible
            .into_iter()
            .take(MAX_DISCOVER_SERVERS_PER_ROUND)
            .collect();

        let mut dirty = false;
        let mut timestamps_changed = false;
        for entry in pending {
            let DiscoverEntry {
                server_id,
                owners,
                target_owners,
                main_channels,
            } = entry;
            if self.set_discover_at(&server_id, fresh_discover_at(&server_id)) {
                timestamps_changed = true;
            }
            let detail = match crate::room::server_detail(cache, pocket, &server_id, force).await {
                Ok(detail) => detail,
                Err(err) => {
                    if self.clear_discover_at(&server_id) {
                        timestamps_changed = true;
                    }
                    self.set_discover_uncertain(&server_id, false);
                    if err.contains("登录已过期") || err.contains("登录状态已变更") {
                        return Err(err);
                    }
                    log_line(&format!(
                        "[pocket-unread] 小房间枚举失败（下轮重试）成员={} server={server_id}: {err}",
                        target_owners.join("+")
                    ));
                    continue;
                }
            };
            let mut list = detail.channels;
            let display_owner = target_owners.join("+");
            if list.is_empty() {
                // server/detail 对未加入 / 受限 server 可能回空频道列表，退回复用预览回包里同 server 的频道：
                // 至少能把「有新消息的门禁频道」探测出来，不至于整个 server 永远无法发现小房间
                let mut fallback: Vec<PocketServerChannel> = Vec::new();
                let mut seen_fallback = HashSet::new();
                for item in &previews {
                    if loose_text(item.get("serverId")) != server_id {
                        continue;
                    }
                    let channel_id = loose_text(item.get("channelId"));
                    if channel_id.is_empty()
                        || main_channels.contains(&channel_id)
                        || !seen_fallback.insert(channel_id.clone())
                    {
                        continue;
                    }
                    fallback.push(PocketServerChannel {
                        channel_id,
                        channel_name: loose_text(item.get("starName")),
                        ..Default::default()
                    });
                }
                if !fallback.is_empty() {
                    log_line(&format!(
                        "[pocket-unread] 频道列表为空，改用预览回包兜底候选 {display_owner} {server_id} {} 个",
                        fallback.len()
                    ));
                    list = fallback;
                }
            }
            if list.is_empty() {
                log_line(&format!(
                    "[pocket-unread] 小房间枚举拿到空频道列表（server 可能不属于当前账号） {display_owner} {server_id}"
                ));
                continue;
            }
            let mut found: HashMap<String, AccessibleSmallRoom> = HashMap::new();
            let mut normal_candidates: HashSet<String> = HashSet::new();
            let mut accessible_candidates: HashSet<String> = HashSet::new();
            let mut accessible: HashMap<String, Option<AccessibleSmallRoom>> = HashMap::new();
            let mut unprobed_shared = false;
            let mut uncertain = false;
            for candidate in &list {
                if candidate.channel_id.is_empty() || main_channels.contains(&candidate.channel_id)
                {
                    continue;
                }
                if !is_room_probe_candidate(candidate) {
                    log_line(&format!(
                        "[pocket-unread] 候选非聊天频道，跳过 room/info 探测 {} type={:?}",
                        candidate.channel_id, candidate.channel_type
                    ));
                    continue;
                }
                let candidate_owner = candidate
                    .owner_id
                    .filter(|id| *id > 0)
                    .map(|id| id.to_string());
                if let Some(owner) = &candidate_owner
                    && !owners.contains(owner)
                {
                    log_line(&format!(
                        "[pocket-unread] 候选属于未关注成员，跳过 room/info 探测 {} owner={owner}",
                        candidate.channel_id
                    ));
                    continue;
                }
                if owners.len() > 1 && candidate_owner.is_none() {
                    if !unprobed_shared {
                        log_line(&format!(
                            "[pocket-unread] server 下有多个关注成员且频道缺 ownerId，无法归属，跳过候选探测 {server_id} {}",
                            owners.join("+")
                        ));
                        unprobed_shared = true;
                    }
                    continue;
                }
                let owner_key =
                    candidate_owner.unwrap_or_else(|| owners.first().cloned().unwrap_or_default());
                if owner_key.is_empty()
                    || !target_owners.contains(&owner_key)
                    || found.contains_key(&owner_key)
                {
                    continue;
                }
                // 同一轮 heal 刚探过的结果直接复用，避免重复打 room/info：
                // 关闭历史频道 / 负缓存（非成员或频道不存在）跳过，刚正常回包过的补进 normalCandidates
                if self
                    .lock()
                    .closed_channel_map
                    .contains_key(&candidate.channel_id)
                {
                    log_line(&format!(
                        "[pocket-unread] 候选已登记为关闭历史频道，跳过 room/info 探测 {}",
                        candidate.channel_id
                    ));
                    continue;
                }
                let cached_owner = self.lock().room_owners.get(&candidate.channel_id).cloned();
                if let Some(info) = cached_owner {
                    let owner = info.get("ownerId").and_then(Value::as_i64).unwrap_or(0);
                    let resolved_at = info.get("resolvedAt").and_then(Value::as_i64).unwrap_or(0);
                    if owner == 0 && negative_cache_active(&info, now) {
                        log_line(&format!(
                            "[pocket-unread] 候选命中负缓存，跳过 room/info 探测 {}",
                            candidate.channel_id
                        ));
                        continue;
                    }
                    if owner > 0 && now.saturating_sub(resolved_at) < 5_000 {
                        normal_candidates.insert(candidate.channel_id.clone());
                        let mut meta = RoomOwnerMeta::from_value(&candidate.channel_id, &info);
                        meta.channel_id = candidate.channel_id.clone();
                        meta.server_id = server_id.clone();
                        mark_accessible_small_room(
                            &owner_key,
                            candidate,
                            &meta,
                            &server_id,
                            &official_set,
                            &mut accessible_candidates,
                            &mut accessible,
                        );
                        continue;
                    }
                }
                let candidate_name = if candidate.channel_name.is_empty() {
                    "无名字"
                } else {
                    candidate.channel_name.as_str()
                };
                match crate::room::room_channel_owner(cache, pocket, &candidate.channel_id).await {
                    Ok(info) => {
                        normal_candidates.insert(candidate.channel_id.clone());
                        let meta = RoomOwnerMeta::from_value(&candidate.channel_id, &info);
                        mark_accessible_small_room(
                            &owner_key,
                            candidate,
                            &meta,
                            &server_id,
                            &official_set,
                            &mut accessible_candidates,
                            &mut accessible,
                        );
                        log_line(&format!(
                            "[pocket-unread] 候选非小房间：room/info 正常回包 {} {candidate_name} owner={}",
                            candidate.channel_id, meta.owner_id
                        ));
                    }
                    Err(err) => {
                        if err.is_login_expired() {
                            return Err(err.to_string());
                        }
                        if let Some(gate) = err.small_room_gate() {
                            found.insert(
                                owner_key.clone(),
                                AccessibleSmallRoom {
                                    channel_id: candidate.channel_id.clone(),
                                    channel_name: (!candidate.channel_name.is_empty())
                                        .then(|| candidate.channel_name.clone()),
                                    gate: Some(gate.kind.as_str().to_string()),
                                    ..Default::default()
                                },
                            );
                            log_line(&format!(
                                "[pocket-unread] 候选命中小房间 {} {candidate_name} gate={}",
                                candidate.channel_id,
                                gate.kind.as_str()
                            ));
                            if found.len() >= target_owners.len() {
                                break;
                            }
                            continue;
                        }
                        // 瞬态服务端错误（500 / 网络）不能当成「这个频道不是小房间」：标记本轮不确定，
                        // 结束时不占用 30 分钟发现间隔，缩短重试避免漏掉新小房间
                        let message = err.message.trim();
                        let definitive = !matches!(err.gate.kind, RoomGateKind::Unknown)
                            || message.contains("频道不存在")
                            || message.contains("关闭");
                        if !definitive {
                            uncertain = true;
                            let short: String = message.chars().take(80).collect();
                            log_line(&format!(
                                "[pocket-unread] 候选探测瞬态失败（缩短重试） {} {candidate_name} {short}",
                                candidate.channel_id
                            ));
                            continue;
                        }
                        let short: String = message.chars().take(80).collect();
                        log_line(&format!(
                            "[pocket-unread] 候选不可用（跳过） {} {candidate_name} {short}",
                            candidate.channel_id
                        ));
                    }
                }
            }

            for (owner_key, item) in accessible {
                if let Some(item) = item
                    && !found.contains_key(&owner_key)
                {
                    found.insert(owner_key, item);
                }
            }
            let list_ids: HashSet<&str> =
                list.iter().map(|item| item.channel_id.as_str()).collect();
            let mut invalidated = false;
            {
                let mut guard = self.lock();
                for (owner_key, item) in &found {
                    let existing = guard.small_channels.get(owner_key).cloned();
                    if let Some(existing_ref) = &existing
                        && existing_ref.channel_id == item.channel_id
                    {
                        let mut changed = false;
                        // 门禁种类可能变（暗号 / 鸡腿之间互转，或变为已解锁 / 已关闭）
                        if existing_ref.gate != item.gate {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.gate = item.gate.clone();
                            }
                            changed = true;
                            log_line(&format!(
                                "[pocket-unread] 小房间门禁变化 {owner_key} {} {:?}",
                                item.channel_id, item.gate
                            ));
                        }
                        if let Some(closed) = item.closed
                            && existing_ref.closed != Some(closed)
                        {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.closed = Some(closed);
                            }
                            changed = true;
                            if closed {
                                guard.unread_channels.remove(&item.channel_id);
                            }
                            log_line(&format!(
                                "[pocket-unread] 小房间关闭状态变化 {owner_key} {} closed={closed}",
                                item.channel_id
                            ));
                        } else if item.closed.is_none()
                            && item.gate.is_some()
                            && existing_ref.closed.is_some()
                        {
                            if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                                entry.closed = None;
                            }
                            changed = true;
                            log_line(&format!(
                                "[pocket-unread] 小房间门禁重新生效，清除旧关闭状态 {owner_key} {} {:?}",
                                item.channel_id, item.gate
                            ));
                        }
                        if let Some(entry) = guard.small_channels.get_mut(owner_key) {
                            if let Some(channel_name) = &item.channel_name
                                && entry.channel_name.as_ref() != Some(channel_name)
                            {
                                entry.channel_name = Some(channel_name.clone());
                                changed = true;
                            }
                            if let Some(channel_pocket_type) = item.channel_pocket_type
                                && entry.channel_pocket_type != Some(channel_pocket_type)
                            {
                                entry.channel_pocket_type = Some(channel_pocket_type);
                                changed = true;
                            }
                            if let Some(pocket_access_mode) = item.pocket_access_mode
                                && entry.pocket_access_mode != Some(pocket_access_mode)
                            {
                                entry.pocket_access_mode = Some(pocket_access_mode);
                                changed = true;
                            }
                            if let Some(has_msg_board) = item.has_msg_board
                                && entry.has_msg_board != Some(has_msg_board)
                            {
                                entry.has_msg_board = Some(has_msg_board);
                                changed = true;
                            }
                            if let Some(server_type) = item.server_type
                                && entry.server_type != Some(server_type)
                            {
                                entry.server_type = Some(server_type);
                                changed = true;
                            }
                            if let Some(bg_img) = &item.bg_img
                                && entry.bg_img.as_ref() != Some(bg_img)
                            {
                                entry.bg_img = Some(bg_img.clone());
                                changed = true;
                            }
                            if let Some(bg_img) = &item.user_chat_config_bg_img
                                && entry.user_chat_config_bg_img.as_ref() != Some(bg_img)
                            {
                                entry.user_chat_config_bg_img = Some(bg_img.clone());
                                changed = true;
                            }
                            if let Some(bg_img) = &item.room_bg_img
                                && entry.room_bg_img.as_ref() != Some(bg_img)
                            {
                                entry.room_bg_img = Some(bg_img.clone());
                                changed = true;
                            }
                            if let Some(bubble_id) = &item.bubble_id
                                && entry.bubble_id.as_ref() != Some(bubble_id)
                            {
                                entry.bubble_id = Some(bubble_id.clone());
                                changed = true;
                            }
                        }
                        if changed {
                            dirty = true;
                        }
                        continue;
                    }
                    let previous = existing
                        .map(|item| item.channel_id)
                        .filter(|channel_id| !channel_id.is_empty());
                    if let Some(previous) = previous {
                        self.clear_channel_runtime_with_maps(&mut guard, &previous);
                    }
                    guard.small_channels.insert(
                        owner_key.clone(),
                        StoredChannel {
                            server_id: server_id.clone(),
                            channel_id: item.channel_id.clone(),
                            resolved_at: now_millis(),
                            fail_count: None,
                            negative_source: None,
                            gate: item.gate.clone(),
                            channel_pocket_type: item.channel_pocket_type,
                            pocket_access_mode: item.pocket_access_mode,
                            has_msg_board: item.has_msg_board,
                            closed: item.closed,
                            server_type: item.server_type,
                            channel_name: item.channel_name.clone(),
                            bg_img: item.bg_img.clone(),
                            user_chat_config_bg_img: item.user_chat_config_bg_img.clone(),
                            room_bg_img: item.room_bg_img.clone(),
                            bubble_id: item.bubble_id.clone(),
                        },
                    );
                    dirty = true;
                    log_line(&format!(
                        "[pocket-unread] 小房间主动发现 {owner_key} -> {} gate={:?}",
                        item.channel_id, item.gate
                    ));
                }
                // 旧频道已不在 server 的频道列表里 = 确实被删了（房主「只删不建」）。
                for owner_key in &target_owners {
                    if found.contains_key(owner_key) {
                        continue;
                    }
                    let stale = guard
                        .small_channels
                        .get(owner_key)
                        .map(|channel| channel.channel_id.clone())
                        .unwrap_or_default();
                    if stale.is_empty() {
                        continue;
                    }
                    if !list_ids.contains(stale.as_str()) {
                        guard.small_channels.remove(owner_key);
                        self.clear_channel_runtime_with_maps(&mut guard, &stale);
                        dirty = true;
                        invalidated = true;
                        log_line(&format!(
                            "[pocket-unread] 小房间已不存在（列表中已无该频道），作废旧记录 {owner_key} {stale}"
                        ));
                    } else if normal_candidates.contains(&stale)
                        && !accessible_candidates.contains(&stale)
                    {
                        // 频道还在列表里但 room/info 正常回包且不是可归属聊天频道 = 不再是小房间，旧归属一并作废
                        guard.small_channels.remove(owner_key);
                        self.clear_channel_runtime_with_maps(&mut guard, &stale);
                        dirty = true;
                        invalidated = true;
                        log_line(&format!(
                            "[pocket-unread] 小房间已不是可归属聊天频道，作废旧记录 {owner_key} {stale}"
                        ));
                    }
                }
            }
            // 作废会放开该 server 的发现间隔（为了尽快重找），这里重新占用：
            // 已经枚举过一遍且确认没有，不必下一轮再打一次。
            if invalidated && self.set_discover_at(&server_id, fresh_discover_at(&server_id)) {
                timestamps_changed = true;
            }
            if uncertain {
                // 瞬态失败不按整轮 TTL 锁死：把上次枚举时刻往前拨，5 分钟后重试
                if self.set_discover_at(
                    &server_id,
                    now_millis() - SMALL_DISCOVER_TTL_MS + SMALL_DISCOVER_RETRY_MS,
                ) {
                    timestamps_changed = true;
                }
                self.set_discover_uncertain(&server_id, true);
                log_line(&format!(
                    "[pocket-unread] 候选探测存在瞬态失败，缩短该 server 的重试间隔 {display_owner} {server_id}"
                ));
            } else {
                self.set_discover_uncertain(&server_id, false);
                if found.is_empty() && !invalidated {
                    log_line(&format!(
                        "[pocket-unread] 该 server 未发现小房间（列表里没有要求暗号 / 赠送鸡腿的频道） {display_owner} {server_id}"
                    ));
                }
            }
        }

        if dirty || timestamps_changed {
            self.persist();
        }
        Ok(dirty || timestamps_changed)
    }
}
