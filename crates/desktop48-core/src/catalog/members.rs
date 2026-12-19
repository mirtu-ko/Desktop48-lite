//! 成员档案快照：`starInfo` + 官网 `allmembers` 四轮匹配 + 关注/屏蔽标记。
//!
//! 纯领域逻辑，不依赖任何 UI 运行时；上层只负责把 [`MemberRecord`] 映射成自己的 DTO。

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::Value;

use crate::api::{json_i64, json_scalar_text, source_url};
use crate::database::{CONFIG_KEYS, Database};

/// 一个有效配置项（键 + 生效值）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SettingEntry {
    pub key: String,
    pub value: String,
}

/// 一位成员的有效档案（口袋主表 + 官方匹配字段 + 用户标记）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MemberRecord {
    pub user_id: i64,
    pub name: String,
    pub stage_name: String,
    pub pinyin: String,
    /// 姓名拼音缩写（如 `zyg`）。
    pub abbr: String,
    pub avatar_url: String,
    pub group: String,
    pub team: String,
    pub group_id: i64,
    pub team_id: i64,
    /// 1 在团，2 暂休，3 退团。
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

/// 官方账号（`officialInfo`：袋王 / 各团官方号）：不是成员，只用于房间左列取名与头像兜底。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OfficialAccount {
    pub user_id: i64,
    pub name: String,
    pub avatar_url: String,
    pub followed: bool,
    pub blocked: bool,
}

/// 一次数据库快照中的成员与配置事实。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MemberSnapshot {
    /// 按原版成员树顺序（团体 groupSort → 队伍 teamSort → 原始行）去重的成员档案。
    pub members: Vec<MemberRecord>,
    /// 按 `userId` 升序去重的官方账号（独立于成员，仅作房间左列兜底）。
    pub officials: Vec<OfficialAccount>,
    pub followed_count: u32,
    pub followed_resolved: u32,
    /// 本地关注名单原始顺序（含尚未解析成成员 / 官方号的 ID），供回放页快速筛选条保序。
    pub followed_ids: Vec<i64>,
    pub blocked_count: u32,
    /// 官网 `allmembers` 中未被匹配进成员档案的补充条目数。
    pub extra_all_members_count: u32,
    pub settings: Vec<SettingEntry>,
}

/// 口袋关注拉取合并结果：`pulled` 是服务端返回的有效条数，`added` 是本次新增进本地名单的条数，
/// `total` 是合并后本地关注名单总数，`resolved` 是其中能在成员库里解析出档案的人数。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PocketFollowMerge {
    pub pulled: u32,
    pub added: u32,
    pub total: u32,
    pub resolved: u32,
}

/// 把口袋账号的关注 ID 合并进本地关注名单（只增不删，整批一次写盘）。
///
/// 非成员账号也会落库（与旧版 `addMemberFlags` 一致）：本地成员库同步到该用户后自然可见，
/// 对关注成员直播优先展示与未读检测无副作用。
pub fn merge_pocket_followed(
    database: &Database,
    ids: &[i64],
) -> Result<PocketFollowMerge, String> {
    let valid: Vec<i64> = ids.iter().copied().filter(|id| *id > 0).collect();
    let existing: BTreeSet<i64> = database.member_flag_ids("followed")?.into_iter().collect();
    let mut added_ids = Vec::new();
    let mut seen = BTreeSet::new();
    for id in &valid {
        if seen.insert(*id) && !existing.contains(id) {
            added_ids.push(*id);
        }
    }
    if !added_ids.is_empty() {
        database.add_member_flags("followed", &added_ids)?;
    }
    let total_ids = database.member_flag_ids("followed")?;
    let resolved = total_ids
        .iter()
        .filter(|id| database.member_info(**id).is_some())
        .count() as u32;
    Ok(PocketFollowMerge {
        pulled: valid.len() as u32,
        added: added_ids.len() as u32,
        total: total_ids.len() as u32,
        resolved,
    })
}

/// 从共享数据库构建完整成员快照。
pub fn build_member_snapshot(database: &Database) -> MemberSnapshot {
    let followed = action_ids(database, "followed");
    let followed_ids = database.member_flag_ids("followed").unwrap_or_default();
    let blocked = action_ids(database, "blocked");
    let star_rows = database.star_members();
    let all_members_value = database.all_members();
    let all_members = all_members_value
        .get("allmembers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let paired_official = pair_star_with_all_members(&star_rows, &all_members);
    let matched_official_count =
        paired_official.iter().filter(|item| item.is_some()).count() as u32;
    let mut official_map = BTreeMap::<i64, OfficialAccount>::new();
    if let Some(items) = all_members_value.get("officials").and_then(Value::as_array) {
        for item in items {
            let Some(user_id) = json_i64(item.get("userId")) else {
                continue;
            };
            let real_name = json_scalar_text(item.get("realName"));
            let name = if real_name.is_empty() {
                json_scalar_text(item.get("nickname"))
            } else {
                real_name
            };
            official_map.insert(
                user_id,
                OfficialAccount {
                    user_id,
                    name,
                    avatar_url: source_url(&json_scalar_text(item.get("avatar"))),
                    followed: followed.contains(&user_id),
                    blocked: blocked.contains(&user_id),
                },
            );
        }
    }
    let officials: Vec<_> = official_map.into_values().collect();
    let team_styles = database.member_team_styles();
    let mut unique = BTreeMap::<i64, MemberRecord>::new();
    for (index, row) in star_rows.iter().enumerate() {
        let Some(user_id) = json_i64(row.get("userId")) else {
            continue;
        };
        let real_name = json_scalar_text(row.get("realName"));
        let stage_name = json_scalar_text(row.get("nickname"));
        let name = if real_name.is_empty() {
            stage_name.clone()
        } else {
            real_name
        };
        if name.is_empty() {
            continue;
        }
        let official = paired_official
            .get(index)
            .copied()
            .flatten()
            .map(|i| &all_members[i]);
        let official_text = |key: &str| {
            official
                .map(|record| json_scalar_text(record.get(key)))
                .unwrap_or_default()
        };
        let abbr = {
            let from_star = json_scalar_text(row.get("abbr"));
            if from_star.is_empty() {
                official_text("abbr")
            } else {
                from_star
            }
        };
        let sid = {
            let from_official = official_text("sid");
            if from_official.is_empty() {
                member_avatar_sid(&json_scalar_text(row.get("avatar"))).unwrap_or_default()
            } else {
                from_official
            }
        };
        let hobbies = {
            let from_star = json_scalar_text(row.get("hobbies"));
            if from_star.is_empty() {
                official_text("hobby")
            } else {
                from_star
            }
        };
        let period_name = {
            let from_star = json_scalar_text(row.get("periodName"));
            if from_star.is_empty() {
                official_text("pname")
            } else {
                from_star
            }
        };
        let wb_name = {
            let value = json_scalar_text(row.get("wbName"));
            if value == "0" { String::new() } else { value }
        };
        let wb_uid = {
            let from_star = json_scalar_text(row.get("wbUid"));
            if !from_star.is_empty() && from_star != "0" {
                from_star
            } else {
                let from_official = official_text("weibo_uid");
                if from_official == "0" {
                    String::new()
                } else {
                    from_official
                }
            }
        };
        let mut photos = Vec::new();
        for key in ["fullPhoto1", "fullPhoto2", "fullPhoto3", "fullPhoto4"] {
            let url = source_url(&json_scalar_text(row.get(key)));
            if !url.is_empty() {
                photos.push(url);
            }
        }
        let (team_color, team_badge) = team_styles.get(&user_id).cloned().unwrap_or_default();
        unique.entry(user_id).or_insert_with(|| MemberRecord {
            user_id,
            name,
            stage_name,
            pinyin: json_scalar_text(row.get("pinyin")),
            abbr,
            avatar_url: source_url(&json_scalar_text(row.get("avatar"))),
            group: json_scalar_text(row.get("groupName")),
            team: json_scalar_text(row.get("teamName")),
            group_id: json_i64(row.get("groupId")).unwrap_or(0),
            team_id: json_i64(row.get("teamId")).unwrap_or(0),
            status: json_i64(row.get("status")).unwrap_or(1),
            team_color,
            team_badge: source_url(&team_badge),
            birthday: json_scalar_text(row.get("birthday")),
            height: json_scalar_text(row.get("height")),
            blood_type: json_scalar_text(row.get("bloodType")),
            constellation: json_scalar_text(row.get("constellation")),
            birthplace: json_scalar_text(row.get("birthplace")),
            join_time: json_scalar_text(row.get("joinTime")),
            specialty: json_scalar_text(row.get("specialty")),
            hobbies,
            wb_name,
            wb_uid,
            period_name,
            photos,
            followed: followed.contains(&user_id),
            blocked: blocked.contains(&user_id),
            sid,
            ranking: normalize_ranking(&official_text("ranking")),
            company: official_text("company"),
            experience: official_text("experience"),
            catch_phrase: official_text("catch_phrase"),
            official_matched: official.is_some(),
        });
    }
    let members = ordered_like_member_tree(database, unique.into_values().collect());
    let followed_resolved = members.iter().filter(|member| member.followed).count() as u32;
    let settings = CONFIG_KEYS
        .iter()
        .map(|key| SettingEntry {
            key: (*key).to_string(),
            value: database
                .config(key)
                .ok()
                .and_then(|value| value.as_str().map(str::to_owned))
                .unwrap_or_default(),
        })
        .collect();
    MemberSnapshot {
        members,
        officials,
        followed_count: followed.len() as u32,
        followed_resolved,
        followed_ids,
        blocked_count: blocked.len() as u32,
        extra_all_members_count: (all_members.len() as u32).saturating_sub(matched_official_count),
        settings,
    }
}

/// 快照成员按原版 `getMemberTree` 顺序（团体 groupSort → 队伍 teamSort → 原始行顺序）排列。
/// 成员页依赖该顺序建立队伍分区，不能再按 userId 重排。
fn ordered_like_member_tree(
    database: &Database,
    mut members: Vec<MemberRecord>,
) -> Vec<MemberRecord> {
    let tree = database.member_tree();
    let mut order = HashMap::new();
    if let Some(groups) = tree.as_array() {
        for group in groups {
            let Some(teams) = group.get("children").and_then(Value::as_array) else {
                continue;
            };
            for team in teams {
                let Some(leaves) = team.get("children").and_then(Value::as_array) else {
                    continue;
                };
                for leaf in leaves {
                    let Some(user_id) = json_i64(leaf.get("userId")) else {
                        continue;
                    };
                    let next = order.len();
                    order.entry(user_id).or_insert(next);
                }
            }
        }
    }
    let fallback = order.len();
    members.sort_by_key(|member| order.get(&member.user_id).copied().unwrap_or(fallback));
    members
}

fn action_ids(database: &Database, key: &str) -> BTreeSet<i64> {
    database
        .member_flag_ids(key)
        .unwrap_or_default()
        .into_iter()
        .collect()
}

fn normalized_member_name(value: &str) -> String {
    value.chars().filter(|ch| !ch.is_whitespace()).collect()
}

fn member_avatar_sid(avatar: &str) -> Option<String> {
    let marker = "zp_";
    let start = avatar.find(marker)? + marker.len();
    let digits: String = avatar[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

fn all_member_group_id(gid: &str) -> Option<i64> {
    match gid.trim() {
        "10" => Some(10),
        "20" => Some(11),
        "30" => Some(12),
        "40" => Some(13),
        "50" => Some(14),
        "60" => Some(21),
        "70" => Some(15),
        _ => None,
    }
}

/// 四轮匹配（移植自原版 `member-merge.ts`）：口袋 ID、头像里的官网 sid、姓名 + 分团、仅姓名。
/// 返回每条 `starInfo` 行命中的 `allmembers` 行索引。
fn pair_star_with_all_members(star_rows: &[Value], all: &[Value]) -> Vec<Option<usize>> {
    let mut by_user = HashMap::<String, usize>::new();
    let mut by_sid = HashMap::<String, usize>::new();
    let mut by_name = HashMap::<String, Vec<usize>>::new();
    let mut star_group = Vec::<Option<i64>>::with_capacity(star_rows.len());
    for (index, row) in star_rows.iter().enumerate() {
        let user_id = json_scalar_text(row.get("userId"));
        if !user_id.is_empty() && user_id != "0" {
            by_user.entry(user_id).or_insert(index);
        }
        let avatar = json_scalar_text(row.get("avatar"));
        if let Some(sid) = member_avatar_sid(&avatar) {
            by_sid.entry(sid).or_insert(index);
        }
        let name = normalized_member_name(&json_scalar_text(row.get("realName")));
        if !name.is_empty() {
            by_name.entry(name).or_default().push(index);
        }
        star_group.push(json_i64(row.get("groupId")));
    }

    let mut paired = vec![None::<usize>; star_rows.len()];
    let mut pending: Vec<usize> = (0..all.len()).collect();
    for pass in 0..4 {
        let mut remaining = Vec::new();
        for all_index in pending {
            let record = &all[all_index];
            let name = normalized_member_name(&json_scalar_text(record.get("sname")));
            let picked = match pass {
                0 => {
                    let pocket_id = json_scalar_text(record.get("pocket_id"));
                    if pocket_id.is_empty() || pocket_id == "0" {
                        None
                    } else {
                        by_user
                            .get(&pocket_id)
                            .copied()
                            .filter(|index| paired[*index].is_none())
                    }
                }
                1 => {
                    let sid = json_scalar_text(record.get("sid"));
                    if sid.is_empty() {
                        None
                    } else {
                        by_sid
                            .get(&sid)
                            .copied()
                            .filter(|index| paired[*index].is_none())
                    }
                }
                2 => {
                    let wanted_group = all_member_group_id(&json_scalar_text(record.get("gid")));
                    wanted_group.and_then(|group_id| {
                        by_name.get(&name).and_then(|list| {
                            list.iter().copied().find(|index| {
                                paired[*index].is_none()
                                    && star_group.get(*index).copied().flatten() == Some(group_id)
                            })
                        })
                    })
                }
                _ => by_name
                    .get(&name)
                    .and_then(|list| list.iter().copied().find(|index| paired[*index].is_none())),
            };
            match picked {
                Some(index) if paired[index].is_none() => paired[index] = Some(all_index),
                _ => remaining.push(all_index),
            }
        }
        pending = remaining;
    }
    paired
}

fn normalize_ranking(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "0" {
        String::new()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pairs_star_members_with_official_rows_in_four_passes() {
        let star = vec![
            json!({"userId": 10, "avatar": "https://source.48.cn/a/zp_10019.jpg", "groupId": 10, "realName": "张 语格"}),
            json!({"userId": 20, "avatar": "", "groupId": 11, "realName": "李想"}),
            json!({"userId": 30, "avatar": "", "groupId": 12, "realName": "王奕"}),
        ];
        let all = vec![
            json!({"sid": "10019", "pocket_id": "10", "sname": "张语格", "gid": "10"}),
            json!({"sid": "20001", "pocket_id": "", "sname": "李想", "gid": "20"}),
            json!({"sid": "30001", "pocket_id": "", "sname": "王奕", "gid": "30"}),
            json!({"sid": "90001", "pocket_id": "", "sname": "官网独有", "gid": "10"}),
        ];
        let paired = pair_star_with_all_members(&star, &all);
        assert_eq!(paired, vec![Some(0), Some(1), Some(2)]);
        assert_eq!(normalize_ranking("0"), "");
        assert_eq!(normalize_ranking(" 12 "), "12");
        assert_eq!(
            member_avatar_sid("/a/zp_10019.jpg?x=1"),
            Some("10019".into())
        );
        assert_eq!(all_member_group_id("60"), Some(21));
    }

    #[test]
    fn snapshot_preserves_member_tree_order_instead_of_user_id_order() {
        let db = Database::from_value(json!({
            "starInfo": [
                { "userId": 1, "realName": "GNZ Z", "groupName": "GNZ48", "groupId": 12, "teamId": 201, "teamName": "TEAM Z" },
                { "userId": 2, "realName": "SNH N", "groupName": "SNH48", "groupId": 10, "teamId": 102, "teamName": "TEAM NII" },
                { "userId": 3, "realName": "GNZ G", "groupName": "GNZ48", "groupId": 12, "teamId": 202, "teamName": "TEAM G" },
                { "userId": 4, "realName": "SNH S", "groupName": "SNH48", "groupId": 10, "teamId": 101, "teamName": "TEAM SII" }
            ],
            "teamInfo": [
                { "teamId": 201, "groupId": 12, "groupName": "GNZ48", "teamSort": 2 },
                { "teamId": 202, "groupId": 12, "groupName": "GNZ48", "teamSort": 1 },
                { "teamId": 102, "groupId": 10, "groupName": "SNH48", "teamSort": 2 },
                { "teamId": 101, "groupId": 10, "groupName": "SNH48", "teamSort": 1 }
            ],
            "groupInfo": [
                { "groupId": 10, "groupName": "SNH48", "groupSort": 1 },
                { "groupId": 12, "groupName": "GNZ48", "groupSort": 2 }
            ]
        }));
        let snapshot = build_member_snapshot(&db);
        let ids: Vec<i64> = snapshot
            .members
            .iter()
            .map(|member| member.user_id)
            .collect();
        assert_eq!(
            ids,
            vec![4, 2, 3, 1],
            "分区顺序须跟原版成员树：团体 groupSort → 队伍 teamSort → 原始行"
        );
    }

    #[test]
    fn snapshot_exposes_officials_with_follow_and_block_flags() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "d48-official-snapshot-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("database.json");
        std::fs::write(
            &db_path,
            json!({
                "officialInfo": [
                    { "userId": 900, "realName": "袋王", "avatar": "/avatar/daiwang.png" },
                    { "userId": 901, "nickname": "SNH48官方", "avatar": "https://source.48.cn/official.png" },
                    { "realName": "缺 ID 的脏数据" }
                ]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("user-flags.json"),
            json!({ "followedMemberIds": [900], "blockedMemberIds": [901] }).to_string(),
        )
        .unwrap();
        let db = Database::load(&db_path);
        let snapshot = build_member_snapshot(&db);
        assert_eq!(snapshot.followed_ids, vec![900]);
        assert_eq!(
            snapshot.officials,
            vec![
                OfficialAccount {
                    user_id: 900,
                    name: "袋王".to_string(),
                    avatar_url: "https://source.48.cn/avatar/daiwang.png".to_string(),
                    followed: true,
                    blocked: false,
                },
                OfficialAccount {
                    user_id: 901,
                    name: "SNH48官方".to_string(),
                    avatar_url: "https://source.48.cn/official.png".to_string(),
                    followed: false,
                    blocked: true,
                },
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_reads_weibo_fields_and_preserves_followed_order() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("d48-weibo-snapshot-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("database.json");
        std::fs::write(
            &db_path,
            json!({
                "starInfo": [
                    { "userId": 1, "realName": "甲", "wbName": "甲微博", "wbUid": "12345" },
                    { "userId": 2, "realName": "乙" }
                ],
                "allmembers": [
                    { "pocket_id": "2", "sname": "乙", "weibo_uid": "67890" }
                ]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("user-flags.json"),
            json!({ "followedMemberIds": [2, 1, 999], "blockedMemberIds": [] }).to_string(),
        )
        .unwrap();
        let db = Database::load(&db_path);
        let snapshot = build_member_snapshot(&db);
        assert_eq!(snapshot.followed_ids, vec![2, 1, 999]);
        let first = snapshot
            .members
            .iter()
            .find(|member| member.user_id == 1)
            .unwrap();
        assert_eq!(first.wb_name, "甲微博");
        assert_eq!(first.wb_uid, "12345");
        let second = snapshot
            .members
            .iter()
            .find(|member| member.user_id == 2)
            .unwrap();
        assert_eq!(second.wb_name, "");
        assert_eq!(second.wb_uid, "67890");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_pocket_followed_only_adds_and_reports_counts() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("d48-member-merge-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("database.json");
        std::fs::write(
            &db_path,
            json!({
                "starInfo": [
                    { "userId": 1, "realName": "甲成员" },
                    { "userId": 2, "realName": "乙成员" }
                ]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("user-flags.json"),
            json!({ "followedMemberIds": [2], "blockedMemberIds": [] }).to_string(),
        )
        .unwrap();
        let db = Database::load(&db_path);
        let first = merge_pocket_followed(&db, &[1, 2, 999, 1, 0, -3]).unwrap();
        assert_eq!(first.pulled, 4, "有效条数含重复，与旧版计数一致");
        assert_eq!(first.added, 2, "1 与 999 是新加入的，2 已存在");
        assert_eq!(first.total, 3);
        assert_eq!(first.resolved, 2, "999 不在成员库中，不算解析成功");
        assert_eq!(db.member_flag_ids("followed").unwrap().len(), 3);
        // 再同步同一批：只增不删，不重复写入。
        let second = merge_pocket_followed(&db, &[1, 2, 999]).unwrap();
        assert_eq!(second.added, 0);
        assert_eq!(second.total, 3);
        assert_eq!(second.resolved, 2);
        // 已在本地的关注不会因为口袋名单没有它而被删除。
        let third = merge_pocket_followed(&db, &[1]).unwrap();
        assert_eq!(third.added, 0);
        assert_eq!(third.total, 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
