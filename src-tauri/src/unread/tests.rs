use serde_json::json;

use crate::room::{ROOM_MESSAGE_LIMIT, RoomGateKind, RoomInfoError};

use super::marks::{
    apply_read_alignment, clear_all_unread, count_newer, is_access_denied,
    is_permission_denied_message, is_room_probe_candidate, renew_star_map_miss, should_probe_small,
    single_line_error,
};
use super::*;

fn message(id: &str, time: i64, user: &str) -> Value {
    json!({ "msgIdServer": id, "msgTime": time, "userId": user })
}

#[test]
fn count_newer_uses_id_when_available() {
    let list = [
        message("m3", 300, "u1"),
        message("m2", 200, "u1"),
        message("m1", 100, "u1"),
    ];
    let refs: Vec<&Value> = list.iter().collect();
    let mark = ReadMark {
        msg_time: 200,
        msg_id_server: "m2".to_string(),
    };
    assert_eq!(count_newer(&refs, &mark).0, 1, "m3 比 m2 新");
}

#[test]
fn count_newer_falls_back_to_time_and_caps() {
    let list: Vec<Value> = (0..60)
        .map(|index| message("", 1000 - index, "u1"))
        .collect();
    let refs: Vec<&Value> = list.iter().collect();
    let mark = ReadMark {
        msg_time: 0,
        msg_id_server: String::new(),
    };
    // 无 id 时按时刻比较，并封顶在 ROOM_MESSAGE_LIMIT
    assert_eq!(count_newer(&refs, &mark).0, ROOM_MESSAGE_LIMIT);
}

#[test]
fn count_newer_caps_when_mark_is_off_page() {
    let list = [message("m3", 300, "u1"), message("m2", 200, "u1")];
    let refs: Vec<&Value> = list.iter().collect();
    let mark = ReadMark {
        msg_time: 1,
        msg_id_server: "m1".to_string(),
    };
    // 水位那条沉到本页之外：整页都算未读
    assert_eq!(count_newer(&refs, &mark).0, 2);
}

#[test]
fn prune_unfollowed_clears_channels_but_keeps_followed() {
    let dir = std::env::temp_dir().join(format!(
        "d48-prune-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        for (user, channel) in [("63", "c-keep"), ("64", "c-drop")] {
            guard.channels.insert(
                user.to_string(),
                StoredChannel {
                    server_id: "1".to_string(),
                    channel_id: channel.to_string(),
                    resolved_at: 1,
                    fail_count: None,
                    negative_source: None,
                    gate: None,

                    ..Default::default()
                },
            );
        }
        guard.small_channels.insert(
            "65".to_string(),
            StoredChannel {
                server_id: "2".to_string(),
                channel_id: "c-small".to_string(),
                resolved_at: 1,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        for channel in ["c-keep", "c-drop", "c-small"] {
            guard.unread_channels.insert(
                channel.to_string(),
                ChannelUnread {
                    count: 1,
                    latest_time: 1,
                },
            );
            guard.read_marks.insert(
                channel.to_string(),
                ReadMark {
                    msg_time: 1,
                    msg_id_server: "m".to_string(),
                },
            );
            guard.seen_keys.insert(channel.to_string(), "k".to_string());
        }
    }

    let keep: HashSet<String> = ["63".to_string()].into_iter().collect();
    let (changed, dirty) = tracker.prune_unfollowed(&keep);
    assert!(changed, "被摘掉的频道有未读，快照应变化");
    assert!(dirty, "缓存变了就要落盘");
    {
        let guard = tracker.lock();
        assert!(guard.channels.contains_key("63"));
        assert!(!guard.channels.contains_key("64"));
        assert!(!guard.small_channels.contains_key("65"));
        assert!(guard.unread_channels.contains_key("c-keep"));
        for channel in ["c-drop", "c-small"] {
            assert!(!guard.unread_channels.contains_key(channel));
            assert!(!guard.read_marks.contains_key(channel));
            assert!(!guard.seen_keys.contains_key(channel));
        }
    }
    // 没有可摘的：既不算变化也不写盘
    let (changed, dirty) = tracker.prune_unfollowed(&keep);
    assert!(!changed && !dirty);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn aggregate_only_reports_positive_counts() {
    let mut state = StoredUnread::default();
    state.channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "1213763".to_string(),
            channel_id: "1361347".to_string(),
            resolved_at: 0,
            fail_count: None,
            negative_source: None,
            gate: None,

            ..Default::default()
        },
    );
    state.unread_channels.insert(
        "1361347".to_string(),
        ChannelUnread {
            count: 3,
            latest_time: 500,
        },
    );
    state.unread_channels.insert(
        "unowned".to_string(),
        ChannelUnread {
            count: 9,
            latest_time: 600,
        },
    );
    let rooms = aggregate(&state);
    assert_eq!(rooms.len(), 1, "无归属频道不进快照");
    assert_eq!(rooms["63"].count, 3);
    assert_eq!(rooms["63"].big_count, 3);
    assert_eq!(rooms["63"].small_count, 0);
    assert_eq!(rooms["63"].latest_time, 500);
}

#[test]
fn reconcile_moves_unread_to_new_channel() {
    let dir = std::env::temp_dir().join(format!(
        "d48-reconcile-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "old".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.unread_channels.insert(
            "old".to_string(),
            ChannelUnread {
                count: 5,
                latest_time: 1,
            },
        );
    }
    // 换成新频道：未读要从旧频道摘掉
    assert!(tracker.reconcile_channel(63, "1", "new"));
    {
        let guard = tracker.lock();
        assert_eq!(guard.channels["63"].channel_id, "new");
        assert!(!guard.unread_channels.contains_key("old"));
    }
    // 同一频道再校正：无变化
    assert!(!tracker.reconcile_channel(63, "1", "new"));
    // 未登记成员：不写缓存（否则会被 ensureChannels 当「已取关」删掉）
    assert!(!tracker.reconcile_channel(999, "1", "x"));
    assert!(!tracker.lock().channels.contains_key("999"));
    // 解析回空 = 房间关闭：清空占位并清未读
    tracker.lock().unread_channels.insert(
        "new".to_string(),
        ChannelUnread {
            count: 2,
            latest_time: 2,
        },
    );
    assert!(tracker.reconcile_channel(63, "", ""));
    {
        let guard = tracker.lock();
        assert!(guard.channels["63"].channel_id.is_empty());
        assert!(guard.unread_channels.is_empty());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn channel_failure_invalidates_after_limit() {
    let dir = std::env::temp_dir().join(format!(
        "d48-fail-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    tracker.lock().channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "1".to_string(),
            channel_id: "ch".to_string(),
            resolved_at: 0,
            fail_count: None,
            negative_source: None,
            gate: None,

            ..Default::default()
        },
    );
    // 前两次只累计，不清空
    for _ in 0..CHANNEL_FAIL_LIMIT - 1 {
        assert!(tracker.note_channel_failure("ch"));
        assert_eq!(tracker.lock().channels["63"].channel_id, "ch");
    }
    // 达上限即作废：置空占位 + resolved_at = 0
    assert!(tracker.note_channel_failure("ch"));
    {
        let guard = tracker.lock();
        assert!(guard.channels["63"].channel_id.is_empty());
        assert_eq!(guard.channels["63"].resolved_at, 0);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mark_read_returns_previous_watermark_for_divider() {
    // 分割线要画在「旧水位那条之后」：mark_read 必须返回**旧**水位，不是新的
    let dir = std::env::temp_dir().join(format!(
        "d48-mark-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "ch".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.read_marks.insert(
            "ch".to_string(),
            ReadMark {
                msg_time: 1000,
                msg_id_server: "m-old".to_string(),
            },
        );
    }
    // 没有未读时直接返回旧水位，不发网络请求
    let pocket = crate::pocket::PocketAccount::load(
        dir.clone(),
        "0123456789abcdef".to_string(),
        reqwest::Client::new(),
        Box::new(crate::pocket::MemoryVault::default()),
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let value = runtime
        .block_on(tracker.mark_read(&pocket, 63, "room"))
        .unwrap()
        .unwrap();
    assert_eq!(value["msgIdServer"], "m-old");
    assert_eq!(value["msgTime"], 1000);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mark_read_ignores_placeholder_id() {
    let dir = std::env::temp_dir().join(format!(
        "d48-mark0-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "ch".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.read_marks.insert(
            "ch".to_string(),
            ReadMark {
                msg_time: 5,
                msg_id_server: "0".to_string(),
            },
        );
    }
    let pocket = crate::pocket::PocketAccount::load(
        dir.clone(),
        "0123456789abcdef".to_string(),
        reqwest::Client::new(),
        Box::new(crate::pocket::MemoryVault::default()),
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let value = runtime
        .block_on(tracker.mark_read(&pocket, 63, "room"))
        .unwrap()
        .unwrap();
    // 占位 id '0' 归一成空串（渲染层据此退回按时刻定位）
    assert_eq!(value["msgIdServer"], "");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn tracker_persists_and_reloads() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "2".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.unread_channels.insert(
            "2".to_string(),
            ChannelUnread {
                count: 5,
                latest_time: 1,
            },
        );
    }
    tracker.persist();
    let reloaded = UnreadTracker::load(&dir);
    assert_eq!(reloaded.snapshot().rooms["63"].count, 5);
    // 清空账号未读：频道缓存保留
    assert!(reloaded.clear_account_unread());
    assert!(reloaded.snapshot().rooms.is_empty());
    let guard = reloaded.lock();
    assert!(guard.channels.contains_key("63"));
    drop(guard);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn logout_clears_previews_but_keeps_channel_cache() {
    // 登出后房间页左列不能还显示上一个账号的预览
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-logout-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "1".to_string(),
                channel_id: "2".to_string(),
                resolved_at: 0,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.unread_channels.insert(
            "2".to_string(),
            ChannelUnread {
                count: 5,
                latest_time: 1,
            },
        );
        guard.previews = vec![serde_json::json!({ "channelId": "2", "text": "hi" })];
        guard
            .read_marks
            .insert("2".to_string(), ReadMark::default());
    }
    tracker.persist();

    let reloaded = UnreadTracker::load(&dir);
    assert!(reloaded.clear_account_unread());
    let snapshot = reloaded.snapshot();
    assert!(snapshot.rooms.is_empty(), "登出后不该还有未读");
    assert!(snapshot.previews.is_empty(), "登出后不该还有房间预览");
    // 频道归属与账号无关，保留下来省一次反查
    assert!(reloaded.lock().channels.contains_key("63"));
    // 重复调用是幂等的：没东西可清就返回 false
    assert!(!reloaded.clear_account_unread());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn bad_file_falls_back_to_empty() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-bad-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(UNREAD_FILE), "{ broken").unwrap();
    let tracker = UnreadTracker::load(&dir);
    assert!(tracker.snapshot().rooms.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn small_rooms_probe_only_on_small_rounds() {
    // 已探过的小房间：小房间轮次探，其余轮次跳过
    assert!(should_probe_small(0, true, false), "首轮就是小房间轮次");
    assert!(should_probe_small(5, true, false));
    for round in 1..5 {
        assert!(!should_probe_small(round, true, false), "第 {round} 轮降频");
    }
    // 从没探过（刚发现）/ 水位对齐挂起：不降频，马上要锚定
    assert!(
        should_probe_small(3, false, false),
        "刚发现的小房间不等 5 轮"
    );
    assert!(
        should_probe_small(3, true, true),
        "挂起对齐的小房间要尽快补"
    );
}

fn info_error(message: &str, kind: RoomGateKind, status: Option<i64>) -> RoomInfoError {
    RoomInfoError {
        message: message.to_string(),
        gate: crate::room::RoomGate {
            kind,
            status,
            message: message.to_string(),
        },
    }
}

#[test]
fn access_denied_does_not_count_as_closed() {
    // 「暂无权限」和各类门禁都证明房间还在，不能当「已关闭」
    for err in [
        info_error("暂无权限访问该频道", RoomGateKind::Unknown, None),
        info_error("", RoomGateKind::Question, None),
        info_error("需赠送鸡腿", RoomGateKind::ChickenLeg, None),
        info_error("获取房间归属失败", RoomGateKind::Contribution, Some(2002)),
    ] {
        assert!(is_access_denied(&err), "{} 不该算关闭", err.message);
    }
}

#[test]
fn real_closure_and_network_errors_keep_the_record() {
    for err in [
        info_error("该房间已关闭", RoomGateKind::Unknown, None),
        info_error("频道不存在", RoomGateKind::Unknown, None),
        info_error("请求超时", RoomGateKind::Unknown, None),
    ] {
        assert!(!is_access_denied(&err), "{} 不该被当成无权限", err.message);
    }
}

#[test]
fn forget_closed_drops_the_stale_record() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-forget-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.closed_channel_map.insert(
            "41128503".to_string(),
            json!({ "serverId": "28889369", "resolvedAt": 1 }),
        );
    }
    assert!(tracker.forget_closed("41128503"));
    assert!(
        tracker.lock().closed_channel_map.is_empty(),
        "无权限的脏登记要清掉"
    );
    assert!(!tracker.forget_closed("41128503"), "重复清理是幂等的");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unread_store_isolates_accounts_and_migrates_legacy_file() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-store", "isolation");
    std::fs::create_dir_all(&dir).unwrap();
    let legacy = serde_json::json!({
        "channels": { "63": { "serverId": "1", "channelId": "c-a", "resolvedAt": 1 } },
        "readMarks": { "c-a": { "msgTime": 1, "msgIdServer": "m" } },
        "seenKeys": { "c-a": "k" },
        "unreadChannels": { "c-a": { "count": 2, "latestTime": 5 } },
    });
    let legacy_path = dir.join(UNREAD_FILE);
    std::fs::write(&legacy_path, serde_json::to_string(&legacy).unwrap()).unwrap();

    let store = UnreadStore::load(&dir);
    assert_eq!(store.current_account_id(), None);
    store.set_active_account(
        Some("acc".to_string()),
        Some("900".to_string()),
        true,
        false,
    );
    assert!(!legacy_path.exists(), "旧版单文件应迁入首个激活账号");
    let acc_path = dir.join("pocket48-unread/acc.json");
    assert!(acc_path.exists());
    {
        let account = store.current_account().unwrap();
        let guard = account.lock();
        assert_eq!(guard.channels["63"].channel_id, "c-a");
        assert_eq!(guard.unread_channels["c-a"].count, 2);
    }

    // 另一个账号有自己的空文件，不受 acc 的数据影响
    store.set_active_account(Some("b".to_string()), Some("901".to_string()), true, false);
    {
        let account = store.current_account().unwrap();
        assert!(account.lock().channels.is_empty());
        let mut guard = account.lock();
        guard.channels.insert(
            "64".to_string(),
            StoredChannel {
                server_id: "2".to_string(),
                channel_id: "c-b".to_string(),
                resolved_at: 1,
                fail_count: None,
                negative_source: None,
                gate: None,

                ..Default::default()
            },
        );
        guard.unread_channels.insert(
            "c-b".to_string(),
            ChannelUnread {
                count: 1,
                latest_time: 1,
            },
        );
        drop(guard);
        account.persist();
    }
    let b_path = dir.join("pocket48-unread/b.json");
    assert!(b_path.exists());
    let b_old = store.current_account().unwrap();
    // 切走后旧 tracker 的在途写入不得落盘
    store.set_active_account(
        Some("acc".to_string()),
        Some("900".to_string()),
        true,
        false,
    );
    {
        let mut guard = b_old.lock();
        guard
            .unread_channels
            .get_mut("c-b")
            .expect("b 的未读应存在")
            .count = 99;
    }
    b_old.persist();
    let stored_b: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&b_path).unwrap()).unwrap();
    assert_eq!(stored_b["unreadChannels"]["c-b"]["count"], 1);

    // 切回 acc 时换身份清未读，但保留频道缓存
    store.set_active_account(Some("acc".to_string()), Some("902".to_string()), true, true);
    let account = store.current_account().unwrap();
    let guard = account.lock();
    assert!(guard.channels.contains_key("63"), "频道解析缓存应保留");
    assert!(guard.unread_channels.is_empty(), "旧身份未读应清空");
    assert!(guard.read_marks.is_empty());
    assert!(guard.seen_keys.is_empty());
    assert!(guard.previews.is_empty());
    drop(guard);

    // 移除当前账号未读文件并卸载挂载
    store.set_active_account(Some("b".to_string()), Some("901".to_string()), true, false);
    store.remove_account_unread("b");
    assert!(!b_path.exists());
    assert_eq!(store.current_account_id(), None);
    assert!(store.current_account().is_none());
}

#[test]
fn accessible_small_room_classification_handles_chat_official_and_uniqueness() {
    let candidate = |id: &str| PocketServerChannel {
        channel_id: id.to_string(),
        channel_name: "频道".to_string(),
        channel_type: Some(1),
        icon: None,
        channel_custom: Some(crate::room::PocketServerChannelCustom {
            channel_function_type: Some("CHAT_CHANNEL".to_string()),
            ..Default::default()
        }),
        owner_id: Some(1),
    };
    let base = RoomOwnerMeta {
        channel_id: "c2".to_string(),
        server_id: "s1".to_string(),
        owner_id: 1,
        channel_name: Some("meta 名称".to_string()),
        function_type: Some("CHAT_CHANNEL".to_string()),
        channel_pocket_type: Some(1),
        pocket_access_mode: Some(0),
        has_msg_board: Some(true),
        server_type: Some(1),
        bg_img: Some("/bg.png".to_string()),
        user_chat_config_bg_img: Some("/user-bg.png".to_string()),
        bubble_id: Some("12".to_string()),
        ..Default::default()
    };
    let mut candidates = HashSet::new();
    let mut accessible = HashMap::new();
    mark_accessible_small_room(
        "1",
        &candidate("c2"),
        &base,
        "s1",
        &HashSet::new(),
        &mut candidates,
        &mut accessible,
    );
    assert!(candidates.contains("c2"));
    let entry = accessible["1"].as_ref().unwrap();
    assert_eq!(entry.channel_pocket_type, Some(1));
    assert_eq!(entry.closed, Some(false));
    assert_eq!(entry.channel_name.as_deref(), Some("meta 名称"));
    assert_eq!(entry.bg_img.as_deref(), Some("/bg.png"));
    assert_eq!(
        entry.user_chat_config_bg_img.as_deref(),
        Some("/user-bg.png")
    );
    assert_eq!(entry.bubble_id.as_deref(), Some("12"));

    // hasMsgBoard=false -> 已关闭
    let mut closed = base.clone();
    closed.has_msg_board = Some(false);
    let mut candidates = HashSet::new();
    let mut accessible = HashMap::new();
    mark_accessible_small_room(
        "1",
        &candidate("c2"),
        &closed,
        "s1",
        &HashSet::new(),
        &mut candidates,
        &mut accessible,
    );
    assert_eq!(accessible["1"].as_ref().unwrap().closed, Some(true));

    // 官方 server (serverType=2) 的额外频道只对官方账号本人放行，且 hasMsgBoard=0 不算关闭
    let mut official = base.clone();
    official.server_type = Some(2);
    official.has_msg_board = Some(false);
    let mut candidates = HashSet::new();
    let mut accessible = HashMap::new();
    mark_accessible_small_room(
        "1",
        &candidate("c2"),
        &official,
        "s1",
        &HashSet::new(),
        &mut candidates,
        &mut accessible,
    );
    assert!(
        accessible.is_empty(),
        "非官方账号不应认领官方 server 副频道"
    );
    let officials: HashSet<String> = ["1".to_string()].into_iter().collect();
    mark_accessible_small_room(
        "1",
        &candidate("c2"),
        &official,
        "s1",
        &officials,
        &mut candidates,
        &mut accessible,
    );
    assert_eq!(accessible["1"].as_ref().unwrap().closed, Some(false));

    // 非聊天 / 主房间类型 / 房主不匹配都不算小房间
    for bad in [
        RoomOwnerMeta {
            function_type: Some("H5_INFO".to_string()),
            ..base.clone()
        },
        RoomOwnerMeta {
            channel_pocket_type: Some(0),
            ..base.clone()
        },
        RoomOwnerMeta {
            owner_id: 2,
            ..base.clone()
        },
        RoomOwnerMeta {
            server_id: "s2".to_string(),
            ..base.clone()
        },
    ] {
        let mut candidates = HashSet::new();
        let mut accessible = HashMap::new();
        mark_accessible_small_room(
            "1",
            &candidate("c2"),
            &bad,
            "s1",
            &HashSet::new(),
            &mut candidates,
            &mut accessible,
        );
        assert!(accessible.is_empty());
    }

    // 同房主的多个额外聊天频道无法唯一归属 -> 置 None
    let mut candidates = HashSet::new();
    let mut accessible = HashMap::new();
    mark_accessible_small_room(
        "1",
        &candidate("c2"),
        &base,
        "s1",
        &HashSet::new(),
        &mut candidates,
        &mut accessible,
    );
    let second = RoomOwnerMeta {
        channel_id: "c3".to_string(),
        ..base
    };
    mark_accessible_small_room(
        "1",
        &candidate("c3"),
        &second,
        "s1",
        &HashSet::new(),
        &mut candidates,
        &mut accessible,
    );
    assert!(accessible["1"].is_none());
}

#[test]
fn negative_cache_ttl_prefers_explicit_expiry() {
    let now = 1_000_000_000i64;
    assert!(negative_cache_active(
        &json!({ "resolvedAt": now - 29 * 60 * 1000 }),
        now
    ));
    assert!(!negative_cache_active(
        &json!({ "resolvedAt": now - 31 * 60 * 1000 }),
        now
    ));
    assert!(negative_cache_active(
        &json!({
            "resolvedAt": now - 31 * 60 * 1000,
            "expiresAt": now + 5 * 60 * 60 * 1000,
        }),
        now
    ));
}

#[test]
fn room_owner_meta_reads_extended_fields() {
    let meta = RoomOwnerMeta::from_value(
        "c2",
        &json!({
            "channelId": "c2",
            "serverId": "s1",
            "ownerId": 1,
            "channelName": "频道名",
            "ownerName": "成员甲",
            "functionType": "CHAT_CHANNEL",
            "channelPocketType": 1,
            "pocketAccessMode": 2,
            "hasMsgBoard": false,
            "serverType": 1,
            "bgImg": "/bg.png",
            "userChatConfigBgImg": "/user-bg.png",
            "bubbleId": "12",
        }),
    );
    assert_eq!(meta.owner_id, 1);
    assert_eq!(meta.channel_name.as_deref(), Some("频道名"));
    assert_eq!(meta.owner_name.as_deref(), Some("成员甲"));
    assert_eq!(meta.function_type.as_deref(), Some("CHAT_CHANNEL"));
    assert_eq!(meta.channel_pocket_type, Some(1));
    assert_eq!(meta.pocket_access_mode, Some(2));
    assert_eq!(meta.has_msg_board, Some(false));
    assert_eq!(meta.server_type, Some(1));
    assert_eq!(meta.bg_img.as_deref(), Some("/bg.png"));
    assert_eq!(
        meta.user_chat_config_bg_img.as_deref(),
        Some("/user-bg.png")
    );
    assert_eq!(meta.bubble_id.as_deref(), Some("12"));
}

#[test]
fn likely_big_room_channel_rejects_small_non_chat_and_official_extra() {
    let base = RoomOwnerMeta {
        function_type: Some("CHAT_CHANNEL".to_string()),
        channel_pocket_type: Some(0),
        server_type: Some(1),
        ..Default::default()
    };
    assert!(is_likely_big_room_channel(&base));
    assert!(is_likely_big_room_channel(&RoomOwnerMeta::default()));
    assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
        channel_pocket_type: Some(1),
        ..base.clone()
    }));
    assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
        function_type: Some("USER_LIVE".to_string()),
        ..base.clone()
    }));
    assert!(!is_likely_big_room_channel(&RoomOwnerMeta {
        server_type: Some(2),
        channel_pocket_type: None,
        ..base.clone()
    }));
    assert!(is_likely_big_room_channel(&RoomOwnerMeta {
        server_type: Some(2),
        channel_pocket_type: Some(0),
        ..base
    }));
}

#[test]
fn small_channel_info_exposes_metadata_fields() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-meta-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    tracker.lock().small_channels.insert(
        "1".to_string(),
        StoredChannel {
            server_id: "s1".to_string(),
            channel_id: "c2".to_string(),
            resolved_at: 1,
            channel_name: Some("小房间".to_string()),
            bg_img: Some("/bg.png".to_string()),
            user_chat_config_bg_img: Some("/user-bg.png".to_string()),
            bubble_id: Some("12".to_string()),
            ..Default::default()
        },
    );
    let info = tracker.small_channel(1).unwrap();
    let value = serde_json::to_value(&info).unwrap();
    assert_eq!(value["channelName"], "小房间");
    assert_eq!(value["bgImg"], "/bg.png");
    assert_eq!(value["userChatConfigBgImg"], "/user-bg.png");
    assert_eq!(value["bubbleId"], "12");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn room_probe_candidate_excludes_system_and_non_chat_channels() {
    let custom = |function_type: Option<&str>| {
        function_type.map(|value| crate::room::PocketServerChannelCustom {
            channel_function_type: Some(value.to_string()),
            ..Default::default()
        })
    };
    let candidate = |channel_type: Option<i64>, function_type: Option<&str>| PocketServerChannel {
        channel_id: "c1".to_string(),
        channel_name: "频道".to_string(),
        channel_type,
        icon: None,
        channel_custom: custom(function_type),
        owner_id: None,
    };
    assert!(!is_room_probe_candidate(&candidate(Some(0), None)));
    assert!(!is_room_probe_candidate(&candidate(
        Some(1),
        Some("H5_INFO")
    )));
    assert!(!is_room_probe_candidate(&candidate(
        Some(1),
        Some("ANSWER_INFO")
    )));
    assert!(!is_room_probe_candidate(&candidate(
        Some(1),
        Some("USER_LIVE")
    )));
    assert!(is_room_probe_candidate(&candidate(
        Some(1),
        Some("CHAT_CHANNEL")
    )));
    assert!(is_room_probe_candidate(&candidate(None, None)));
    assert!(is_room_probe_candidate(&candidate(
        Some(1),
        Some("UNKNOWN_FUTURE")
    )));
}
#[test]
fn clear_all_unread_counts_rooms_and_channels_then_clears() {
    let mut state = StoredUnread::default();
    state.channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "1".to_string(),
            channel_id: "ch-big".to_string(),
            resolved_at: 1,
            fail_count: None,
            negative_source: None,
            gate: None,

            ..Default::default()
        },
    );
    state.small_channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "1".to_string(),
            channel_id: "ch-small".to_string(),
            resolved_at: 1,
            fail_count: None,
            negative_source: None,
            gate: None,

            ..Default::default()
        },
    );
    state.unread_channels.insert(
        "ch-big".to_string(),
        ChannelUnread {
            count: 2,
            latest_time: 10,
        },
    );
    state.unread_channels.insert(
        "ch-small".to_string(),
        ChannelUnread {
            count: 1,
            latest_time: 20,
        },
    );
    // 无归属的孤儿计数仍要清掉并计入频道数，但不产生房间数。
    state.unread_channels.insert(
        "ch-orphan".to_string(),
        ChannelUnread {
            count: 3,
            latest_time: 30,
        },
    );
    let (rooms, targets) = clear_all_unread(&mut state);
    assert_eq!(rooms, 1, "同一成员的大 / 小房间合并为一个房间");
    assert_eq!(targets.len(), 3);
    assert!(state.unread_channels.is_empty());
    assert!(
        targets
            .iter()
            .any(|(id, channel)| id == "ch-big" && channel.is_some())
    );
    assert!(
        targets
            .iter()
            .any(|(id, channel)| id == "ch-small" && channel.is_some())
    );
    assert!(
        targets
            .iter()
            .any(|(id, channel)| id == "ch-orphan" && channel.is_none())
    );
    // 空状态幂等
    let (rooms, targets) = clear_all_unread(&mut state);
    assert_eq!(rooms, 0);
    assert!(targets.is_empty());
}

#[test]
fn discover_timestamps_persist_and_clear_on_account_reset() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-discover", "persist");
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    let at = fresh_discover_at("1213763");
    assert!(tracker.set_discover_at("1213763", at));
    assert!(
        !tracker.set_discover_at("1213763", at),
        "同值重复写入不算变化"
    );
    tracker.set_discover_uncertain("1213763", true);
    tracker.persist();

    let reloaded = UnreadTracker::load(&dir);
    assert_eq!(reloaded.lock().small_discover_at.get("1213763"), Some(&at));
    assert!(reloaded.clear_account_unread());
    assert!(reloaded.lock().small_discover_at.is_empty());
    assert!(
        reloaded
            .uncertain_discover_servers
            .lock()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn discover_jitter_is_deterministic_and_bounded() {
    let first = discover_jitter_ms("1213763");
    let second = discover_jitter_ms("1213763");
    assert_eq!(first, second);
    for server_id in ["1", "1213763", "28889369", "abc"] {
        let jitter = discover_jitter_ms(server_id);
        assert!((0..SMALL_DISCOVER_JITTER_MS).contains(&jitter));
        assert_eq!(jitter % (SMALL_DISCOVER_JITTER_MS / 10), 0);
    }
}

#[test]
fn permission_denied_classification_covers_gates_and_text() {
    assert!(is_permission_denied_message("暂无权限访问该频道"));
    assert!(is_permission_denied_message("无权限"));
    assert!(is_permission_denied_message(
        r#"{"questionId":"9","question":"暗号"}"#
    ));
    assert!(is_permission_denied_message("最近30天内赠送过鸡腿礼物"));
    assert!(!is_permission_denied_message("服务器异常，请重试"));
    assert!(!is_permission_denied_message("频道不存在"));
    assert_eq!(single_line_error("第一行\n第二行"), "第一行 第二行");
}

#[test]
fn star_map_miss_placeholder_renewal_does_not_mark_dirty() {
    let mut channels = BTreeMap::new();
    let old = now_millis() - 6 * 60 * 1000;
    channels.insert(
        "2".to_string(),
        StoredChannel {
            server_id: String::new(),
            channel_id: String::new(),
            resolved_at: old,
            fail_count: None,
            negative_source: Some("star-map".to_string()),
            gate: None,

            ..Default::default()
        },
    );
    // 同源空占位续期：推进内存 resolvedAt，但不需要落盘/重复日志
    let (dirty, logged) = renew_star_map_miss(&mut channels, 2);
    assert!(!dirty && !logged);
    assert!(channels["2"].resolved_at > old);
    // 首次写入新占位仍要落盘与日志
    let (dirty, logged) = renew_star_map_miss(&mut channels, 3);
    assert!(dirty && logged);
    assert_eq!(channels["3"].channel_id, "");
    // 已有有效频道不被空占位覆盖
    channels.get_mut("2").unwrap().channel_id = "c2".to_string();
    let (dirty, logged) = renew_star_map_miss(&mut channels, 2);
    assert!(!dirty && !logged);
    assert_eq!(channels["2"].channel_id, "c2");
}

#[test]
fn read_alignment_invalidates_preview_anchor() {
    let mut state = StoredUnread::default();
    state.pending_align.insert("ch".to_string());
    state.seen_keys.insert("ch".to_string(), "same".to_string());
    let newest = message("m2", 1_000_000, "u1");
    apply_read_alignment(&mut state, "ch", Some(&newest));
    assert_eq!(state.read_marks["ch"].msg_time, 1_000_000);
    assert_eq!(state.read_marks["ch"].msg_id_server, "m2");
    assert!(!state.seen_keys.contains_key("ch"));
    assert!(!state.pending_align.contains("ch"));

    // 没有房主发言时只清锚与挂起，水位回落到当前时刻。
    state.seen_keys.insert("ch".to_string(), "same".to_string());
    apply_read_alignment(&mut state, "ch", None);
    assert!(!state.seen_keys.contains_key("ch"));
    assert!(state.read_marks["ch"].msg_time > 0);
}

#[test]
fn invalidating_small_channel_clears_runtime_probe_cooldown_and_advances_epoch() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-runtime-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.small_channels.insert(
            "9".to_string(),
            StoredChannel {
                server_id: "srv".to_string(),
                channel_id: "ch".to_string(),
                resolved_at: 1,
                fail_count: None,
                negative_source: None,
                gate: Some("question".to_string()),

                ..Default::default()
            },
        );
        guard.unread_channels.insert(
            "ch".to_string(),
            ChannelUnread {
                count: 3,
                latest_time: 10,
            },
        );
    }
    tracker
        .probe_at
        .lock()
        .unwrap()
        .insert("ch".to_string(), Instant::now());
    tracker
        .access_denied_until
        .lock()
        .unwrap()
        .insert("ch".to_string(), Instant::now() + Duration::from_secs(600));
    tracker
        .mark_epoch
        .lock()
        .unwrap()
        .insert("ch".to_string(), 0);
    assert!(tracker.access_denied("ch"));

    assert!(tracker.invalidate_small_channel(9));
    assert!(tracker.snapshot().rooms.is_empty());
    assert!(!tracker.probe_at.lock().unwrap().contains_key("ch"));
    assert!(
        !tracker
            .access_denied_until
            .lock()
            .unwrap()
            .contains_key("ch")
    );
    assert!(!tracker.access_denied("ch"));
    assert_eq!(tracker.current_epoch("ch"), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate_sync_updates_small_channel_and_clearing_gate_releases_access_cooldown() {
    let dir = std::env::temp_dir().join(format!(
        "d48-unread-gate-sync-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    {
        let mut guard = tracker.lock();
        guard.small_channels.insert(
            "9".to_string(),
            StoredChannel {
                server_id: "srv".to_string(),
                channel_id: "ch".to_string(),
                closed: Some(false),
                ..Default::default()
            },
        );
    }
    tracker.mark_small_channel_access_denied("ch");
    assert!(tracker.access_denied("ch"));

    tracker.sync_small_channel_gate("ch", Some("chicken-leg"));
    assert_eq!(
        tracker.lock().small_channels["9"].gate.as_deref(),
        Some("chicken-leg")
    );
    // 仍是明确门禁：不清权限拒绝冷却。
    assert!(tracker.access_denied("ch"));

    tracker.sync_small_channel_gate("ch", None);
    assert!(tracker.lock().small_channels["9"].gate.is_none());
    assert!(!tracker.access_denied("ch"));
    let _ = std::fs::remove_dir_all(&dir);
}
#[test]
fn room_alert_preferences_are_isolated_by_pocket_identity() {
    let dir = std::env::temp_dir().join(format!(
        "d48-alert-identities-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("大号");
    tracker
        .set_room_alerts(
            63,
            PocketRoomAlerts {
                room: true,
                small: None,
                live: true,
            },
        )
        .unwrap();
    tracker.set_active_identity("小号");
    assert!(tracker.snapshot().alerts.is_empty());
    assert!(tracker.room_alert_members().is_empty());
    tracker
        .set_room_alerts(
            64,
            PocketRoomAlerts {
                room: true,
                small: None,
                live: false,
            },
        )
        .unwrap();
    assert_eq!(tracker.snapshot().alerts.len(), 1);
    assert!(tracker.snapshot().alerts.contains_key("64"));

    tracker.set_active_identity("大号");
    let snap = tracker.snapshot();
    assert_eq!(snap.alerts.len(), 1);
    assert!(snap.alerts["63"].room);
    let reloaded = UnreadTracker::load(&dir);
    reloaded.set_active_identity("小号");
    assert!(reloaded.snapshot().alerts["64"].room);
    assert!(!reloaded.snapshot().alerts.contains_key("63"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn enabling_small_alert_requires_a_cached_unlocked_channel() {
    let dir = std::env::temp_dir().join(format!(
        "d48-alert-unlock-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    let prefs = |small| PocketRoomAlerts {
        room: false,
        small: Some(small),
        live: false,
    };
    assert!(tracker.set_room_alerts(63, prefs(true)).is_err());
    tracker.lock().small_channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "s1".to_string(),
            channel_id: "small".to_string(),
            gate: Some("question".to_string()),
            ..Default::default()
        },
    );
    assert!(tracker.set_room_alerts(63, prefs(true)).is_err());
    tracker.lock().small_channels.get_mut("63").unwrap().gate = None;
    tracker.lock().small_channels.get_mut("63").unwrap().closed = Some(true);
    assert!(tracker.set_room_alerts(63, prefs(true)).is_err());
    tracker.lock().small_channels.get_mut("63").unwrap().closed = None;
    tracker
        .lock()
        .small_channels
        .get_mut("63")
        .unwrap()
        .has_msg_board = Some(false);
    assert!(tracker.set_room_alerts(63, prefs(true)).is_err());
    tracker
        .lock()
        .small_channels
        .get_mut("63")
        .unwrap()
        .has_msg_board = Some(true);
    tracker.set_room_alerts(63, prefs(true)).unwrap();
    assert!(tracker.snapshot().alerts["63"].small == Some(true));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn push_targets_cover_tracked_channels_before_optional_alerts() {
    let dir = std::env::temp_dir().join(format!(
        "d48-push-targets-{}-{}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "big".to_string(),
                ..Default::default()
            },
        );
        guard.channels.insert(
            "64".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "big2".to_string(),
                ..Default::default()
            },
        );
        guard.small_channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "small".to_string(),
                ..Default::default()
            },
        );
    }
    tracker
        .set_room_alerts(
            64,
            PocketRoomAlerts {
                room: true,
                small: None,
                live: false,
            },
        )
        .unwrap();
    let pushes = tracker.push_targets();
    assert_eq!(pushes.len(), 3);
    assert!(pushes[0].notify_message);
    assert_eq!(pushes[0].channel_id, "big2");
    assert!(
        pushes
            .iter()
            .any(|target| target.channel_id == "big" && !target.notify_message)
    );
    assert!(
        pushes
            .iter()
            .any(|target| target.channel_id == "small" && !target.notify_message)
    );
    assert_eq!(tracker.alert_targets().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}
#[test]
fn realtime_push_counts_once_and_mark_read_uses_its_watermark() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-push", "count");
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    tracker.lock().channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "s1".to_string(),
            channel_id: "ch".to_string(),
            ..Default::default()
        },
    );
    let now = now_millis();
    assert_eq!(
        tracker.record_push_message("ch", 64, "m1", "", now),
        PushRecordOutcome::Ignored
    );
    assert_eq!(
        tracker.record_push_message(
            "ch",
            OFFICIAL_POCKET_USER_ID.parse().unwrap(),
            "m1",
            "",
            now
        ),
        PushRecordOutcome::Ignored
    );
    assert_eq!(
        tracker.record_push_message("ch", 63, "old", "", now - 180_000),
        PushRecordOutcome::Ignored
    );
    assert_eq!(
        tracker.record_push_message("ch", 63, "m1", "c1", now),
        PushRecordOutcome::Counted
    );
    assert_eq!(
        tracker.record_push_message("ch", 63, "m1", "c1", now),
        PushRecordOutcome::Ignored
    );
    assert_eq!(
        tracker.record_push_message("ch", 63, "", "c1", now),
        PushRecordOutcome::Ignored
    );
    assert_eq!(
        tracker.record_push_message("ch", 63, "m2", "c2", now + 1),
        PushRecordOutcome::Counted
    );
    let snap = tracker.snapshot();
    assert_eq!(snap.rooms["63"].count, 2);
    assert_eq!(snap.rooms["63"].latest_time, now + 1);

    // HTTP 消息页暂时落后：宽限期内不能用旧页覆盖推送计数。
    let stale_page = json!({
        "messages": [{
            "userId": 63,
            "msgTime": now - 1000,
            "msgIdServer": "old",
        }]
    });
    assert!(!tracker.apply_probe("ch", &stale_page));
    assert_eq!(tracker.snapshot().rooms["63"].count, 2);

    let pocket = crate::pocket::PocketAccount::load(
        dir.to_path_buf(),
        "0123456789abcdef".to_string(),
        reqwest::Client::new(),
        Box::new(crate::pocket::MemoryVault::default()),
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime
        .block_on(tracker.mark_read(&pocket, 63, "room"))
        .unwrap();
    assert!(tracker.snapshot().rooms.is_empty());
    let guard = tracker.lock();
    assert_eq!(guard.read_marks["ch"].msg_id_server, "m2");
    assert_eq!(guard.read_marks["ch"].msg_time, now + 1);
    assert!(!guard.pushed_marks.contains_key("ch"));
    drop(guard);
    assert_eq!(
        tracker.record_push_message("ch", 63, "m2", "c2", now + 1),
        PushRecordOutcome::Ignored
    );
    assert!(tracker.snapshot().rooms.is_empty());
}

#[test]
fn http_probe_clears_push_marker_after_catching_up() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-push", "catchup");
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    let now = now_millis();
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "ch".to_string(),
                ..Default::default()
            },
        );
        guard.read_marks.insert(
            "ch".to_string(),
            ReadMark {
                msg_time: now - 180_000,
                msg_id_server: String::new(),
            },
        );
        guard.unread_channels.insert(
            "ch".to_string(),
            ChannelUnread {
                count: 1,
                latest_time: now - 120_000,
            },
        );
        guard.pushed_marks.insert(
            "ch".to_string(),
            ReadMark {
                msg_time: now - 120_000,
                msg_id_server: "pushed".to_string(),
            },
        );
    }
    let page = json!({
        "messages": [{
            "userId": 63,
            "msgTime": now - 60_000,
            "msgIdServer": "m-http",
        }]
    });
    tracker.apply_probe("ch", &page);
    let guard = tracker.lock();
    assert!(!guard.pushed_marks.contains_key("ch"));
    assert_eq!(guard.unread_channels["ch"].latest_time, now - 60_000);
}

#[test]
fn viewed_push_waits_for_confirmation_then_flushes_on_timeout() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-push", "viewing");
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    tracker.lock().channels.insert(
        "63".to_string(),
        StoredChannel {
            server_id: "s1".to_string(),
            channel_id: "ch".to_string(),
            ..Default::default()
        },
    );
    let now = now_millis();
    assert!(!tracker.set_viewing(Some(63), "room"));
    assert_eq!(
        tracker.record_push_message("ch", 63, "m1", "c1", now),
        PushRecordOutcome::Buffered
    );
    assert!(tracker.snapshot().rooms.is_empty());
    assert!(tracker.flush_viewing());
    assert_eq!(tracker.snapshot().rooms["63"].count, 1);
    assert!(!tracker.flush_viewing());

    assert_eq!(
        tracker.record_push_message("ch", 63, "m2", "c2", now + 1),
        PushRecordOutcome::Buffered
    );
    let pocket = crate::pocket::PocketAccount::load(
        dir.to_path_buf(),
        "0123456789abcdef".to_string(),
        reqwest::Client::new(),
        Box::new(crate::pocket::MemoryVault::default()),
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime
        .block_on(tracker.mark_read(&pocket, 63, "room"))
        .unwrap();
    assert!(tracker.snapshot().rooms.is_empty());
    assert_eq!(tracker.lock().read_marks["ch"].msg_id_server, "m2");

    assert_eq!(
        tracker.record_push_message("ch", 63, "m3", "c3", now + 2),
        PushRecordOutcome::Buffered
    );
    assert!(tracker.set_viewing(None, "room"));
    assert_eq!(tracker.snapshot().rooms["63"].count, 1);
}

#[test]
fn http_probe_deduplicates_late_qchat_push() {
    let dir = crate::test_temp::TempDir::with_tag("d48-unread-probe-dedup", "late-push");
    let tracker = UnreadTracker::load(&dir);
    tracker.set_active_identity("900");
    let now = now_millis();
    {
        let mut guard = tracker.lock();
        guard.channels.insert(
            "63".to_string(),
            StoredChannel {
                server_id: "s1".to_string(),
                channel_id: "ch".to_string(),
                ..Default::default()
            },
        );
        guard.read_marks.insert(
            "ch".to_string(),
            ReadMark {
                msg_time: now - 10_000,
                msg_id_server: "m-old".to_string(),
            },
        );
    }
    let page = json!({
        "messages": [{
            "userId": 63,
            "msgTime": now,
            "msgIdServer": "m-http",
            "msgIdClient": "c-http",
        }]
    });
    assert!(tracker.apply_probe("ch", &page));
    assert_eq!(tracker.snapshot().rooms["63"].count, 1);

    // 迟到的 QChat 推送命中已探测消息 ID，不得重复 +1
    assert_eq!(
        tracker.record_push_message("ch", 63, "m-http", "c-http", now),
        PushRecordOutcome::Ignored
    );
    assert_eq!(tracker.snapshot().rooms["63"].count, 1);
}

#[test]
fn bounded_id_set_evicts_oldest_entries_fifo() {
    let mut set = BoundedIdSet::new(2);
    assert!(set.insert("a".to_string()));
    assert!(!set.insert("a".to_string()));
    assert!(set.insert("b".to_string()));
    assert!(set.insert("c".to_string()));
    assert!(!set.contains("a"));
    assert!(set.contains("b"));
    assert!(set.contains("c"));
}

#[test]
fn normalize_fresh_timestamp_filters_stale_and_normalizes_seconds() {
    let now = 1_800_000_000_000i64;
    assert_eq!(
        normalize_fresh_timestamp(now - 5_000, now),
        Some(now - 5_000)
    );
    assert_eq!(
        normalize_fresh_timestamp((now - 5_000) / 1000, now),
        Some(((now - 5_000) / 1000) * 1000)
    );
    assert_eq!(normalize_fresh_timestamp(0, now), Some(now));
    assert_eq!(normalize_fresh_timestamp(now - 180_000, now), None);
}
