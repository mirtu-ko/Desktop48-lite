use crate::room::ROOM_MESSAGE_LIMIT;

use super::*;

impl UnreadTracker {
    /// 设置成员提醒：三项全关时删除条目；首次开启小房间提醒必须已有无门禁缓存。
    pub fn set_room_alerts(&self, user_id: i64, prefs: PocketRoomAlerts) -> Result<(), String> {
        if user_id <= 0 {
            return Err("提醒设置无效".to_string());
        }
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if identity.is_empty() {
            return Err("请先登录口袋48账号".to_string());
        }
        let keep = prefs.room || prefs.live || prefs.small == Some(true);
        {
            let mut guard = self.lock();
            if prefs.small == Some(true) {
                let already_enabled = guard
                    .alerts_by_user_id
                    .get(&identity)
                    .and_then(|group| group.get(&user_id.to_string()))
                    .is_some_and(|old| old.small == Some(true));
                if !already_enabled
                    && !guard
                        .small_channels
                        .get(&user_id.to_string())
                        .is_some_and(small_channel_alert_ready)
                {
                    return Err("请先解锁该成员的小房间".to_string());
                }
            }
            if keep {
                guard
                    .alerts_by_user_id
                    .entry(identity.clone())
                    .or_default()
                    .insert(user_id.to_string(), prefs);
            } else if let Some(group) = guard.alerts_by_user_id.get_mut(&identity) {
                group.remove(&user_id.to_string());
                if group.is_empty() {
                    guard.alerts_by_user_id.remove(&identity);
                }
            }
        }
        self.persist();
        Ok(())
    }

    pub fn room_alert_preferences(&self, user_id: i64) -> Option<PocketRoomAlerts> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        self.lock()
            .alerts_by_user_id
            .get(&identity)
            .and_then(|group| group.get(&user_id.to_string()))
            .cloned()
    }

    /// 当前账号缓存里可提醒的小房间频道（只作候选；投递前仍需复核）。
    pub fn small_alert_channel(&self, user_id: i64) -> Option<(String, String)> {
        let guard = self.lock();
        let channel = guard.small_channels.get(&user_id.to_string())?;
        small_channel_alert_ready(channel)
            .then(|| (channel.server_id.clone(), channel.channel_id.clone()))
    }

    /// 当前激活账号条目下的口袋身份 userId。
    pub fn set_active_identity(&self, identity: &str) {
        *self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = identity.trim().to_string();
    }

    /// 当前身份已开启任一提醒的成员；小房间是否可用按门禁与关闭态判断。
    pub fn room_alert_members(&self) -> Vec<PocketRoomAlertMember> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let Some(alerts) = guard.alerts_by_user_id.get(&identity) else {
            return Vec::new();
        };
        alerts
            .iter()
            .filter(|(_, prefs)| prefs.room || prefs.live || prefs.small == Some(true))
            .filter_map(|(key, _)| {
                let user_id = key.parse::<i64>().ok()?;
                let small_unlocked = guard
                    .small_channels
                    .get(key)
                    .is_some_and(small_channel_alert_ready);
                Some(PocketRoomAlertMember {
                    user_id,
                    name: String::new(),
                    small_unlocked,
                })
            })
            .collect()
    }

    /// 已开启“个人开播”提醒的成员 userId。
    pub fn live_alert_user_ids(&self) -> Vec<i64> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let mut ids: Vec<i64> = guard
            .alerts_by_user_id
            .get(&identity)
            .into_iter()
            .flat_map(|alerts| alerts.iter())
            .filter(|(_, prefs)| prefs.live)
            .filter_map(|(key, _)| key.parse::<i64>().ok())
            .collect();
        ids.sort_unstable();
        ids
    }

    /// 需要后台 QChat 覆盖的频道：提醒开启的优先；未开提醒的后续也可用于实时未读。
    pub fn push_targets(&self) -> Vec<RoomAlertTarget> {
        let identity = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let guard = self.lock();
        let prefs = guard.alerts_by_user_id.get(&identity);
        let mut targets = Vec::new();
        for (key, channel) in &guard.channels {
            let Ok(user_id) = key.parse::<i64>() else {
                continue;
            };
            if channel.channel_id.is_empty()
                || channel.server_id.is_empty()
                || channel.closed == Some(true)
            {
                continue;
            }
            targets.push(RoomAlertTarget {
                user_id,
                kind: "room",
                server_id: channel.server_id.clone(),
                channel_id: channel.channel_id.clone(),
                channel_name: target_channel_name(&guard, channel),
                notify_message: prefs
                    .and_then(|group| group.get(key))
                    .is_some_and(|prefs| prefs.room),
            });
        }
        for (key, channel) in &guard.small_channels {
            let Ok(user_id) = key.parse::<i64>() else {
                continue;
            };
            if !small_channel_alert_ready(channel) {
                continue;
            }
            targets.push(RoomAlertTarget {
                user_id,
                kind: "small",
                server_id: channel.server_id.clone(),
                channel_id: channel.channel_id.clone(),
                channel_name: target_channel_name(&guard, channel),
                notify_message: prefs
                    .and_then(|group| group.get(key))
                    .is_some_and(|prefs| prefs.small == Some(true)),
            });
        }
        targets.sort_by(|a, b| {
            b.notify_message
                .cmp(&a.notify_message)
                .then_with(|| a.key().cmp(&b.key()))
        });
        targets
    }

    pub fn alert_targets(&self) -> Vec<RoomAlertTarget> {
        self.push_targets()
            .into_iter()
            .filter(|target| target.notify_message)
            .collect()
    }

    /// 把从 `room/info` 或 `server/detail` 拿到的非空频道名写回频道缓存，供通知标题复用。
    pub fn remember_channel_name(&self, server_id: &str, channel_id: &str, name: &str) -> bool {
        let channel_id = channel_id.trim();
        let name = name.trim();
        if channel_id.is_empty() || name.is_empty() {
            return false;
        }
        let server_id = server_id.trim();
        let mut changed = false;
        {
            let mut guard = self.lock();
            let state = &mut *guard;
            for channel in state
                .channels
                .values_mut()
                .chain(state.small_channels.values_mut())
            {
                if channel.channel_id == channel_id
                    && (server_id.is_empty() || channel.server_id == server_id)
                    && channel.channel_name.as_deref() != Some(name)
                {
                    channel.channel_name = Some(name.to_string());
                    changed = true;
                }
            }
        }
        if changed {
            self.persist();
        }
        changed
    }

    /// 批量把 `server/detail` 的频道名同步到同 server 的已登记大/小房间。
    pub fn remember_server_channel_names(
        &self,
        server_id: &str,
        channels: &[PocketServerChannel],
    ) -> bool {
        let server_id = server_id.trim();
        if server_id.is_empty() || channels.is_empty() {
            return false;
        }
        let names: HashMap<&str, &str> = channels
            .iter()
            .filter_map(|channel| {
                let id = channel.channel_id.trim();
                let name = channel.channel_name.trim();
                (!id.is_empty() && !name.is_empty()).then_some((id, name))
            })
            .collect();
        if names.is_empty() {
            return false;
        }
        let mut changed = false;
        {
            let mut guard = self.lock();
            let state = &mut *guard;
            for channel in state
                .channels
                .values_mut()
                .chain(state.small_channels.values_mut())
            {
                if channel.server_id != server_id || channel.channel_id.is_empty() {
                    continue;
                }
                if let Some(&name) = names.get(channel.channel_id.as_str())
                    && channel.channel_name.as_deref() != Some(name)
                {
                    channel.channel_name = Some(name.to_string());
                    changed = true;
                }
            }
        }
        if changed {
            self.persist();
        }
        changed
    }

    /// QChat 实时消息进入未读状态机：只计房主（成员视图口径）发言，按消息 ID 去重。
    pub fn record_push_message(
        &self,
        channel_id: &str,
        sender_user_id: i64,
        msg_id_server: &str,
        msg_id_client: &str,
        raw_time: i64,
    ) -> PushRecordOutcome {
        if channel_id.is_empty()
            || sender_user_id <= 0
            || sender_user_id.to_string() == OFFICIAL_POCKET_USER_ID
        {
            return PushRecordOutcome::Ignored;
        }
        let now = now_millis();
        let Some(msg_time) = normalize_fresh_timestamp(raw_time, now) else {
            return PushRecordOutcome::Ignored;
        };
        let msg_id_server = match msg_id_server.trim() {
            "0" => "",
            id => id,
        };
        let msg_id_client = match msg_id_client.trim() {
            "0" => "",
            id => id,
        };
        if msg_id_server.is_empty() && msg_id_client.is_empty() {
            return PushRecordOutcome::Ignored;
        }
        let sender_key = sender_user_id.to_string();
        let ids: Vec<String> = [("s", msg_id_server), ("c", msg_id_client)]
            .into_iter()
            .filter(|(_, id)| !id.is_empty())
            .map(|(kind, id)| format!("{channel_id}:{kind}:{id}"))
            .collect();
        let kind = {
            let guard = self.lock();
            let big = guard.channels.get(&sender_key).is_some_and(|channel| {
                channel.channel_id == channel_id && channel.closed != Some(true)
            });
            let small = guard
                .small_channels
                .get(&sender_key)
                .is_some_and(|channel| {
                    channel.channel_id == channel_id && small_channel_alert_ready(channel)
                });
            if big {
                "room"
            } else if small {
                "small"
            } else {
                return PushRecordOutcome::Ignored;
            }
        };
        {
            let Ok(mut seen) = self.push_seen.lock() else {
                return PushRecordOutcome::Ignored;
            };
            if ids.iter().any(|id| seen.contains(id)) {
                return PushRecordOutcome::Ignored;
            }
            for id in &ids {
                seen.insert(id.clone());
            }
        }
        let pushed = ReadMark {
            msg_time,
            msg_id_server: msg_id_server.to_string(),
        };
        // 正在观看且页面已就绪：先暂存 2 秒，等渲染层贴底 markRead 确认。
        {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(room) = viewing.as_mut()
                && room.user_id == sender_user_id
                && room.kind == kind
            {
                let entry = room.pending.get_or_insert_with(|| PendingViewedMessage {
                    channel_id: channel_id.to_string(),
                    mark: pushed.clone(),
                    count: 0,
                });
                if entry.channel_id != channel_id {
                    *entry = PendingViewedMessage {
                        channel_id: channel_id.to_string(),
                        mark: pushed.clone(),
                        count: 0,
                    };
                }
                entry.count = (entry.count + 1).min(ROOM_MESSAGE_LIMIT);
                if pushed.msg_time > entry.mark.msg_time
                    || (pushed.msg_time == entry.mark.msg_time
                        && pushed.msg_id_server > entry.mark.msg_id_server)
                {
                    entry.mark = pushed;
                }
                if let Ok(mut epochs) = self.mark_epoch.lock() {
                    *epochs.entry(channel_id.to_string()).or_insert(0) += 1;
                }
                return PushRecordOutcome::Buffered;
            }
        }
        if self.add_pushed_unread(sender_user_id, kind, channel_id, pushed, 1) {
            PushRecordOutcome::Counted
        } else {
            PushRecordOutcome::Ignored
        }
    }

    fn add_pushed_unread(
        &self,
        user_id: i64,
        kind: &str,
        channel_id: &str,
        pushed: ReadMark,
        count: i64,
    ) -> bool {
        let user_key = user_id.to_string();
        let mut guard = self.lock();
        let channel_ok = if kind == "small" {
            guard.small_channels.get(&user_key).is_some_and(|channel| {
                channel.channel_id == channel_id && small_channel_alert_ready(channel)
            })
        } else {
            guard.channels.get(&user_key).is_some_and(|channel| {
                channel.channel_id == channel_id && channel.closed != Some(true)
            })
        };
        if !channel_ok || guard.pending_align.contains(channel_id) {
            return false;
        }
        let mark = guard.read_marks.get(channel_id).cloned().or_else(|| {
            let mark = ReadMark {
                msg_time: pushed.msg_time.saturating_sub(1),
                msg_id_server: String::new(),
            };
            guard
                .read_marks
                .insert(channel_id.to_string(), mark.clone());
            Some(mark)
        });
        let Some(mark) = mark else {
            return false;
        };
        let pushed_id = if !pushed.msg_id_server.is_empty() {
            pushed.msg_id_server.as_str()
        } else {
            ""
        };
        let same_time = pushed.msg_time == mark.msg_time;
        if pushed.msg_time < mark.msg_time
            || (same_time
                && (pushed_id.is_empty()
                    || mark.msg_id_server.is_empty()
                    || pushed_id == mark.msg_id_server))
        {
            return false;
        }
        if let Ok(mut epochs) = self.mark_epoch.lock() {
            *epochs.entry(channel_id.to_string()).or_insert(0) += 1;
        }
        let entry = guard
            .unread_channels
            .entry(channel_id.to_string())
            .or_insert(ChannelUnread {
                count: 0,
                latest_time: 0,
            });
        entry.count = entry.count.saturating_add(count).min(ROOM_MESSAGE_LIMIT);
        if pushed.msg_time >= entry.latest_time {
            entry.latest_time = pushed.msg_time;
            guard.pushed_marks.insert(channel_id.to_string(), pushed);
        }
        drop(guard);
        self.persist();
        true
    }

    /// 切换“正在观看”的目标；在同一次锁内取出旧暂存并替换目标，防止切房窗口吞掉新推送。
    pub fn set_viewing(&self, user_id: Option<i64>, kind: &str) -> bool {
        let kind = if kind == "small" { "small" } else { "room" };
        let previous = {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let same = match (viewing.as_ref(), user_id) {
                (Some(room), Some(id)) => room.user_id == id && room.kind == kind,
                (None, None) => true,
                _ => false,
            };
            if same {
                return false;
            }
            let next = user_id.map(|id| ViewedRoom {
                user_id: id,
                kind: kind.to_string(),
                pending: None,
            });
            std::mem::replace(&mut *viewing, next)
        };
        let Some(old) = previous else {
            return false;
        };
        let Some(pending) = old.pending else {
            return false;
        };
        self.add_pushed_unread(
            old.user_id,
            &old.kind,
            &pending.channel_id,
            pending.mark,
            pending.count,
        )
    }

    /// 2 秒贴底确认窗口到期仍未 markRead：把暂存的推送落入正式未读。
    pub fn flush_viewing(&self) -> bool {
        let (user_id, kind, pending) = {
            let mut viewing = self
                .viewing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(room) = viewing.as_mut() else {
                return false;
            };
            let Some(pending) = room.pending.take() else {
                return false;
            };
            (room.user_id, room.kind.clone(), pending)
        };
        self.add_pushed_unread(
            user_id,
            &kind,
            &pending.channel_id,
            pending.mark,
            pending.count,
        )
    }

    pub(super) fn take_viewed_mark(
        &self,
        user_id: i64,
        kind: &str,
        channel_id: &str,
    ) -> Option<ReadMark> {
        let mut viewing = self
            .viewing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let room = viewing.as_mut()?;
        if room.user_id != user_id || room.kind != kind {
            return None;
        }
        let pending = room.pending.as_ref()?;
        if pending.channel_id != channel_id {
            return None;
        }
        room.pending.take().map(|pending| pending.mark)
    }

    pub(super) fn clear_viewing_state(&self) {
        if let Ok(mut viewing) = self.viewing.lock() {
            *viewing = None;
        }
    }
}
