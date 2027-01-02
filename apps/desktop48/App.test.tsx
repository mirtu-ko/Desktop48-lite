// Headless proof: the POC shell navigates, the recycling list mounts, the
// controlled native Input emits onChange, onSubmit and IME composition.
import { expect, open, test } from "nsh/test";
import { arrivalIdsAfter, buildRoomTabs, canDeleteRoomMessage, canReplyToRoomMessage, classifyRoomDateError, dateToNextTime, hasRoomMessageOnDay, isRoomDateQueryable, mergeRoomMessagePages, nextRoomPageCursor, resolveRoomArchiveStart, resolveRoomDateChannel, roomAlbumDownloadSummary, roomAlertSummary, roomDateFullTime, roomLocalDateString, ROOM_ARCHIVE_START, compareRoomNickname, compareRoomSortKeys, dockUnreadText, isRoomPlaceholderText, isPocketFollowSource, isLocalFollowSource, showRoomLocalBadge, liveCardBadge, liveCardHint, liveShareTitle, webShareTitle, mergeRealtimeMessages, readRoomDraft, roomClockTime, roomCompactClock, roomCopyTargets, roomCopyText, roomDraftKey, roomFollowSource, roomMemberDisplayName, ROOM_FONT_TIERS, roomMessageFontLabel, ROOM_LONG_TEXT_LIMIT, roomMessageFontSize, roomPreviewFromRawContent, roomPreviewOf, roomPreviewText, roomQuoteTone, roomReplyExcerpt, roomReplyTargetFromMessage, roomRoleLabel, roomSendDisabledReason, roomShortDateTime, roomTextPreview, roomTimeline, roomVideoBox, shouldAutoMarkSeen, shouldResortRoomUnread, shouldSkipRoomPoll, roomHistoryAnchoredOffset, shouldRearmRoomHistory, shouldTriggerRoomHistoryLoad, ROOM_HISTORY_LOAD_COOLDOWN_MS, isRoomClosed, pickClosureHints, resolveRoomClosure, smallRoomGateHint, smallRoomGateNotice, smallRoomRequiresAnswer, sortRoomEntries, unreadBadgeText, unreadChannelCountOf, unreadCountOf, unreadDividerBeforeId, unreadDividerIndex, unreadRoomOf, unreadTotal, writeRoomDraft, type RoomDraft } from "./src/features/rooms/rooms-view";
import { ALL_MEMBERS_FILTER, FOLLOWED_FILTER, filterMembers, formatBirthday, formatBirthdayCountdown, joinTimeKey, memberBlockActionLabel, memberDaysUntilBirthday, memberExperienceText, memberFilterOptions, memberFollowActionLabel, memberGroups, memberSourceLabel, memberTags, MEMBER_SORT_OPTIONS, sortMembers, MEMBER_TABS, MEMBER_TAB_LIBRARY, MEMBER_TAB_STATS, MEMBER_STATUS_ACTIVE, MEMBER_STATUS_HIATUS, MEMBER_STATUS_LEFT, memberMatchesTab, memberTabCounts, memberCountText, buildMemberSections, monthBirthdayEntries, birthdayTodayEntries, birthdayNextEntry, birthdayEntryCountdown, memberSearchSegments, filterStatsMembers, memberStatsOverview, memberDistribution, memberIsHonorary, memberWeiboLabel, memberWeiboUrl, type MemberRecord } from "./src/features/members/member-view";
import { applyLiveFloatMessage, buildPlaybackFilterTree, describeLiveLoadFailure, filterLiveItems, fitLiveFloatBounds, fitLiveFloatSize, hasMoreLivePage, isNearLiveListBottom, mergeLiveFeed, formatIdleWait, formatLiveRelativeDate, formatLiveTimestamp, formatOnlineCount, formatRecordingBytes, formatRecordingElapsed, formatWatchDuration, isLiveFloatWindowId, isOngoingShow, liveBadgeLabel, liveDurationLabel, liveFilterOptions, liveTeamBadge, liveFloatBarHeight, liveFloatGeometry, liveFloatInitialState, liveFloatWindowId, liveFloatWindowIdFor, liveListFooter, liveRowFillerCount, liveRows, LIVE_FLOAT_MAX_WINDOWS, LIVE_IDLE_REFRESH_MS, LIVE_ONLINE_POLL_MS, LIVE_STATUS_POLL_MS, nextLiveFloatTopmostPreference, normalizeLiveFloatTopmost, ongoingShows, openLiveFloatWindowCount, playbackFilterKey, playbackFilterOptions, playbackFilterRequest, previewPlaybacks, previewPlaybacksTitle, previewShows, previewShowsTitle, readLiveFloatAspect, recordingStateLabel, replayDatePrefix, replayFloatWindowId, resolveLiveFloatPosition, resolveLiveFloatTopmost, searchPlaybackFilterTree, shouldShowOngoingShowsInList, type LiveRecord } from "./src/features/live/live-view";
import { buildLivePlayerHtml, buildVodPlayerHtml, normalizeCarouselIntervalMs, PLAYER_BASE_URL, PLAYER_LIVE_BASE_URL, playerBaseUrl, resolveLiveCarouselImages } from "./src/player/island";
import { parsePlayerMessage } from "./src/player/protocol";
import { SHOW_GROUP_TABS, formatShowCardTime, formatShowShortTime, isTodayShow, mergeShowPage, preferredReplayStream, shortTeamName, showCardAction, showCardPadding, showGridMetrics, showLockedHint, showPageNoMore, showPreviewClickAction, showStatusLabel, showTabbarOffsetTop, showTeamColor, showVerticalStep, sortHistoryShows, sortScheduleShows, type ShowDetail, type ShowRecord } from "./src/features/shows/show-view";
import { albumTagLabel, albumTagOptions, albumTotalDurationLabel, albumTrackKey, albumYearOptions, durationSeconds, filterAlbums, formatPlaybackTime, formatReleaseDate, pickRandomTracks, playableSongCount, searchAlbumSongs, type AlbumRecord } from "./src/features/albums/album-view";
import { ALL_ELECTIONS, LATEST_ELECTION, electionAvatarUrl, electionHistoryChart, electionHistoryStats, electionMedalColor, electionMembers, electionTotals, filterElectionMembers, findElection, electionGroupColor, formatElectionDate, formatElectionVotes, formatRankChange, latestHistoryGroup, memberHistory, rankChange, sectionTitleOf, type Election, type ElectionMember } from "./src/features/elections/elections-view";
import { dockReserve, gridColumnCount, memberGridColumnCount } from "./src/shared/lib/layout-view";
import { EMPTY_ICON_STYLE, detailDrawerWidth } from "./src/shared/ui/chrome";
import { applyRoomImagePinchZoom, applyRoomImageWheelZoom, buildRoomImagePreviewItems, clampRoomImageZoom, rotateRoomImage, roomImageDownloadStem, roomImagePreviewIndex, sanitizeRoomImageFileName, stepRoomImageIndex, stepRoomImageZoom } from "./src/features/rooms/room-image-preview";
import { POCKET_DANMAKU_MAX_LENGTH, LIVE_BARRAGE_TTL_MS, activeLiveBubbles, appendLiveBubble, computeLiveDanmakuLayout, formatLiveMoney, isLiveSelfEcho, liveBubbleFromMessage, normalizeLiveChatMessage, normalizePocketChatMessage, pocketSourceUrl as livePocketSourceUrl, splitDanmakuContent, extractCohostUsers } from "./src/features/live/live-danmaku";
import { MAX_BIG_BADGES, MAX_GENERIC_BADGES, MAX_SPECIAL_BADGES, normalizeDanmakuColor, resolveDanmakuBadgePlan } from "./src/features/live/danmaku-decorations";
import { buildDanmakuBubbleSkinStyle, createBubbleSkinStore, resolveBubbleSkinUrl, resolveGiftEffectUrl } from "./src/features/live/danmaku-bubble-skin";
import { LIVE_DANMAKU_HARD_MAX_ITEMS, LIVE_DANMAKU_HISTORY_MAX_ITEMS, LIVE_DANMAKU_MAX_ITEMS, computeVodProgressAnchorIndex, createLiveDanmakuOverlay, createVodDanmakuOverlay, estimateDanmakuRowHeight, filterExpandedDanmakuEntries, resolveDanmakuAnchorIndex } from "./src/features/live/danmaku-stream";
import { createEntryEffectQueue, createGiftEffectQueue } from "./src/features/live/gift-effect-queue";
import { normalizePocketFollowIds, pocketFollowStatus, replayPocketFollowChanges } from "./src/features/account/pocket-follow";
import { PLAYBACK_DANMAKU_DISPLAY_SECONDS, PLAYBACK_DANMAKU_MAX_VISIBLE, activePlaybackDanmaku, filterPlaybackDanmaku, formatPlaybackDanmakuDate, parsePlaybackBarrage, parsePlaybackBarrageTime } from "./src/features/live/playback-danmaku";
import { BILIBILI_QN_LABELS, formatBilibiliOnline, formatBilibiliQnLabel, normalizeBilibiliQualities, normalizeRoomText, pickBilibiliRoom } from "./src/features/live/bilibili-room";
import { hintOfShow } from "./src/features/live/bilibili-show";
import { BACK_TOP_SHOW_THRESHOLD, backTopVisible } from "./src/shared/lib/page-control";
import { buildFollowedMemberEntries, followedRailLabel, layoutFollowedRail } from "./src/features/live/followed-members";
import { centerWindow, computeWindowBounds, fitWindowToWorkArea, initialMainGeometry } from "./src/shared/lib/window-geometry";
import { advanceMessageCursors, conversationTimeLabel, formatRelativeDate, isOutgoingMessage, mergeMessagePage, pocketSourceUrl, sortConversationHistory, toConversation, toConversationPage, toDirectMessage, toDirectMessagePage } from "./src/features/messages/messages-view";
import { FANPAI_PREF_STORAGE_KEY, fanpaiAvailableAnswers, fanpaiClientError, fanpaiConfirmMessage, fanpaiDialogHeight, fanpaiInitialChoice, fanpaiMinimum, parseFanpaiPreference, serializeFanpaiPreference } from "./src/features/rooms/fanpai-view";
import { buildUmamiBody, countBucket, durationBucket, REPORT_HOSTNAME, sanitizePagePath, UMAMI_WEBSITE_ID } from "./src/shared/lib/umami";
import { resetRoomEnterTrackerForTest, shouldTrackRoomEnter } from "./src/features/rooms/room-enter-tracker";
import { defaultRemoteConfig, isRemoteConfigExpired, parseRemoteConfig, REMOTE_CONFIG_MAX_STALE_MS, resolveMediaConfig } from "./src/features/albums/remote-config";
import { acquireCircuit, CIRCUIT_BASE_COOLDOWN_MS, CIRCUIT_FAILURE_THRESHOLD, CIRCUIT_MAX_COOLDOWN_MS, CircuitOpenError, reportCircuitFailure, reportCircuitSuccess, resetCircuitBreaker } from "./src/shared/lib/net-circuit";
import { parseCachedAlbums, parseCachedOfficialSiteVideos, parseCachedOfficialVideos } from "./src/features/albums/media-cache";
import { formatPlayCount, formatVideoDate, mergeOfficialVideoTypes, normalizeOfficialVideoTypes, officialVideoGroupColor, officialVideoGroupLabel, officialVideoPage, officialVideoSubtitle, officialVideoTypeLabel, resolveOfficialVideoUrl } from "./src/features/albums/official-video";
import { formatOfficialSiteVideoDate, officialSiteVideoCategoryKey, officialSiteVideoCategoryLabel, officialSiteVideoGroupColor, officialSiteVideoGroupLabel, officialSiteVideoPlatform, resolveOfficialSiteImage, sortOfficialSiteVideos } from "./src/features/albums/official-site-video";
import { resolveRoomBackground, resolveRoomBackgroundValue, roomBackgroundPositionForSize } from "./src/features/rooms/room-background";
import { buildRoomBubbleDecorations, buildRoomBubbleSkinStyle, createRoomBubbleSkinStore, getRoomBubbleSide, resolveRoomBubbleLayout } from "./src/features/rooms/room-bubble-skin";

test("navigates the main product areas and settings groups", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  expect(app.shows("live-tab-live")).toBe(true);
  expect(app.shows("live-tab-replay")).toBe(true);
  await app.press("nav-members");
  expect(app.shows("members-tab-10")).toBe(true);
  expect(app.shows("members-tab-stats")).toBe(true);
  await app.press("nav-settings");
  await app.press("settings-nav-app");
  expect(app.shows("settings-reload")).toBe(true);
  expect(app.texts().join("")).toContain("还原点备份");
  await app.press("settings-nav-about");
  expect(app.shows("settings-group-about")).toBe(true);
  // 迁移验证台已随实验页移除。
  expect(app.shows("nav-overview")).toBe(false);
  expect(app.shows("nav-native")).toBe(false);
  expect(app.shows("nav-webview")).toBe(false);
  expect(app.shows("nav-lab-room")).toBe(false);
});

test("keeps main pages alive so search, filter and scroll state survive navigation", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });

  // 成员页搜索：切走再切回不丢输入与搜索结果状态。
  await app.press("nav-members");
  await app.type("id:members-search", "no-such-member-zzzz");
  expect(app.value("id:members-search")).toBe("no-such-member-zzzz");

  // 设置页分组选择：切回仍停在设置「应用」组，不回到默认组。
  await app.press("nav-settings");
  expect(app.shows("id:members-search")).toBe(false);
  await app.press("settings-nav-app");
  expect(app.shows("settings-reload")).toBe(true);

  // 公演页团体筛选：切走再切回保持选中态。
  await app.press("nav-shows");
  await app.press("shows-group-SNH48");
  await app.wait(400);
  const selectedGroup = app.viewStyle("shows-group-SNH48")?.backgroundColor;
  expect(selectedGroup).toBeTruthy();

  // 总选页滚动位置：切走再切回仍停留在原滚动偏移。
  await app.press("nav-elections");
  const beforeScroll = app.layout("elections-tab-members");
  expect(beforeScroll).not.toBeNull();
  await app.scroll("id:elections-scroll", 240);
  const afterScroll = app.layout("elections-tab-members");
  expect(afterScroll).not.toBeNull();
  expect(Math.abs(afterScroll!.y - beforeScroll!.y)).toBeGreaterThan(40);

  await app.press("nav-members");
  expect(app.shows("id:members-search")).toBe(true);
  expect(app.value("id:members-search")).toBe("no-such-member-zzzz");

  await app.press("nav-settings");
  expect(app.shows("settings-reload")).toBe(true);

  await app.press("nav-shows");
  expect(app.viewStyle("shows-group-SNH48")?.backgroundColor).toBe(selectedGroup);

  await app.press("nav-elections");
  const restoredScroll = app.layout("elections-tab-members");
  expect(restoredScroll).not.toBeNull();
  expect(Math.abs(restoredScroll!.y - afterScroll!.y)).toBeLessThan(2);
});


function firstAccessibilityLabel(node: unknown, prefix: string): string | null {
  if (!node || typeof node !== "object") return null;
  const value = node as { label?: unknown; children?: unknown };
  if (typeof value.label === "string" && value.label.startsWith(prefix)) return value.label;
  if (Array.isArray(value.children)) {
    for (const child of value.children) {
      const found = firstAccessibilityLabel(child, prefix);
      if (found) return found;
    }
  }
  return null;
}

test("starts on the real-backend member library", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-members");
  expect(app.shows("id:members-search")).toBe(true);
  expect(app.shows("members-sort-default")).toBe(true);
  expect(app.shows("members-density-compact")).toBe(true);
  expect(app.shows("members-tab-10")).toBe(true);
  expect(app.shows("members-tab-library")).toBe(true);
  expect(app.shows("members-tab-stats")).toBe(true);
  const intro = app.texts().join("");
  expect(intro).toContain("更新成员数据库");
  await app.press("members-tab-stats");
  expect(app.shows("id:members-stats-scroll")).toBe(true);
  expect(app.texts().join("")).toContain("数据看板");
  await app.press("members-tab-10");
  // A checkout may have no existing database (CI): an empty data directory
  // still opens and shows the empty state. With member data, exercise the real
  // typed backend, recycled list, filters, search and a follow-write round trip.
  if (app.shows("id:members-list")) {
    expect(app.shows("id:members-search")).toBe(true);
    expect(app.shows("member-detail")).toBe(false);
    await app.press("members-tab-library");
    expect(app.shows("id:members-list")).toBe(true);
    await app.type("id:members-search", "no-such-member-zzzz");
    expect(app.texts()).toContain("没有匹配的成员");
    await app.press("members-clear-search");
    expect(app.shows("id:members-list")).toBe(true);
    await app.press("members-tab-10");
    expect(app.shows("id:members-list")).toBe(true);
    const rowLabel = firstAccessibilityLabel(app.accessibility("id:members-list"), "member-row-");
    expect(rowLabel).not.toBe(null);
    await app.press(`label:${rowLabel}`);
    expect(app.shows("member-detail")).toBe(true);
    expect(app.shows("member-detail-close")).toBe(true);
    expect(app.shows("member-toggle-follow")).toBe(true);
    expect(app.shows("member-toggle-block")).toBe(true);
    await app.wait(300);
    await app.press("member-detail-overlay", { position: { x: 12, y: 12 } });
    expect(app.shows("member-detail")).toBe(false);
    await app.press(`label:${rowLabel}`);
    expect(app.shows("member-detail")).toBe(true);
    const wasFollowed = app.texts().join("").includes("已关注");
    await app.press("member-toggle-follow");
    await app.waitUntil(() => app.texts().join("").includes("已在数据目录"));
    expect(app.texts().join("")).toContain(wasFollowed ? "已在数据目录取消关注" : "已在数据目录关注");
    // Write the inverse so the transient headless data directory ends unchanged.
    await app.press("member-toggle-follow");
    expect(app.texts().join("")).toContain(wasFollowed ? "已在数据目录关注" : "已在数据目录取消关注");
    await app.press("member-detail-close");
    expect(app.shows("member-detail")).toBe(false);
  } else {
    expect(app.texts().join("")).toContain("暂无成员信息");
  }
});

test("writes validated real settings through the typed backend", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-settings");
  expect(app.shows("settings-login")).toBe(true);
  expect(app.shows("settings-nav-content")).toBe(true);
  expect(app.shows("settings-nav-media")).toBe(true);
  expect(app.shows("settings-nav-app")).toBe(true);
  await app.press("settings-nav-content");
  // 未登录时按原版隐藏房间消息设置卡，只保留屏蔽成员卡。
  expect(app.shows("settings-room-message-card")).toBe(false);
  expect(app.shows("settings-messageFontSize-large")).toBe(false);
  expect(app.texts().join("")).toContain("尚未屏蔽任何成员，点击「屏蔽成员」前往成员页操作");
  expect(app.shows("settings-open-members")).toBe(true);
  await app.press("settings-nav-media");
  expect(app.shows("settings-floatTopmost-always")).toBe(true);
  expect(app.shows("settings-showLiveSource-bilibili")).toBe(true);
  expect(app.shows("settings-refresh-recordings")).toBe(false);
  expect(app.texts().join("")).toContain("优先使用 B 站官方直播间直播流");
  expect(app.texts().join("")).not.toContain("真实直播录制任务");
  expect(app.texts().join("")).toContain("回放与录制文件的保存位置");
  await app.press("settings-showLiveSource-bilibili");
  expect(app.texts().join("")).toContain("公演直播源已设为「B 站优先」");
  await app.press("settings-floatTopmost-always");
  expect(app.texts().join("")).toContain("已保存 floatTopmost = always");
  expect(app.texts().join("")).toContain("点击输入框选择目录");
  await app.press("settings-bilibili-save");
  expect(app.texts().join("")).toContain("请先粘贴 B 站 Cookie");
  // 关于组：默认折叠，展开后出现相关链接 / 权利声明 / 参考项目致谢。
  expect(app.shows("settings-link-GitHub 仓库")).toBe(false);
  await app.press("settings-about-toggle");
  expect(app.shows("settings-link-GitHub 仓库")).toBe(true);
  expect(app.texts().join("")).toContain("版权声明");
  expect(app.texts().join("")).toContain("参考项目致谢");
});

test("member view-model filters by follow/group/search and formats birthdays", () => {
  const sample: MemberRecord[] = [
    { userId: 1, name: "张语格", stageName: "章鱼哥", pinyin: "zhang yuge", abbr: "zyg", group: "SNH48", groupId: 10, teamId: 0, team: "荣誉毕业生", status: 1, teamColor: "#8FD3F6", teamBadge: "", birthday: "05-11", height: "170", bloodType: "A", constellation: "金牛座", birthplace: "", joinTime: "2012-10-14", specialty: "唱歌、跳舞", avatarUrl: "", hobbies: "看书、听歌", wbName: "张语格微博", wbUid: "12345", periodName: "SNH48 一期生", photos: ["https://source.48.cn/photo/a.jpg"], followed: true, blocked: false, sid: "10019", ranking: "5", company: "上海丝芭文化传媒集团有限公司", experience: "2012.10.14 加入SNH48一期生<br>2013.04.17 一期生审查通过", catchPhrase: "大家好，我是张语格", officialMatched: true },
    { userId: 2, name: "成员乙", stageName: "乙", pinyin: "cheng yuan yi", abbr: "cyy", group: "GNZ48", groupId: 12, teamId: 39, team: "Team NIII", status: 1, teamColor: "#ABCA14", teamBadge: "https://source.48.cn/badge.png", birthday: "12-01", height: "", bloodType: "", constellation: "", birthplace: "", joinTime: "", specialty: "", avatarUrl: "", hobbies: "", wbName: "", wbUid: "", periodName: "", photos: [], followed: false, blocked: false, sid: "", ranking: "", company: "", experience: "", catchPhrase: "", officialMatched: false },
    { userId: 3, name: "成员丙", stageName: "丙", pinyin: "cheng yuan bing", abbr: "cyb", group: "SNH48", groupId: 10, teamId: 1, team: "Team SII", status: 1, teamColor: "#8FD3F6", teamBadge: "", birthday: "", height: "", bloodType: "", constellation: "", birthplace: "", joinTime: "2014.7.5", specialty: "", avatarUrl: "", hobbies: "", wbName: "", wbUid: "67890", periodName: "", photos: [], followed: true, blocked: false, sid: "20002", ranking: "2", company: "上海丝芭文化传媒集团有限公司", experience: "2014.07.05 加入SNH48", catchPhrase: "", officialMatched: true },
  ];
  expect(filterMembers(sample, ALL_MEMBERS_FILTER, "").length).toBe(3);
  expect(filterMembers(sample, FOLLOWED_FILTER, "").map((m) => m.userId)).toEqual([1, 3]);
  expect(filterMembers(sample, "group:GNZ48", "").map((m) => m.userId)).toEqual([2]);
  expect(filterMembers(sample, FOLLOWED_FILTER, "SNH48 章鱼").map((m) => m.userId)).toEqual([1]);
  expect(filterMembers(sample, ALL_MEMBERS_FILTER, "niii").map((m) => m.userId)).toEqual([2]);
  expect(memberGroups(sample).find((g) => g.label === "SNH48")?.count).toBe(2);
  expect(memberFilterOptions(sample).find((f) => f.key === FOLLOWED_FILTER)?.count).toBe(2);
  expect(formatBirthday("05-11")).toBe("5 月 11 日");
  expect(formatBirthday("")).toBe("—");
  expect(memberFollowActionLabel(sample[0])).toBe("★ 已关注 · 点击取消");
  expect(memberFollowActionLabel({ followed: true, blocked: true })).toBe("已屏蔽 · 点击解除屏蔽并关注");
  expect(memberBlockActionLabel({ blocked: false })).toBe("屏蔽此成员（不取消关注）");
  expect(memberBlockActionLabel({ blocked: true })).toBe("取消屏蔽（保留当前关注）");
  expect(MEMBER_SORT_OPTIONS.map((option) => option.key)).toEqual(["default", "rank", "name"]);
  expect(joinTimeKey("2016-09-15")).toBe(20160915);
  expect(joinTimeKey("2016年9月15日")).toBe(20160915);
  expect(joinTimeKey("2016.9.5")).toBe(20160905);
  expect(joinTimeKey("20160915")).toBe(20160915);
  expect(joinTimeKey("")).toBe(Number.MAX_SAFE_INTEGER);
  expect(sortMembers(sample, "default").map((m) => m.userId)).toEqual([1, 3, 2]);
  expect(sortMembers(sample, "rank").map((m) => m.userId)).toEqual([3, 1, 2]);
  expect(sortMembers([
    { ...sample[0], name: "Charlie" },
    { ...sample[1], name: "Alice" },
    { ...sample[2], name: "Bob" },
  ], "name").map((m) => m.name)).toEqual(["Alice", "Bob", "Charlie"]);
  expect(memberSourceLabel(sample[0])).toBe("口袋 + 官网资料");
  expect(memberSourceLabel(sample[1])).toBe("仅口袋资料");
  expect(memberExperienceText("第一行<br>第二行<br/><b>第三行</b>")).toBe("第一行\n第二行\n第三行");
  expect(memberExperienceText("")).toBe("—");
  expect(memberDaysUntilBirthday("05-11", new Date(2026, 4, 9))).toBe(2);
  expect(memberDaysUntilBirthday("05-09", new Date(2026, 4, 9))).toBe(0);
  expect(memberDaysUntilBirthday("01-01", new Date(2026, 11, 31))).toBe(1);
  expect(memberDaysUntilBirthday("02-29", new Date(2026, 1, 27))).toBe(2);
  expect(memberDaysUntilBirthday("", new Date(2026, 0, 1))).toBe(null);
  expect(formatBirthdayCountdown("05-09", new Date(2026, 4, 9))).toBe("今天");
  expect(formatBirthdayCountdown("05-11", new Date(2026, 4, 9))).toBe("还有 2 天");
  expect(formatBirthdayCountdown("05-10", new Date(2026, 4, 9))).toBe("明天");
  expect(formatBirthdayCountdown("", new Date(2026, 0, 1))).toBe("—");
  expect(memberTags("唱歌、跳舞, 看书；听歌/唱歌")).toEqual(["唱歌", "跳舞", "看书", "听歌"]);
  expect(memberTags("")).toEqual([]);
  expect(sample[0].hobbies).toBe("看书、听歌");
  expect(sample[0].periodName).toBe("SNH48 一期生");
  expect(sample[0].photos).toEqual(["https://source.48.cn/photo/a.jpg"]);

  // 原版成员页：分团 tabs、在团/暂休/退团分区、原版计数与生日墙。
  expect(MEMBER_TABS.map((tab) => tab.key)).toEqual(["10", "12", "11", "14", "21", MEMBER_TAB_LIBRARY, MEMBER_TAB_STATS]);
  expect(memberMatchesTab(sample[0], "10")).toBe(true);
  expect(memberMatchesTab(sample[0], MEMBER_TAB_LIBRARY)).toBe(true);
  expect(memberMatchesTab(sample[0], MEMBER_TAB_STATS)).toBe(false);
  expect(memberTabCounts(sample, "10")).toEqual({ active: 2, inactive: 0, total: 2 });
  const withInactive: MemberRecord[] = [
    ...sample,
    { ...sample[1], userId: 4, name: "暂休成员", status: MEMBER_STATUS_HIATUS, team: "Team NIII", birthday: "05-20" },
    { ...sample[1], userId: 5, name: "退团成员", status: MEMBER_STATUS_LEFT, team: "Team NIII", birthday: "05-01" },
  ];
  const snhSections = buildMemberSections(withInactive, "10", "", "default");
  expect(snhSections.length).toBeGreaterThan(0);
  expect(snhSections.every((section) => section.members.every((member) => member.status === MEMBER_STATUS_ACTIVE))).toBe(true);
  expect(snhSections.some((section) => section.title === "荣誉毕业生" && section.members.some((m) => m.userId === 1))).toBe(true);
  const librarySections = buildMemberSections(withInactive, MEMBER_TAB_LIBRARY, "", "default");
  expect(librarySections.filter((section) => section.muted).map((section) => section.title)).toEqual(["暂休", "退团"]);
  expect(librarySections.find((section) => section.title === "暂休")?.members[0]?.userId).toBe(4);
  expect(librarySections.some((section) => section.title === "SNH48 · Team SII")).toBe(true);
  expect(buildMemberSections(withInactive, MEMBER_TAB_STATS, "", "default")).toEqual([]);
  expect(memberCountText("10", 2, 0, false)).toBe("在团 2 人");
  expect(memberCountText(MEMBER_TAB_LIBRARY, 2, 3, false)).toBe("在团 2 人 · 离团 3 人");
  expect(memberCountText("10", 1, 0, true)).toBe("命中 1 人");
  const mayEntries = monthBirthdayEntries(withInactive, new Date(2026, 4, 9));
  expect(mayEntries.map((entry) => entry.member.userId)).toEqual([5, 1, 4]);
  expect(birthdayTodayEntries(mayEntries)).toEqual([]);
  expect(birthdayNextEntry(mayEntries)?.member.userId).toBe(1);
  expect(birthdayEntryCountdown(-8)).toBe("已过");
  expect(birthdayEntryCountdown(0)).toBe("今天");
  expect(birthdayEntryCountdown(1)).toBe("明天");
  expect(birthdayEntryCountdown(3)).toBe("还有 3 天");
  expect(memberSearchSegments("张语格", "语")).toEqual([
    { text: "张", hit: false },
    { text: "语", hit: true },
    { text: "格", hit: false },
  ]);
  expect(filterStatsMembers(withInactive, "all", "active").map((m) => m.userId)).toEqual([2, 3]);
  expect(filterStatsMembers(withInactive, "GNZ48", "all").map((m) => m.userId)).toEqual([2, 4, 5]);
  expect(memberIsHonorary(sample[0])).toBe(true);
  const overview = memberStatsOverview(withInactive);
  expect(overview).toEqual({
    total: 5,
    active: 2,
    honorary: 1,
    hiatus: 1,
    left: 1,
    teams: 2,
    ranked: 2,
    averageHeight: "170",
    heightCount: 1,
  });
  expect(memberDistribution(withInactive, (member) => member.group)).toEqual([
    { label: "GNZ48", count: 3 },
    { label: "SNH48", count: 2 },
  ]);
  expect(memberWeiboUrl(sample[0])).toBe("https://weibo.com/u/12345");
  expect(memberWeiboLabel(sample[0])).toBe("张语格微博");
  expect(memberWeiboLabel(sample[2])).toBe("67890");
  expect(memberWeiboUrl(sample[1])).toBe("");
  expect(memberWeiboLabel(sample[1])).toBe("");
});


test("opens on the live page with real public-API controls", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  expect(app.shows("live-tab-live")).toBe(true);
  expect(app.shows("live-tab-replay")).toBe(true);
  expect(app.shows("live-refresh")).toBe(true);
  expect(app.shows("live-filter-all")).toBe(false);
  expect(app.shows("live-filter-video")).toBe(false);
  expect(app.shows("live-filter-radio")).toBe(false);
  expect(app.shows("live-filter-followed")).toBe(false);
  expect(app.shows("id:live-detail-panel")).toBe(false);
  // The initial fetch is real network I/O. Give it a short moment, then
  // accept either a real list or a visible error; never a mock success.
  await app.wait(600);
  const joined = app.texts().join("");
  const hasList = app.shows("id:live-list");
  const hasError = joined.includes("真实直播列表读取失败") || joined.includes("真实开播中") && joined.includes("重试");
  const hasEmpty = (joined.includes("当前筛选下没有直播") || joined.includes("当前没有成员直播")) && joined.includes("已加载 0 个直播");
  expect(hasList || hasError || hasEmpty || joined.includes("正在读取真实直播")).toBe(true);
  if (hasList) {
    expect(app.shows("live-only-followed")).toBe(true);
    await app.press("live-only-followed");
    expect(app.shows("live-only-followed")).toBe(true);
    await app.press("live-refresh");
    expect(app.shows("live-refresh")).toBe(true);
  }
});

test("live idle recommendations, ongoing shows and footers follow original rules", () => {
  const now = new Date(2026, 11, 19, 20, 0, 0).getTime();
  const today = new Date(2026, 11, 19, 19, 30, 0).getTime();
  const tomorrow = new Date(2026, 11, 20, 19, 30, 0).getTime();
  const shows: ShowRecord[] = [
    { liveId: "s1", title: "今晚公演", subTitle: "TEAM SII", coverUrl: "", status: 2, startMs: today, endMs: 0, playNum: 0, teams: [] },
    { liveId: "s2", title: "明日公演", subTitle: "TEAM NII", coverUrl: "", status: 1, startMs: tomorrow, endMs: 0, playNum: 0, teams: [] },
    { liveId: "s3", title: "稍晚公演", subTitle: "TEAM HII", coverUrl: "", status: 2, startMs: today + 1800000, endMs: 0, playNum: 0, teams: [] },
  ];
  expect(isOngoingShow(shows[0])).toBe(true);
  expect(isOngoingShow(shows[1])).toBe(false);
  expect(ongoingShows(shows).map((show) => show.liveId)).toEqual(["s1", "s3"]);
  expect(ongoingShows([...shows].reverse(), 1).map((show) => show.liveId)).toEqual(["s1"]);
  expect(previewShows(shows, now).map((show) => show.liveId)).toEqual(["s1", "s3"]);
  expect(previewShowsTitle(shows, now)).toBe("今晚公演 · 2 场");
  expect(previewShows([shows[1]], now).map((show) => show.liveId)).toEqual(["s2"]);
  expect(previewShowsTitle([shows[1]], now)).toBe("近期公演");
  expect(shouldShowOngoingShowsInList(1, false)).toBe(true);
  expect(shouldShowOngoingShowsInList(9, false)).toBe(true);
  expect(shouldShowOngoingShowsInList(10, false)).toBe(false);
  expect(shouldShowOngoingShowsInList(0, false)).toBe(false);
  expect(shouldShowOngoingShowsInList(5, true)).toBe(false);

  const playbacks: LiveRecord[] = [
    { liveId: "p2", title: "全站最新", anchorName: "乙", userId: "202", coverUrl: "", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: 0, ctimeMs: 300, duration: "", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 4 },
    { liveId: "p1", title: "关注回放", anchorName: "甲", userId: "201", coverUrl: "", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: 0, ctimeMs: 200, duration: "", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 4 },
    { liveId: "p3", title: "较旧全站", anchorName: "丙", userId: "203", coverUrl: "", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: 0, ctimeMs: 100, duration: "", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 4 },
    { liveId: "p1", title: "重复项", anchorName: "甲", userId: "201", coverUrl: "", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: 0, ctimeMs: 50, duration: "", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 4 },
  ];
  const followedIds = new Set([201]);
  expect(previewPlaybacks(playbacks, followedIds, 2).map((item) => item.liveId)).toEqual(["p1", "p2"]);
  expect(previewPlaybacks(playbacks, followedIds).map((item) => item.liveId)).toEqual(["p1", "p2", "p3"]);
  expect(previewPlaybacksTitle(playbacks, followedIds)).toBe("看看回放 · 你关注的成员");
  expect(previewPlaybacksTitle(playbacks, new Set([999]))).toBe("看看回放");
  expect(liveListFooter(true, 3)).toBe("已筛选 · 仅显示关注的 3 个直播");
  expect(liveListFooter(true, 2, true)).toBe("已筛选 · 仅显示关注的 2 个回放");
  expect(liveListFooter(false, 0)).toBe("没有更多直播了");
  expect(liveListFooter(false, 0, true)).toBe("没有更多回放了");
  const filterTree = buildPlaybackFilterTree([
    { userId: 2, name: "成员乙", stageName: "", pinyin: "cheng yuan yi", abbr: "cyy", group: "SNH48", team: "Team SII", groupId: 10, teamId: 1, status: 0 },
    { userId: 1, name: "张语格", stageName: "章鱼哥", pinyin: "zhang yu ge", abbr: "zyg", group: "SNH48", team: "Team SII", groupId: 10, teamId: 1, status: 1 },
    { userId: 3, name: "成员丙", stageName: "丙", pinyin: "cheng yuan bing", abbr: "cyb", group: "GNZ48", team: "Team NIII", groupId: 12, teamId: 39, status: 1 },
  ]);
  expect(filterTree.map((group) => group.label)).toEqual(["SNH48", "GNZ48"]);
  expect(filterTree[0].children[0].children.map((member) => member.userId)).toEqual([1, 2]);
  // 原版只展示成员姓名（realName），昵称（stageName）不参与显示/检索。
  expect(filterTree[0].children[0].children.map((member) => member.label)).toEqual(["张语格", "成员乙"]);
  expect(playbackFilterRequest(null)).toEqual({ userId: "0", teamId: "0", groupId: "0" });
  expect(playbackFilterRequest({ kind: "group", value: "12", label: "GNZ48", path: ["12"] })).toEqual({ userId: "0", teamId: "0", groupId: "12" });
  expect(playbackFilterRequest({ kind: "team", value: "1", label: "Team SII", path: ["10", "1"] })).toEqual({ userId: "0", teamId: "1", groupId: "0" });
  expect(playbackFilterRequest({ kind: "member", value: "3", label: "成员丙", path: ["12", "39", "3"] })).toEqual({ userId: "3", teamId: "0", groupId: "0" });
  expect(playbackFilterOptions(filterTree, "").map(playbackFilterKey)).toEqual([
    "group:10",
    "team:1",
    "member:1",
    "member:2",
    "group:12",
    "team:39",
    "member:3",
  ]);
  expect(playbackFilterOptions(filterTree, "").find((hit) => hit.kind === "member")?.pathLabels).toEqual(["SNH48", "Team SII", "张语格"]);
  // 原版检索口径：姓名 / 拼音 / 缩写，且不按昵称匹配。
  expect(searchPlaybackFilterTree(filterTree, "章鱼哥")).toEqual([]);
  expect(searchPlaybackFilterTree(filterTree, "章鱼")).toEqual([]);
  expect(searchPlaybackFilterTree(filterTree, "张语格").map((hit) => `${hit.kind}:${hit.label}`)).toEqual(["member:张语格"]);
  expect(searchPlaybackFilterTree(filterTree, "zhangyu").map((hit) => hit.label)).toEqual(["张语格"]);
  expect(searchPlaybackFilterTree(filterTree, "zyg").map((hit) => hit.label)).toEqual(["张语格"]);
  expect(searchPlaybackFilterTree(filterTree, "bing").map((hit) => hit.label)).toEqual(["成员丙"]);
  expect(searchPlaybackFilterTree(filterTree, "team niii").map((hit) => hit.label)).toEqual(["Team NIII"]);
  // 原版勘误表按 userId 覆盖上游脏拼音/缩写（417324 王芊诺：wang cuifei / wcf -> Wang QianNuo / wqn）。
  const fixedTree = buildPlaybackFilterTree([
    { userId: 417324, name: "王芊诺", pinyin: "wang cuifei", abbr: "wcf", group: "SNH48", team: "Team SII", groupId: 10, teamId: 1, status: 1 },
  ]);
  expect(searchPlaybackFilterTree(fixedTree, "wqn").map((hit) => hit.label)).toEqual(["王芊诺"]);
  expect(searchPlaybackFilterTree(fixedTree, "qiannuo").map((hit) => hit.label)).toEqual(["王芊诺"]);
  expect(searchPlaybackFilterTree(fixedTree, "cuifei")).toEqual([]);
  expect(formatWatchDuration(0)).toBe("00:00");
  expect(formatWatchDuration(65000)).toBe("01:05");
  expect(formatWatchDuration(3723000)).toBe("1:02:03");
});

test("live replay tab opens the standalone playback list instead of the public shows page", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("live-tab-replay");
  expect(app.shows("live-tab-replay")).toBe(true);
  expect(app.shows("live-tab-live")).toBe(true);
  expect(app.shows("shows-tab-schedule")).toBe(false);
  expect(app.texts().join("")).not.toContain("近期排期");
  expect(app.shows("live-playback-filter")).toBe(true);
  expect(app.shows("live-playback-filter-search")).toBe(true);
  // 原生 Combobox 输入框：逐键输入后值完整且不失焦（旧实现每输入一字符就重建面板导致失焦）。
  await app.type("live-playback-filter-search", "张语格");
  expect(app.value("live-playback-filter-search")).toBe("张语格");
  await app.keyboard.press("escape");
  await app.wait(600);
  const joined = app.texts().join("");
  expect(joined.includes("回放") || joined.includes("真实回放")).toBe(true);
  if (app.shows("id:live-list")) {
    expect(app.shows("live-load-more")).toBe(true);
    await app.press("live-load-more");
    await app.wait(400);
    expect(app.shows("id:live-list")).toBe(true);
  }
  await app.press("live-tab-live");
  expect(app.shows("live-filter-all")).toBe(false);
  expect(app.shows("shows-tab-schedule")).toBe(false);
});

test("live view-model filters real record shapes and formats counts", () => {
  const sample: LiveRecord[] = [
    { liveId: "a", title: "视频直播", anchorName: "甲", userId: "101", coverUrl: "https://source.48.cn/a.jpg", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: 12345, ctimeMs: 1797513943361, duration: "1:02:05", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 2 },
    { liveId: "b", title: "电台", anchorName: "乙", userId: "102", coverUrl: "https://source.48.cn/b.jpg", avatarUrl: "", liveType: 2, liveMode: 0, onlineUserNum: 999, ctimeMs: 1797513862732, duration: "", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 2 },
    { liveId: "c", title: "录屏", anchorName: "丙", userId: "103", coverUrl: "https://source.48.cn/c.jpg", avatarUrl: "", liveType: 1, liveMode: 1, onlineUserNum: 20001, ctimeMs: 1797514463450, duration: "00:12:34", inMicrophoneConnection: false, inMicrophonePkConnection: false, status: 2 },
  ];
  const followed = new Set([101, 103]);
  expect(filterLiveItems(sample, "all", followed).map((item) => item.liveId)).toEqual(["a", "c", "b"]);
  expect(filterLiveItems(sample, "video", followed).map((item) => item.liveId)).toEqual(["a"]);
  expect(filterLiveItems(sample, "radio", followed).map((item) => item.liveId)).toEqual(["b"]);
  expect(filterLiveItems(sample, "screen", followed).map((item) => item.liveId)).toEqual(["c"]);
  expect(filterLiveItems(sample, "followed", followed).map((item) => item.liveId)).toEqual(["a", "c"]);
  expect(liveFilterOptions(sample, followed).find((item) => item.key === "followed")?.count).toBe(2);
  expect(liveDurationLabel(" 2:02:05\n")).toBe("2:02:05");
  expect(liveDurationLabel(null)).toBe("");
  expect(LIVE_IDLE_REFRESH_MS).toBe(120000);
  expect(LIVE_ONLINE_POLL_MS).toBe(90000);
  expect(formatIdleWait(0)).toBe("0 秒");
  expect(formatIdleWait(65000)).toBe("1 分 5 秒");
  expect(formatIdleWait(3720000)).toBe("1 小时 2 分");
  expect(liveBadgeLabel(sample[0])).toBe("视频");
  expect(liveBadgeLabel(sample[1])).toBe("电台");
  expect(liveBadgeLabel(sample[2])).toBe("录屏");
  // 回放卡片沿用原版完整时间戳；直播页空态回放推荐使用相对日期。
  const stamp = new Date(2026, 11, 20, 1, 2, 3).getTime();
  expect(formatLiveTimestamp(stamp)).toBe("2026-12-20 01:02:03");
  const relativeNow = new Date(2026, 11, 20, 12, 0, 0).getTime();
  expect(formatLiveRelativeDate(new Date(2026, 11, 20, 9, 5, 0).getTime(), relativeNow)).toBe("今天 09:05");
  expect(formatLiveRelativeDate(new Date(2026, 11, 19, 22, 30, 0).getTime(), relativeNow)).toBe("昨天 22:30");
  expect(formatLiveRelativeDate(new Date(2026, 11, 17, 8, 0, 0).getTime(), relativeNow)).toBe("3 天前 08:00");
  expect(formatLiveRelativeDate(new Date(2026, 10, 1, 8, 0, 0).getTime(), relativeNow)).toBe("11月1日");
  expect(formatLiveRelativeDate(new Date(2025, 10, 1, 8, 0, 0).getTime(), relativeNow)).toBe("2025年11月1日");
  expect(formatLiveRelativeDate(new Date(2026, 11, 21, 8, 0, 0).getTime(), relativeNow)).toBe("2026-12-21");
  expect(formatOnlineCount(999)).toBe("999");
  expect(formatOnlineCount(12345)).toBe("1.2W");
  expect(formatOnlineCount(20001)).toBe("2W");
  const rows = liveRows(sample, 3);
  expect(rows.length).toBe(1);
  expect(rows[0].items.length).toBe(3);
  expect(liveRows(sample, 2).map((row) => row.items.length)).toEqual([2, 1]);
  const html = buildLivePlayerHtml("http://127.0.0.1:5555/live/token/123.flv", "真实直播 </script><b>");
  expect(html).toContain("http://127.0.0.1:5555/live/token/123.flv");
  expect(html).toContain("enableWorker:false");
  expect(html).toContain("isLive:true");
  expect(html).toContain("reconnecting");
  expect(html).toContain("retry>=3");
  expect(html).toContain('post("ended",{})');
  expect(html).not.toContain("自动重连 3 次仍失败");
  expect(html).toContain("mpegts.js");
  expect(html).toContain("真实直播 &lt;/script&gt;&lt;b&gt;");
  expect(html).not.toContain("真实直播 </script><b>");
  expect(html).not.toContain('class="bar"');
  expect(html).not.toContain('id="status"');
  expect(html).toContain("overflow:hidden");
  expect(html).toContain("<title>真实直播 &lt;/script&gt;&lt;b&gt; · 真实直播</title>");
  expect(html).toContain('<video id="v" class="media" playsinline muted autoplay>');
  const audibleLive = buildLivePlayerHtml("http://127.0.0.1:5555/live/token/123.flv", "真实直播", "", 1, [], 5000, false);
  expect(audibleLive).toContain('<video id="v" class="media" playsinline autoplay>');
  expect(audibleLive).not.toContain('playsinline muted');
  const audibleRadio = buildLivePlayerHtml("http://127.0.0.1:5555/live/token/radio.flv", "真实电台", "", 2, [], 5000, false);
  expect(audibleRadio).toContain('<video id="v" class="media" playsinline autoplay>');
  expect(audibleRadio).not.toContain('playsinline muted');
  const audibleVod = buildVodPlayerHtml("https://alcdn.hls.xiaoka.tv/20261217/abc.m3u8", "真实回放", "", 1, [], 5000, false);
  expect(audibleVod).toContain('<video id="v" class="media" playsinline autoplay preload="metadata">');
  expect(audibleVod).not.toContain('playsinline muted');
  expect(replayDatePrefix(1797513943361)).toBe("20261217");
  expect(replayDatePrefix(0)).toBe("");
  const vod = buildVodPlayerHtml("https://alcdn.hls.xiaoka.tv/20261217/abc.m3u8", "真实回放 </script><b>");
  expect(vod).toContain("hls.js");
  expect(vod).toContain("https://alcdn.hls.xiaoka.tv/20261217/abc.m3u8");
  expect(vod).toContain("真实回放 &lt;/script&gt;&lt;b&gt;");
  expect(vod).not.toContain("真实回放 </script><b>");
  expect(vod).not.toContain('class="bar"');
  expect(vod).not.toContain('id="status"');
  expect(vod).toContain("overflow:hidden");
  expect(vod).toContain("<title>真实回放 &lt;/script&gt;&lt;b&gt; · 真实回放</title>");
  const mp4 = buildVodPlayerHtml("https://example.com/vod.mp4", "MP4 回放");
  expect(mp4).toContain("isHls");
  expect(mp4).toContain("https://example.com/vod.mp4");
  expect(mp4).not.toContain("hls-1.7.4.js");
});


test("opens the public shows page with original group tabs, three sections and no drawer", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-shows");
  expect(app.shows("shows-refresh")).toBe(true);
  expect(app.shows("shows-group-全部")).toBe(true);
  expect(app.shows("shows-group-SNH48")).toBe(true);
  expect(app.shows("shows-group-BEJ48")).toBe(true);
  expect(app.shows("shows-group-GNZ48")).toBe(true);
  expect(app.shows("shows-group-CKG48")).toBe(true);
  expect(app.shows("shows-group-CGT48")).toBe(true);
  expect(app.shows("shows-tab-schedule")).toBe(false);
  expect(app.shows("shows-tab-replays")).toBe(false);
  expect(app.shows("shows-group-all")).toBe(false);
  expect(app.shows("id:show-detail-panel")).toBe(false);
  const initialText = app.texts().join("");
  expect(initialText).not.toContain("真实排期 · 公开回放");
  expect(initialText).not.toContain("近期排期");
  await app.wait(1200);
  const hasSections = app.shows("id:shows-section-today")
    || app.shows("id:shows-section-recent")
    || app.shows("id:shows-section-history");
  if (hasSections) {
    const text = app.texts().join("");
    expect(text.includes("即将开始") || text.includes("最近公演") || text.includes("历史公演")).toBe(true);
    expect(app.shows("id:show-detail-panel")).toBe(false);
    await app.press("shows-group-SNH48");
    await app.wait(400);
    expect(app.shows("shows-group-SNH48")).toBe(true);
    await app.press("shows-group-全部");
    await app.wait(400);
    expect(app.shows("shows-group-全部")).toBe(true);
  } else {
    const text = app.texts().join("");
    expect(text.includes("暂无演出信息，换个团体看看吧") || text.includes("真实公演列表读取失败")).toBe(true);
  }
});

test("show view-model matches the original groupId paging, card actions and layout metrics", () => {
  const sample: ShowRecord[] = [
    { liveId: "s1", title: "SNH48剧场公演", subTitle: "TEAM SII", coverUrl: "https://source.48.cn/a.jpg", status: 1, startMs: 1797592500000, endMs: 0, playNum: 0, teams: [{ teamName: "TEAM SII", teamColor: "90CCEA", logoUrl: "", groupId: 10 }] },
    { liveId: "s2", title: "GNZ48剧场公演", subTitle: "TEAM G", coverUrl: "https://source.48.cn/b.jpg", status: 4, startMs: 1797506100000, endMs: 1797519170515, playNum: 19650, teams: [] },
    { liveId: "s3", title: "《48Hz》公演", subTitle: "SNH48 Team SII", coverUrl: "https://source.48.cn/c.jpg", status: 4, startMs: 1797706100000, endMs: 0, playNum: 0, teams: [] },
  ];
  expect(SHOW_GROUP_TABS.map((tab) => tab.key)).toEqual(["0", "10", "11", "12", "14", "21"]);
  expect(SHOW_GROUP_TABS.map((tab) => tab.label)).toEqual(["全部", "SNH48", "BEJ48", "GNZ48", "CKG48", "CGT48"]);
  expect(sortScheduleShows(sample).map((item) => item.liveId)).toEqual(["s2", "s1", "s3"]);
  expect(sortHistoryShows(sample).map((item) => item.liveId)).toEqual(["s3", "s1", "s2"]);
  const first = mergeShowPage([], { items: [sample[0], sample[2]], next: "1797706100000" }, "schedule");
  expect(first.items.map((item) => item.liveId)).toEqual(["s1", "s3"]);
  expect(first.next).toBe("1797706100000");
  expect(first.noMore).toBe(false);
  const appended = mergeShowPage(first.items, { items: [sample[1], sample[0]], next: "0" }, "schedule");
  expect(appended.items.map((item) => item.liveId)).toEqual(["s1", "s3", "s2"]);
  expect(appended.noMore).toBe(true);
  expect(mergeShowPage([], { items: [sample[0], sample[2]], next: "9" }, "history").items.map((item) => item.liveId)).toEqual(["s3", "s1"]);
  expect(showPageNoMore({ items: [], next: "9" })).toBe(true);
  expect(showPageNoMore({ items: [sample[0]], next: "0" })).toBe(true);
  expect(showPageNoMore({ items: [sample[0]], next: "9" })).toBe(false);
  expect(showCardAction(sample[0], "schedule")).toBe("hint");
  expect(showCardAction({ ...sample[0], status: 2 }, "schedule")).toBe("live");
  expect(showCardAction(sample[1], "schedule")).toBe("hint");
  expect(showCardAction(sample[1], "history")).toBe("playback");
  expect(showPreviewClickAction(sample[0])).toBe("none");
  expect(showPreviewClickAction({ ...sample[0], status: 2 })).toBe("live");
  expect(showPreviewClickAction(sample[1])).toBe("hint");
  expect(showLockedHint(sample[0], sample[0].startMs - 1)).toBe("计划中 · 开播后观看");
  expect(showLockedHint(sample[0], sample[0].startMs + 1)).toBe("尚未开始直播 · 请稍候");
  expect(showLockedHint(sample[1], sample[1].startMs + 1)).toBe("已结束 · 暂无回放");
  expect(showLockedHint({ ...sample[0], status: 2 }, sample[0].startMs + 1)).toBe("");
  expect(showStatusLabel(1)).toBe("待开演");
  expect(showStatusLabel(2)).toBe("进行中");
  expect(showStatusLabel(4)).toBe("已结束 · 可回放");
  expect(shortTeamName("TEAM SII")).toBe("SII");
  expect(showTeamColor("90ccea")).toBe("#90ccea");
  expect(showTeamColor("bad")).toBe("#7467c7");
  const fixedNow = new Date(2026, 11, 19, 12, 0, 0).getTime();
  expect(isTodayShow({ startMs: new Date(2026, 11, 19, 0, 1).getTime() }, fixedNow)).toBe(true);
  expect(isTodayShow({ startMs: new Date(2026, 11, 18, 23, 59).getTime() }, fixedNow)).toBe(false);
  expect(formatShowCardTime(new Date(2026, 0, 2, 9, 5).getTime())).toBe("01月02日 09:05");
  expect(formatShowShortTime(new Date(2026, 0, 2, 9, 5).getTime())).toBe("01-02 09:05");
  expect(showVerticalStep(641)).toBe(0);
  expect(showVerticalStep(900)).toBe(1);
  expect(showTabbarOffsetTop(900)).toBe(64);
  expect(Number(showTabbarOffsetTop(860).toFixed(2))).toBe(61.84);
  expect(showCardPadding(900)).toEqual({ vertical: 10, horizontal: 12 });
  const grid = showGridMetrics(1360);
  expect(grid.columns).toBe(4);
  expect(grid.paddingX).toBe(13.6);
  expect(Number(grid.gap.toFixed(3))).toBe(19.448);
  const detail: ShowDetail = {
    liveId: "s2", title: "公演", subTitle: "", coverUrl: "", status: 4, startMs: 1, endMs: 2, roomId: "1", playNum: 0,
    barrageUrl: "",
    replayStreams: [
      { url: "https://perform-vod.48.cn/low.m3u8", streamType: 2, streamName: "高清" },
      { url: "https://perform-vod.48.cn/high.m3u8", streamType: 3, streamName: "超清" },
      { url: "http://insecure.example/low.m3u8", streamType: 9, streamName: "bad" },
    ],
  };
  expect(preferredReplayStream(detail)?.url).toBe("https://perform-vod.48.cn/high.m3u8");
  expect(preferredReplayStream({ ...detail, status: 1 })).toBeNull();
  expect(preferredReplayStream({ ...detail, replayStreams: [] })).toBeNull();
});


test("opens the real albums page with search, centered detail, queue and native audio", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-albums");
  expect(app.shows("albums-refresh")).toBe(true);
  expect(app.shows("albums-toggle-search")).toBe(true);
  expect(app.shows("albums-random")).toBe(true);
  expect(app.texts()).toContain("专辑");
  expect(app.texts()).toContain("官方视频");
  expect(app.texts()).toContain("官网精选");
  expect(app.shows("id:albums-search")).toBe(false);
  expect(app.shows("id:album-detail-panel")).toBe(false);
  await app.wait(1000);
  // 真实公开曲库请求受网络影响：等待列表、失败态或空态落定，避免停在加载骨架时误判。
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (app.shows("id:albums-list") || app.shows("id:album-page-error") || app.shows("id:albums-skeleton")) {
      if (app.shows("id:albums-list") || app.shows("id:album-page-error")) break;
    }
    await app.wait(200);
  }
  const settled = app.shows("id:albums-list") || app.shows("id:album-page-error");
  expect(settled).toBe(true);
  if (app.shows("id:albums-list")) {
    expect(app.shows("albums-filter-p-all")).toBe(true);
    const joined = app.texts().join("");
    expect(joined).toContain("共 ");
    expect(joined).toContain("张");

    await app.press("albums-toggle-search");
    expect(app.shows("id:albums-search")).toBe(true);
    await app.type("id:albums-search", "千金");
    expect(app.shows("id:albums-search-results")).toBe(true);
    expect(app.texts()).toContain("千金");
    expect(app.texts().join("")).toContain("首");
    await app.press("albums-clear-search");
    expect(app.value("id:albums-search")).toBe("");
    await app.press("albums-toggle-search");
    expect(app.shows("id:albums-search")).toBe(false);
    expect(app.shows("id:albums-list")).toBe(true);

    const cardLabel = firstLabelWithPrefix(app.accessibility(), "album-card-");
    expect(cardLabel).toBeTruthy();
    if (cardLabel) {
      await app.press(cardLabel);
      expect(app.shows("id:album-detail-panel")).toBe(true);
      expect(app.texts()).toContain("播放全部");
      expect(app.texts()).toContain("加入队列");
      expect(app.texts().join("")).toContain("首可播放");
      expect(app.texts()).toContain("曲目");
      expect(app.shows("id:album-modal-player")).toBe(false);
      await app.wait(300);
      await app.press("album-detail-overlay", { position: { x: 12, y: 12 } });
      expect(app.shows("id:album-detail-panel")).toBe(false);
      await app.press(cardLabel);
      expect(app.shows("id:album-detail-panel")).toBe(true);
      await app.press("album-play-all");
      expect(app.shows("id:album-audio-bar")).toBe(true);
      await app.wait(150);
      const audio = app.audio();
      expect(audio.some((call) => call.src.startsWith("https://") && ["open", "preload", "resume", "set"].includes(call.command))).toBe(true);
      await app.press("album-detail-close");
      expect(app.shows("id:album-detail-panel")).toBe(false);
      await app.press("album-audio-list");
      expect(app.shows("id:album-queue-panel")).toBe(true);
      expect(app.texts().join("")).toContain("播放列表");
      await app.press("album-audio-list");
      // 队列在离开专辑页后仍由 App 级原生音频条保持。
      await app.press("nav-members");
      expect(app.shows("id:album-audio-bar")).toBe(true);
    }
  } else {
    expect(app.texts().join("")).toContain("真实曲库读取失败");
  }
});

function firstLabelWithPrefix(node: { label?: string | null; children?: ({ label?: string | null; children?: unknown[] })[] } | null, prefix: string): string | null {
  if (!node) return null;
  if (typeof node.label === "string" && node.label.startsWith(prefix)) return node.label;
  for (const child of node.children || []) {
    const found = firstLabelWithPrefix(child as { label?: string | null; children?: { label?: string | null; children?: unknown[] }[] }, prefix);
    if (found) return found;
  }
  return null;
}

test("album view-model filters years/tags, searches playable songs and builds audio HTML", () => {
  const sample: AlbumRecord[] = [
    { sid: "87", title: "千金", singer: "SNH48", tag: "ep", coverUrl: "https://www.snh48.com/a.jpg", year: "2026", releaseMs: 1792166400000, conceptUrl: "", shopUrl: "", songs: [
      { songId: "1", name: "千金", duration: "3:39", audioUrl: "https://www.snh48.com/mp3/qj_01.mp3", href: "" },
      { songId: "2", name: "伴奏", duration: "3:39", audioUrl: "", href: "" },
    ] },
    { sid: "84", title: "不具名晚风", singer: "杨冰怡", tag: "zj", coverUrl: "https://www.snh48.com/b.jpg", year: "2025", releaseMs: 1762876800000, conceptUrl: "", shopUrl: "", songs: [
      { songId: "1", name: "晚风", duration: "3:20", audioUrl: "https://www.snh48.com/mp3/wf.mp3", href: "" },
    ] },
  ];
  expect(albumTagLabel("ep")).toBe("EP");
  expect(albumTagLabel("zj")).toBe("专辑");
  expect(albumTagLabel("sg")).toBe("单曲");
  expect(albumTagLabel("")).toBe("");
  expect(albumTagLabel("mv")).toBe("MV");
  expect(playableSongCount(sample[0])).toBe(1);
  expect(filterAlbums(sample, "2026", "all").map((a) => a.sid)).toEqual(["87"]);
  expect(filterAlbums(sample, "all", "zj").map((a) => a.sid)).toEqual(["84"]);
  expect(filterAlbums(sample, "2026", "zj").length).toBe(0);
  expect(albumYearOptions(sample).map((o) => o.key)).toEqual(["all", "2026", "2025"]);
  expect(albumTagOptions(sample).find((o) => o.key === "ep")?.count).toBe(1);
  // 曲名命中优先；同专辑其余曲目再通过专辑名命中进入结果（与原版一致）。
  expect(searchAlbumSongs(sample, "千金").map((h) => `${h.album.sid}:${h.song.songId}`)).toEqual(["87:1", "87:2"]);
  expect(searchAlbumSongs(sample, "杨冰怡").map((h) => h.key)).toEqual(["84:1"]);
  // v0.2.7 全曲库搜索会保留无音源曲目（页面置灰不可播），不再提前过滤。
  expect(searchAlbumSongs(sample, "伴奏").map((h) => h.key)).toEqual(["87:2"]);
  expect(searchAlbumSongs(sample, "伴奏")[0].nameHit).toBe(true);
  expect(searchAlbumSongs(sample, "   ")).toEqual([]);
  expect(formatReleaseDate(1792166400000, "2026")).toContain("2026-");
  expect(durationSeconds("3:39")).toBe(219);
  expect(durationSeconds("bad")).toBe(0);
  expect(formatPlaybackTime(219)).toBe("3:39");
  expect(albumTotalDurationLabel(sample[0])).toBe("7:18");
  expect(albumTotalDurationLabel({ ...sample[0], songs: [{ ...sample[0].songs[0], duration: "" }] })).toBe("");
  expect(albumTrackKey(sample[0], sample[0].songs[0])).toBe("87:1");
  const random = pickRandomTracks(sample, 5, ["87:1"], () => 0.2);
  expect(random.map((hit) => hit.key)).toEqual(["84:1", "87:1"]);
  expect(pickRandomTracks(sample, 5, ["87:1", "84:1"], () => 0.2).length).toBe(2);
  // 同一音频 URL 跨专辑只入池一次（与原版一致），坏音源也可显式排除。
  const duplicate: AlbumRecord = { ...sample[1], sid: "88", songs: [{ ...sample[1].songs[0], songId: "9" }] };
  expect(pickRandomTracks([sample[1], duplicate], 5).length).toBe(1);
  expect(pickRandomTracks(sample, { count: 5, isBroken: (url) => url.includes("wf.mp3") }).map((hit) => hit.key)).toEqual(["87:1"]);
});


test("opens the migrated historical elections archive with edition navigation", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-elections");
  expect(app.texts().join("")).toContain("御三家");
  expect(app.shows("elections-tab-members")).toBe(true);
  expect(app.shows("elections-tab-newcomers")).toBe(true);
  expect(app.shows("id:elections-search")).toBe(true);
  expect(app.shows("id:elections-list")).toBe(true);
  expect(app.shows("election-edition-1")).toBe(true);
  expect(app.texts().join("")).toContain(LATEST_ELECTION.theme);
  await app.press("election-edition-1");
  expect(app.texts()).toContain("一心向前");
  expect(app.texts()).toContain("吴哲晗");
  await app.type("id:elections-search", "张语格");
  expect(app.texts()).toContain("张语格");
  expect(app.texts()).not.toContain("鞠婧祎");
  await app.press("elections-clear-search");
  expect(app.texts()).toContain("鞠婧祎");
  expect(app.shows("elections-tab-newcomers")).toBe(false);
  await app.press("election-edition-13");
  await app.press("elections-tab-newcomers");
  expect(app.shows("elections-tab-newcomers")).toBe(true);
});

test("opens a member's election history from the podium and jumps between editions", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-elections");
  await app.wait(100);
  const previous = findElection(LATEST_ELECTION.ordinal - 1);
  await app.press("election-podium-1");
  expect(app.shows("election-history-dialog")).toBe(true);
  expect(app.shows("id:election-history-chart")).toBe(true);
  expect(app.texts().join("")).toContain("历届成绩");
  expect(app.texts().join("")).toContain("名次走势");
  await app.press(`election-history-row-${previous.year}`);
  expect(app.shows("election-history-dialog")).toBe(false);
  expect(app.texts().join("")).toContain(previous.theme);
  await app.press("election-podium-1");
  expect(app.shows("election-history-dialog")).toBe(true);
  await app.press("election-history-overlay", { position: { x: 12, y: 12 } });
  expect(app.shows("election-history-dialog")).toBe(false);
  await app.press("election-podium-1");
  await app.press("election-history-close");
  expect(app.shows("election-history-dialog")).toBe(false);
  await app.press("election-member-4");
  expect(app.shows("election-history-dialog")).toBe(true);
  await app.press("election-history-close");
  expect(app.shows("election-history-dialog")).toBe(false);
});

test("elections view-model filters rankings and formats published/unknown votes", () => {
  expect(ALL_ELECTIONS.length).toBe(13);
  expect(findElection(LATEST_ELECTION.ordinal).ordinal).toBe(LATEST_ELECTION.ordinal);
  expect(findElection(99999).ordinal).toBe(LATEST_ELECTION.ordinal);
  const totals = electionTotals();
  expect(totals.editions).toBe(ALL_ELECTIONS.length);
  expect(totals.ranked).toBeGreaterThan(100);
  expect(totals.earliestYear).toBeLessThan(totals.latestYear);
  expect(electionAvatarUrl("12345")).toBe("https://www.snh48.com/images/member/zp_12345.jpg");
  expect(electionAvatarUrl(undefined)).toBe("");
  const first = findElection(1);
  expect(first.theme).toBe("一心向前");
  expect(electionMembers(first, "members").length).toBeGreaterThan(0);
  expect(electionMembers(first, "members")[0].name).toBe("吴哲晗");
  const sample: ElectionMember[] = [
    { rank: 1, name: "甲成员", group: "SNH48", userId: 1, votes: 19281 },
    { rank: 2, name: "乙成员", group: "GNZ48", userId: 2, votes: 64785.5 },
    { rank: 3, name: "丙成员", group: "BEJ48", userId: 3 },
  ];
  expect(filterElectionMembers(sample, "甲成员").map((m) => m.rank)).toEqual([1]);
  expect(filterElectionMembers(sample, "gnz48").map((m) => m.rank)).toEqual([2]);
  expect(filterElectionMembers(sample, "3").map((m) => m.rank)).toEqual([3]);
  expect(filterElectionMembers(sample, "   ").length).toBe(3);
  expect(formatElectionVotes(19281)).toBe("19,281 票");
  expect(formatElectionVotes(64785.5)).toBe("64,785.5 票");
  expect(formatElectionVotes(undefined)).toBe("未公布票数");
  expect(formatElectionDate("2014-07-26")).toBe("2014.07.26");
  expect(formatElectionDate("bad")).toBe("bad");
  expect(electionGroupColor("SNH48")).toBe("#8FD3F6");
  expect(electionGroupColor("GNZ48")).toBe("#ABCA14");
  expect(electionGroupColor("SHY48")).toBe("#5b8def");
  expect(electionGroupColor("未知")).toBe("#68617c");
  expect(sectionTitleOf(1)).toBe("星光组");
  expect(sectionTitleOf(32)).toBe("高飞组");
  expect(sectionTitleOf(48)).toBe("梦想组");
  expect(sectionTitleOf(66)).toBe("未来组");
  expect(sectionTitleOf(67)).toBe("");
  expect(electionMedalColor(1)).toBe("#f5b400");
  expect(electionMedalColor(2)).toBe("#94a3b8");
  expect(electionMedalColor(3)).toBe("#d97736");
  expect(electionMedalColor(4)).toBeUndefined();
  const editions: Election[] = [
    { ordinal: 1, year: 2020, theme: "一", date: "", members: [{ rank: 5, name: "甲", group: "SNH48", userId: 1, votes: 100 }], newcomers: [] },
    { ordinal: 2, year: 2021, theme: "二", date: "", members: [{ rank: 3, name: "甲", group: "SNH48", userId: 1, votes: 200 }, { rank: 6, name: "乙", group: "GNZ48", userId: 2 }], newcomers: [{ rank: 1, name: "甲", group: "SNH48", userId: 1 }] },
    { ordinal: 3, year: 2022, theme: "三", date: "", members: [{ rank: 3, name: "甲", group: "SNH48", userId: 1 }, { rank: 1, name: "丙", group: "BEJ48", userId: 3, votes: 900 }], newcomers: [] },
    { ordinal: 4, year: 2023, theme: "四", date: "", members: [], newcomers: [] },
    { ordinal: 5, year: 2024, theme: "五", date: "", members: [{ rank: 2, name: "甲", group: "GNZ48", userId: 1, votes: 500 }], newcomers: [] },
  ];
  expect(rankChange(1, 3, 2, editions)).toEqual({ kind: "up", delta: 2 });
  expect(rankChange(1, 3, 3, editions)).toEqual({ kind: "same" });
  expect(rankChange(1, 2, 5, editions)).toEqual({ kind: "return" });
  expect(rankChange(2, 6, 2, editions)).toEqual({ kind: "new" });
  expect(rankChange(1, 5, 1, editions)).toBeUndefined();
  expect(formatRankChange({ kind: "up", delta: 3 })).toBe("▲3");
  expect(formatRankChange({ kind: "down", delta: 2 })).toBe("▼2");
  expect(formatRankChange({ kind: "same" })).toBe("—");
  expect(formatRankChange({ kind: "new" })).toBe("NEW");
  expect(formatRankChange({ kind: "return" })).toBe("回归");
  const history = memberHistory(1, editions);
  expect(history.length).toBe(editions.length);
  expect(history.map((entry) => entry.rank)).toEqual([5, 3, 3, undefined, 2]);
  expect(history[1].newcomerRank).toBe(1);
  expect(history[4].change).toEqual({ kind: "return" });
  expect(latestHistoryGroup(history, "SNH48")).toBe("GNZ48");
  const stats = electionHistoryStats(history);
  expect(stats.count).toBe(4);
  expect(stats.best?.rank).toBe(2);
  expect(stats.best?.year).toBe(2024);
  expect(stats.topVotes?.votes).toBe(500);
  expect(stats.newcomerCount).toBe(1);
  const chart = electionHistoryChart(history, 2024);
  expect(chart.width).toBe(560);
  expect(chart.yMax).toBe(16);
  expect(chart.points.length).toBe(4);
  expect(chart.points.every((point) => point.rank > 0)).toBe(true);
  expect(chart.segments.length).toBe(1);
  expect(chart.yearTicks.length).toBe(5);
  expect(chart.yearTicks[3].ranked).toBe(false);
  expect(chart.currentX).toBe(chart.yearTicks[4].x);
  const breakChart = electionHistoryChart(memberHistory(2, editions), 2021);
  expect(breakChart.points.length).toBe(1);
  expect(breakChart.segments.length).toBe(0);
});


test("live recording view-model formats native FLV task states", () => {
  expect(recordingStateLabel("recording")).toBe("录制中");
  expect(recordingStateLabel("stopping")).toBe("正在收尾…");
  expect(recordingStateLabel("stopped")).toBe("已停止并保留文件");
  expect(recordingStateLabel("completed")).toBe("直播结束，录制完成");
  expect(recordingStateLabel("failed")).toBe("录制失败");
  expect(recordingStateLabel("interrupted")).toBe("上次录制中断 · 文件保留");
  expect(recordingStateLabel("unknown")).toBe("未开始");
  expect(formatRecordingBytes(0)).toBe("0 B");
  expect(formatRecordingBytes(2048)).toBe("2.0 KiB");
  expect(formatRecordingBytes(3 * 1024 * 1024)).toBe("3.00 MiB");
  expect(formatRecordingElapsed(0)).toBe("00:00");
  expect(formatRecordingElapsed(65000)).toBe("01:05");
});

test("opens the settings login dialog with SMS, hidden password and Token tabs", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-settings");
  expect(app.shows("settings-login")).toBe(true);
  await app.press("settings-login");
  expect(app.shows("login-mobile")).toBe(true);
  expect(app.shows("login-area")).toBe(true);
  expect(app.shows("login-code")).toBe(true);
  expect(app.shows("login-send-code")).toBe(true);
  expect(app.shows("login-tab-password")).toBe(false);
  expect(app.shows("login-password")).toBe(false);
  // 原版隐藏密码登录：连点登录头锁图标 5 次才出现密码 tab。
  for (let index = 0; index < 5; index++) await app.press("login-head-lock");
  expect(app.shows("login-tab-password")).toBe(true);
  expect(app.texts().join("")).toContain("已显示密码登录");
  await app.press("login-tab-password");
  expect(app.shows("login-mobile-password")).toBe(true);
  expect(app.shows("login-password")).toBe(true);
  await app.press("login-tab-token");
  expect(app.shows("login-token")).toBe(true);
  expect(app.shows("login-token-mobile")).toBe(true);
  await app.press("login-tab-sms");
  await app.type("login-mobile", "123");
  expect(app.value("login-mobile")).toBe("123");
  await app.press("login-area");
  await app.press("login-area-852");
  expect(app.texts().join("")).toContain("+852");
  await app.press("login-close");
});

test("dock room opens the original room page gate before login", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-room");
  const text = app.texts().join("");
  expect(text).toContain("登录后查看关注房间");
  expect(text).toContain("去设置页登录");
  expect(text).not.toContain("真实房间 · 实时预览");
  expect(app.shows("room-open-account")).toBe(true);
  expect(app.shows("id:room-composer")).toBe(false);
  expect(app.shows("room-send")).toBe(false);
  expect(app.shows("room-refresh")).toBe(false);
});

test("replicates original Desktop48 app shell: title bar and bottom dock order", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  expect(app.shows("titlebar-minimize")).toBe(true);
  expect(app.shows("titlebar-maximize")).toBe(true);
  expect(app.shows("titlebar-close")).toBe(true);
  expect(app.shows("downloads-entry")).toBe(true);
  expect(app.texts().join("")).toContain("Desktop48 Native");
  // 原版标题栏没有预览名称胶囊；应用名旁只保留 48 图标与 Desktop48 Native。
  expect(app.texts().join("")).not.toContain("NSH Preview");
  for (const id of ["live", "room", "shows", "albums", "members", "elections", "settings"]) {
    expect(app.shows(`nav-${id}`)).toBe(true);
  }
  expect(app.shows("nav-overview")).toBe(false);
  // The account page now nests under Settings like the original app, not as an eighth dock item.
  expect(app.shows("nav-account")).toBe(false);
  await app.press("nav-settings");
  expect(app.shows("settings-login")).toBe(true);
  expect(app.shows("nav-overview")).toBe(false);
  await app.press("settings-nav-app");
  expect(app.shows("settings-reload")).toBe(true);
  expect(app.shows("settings-diagnose")).toBe(true);
  expect(app.shows("nav-overview")).toBe(false);
});

test("macOS closing the main window hides it and Dock reopen shows it again", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  await app.press("nav-settings");
  expect(app.shows("settings-login")).toBe(true);

  // 自定义标题栏关闭按钮：macOS 仅隐藏，不销毁窗口/页面状态。
  await app.press("titlebar-close");
  await app.waitUntil(() => app.window("main").state()?.visible === false);
  expect(app.quit()).toBe(false);

  // 点击 Dock 图标（reopen 事件）应重新显示并聚焦，且保留当前页面。
  await app.reopen();
  await app.waitUntil(() => app.window("main").state()?.visible === true);
  expect(app.window("main").state()?.focused).toBe(true);
  expect(app.shows("settings-login")).toBe(true);

  // 系统关闭按钮/关闭快捷键（closeOnPress=false 后走 onClosePress）同样隐藏而不是关闭。
  await app.window("main").pressClose();
  await app.waitUntil(() => app.window("main").state()?.visible === false);
  expect(app.quit()).toBe(false);
  await app.reopen();
  await app.waitUntil(() => app.window("main").state()?.visible === true);
  expect(app.shows("settings-login")).toBe(true);
});

test("Windows closing the main window hides it to the system tray and explicit quit exits", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "windows" });
  await app.press("nav-settings");
  expect(app.shows("settings-login")).toBe(true);

  await app.press("titlebar-close");
  await app.waitUntil(() => app.window("main").state()?.visible === false);
  expect(app.quit()).toBe(false);

  await app.reopen();
  await app.waitUntil(() => app.window("main").state()?.visible === true);
  expect(app.shows("settings-login")).toBe(true);

  await app.window("main").pressClose();
  await app.waitUntil(() => app.window("main").state()?.visible === false);
  expect(app.quit()).toBe(false);

  await app.quitRequest();
  expect(app.quit()).toBe(true);
});

test("room realtime merge deduplicates pushes and sorts newest first", () => {
  const existing = [{ id: "old", msgTimeMs: 100 }, { id: "same", msgTimeMs: 200 }];
  const incoming = [
    { id: "same", msgTimeMs: 200 },
    { id: "new-1", msgTimeMs: 300 },
    { id: "new-2", msgTimeMs: 250 },
    { id: "new-2", msgTimeMs: 250 },
  ];
  const merged = mergeRealtimeMessages(existing, incoming);
  expect(merged.fresh).toBe(2);
  expect(merged.messages.map((message) => message.id)).toEqual(["new-1", "new-2", "same", "old"]);
  // A later poll containing only known ids never duplicates existing messages.
  const again = mergeRealtimeMessages(merged.messages, [{ id: "new-1", msgTimeMs: 300 }]);
  expect(again.fresh).toBe(0);
  expect(again.messages.length).toBe(4);
});

test("room font setting and manual-send guard map to real UI behavior", () => {
  expect(roomMessageFontSize("compact")).toBe(12);
  expect(roomMessageFontSize("normal")).toBe(13);
  expect(roomMessageFontSize("large")).toBe(15);
  expect(roomMessageFontSize(undefined)).toBe(13);
  expect(roomSendDisabledReason({ loggedIn: true, realtimeConnected: false, sending: false, text: "hi" })).toContain("QChat");
  expect(roomSendDisabledReason({ loggedIn: true, realtimeConnected: true, sending: true, text: "hi" })).toContain("正在发送");
  expect(roomSendDisabledReason({ loggedIn: true, realtimeConnected: true, sending: false, text: "  " })).toContain("消息内容");
  expect(roomSendDisabledReason({ loggedIn: true, realtimeConnected: true, sending: false, text: "hi" })).toBe("");
});

test("room reply targeting, excerpting and per-channel drafts keep quote context", () => {
  const textMessage = { id: "cid-1", msgIdClient: "cid-1", kind: "text", text: "原消息内容", nick: "小明" };
  expect(roomReplyTargetFromMessage(textMessage)).toEqual({
    msgIdClient: "cid-1",
    senderName: "小明",
    text: "原消息内容",
    giftName: "",
    giftCount: 0,
  });
  const giftTarget = roomReplyTargetFromMessage({ id: "cid-2", msgIdClient: "cid-2", kind: "gift", text: "小明 送出了 礼物 ×2", nick: "小明", giftName: "荧光棒", giftCount: 2 });
  expect(giftTarget?.giftName).toBe("荧光棒");
  expect(giftTarget?.giftCount).toBe(2);
  expect(roomReplyTargetFromMessage({ ...textMessage, msgIdClient: "  " })).toBe(null);
  expect(canReplyToRoomMessage({ ...textMessage, kind: "image", text: "[图片消息]" })).toBe(false);
  expect(canReplyToRoomMessage({ ...textMessage, text: "[回复消息]" })).toBe(false);
  expect(canReplyToRoomMessage({ ...textMessage, kind: "reply", text: "[语音回复消息]" })).toBe(false);
  expect(canReplyToRoomMessage(textMessage)).toBe(true);
  expect(roomReplyExcerpt("  abc\n  def  ", 5)).toBe("abc d…");

  const drafts = new Map<string, RoomDraft>();
  const key = roomDraftKey("u1", "ch1");
  writeRoomDraft(drafts, key, { text: "未发送草稿", reply: roomReplyTargetFromMessage(textMessage) });
  expect(readRoomDraft(drafts, key).text).toBe("未发送草稿");
  expect(readRoomDraft(drafts, key).reply?.msgIdClient).toBe("cid-1");
  expect(readRoomDraft(drafts, roomDraftKey("u1", "ch2"))).toEqual({ text: "", reply: null });
  writeRoomDraft(drafts, key, { text: "", reply: null });
  expect(drafts.has(key)).toBe(false);
});

test("room timeline adds day and gap dividers, compacts repeated senders and labels the owner", () => {
  const now = new Date(2026, 11, 19, 12, 0, 0);
  const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute, 0).getTime();
  const message = (id: string, time: number, userId: string, kind = "text", isMember = true, nick = "成员") => ({ id, msgTimeMs: time, kind, userId, nick, isMember });
  const rows = roomTimeline([
    message("a", at(18, 23, 58), "7"),
    message("b", at(19, 10, 0), "7"),
    message("c", at(19, 10, 1), "7", "image"),
    message("d", at(19, 10, 2), "7", "text"),
    message("e", at(19, 10, 3), "8"),
    message("f", at(19, 10, 4), "8", "reply"),
    message("g", at(19, 10, 15), "8"),
    message("h", at(19, 10, 16), "9", "text", false),
  ], now);
  expect(rows.map((row) => row.divider)).toEqual(["昨天", "今天", "", "", "", "", "10:15", ""]);
  // Same member within 2 min: image continues the text run; another sender breaks it.
  expect(rows[2].compact).toBe(true);
  expect(rows[3].compact).toBe(true);
  expect(rows[4].compact).toBe(false);
  // Reply cards always start a new group, and a divider also breaks compacting.
  expect(rows[5].compact).toBe(false);
  expect(rows[6].compact).toBe(false);
  expect(rows[7].compact).toBe(false);
  expect(roomRoleLabel({ isMember: true, userId: "7" }, 7)).toBe("房主");
  expect(roomRoleLabel({ isMember: true, userId: "8" }, "7")).toBe("成员");
  expect(roomRoleLabel({ isMember: false, userId: "7" }, 7)).toBe("");
  const longText = "长".repeat(ROOM_LONG_TEXT_LIMIT + 3);
  expect(roomTextPreview(longText, false).endsWith("…")).toBe(true);
  expect(Array.from(roomTextPreview(longText, false)).length).toBe(ROOM_LONG_TEXT_LIMIT + 1);
  expect(roomTextPreview(longText, true)).toBe(longText);
  expect(roomTextPreview("短消息", false)).toBe("短消息");
  expect(roomCopyText({ kind: "text", text: "  你好  " })).toBe("你好");
  expect(roomCopyText({ kind: "image", text: "ignored" })).toBe("");
});

test("responsive base-page grids preserve original density at minimum and standard widths", () => {
  // 直播 / 回放：5 列 1:1 卡片在最小窗口仍保住，低于 1080 才减列。
  expect(gridColumnCount(1360, 5, 200, 16)).toBe(5);
  expect(gridColumnCount(1140, 5, 200, 16)).toBe(5);
  expect(gridColumnCount(1000, 5, 200, 16)).toBe(4);
  // 公演 / 专辑：最小窗口仍 4 列，避免 3 列把横卡拉得过宽。
  expect(gridColumnCount(1360, 4, 230, 20)).toBe(4);
  expect(gridColumnCount(1140, 4, 230, 20)).toBe(4);
  expect(gridColumnCount(1000, 4, 230, 20)).toBe(3);
  expect(gridColumnCount(1360, 4, 240, 16)).toBe(4);
  expect(gridColumnCount(1140, 4, 240, 16)).toBe(4);
  expect(gridColumnCount(1000, 4, 240, 16)).toBe(3);
  // 总选：对齐 auto-fill(minmax(136px, 1fr))，宽窗 9 列、最小窗 7 列。
  expect(gridColumnCount(1360, 9, 136, 8)).toBe(9);
  expect(gridColumnCount(1140, 9, 136, 8)).toBe(7);
  expect(gridColumnCount(1000, 9, 136, 8)).toBe(6);
  // 成员页：最小窗口紧凑 9 列、大卡 6 列；标准窗口紧凑 10 列、大卡 8 列。
  expect(memberGridColumnCount(1360, true)).toBe(10);
  expect(memberGridColumnCount(1360, false)).toBe(8);
  expect(memberGridColumnCount(1140, true)).toBe(9);
  expect(memberGridColumnCount(1140, false)).toBe(6);
  expect(memberGridColumnCount(1000, true)).toBe(7);
  expect(memberGridColumnCount(1000, false)).toBe(5);
  // 详情抽屉：常规窗口保留 408/420 宽，极窄窗口按边距收缩并保住最小宽度。
  expect(detailDrawerWidth(1360, 408)).toBe(408);
  expect(detailDrawerWidth(300, 408)).toBe(276);
  expect(detailDrawerWidth(200, 420)).toBe(240);
  expect(detailDrawerWidth(Number.NaN, 420)).toBe(240);
  expect(EMPTY_ICON_STYLE.width).toBe(92);
  // 底部 Dock 为无遮挡浮层：页面滚动内容自行预留 70–84px，不再统一裁掉整页高度。
  expect(dockReserve(740)).toBe(70);
  expect(dockReserve(860)).toBe(75);
  expect(dockReserve(1080)).toBe(84);
  expect(dockReserve(1200)).toBe(84);
  expect(dockReserve(Number.NaN)).toBe(70);
});

test("live float windows reuse per-live ids, match stream geometry and surface player states", () => {
  // 每个 liveId 独立窗口 id，同一路直播再次打开时复用聚焦，不关闭其它浮窗。
  expect(liveFloatWindowId("17483161")).toBe("desktop48-live-float-17483161");
  expect(liveFloatWindowId("17483161")).toBe(liveFloatWindowId("17483161"));
  expect(liveFloatWindowId("17483162")).not.toBe(liveFloatWindowId("17483161"));
  expect(liveFloatWindowId("a/b c")).toBe("desktop48-live-float-a_b_c");
  expect(liveFloatWindowId("   ")).toBe("desktop48-live-float-unknown");
  // 电台 7:10 优先，公演/录屏 16:9，其余（个人直播/回放）9:16 兜底；尺寸含动态标题栏。
  const radio = liveFloatGeometry(2, 0);
  expect(radio.aspectRatio).toBe(7 / 10);
  expect(radio.defaultSize).toEqual({ width: 369, height: 556 });
  expect(radio.minSize).toEqual({ width: 240, height: 160 });
  expect(liveFloatGeometry(2, 1, "open").aspectRatio).toBe(7 / 10);
  const screen = liveFloatGeometry(1, 1);
  expect(screen.aspectRatio).toBe(16 / 9);
  expect(screen.defaultSize).toEqual({ width: 734, height: 445 });
  expect(screen.minSize).toEqual({ width: 240, height: 160 });
  const show = liveFloatGeometry(1, 0, "open");
  expect(show.aspectRatio).toBe(16 / 9);
  expect(show.defaultSize).toEqual({ width: 734, height: 445 });
  const portrait = liveFloatGeometry(1, 0);
  expect(portrait.aspectRatio).toBe(9 / 16);
  expect(portrait.defaultSize).toEqual({ width: 370, height: 688 });
  expect(portrait.minSize).toEqual({ width: 240, height: 160 });
  // 扣除随宽度变化的标题栏后，视频区宽高比必须贴合目标比例（黑边根因）。
  for (const geometry of [radio, screen, show, portrait]) {
    const contentHeight = geometry.defaultSize.height - liveFloatBarHeight(geometry.defaultSize.width);
    expect(Math.abs(geometry.defaultSize.width / contentHeight - geometry.aspectRatio)).toBeLessThan(0.005);
  }
  // 网格尾部占位随真实列数变化，不再按固定 5 列补。
  expect(liveRowFillerCount(2, 3)).toBe(1);
  expect(liveRowFillerCount(1, 5)).toBe(4);
  expect(liveRowFillerCount(5, 5)).toBe(0);
  expect(liveRowFillerCount(4, 3)).toBe(0);
  // 浮窗播放器状态与错误在深色窗口内可见。
  const initial = liveFloatInitialState();
  expect(initial.status).toContain("正在连接真实直播");
  expect(initial.error).toBe("");
  const ready = applyLiveFloatMessage(initial, JSON.stringify({ kind: "ready" }));
  expect(ready.status).toContain("已就绪");
  const playing = applyLiveFloatMessage(ready, JSON.stringify({ kind: "tick", currentTime: 12.34 }));
  expect(playing.status).toBe("正在播放真实直播 · 12.3s");
  const reconnecting = applyLiveFloatMessage(playing, JSON.stringify({ kind: "reconnecting", attempt: 2 }));
  expect(reconnecting.status).toContain("第 2 次");
  expect(reconnecting.error).toBe("");
  const failed = applyLiveFloatMessage(reconnecting, JSON.stringify({ kind: "error", message: "网络断开" }));
  expect(failed.status).toContain("播放失败");
  expect(failed.error).toBe("网络断开");
  expect(applyLiveFloatMessage(failed, JSON.stringify({ kind: "error" })).error).toBe("mpegts.js 播放失败");
  const ended = applyLiveFloatMessage(playing, JSON.stringify({ kind: "ended" }));
  expect(ended.ended).toBe(true);
  expect(ended.status).toBe("真实直播已结束");
  // 重试耗尽不是下播：先交给宿主核对直播状态，仍失败才展示加载失败卡。
  const exhausted = applyLiveFloatMessage(reconnecting, JSON.stringify({ kind: "exhausted", message: "auto retry exhausted" }));
  expect(exhausted.status).toContain("加载失败");
  expect(exhausted.ended).toBe(false);
  expect(describeLiveLoadFailure("stream").action).toBe("重试");
  expect(describeLiveLoadFailure("offline").title).toBe("网络连接已断开");
  expect(applyLiveFloatMessage(playing, "not-json").status).toContain("无法解析");
  expect(applyLiveFloatMessage(playing, JSON.stringify({ kind: "unknown" })).status).toBe(playing.status);
  // 置顶三档：always/never 固定，playing 在首次上报前先置顶，之后严格跟随播放状态。
  expect(normalizeLiveFloatTopmost("always")).toBe("always");
  expect(normalizeLiveFloatTopmost("never")).toBe("never");
  expect(normalizeLiveFloatTopmost("unexpected")).toBe("playing");
  expect(resolveLiveFloatTopmost("always", null)).toBe(true);
  expect(resolveLiveFloatTopmost("never", true)).toBe(false);
  expect(resolveLiveFloatTopmost("playing", null)).toBe(true);
  expect(resolveLiveFloatTopmost("playing", true)).toBe(true);
  expect(resolveLiveFloatTopmost("playing", false)).toBe(false);
  expect(nextLiveFloatTopmostPreference(true)).toBe("never");
  expect(nextLiveFloatTopmostPreference(false)).toBe("always");
  // 只有首次播放/暂停才改变置顶判定；tick 与 ready 不误改 playing。
  expect(initial.playing).toBe(null);
  const playingNow = applyLiveFloatMessage(ready, JSON.stringify({ kind: "playing" }));
  expect(playingNow.playing).toBe(true);
  const paused = applyLiveFloatMessage(playingNow, JSON.stringify({ kind: "paused" }));
  expect(paused.playing).toBe(false);
  expect(paused.status).toContain("已暂停");
  expect(applyLiveFloatMessage(paused, JSON.stringify({ kind: "tick", currentTime: 1 })).playing).toBe(false);
  expect(applyLiveFloatMessage(paused, JSON.stringify({ kind: "playing" })).playing).toBe(true);
  expect(reconnecting.playing).toBe(false);
  expect(failed.playing).toBe(false);
  expect(ended.playing).toBe(false);
  const html = buildLivePlayerHtml("http://127.0.0.1/live.flv", "测试");
  expect(html).toContain('post("paused"');
  expect(html).toContain('post("exhausted"');
  expect(html).toContain("直播暂时无法加载");
  expect(html).toContain("!v.paused&&!v.ended");
  expect(html).toContain('post("meta",{aspect:aspect})');
  expect(html).toContain("loadedmetadata");
  const vodHtml = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放");
  expect(vodHtml).toContain('post("meta",{aspect:aspect})');
  expect(vodHtml).toContain("loadedmetadata");
});

test("live and vod players share in-player state layers, retries, keyboard and volume controls", () => {
  const live = buildLivePlayerHtml("http://127.0.0.1/live.flv", "测试直播");
  expect(live).toContain('id="overlay"');
  expect(live).toContain('id="ov-action"');
  expect(live).toContain('volumeKey="desktop48-player-volume"');
  expect(live).toContain('addEventListener("keydown"');
  expect(live).toContain('k==="m"');
  expect(live).toContain('k===" "');
  expect(live).toContain('k==="f"');
  expect(live).toContain('arrowleft');
  expect(live).toContain('"重新加载"');
  expect(live).toContain("长时间无画面推进，重建播放器");
  expect(live).toContain('window.addEventListener("online"');
  expect(live).toContain('visibilitychange');
  expect(live).toContain('post("buffering"');
  expect(live).toContain('post("paused"');
  expect(live).toContain('post("reconnecting"');
  expect(live).toContain('post("error"');
  expect(live).toContain('post("ended"');
  expect(live).toContain('post("meta"');
  expect(live).toContain('id="controls"');
  expect(live).toContain('id="volumeBar"');
  expect(live).toContain('id="seekBar"');
  expect(live).toContain('id="ctrlFs"');
  expect(live).toContain('id="shortcutHint"');
  expect(live).toContain('fullscreenchange');
  expect(live).toContain('post("fullscreen-request"');
  expect(live).toContain('window.__setWindowFullscreen');
  expect(live).toContain('isFullscreenActive()');
  expect(live).not.toContain('requestFullscreen');
  expect(live).toContain('if(tag==="BUTTON")return');
  expect(live).toContain('k==="r"');
  expect(live).toContain('e.shiftKey?-90:90');
  expect(live).toContain('k==="0"');
  expect(live).toContain('function rotateBy(delta)');
  expect(live).toContain('isRadioStage=!!document.querySelector(".stage.radio")');
  expect(live).toContain('controls.classList.add("is-hidden")');
  expect(live).toContain('controls.addEventListener("mouseenter",holdControls)');
  expect(live).toContain('v.addEventListener("dblclick"');
  expect(live).toContain('stageEl.addEventListener("mousemove"');
  expect(live).toContain('var vodMode=false');
  expect(live).toContain('<video id="v" class="media"');
  expect(live).not.toContain('<video id="v" controls');

  const vod = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放");
  expect(vod).toContain('id="overlay"');
  expect(vod).toContain('volumeKey="desktop48-player-volume"');
  expect(vod).toContain('addEventListener("keydown"');
  expect(vod).toContain('"重新播放"');
  expect(vod).toContain("已重试 3 次仍失败");
  expect(vod).toContain("maxBufferLength:18");
  expect(vod).toContain('post("reconnecting"');
  expect(vod).toContain('post("buffering"');
  expect(vod).toContain('post("error"');
  expect(vod).toContain("长时间无画面推进，重建回放播放器");
  expect(vod).toContain('window.addEventListener("online"');
  expect(vod).toContain('visibilitychange');
  expect(vod).toContain('hls.js 1.7.4');
  expect(vod).toContain("native HLS");
  expect(vod).toContain('post("ended"');
  expect(vod).toContain('id="controls"');
  expect(vod).toContain('id="shortcutHint"');
  expect(vod).toContain('var vodMode=true');
  expect(vod).toContain('seekBar.hidden=!vodMode');
  expect(vod).toContain('id="ctrlRate"');
  expect(vod).toContain('var rateOptions=[0.75,1,1.25,1.5,2]');
  expect(vod).toContain('rateBtn.hidden=!vodMode');
  expect(vod).toContain('v.playbackRate=rate');
  expect(vod).toContain('rateBtn.addEventListener("click"');
  expect(vod).toContain('volumeWrap.addEventListener("wheel"');
  expect(vod).toContain('e.deltaY<0?0.05:-0.05');
  expect(vod).toContain('"倍速 "+rateOptions[rateIndex]+"x"');
  expect(vod).toContain('k==="r"');
  expect(vod).toContain('function applyRotation()');
  expect(vod).toContain('v.addEventListener("dblclick"');
  expect(vod).toContain('"快退 5s"');
  expect(vod).toContain('"快进 5s"');
  expect(vod).toContain('class="controls player-capsule"');
  expect(vod).toContain('--fp-step:calc((100vw - 320px)/880)');
  expect(vod).toContain('--fp-btn:clamp(28px,calc(28px + 12 * var(--fp-step)),43.6px)');
  expect(vod).toContain('--fp-icon:clamp(14px,calc(14px + 6 * var(--fp-step)),21.8px)');
  expect(vod).toContain('--fp-font:clamp(11px,calc(11px + 2.5 * var(--fp-step)),14.25px)');
  expect(vod).toContain('top:var(--fp-inset);right:calc(var(--fp-inset) + 38px)');
  expect(vod).toContain('background:rgba(18,16,28,0.82)');
  expect(vod).toContain('id="ctrlPlayIcon"');
  expect(vod).toContain('id="ctrlMuteIcon"');
  expect(vod).toContain('id="ctrlFsIcon"');
  expect(vod).toContain('id="rateMenu"');
  expect(vod).toContain('class="rate-option"');
  expect(vod).toContain('id="volumePop"');
  expect(vod).toContain('writing-mode:vertical-lr');
  expect(vod).toContain('id="seekTip"');
  expect(vod).toContain('desktop48:playback:rate');
  expect(vod).toContain('if(vodMode&&storedRateIndex>=0)rateIndex=storedRateIndex');
  expect(vod).toContain('function saveRate(rate)');
  expect(vod).toContain('id="rotationControls"');
  expect(vod).toContain('id="rotateAngle"');
  expect(vod).toContain('if(rotateLeftBtn)rotateLeftBtn.addEventListener("click"');
  expect(vod).toContain("}syncRotationUi();postAspect()}");
  expect(vod).toContain('var aspect=(rotation%180===0)?v.videoWidth/v.videoHeight:v.videoHeight/v.videoWidth');
  expect(vod).toContain('lastAspect=aspect;post("meta",{aspect:aspect})');
  expect(vod).toContain('if(isRadioStage&&rotWrap)rotWrap.hidden=true');
  expect(vod).not.toContain('id="floatTask"');
  const floatVod = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放", "", 1, [], 5000, false, undefined, undefined, "download");
  expect(floatVod).toContain('id="floatTask"');
  expect(floatVod).toContain('data-tone="download"');
  expect(floatVod).toContain('top:calc(var(--fp-inset) + max(0px, (var(--fp-btn) - 32px) / 2));right:var(--fp-inset)');
  expect(floatVod).toContain('post("float-task",{task:floatTaskBtn.getAttribute("data-tone")==="record"?"record":"download"})');
  expect(floatVod).toContain('window.__setFloatTask');
  expect(vod).toContain('controls.classList.toggle("is-vod",vodMode)');
  expect(vod).toContain('rateWrap.hidden=!vodMode');

  const radioLive = buildLivePlayerHtml(
    "http://127.0.0.1/live.flv",
    "真实电台",
    "https://cdn.example.com/radio-cover.jpg?x=1&y=2",
    2,
  );
  expect(radioLive).toContain('class="stage radio"');
  expect(radioLive).toContain('class="radio-cover radio-slide is-active"');
  expect(radioLive).toContain("https://cdn.example.com/radio-cover.jpg?x=1&amp;y=2");
  expect(radioLive).toContain('id="controls"');
  expect(radioLive).toContain('var vodMode=false');
  expect(radioLive).toContain('rateBtn.hidden=!vodMode');
  expect(radioLive).toContain('volumeWrap.addEventListener("wheel"');

  const radioCarousel = buildLivePlayerHtml(
    "http://127.0.0.1/live.flv",
    "多图电台",
    "https://cdn.example.com/fallback.jpg",
    2,
    ["https://cdn.example.com/one.jpg?a=1&b=2", "https://cdn.example.com/two.jpg"],
    7000,
  );
  expect(radioCarousel).toContain('class="radio-slides" data-interval="7000"');
  expect(radioCarousel).toContain('class="radio-cover radio-slide is-active" src="https://cdn.example.com/one.jpg?a=1&amp;b=2"');
  expect(radioCarousel).toContain('class="radio-cover radio-slide" src="https://cdn.example.com/two.jpg"');
  expect(radioCarousel).toContain("radioSlides.length>1");
  expect(radioCarousel).not.toContain("fallback.jpg");
  expect(resolveLiveCarouselImages(1, "cover.jpg", ["a.jpg"])).toEqual([]);
  expect(resolveLiveCarouselImages(2, "cover.jpg", [" ", "/a.jpg", "", "https://x/b.jpg"])).toEqual(["/a.jpg", "https://x/b.jpg"]);
  expect(resolveLiveCarouselImages(2, "cover.jpg", [])).toEqual(["cover.jpg"]);
  expect(resolveLiveCarouselImages(2, "", null)).toEqual([]);
  expect(normalizeCarouselIntervalMs(7000)).toBe(7000);
  expect(normalizeCarouselIntervalMs("6500")).toBe(6500);
  expect(normalizeCarouselIntervalMs(0)).toBe(5000);
  expect(normalizeCarouselIntervalMs("bad")).toBe(5000);

  const radioFallback = buildVodPlayerHtml("https://cdn.example.com/radio.m3u8", "回放电台", "", 2);
  expect(radioFallback).toContain("radio-fallback");
  expect(radioFallback).toContain("电台直播");
  expect(radioFallback).toContain('class="stage radio"');
  expect(radioFallback).toContain('var vodMode=true');
  expect(radioFallback).toContain('电台直播不支持画面旋转');
  expect(radioFallback).toContain('class="shortcut-hint"');

  const initial = liveFloatInitialState("playback");
  expect(applyLiveFloatMessage(initial, JSON.stringify({ kind: "buffering" }), "playback").status).toBe("真实回放缓冲中…");
  expect(applyLiveFloatMessage(initial, JSON.stringify({ kind: "blocked" }), "playback").status).toBe("自动播放被阻止，请点击播放器中的播放按钮");
});

test("live team badges mirror original member teamColor gradient and gray fallback", () => {
  expect(liveTeamBadge(null)).toBe(null);
  expect(liveTeamBadge({ team: "", teamColor: "#8FD3F6" })).toBe(null);
  expect(liveTeamBadge({ team: "TEAM SII", teamColor: "#8FD3F6" })).toEqual({
    label: "SII",
    color: "#8FD3F6",
    gradientFrom: "#acdef8",
    shadowColor: "rgba(143, 211, 246, 0.5)",
  });
  expect(liveTeamBadge({ team: "TEAM NIII", teamColor: "abca14" })).toEqual({
    label: "NIII",
    color: "#ABCA14",
    gradientFrom: "#c1d851",
    shadowColor: "rgba(171, 202, 20, 0.5)",
  });
  expect(liveTeamBadge({ team: "Team SII", teamColor: "" })).toEqual({
    label: "SII",
    color: "#71717a",
    gradientFrom: "#96969d",
    shadowColor: "rgba(113, 113, 122, 0.5)",
  });
  expect(liveTeamBadge({ team: "TEAM SII", teamColor: "not-a-hex" })!.color).toBe("#71717a");
});

test("live float window manager: six window cap, cascade placement, aspect fit and replay state", () => {
  // 直播与回放使用不同窗口 id，同一直播的直播/回放浮窗不冲突。
  expect(replayFloatWindowId("17483161")).toBe("desktop48-replay-float-17483161");
  expect(liveFloatWindowIdFor("17483161", "live")).toBe(liveFloatWindowId("17483161"));
  expect(liveFloatWindowIdFor("17483161", "playback")).toBe(replayFloatWindowId("17483161"));
  expect(liveFloatWindowIdFor("17483161", "playback")).not.toBe(liveFloatWindowId("17483161"));
  expect(isLiveFloatWindowId(liveFloatWindowIdFor("1", "live"))).toBe(true);
  expect(isLiveFloatWindowId(replayFloatWindowId("1"))).toBe(true);
  expect(isLiveFloatWindowId("main")).toBe(false);
  // 上限 6 个：只统计独立播放窗（直播+回放），排除 main 与正在复用的当前窗口。
  expect(LIVE_FLOAT_MAX_WINDOWS).toBe(6);
  const ids = ["main", ...Array.from({ length: 6 }, (_, index) => liveFloatWindowId(String(index + 1)))];
  expect(openLiveFloatWindowCount(ids)).toBe(6);
  expect(openLiveFloatWindowCount(ids, liveFloatWindowId("1"))).toBe(5);
  expect(openLiveFloatWindowCount(["main", replayFloatWindowId("9")])).toBe(1);
  // 标题栏随宽度从 30→34 收敛（宽度终点延后至 1200）。
  expect(liveFloatBarHeight(320)).toBe(30);
  expect(liveFloatBarHeight(760)).toBe(32);
  expect(liveFloatBarHeight(980)).toBe(33);
  expect(liveFloatBarHeight(1200)).toBe(34);
  expect(liveFloatBarHeight(1400)).toBe(34);
  // 工作区右上角锚点，后续窗口按 28px 左下错开并回绕。
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  expect(resolveLiveFloatPosition(area, { width: 360, height: 640 }, 0)).toEqual({ x: 1056, y: 24 });
  expect(resolveLiveFloatPosition(area, { width: 360, height: 640 }, 1)).toEqual({ x: 1028, y: 52 });
  expect(resolveLiveFloatPosition(area, { width: 360, height: 640 }, 8)).toEqual({ x: 1056, y: 24 });
  // 真实视频比例：按工作区整体重算，视频区严格贴合比例，标题栏高度参与固定点收敛。
  expect(fitLiveFloatSize(16 / 9, { width: 370, height: 688 }, area)).toEqual({ width: 734, height: 445 });
  expect(fitLiveFloatSize(9 / 16, { width: 734, height: 445 }, area)).toEqual({ width: 370, height: 688 });
  expect(fitLiveFloatSize(16 / 9, { width: 640, height: 360 }, { x: 0, y: 0, width: 600, height: 400 }, 36)).toEqual({ width: 552, height: 342 });
  expect(fitLiveFloatSize(0, { width: 640, height: 360 }, area)).toBe(null);
  // 竖屏切横屏时保持右上角不动并夹进工作区，变宽向左扩而不是伸出右边屏幕。
  expect(fitLiveFloatBounds(
    area,
    { origin: { x: 1046, y: 24 }, size: { width: 370, height: 688 } },
    { width: 734, height: 445 },
  )).toEqual({ origin: { x: 682, y: 24 }, size: { width: 734, height: 445 } });
  // 只接受合法 meta，不把其它消息误判为比例上报。
  expect(Math.abs((readLiveFloatAspect(JSON.stringify({ kind: "meta", aspect: 16 / 9 })) ?? 0) - 16 / 9) < 0.00001).toBe(true);
  expect(readLiveFloatAspect(JSON.stringify({ kind: "playing", aspect: 16 / 9 }))).toBe(null);
  expect(readLiveFloatAspect(JSON.stringify({ kind: "meta", aspect: 10 }))).toBe(null);
  expect(readLiveFloatAspect(JSON.stringify({ kind: "meta", aspect: 0.1 }))).toBe(null);
  expect(readLiveFloatAspect("bad-json")).toBe(null);
  // 回放浮窗状态区分回放文案与 hls.js 失败兜底。
  const replayInitial = liveFloatInitialState("playback");
  expect(replayInitial.status).toBe("正在连接真实回放…");
  const replayPlaying = applyLiveFloatMessage(replayInitial, JSON.stringify({ kind: "playing" }), "playback");
  expect(replayPlaying.status).toBe("正在播放真实回放");
  const replayFailed = applyLiveFloatMessage(replayPlaying, JSON.stringify({ kind: "error" }), "playback");
  expect(replayFailed.status).toBe("真实回放播放失败");
  expect(replayFailed.error).toBe("hls.js 播放失败");
  const replayEnded = applyLiveFloatMessage(replayPlaying, JSON.stringify({ kind: "ended" }), "playback");
  expect(replayEnded.ended).toBe(true);
  expect(replayEnded.status).toBe("真实回放已结束");
});

test("player island loads bundled runtimes from the local media server and validates typed messages", () => {
  const runtimeBase = "http://127.0.0.1:5555/player";
  const live = buildLivePlayerHtml("http://127.0.0.1:5555/live/token/1.flv", "测试直播", "", 1, [], 5000, true, {}, runtimeBase);
  const vod = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放", "", 1, [], 5000, true, undefined, runtimeBase);
  // 运行时不进 QuickJS bundle，也不从 CDN 拉取；每个浮窗只引用本机媒体服务的静态资源。
  for (const html of [live, vod]) {
    expect(html).not.toContain("cdn.jsdelivr.net");
    expect(html).not.toContain("tauri.localhost");
    expect(html).toContain("bundled");
    expect(html).toContain('<script src="http://127.0.0.1:5555/player/');
  }
  expect(live).toContain("mpegts-1.8.2.js");
  expect(live).not.toContain("hls-1.7.4.js");
  expect(vod).toContain("hls-1.7.4.js");
  expect(vod).not.toContain("mpegts-1.8.2.js");
  expect(live.length).toBeLessThan(120_000);
  expect(vod.length).toBeLessThan(120_000);
  expect(live).toContain("mpegts.js 1.8.2");
  expect(live).not.toContain("hls.js 1.7.4 · bundled");
  expect(vod).toContain("hls.js 1.7.4");
  expect(vod).not.toContain("mpegts.js 1.8.2");
  // 播放器页面统一使用 HTTP 来源：加载本机运行时与 HTTP-FLV，同时仍可请求 HTTPS 媒体。
  expect(PLAYER_BASE_URL).toBe("http://desktop48.invalid/");
  expect(PLAYER_LIVE_BASE_URL).toBe("http://desktop48.invalid/");
  expect(PLAYER_BASE_URL).not.toContain("tauri");
  expect(PLAYER_LIVE_BASE_URL).not.toContain("tauri");
  expect(playerBaseUrl("live")).toBe("http://desktop48.invalid/");
  expect(playerBaseUrl("vod")).toBe("http://desktop48.invalid/");

  expect(parsePlayerMessage(JSON.stringify({ kind: "tick", currentTime: 12.34 }))).toEqual({
    ok: true,
    message: { kind: "tick", currentTime: 12.34, duration: 0 },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "reconnecting", attempt: 0 }))).toEqual({
    ok: true,
    message: { kind: "reconnecting", attempt: 1, message: "" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "error", message: 42 }))).toEqual({
    ok: true,
    message: { kind: "error", message: "" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "fullscreen", active: true }))).toEqual({
    ok: true,
    message: { kind: "fullscreen", active: true },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "fullscreen-request" }))).toEqual({
    ok: true,
    message: { kind: "fullscreen-request" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "float-task", task: "download" }))).toEqual({
    ok: true,
    message: { kind: "float-task", task: "download" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "float-task", task: "other" }))).toEqual({
    ok: false,
    error: "invalid",
  });
  expect(parsePlayerMessage("not-json")).toEqual({ ok: false, error: "invalid" });
  expect(parsePlayerMessage("[]")).toEqual({ ok: false, error: "invalid" });
  expect(parsePlayerMessage(JSON.stringify({ kind: "unknown" }))).toEqual({ ok: false, error: "unknown" });
  expect(parsePlayerMessage(JSON.stringify({ kind: "meta", aspect: 10 }))).toEqual({ ok: false, error: "invalid" });
});


test("unread badges, previews, divider placement and seen guard follow old rules", () => {
  expect(unreadBadgeText(0)).toBe("0");
  expect(unreadBadgeText(3)).toBe("3");
  expect(unreadBadgeText(50)).toBe("50+");
  expect(unreadBadgeText(999)).toBe("50+");
  expect(dockUnreadText(0)).toBe("0");
  expect(dockUnreadText(99)).toBe("99");
  expect(dockUnreadText(100)).toBe("99+");

  const batch = {
    rooms: [
      { userId: "63", channelId: "c1", count: 5, bigCount: 3, smallCount: 2, latestTime: 200 },
      { userId: "64", channelId: "c2", count: 2, bigCount: 2, smallCount: 0, latestTime: 100 },
    ],
    previews: [{ channelId: "c1", serverId: "1", starName: "成员", msgContent: "新消息内容", msgKey: "k", msgTime: 200, unreadCount: 0 }],
  };
  expect(unreadTotal(batch)).toBe(7);
  expect(unreadCountOf(batch, 63)).toBe(5);
  expect(unreadCountOf(batch, 99)).toBe(0);
  expect(unreadChannelCountOf(batch, 63, "room")).toBe(3);
  expect(unreadChannelCountOf(batch, 63, "small")).toBe(2);
  expect(unreadChannelCountOf(batch, 64, "small")).toBe(0);
  expect(unreadChannelCountOf(batch, 99, "room")).toBe(0);
  expect(unreadRoomOf(batch, 63)?.channelId).toBe("c1");
  expect(roomPreviewOf(batch.previews, "c1")?.msgContent).toBe("新消息内容");
  expect(roomPreviewOf(batch.previews, "missing")).toBeUndefined();
  expect(roomPreviewText("  a  b  ", 10)).toBe("a b");
  expect(roomPreviewText("一二三四五六", 3)).toBe("一二三…");

  // 消息按时间正序（旧 → 新）：分割线落在水位那条之后。
  const ordered = [
    { id: "a", msgIdServer: "m1", msgTimeMs: 100 },
    { id: "b", msgIdServer: "m2", msgTimeMs: 200 },
    { id: "c", msgIdServer: "m3", msgTimeMs: 300 },
  ];
  expect(unreadDividerBeforeId(ordered, { msgTime: 100, msgIdServer: "m1" })).toBe("b");
  expect(unreadDividerBeforeId(ordered, { msgTime: 0, msgIdServer: "not-on-page" })).toBe("a");
  expect(unreadDividerBeforeId(ordered, { msgTime: 200, msgIdServer: "" })).toBe("c");
  expect(unreadDividerBeforeId(ordered, { msgTime: 300, msgIdServer: "m3" })).toBe("");
  expect(unreadDividerBeforeId(ordered, null)).toBe("");

  const base = { unread: 1, atBottom: true, pageVisible: true, hasMessages: true, entryBusy: false };
  expect(shouldAutoMarkSeen(base)).toBe(true);
  expect(shouldAutoMarkSeen({ ...base, unread: 0 })).toBe(false);
  expect(shouldAutoMarkSeen({ ...base, atBottom: false })).toBe(false);
  expect(shouldAutoMarkSeen({ ...base, pageVisible: false })).toBe(false);
  expect(shouldAutoMarkSeen({ ...base, hasMessages: false })).toBe(false);
  expect(shouldAutoMarkSeen({ ...base, entryBusy: true })).toBe(false);

  // 小房间门禁与暗号锁态：question 走暗号输入层，chicken-leg / contribution 只说明原因。
  expect(smallRoomRequiresAnswer({ hasChannel: true, hasQuestion: true, unlocked: false })).toBe(true);
  expect(smallRoomRequiresAnswer({ hasChannel: true, hasQuestion: true, unlocked: true })).toBe(false);
  expect(smallRoomRequiresAnswer({ hasChannel: true, hasQuestion: false, unlocked: false })).toBe(false);
  expect(smallRoomRequiresAnswer({ hasChannel: false, hasQuestion: true, unlocked: false })).toBe(false);
  expect(smallRoomGateNotice(null)).toBeNull();
  expect(smallRoomGateNotice({ kind: "question", message: "" })).toBeNull();
  expect(smallRoomGateNotice({ kind: "unknown", message: "" })).toBeNull();
  expect(smallRoomGateNotice({ kind: "chicken-leg", message: "需赠送鸡腿" })?.kind).toBe("chicken-leg");
  expect(smallRoomGateNotice({ kind: "contribution", message: "贡献不足" })?.kind).toBe("contribution");
  expect(smallRoomGateHint({ kind: "chicken-leg", message: "" })).toContain("赠送门槛");
  expect(smallRoomGateHint({ kind: "contribution", message: "" })).toContain("贡献 / 守护门槛");
  expect(smallRoomGateHint(null)).toContain("准入条件");
});


test("room view helpers mirror old previews, quote tones, copy targets and live cards", () => {
  expect(roomPreviewFromRawContent("纯文本预览")).toBe("纯文本预览");
  expect(roomPreviewFromRawContent(JSON.stringify({ messageType: "IMAGE" }))).toBe("[图片消息]");
  expect(roomPreviewFromRawContent(JSON.stringify({ messageType: "REPLY", replyInfo: { replyName: "小明", replyText: "原话", text: "回复语" } }))).toBe("[回复 小明] 回复语");
  expect(roomPreviewFromRawContent(JSON.stringify({ messageType: "FLIPCARD", flipCardInfo: { question: "今天开心吗", answer: "开心" } }))).toBe("[提问 今天开心吗] 开心");
  expect(roomPreviewFromRawContent(JSON.stringify({ messageType: "GIFT_TEXT", giftInfo: { giftName: "荧光棒", giftNum: 2 } }))).toBe("[礼物] 荧光棒 x2");
  expect(isRoomPlaceholderText("[图片消息]")).toBe(true);
  expect(isRoomPlaceholderText("[礼物] 荧光棒 x2")).toBe(false);
  expect(roomQuoteTone({ replyIsGift: false }, { kind: "text", isMember: true, userId: "63" }, 63)).toBe("host");
  expect(roomQuoteTone({ replyIsGift: false }, { kind: "text", isMember: true, userId: "64" }, 63)).toBe("member");
  expect(roomQuoteTone({ replyIsGift: true }, { kind: "text", isMember: false, userId: "1" }, 63)).toBe("gift");
  expect(roomQuoteTone({ replyIsGift: false }, null, 63)).toBe("fan");
  expect(roomCopyTargets({ kind: "text", text: "正文" }).map((item) => item.key)).toEqual(["text"]);
  expect(roomCopyTargets({ kind: "image", text: "[图片消息]", imageUrl: "https://img" }).map((item) => item.key)).toEqual(["image"]);
  expect(roomCopyTargets({ kind: "gift", text: "[礼物] 荧光棒 x2" })).toEqual([]);
  expect(liveShareTitle("[直播分享] 今晚直播")).toBe("今晚直播");
  expect(liveCardBadge({ liveType: 1, liveMode: 0 }, true)).toEqual({ text: "视频", type: "live" });
  expect(liveCardBadge({ liveType: 1, liveMode: 1 }, true)).toEqual({ text: "录屏", type: "screen" });
  expect(liveCardBadge({ liveType: 2 }, true)).toEqual({ text: "电台", type: "radio" });
  expect(liveCardBadge({ liveType: 1 }, false)).toEqual({ text: "回放", type: "playback" });
  expect(liveCardHint({ liveId: "" }, true)).toContain("没有可播放");
  expect(liveCardHint({ liveId: "42" }, true)).toContain("进入直播");
  expect(liveCardHint({ liveId: "42", liveIsPlayback: true }, true)).toContain("观看回放");
  expect(roomVideoBox({ videoWidth: 1080, videoHeight: 1920 })).toEqual({ width: 203, height: 360 });
  expect(roomVideoBox({ videoWidth: 1920, videoHeight: 1080 })).toEqual({ width: 280, height: 158 });
  expect(roomVideoBox({ videoWidth: 0, videoHeight: 0 })).toEqual({ width: 280, height: 158 });
  expect(ROOM_FONT_TIERS.length).toBe(3);
  expect(roomMessageFontLabel("large")).toBe("大");
  expect(roomMessageFontLabel("unknown")).toBe("标准");
  const at = new Date(2026, 11, 19, 9, 5, 7).getTime();
  expect(roomClockTime(at)).toBe("09:05:07");
  expect(roomCompactClock(at)).toBe("09:05");
  expect(roomShortDateTime(at)).toBe("12-19 09:05");
});

test("room member display names prefer real names and fall back to 口袋用户 id", () => {
  expect(roomMemberDisplayName({ userId: 103, name: "张语格", stageName: "章鱼哥" })).toBe("张语格");
  expect(roomMemberDisplayName({ userId: 103, name: "", stageName: "章鱼哥" })).toBe("章鱼哥");
  expect(roomMemberDisplayName({ userId: 103, name: "", stageName: "" })).toBe("口袋用户 103");
});

test("room nickname collation mirrors original Chromium zh pinyin order", () => {
  const names = ["张语格", "阿丽米热", "陈珂", "曾艾佳", "白新羽", "陈佳莹", "陈嘉仪", "袋王", "SNH48", "5IRE", "E起来耍", "李娜", "李娜(一期生)", "许杨玉琢", "孙珍妮"];
  expect([...names].sort(compareRoomNickname)).toEqual([
    "5IRE", "阿丽米热", "白新羽", "曾艾佳", "陈佳莹", "陈嘉仪", "陈珂", "袋王", "李娜", "李娜(一期生)", "孙珍妮", "许杨玉琢", "张语格", "E起来耍", "SNH48",
  ]);
});

test("room unread watcher only re-sorts on new or bumped unread, not after reading a room", () => {
  const ids = (...values: number[]) => new Set(values);
  const latest = (entries: [number, number][]) => new Map(entries);
  // 读掉未读：不应当场把刚点开的房间沉下去。
  expect(shouldResortRoomUnread(ids(1, 2), ids(2), latest([[1, 100], [2, 200]]), latest([[2, 200]]))).toBe(false);
  // 已有未读只是计数减少、最新时间不变或回落：不重排。
  expect(shouldResortRoomUnread(ids(1), ids(1), latest([[1, 100]]), latest([[1, 100]]))).toBe(false);
  expect(shouldResortRoomUnread(ids(1), ids(1), latest([[1, 100]]), latest([[1, 90]]))).toBe(false);
  // 新出现未读房间：需要把房间浮上来。
  expect(shouldResortRoomUnread(ids(1), ids(1, 2), latest([[1, 100]]), latest([[1, 100], [2, 50]]))).toBe(true);
  // 已有未读房间又来新消息：最新未读时间前移，需要重排。
  expect(shouldResortRoomUnread(ids(1, 2), ids(1, 2), latest([[1, 100], [2, 200]]), latest([[1, 100], [2, 250]]))).toBe(true);
});

test("room closure detection mirrors the original room-status and room-closure rules", () => {
  // 只有 hasMsgBoard 明确为 false 或服务端回「关闭」才算关闭；字段缺失不推断关闭。
  expect(isRoomClosed(false)).toBe(true);
  expect(isRoomClosed(true)).toBe(false);
  expect(isRoomClosed(null)).toBe(false);
  expect(isRoomClosed(undefined)).toBe(false);
  expect(isRoomClosed(null, "该房间已关闭")).toBe(true);
  expect(isRoomClosed(true, "该房间已关闭")).toBe(true);
  expect(isRoomClosed(null, "网络错误")).toBe(false);

  // 刘增艳当前频道 1247148 与同 server 关闭的旧频道 1311973 不是同一频道 → 形成关闭线索。
  const closedChannels = [{ channelId: "1311973", serverId: "1115196" }];
  const hints = pickClosureHints(closedChannels, [
    { userId: 63566, serverId: "1115196", channelId: "1247148" },
    { userId: 2, serverId: "1115196", channelId: "1311973" },
  ]);
  expect(hints.get(63566)).toEqual({ channelId: "1311973", serverId: "1115196" });
  expect(hints.has(2)).toBe(false);
  const archive = hints.get(63566)!;

  // 线索必须经 room/info 复核：closed/failed 才标已关闭，open/未复核不标。
  expect(resolveRoomClosure({ archive })).toBeUndefined();
  expect(resolveRoomClosure({ archive, verdict: "closed" })).toEqual(archive);
  expect(resolveRoomClosure({ archive, verdict: "failed" })).toEqual(archive);
  expect(resolveRoomClosure({ archive, verdict: "open" })).toBeUndefined();
  expect(resolveRoomClosure({ archive: null, verdict: "closed" })).toBeUndefined();
  // 进房实时结论压过线索；override=closed 没有存档频道的成员也能标记已关闭。
  expect(resolveRoomClosure({ archive, verdict: "closed", override: "open" })).toBeUndefined();
  expect(resolveRoomClosure({ archive: null, override: "closed" })).toBeNull();
  expect(resolveRoomClosure({ archive, override: "closed" })).toEqual(archive);

  // 已关闭房间在同级排序中沉底（live 等优先级均高于 closed）。
  const base = { temporary: false, pinned: false, closed: false, live: false, unread: false, latestTime: 0, nickname: "甲" };
  const sorted = sortRoomEntries([
    { name: "closed", key: { ...base, closed: true, nickname: "乙", live: true } },
    { name: "open", key: { ...base, nickname: "丙" } },
  ], (entry) => entry.key);
  expect(sorted.map((entry) => entry.name)).toEqual(["open", "closed"]);
});

test("room history load gate latches one page per scroll gesture and rearms only after leaving top", () => {
  const base = { offsetY: 20, armed: true, loading: false, exhausted: false, ready: true, locked: false, now: 2_000, lastLoadFinishedAt: 0 };
  expect(shouldTriggerRoomHistoryLoad(base)).toBe(true);
  expect(shouldTriggerRoomHistoryLoad({ ...base, offsetY: 60 })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, armed: false })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, loading: true })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, exhausted: true })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, ready: false })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, locked: true })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, now: 2_000 + ROOM_HISTORY_LOAD_COOLDOWN_MS - 1, lastLoadFinishedAt: 2_000 })).toBe(false);
  expect(shouldTriggerRoomHistoryLoad({ ...base, now: 2_000 + ROOM_HISTORY_LOAD_COOLDOWN_MS, lastLoadFinishedAt: 2_000 })).toBe(true);
  // 加载开始后 armed 被消费；惯性滚动在顶部产生更多事件也不会连发，必须离开顶部 120px 以上再回来。
  expect(shouldRearmRoomHistory(20)).toBe(false);
  expect(shouldRearmRoomHistory(120)).toBe(false);
  expect(shouldRearmRoomHistory(121)).toBe(true);
});

test("room history prepend keeps the visible anchor instead of jumping to the new top", () => {
  // 顶部加载旧消息后内容整体变高；滚动偏移必须增加相同高度，让原来看到的消息留在原处。
  expect(roomHistoryAnchoredOffset(24, 1_200, 1_760)).toBe(584);
  // 内容未增长（无新增消息）时无需校正位置。
  expect(roomHistoryAnchoredOffset(0, 1_200, 1_200)).toBeNull();
  // 旧偏移负值（顶部回弹）按 0 处理，仍保持内容增量。
  expect(roomHistoryAnchoredOffset(-18, 1_200, 1_500)).toBe(300);
});

test("room view helpers sort rooms, build tabs and track unread arrivals", () => {
  const base = { temporary: false, pinned: false, closed: false, live: false, unread: false, latestTime: 0, nickname: "甲" };
  const ranked = [
    { name: "unread-old", key: { ...base, nickname: "乙", unread: true, latestTime: 100 } },
    { name: "pinned", key: { ...base, nickname: "丁", pinned: true } },
    { name: "live", key: { ...base, nickname: "丙", live: true } },
    { name: "unread-new", key: { ...base, nickname: "戊", unread: true, latestTime: 200 } },
    { name: "alpha", key: { ...base, nickname: "alpha" } },
    { name: "closed", key: { ...base, nickname: "己", closed: true, live: true } },
  ];
  expect(sortRoomEntries(ranked, (entry) => entry.key).map((entry) => entry.name)).toEqual([
    "pinned", "live", "unread-new", "unread-old", "alpha", "closed",
  ]);
  expect(compareRoomSortKeys({ ...base, temporary: true }, { ...base, pinned: true })).toBeLessThan(0);
  expect(buildRoomTabs({ roomName: "主房间", roomIcon: "", bigUnread: 2, small: null })).toEqual([
    { mode: "room", name: "主房间", icon: "", unread: 2, locked: false },
  ]);
  expect(buildRoomTabs({ roomName: "", roomIcon: "", bigUnread: 0, small: { name: "", icon: "", unread: 1, locked: true } })).toEqual([
    { mode: "room", name: "房间", icon: "", unread: 0, locked: false },
    { mode: "small", name: "小房间", icon: "", unread: 1, locked: true },
  ]);
  const ordered = [
    { id: "a", msgIdServer: "m1", msgTimeMs: 100 },
    { id: "b", msgIdServer: "m2", msgTimeMs: 200 },
    { id: "c", msgIdServer: "m3", msgTimeMs: 300 },
  ];
  expect(unreadDividerIndex(ordered, { msgTime: 100, msgIdServer: "m1" })).toBe(1);
  expect(unreadDividerIndex(ordered, { msgTime: 300, msgIdServer: "m3" })).toBe(-1);
  expect(unreadDividerIndex(ordered, { msgTime: 150, msgIdServer: "" })).toBe(1);
  expect(unreadDividerIndex(ordered, null)).toBe(-1);
  expect(arrivalIdsAfter("b", ordered, { replaced: false, atBottom: true })).toEqual(["c"]);
  expect(arrivalIdsAfter("b", ordered, { replaced: true, atBottom: true })).toEqual([]);
  expect(arrivalIdsAfter("b", ordered, { replaced: false, atBottom: false })).toEqual([]);
  expect(shouldSkipRoomPoll({ qchatCovered: true, sinceLastPollMs: 10_000 })).toBe(true);
  expect(shouldSkipRoomPoll({ qchatCovered: true, sinceLastPollMs: 30_000 })).toBe(false);
  expect(shouldSkipRoomPoll({ qchatCovered: true, sinceLastPollMs: 10_000, force: true })).toBe(false);
  expect(shouldSkipRoomPoll({ qchatCovered: false, sinceLastPollMs: 10_000 })).toBe(false);
  expect(roomFollowSource(false, false, false)).toBeUndefined();
  expect(roomFollowSource(true, false, false)).toBe("local");
  expect(roomFollowSource(false, true, false)).toBe("pocket");
  expect(roomFollowSource(true, true, false)).toBe("both");
  expect(roomFollowSource(true, true, true)).toBeUndefined();
  expect(isPocketFollowSource(roomFollowSource(false, true, false))).toBe(true);
  expect(isPocketFollowSource(roomFollowSource(true, false, false))).toBe(false);
  expect(isLocalFollowSource(roomFollowSource(true, false, false))).toBe(true);
  expect(isLocalFollowSource(roomFollowSource(false, true, false))).toBe(false);
  expect(showRoomLocalBadge(roomFollowSource(true, false, false), false)).toBe(false);
  expect(showRoomLocalBadge(roomFollowSource(true, false, false), true)).toBe(true);
  expect(showRoomLocalBadge(roomFollowSource(false, true, false), true)).toBe(false);
});

test("live paging helpers normalize cursors, merge pages and detect list bottom", () => {
  expect(hasMoreLivePage("0")).toBe(false);
  expect(hasMoreLivePage("")).toBe(false);
  expect(hasMoreLivePage("  ")).toBe(false);
  expect(hasMoreLivePage("1340834416630239232")).toBe(true);
  const page = (ids: string[], next: string, count: number): import("./src/features/live/live-view").LiveFeed => ({
    items: ids.map((liveId) => ({ liveId, title: liveId, anchorName: "甲", userId: "1", coverUrl: "", avatarUrl: "", liveType: 1, liveMode: 0, onlineUserNum: count, ctimeMs: 1, duration: "", status: 4, inMicrophoneConnection: false, inMicrophonePkConnection: false })),
    videoLiveCount: count,
    screenLiveCount: 0,
    radioCount: 0,
    onlineTotal: count,
    fetchedAtMs: 100,
    next,
  });
  const first = mergeLiveFeed(null, page(["a", "b"], "cursor-2", 3));
  expect(first.items.map((item) => item.liveId)).toEqual(["a", "b"]);
  expect(first.next).toBe("cursor-2");
  expect(first.videoLiveCount).toBe(3);
  const second = mergeLiveFeed(first, page(["b", "c"], "0", 4));
  expect(second.items.map((item) => item.liveId)).toEqual(["a", "b", "c"]);
  expect(second.next).toBe("0");
  expect(second.onlineTotal).toBe(7);
  expect(second.fetchedAtMs).toBe(100);
  expect(isNearLiveListBottom({ offset: { y: 100 }, contentSize: { height: 1200 }, size: { height: 600 } })).toBe(false);
  expect(isNearLiveListBottom({ offset: { y: 700 }, contentSize: { height: 1200 }, size: { height: 600 } })).toBe(true);
  expect(isNearLiveListBottom({ offset: { y: 0 }, contentSize: { height: 400 }, size: { height: 600 } })).toBe(true);
});

test("room image preview model preserves indexing, zoom bounds, rotation and download naming", () => {
  const source = [
    { id: "m1", imageUrl: "", imageWidth: 100, imageHeight: 100, nick: "甲", msgTimeMs: 10 },
    { id: "m2", imageUrl: "https://source.48.cn/a.jpg", imageWidth: 1200, imageHeight: 1600, nick: "粉丝 甲/测试:001", msgTimeMs: new Date(2026, 11, 19, 17, 54, 32).getTime() },
    { id: "m3", imageUrl: "https://source.48.cn/b.png", imageWidth: 0, imageHeight: 300, nick: "", msgTimeMs: 0 },
  ];
  const items = buildRoomImagePreviewItems(source);
  expect(items.map((item) => item.id)).toEqual(["m2", "m3"]);
  expect(items[0].width).toBe(1200);
  expect(items[1].width).toBe(0);
  expect(roomImagePreviewIndex(items, "m3")).toBe(1);
  expect(roomImagePreviewIndex(items, "missing")).toBe(0);
  expect(stepRoomImageIndex(0, 3, -1)).toBe(2);
  expect(stepRoomImageIndex(2, 3, 1)).toBe(0);
  expect(stepRoomImageIndex(0, 0, 1)).toBe(0);
  expect(stepRoomImageZoom(1, 1)).toBe(1.2);
  expect(Math.abs(stepRoomImageZoom(1, -1) - 1 / 1.2) < 1e-9).toBe(true);
  expect(clampRoomImageZoom(99)).toBe(7);
  expect(clampRoomImageZoom(-3)).toBe(1);
  expect(stepRoomImageZoom(7, 1)).toBe(7);
  expect(rotateRoomImage(0, -1)).toBe(270);
  expect(rotateRoomImage(270, 1)).toBe(0);
  expect(applyRoomImageWheelZoom(1, -100)).toBeGreaterThan(1);
  expect(applyRoomImageWheelZoom(1, 100)).toBeLessThan(1);
  expect(applyRoomImagePinchZoom(1, 0.1)).toBeGreaterThan(1);
  expect(sanitizeRoomImageFileName(' a/b:c*"? ')).toBe("a_b_c___");
  expect(roomImageDownloadStem({ nickname: "粉丝 甲/测试:001", timestampMs: items[0].timestampMs, width: 1200, height: 1600 }))
    .toBe("粉丝 甲_测试_001_20261219-175432_1200x1600");
  expect(roomImageDownloadStem({ nickname: "", timestampMs: 0, width: 0, height: 0 })).toBe("");
});


test("live chatroom normalizes pocket barrage, gift, rank, control notices and filters cross-room payloads", () => {
  const native = (kind: string, custom: unknown, extra: Record<string, unknown> = {}) => ({
    kind,
    uuid: "uuid-1",
    msgType: 100,
    attach: "",
    custom: typeof custom === "string" ? custom : JSON.stringify(custom),
    text: "",
    fromNick: "fallback-nick",
    fromAvatar: "",
    from: "99",
    time: 1000,
    ...extra,
  });
  const barrage = normalizeLiveChatMessage(native("custom", {
    messageType: "BARRAGE_NORMAL",
    liveId: "live-1",
    sourceId: "live-1",
    text: "  晚上好  ",
    user: { userId: 12345, nickName: "甲", avatar: "https://source.48.cn/a.png", level: 9 },
  }), "live-1");
  expect(barrage?.kind).toBe("barrage");
  expect(barrage?.text).toBe("晚上好");
  expect(barrage?.nick).toBe("甲");
  expect(barrage?.userId).toBe("12345");
  expect(barrage?.level).toBe(9);
  expect(barrage?.avatar).toBe("https://source.48.cn/a.png");
  // 跨 liveId 的消息必须过滤，避免同账号多房间串台。
  expect(normalizeLiveChatMessage(native("custom", { messageType: "BARRAGE_NORMAL", liveId: "other", text: "串台" }), "live-1")).toBeNull();

  const gift = normalizeLiveChatMessage(native("custom", {
    messageType: "PRESENT_SEND",
    liveId: "live-1",
    giftInfo: { giftName: "小心心", giftNum: 3, user: { userId: "7", nickName: "乙" } },
  }), "live-1");
  expect(gift?.kind).toBe("gift");
  expect(gift?.text).toBe("赠送 3 × 「小心心」🎁");
  expect(gift?.nick).toBe("fallback-nick");

  const rank = normalizeLiveChatMessage(native("custom", {
    messageType: "LIVEUPDATE",
    liveId: "live-1",
    liveUpdateInfo: {
      online: 88,
      allMoney: 1234,
      topList: [{ money: 20, user: { userId: 5, userName: "榜一", level: 13, userAvatar: "/avatar/2026/0601/5.jpg" } }],
    },
  }), "live-1");
  expect(rank?.kind).toBe("rank");
  expect(rank?.liveOnline).toBe(88);
  expect(rank?.liveAllMoney).toBe(1234);
  expect(rank?.rankUsers?.map((user) => [user.userId, user.userName, user.level, user.money])).toEqual([["5", "榜一", 13, 20]]);
  expect(rank?.rankUsers?.[0].avatar).toBe("https://source.48.cn/avatar/2026/0601/5.jpg");

  const banned = normalizeLiveChatMessage(native("custom", {
    messageType: "DISABLE_SPEAK",
    liveId: "live-1",
    opType: 2,
    targetId: "12345",
    operatorType: 2,
    operatorId: "1",
  }), "live-1");
  expect(banned?.disableSpeak?.op).toBe(2);
  expect(banned?.disableSpeak?.targetId).toBe("12345");
  expect(banned?.text).toContain("拉黑");

  const restream = normalizeLiveChatMessage(native("custom", { messageType: "INFORM_PULL_STREAM" }), "live-1");
  expect(restream?.liveRestream).toBe(true);
  const ended = normalizeLiveChatMessage(native("custom", { messageType: "CLOSELIVE" }), "live-1");
  expect(ended?.liveEnd).toBe(true);
  // HTML 横幅只留纯文本，且转义实体还原。
  const notify = normalizeLiveChatMessage(native("custom", {
    messageType: "BARRAGE_NOTIFY_2023",
    liveId: "live-1",
    text: "<b>欢迎</b>&nbsp;来到直播间",
  }), "live-1");
  expect(notify?.kind).toBe("system");
  expect(notify?.text).toBe("欢迎 来到直播间");
  // 连麦结算类静默丢弃。
  expect(normalizeLiveChatMessage(native("custom", { messageType: "MULTI_MIC_PK_FINISH" }), "live-1")).toBeNull();
});

test("live danmaku self echo, bubble lifetime and rank money formatting follow the original rules", () => {
  expect(POCKET_DANMAKU_MAX_LENGTH).toBe(100);
  expect(LIVE_BARRAGE_TTL_MS).toBe(5000);
  expect(isLiveSelfEcho({ uuid: "u1", userId: "9", text: "hello" }, { uuid: "u1", userId: "8", text: "other" })).toBe(true);
  expect(isLiveSelfEcho({ userId: "9", text: "hello" }, { uuid: "u2", userId: "9", text: "hello" })).toBe(true);
  // 同文不同人不能误判成自己的回显。
  expect(isLiveSelfEcho({ userId: "10", text: "hello" }, { uuid: "u2", userId: "9", text: "hello" })).toBe(false);
  expect(isLiveSelfEcho({ userId: "9", text: "hello!" }, { uuid: "u2", userId: "9", text: "hello" })).toBe(false);

  const bubble = liveBubbleFromMessage({
    kind: "barrage",
    text: "你好",
    nick: "甲",
    userId: "9",
    uuid: "same",
  }, 1000);
  expect(bubble?.expiresAt).toBe(6000);
  let bubbles = appendLiveBubble([], bubble!);
  bubbles = appendLiveBubble(bubbles, { ...bubble!, id: "same", text: "重复" });
  expect(bubbles.length).toBe(1);
  const gift = liveBubbleFromMessage({ kind: "gift", text: "赠送 1 × 「花」🎁", nick: "乙", userId: "1" }, 1000, "gift");
  expect(gift?.expiresAt).toBe(7000);
  const all = [bubble!, gift!, ...Array.from({ length: 10 }, (_, index) => ({ ...bubble!, id: `b-${index}`, expiresAt: 7000 + index }))];
  expect(activeLiveBubbles(all, 1000, 8).length).toBe(8);
  const many = Array.from({ length: 35 }, (_, index) => ({ ...bubble!, id: `many-${index}`, expiresAt: 7000 }));
  expect(activeLiveBubbles(many, 1000).length).toBe(30);
  expect(activeLiveBubbles([bubble!], 6001).length).toBe(0);
  expect(formatLiveMoney(0)).toBe("");
  expect(formatLiveMoney(1234567)).toBe("1,234,567");
});


test("player controls align MiniControls seek, volume, rate and accessibility interactions", () => {
  const vod = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放");
  expect(vod).toContain('class="time" id="timeLabel">0:00</span>');
  expect(vod).toContain('function commitSeek()');
  expect(vod).toContain('seekBar.addEventListener("change",function(){commitSeek()})');
  expect(vod).toContain('seekBar.addEventListener("pointercancel",function(){commitSeek()})');
  expect(vod).toContain('seekBar.addEventListener("blur",function(){commitSeek()})');
  expect(vod).toContain('seekHeld=true');
  expect(vod).toContain('seekPreviewTime=v.duration*ratio');
  expect(vod).toContain('v.currentTime=target');
  expect(vod).not.toContain('var ratio=Math.max(0,Math.min(1,parseFloat(seekBar.value)/1000));v.currentTime=v.duration*ratio');
  expect(vod).toContain('seekBar.setAttribute("aria-label","播放进度 "+clockText(shown)+" / "+clockText(v.duration))');
  expect(vod).toContain('compactMode?clockText(shown):(clockText(shown)+" / "+clockText(v.duration))');
  expect(vod).toContain('volumeWrap.addEventListener("wheel"');
  expect(vod).toContain('volumeWrap.addEventListener("mouseenter",openVolume)');
  expect(vod).toContain('volumeBar.addEventListener("input"');
  expect(vod).toContain('notifyHint(volumeHint())');
  expect(vod).toContain('lastAudibleVolume');
  expect(vod).toContain('volumeBeforeMute');
  expect(vod).toContain('if(v.muted&&v.volume<=0){v.volume=volumeBeforeMute');
  expect(vod).toContain('if(v.muted&&delta>0){v.muted=false;var base=volumeBeforeMute');
  expect(vod).toContain('toggleMuteControl()');
  expect(vod).toContain('hintEl.classList.remove("show")},1000)');
  expect(vod).toContain('rateWrap.addEventListener("mouseenter",openRate)');
  expect(vod).toContain('rateMenu.addEventListener("dblclick"');
  expect(vod).toContain('volumePop.addEventListener("dblclick"');
  expect(vod).toContain('volumePop.hidden=false');
  // openRate/openVolume mutually close the other panel and maintain aria-expanded
  expect(vod).toContain('clearTimeout(rateCloseTimer);clearTimeout(volumeCloseTimer)');
  expect(vod).toContain('rateBtn.setAttribute("aria-expanded","true")');
  expect(vod).toContain('muteBtn.setAttribute("aria-expanded","true")');
  expect(vod).toContain('controls.contains(e.relatedTarget)');
  expect(vod).toContain('controls.setAttribute("inert","")');
  expect(vod).toContain('stageEl.classList.add("is-cursor-hidden")');
  expect(vod).toContain('role="menuitemradio"');
  expect(vod).toContain('aria-checked');
});


test("live MiniControls add LIVE status, chat toggles and danmaku safe-area layout", () => {
  const html = buildLivePlayerHtml("http://127.0.0.1/live.flv", "测试直播", "", 1, [], 5000, false, {
    chatroom: true,
    startTimeMs: 1_700_000_000_000,
    onlineNum: 1234,
    danmakuPlacement: "left",
  });
  expect(html).toContain('id="liveLeading"');
  expect(html).toContain('id="danmakuSendBtn"');
  expect(html).toContain('id="danmakuToggleBtn"');
  expect(html).toContain('id="danmakuFloatBtn"');
  expect(html).toContain('id="rankToggleBtn"');
  expect(html).toContain('data-floating="1"');
  expect(html).toContain('aria-label="隐藏弹幕"');
  expect(html).toContain('aria-label="隐藏互动榜"');
  expect(html).toContain('data-start-ms="1700000000000"');
  expect(html).toContain('data-online="1234"');
  expect(html).toContain('class="live-online" id="liveOnline">在线 1234');
  expect(html).toContain('class="live-label">LIVE</span>');
  // 直播状态段已展示 LIVE，MiniControls 不再渲染独立的时间段，避免出现两个 LIVE。
  expect(html).not.toContain('id="timeLabel"');
  expect(html).toContain('function dmSetCompose(open)');
  expect(html).toContain('dmPost("compose",dmCompose)');
  expect(html).toContain('window.__setLiveOnline=function(value)');
  expect(html).toContain('function dmCanFloat()');

  const noChat = buildLivePlayerHtml("http://127.0.0.1/live.flv", "测试直播", "", 1, [], 5000, false, { startTimeMs: 0, onlineNum: 0 });
  expect(noChat).toContain('id="liveStatus"');
  expect(noChat).not.toContain('id="danmakuSendBtn"');
  expect(noChat).not.toContain('id="live-elapsed"');
  expect(noChat).toContain('id="liveOnline" hidden></span>');
  expect(noChat).toContain('id="liveElapsed" hidden></span>');
  expect(html).toContain('post("live-action",{action:"controls",active:false})');

  const base = { windowWidth: 1000, windowHeight: 700, barHeight: 36, aspect: 9 / 16 };
  const inVideo = computeLiveDanmakuLayout({ ...base, placement: "video" });
  expect(inVideo.videoLeft).toBe(313.25);
  expect(inVideo.canFloatLeft).toBe(true);
  expect(inVideo.floating).toBe(false);
  expect(inVideo.left).toBe(323.25);
  expect(inVideo.width).toBe(353.5);
  expect(inVideo.bottom).toBe(58);
  expect(inVideo.inset).toBe(10);
  expect(inVideo.fontSize).toBe(12);
  const hiddenControls = computeLiveDanmakuLayout({ ...base, placement: "video", controlsVisible: false });
  expect(hiddenControls.bottom).toBe(10);
  const compact = computeLiveDanmakuLayout({ ...base, windowWidth: 300, placement: "video", compact: true, inset: 7, controlClearance: 38, composeClearance: 74 });
  expect(compact.inset).toBe(7);
  expect(compact.fontSize).toBe(10);
  expect(compact.bottom).toBe(38);
  const floating = computeLiveDanmakuLayout({ ...base, placement: "left", composeOpen: true });
  expect(floating.floating).toBe(true);
  expect(floating.left).toBe(10);
  expect(floating.width).toBe(980);
  expect(floating.bottom).toBe(102);
  const fullWidth = computeLiveDanmakuLayout({ ...base, aspect: 16 / 9, placement: "left" });
  expect(fullWidth.canFloatLeft).toBe(false);
  expect(fullWidth.floating).toBe(false);
  expect(fullWidth.left).toBe(10);
  expect(fullWidth.width).toBe(980);
  const unknownAspect = computeLiveDanmakuLayout({ ...base, aspect: null, placement: "left", composeOpen: true });
  expect(unknownAspect.floating).toBe(false);
  expect(unknownAspect.width).toBe(null);
  expect(unknownAspect.bottom).toBe(102);
});

test("player protocol accepts validated live MiniControls actions", () => {
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-action", action: "compose", active: true }))).toEqual({
    ok: true,
    message: { kind: "live-action", action: "compose", active: true },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-action", action: "rank", active: 1 }))).toEqual({
    ok: true,
    message: { kind: "live-action", action: "rank", active: false },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-action", action: "controls", active: false }))).toEqual({
    ok: true,
    message: { kind: "live-action", action: "controls", active: false },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-action", action: "unknown", active: true }))).toEqual({
    ok: false,
    error: "unknown",
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "exhausted", message: "retry exhausted" }))).toEqual({
    ok: true,
    message: { kind: "exhausted", message: "retry exhausted" },
  });
});

test("pocket follow mirror status and replay match the original sync semantics", () => {
  expect(pocketFollowStatus(false, true, true, 123, "err")).toBe("");
  expect(pocketFollowStatus(true, true, false, null, "")).toBe("同步中");
  expect(pocketFollowStatus(true, false, true, null, "")).toBe("同步中");
  expect(pocketFollowStatus(true, false, true, 123, "")).toBe("");
  expect(pocketFollowStatus(true, false, false, null, "")).toBe("重试同步");
  expect(pocketFollowStatus(true, false, false, 123, "网络错误")).toBe("重试同步");
  expect(pocketFollowStatus(true, false, false, 123, "")).toBe("");

  expect(Array.from(normalizePocketFollowIds(["12", 0, -3, 1.5, "bad", Number.MAX_SAFE_INTEGER + 1, 7]))).toEqual([12, 7]);
  expect(Array.from(replayPocketFollowChanges(new Set([1, 2]), new Map([[2, false], [3, true]])))).toEqual([1, 3]);
  expect(Array.from(replayPocketFollowChanges(new Set([1, 2]), new Map()))).toEqual([1, 2]);
});


test("playback danmaku parses LRC barrage, windows display and filters all-panel search", () => {
  expect(parsePlaybackBarrageTime("00:01.00")).toBe(1);
  expect(parsePlaybackBarrageTime("01:02:03")).toBe(3723);
  expect(parsePlaybackBarrageTime("75")).toBe(75);
  expect(Number.isNaN(parsePlaybackBarrageTime("bad"))).toBe(true);

  const raw = "[00:01.00]小明\t你好\r\nplain line\n[00:02.50]小红\t晚安\n[bad]x\ty\n[00:03.00]空内容\t   \n[00:04.00]只有名字";
  const entries = parsePlaybackBarrage(raw);
  expect(entries).toEqual([
    { seconds: 1, content: "你好", username: "小明" },
    { seconds: 2.5, content: "晚安", username: "小红" },
  ]);
  expect(parsePlaybackBarrage("")).toEqual([]);
  expect(PLAYBACK_DANMAKU_DISPLAY_SECONDS).toBe(6);
  expect(PLAYBACK_DANMAKU_MAX_VISIBLE).toBe(30);
  expect(activePlaybackDanmaku(entries, 2.6).map((item) => item.content)).toEqual(["晚安", "你好"]);
  expect(activePlaybackDanmaku(entries, 7.1).map((item) => item.content)).toEqual(["晚安"]);
  expect(activePlaybackDanmaku(entries, 9).length).toBe(0);
  expect(filterPlaybackDanmaku(entries, "小红").map((item) => item.content)).toEqual(["晚安"]);
  expect(filterPlaybackDanmaku(entries, "你").map((item) => item.content)).toEqual(["你好"]);
  expect(filterPlaybackDanmaku(entries, "  ").length).toBe(2);
  expect(formatPlaybackDanmakuDate(new Date(2026, 11, 19, 9, 5).getTime())).toBe("2026-12-19 09:05");
  expect(formatPlaybackDanmakuDate(0)).toBe("");

  const withoutBarrage = buildVodPlayerHtml("https://cdn.example.com/replay.m3u8", "测试回放");
  expect(withoutBarrage).not.toContain('id="vodDanmaku"');
  expect(withoutBarrage).not.toContain('id="danmakuModeBtn"');
  const withBarrage = buildVodPlayerHtml(
    "https://cdn.example.com/replay.m3u8",
    "测试回放",
    "",
    1,
    [],
    5000,
    false,
    {
      available: true,
      entries: [{ seconds: 12, content: "晚上好 </script>", username: "观众" }],
      loaded: true,
      online: 213,
      startTimeMs: new Date(2026, 11, 19, 21, 30).getTime(),
    },
  );
  expect(withBarrage).toContain('id="vodDanmaku"');
  expect(withBarrage).toContain('id="vodBubbles"');
  expect(withBarrage).toContain('id="vodAll"');
  expect(withBarrage).toContain('id="vodSearch"');
  expect(withBarrage).toContain('id="danmakuModeBtn"');
  expect(withBarrage).toContain('id="vodDanmakuFloatBtn"');
  expect(withBarrage).toContain("window.__setPlaybackDanmaku=function(payload)");
  expect(withBarrage).toContain('syncVodDanmaku(v.currentTime||0)');
  expect(withBarrage).toContain('seekVodDanmaku(entry.seconds)');
  expect(withBarrage).toContain("观看人数：");
  expect(withBarrage).toContain("搜索内容或用户名，点击结果可跳转");
  // 对齐原版：全部弹幕只渲染播放头附近窗口（上下占位）、打开/搜索清空/松手 seek 自动定位并闪烁、Esc 关闭。
  expect(withBarrage).toContain("VOD_WIN_BEFORE=100,VOD_WIN_AFTER=300");
  expect(withBarrage).toContain("function vodOnAllScroll()");
  expect(withBarrage).toContain("vod-all-spacer");
  expect(withBarrage).toContain("data-danmaku-index");
  expect(withBarrage).toContain("is-current-flash");
  expect(withBarrage).toContain("followVodDanmakuAfterSeek(target)");
  expect(withBarrage).toContain('e.key==="Escape"');
  expect(withBarrage).toContain("晚上好 \\u003c/script>");
  expect(withBarrage).not.toContain("晚上好 </script>");
});


test("bilibili room matching requires title evidence and honors liveOnly", () => {
  expect(normalizeRoomText("《48Hz》 公演 · 第二场")).toBe("48HZ公演第二场");
  expect(formatBilibiliQnLabel(10000)).toBe("原画");
  expect(formatBilibiliQnLabel(999)).toBe("画质 999");
  expect(BILIBILI_QN_LABELS[250]).toBe("超清");
  expect(formatBilibiliOnline(1234)).toBe("1234");
  expect(formatBilibiliOnline(12_000)).toBe("1.2万");
  expect(formatBilibiliOnline(120_000_000)).toBe("1.2亿");

  const hint = hintOfShow({
    title: "SNH48《48Hz》公演",
    subTitle: "TEAM SII",
    teams: [{ teamName: "TEAM SII", groupId: 10 }],
  });
  expect(hint.groupId).toBe(10);
  expect(hint.teamNames).toEqual(["TEAM SII"]);
  const infos = [
    { roomId: 383045, title: "BEJ48《48Hz》公演", liveStatus: 1 },
    { roomId: 63727, title: "SNH48《48Hz》公演", liveStatus: 2 },
    { roomId: 391199, title: "GNZ48《别的公演》", liveStatus: 1 },
  ];
  // 直播/轮播都可作为弹幕房；直播源 liveOnly 只认开播中的标题命中房间。
  expect(pickBilibiliRoom(infos, hint)).toBe(63727);
  expect(pickBilibiliRoom(infos, hint, { liveOnly: true })).toBe(383045);
  expect(pickBilibiliRoom(infos, hint, { liveOnly: true })).not.toBe(63727);
  // 标题对不上任何公演名时宁可不接弹幕。
  expect(pickBilibiliRoom([
    { roomId: 63727, title: "SNH48 日常聊天", liveStatus: 1 },
  ], hint)).toBeUndefined();
  // 无书名号时只认团体房间，且房间正在播有名字的公演就判无。
  const genericHint = { groupId: 10, teamNames: ["TEAM HII"], texts: ["TEAM HII 剧场公演"] };
  expect(pickBilibiliRoom([
    { roomId: 63727, title: "TEAM HII 剧场公演", liveStatus: 1 },
  ], genericHint)).toBe(63727);
  expect(pickBilibiliRoom([
    { roomId: 63727, title: "SNH48《别场》公演", liveStatus: 1 },
  ], { groupId: 10, teamNames: ["TEAM HII"], texts: ["TEAM HII 剧场公演"] })).toBeUndefined();
});

test("Bilibili danmaku text splits emote placeholders with longest-name priority and limit", () => {
  const emots = {
    "[热]": { url: "https://i0.hdslb.com/e1.png", width: 20, height: 20 },
    "[热化了]": { url: "https://i0.hdslb.com/e2.png", width: 40, height: 20 },
  };
  expect(splitDanmakuContent("晚上好[热化了]呀[热]", emots)).toEqual([
    { type: "text", text: "晚上好" },
    { type: "emote", text: "[热化了]", url: "https://i0.hdslb.com/e2.png", width: 40, height: 20 },
    { type: "text", text: "呀" },
    { type: "emote", text: "[热]", url: "https://i0.hdslb.com/e1.png", width: 20, height: 20 },
  ]);
  expect(splitDanmakuContent("普通文本", emots)).toEqual([{ type: "text", text: "普通文本" }]);
  expect(splitDanmakuContent("纯文本")).toEqual([{ type: "text", text: "纯文本" }]);
  const limited = splitDanmakuContent("[热][热][热]", emots, 2);
  expect(limited.filter((segment) => segment.type === "emote")).toHaveLength(2);
  expect(limited[limited.length - 1]).toEqual({ type: "text", text: "[热]" });
});

test("Bilibili quality list normalizes duplicates, invalid qn and fallback to actual qn", () => {
  expect(normalizeBilibiliQualities({
    qn: 250,
    qualities: [
      { qn: 250, label: "超清" },
      { qn: 10000, label: "原画" },
      { qn: 250, label: "重复" },
      { qn: 0, label: "无效" },
      { qn: 400, label: "" },
    ],
  })).toEqual([
    { qn: 10000, label: "原画" },
    { qn: 400, label: "蓝光" },
    { qn: 250, label: "超清" },
  ]);
  expect(normalizeBilibiliQualities({ qn: 150, qualities: [] })).toEqual([
    { qn: 150, label: "高清" },
  ]);
  expect(normalizeBilibiliQualities({ qn: null, qualities: null })).toEqual([]);
});

test("player protocol accepts validated Bilibili quality switch messages", () => {
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-quality", qn: 250 }))).toEqual({
    ok: true,
    message: { kind: "live-quality", qn: 250 },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-quality", qn: null }))).toEqual({
    ok: true,
    message: { kind: "live-quality", qn: null },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "live-quality", qn: 0 }))).toEqual({
    ok: false,
    error: "invalid",
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "danmaku-mode" }))).toEqual({
    ok: true,
    message: { kind: "danmaku-mode" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "danmaku-placement", placement: "left" }))).toEqual({
    ok: true,
    message: { kind: "danmaku-placement", placement: "left" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "danmaku-placement", placement: "top" }))).toEqual({
    ok: false,
    error: "invalid",
  });
});

test("live island renders source label, danmaku toggles and Bilibili quality menu", () => {
  const html = buildLivePlayerHtml("http://127.0.0.1/live.flv", "公演直播", "", 1, [], 5000, false, {
    chatroom: false,
    danmaku: true,
    startTimeMs: 1_700_000_000_000,
    onlineNum: 88,
    streamSourceLabel: "B 站源",
    streamSourceKind: "bilibili",
    qualityLabel: "超清",
    qualityOptions: [{ qn: 10000, label: "原画" }, { qn: 250, label: "超清" }],
    qualityPreferredQn: null,
    qualityMaxQn: 250,
  });
  expect(html).toContain('id="liveSource"');
  expect(html).toContain("B 站源");
  expect(html).toContain("is-bilibili");
  expect(html).toContain('id="danmakuToggleBtn"');
  expect(html).toContain('id="danmakuFloatBtn"');
  expect(html).not.toContain('id="danmakuSendBtn"');
  expect(html).not.toContain('id="rankToggleBtn"');
  expect(html).toContain('id="liveQuality"');
  expect(html).toContain('id="qualityBtn"');
  expect(html).toContain('data-qn="10000"');
  expect(html).toContain("当前未登录或账号无权限使用该画质");
  expect(html).toContain('post("live-quality"');
  expect(html).toContain("window.__setDanmakuHint=function");
  expect(html).toContain("liveDanmakuHint");
});

test("Bilibili tab stays hidden when no valid Bilibili cookie is configured", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  expect(app.shows("live-tab-live")).toBe(true);
  expect(app.shows("live-tab-replay")).toBe(true);
  expect(app.shows("live-tab-bilibili")).toBe(false);
});

test("room deletion, date history and album download helpers mirror the original rules", () => {
  const now = new Date(2026, 11, 20, 10, 30).getTime();
  expect(ROOM_ARCHIVE_START).toBe("2022-04-01");
  expect(roomLocalDateString(now)).toBe("2026-12-20");
  expect(dateToNextTime("2026-12-19", now)).toBe(new Date(2026, 11, 20, 0, 0).getTime());
  expect(dateToNextTime("2026-12-20", now)).toBe(now);
  expect(dateToNextTime("bad", now)).toBe(0);
  expect(resolveRoomArchiveStart("2023-05-06T08:00:00", now)).toBe("2023-05-06");
  expect(resolveRoomArchiveStart("2020-01-01", now)).toBe(ROOM_ARCHIVE_START);
  expect(resolveRoomArchiveStart("", now)).toBe(ROOM_ARCHIVE_START);
  expect(isRoomDateQueryable("2022-04-01", now)).toBe(true);
  expect(isRoomDateQueryable("2022-03-31", now)).toBe(false);
  expect(isRoomDateQueryable("2026-12-21", now)).toBe(false);

  const dayStart = new Date(2026, 11, 20, 0, 0).getTime();
  const messages = [
    { id: "b", msgTimeMs: dayStart + 20_000 },
    { id: "a", msgTimeMs: dayStart + 40_000 },
  ];
  expect(hasRoomMessageOnDay(messages, "2026-12-20")).toBe(true);
  expect(hasRoomMessageOnDay(messages, "2026-12-19")).toBe(false);
  expect(mergeRoomMessagePages([{ id: "b", msgTimeMs: 200 }], [{ id: "a", msgTimeMs: 100 }, { id: "b", msgTimeMs: 200 }]).map((item) => item.id)).toEqual(["a", "b"]);
  expect(nextRoomPageCursor(100, 50)).toBe(50);
  expect(nextRoomPageCursor(100, 100)).toBe(0);
  expect(nextRoomPageCursor(100, 0)).toBe(0);

  const archiveChannel = { channelId: "9", serverId: "8" };
  const smallChannel = { channelId: "6", serverId: "5" };
  const roomChannel = { channelId: "3", serverId: "2" };
  expect(resolveRoomDateChannel({ closed: true, archive: archiveChannel, viewMode: "small", small: smallChannel, room: roomChannel })).toEqual(archiveChannel);
  expect(resolveRoomDateChannel({ closed: false, archive: null, viewMode: "small", small: smallChannel, room: roomChannel })).toEqual(smallChannel);
  expect(resolveRoomDateChannel({ closed: false, archive: null, viewMode: "room", small: null, room: roomChannel })).toEqual(roomChannel);
  expect(resolveRoomDateChannel({ closed: true, archive: null, viewMode: "room", small: null, room: roomChannel })).toBeNull();

  expect(classifyRoomDateError(new Error("Error: 系统处理异常"))).toEqual({ empty: true, message: "系统处理异常" });
  expect(classifyRoomDateError("boom")).toEqual({ empty: false, message: "boom" });
  expect(roomDateFullTime(dayStart + 20_000)).toBe("2026-12-20 00:00");

  expect(canDeleteRoomMessage({ userId: "1", msgIdClient: "c", msgTimeMs: 10 }, "1")).toBe(true);
  expect(canDeleteRoomMessage({ userId: "1", msgIdClient: " ", msgTimeMs: 10 }, "1")).toBe(false);
  expect(canDeleteRoomMessage({ userId: "1", msgIdClient: "c", msgTimeMs: 0 }, "1")).toBe(false);
  expect(canDeleteRoomMessage({ userId: "2", msgIdClient: "c", msgTimeMs: 10 }, "1")).toBe(false);
  expect(canDeleteRoomMessage({ userId: "1", msgIdClient: "c", msgTimeMs: 10 }, "")).toBe(false);

  expect(roomAlbumDownloadSummary({ downloaded: 3, skipped: 2, failed: 0 })).toEqual({ text: "已下载 3 张，过滤小图 2 张", tone: "success" });
  expect(roomAlbumDownloadSummary({ downloaded: 0, skipped: 0, failed: 1 })).toEqual({ text: "已下载 0 张，失败 1 张", tone: "warning" });
});


test("app window geometry adapts to work area, caps on large screens and only refits out-of-bounds bounds", () => {
  const preferred = { width: 1400, height: 900, minWidth: 720, minHeight: 560 };
  const area = (width: number, height: number) => ({ x: 0, y: 0, width, height });
  const small = computeWindowBounds(area(1920, 1080), preferred);
  expect(small.width).toBeLessThanOrEqual(1400);
  const large = computeWindowBounds(area(3840, 2160), preferred);
  expect(large.width).toBe(1400 * 1.2);
  expect(large.height).toBe(900 * 1.2);
  const medium = computeWindowBounds(area(1280, 720), preferred);
  expect(medium.width).toBeLessThanOrEqual(1280 - 64);
  expect(medium.height).toBeLessThanOrEqual(720);
  expect(medium.minWidth).toBeLessThanOrEqual(medium.width);
  const short = computeWindowBounds(area(2560, 700), preferred);
  expect(short.width).toBeLessThanOrEqual(Math.round(short.height * 1.7) + 1);
  expect(centerWindow(area(1920, 1080), 1400, 900)).toEqual({ x: 260, y: 90 });
  const geometry = initialMainGeometry([
    { primary: false, visibleBounds: { origin: { x: 0, y: 0 }, size: { width: 1280, height: 720 } } },
    { primary: true, visibleBounds: { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } } },
  ]);
  expect(geometry.size.width).toBeLessThanOrEqual(1440 - 64);
  expect(geometry.position.x).toBeGreaterThanOrEqual(0);

  const work = area(1920, 1080);
  const inside = { x: 100, y: 100, width: 800, height: 600 };
  expect(fitWindowToWorkArea(inside, work)).toEqual(inside);
  const outside = { x: 1800, y: 900, width: 800, height: 600 };
  expect(fitWindowToWorkArea(outside, work)).toEqual({ x: 1120, y: 480, width: 800, height: 600 });
  const huge = { x: 0, y: 0, width: 1600, height: 1000 };
  expect(fitWindowToWorkArea(huge, area(1280, 720))).toEqual({ x: 0, y: 0, width: 1280, height: 720 });

  expect(backTopVisible(undefined)).toBe(false);
  expect(backTopVisible({ top: BACK_TOP_SHOW_THRESHOLD, viewport: 800, content: 2400 })).toBe(false);
  expect(backTopVisible({ top: BACK_TOP_SHOW_THRESHOLD + 1, viewport: 800, content: 2400 })).toBe(true);
  // 内容不足一屏（可滚动余量 <= 40）即使滚动值大也不显示。
  expect(backTopVisible({ top: 500, viewport: 800, content: 840 })).toBe(false);
});

test("app shell supports shortcuts, titlebar double-click maximize, back-top and dock revisit", async () => {
  const app = await open("./App.tsx", { width: 1360, height: 860, platform: "macos" });
  expect(app.window("main").state()?.mode).toBe("normal");
  await app.press("id:app-titlebar");
  await app.press("id:app-titlebar");
  expect(app.window("main").state()?.mode).toBe("maximized");
  await app.press("id:app-titlebar");
  await app.press("id:app-titlebar");
  expect(app.window("main").state()?.mode).toBe("normal");

  await app.keyboard.press("mod+4");
  expect(app.shows("id:albums-scroll")).toBe(true);
  await app.keyboard.press("mod+5");
  expect(app.shows("members-tab-10")).toBe(true);
  await app.keyboard.press("mod+3");
  expect(app.shows("id:shows-scroll")).toBe(true);
  await app.keyboard.press("mod+,");
  expect(app.shows("id:settings-scroll")).toBe(true);
  await app.keyboard.press("ctrl+1");
  expect(app.shows("id:live-scroll")).toBe(true);

  // 输入框内不抢快捷键。
  await app.keyboard.press("mod+5");
  await app.type("id:members-search", "abc");
  expect(app.value("id:members-search")).toBe("abc");
  await app.keyboard.press("mod+4");
  expect(app.shows("id:members-search")).toBe(true);

  await app.press("nav-settings");
  await app.wait(100);
  expect(app.shows("back-top")).toBe(false);
  await app.scroll("id:settings-scroll", 700);
  await app.wait(150);
  expect(app.shows("back-top")).toBe(true);
  await app.press("back-top");
  await app.wait(200);
  expect(app.shows("back-top")).toBe(false);

  await app.scroll("id:settings-scroll", 700);
  await app.wait(150);
  expect(app.shows("back-top")).toBe(true);
  await app.keyboard.press("home");
  await app.wait(200);
  expect(app.shows("back-top")).toBe(false);

  await app.scroll("id:settings-scroll", 700);
  await app.wait(150);
  await app.keyboard.press("mod+r");
  await app.wait(200);
  expect(app.shows("back-top")).toBe(false);

  await app.scroll("id:settings-scroll", 700);
  await app.wait(150);
  expect(app.shows("back-top")).toBe(true);
  await app.press("nav-settings");
  await app.press("nav-settings");
  await app.wait(200);
  expect(app.shows("back-top")).toBe(false);
});

test("private message normalization mirrors original fields, placeholders and media whitelist", () => {
  expect(toConversation({})).toBe(null);
  const voiceConversation = toConversation({
    conversationId: "9007199254740993",
    user: { userId: "123", nickname: "成员甲", avatar: "a.jpg" },
    newestMessage: JSON.stringify({ url: "https://mp4.48.cn/voice/a.mp3", duration: "5" }),
    newestMessagetime: "1700000000000",
    noreadNum: "3",
  });
  expect(voiceConversation).toEqual({
    id: "9007199254740993",
    targetUserId: "123",
    name: "成员甲",
    avatar: "a.jpg",
    preview: "[语音消息]",
    timestamp: 1700000000000,
    unreadCount: 3,
  });
  const videoConversation = toConversation({
    conversationId: "c2",
    club: { clubId: "88", clubName: "官方号", clubAvatar: "club.png" },
    newestMessage: JSON.stringify({ url: "https://mp4.48.cn/v/clip.mp4", size: 10 }),
    newestMessagetime: 0,
    noreadNum: 0,
  });
  expect(videoConversation?.name).toBe("官方号");
  expect(videoConversation?.preview).toBe("[视频消息]");
  expect(videoConversation?.targetUserId).toBe("");
  expect(
    toConversationPage([
      null,
      {},
      { conversationId: "x" },
      {
        conversationId: "9007199254740993",
        user: { userId: "123", nickname: "成员甲", avatar: "a.jpg" },
        newestMessage: JSON.stringify({ url: "https://mp4.48.cn/voice/a.mp3", duration: "5" }),
        newestMessagetime: "1700000000000",
        noreadNum: "3",
      },
    ]),
  ).toEqual([
    { id: "x", targetUserId: "", name: "未知会话", avatar: "", preview: "", timestamp: 0, unreadCount: 0 },
    voiceConversation,
  ]);

  expect(toDirectMessage({ messageId: 0, messageType: "TEXT" })).toBe(null);
  const rawTextMessage = {
    messageId: "m1",
    messageType: "TEXT",
    user: { userId: "42", nickName: "粉丝" },
    content: { text: "你好" },
    timestamp: 100,
  };
  const textMessage = toDirectMessage(rawTextMessage);
  expect(textMessage).toEqual({
    id: "m1",
    senderId: "42",
    senderName: "粉丝",
    senderIsClub: false,
    text: "你好",
    image: "",
    timestamp: 100,
  });
  expect(toDirectMessage({ messageId: "m2", messageType: "TEXT", content: {} })?.text).toBe(
    "[消息内容不可预览]",
  );
  expect(
    toDirectMessage({
      messageId: "m3",
      messageType: "IMAGE",
      content: { image: "/images/photo.jpg" },
    })?.image,
  ).toBe("/images/photo.jpg");
  const audioMessage = toDirectMessage({
    messageId: "m4",
    messageType: "AUDIO",
    content: { text: JSON.stringify({ url: "https://mp4.48.cn/voice/a.m4a", duration: 12 }) },
  });
  expect(audioMessage?.audio).toEqual({ url: "https://mp4.48.cn/voice/a.m4a", duration: 12 });
  expect(audioMessage?.text).toBe("");
  const unplayableAudio = toDirectMessage({
    messageId: "m5",
    messageType: "AUDIO",
    content: { text: JSON.stringify({ url: "https://evil.example/a.m4a", duration: 12 }) },
  });
  expect(unplayableAudio?.audio).toBe(undefined);
  expect(unplayableAudio?.text).toBe("[语音消息不可播放]");
  const videoMessage = toDirectMessage({
    messageId: "m6",
    messageType: "VIDEO",
    content: { text: JSON.stringify({ url: "https://mp4.48.cn/v/clip.mp4" }) },
  });
  expect(videoMessage?.video?.url).toBe("https://mp4.48.cn/v/clip.mp4");
  expect(videoMessage?.text).toBe("");
  const markdownAudio = toDirectMessage({
    messageId: "m6b",
    messageType: "AUDIO",
    content: {
      text: JSON.stringify({
        url: "[语音](https://mp4.48.cn/voice/a.mp3)",
        duration: 3,
      }),
    },
  });
  expect(markdownAudio?.audio?.url).toBe("https://mp4.48.cn/voice/a.mp3");
  expect(markdownAudio?.text).toBe("");
  const flipAudio = toDirectMessage({
    messageId: "m7",
    messageType: "FLIPCARD_ANSWER",
    content: {
      answerType: "2",
      text: JSON.stringify({ url: "https://mp4.48.cn/voice/a.mp3" }),
    },
  });
  expect(flipAudio?.audio?.url).toBe("https://mp4.48.cn/voice/a.mp3");
  expect(flipAudio?.text).toBe("[翻牌回答·语音]");
  const flipVideoMissing = toDirectMessage({
    messageId: "m8",
    messageType: "FLIPCARD_ANSWER",
    content: { answerType: 3, text: "不是媒体" },
  });
  expect(flipVideoMissing?.video).toBe(undefined);
  expect(flipVideoMissing?.text).toBe("[翻牌回答·视频不可播放]");
  const flipQuestion = toDirectMessage({
    messageId: "m9",
    messageType: "FLIPCARD_QUESTION",
    content: { text: "请回答我" },
  });
  expect(flipQuestion?.text).toBe("请回答我");
  const clubMessage = toDirectMessage({
    messageId: "m10",
    messageType: "TEXT",
    club: { clubId: "88", clubName: "官方号" },
    content: { text: "公告" },
  });
  expect(clubMessage?.senderIsClub).toBe(true);
  expect(clubMessage?.senderId).toBe("88");
  expect(clubMessage?.senderName).toBe("官方号");
  expect(toDirectMessagePage([{ messageId: "0" }, rawTextMessage])).toEqual([textMessage]);
  expect(pocketSourceUrl("/x.jpg")).toBe("https://source.48.cn/x.jpg");
  expect(pocketSourceUrl("//img.48.cn/x.jpg")).toBe("https://img.48.cn/x.jpg");
  expect(pocketSourceUrl("https://example.com/x.jpg")).toBe("https://example.com/x.jpg");
});

test("private message paging, ordering and time labels follow original cursor rules", () => {
  const existing = [{ id: "a", timestamp: 3 }, { id: "b", timestamp: 2 }];
  expect(
    mergeMessagePage(existing, [{ id: "b", timestamp: 2 }, { id: "c", timestamp: 1 }], 10).map((item) => item.id),
  ).toEqual(["a", "b", "c"]);
  expect(mergeMessagePage(existing, [{ id: "z", timestamp: 9 }], 0).map((item) => item.id)).toEqual(["z"]);

  const seen = new Set<number>();
  expect(advanceMessageCursors(seen, 0, 20, 1000)).toBe(1000);
  expect(seen.has(0)).toBe(true);
  expect(advanceMessageCursors(seen, 1000, 20, 1000)).toBe(0);
  const fresh = new Set<number>();
  expect(advanceMessageCursors(fresh, 0, 0, 0)).toBe(0);

  const history = [
    { id: "new", timestamp: 300 },
    { id: "old", timestamp: 100 },
    { id: "mid", timestamp: 200 },
  ];
  expect(sortConversationHistory(history).map((item) => item.id)).toEqual(["old", "mid", "new"]);
  expect(isOutgoingMessage({ senderId: "42", senderIsClub: false }, "42")).toBe(true);
  expect(isOutgoingMessage({ senderId: "42", senderIsClub: true }, "42")).toBe(false);
  expect(isOutgoingMessage({ senderId: "", senderIsClub: false }, "")).toBe(false);

  const now = new Date(2026, 4, 10, 12, 0, 0).getTime();
  expect(conversationTimeLabel(new Date(2026, 4, 10, 9, 5, 0).getTime(), now)).toBe("09:05");
  expect(conversationTimeLabel(new Date(2026, 4, 9, 9, 5, 0).getTime(), now)).toBe("05-09");
  expect(conversationTimeLabel(0, now)).toBe("");
  expect(formatRelativeDate(new Date(2026, 4, 10, 9, 5, 0).getTime(), now)).toBe("今天 09:05");
  expect(formatRelativeDate(new Date(2026, 4, 9, 9, 5, 0).getTime(), now)).toBe("昨天 09:05");
  expect(formatRelativeDate(new Date(2026, 4, 6, 9, 5, 0).getTime(), now)).toBe("4 天前 09:05");
  expect(formatRelativeDate(new Date(2026, 3, 1, 9, 5, 0).getTime(), now)).toBe("4月1日");
  expect(formatRelativeDate(new Date(2025, 3, 1, 9, 5, 0).getTime(), now)).toBe("2025年4月1日");
  expect(formatRelativeDate(new Date(2026, 4, 11, 9, 5, 0).getTime(), now)).toBe("2026-05-11");
  expect(formatRelativeDate("", now)).toBe(null);
  expect(formatRelativeDate("abc", now)).toBe(null);
});

test("fanpai preference, cost mapping and validation mirror original composer rules", () => {
  expect(FANPAI_PREF_STORAGE_KEY).toBe("fanpai:question-pref:v1");
  expect(parseFanpaiPreference(null)).toEqual({});
  expect(parseFanpaiPreference("not json")).toEqual({});
  expect(parseFanpaiPreference("[1,2]")).toEqual({});
  expect(parseFanpaiPreference(JSON.stringify({ answerType: "2", type: 3 }))).toEqual({ answerType: 2, type: 3 });
  expect(parseFanpaiPreference(JSON.stringify({ answerType: 9, type: "2" }))).toEqual({ type: 2 });
  expect(parseFanpaiPreference(JSON.stringify({ answerType: {}, type: null }))).toEqual({});
  expect(serializeFanpaiPreference({ answerType: 2, type: 3 })).toBe('{"answerType":2,"type":3}');

  const costs = [
    { answerType: 1, baseCost: 100, normalCost: 200, privateCost: 500, anonymityCost: 900, status: 1 },
    { answerType: 3, baseCost: 100, normalCost: 300, privateCost: 600, anonymityCost: 1200, status: 1 },
    { answerType: 9, baseCost: 1, normalCost: 1, privateCost: 1, anonymityCost: 1, status: 1 },
  ];
  expect(fanpaiAvailableAnswers(costs)).toEqual([
    { value: 1, label: "文字" },
    { value: 3, label: "视频" },
  ]);
  expect(fanpaiMinimum(costs, 1, 1)).toBe(200);
  expect(fanpaiMinimum(costs, 1, 2)).toBe(500);
  expect(fanpaiMinimum(costs, 1, 3)).toBe(900);
  expect(fanpaiMinimum(costs, 2, 1)).toBe(0);
  expect(fanpaiInitialChoice(costs, { answerType: 2, type: 3 })).toEqual({ answerType: 1, type: 3, cost: 900 });
  expect(fanpaiInitialChoice(costs, { answerType: 3, type: 2 })).toEqual({ answerType: 3, type: 2, cost: 600 });
  expect(fanpaiInitialChoice(costs, {})).toEqual({ answerType: 1, type: 1, cost: 200 });

  expect(fanpaiClientError({ content: " ", answerType: 1, type: 1, cost: 200 }, 200)).toBe("内容不能为空");
  expect(fanpaiClientError({ content: "字".repeat(201), answerType: 1, type: 1, cost: 200 }, 200)).toBe("不能超过200字");
  expect(fanpaiClientError({ content: "问题", answerType: 1, type: 1, cost: 0 }, 200)).toBe("请输入鸡腿");
  expect(fanpaiClientError({ content: "问题", answerType: 1, type: 1, cost: 100 }, 200)).toBe("低于设定鸡腿数（最低 200）");
  expect(fanpaiClientError({ content: "问题", answerType: 1, type: 1, cost: 200 }, 200)).toBe(null);
  expect(fanpaiConfirmMessage({ memberName: "成员甲", content: "问题", answerType: 1, type: 1, cost: 200 })).toBe(
    "以公开方式向成员甲提问需要 200 个鸡腿，回答形式为文字。",
  );
  expect(fanpaiConfirmMessage({ memberName: "", content: "问题", answerType: 3, type: 3, cost: 1200 })).toBe(
    "以匿名方式向该成员提问需要 1200 个鸡腿，回答形式为视频。",
  );
  expect(fanpaiDialogHeight(600, true)).toBe(520);
  expect(fanpaiDialogHeight(860, true)).toBe(560);
  expect(fanpaiDialogHeight(860, false)).toBe(288);
  expect(fanpaiDialogHeight(320, true)).toBe(320);
  expect(fanpaiDialogHeight(320, false)).toBe(288);
});

test("followed member rail builds ordered entries and collapses inactive members like original", () => {
  const activeMember: MemberRecord = {
    userId: 10, name: "现役甲", stageName: "甲", pinyin: "xian yi jia", abbr: "xyj",
    avatarUrl: "https://source.48.cn/a.jpg", group: "SNH48", team: "Team SII", groupId: 10, teamId: 1,
    status: 1, teamColor: "#8FD3F6", teamBadge: "", birthday: "05-01", height: "", bloodType: "",
    constellation: "", birthplace: "", joinTime: "", specialty: "", hobbies: "", wbName: "", wbUid: "",
    periodName: "", photos: [], followed: true, blocked: false, sid: "1", ranking: "", company: "",
    experience: "", catchPhrase: "", officialMatched: true,
  };
  const honoraryMember: MemberRecord = {
    ...activeMember, userId: 11, name: "毕业乙", status: 1, team: "荣誉毕业生", followed: true,
  };
  const unfollowed: MemberRecord = { ...activeMember, userId: 12, name: "未关注丙", followed: false };
  const entries = buildFollowedMemberEntries(
    [11, 10, 999],
    [activeMember, honoraryMember, unfollowed],
    [{ userId: 999, name: "官方号", avatarUrl: "https://source.48.cn/official.png", followed: true, blocked: false }],
  );
  expect(entries.map((entry) => [entry.userId, entry.name, entry.active, entry.statusLabel])).toEqual([
    ["11", "毕业乙", false, "荣誉毕业生"],
    ["10", "现役甲", true, "在团"],
    ["999", "官方号", true, ""],
  ]);
  expect(entries[0].color).toBe("#8FD3F6");
  expect(entries[2].color).toBe("");
  const collapsed = layoutFollowedRail(entries, null, false);
  expect(collapsed.collapsible).toBe(true);
  expect(collapsed.items.map((item) => item.member.userId)).toEqual(["10", "999"]);
  const pinned = layoutFollowedRail(entries, "11", false);
  expect(pinned.items.map((item) => item.member.userId)).toEqual(["10", "999", "11"]);
  expect(pinned.items[2].divider).toBe(true);
  const expanded = layoutFollowedRail(entries, "11", true);
  expect(expanded.items.map((item) => item.member.userId)).toEqual(["10", "999", "11"]);
  expect(expanded.collapsible).toBe(true);
  expect(followedRailLabel(entries[1], null)).toBe("只看 现役甲 的回放（在团）");
  expect(followedRailLabel(entries[0], "11")).toBe("取消筛选：毕业乙");
  expect(followedRailLabel(entries[2], null)).toBe("只看 官方号 的回放");
});


test("umami analytics helper keeps native hostname, payload shape and low-cardinality buckets", () => {
  expect(UMAMI_WEBSITE_ID).toBe("fb9582f4-983a-46ef-87a8-8e7393766bb5");
  expect(REPORT_HOSTNAME).toBe("Desktop48.native");
  expect(sanitizePagePath("/lives/playbacks?member=123&kind=video&star=abc")).toBe("/lives/playbacks?kind=video");
  expect(sanitizePagePath("/lives?foo=bar")).toBe("/lives");
  expect(sanitizePagePath("/lives")).toBe("/lives");

  expect(countBucket(Number.NaN)).toBe("0");
  expect(countBucket(Number.POSITIVE_INFINITY)).toBe("0");
  expect(countBucket(0)).toBe("0");
  expect(countBucket(-1)).toBe("0");
  expect(countBucket(1)).toBe("1");
  expect(countBucket(2)).toBe("2-5");
  expect(countBucket(5)).toBe("2-5");
  expect(countBucket(6)).toBe("6-20");
  expect(countBucket(20)).toBe("6-20");
  expect(countBucket(21)).toBe("20+");

  expect(durationBucket(0)).toBe("<1m");
  expect(durationBucket(59.9)).toBe("<1m");
  expect(durationBucket(60)).toBe("1-5m");
  expect(durationBucket(300)).toBe("5-15m");
  expect(durationBucket(900)).toBe("15m+");

  const meta = { language: "zh-CN", title: "Desktop48 Native", screen: "1280x800" };
  expect(buildUmamiBody({
    url: "/#/float",
    referrer: "",
    name: "live:play",
    data: { starName: "成员甲", media: "video" },
  }, meta)).toEqual({
    type: "event",
    payload: {
      website: UMAMI_WEBSITE_ID,
      screen: "1280x800",
      language: "zh-CN",
      title: "Desktop48 Native",
      hostname: "Desktop48.native",
      url: "/#/float",
      referrer: "",
      name: "live:play",
      data: { starName: "成员甲", media: "video" },
    },
  });
  const page = buildUmamiBody({ url: "/#/lives", referrer: "/#/members" }, meta);
  expect(page.type).toBe("event");
  expect(page.payload.name).toBeUndefined();
  expect(page.payload.data).toBeUndefined();
  expect(page.payload.referrer).toBe("/#/members");
});

test("room enter analytics reports each room once per local day", () => {
  resetRoomEnterTrackerForTest();
  const day1 = new Date(2026, 11, 20, 10, 0, 0);
  const day2 = new Date(2026, 11, 21, 0, 1, 0);
  expect(shouldTrackRoomEnter(10, "成员甲", day1)).toBe(true);
  expect(shouldTrackRoomEnter(11, "成员甲", day1)).toBe(false);
  expect(shouldTrackRoomEnter(12, "", day1)).toBe(true);
  expect(shouldTrackRoomEnter(12, "", day1)).toBe(false);
  expect(shouldTrackRoomEnter(10, "成员甲", day2)).toBe(true);
  expect(shouldTrackRoomEnter(10, "成员甲", day2)).toBe(false);
});


test("web share messages expose http(s) links and copy targets", () => {
  expect(webShareTitle("[分享] 新歌预告")).toBe("新歌预告");
  expect(webShareTitle("[分享] ")).toBe("");
  const targets = roomCopyTargets({
    kind: "share",
    text: "[分享] 新歌预告",
    shareUrl: "https://h5.48.cn/page?id=1",
  });
  expect(targets).toEqual([{ key: "share", label: "复制网页链接", text: "https://h5.48.cn/page?id=1" }]);
  expect(roomCopyTargets({ kind: "share", text: "[分享] 无链接" })).toEqual([]);
});

test("live announcement and cohost messages normalize from chat packets", () => {
  const base = {
    kind: "custom",
    uuid: "u1",
    msgType: 100,
    attach: "",
    custom: JSON.stringify({
      messageType: "LIVE_ANNOUNCE",
      text: "今晚八点开播",
    }),
    text: "",
    fromNick: "主播",
    fromAvatar: "",
    from: "1",
    time: 1700000000000,
  };
  const announcement = normalizeLiveChatMessage(base as never, "123");
  expect(announcement?.announcement?.text).toBe("今晚八点开播");
  expect(announcement?.announcement?.time).toBe(1700000000000);
  const cleared = normalizeLiveChatMessage({
    ...base,
    uuid: "u2",
    custom: JSON.stringify({ messageType: "LIVE_ANNOUNCE", text: "  " }),
    time: 1700000001000,
  } as never, "123");
  expect(cleared?.announcement?.text).toBe("");

  const cohost = normalizeLiveChatMessage({
    ...base,
    uuid: "u3",
    custom: JSON.stringify({
      messageType: "MICROPHONE_CONNECTION_SCORE",
      multiMicUserInfoList: [
        { userId: 11, nickname: "甲", score: 10 },
        { userId: 12, nickname: "乙", score: 30 },
      ],
    }),
  } as never, "123");
  expect(cohost?.kind).toBe("cohost");
  expect(cohost?.cohostUsers?.map((user) => user.userName)).toEqual(["乙", "甲"]);
  expect(extractCohostUsers({ multiMicUserInfoList: [{ userId: 1, nickname: "丙", score: "9" }] })[0]?.score).toBe(9);
});

test("room alert summaries and closed room tabs match upstream room rules", () => {
  expect(LIVE_STATUS_POLL_MS).toBe(180000);
  expect(roomAlertSummary(undefined)).toBe("");
  expect(roomAlertSummary({ room: false, small: false, live: false })).toBe("");
  expect(roomAlertSummary({ room: true, live: false })).toBe("已开启大房间消息通知");
  expect(roomAlertSummary({ room: true, small: true, live: true })).toBe("已开启大房间消息、小房间消息、开播通知");

  const tabs = buildRoomTabs({
    roomName: "大房间",
    roomIcon: "",
    bigUnread: 2,
    roomClosed: true,
    small: { name: "加密小房间", icon: "", unread: 0, locked: false, closed: true },
  });
  expect(tabs[0]?.closed).toBe(true);
  expect(tabs[1]?.closed).toBe(true);
});

test("pocket chat normalization extracts decorations, entry banners, fullscreen gift effects and snowflake IDs", () => {
  expect(livePocketSourceUrl("/mediasource/badge/a.png")).toBe("https://source.48.cn/mediasource/badge/a.png");
  expect(livePocketSourceUrl("https://source.48.cn//mediasource/a.zip")).toBe("https://source.48.cn/mediasource/a.zip");
  expect(resolveBubbleSkinUrl("mediasource/skin.zip")).toBe("https://source.48.cn/mediasource/skin.zip");
  expect(resolveGiftEffectUrl("/gift/effect.zip")).toBe("https://source.48.cn/gift/effect.zip");

  // 19 位雪花 ID 在 JSON 字符串中不被精度截断，普通弹幕带 liveIntoPrompt* 也不误判为进场横幅
  const rawBarrage = {
    kind: "custom",
    uuid: "m-barrage",
    msgType: 100,
    attach: "",
    custom: "",
    text: "",
    fromNick: "",
    fromAvatar: "",
    from: "",
    time: 1700000002000,
    rawJson: `{"uuid":"m-barrage","type":"custom","custom":"{\\"messageType\\":\\"BARRAGE_NORMAL\\",\\"sourceId\\":\\"999\\",\\"liveId\\":\\"888\\",\\"text\\":\\"晚上好\\",\\"liveBubbleId\\":1987654321098765432,\\"liveBubbleAndroidUrl\\":\\"/skin/android.zip\\",\\"liveBubbleIosUrl\\":\\"/skin/ios.zip\\",\\"liveIntoPromptDescribe\\":\\"不应触发进场\\",\\"inTop\\":true,\\"liveRank\\":1,\\"specialBadge\\":[\\"/sp.png\\"],\\"monthCardBadge\\":{\\"setText\\":\\"小偶像\\",\\"level\\":18,\\"img\\":\\"/fan.png\\",\\"levelColor\\":\\"7A6AE4\\",\\"textColor\\":\\"ffffff\\"},\\"user\\":{\\"userId\\":42,\\"nickName\\":\\"聚聚\\",\\"level\\":25,\\"userAvatar\\":\\"/av.jpg\\",\\"pfUrl\\":\\"/frame.png\\",\\"vip\\":true,\\"badge\\":[\\"/b1.png\\"],\\"seineBadge\\":[\\"/b1.png\\",\\"/b2.png\\"]}}"}`,
  };
  const barrage = normalizeLiveChatMessage(rawBarrage as never, "999");
  expect(barrage?.kind).toBe("barrage");
  expect(barrage?.entry).toBeUndefined();
  expect(barrage?.decorations?.bubble?.id).toBe("1987654321098765432");
  expect(barrage?.decorations?.liveRank).toBe(1);
  expect(barrage?.decorations?.fanBadge?.level).toBe(18);
  expect(barrage?.decorations?.avatarFrame).toBe("/frame.png");

  // VIP 进场横幅（缺文案兜底「进入了房间」）
  const vipEnter = normalizePocketChatMessage({
    uuid: "m-enter",
    type: "custom",
    custom: JSON.stringify({
      messageType: "EVENT_VIP_ENTER",
      liveIntoPromptId: "1888888888888888888",
      liveIntoPromptIosUrl: "/entry/vip.zip",
      liveIntoPromptNameTextColor: "#FFE3AC",
      liveIntoPromptDescribeTextColor: "ffffff",
      user: { userId: 7, nickName: "榜一大哥", level: 30, userAvatar: "/u7.png" },
    }),
  });
  expect(vipEnter?.kind).toBe("system");
  expect(vipEnter?.text).toBe("进入了房间");
  expect(vipEnter?.entry).toEqual({
    id: "1888888888888888888",
    iosUrl: "/entry/vip.zip",
    nameColor: "#FFE3AC",
    describeColor: "ffffff",
  });

  // 全屏礼物特效 PRESENT_FULLSCREEN_TWO
  const gift = normalizePocketChatMessage({
    uuid: "m-gift",
    type: "custom",
    custom: JSON.stringify({
      messageType: "PRESENT_FULLSCREEN_TWO",
      user: { userId: 8, nickName: "送礼人", level: 12 },
      giftInfo: {
        giftName: "心锁",
        giftNum: 1,
        picPath: "/gift/icon.png",
        zipPath: "/gift/heartlock.zip",
        zipMd5: "abc123",
        playTime: 7,
        acceptUser: { starName: "小偶像" },
      },
    }),
  });
  expect(gift?.kind).toBe("gift");
  expect(gift?.giftEffect).toEqual({
    giftName: "心锁",
    num: 1,
    icon: "/gift/icon.png",
    zipPath: "/gift/heartlock.zip",
    zipMd5: "abc123",
    playTime: 7,
    acceptName: "小偶像",
  });

  // BARRAGE_NOTIFY 富文本剥离 HTML 并清空重复昵称
  const notify = normalizePocketChatMessage({
    uuid: "m-notify",
    type: "custom",
    custom: JSON.stringify({
      messageType: "BARRAGE_NOTIFY_2023",
      text: "<div><span>恭喜</span>&nbsp;<b>聚聚</b>&amp;主播</div>",
      user: { userId: 9, nickName: "聚聚" },
    }),
  });
  expect(notify?.kind).toBe("system");
  expect(notify?.nick).toBe("");
  expect(notify?.text).toBe("恭喜 聚聚&主播");
});

test("danmaku badge plan deduplicates dual-client badges and bubble skin style handles 9-patch slices", async () => {
  expect(MAX_SPECIAL_BADGES).toBe(1);
  expect(MAX_GENERIC_BADGES).toBe(2);
  expect(MAX_BIG_BADGES).toBe(2);
  expect(normalizeDanmakuColor("7A6AE4", "#000000")).toBe("#7A6AE4");
  expect(normalizeDanmakuColor("#fff", "#000000")).toBe("#fff");
  expect(normalizeDanmakuColor("javascript:alert(1)", "#123456")).toBe("#123456");

  // 同时存在 monthCardBadge 与 nameplateList(cat2) 时优先 monthCardBadge，通用徽章收窄到 1 枚；普通弹幕 showSpecial=false 屏蔽专属徽章
  const decorations = {
    badges: ["/g1.png", "/g2.png"],
    seineBadges: ["/g1.png", "/g3.png"],
    specialBadges: ["/sp1.png"],
    fanBadge: { text: "偶像", level: 20, img: "/fan.png", levelColor: "7A6AE4", textColor: "ffffff" },
    nameplates: [
      { starId: "1", text: "偶像", level: 20, img: "/cat2.png", categoryId: 2 },
      { starId: "1", text: "专属", level: 0, img: "/cat1.png", categoryId: 1 },
    ],
    inTop: true,
    liveRank: 2,
  };
  const plainBarragePlan = resolveDanmakuBadgePlan(decorations, { showSpecial: false });
  expect(plainBarragePlan?.rankLabel).toBe("榜2");
  expect(plainBarragePlan?.fanBadge?.text).toBe("偶像");
  expect(plainBarragePlan?.nameplate).toBeUndefined();
  expect(plainBarragePlan?.imageBadges).toEqual([{ url: "/g1.png", kind: "generic" }]);

  const giftPlan = resolveDanmakuBadgePlan(decorations, { showSpecial: true });
  expect(giftPlan?.imageBadges).toEqual([
    { url: "/sp1.png", kind: "special" },
    { url: "/g1.png", kind: "generic" },
  ]);

  // 缺失 monthCardBadge 与 specialBadge 时回落到 nameplateList(cat2 + cat1)
  const fallbackPlan = resolveDanmakuBadgePlan({
    badges: ["/g1.png", "/g2.png"],
    seineBadges: [],
    specialBadges: [],
    nameplates: [
      { starId: "1", text: "名牌等级", level: 9, img: "/cat2.png", categoryId: 2 },
      { starId: "1", text: "图片名牌", level: 0, img: "/cat1.png", categoryId: 1 },
    ],
  });
  expect(fallbackPlan?.nameplate?.categoryId).toBe(2);
  expect(fallbackPlan?.imageBadges).toEqual([
    { url: "/cat1.png", kind: "special" },
    { url: "/g1.png", kind: "generic" },
  ]);

  // 9-patch 气泡皮肤样式（含切片超图片尺寸时的中心防塌陷收敛）
  expect(buildDanmakuBubbleSkinStyle({ isDefault: true, scale: 2 } as never)).toBeUndefined();
  const slicedStyle = buildDanmakuBubbleSkinStyle({
    isDefault: false,
    image: "data:image/png;base64,AAAA",
    imageSize: { width: 100, height: 40 },
    minSize: { width: 40, height: 24 },
    insets: { top: 6, right: 16, bottom: 6, left: 18 },
    slice: { top: 24, right: 30, bottom: 24, left: 30 },
    scale: 2,
    textColor: "FFE3AC",
    nickColor: "#ffffff",
  }, { insetScale: 0.85, horizontalPaddingScale: 0.7, minHorizontalPadding: 8, minVerticalPadding: 4 });
  expect(slicedStyle?.["--dm-skin-text"]).toBe("#FFE3AC");
  expect(slicedStyle?.borderImageSlice).toBe("19 30 19 30 fill");
  expect(slicedStyle?.borderImageRepeat).toBe("stretch");

  // 皮肤缓存：Android 包失败后自动回退 iOS 包
  const requested: string[] = [];
  const store = createBubbleSkinStore(async (url) => {
    requested.push(url);
    if (url.endsWith("android.zip")) return null;
    return {
      isDefault: false,
      image: "data:image/png;base64,BBBB",
      scale: 2,
    } as never;
  });
  store.ensure("/skin/android.zip", "/skin/ios.zip");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(requested).toEqual([
    "https://source.48.cn/skin/android.zip",
    "https://source.48.cn/skin/ios.zip",
  ]);
  expect(store.resolveForItem({
    decorations: {
      badges: [],
      seineBadges: [],
      specialBadges: [],
      nameplates: [],
      bubble: { id: "1", androidUrl: "/skin/android.zip", iosUrl: "/skin/ios.zip" },
    },
  })?.skin.image).toBe("data:image/png;base64,BBBB");
});

test("persistent danmaku stream, expanded window helpers and PAG effect queues preserve bounds and ordering", async () => {
  expect(LIVE_DANMAKU_MAX_ITEMS).toBe(200);
  expect(LIVE_DANMAKU_HARD_MAX_ITEMS).toBe(500);
  expect(LIVE_DANMAKU_HISTORY_MAX_ITEMS).toBe(3000);

  let canTrim = false;
  const entries = Array.from({ length: 260 }, (_, idx) => ({
    seconds: idx + 1,
    username: `u${idx}`,
    content: `msg-${idx}`,
  }));
  const vod = createVodDanmakuOverlay({ getEntries: () => entries, canTrim: () => canTrim });
  expect(vod.advanceTo(250)).toHaveLength(250);
  canTrim = true;
  expect(vod.trim()).toHaveLength(200);
  expect(vod.seekTo(10).map((item) => item.seconds)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  expect(resolveDanmakuAnchorIndex(entries, 5.5)).toBe(4);
  expect(computeVodProgressAnchorIndex(entries, 5.5, "")).toBe(4);
  expect(computeVodProgressAnchorIndex(entries, 5.5, "msg")).toBe(-1);
  expect(estimateDanmakuRowHeight({ username: "甲", content: "短句" })).toBe(28);
  expect(filterExpandedDanmakuEntries(entries, "MSG-259")).toHaveLength(1);

  let liveTrim = false;
  const live = createLiveDanmakuOverlay({ canTrim: () => liveTrim });
  for (let i = 0; i < 240; i++) {
    live.push(`text-${i}`, `user-${i}`, 0);
  }
  live.tick(0);
  expect(live.getItems()).toHaveLength(240);
  expect(live.getHistory()).toHaveLength(240);
  liveTrim = true;
  expect(live.trim()).toHaveLength(200);
  expect(live.getHistory()).toHaveLength(240);

  // 礼物特效队列：串行 FIFO、超 maxQueue 淘汰最旧、失败自动跳过
  const played: string[] = [];
  const stopped: string[] = [];
  const queue = createGiftEffectQueue({
    maxQueue: 2,
    requestAsset: async (eff) => {
      if (eff.giftName === "bad") throw new Error("download failed");
      return { pagUrl: `http://127.0.0.1:9/pag/${eff.giftName}.pag`, playTime: 0.01, giftName: eff.giftName };
    },
    startPlayback: async (eff) => {
      played.push(eff.giftName);
      return { stop: () => stopped.push(eff.giftName) };
    },
  });
  queue.enqueue({ giftName: "bad", num: 1, icon: "", zipPath: "/bad.zip", playTime: 1, acceptName: "" });
  queue.enqueue({ giftName: "g1", num: 1, icon: "", zipPath: "/1.zip", playTime: 1, acceptName: "" });
  queue.enqueue({ giftName: "g2", num: 1, icon: "", zipPath: "/2.zip", playTime: 1, acceptName: "" });
  queue.enqueue({ giftName: "g3", num: 1, icon: "", zipPath: "/3.zip", playTime: 1, acceptName: "" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(played[0]).toBe("g2");
  queue.clear();
  queue.dispose();
  expect(stopped).toContain("g2");

  // 进场特效队列：无特效 URL 不入队，clear 立即停止
  const entryPlayed: string[] = [];
  const entryQueue = createEntryEffectQueue({
    defaultDurationMs: 20,
    exitTransitionMs: 5,
    requestPagUrl: async () => "http://127.0.0.1:9/pag/entry.pag",
    startPlayback: async (ev) => {
      entryPlayed.push(ev.nick);
      return { durationMs: 20, stop: () => {} };
    },
  });
  entryQueue.enqueue({ nick: "无特效", text: "进入了房间", entry: {} });
  entryQueue.enqueue({ nick: "VIP", text: "进入了房间", entry: { iosUrl: "/vip.zip" } });
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(entryPlayed).toEqual(["VIP"]);
  entryQueue.dispose();

  // 协议与播放器孤岛：支持 danmaku-prefill、常驻直播弹幕流与 libpag 特效层
  expect(parsePlayerMessage(JSON.stringify({ kind: "danmaku-prefill", text: "  +1  " }))).toEqual({
    ok: true,
    message: { kind: "danmaku-prefill", text: "+1" },
  });
  expect(parsePlayerMessage(JSON.stringify({ kind: "danmaku-prefill", text: "   " }))).toEqual({
    ok: false,
    error: "invalid",
  });
  const liveHtml = buildLivePlayerHtml("http://127.0.0.1/live.flv", "测试直播", "", 1, [], 5000, false, {
    chatroom: true,
    danmakuShowBadges: true,
    danmakuShowSkins: true,
  });
  expect(liveHtml).toContain('id="liveDanmaku"');
  expect(liveHtml).toContain('id="entryEffect"');
  expect(liveHtml).toContain('id="giftEffect"');
  expect(liveHtml).toContain("libpag-4.5.106.wasm");
  expect(liveHtml).toContain("window.__pushLiveDanmaku=function");
  expect(liveHtml).toContain("window.__playGiftPag=function");
  expect(liveHtml).toContain("window.__playEntryBanner=function");
});

test("remote config parses safely, checks expiry, and fails open", () => {
  expect(resolveMediaConfig(null)).toEqual({
    visible: true,
    reason: "",
    tabs: { albums: true, videos: true, site: true },
  });
  expect(parseRemoteConfig({ version: 2, entries: {} })).toBeNull();
  expect(parseRemoteConfig({ version: 1, expiresAt: "bad-date" })).toBeNull();
  expect(parseRemoteConfig({ version: 1, entries: { media: { visible: "no" } } })).toBeNull();

  const parsed = parseRemoteConfig({
    version: 1,
    expiresAt: 10_000,
    unknownTop: "ignored",
    entries: {
      unknownEntry: true,
      media: {
        visible: true,
        reason: "  维护中  ",
        tabs: { videos: false, extraTab: false },
      },
    },
  });
  expect(parsed).toEqual({
    version: 1,
    expiresAt: 10_000,
    entries: {
      media: { visible: true, reason: "维护中", tabs: { albums: true, videos: false, site: true } },
    },
  });
  expect(resolveMediaConfig({ config: parsed, fetchedAt: 1_000 }, 5_000)).toEqual({
    visible: true,
    reason: "维护中",
    tabs: { albums: true, videos: false, site: true },
  });
  // 过期或无 fetchedAt 时回退全开
  expect(isRemoteConfigExpired(parsed!, 1_000, 10_000)).toBe(true);
  expect(resolveMediaConfig({ config: parsed, fetchedAt: 1_000 }, 10_000).tabs.videos).toBe(true);
  expect(isRemoteConfigExpired(defaultRemoteConfig(), 1_000, 1_000 + REMOTE_CONFIG_MAX_STALE_MS)).toBe(true);
  expect(isRemoteConfigExpired(defaultRemoteConfig(), 0, 1_000)).toBe(true);
});

test("domain circuit breaker trips after threshold, backs off half-open, and resets on success", () => {
  resetCircuitBreaker();
  const url = "https://pocketapi.48.cn/live/api/v1/live/getLiveList";
  const other = "https://api.snh48.com/video/list";
  const t0 = 1_000_000;
  for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD - 1; i++) {
    reportCircuitFailure(url, t0);
    expect(() => acquireCircuit(url, t0)).not.toThrow();
  }
  reportCircuitFailure(url, t0);
  // 已打开：目标域名拒请求，其他域名不受影响
  let tripped: unknown = null;
  try {
    acquireCircuit(url, t0 + 1000);
  } catch (err) {
    tripped = err;
  }
  expect(tripped instanceof CircuitOpenError).toBe(true);
  expect(() => acquireCircuit(other, t0 + 1000)).not.toThrow();
  // 冷却到期：仅放行一个半开探针
  acquireCircuit(url, t0 + CIRCUIT_BASE_COOLDOWN_MS);
  expect(() => acquireCircuit(url, t0 + CIRCUIT_BASE_COOLDOWN_MS + 100)).toThrow();
  // 探针失败：冷却翻倍（封顶 maxCooldown）
  reportCircuitFailure(url, t0 + CIRCUIT_BASE_COOLDOWN_MS);
  expect(() => acquireCircuit(url, t0 + CIRCUIT_BASE_COOLDOWN_MS * 2)).toThrow();
  expect(() => acquireCircuit(url, t0 + CIRCUIT_BASE_COOLDOWN_MS * 3)).not.toThrow();
  reportCircuitSuccess(url);
  expect(CIRCUIT_MAX_COOLDOWN_MS).toBe(5 * 60_000);
  resetCircuitBreaker();
});

test("media cache parsers validate snapshots and discard corrupt entries", () => {
  expect(parseCachedAlbums(null)).toBeNull();
  expect(parseCachedAlbums("not-json")).toBeNull();
  expect(parseCachedAlbums(JSON.stringify({ savedAt: 0, data: { albums: [] } }))).toBeNull();
  const albums = parseCachedAlbums(JSON.stringify({
    savedAt: 12345,
    data: { fetchedAtMs: 12345, albums: [{ sid: "a1", title: "测试专辑", songs: [] }] },
  }));
  expect(albums?.data.albums).toHaveLength(1);

  const videos = parseCachedOfficialVideos(JSON.stringify({
    savedAt: 12345,
    data: {
      next: "99",
      items: [
        { videoId: 1, ctime: 99, title: "有效" },
        { videoId: "bad", ctime: 100, title: "无效" },
      ],
    },
  }));
  expect(videos?.data.items).toHaveLength(1);
  expect(videos?.data.next).toBe("99");

  const site = parseCachedOfficialSiteVideos(JSON.stringify({
    savedAt: 12345,
    data: {
      snh: {
        gid: 1,
        groupKey: "snh",
        items: [
          { id: "10", title: "MV", image: "https://www.snh48.com/a.jpg", href: "https://www.bilibili.com/video/BV1", groupKey: "snh", gid: 1, addTime: 100, catname: "官方MV", categoryKey: "mv" },
          { id: "11", title: "坏协议", image: "", href: "javascript:alert(1)", groupKey: "snh", gid: 1, addTime: 100, catname: "官方MV", categoryKey: "mv" },
        ],
      },
    },
  }));
  expect(site?.data.snh.items).toHaveLength(1);
  expect(site?.data.snh.items[0].id).toBe("10");
});

test("official video and official site video helpers normalize URLs, types, sorting, and labels", () => {
  expect(resolveOfficialVideoUrl("/video/a.mp4")).toBe("https://mp4.48.cn/video/a.mp4");
  expect(resolveOfficialVideoUrl("//cdn.example.com/a.mp4")).toBe("https://cdn.example.com/a.mp4");
  expect(resolveOfficialVideoUrl("https://mp4.48.cn/b.mp4")).toBe("https://mp4.48.cn/b.mp4");
  expect(resolveOfficialVideoUrl("")).toBe("");
  expect(normalizeOfficialVideoTypes([{ typeId: 2, typeName: "公演" }, { typeId: 2, typeName: "重复" }])).toEqual([
    { typeId: 0, typeName: "全部" },
    { typeId: 2, typeName: "公演" },
  ]);
  expect(mergeOfficialVideoTypes([{ typeId: 0, typeName: "全部" }, { typeId: 2, typeName: "公演" }], [{ typeId: 3, typeName: "MV" }])).toEqual([
    { typeId: 0, typeName: "全部" },
    { typeId: 2, typeName: "公演" },
    { typeId: 3, typeName: "MV" },
  ]);
  expect(officialVideoGroupLabel("10")).toBe("SNH48");
  expect(officialVideoGroupColor("10")).toBe("#91cced");
  expect(officialVideoGroupColor("0")).toBe("#909399");
  expect(officialVideoTypeLabel({ typeId: 9, typeName: "" })).toBe("分类 9");
  expect(officialVideoSubtitle({ title: "同名", subTitle: "同名" })).toBe("");
  expect(officialVideoSubtitle({ title: "主标题", subTitle: "副标题" })).toBe("副标题");
  expect(formatPlayCount(15200)).toBe("1.5万");
  expect(formatPlayCount(200000000)).toBe("2亿");
  expect(formatVideoDate(new Date(2026, 11, 20).getTime())).toBe("2026-12-20");
  expect(officialVideoPage([{ ctime: 200 }, { ctime: 100 }], 2).next).toBe("100");
  expect(officialVideoPage([{ ctime: 200 }], 2).next).toBe("0");

  expect(resolveOfficialSiteImage("/images/a.jpg")).toBe("https://www.snh48.com/images/a.jpg");
  expect(officialSiteVideoCategoryKey("snh_more")).toBe("more");
  expect(officialSiteVideoCategoryKey("mv")).toBe("mv");
  expect(officialSiteVideoCategoryLabel("more")).toBe("其他");
  expect(officialSiteVideoPlatform("https://www.bilibili.com/video/BV1xx")).toBe("哔哩哔哩");
  expect(officialSiteVideoPlatform("https://v.qq.com/x/page/abc.html")).toBe("腾讯视频");
  expect(officialSiteVideoPlatform("https://t.cn/abc")).toBe("微博");
  expect(officialSiteVideoPlatform("https://example.com/v")).toBe("外部链接");
  expect(officialSiteVideoGroupLabel("snh")).toBe("SNH48");
  expect(officialSiteVideoGroupColor("bej")).toBe("#ff2471");
  expect(formatOfficialSiteVideoDate(Math.floor(new Date(2026, 11, 20).getTime() / 1000))).toBe("2026-12-20");
  const sorted = sortOfficialSiteVideos([
    { id: "1", title: "旧", image: "", href: "https://example.com", groupKey: "snh", gid: 1, addTime: 100, catname: "", categoryKey: "mv" },
    { id: "3", title: "新2", image: "", href: "https://example.com", groupKey: "snh", gid: 1, addTime: 200, catname: "", categoryKey: "mv" },
    { id: "2", title: "新1", image: "", href: "https://example.com", groupKey: "snh", gid: 1, addTime: 200, catname: "", categoryKey: "mv" },
  ]);
  expect(sorted.map((item) => item.id)).toEqual(["3", "2", "1"]);
});

test("room background resolves priority, Android hex byte order, luminance tone, and focal point", () => {
  expect(resolveRoomBackgroundValue({ userChatConfigBgImg: "default", roomBgImg: "#112233" })).toBe("");
  expect(resolveRoomBackgroundValue({ userChatConfigBgImg: "#ffffff", roomBgImg: "#000000" })).toBe("#ffffff");
  expect(resolveRoomBackground("#112233")).toEqual({ kind: "color", color: "#112233", tone: "dark" });
  expect(resolveRoomBackground("#fefefe")).toEqual({ kind: "color", color: "#fefefe", tone: "light" });
  // Android #AARRGGBB 与 #ARGB
  expect(resolveRoomBackground("#80ff0000")).toEqual({ kind: "color", color: "rgba(255,0,0,0.502)", tone: "dark" });
  expect(resolveRoomBackground("#00ff0000")).toBeNull();
  expect(resolveRoomBackground("#8fff")).toEqual({ kind: "color", color: "rgba(255,255,255,0.5333)", tone: "light" });
  expect(resolveRoomBackground("/mediasource/room/bg.jpg")).toEqual({
    kind: "image",
    url: "https://source.48.cn/mediasource/room/bg.jpg",
    tone: "dark",
  });
  expect(roomBackgroundPositionForSize(800, 1200)).toBe("center 20%");
  expect(roomBackgroundPositionForSize(1000, 1000)).toBe("center 20%");
  expect(roomBackgroundPositionForSize(1920, 1080)).toBe("center");
  expect(roomBackgroundPositionForSize(0, 0)).toBe("center");
});

test("room bubble skin builds styles, layouts, decorations, and caches with dedupe/reset", async () => {
  const skin = {
    bubbleId: "88",
    isDefault: false,
    left: {
      image: "data:image/png;base64,AAA",
      scale: 3,
      textColor: "#222222",
      nickColor: "#555555",
      insets: { top: 8, right: 10, bottom: 8, left: 14 },
      slice: { top: 10, right: 12, bottom: 10, left: 12 },
      imageSize: { width: 60, height: 48 },
      minSize: { width: 20, height: 20 },
      corners: [{ type: 1, image: "data:image/png;base64,C1", marginTop: -4, marginEnd: -6, marginBottom: 0, marginStart: 0, width: 0, height: 0, naturalWidth: 36, naturalHeight: 30 }],
      gifCorners: { topLeft: "data:image/gif;base64,G1" },
      gifCornerSizes: { topLeft: { width: 45, height: 45 } },
      gifMargins: { topLeft: [-3, -5, 0, 0] },
    },
  };
  expect(getRoomBubbleSide(skin, "right")?.image).toBe("data:image/png;base64,AAA");
  expect(getRoomBubbleSide({ bubbleId: "1", isDefault: true }, "left")).toBeUndefined();

  const style = buildRoomBubbleSkinStyle(skin, "left", { fontScale: 1.25 });
  expect(style?.["--room-skin-text"]).toBe("#222222");
  expect(style?.backgroundColor).toBe("transparent");
  expect(style?.borderRadius).toBe("0");

  const layout = resolveRoomBubbleLayout(skin, "left", { fontScale: 1.5 });
  expect(layout?.paddingLeft).toBe(21);
  expect(layout?.paddingRight).toBe(18);
  expect(layout?.paddingTop).toBe(12);
  expect(layout?.slice).toEqual({ top: 10, right: 12, bottom: 10, left: 12 });

  const decos = buildRoomBubbleDecorations(skin, "left");
  expect(decos).toEqual([
    { key: "corner-1-0", image: "data:image/png;base64,C1", top: -4, right: -6, width: 12, height: 10 },
    { key: "gif-topLeft", image: "data:image/gif;base64,G1", top: -5, left: -3, width: 15, height: 15 },
  ]);

  let calls = 0;
  const bubbleStore = createRoomBubbleSkinStore(async (id) => {
    calls += 1;
    return id === "88" ? skin : null;
  });
  bubbleStore.ensure("88");
  bubbleStore.ensure("88");
  bubbleStore.ensure("0");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toBe(1);
  expect(bubbleStore.get("88")?.bubbleId).toBe("88");
  bubbleStore.ensure("999");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toBe(2);
  bubbleStore.ensure("999");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toBe(2);
  bubbleStore.reset();
  expect(bubbleStore.get("88")).toBeNull();
});
