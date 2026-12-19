import { Image, List, Scroll, Storage, Text, View, effect, signal, windowSize, type ListRef, type ScrollRef, type Signal } from "nsh";
import { Input } from "nsh/base";
import { Button } from "../../shared/ui/button";
import type { Snapshot } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { dockReserve, gridColumnCount } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, resetPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import { MemberDetailModal } from "./MemberDetailModal";
import { toggleMemberBlockForProfile, toggleMemberFollowForProfile } from "./member-profile-actions";
import { showToast } from "../../shared/ui/toast";
import { trackEvent } from "../../shared/lib/umami";
import { UI_ICONS } from "../../shared/ui/icons";
import { FloatingRefreshButton } from "../../shared/ui/refresh-button";
import { MOTION_OPACITY, MOTION_SURFACE, MOTION_TRANSFORM } from "../../shared/ui/chrome";
import {
  MEMBER_SORT_OPTIONS,
  MEMBER_STATS_SCOPES,
  MEMBER_STATS_STATUS_OPTIONS,
  MEMBER_STATUS_ACTIVE,
  MEMBER_TABS,
  MEMBER_TAB_LIBRARY,
  MEMBER_TAB_STATS,
  birthdayEntryCountdown,
  birthdayNextEntry,
  birthdayTodayEntries,
  buildMemberSections,
  excludeMembers,
  filterStatsMembers,
  memberBirthMonthDistribution,
  memberCountText,
  memberDistribution,
  memberFluidStep,
  memberGroupKey,
  memberHeightRanking,
  memberInitial,
  memberIsHonorary,
  memberMatchesTab,
  memberPinyinLine,
  memberSearchPlaceHolder,
  memberSearchSegments,
  memberStatsOverview,
  memberTeamAccent,
  memberToolbarTop,
  memberTopReserve,
  monthBirthdayEntries,
  mixHexColor,
  normalizeHexColor,
  readableInk,
  rgbaColor,
  type MemberBirthdayEntry,
  type MemberDistributionItem,
  type MemberRecord,
  type MemberSectionData,
  type MemberSortKey,
  type MemberStatsStatus,
} from "./member-view";

function fluidValue(height: number, min: number, max: number): number {
  return min + (max - min) * Math.min(1.4, memberFluidStep(height));
}

function spacePageX(width: number): number {
  return Math.min(32, Math.max(12, width * 0.01));
}

function memberFloatTopHeight(): number {
  return 10 + 2 * memberFluidStep(windowSize().height);
}

function chunkRows<T>(items: readonly T[], size: number): T[][] {
  const width = Math.max(1, size);
  const rows: T[][] = [];
  for (let index = 0; index < items.length; index += width) rows.push(items.slice(index, index + width));
  return rows;
}

function heightBucket(raw: string): string {
  const height = Number.parseFloat(raw);
  if (!Number.isFinite(height) || height <= 0) return "未填写";
  if (height < 155) return "<155 cm";
  if (height < 160) return "155–159 cm";
  if (height < 165) return "160–164 cm";
  if (height < 170) return "165–169 cm";
  if (height < 175) return "170–174 cm";
  return "175 cm 及以上";
}

function joinYear(raw: string): string {
  const matched = /(\d{4})/.exec(raw || "");
  return matched ? matched[1] : "未填写";
}


function MemberStatBars(props: { title: string; items: MemberDistributionItem[]; accent: string }) {
  const maxCount = () => Math.max(1, ...props.items.map((item) => item.count));
  return (
    <View style={{ flex: 1, minWidth: 260, padding: 14, gap: 10, borderRadius: 14, backgroundColor: "rgba(255,255,255,0.78)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)" }}>
      <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#433d57" }}>{props.title}</Text>
      <If when={props.items.length === 0}>
        <Text style={{ fontSize: 11.5, color: "#8e87a3" }}>暂无数据</Text>
      </If>
      {props.items.map((item) => (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ flex: 1, fontSize: 11.5, color: "#433d57", overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>{item.label}</Text>
            <Text style={{ fontSize: 11, fontVariant: ["tabular-nums"], color: "#68617c" }}>{String(item.count)}</Text>
          </View>
          <View style={{ height: 6, borderRadius: 999, backgroundColor: "#f1eff9", overflow: "hidden" }}>
            <View style={{ height: 6, borderRadius: 999, width: `${Math.max(3, Math.round((item.count / maxCount()) * 100))}%`, backgroundColor: normalizeHexColor(props.accent), opacity: 0.82 }} />
          </View>
        </View>
      ))}
    </View>
  );
}

function MemberStatTile(props: { label: string; value: string; unit?: string; accent: string }) {
  return (
    <View style={{ flex: 1, minWidth: 112, paddingLeft: 13, paddingRight: 13, paddingTop: 11, paddingBottom: 10, gap: 3, borderRadius: 14, backgroundColor: rgbaColor(props.accent, 0.08), borderWidth: 1, borderColor: rgbaColor(props.accent, 0.16) }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 3 }}>
        <Text style={{ fontSize: 23, fontWeight: 700, lineHeight: 26, fontVariant: ["tabular-nums"], color: mixHexColor(props.accent, "#1f1b2e", 0.38) }}>{props.value}</Text>
        <If when={props.unit !== undefined && props.unit !== ""}>
          <Text style={{ fontSize: 10.5, color: "#68617c" }}>{props.unit}</Text>
        </If>
      </View>
      <Text style={{ fontSize: 11, color: "#68617c" }}>{props.label}</Text>
    </View>
  );
}

export function MemberLibrary(props: {
  store: AppStore;
  focusUserId?: Signal<number | null>;
  onOpenPlaybacks?: (userId?: number) => void;
  onOpenRoom?: (userId: number) => void;
}) {
  const snapshot = () => props.store.snapshot();
  const initial = snapshot();
  const initialTab =
    MEMBER_TABS.find(
      (item) =>
        item.key !== MEMBER_TAB_STATS &&
        item.key !== MEMBER_TAB_LIBRARY &&
        initial.members.some((member) => memberMatchesTab(member, item.key)),
    )?.key ?? "10";

  const tab = signal(initialTab);
  let listRef: ListRef | undefined;
  let statsScrollRef: ScrollRef | undefined;
  const searchText = signal("");
  const query = signal("");
  let queryTimer: ReturnType<typeof setTimeout> | null = null;
  let searchInputRef: { focus(): void; blur(): void } | null = null;
  let lastTabAt = 0;
  const selectedId = signal<number | null>(
    initial.members.find((member) => member.followed)?.userId ?? initial.members[0]?.userId ?? null,
  );
  const detailOpen = signal(false);
  const sortKey = signal<MemberSortKey>("default");
  const compact = signal(false);
  void Storage.getItem("members:density").then((value) => {
    if (value === "compact") compact.set(true);
  });
  const birthdayCardOpen = signal(false);
  const birthdayCardIndex = signal(0);
  const birthdayWishIndex = signal(0);
  const birthdayDecorIndex = signal(0);
  const failedAvatars = signal<Set<number>>(new Set<number>());
  const failedSectionBadges = signal<Set<string>>(new Set<string>());
  const birthdayExpanded = signal(false);
  const statsScope = signal("0");
  const statsStatus = signal<MemberStatsStatus>("all");

  const members = () => excludeMembers(snapshot().members);
  const sections = () => buildMemberSections(members(), tab(), query(), sortKey());
  const visibleMembers = () => sections().flatMap((section) => section.members);
  const columns = () => gridColumnCount(windowSize().width, 16, compact() ? 88 : 118, 6, spacePageX(windowSize().width));
  const isStatsTab = () => tab() === MEMBER_TAB_STATS;
  const selected = (): MemberRecord | null => members().find((member) => member.userId === selectedId()) ?? null;
  const selectedIndex = () => visibleMembers().findIndex((member) => member.userId === selectedId());

  const realTabs = () => MEMBER_TABS.filter((item) => item.key !== MEMBER_TAB_STATS);
  const counts = () => {
    let active = 0;
    let inactive = 0;
    for (const section of sections()) {
      if (section.muted) inactive += section.members.length;
      else active += section.members.length;
    }
    return { active, inactive };
  };
  const countLabel = () => memberCountText(tab(), counts().active, counts().inactive, query().trim() !== "");

  // 直播卡片主播名跳转：定位到对应成员、切到所在分团/成员库 tab 并打开资料弹窗。
  effect(() => {
    const target = props.focusUserId?.();
    if (target === null || target === undefined) return;
    const member = members().find((item) => item.userId === target);
    if (!member) {
      props.focusUserId?.set(null);
      return;
    }
    const groupKey = memberGroupKey(member);
    const matchedTab = MEMBER_TABS.find((item) => item.key === groupKey);
    tab.set(matchedTab ? matchedTab.key : MEMBER_TAB_LIBRARY);
    searchText.set("");
    query.set("");
    birthdayExpanded.set(false);
    birthdayCardOpen.set(false);
    selectedId.set(target);
    detailOpen.set(true);
    props.focusUserId?.set(null);
  });

  function markAvatarFailed(userId: number) {
    const next = new Set(failedAvatars());
    next.add(userId);
    failedAvatars.set(next);
  }

  function markSectionBadgeFailed(key: string) {
    const next = new Set(failedSectionBadges());
    next.add(key);
    failedSectionBadges.set(next);
  }

  function syncSelectedWithList() {
    const rows = visibleMembers();
    if (rows.length > 0) {
      if (!rows.some((member) => member.userId === selectedId())) selectedId.set(rows[0].userId);
    } else if (!isStatsTab()) {
      detailOpen.set(false);
    }
  }

  function reloadDock() {
    reload();
  }

  effect(() => {
    const scrollerGetter = () => (isStatsTab() ? statsScrollRef : listRef);
    const refresher = () => { reload(); };
    registerPageScroller("members", scrollerGetter);
    registerPageRefresh("members", refresher);
    return () => {
      unregisterPageScroller("members", scrollerGetter);
      unregisterPageRefresh("members", refresher);
    };
  });

  function selectTab(key: string, fromBar = true) {
    const now = Date.now();
    if (fromBar && key === tab() && now - lastTabAt <= 350) {
      lastTabAt = 0;
      reload();
      return;
    }
    lastTabAt = now;
    if (key !== tab()) resetPageScroll("members");
    tab.set(key);
    searchText.set("");
    query.set("");
    if (queryTimer) {
      clearTimeout(queryTimer);
      queryTimer = null;
    }
    birthdayExpanded.set(false);
    birthdayCardOpen.set(false);
    if (key !== MEMBER_TAB_STATS) syncSelectedWithList();
  }

  /** 原版 120ms 防抖：输入文字立即显示，列表过滤延后。 */
  function changeQuery(value: string) {
    searchText.set(value);
    if (queryTimer) {
      clearTimeout(queryTimer);
      queryTimer = null;
    }
    if (value.trim() === "") {
      query.set("");
      if (!isStatsTab()) syncSelectedWithList();
      return;
    }
    queryTimer = setTimeout(() => {
      queryTimer = null;
      query.set(value);
      if (!isStatsTab()) syncSelectedWithList();
    }, 120);
  }

  function clearQuery() {
    if (queryTimer) {
      clearTimeout(queryTimer);
      queryTimer = null;
    }
    searchText.set("");
    query.set("");
    if (!isStatsTab()) syncSelectedWithList();
    searchInputRef?.blur();
  }

  function handleKeyDown(event: { key: string; defaultPrevented: boolean }) {
    if (isStatsTab() || event.defaultPrevented) return;
    if (event.key === "/") {
      searchInputRef?.focus();
    } else if (event.key === "Escape") {
      if (birthdayCardOpen()) {
        birthdayCardOpen.set(false);
        return;
      }
      if (searchText() !== "" || query() !== "") clearQuery();
      else searchInputRef?.blur();
    }
  }

  function changeDensity(nextCompact: boolean) {
    compact.set(nextCompact);
    void Storage.setItem("members:density", nextCompact ? "compact" : "comfortable");
  }

  function changeSort(value: MemberSortKey) {
    sortKey.set(value);
  }

  function openMember(member: MemberRecord) {
    selectedId.set(member.userId);
    detailOpen.set(true);
    trackEvent("member:detail_open", { from: "members" });
  }

  function reload() {
    const next = props.store.reload();
    if (!next.ok) return;
    const nextMembers = excludeMembers(next.members);
    const rows = buildMemberSections(nextMembers, tab(), query(), sortKey()).flatMap((section) => section.members);
    if (!nextMembers.some((member) => member.userId === selectedId())) {
      selectedId.set(
        rows.find((member) => member.followed)?.userId ??
          rows[0]?.userId ??
          nextMembers.find((member) => member.followed)?.userId ??
          nextMembers[0]?.userId ??
          null,
      );
    }
    showToast(next.takeoverState === "fresh" ? "已创建数据目录并重新读取" : "成员资料已更新，请勿频繁刷新", "success");
  }

  function stepMember(delta: number) {
    const rows = visibleMembers();
    const index = selectedIndex();
    const target = index >= 0 ? rows[index + delta] : undefined;
    if (!target) return;
    selectedId.set(target.userId);
  }

  function keepSelectionAfterFlagChange(refreshed: Snapshot) {
    const refreshedMembers = excludeMembers(refreshed.members);
    const rows = buildMemberSections(refreshedMembers, tab(), query(), sortKey()).flatMap((section) => section.members);
    if (rows.length > 0 && !rows.some((member) => member.userId === selectedId())) selectedId.set(rows[0].userId);
    else if (rows.length === 0) {
      const stillExists = refreshedMembers.some((member) => member.userId === selectedId());
      if (!stillExists) {
        selectedId.set(refreshedMembers.find((member) => member.followed)?.userId ?? refreshedMembers[0]?.userId ?? null);
      }
    }
  }

  function showActionFeedback(feedback: { message: string; error: string }) {
    if (feedback.error) showToast(feedback.error, "error");
    else if (feedback.message) showToast(feedback.message, "success");
  }

  async function toggleFollowOf(member: MemberRecord | null, from: "card" | "detail" = "card") {
    if (!member) return;
    const feedback = await toggleMemberFollowForProfile(props.store, member, () => {
      showToast("正在重试同步口袋关注…", "info");
    }, from);
    showActionFeedback(feedback);
    if (feedback.refresh) keepSelectionAfterFlagChange(props.store.snapshot());
  }

  function toggleBlockOf(member: MemberRecord | null, from: "card" | "detail" = "card") {
    if (!member) return;
    const feedback = toggleMemberBlockForProfile(props.store, member, from);
    showActionFeedback(feedback);
    if (feedback.refresh) keepSelectionAfterFlagChange(props.store.snapshot());
  }

  function toggleFollow() {
    void toggleFollowOf(selected(), "detail");
  }

  function toggleBlocked() {
    toggleBlockOf(selected(), "detail");
  }

  // ===== 生日墙（列表 header） =====
  const birthdayEntries = (): MemberBirthdayEntry[] => {
    if (isStatsTab()) return [];
    return monthBirthdayEntries(
      members().filter((member) => memberMatchesTab(member, tab())),
      new Date(),
    );
  };
  const birthdaySummary = (entries: MemberBirthdayEntry[], today: MemberBirthdayEntry[], next: MemberBirthdayEntry | null): string => {
    if (today.length > 0) {
      const names = today.slice(0, 3).map((entry) => entry.member.name).join("、");
      return `${names}${today.length > 3 ? ` 等 ${today.length} 人` : ""}`;
    }
    if (next) return `本月 ${entries.length} 位寿星 · 下一位 ${next.member.name} ${birthdayEntryCountdown(next.offset)}`;
    return `本月 ${entries.length} 位寿星`;
  };

  function birthdayBanner() {
    const entries = birthdayEntries();
    const today = birthdayTodayEntries(entries);
    const next = birthdayNextEntry(entries);
    const accent = today.length > 0 ? "#e5a00d" : "#f43f5e";
    const todayAccent = "#e5a00d";
    const canBirthdayCard = today.length > 0;
    return (
      <If when={entries.length > 0}>
        <View style={{ marginBottom: 12, borderRadius: 16, overflow: "hidden", backgroundColor: rgbaColor(accent, today.length > 0 ? 0.09 : 0.06), borderWidth: 1, borderColor: rgbaColor(accent, today.length > 0 ? 0.42 : 0.18) }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, paddingRight: 12, paddingTop: 10, paddingBottom: 10 }}>
            <Button accessibilityLabel="members-birthday-toggle" onPress={() => birthdayExpanded.set(!birthdayExpanded())} class={MOTION_SURFACE} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "transparent", padding: 0 }}>
              <View style={{ width: 34, height: 34, borderRadius: 999, alignItems: "center", justifyContent: "center", backgroundColor: mixHexColor(accent, "#ffffff", 0.78), borderWidth: 1, borderColor: rgbaColor(accent, 0.22) }}>
                <Image src={UI_ICONS.cake} style={{ width: 17, height: 17, tintColor: readableInk(mixHexColor(accent, "#ffffff", 0.78)) }} />
              </View>
              <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start", gap: 2 }}>
                <Text style={{ fontSize: 13, fontWeight: 600, color: mixHexColor(accent, "#1f1b2e", 0.55), overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>{birthdaySummary(entries, today, next)}</Text>
                <Text style={{ fontSize: 10.5, color: "#68617c" }}>{`${entries[0]?.month ?? new Date().getMonth() + 1} 月生日墙 · 共 ${entries.length} 位寿星 · ${birthdayExpanded() ? "收起" : "展开"}`}</Text>
              </View>
              <Image src={UI_ICONS.arrowDown} class={MOTION_TRANSFORM} style={{ width: 12, height: 12, tintColor: "#68617c", transform: [{ rotate: birthdayExpanded() ? "180deg" : "0deg" }] }} />
            </Button>
            <If when={canBirthdayCard}>
              <Button accessibilityLabel="members-birthday-card" onPress={() => { birthdayCardIndex.set(0); birthdayWishIndex.set(0); birthdayDecorIndex.set(0); birthdayCardOpen.set(true); }} class={MOTION_SURFACE} style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 28, paddingLeft: 8, paddingRight: 10, borderRadius: 999, backgroundColor: rgbaColor(todayAccent, 0.14), borderWidth: 1, borderColor: rgbaColor(todayAccent, 0.32) }}>
                <Image src={UI_ICONS.cake} style={{ width: 13, height: 13, tintColor: "#8a6208" }} />
                <Text style={{ fontSize: 11, fontWeight: 600, color: "#8a6208" }}>生日贺卡</Text>
                <Image src={UI_ICONS.arrowRight} style={{ width: 10, height: 10, tintColor: "#8a6208" }} />
              </Button>
            </If>
          </View>
          <If when={birthdayExpanded()}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingLeft: 12, paddingRight: 12, paddingBottom: 12 }}>
              {entries.map((entry) => (
                <Button accessibilityLabel={`members-birthday-item-${entry.member.userId}`} onPress={() => openMember(entry.member)} class={MOTION_SURFACE} style={{ flexDirection: "row", alignItems: "center", gap: 7, height: 46, paddingLeft: 7, paddingRight: 10, borderRadius: 12, backgroundColor: "rgba(255,255,255,0.72)", borderWidth: 1, borderColor: rgbaColor(accent, entry.offset === 0 ? 0.36 : 0.16) }}>
                  <View style={{ width: 28, height: 28, borderRadius: 999, alignItems: "center", justifyContent: "center", backgroundColor: rgbaColor(memberTeamAccent(entry.member), 0.18), overflow: "hidden" }}>
                    <Text style={{ fontSize: 13, fontWeight: 600, color: mixHexColor(memberTeamAccent(entry.member), "#1f1b2e", 0.6) }}>{memberInitial(entry.member)}</Text>
                  </View>
                  <View style={{ alignItems: "flex-start", gap: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{entry.member.name}</Text>
                    <Text style={{ fontSize: 10, color: "#8e87a3" }}>{entry.member.team || entry.member.group}</Text>
                  </View>
                  <View style={{ alignItems: "flex-end", gap: 1, marginLeft: 4 }}>
                    <Text style={{ fontSize: 11, fontWeight: 600, color: entry.offset === 0 ? "#8a6208" : "#be185d" }}>{`${entry.month}/${entry.day}`}</Text>
                    <Text style={{ fontSize: 9.5, color: entry.offset === 0 ? "#8a6208" : "#8e87a3" }}>{birthdayEntryCountdown(entry.offset)}</Text>
                  </View>
                </Button>
              ))}
            </View>
          </If>
        </View>
      </If>
    );
  }

  // ===== 数据看板 =====
  const scopeOptions = () => MEMBER_STATS_SCOPES.map((scope) => ({
    key: scope.key,
    label: scope.label,
    accent: scope.color || "#7467c7",
  }));
  const statsList = () => filterStatsMembers(members(), statsScope(), statsStatus());
  const statsAllGroups = () => filterStatsMembers(members(), "0", statsStatus());
  const statsOverview = () => memberStatsOverview(statsList());
  const statsHeightRank = (descending: boolean) => {
    const ranking = memberHeightRanking(statsList(), 5);
    return descending ? ranking.tallest : ranking.shortest;
  };

  function statsBoard() {
    const filtered = statsList();
    const overview = statsOverview();
    const groups = statsAllGroups();
    const scopeRows = scopeOptions();
    const heightTop = statsHeightRank(true);
    const heightLow = statsHeightRank(false);
    return (
      <Scroll
        ref={(node) => { statsScrollRef = node ?? undefined; }}
        class="flex-1 min-h-0"
        testID="members-stats-scroll"
        onScroll={(event) => { if (isStatsTab()) reportPageScroll("members", event); }}
        contentStyle={{ paddingLeft: spacePageX(windowSize().width), paddingRight: spacePageX(windowSize().width), paddingTop: memberTopReserve(windowSize().height), paddingBottom: dockReserve(windowSize().height) + 20, gap: 14 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 3, padding: 3, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)" }}>
            {scopeRows.map((option) => {
              const active = statsScope() === option.key;
              return (
                <Button accessibilityLabel={`members-stats-scope-${option.key}`} onPress={() => statsScope.set(option.key)} style={{ height: 26, paddingLeft: 11, paddingRight: 11, borderRadius: 999, backgroundColor: active ? mixHexColor(option.accent, "#ffffff", 0.78) : "transparent" }}>
                  <Text style={{ fontSize: 11.5, fontWeight: active ? 600 : 500, color: active ? mixHexColor(option.accent, "#1f1b2e", 0.45) : "#68617c" }}>{option.label}</Text>
                </Button>
              );
            })}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, padding: 3, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)" }}>
            {MEMBER_STATS_STATUS_OPTIONS.map((option) => {
              const active = statsStatus() === option.key;
              return (
                <Button accessibilityLabel={`members-stats-status-${option.key}`} onPress={() => statsStatus.set(option.key)} style={{ height: 26, paddingLeft: 10, paddingRight: 10, borderRadius: 999, backgroundColor: active ? "#ffffff" : "transparent", boxShadow: active ? [{ x: 0, y: 1, blur: 4, spread: 0, color: "rgba(55,42,108,0.12)" }] : undefined }}>
                  <Text style={{ fontSize: 11.5, fontWeight: active ? 600 : 500, color: active ? "#564aa6" : "#68617c" }}>{option.label}</Text>
                </Button>
              );
            })}
          </View>
          <Text style={{ marginLeft: "auto", fontSize: 11.5, color: "#68617c" }}>{`${overview.total} 位成员 · 有总选名次 ${overview.ranked} 人`}</Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ width: 4, height: 22, borderRadius: 999, backgroundColor: "#ec4899" }} />
          <Text style={{ fontSize: 15, fontWeight: 600, color: "#564aa6" }}>数据看板</Text>
          <Text style={{ fontSize: 11.5, color: "#8e87a3" }}>{`${statsScope() === "0" ? "全库档案" : `${scopeOptions().find((item) => item.key === statsScope())?.label ?? statsScope()} 成员档案`} · ${statsStatus() === "all" ? "含暂休 / 退团" : "仅在团（不含荣誉毕业生 / 明星殿堂）"} · 不含 4 个衍生团体`}</Text>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <MemberStatTile label="成员总数" value={String(overview.total)} accent="#7467c7" />
          <MemberStatTile label="在团成员" value={String(overview.active)} accent="#10b981" />
          <MemberStatTile label="暂休" value={String(overview.hiatus)} accent="#f59e0b" />
          <MemberStatTile label="退团" value={String(overview.left)} accent="#94a3b8" />
          <MemberStatTile label="荣誉毕业" value={String(overview.honorary)} accent="#f43f5e" />
          <MemberStatTile label="在团队伍" value={String(overview.teams)} unit="支" accent="#06b6d4" />
          <MemberStatTile label="有总选名次" value={String(overview.ranked)} unit="人" accent="#8b5cf6" />
          <MemberStatTile label="平均身高" value={overview.averageHeight} unit={overview.heightCount > 0 ? `${overview.heightCount} 人有数据` : undefined} accent="#ec4899" />
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 3, height: 13, borderRadius: 999, backgroundColor: "#7467c7" }} />
          <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>人员结构</Text>
          <Text style={{ fontSize: 11, color: "#8e87a3" }}>分团与入团年份</Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <MemberStatBars title="分团分布（当前状态筛选）" items={statsScope() === "0" ? memberDistribution(groups, (member) => member.group || "未分组") : []} accent="#ec4899" />
          <MemberStatBars title="入团年份" items={memberDistribution(filtered, (member) => joinYear(member.joinTime))} accent="#7467c7" />
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 3, height: 13, borderRadius: 999, backgroundColor: "#8b5cf6" }} />
          <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>人群画像</Text>
          <Text style={{ fontSize: 11, color: "#8e87a3" }}>星座 / 血型 / 生日月份 / 出生地</Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <MemberStatBars title="星座分布" items={memberDistribution(filtered, (member) => member.constellation)} accent="#8b5cf6" />
          <MemberStatBars title="血型分布" items={memberDistribution(filtered, (member) => member.bloodType)} accent="#06b6d4" />
          <MemberStatBars title="生日月份" items={memberBirthMonthDistribution(filtered)} accent="#f43f5e" />
          <MemberStatBars title="出生地" items={memberDistribution(filtered, (member) => member.birthplace)} accent="#10b981" />
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 3, height: 13, borderRadius: 999, backgroundColor: "#f59e0b" }} />
          <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>身体数据</Text>
          <Text style={{ fontSize: 11, color: "#8e87a3" }}>身高分布与极值</Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <MemberStatBars title="身高分布" items={memberDistribution(filtered, (member) => heightBucket(member.height))} accent="#f59e0b" />
          <View style={{ flex: 1, minWidth: 260, padding: 14, gap: 10, borderRadius: 14, backgroundColor: "rgba(255,255,255,0.78)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)" }}>
            <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#433d57" }}>身高之最</Text>
            <View style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ flex: 1, gap: 6 }}>
                <Text style={{ fontSize: 11, fontWeight: 600, color: "#68617c" }}>最高排行</Text>
                {heightTop.map((item) => (
                  <Button accessibilityLabel={`members-stats-height-tall-${item.member.userId}`} onPress={() => openMember(item.member)} style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 0, backgroundColor: "transparent" }}>
                    <Text style={{ flex: 1, fontSize: 11.5, color: "#433d57", overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>{item.member.name}</Text>
                    <Text style={{ fontSize: 11, fontWeight: 600, color: "#1f1b2e" }}>{`${item.height}cm`}</Text>
                  </Button>
                ))}
                <If when={heightTop.length === 0}><Text style={{ fontSize: 11, color: "#8e87a3" }}>暂无身高数据</Text></If>
              </View>
              <View style={{ flex: 1, gap: 6 }}>
                <Text style={{ fontSize: 11, fontWeight: 600, color: "#68617c" }}>最矮排行</Text>
                {heightLow.map((item) => (
                  <Button accessibilityLabel={`members-stats-height-short-${item.member.userId}`} onPress={() => openMember(item.member)} style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 0, backgroundColor: "transparent" }}>
                    <Text style={{ flex: 1, fontSize: 11.5, color: "#433d57", overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>{item.member.name}</Text>
                    <Text style={{ fontSize: 11, fontWeight: 600, color: "#1f1b2e" }}>{`${item.height}cm`}</Text>
                  </Button>
                ))}
                <If when={heightLow.length === 0}><Text style={{ fontSize: 11, color: "#8e87a3" }}>暂无身高数据</Text></If>
              </View>
            </View>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 3, height: 13, borderRadius: 999, backgroundColor: "#06b6d4" }} />
          <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>队伍明细</Text>
          <Text style={{ fontSize: 11, color: "#8e87a3" }}>期数与队伍分布</Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <MemberStatBars title="期数分布" items={memberDistribution(filtered, (member) => member.periodName)} accent="#06b6d4" />
          <MemberStatBars title="队伍分布" items={memberDistribution(filtered.filter((member) => member.status === MEMBER_STATUS_ACTIVE && !memberIsHonorary(member)), (member) => member.team)} accent="#f43f5e" />
        </View>
      </Scroll>
    );
  }

  const rows = (): MemberListRow[] => {
    const flat: MemberListRow[] = [];
    const width = Math.max(1, columns());
    for (const section of sections()) {
      flat.push({ key: `header-${tab()}-${section.key}`, kind: "header", section });
      const chunks = chunkRows(section.members, width);
      chunks.forEach((items, index) => {
        flat.push({
          key: `cards-${tab()}-${section.key}-${width}-${index}`,
          kind: "cards",
          section,
          items,
          last: index === chunks.length - 1,
        });
      });
    }
    return flat;
  };

  function MemberCard(card: { member: MemberRecord }) {
    const member = card.member;
    const accent = memberTeamAccent(member);
    const avatar = compact() ? 60 : 92;
    const hoveredState = signal(false);
    const hovered = () => hoveredState();
    const rank = Number.parseInt(member.ranking, 10) || 0;
    const followState = () => props.store.follows.status(member.userId);
    const topThree = rank >= 1 && rank <= 3;
    const crownColor = topThree ? "#f5b400" : accent;
    const rankInk = readableInk(crownColor);
    const showActions = () => hovered() || member.followed || member.blocked;
    // 参照原版：关注钮常驻仅针对「已关注且未屏蔽」的金星，屏蔽钮常驻仅针对已屏蔽；其余只在悬浮整卡时露出。
    const showFollowAction = () => hovered() || (member.followed && !member.blocked);
    const showBlockAction = () => hovered() || member.blocked;
    const cardInk = member.blocked ? "#8e87a3" : "#1f1b2e";
    const sub = memberPinyinLine(member);
    const segments = query().trim() ? memberSearchSegments(member.name, query()) : null;
    const subSegments = query().trim() ? memberSearchSegments(sub, query()) : null;

    return (
      <View
        class={MOTION_TRANSFORM}
        style={{
          flex: 1,
          minWidth: 0,
          position: "relative",
          alignSelf: "stretch",
          transform: hovered() ? "translateY(-2px)" : undefined,
        }}
        onMouseEnter={() => hoveredState.set(true)}
        onMouseLeave={() => hoveredState.set(false)}
      >
      <Button
        accessibilityLabel={`member-row-${member.userId}`}
        onPress={() => openMember(member)}
        class={MOTION_SURFACE}
        style={{
          width: "100%",
          position: "relative",
          alignItems: "center",
          paddingTop: compact() ? 8 : 12,
          paddingBottom: compact() ? 7 : 10,
          paddingLeft: compact() ? 4 : 6,
          paddingRight: compact() ? 4 : 6,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: hovered() ? rgbaColor(accent, 0.22) : "transparent",
          backgroundColor: hovered() ? "rgba(255,255,255,0.86)" : "transparent",
          boxShadow: hovered()
            ? [
                { x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" },
                { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
              ]
            : undefined,
        }}
      >
        <View
          class={MOTION_TRANSFORM}
          style={{
            position: "relative",
            width: avatar,
            height: avatar,
            marginBottom: compact() ? 6 : 8,
            transform: hovered() ? "scale(1.03)" : undefined,
          }}
        >
          <View
            class={MOTION_SURFACE}
            style={{
              width: avatar,
              height: avatar,
              borderRadius: 999,
              padding: 3,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "rgba(255,255,255,0.92)",
              borderWidth: 2,
              borderColor: rgbaColor(accent, hovered() ? 1 : member.blocked ? 0.32 : 0.78),
              boxShadow: [
                hovered()
                  ? { x: 0, y: 8, blur: 20, spread: -6, color: rgbaColor(accent, 0.58) }
                  : { x: 0, y: 4, blur: 14, spread: -6, color: rgbaColor(accent, 0.45) },
              ],
            }}
          >
            <View
              class={MOTION_OPACITY}
              style={{
                width: "100%",
                height: "100%",
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
                position: "relative",
                backgroundColor: rgbaColor(accent, 0.28),
                opacity: member.blocked ? 0.58 : 1,
              }}
            >
              <Text style={{ fontSize: Math.round(avatar * 0.32), fontWeight: 700, color: mixHexColor(accent, "#1f1b2e", 0.62) }}>
                {memberInitial(member)}
              </Text>
              <If when={member.avatarUrl !== "" && !failedAvatars().has(member.userId)}>
                <Image
                  src={member.avatarUrl}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: "100%",
                    height: "100%",
                    borderRadius: 999,
                    objectFit: "cover",
                    opacity: member.blocked ? 0.55 : 1,
                  }}
                  onError={() => markAvatarFailed(member.userId)}
                />
              </If>
            </View>
          </View>

          <If when={rank > 0 && !member.blocked}>
            <View style={{ position: "absolute", top: compact() ? -2 : -4, left: compact() ? -3 : -5, alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
              <Image src={UI_ICONS.crown} style={{ width: compact() ? 22 : 30, height: compact() ? 22 : 30, tintColor: topThree ? "#f59e0b" : normalizeHexColor(crownColor) }} />
              <Text style={{ position: "absolute", left: 0, right: 0, bottom: compact() ? 5 : 8, textAlign: "center", fontSize: compact() ? 10 : 11, fontWeight: 600, fontVariant: ["tabular-nums"], color: "#ffffff", textShadow: [{ x: 0, y: 1, blur: 2, color: "rgba(0,0,0,0.35)" }] }}>{String(rank)}</Text>
            </View>
          </If>

        </View>

        <Text style={{ maxWidth: "100%", fontSize: compact() ? 12 : 14, fontWeight: 600, color: cardInk, overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>
          {segments
            ? segments.map((segment) => (
                <Text style={{ backgroundColor: segment.hit ? "rgba(116,103,199,0.15)" : undefined, color: segment.hit ? "#564aa6" : cardInk, fontWeight: segment.hit ? 700 : 600 }}>{segment.text}</Text>
              ))
            : member.name}
        </Text>
        <If when={sub !== ""}>
          <Text style={{ maxWidth: "100%", marginTop: compact() ? 2 : 3, fontSize: compact() ? 10 : 11, lineHeight: compact() ? 14 : 16.5, color: "#68617c", overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>
            {subSegments
              ? subSegments.map((segment) => (
                  <Text style={{ backgroundColor: segment.hit ? "rgba(116,103,199,0.16)" : undefined, color: segment.hit ? "#564aa6" : "#68617c", fontWeight: segment.hit ? 700 : 500 }}>{segment.text}</Text>
                ))
              : sub}
          </Text>
        </If>
      </Button>

      <If when={member.userId !== undefined}>
          {/* 参照原版：快捷操作锚定在头像右上角（随头像一起缩放），而不是卡片右上角 */}
          <View
            class={MOTION_OPACITY}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              alignItems: "center",
              paddingTop: compact() ? 8 : 12,
              opacity: showActions() ? 1 : 0,
              pointerEvents: showActions() ? "box-none" : "none",
            }}
          >
            <View
              class={MOTION_TRANSFORM}
              style={{
                width: avatar,
                height: avatar,
                alignItems: "center",
                justifyContent: "center",
                transform: hovered() ? "scale(1.03)" : undefined,
                pointerEvents: "box-none",
              }}
            >
              <View style={{ position: "absolute", top: 0, right: 0, gap: 4, pointerEvents: "box-none" }}>
                <Button
                  accessibilityLabel={`member-quick-follow-${member.userId}`}
                  onPress={() => { void toggleFollowOf(member); }}
                  disabled={followState() === "同步中"}
                  class={MOTION_SURFACE}
                  style={{
                    width: compact() ? 18 : 22,
                    height: compact() ? 18 : 22,
                    borderRadius: 999,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: member.followed && !member.blocked ? "#e5a00d" : "rgba(255,255,255,0.96)",
                    borderWidth: 1,
                    borderColor: member.followed && !member.blocked ? "rgba(255,255,255,0.7)" : "rgba(116,103,199,0.12)",
                    boxShadow: [{ x: 0, y: 2, blur: 5, spread: 0, color: "rgba(55,42,108,0.14)" }],
                    opacity: showFollowAction() ? (followState() === "同步中" ? 0.55 : 1) : 0,
                    pointerEvents: showFollowAction() ? "auto" : "none",
                  }}
                >
                  <Image src={member.followed && !member.blocked ? UI_ICONS.starFilled : UI_ICONS.star} style={{ width: 12, height: 12, tintColor: member.followed && !member.blocked ? "#ffffff" : "#68617c" }} />
                </Button>
                <Button
                  accessibilityLabel={`member-quick-block-${member.userId}`}
                  onPress={() => toggleBlockOf(member)}
                  class={MOTION_SURFACE}
                  style={{
                    width: compact() ? 18 : 22,
                    height: compact() ? 18 : 22,
                    borderRadius: 999,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: member.blocked ? "#dc2626" : "rgba(255,255,255,0.96)",
                    borderWidth: 1,
                    borderColor: member.blocked ? "rgba(255,255,255,0.7)" : "rgba(116,103,199,0.12)",
                    boxShadow: [{ x: 0, y: 2, blur: 5, spread: 0, color: "rgba(55,42,108,0.14)" }],
                    opacity: showBlockAction() ? 1 : 0,
                    pointerEvents: showBlockAction() ? "auto" : "none",
                  }}
                >
                  <Image src={member.blocked ? UI_ICONS.eyeOff : UI_ICONS.eye} style={{ width: 12, height: 12, tintColor: member.blocked ? "#ffffff" : "#68617c" }} />
                </Button>
              </View>
            </View>
          </View>
          </If>
      </View>
    );
  }

  function renderSectionHeader(section: MemberSectionData) {
    const accent = section.muted ? "#94a3b8" : normalizeHexColor(section.accent);
    const logo = section.logo;
    const badge = section.badge || logo;
    const badgeFailed = failedSectionBadges().has(section.key);
    const fallback = (section.team || section.group || section.title).replace(/^TEAM\s*/i, "").slice(0, 2);
    const ink = section.muted ? "#68617c" : mixHexColor(accent, "#1f1b2e", 0.48);
    return (
      <View
        accessibilityLabel={`member-section-${section.title}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 9,
          paddingBottom: 9,
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          backgroundColor: section.muted ? "#f3f1f8" : rgbaColor(accent, 0.12),
          borderTopWidth: 1,
          borderLeftWidth: 1,
          borderRightWidth: 1,
          borderColor: section.muted ? "#e9e6f2" : rgbaColor(accent, 0.22),
        }}
      >
        <View style={{ width: 38, height: 38, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: section.muted ? "rgba(148,163,184,0.15)" : rgbaColor(accent, 0.18), overflow: "hidden" }}>
          <If when={badge !== "" && !badgeFailed}>
            <Image src={badge} style={{ width: 32, height: 32, objectFit: "contain" }} onError={() => markSectionBadgeFailed(section.key)} />
          </If>
          <If when={badge === "" || badgeFailed}>
            <Text style={{ fontSize: 12, fontWeight: 700, color: ink }}>{fallback}</Text>
          </If>
        </View>
        <Text style={{ flex: 1, fontSize: 14, fontWeight: 600, color: section.muted ? "#68617c" : "#1f1b2e", overflow: "hidden", numberOfLines: 1, textOverflow: "ellipsis" }}>{section.title}</Text>
        <View style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, borderRadius: 999, backgroundColor: section.muted ? "rgba(148,163,184,0.16)" : rgbaColor(accent, 0.16) }}>
          <Text style={{ fontSize: 11, fontWeight: 600, color: ink }}>{String(section.members.length)}</Text>
        </View>
      </View>
    );
  }

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }} onKeyDown={handleKeyDown}>
      {/* 左上原版浮动 tabs：5 个分团 + 成员库 + 数据看板 */}
      <View
        style={{
          position: "absolute",
          left: 12,
          top: memberFloatTopHeight(),
          zIndex: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          padding: 4,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        {MEMBER_TABS.map((item) => {
          const active = tab() === item.key;
          const color = normalizeHexColor(item.color);
          const ink = active ? readableInk(color) : "#68617c";
          return (
            <Button
              accessibilityLabel={`members-tab-${item.key}`}
              onPress={() => selectTab(item.key)}
              class={MOTION_SURFACE}
              style={{
                height: fluidValue(windowSize().height, 28, 32),
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingLeft: fluidValue(windowSize().width, 12, 16),
                paddingRight: fluidValue(windowSize().width, 12, 16),
                borderRadius: 999,
                backgroundImage: active ? `linear-gradient(135deg, ${mixHexColor(color, "#ffffff", 0.78)}, ${color})` : undefined,
                boxShadow: active ? [{ x: 0, y: 2, blur: 8, spread: -2, color: rgbaColor(color, 0.4) }] : undefined,
              }}
            >
              <Text style={{ fontSize: fluidValue(windowSize().height, 12.5, 13.5), fontWeight: active ? 600 : 500, color: ink }}>{item.label}</Text>
            </Button>
          );
        })}
      </View>

      {/* 右上刷新胶囊 */}
      <View
        style={{
          position: "absolute",
          right: 12,
          top: memberFloatTopHeight(),
          zIndex: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          padding: 4,
          paddingLeft: 12,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.84)",
          borderWidth: 1,
          borderColor: "rgba(116,103,199,0.10)",
          backdropFilter: "blur(18px) saturate(165%)",
          boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
        }}
      >
        <Text style={{ fontSize: 11, color: "#68617c" }}>更新成员数据库</Text>
        <FloatingRefreshButton
          accessibilityLabel="members-reload"
          accessibilityHint="重新读取本地成员数据"
          onPress={reloadDock}
        />
      </View>

      {/* 工具条：搜索 + 排序 + 密度 + 计数（数据看板 tab 隐藏） */}
      <If when={!isStatsTab()}>
        <View
          style={{
            position: "absolute",
            left: spacePageX(windowSize().width),
            right: spacePageX(windowSize().width),
            top: memberToolbarTop(windowSize().height),
            zIndex: 5,
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: fluidValue(windowSize().height, 8, 10),
            pointerEvents: "none",
          }}
        >
          <View
            style={{
              flex: 1,
              minWidth: 200,
              maxWidth: 320,
              height: fluidValue(windowSize().height, 30, 34),
              pointerEvents: "auto",
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              paddingLeft: 12,
              paddingRight: 7,
              borderRadius: 999,
              backgroundColor: "rgba(255,255,255,0.84)",
              borderWidth: 1,
              borderColor: "rgba(116,103,199,0.12)",
              backdropFilter: "blur(18px) saturate(165%)",
              boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
            }}
          >
            <Image src={UI_ICONS.search} style={{ width: 15, height: 15, tintColor: "#8e87a3" }} />
            <Input
              testID="members-search"
              accessibilityLabel="搜索成员"
              ref={(node) => { searchInputRef = node; }}
              value={searchText()}
              onChange={(event) => changeQuery(event.value)}
              placeholder={memberSearchPlaceHolder()}
              style={{ flex: 1, minWidth: 0, height: fluidValue(windowSize().height, 28, 32), paddingLeft: 0, paddingRight: 0, fontSize: 13, color: "#1f1b2e", backgroundColor: "transparent" }}
            />
            <If when={searchText() !== ""}>
              <Button
                accessibilityLabel="members-clear-search"
                onPress={clearQuery}
                style={{
                  width: 18,
                  height: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 999,
                  backgroundColor: "rgba(236,233,246,0.96)",
                }}
              >
                <Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: "#68617c" }} />
              </Button>
            </If>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, padding: 2, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)", pointerEvents: "auto" }}>
            {MEMBER_SORT_OPTIONS.map((option) => {
              const active = sortKey() === option.key;
              return (
                <Button
                  accessibilityLabel={`members-sort-${option.key}`}
                  onPress={() => changeSort(option.key)}
                  class={MOTION_SURFACE}
                  style={{
                    height: fluidValue(windowSize().height, 24, 26),
                    paddingLeft: 10,
                    paddingRight: 10,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 999,
                    backgroundColor: active ? "#ffffff" : "transparent",
                    boxShadow: active ? [{ x: 0, y: 1, blur: 4, spread: 0, color: "rgba(55,42,108,0.12)" }] : undefined,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: active ? 600 : 500, color: active ? "#564aa6" : "#433d57" }}>{option.label}</Text>
                </Button>
              );
            })}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, padding: 2, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: "rgba(116,103,199,0.10)", pointerEvents: "auto" }}>
            <Button
              accessibilityLabel="members-density-large"
              onPress={() => changeDensity(false)}
              class={MOTION_SURFACE}
              style={{ width: fluidValue(windowSize().height, 28, 30), height: fluidValue(windowSize().height, 24, 26), alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: !compact() ? "#ffffff" : "transparent", boxShadow: !compact() ? [{ x: 0, y: 1, blur: 4, spread: 0, color: "rgba(55,42,108,0.12)" }] : undefined }}
            >
              <Image src={UI_ICONS.list} style={{ width: 14, height: 14, tintColor: !compact() ? "#564aa6" : "#68617c" }} />
            </Button>
            <Button
              accessibilityLabel="members-density-compact"
              onPress={() => changeDensity(true)}
              class={MOTION_SURFACE}
              style={{ width: fluidValue(windowSize().height, 28, 30), height: fluidValue(windowSize().height, 24, 26), alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: compact() ? "#ffffff" : "transparent", boxShadow: compact() ? [{ x: 0, y: 1, blur: 4, spread: 0, color: "rgba(55,42,108,0.12)" }] : undefined }}
            >
              <Image src={UI_ICONS.grid} style={{ width: 14, height: 14, tintColor: compact() ? "#564aa6" : "#68617c" }} />
            </Button>
          </View>

          <View style={{ marginLeft: "auto", pointerEvents: "auto" }}>
            <Text style={{ fontSize: 12, fontVariant: ["tabular-nums"], color: "#68617c" }}>{countLabel()}</Text>
          </View>
        </View>
      </If>

      <If when={!snapshot().ok}>
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingTop: 104, paddingLeft: 28, paddingRight: 28 }}>
          <View style={{ width: 600, borderRadius: 16, padding: 22, gap: 14, backgroundColor: "#fff1f5", borderWidth: 1, borderColor: "#fecdd3" }}>
            <Text style={{ fontSize: 19, fontWeight: 700, color: "#9f1239" }}>数据目录还没有就绪</Text>
            <Text style={{ fontSize: 13, lineHeight: 21, color: "#be536d" }}>{snapshot().error || "未知的数据目录初始化错误"}</Text>
            <Text style={{ fontSize: 11, lineHeight: 18, color: "#be536d" }}>{`数据目录：${snapshot().dataDir || "（无法解析）"}`}</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button accessibilityLabel="members-reload" onPress={reload} style={{ paddingLeft: 18, paddingRight: 18, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "#7467c7" }}>
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>重新读取数据</Text>
              </Button>
            </View>
          </View>
        </View>
      </If>

      <If when={snapshot().ok}>
        <If when={isStatsTab()}>{statsBoard()}</If>

        <If when={!isStatsTab()}>
          <View style={{ flex: 1, minHeight: 0 }}>
            <If when={sections().length > 0}>
              {realTabs().map((tabItem) => (
                <If when={tab() === tabItem.key}>
              <List
                ref={(node) => { listRef = node ?? undefined; }}
                each={rows()}
                keyExtractor={(row) => row.key}
                estimatedItemSize={compact() ? 122 : 168}
                onScroll={(event) => { if (!isStatsTab()) reportPageScroll("members", event); }}
                scrollEventThrottle={80}
                style={{ flex: 1, minHeight: 0 }}
                contentStyle={{ paddingLeft: spacePageX(windowSize().width), paddingRight: spacePageX(windowSize().width), paddingTop: memberTopReserve(windowSize().height), paddingBottom: 6 + dockReserve(windowSize().height), gap: 0 }}
                testID="members-list"
                header={birthdayBanner()}
                footer={
                  <View style={{ alignItems: "center", paddingTop: 16, paddingBottom: 24 }}>
                    <Text style={{ fontSize: 12, color: "#8e87a3" }}>{countLabel()}</Text>
                  </View>
                }
              >
                {(row) => {
                  const cards = () => row() as Extract<MemberListRow, { kind: "cards" }>;
                  return (
                  <View style={{ width: "100%" }}>
                    <If when={row().kind === "header"}>
                      {renderSectionHeader(row().section)}
                    </If>
                    <If when={row().kind === "cards"}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 6,
                          paddingLeft: 8,
                          paddingRight: 8,
                          paddingTop: 4,
                          paddingBottom: cards().last ? 10 : 4,
                          marginBottom: cards().last ? 12 : 0,
                          backgroundColor: cards().section.muted ? "#faf9fd" : rgbaColor(normalizeHexColor(cards().section.muted ? "#94a3b8" : cards().section.accent), 0.05),
                          borderLeftWidth: 1,
                          borderRightWidth: 1,
                          borderBottomWidth: cards().last ? 1 : 0,
                          borderColor: cards().section.muted ? "#e9e6f2" : rgbaColor(normalizeHexColor(cards().section.accent), 0.16),
                          borderBottomLeftRadius: cards().last ? 16 : 0,
                          borderBottomRightRadius: cards().last ? 16 : 0,
                        }}
                      >
                        {cards().items.map((member) => <MemberCard member={member} />)}
                        {Array.from({ length: Math.max(0, Math.max(1, columns()) - cards().items.length) }).map(() => <View style={{ flex: 1 }} />)}
                      </View>
                    </If>
                  </View>
                  );
                }}
              </List>
                </If>
              ))}
            </If>

            <If when={sections().length === 0}>
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, paddingLeft: spacePageX(windowSize().width), paddingRight: spacePageX(windowSize().width), paddingTop: memberTopReserve(windowSize().height), paddingBottom: 40 }}>
                <View style={{ width: 120, height: 120, alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: "#f1effb" }}>
                  <Image src={UI_ICONS.search} style={{ width: 38, height: 38, tintColor: "#b4aecb" }} />
                </View>
                <Text style={{ fontSize: 16, fontWeight: 600, color: "#1f1b2e" }}>{query().trim() !== "" ? "没有匹配的成员" : "暂无成员信息"}</Text>
                <If when={query().trim() !== ""}><Button accessibilityLabel="members-empty-clear" onPress={clearQuery} style={{ paddingLeft: 18, paddingRight: 18, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "#7467c7" }}><Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>清空搜索</Text></Button></If>
              </View>
            </If>
          </View>
        </If>
      </If>

      <If when={birthdayCardOpen() && birthdayTodayEntries(birthdayEntries()).length > 0}>
        {(() => {
          const list = birthdayTodayEntries(birthdayEntries());
          const index = ((birthdayCardIndex() % list.length) + list.length) % list.length;
          const entry = list[index];
          const wishes = ["生日快乐，舞台永远为你亮灯！", "愿新的一岁，所愿皆成真。", "继续发光，奔赴下一场热爱！"];
          const decors = ["星愿气球", "金色礼花", "紫藤花环"];
          const wish = wishes[birthdayWishIndex() % wishes.length];
          const decor = decors[birthdayDecorIndex() % decors.length];
          return (
            <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, zIndex: 30, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(31,27,46,0.46)" }}>
              <View testID="members-birthday-card-dialog" style={{ width: 420, maxWidth: windowSize().width - 48, padding: 18, gap: 12, borderRadius: 22, backgroundColor: "#fffdf8", borderWidth: 1, borderColor: "rgba(229,160,13,0.34)", boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.22)" }] }}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Text style={{ flex: 1, fontSize: 16, fontWeight: 600, color: "#1f1b2e" }}>今日寿星 · 生日贺卡</Text>
                  <Button accessibilityLabel="members-birthday-card-close" onPress={() => birthdayCardOpen.set(false)} style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: "rgba(229,160,13,0.14)" }}>
                    <Image src={UI_ICONS.close} style={{ width: 14, height: 14, tintColor: "#8a6208" }} />
                  </Button>
                </View>
                <View style={{ alignItems: "center", padding: 18, gap: 8, borderRadius: 18, backgroundColor: mixHexColor("#e5a00d", "#fffdf8", 0.12), borderWidth: 1, borderColor: "rgba(229,160,13,0.26)" }}>
                  <Text style={{ fontSize: 11, fontWeight: 600, color: "#8a6208" }}>{decor}</Text>
                  <View style={{ width: 88, height: 88, borderRadius: 999, alignItems: "center", justifyContent: "center", overflow: "hidden", backgroundColor: rgbaColor(memberTeamAccent(entry.member), 0.24), borderWidth: 2, borderColor: "#f5b400" }}>
                    <If when={entry.member.avatarUrl !== "" && !failedAvatars().has(entry.member.userId)}>
                      <Image src={entry.member.avatarUrl} style={{ width: 88, height: 88, borderRadius: 999, objectFit: "cover" }} onError={() => markAvatarFailed(entry.member.userId)} />
                    </If>
                    <If when={entry.member.avatarUrl === "" || failedAvatars().has(entry.member.userId)}>
                      <Text style={{ fontSize: 28, fontWeight: 700, color: "#8a6208" }}>{memberInitial(entry.member)}</Text>
                    </If>
                  </View>
                  <Text style={{ fontSize: 20, fontWeight: 600, color: "#1f1b2e" }}>{entry.member.name}</Text>
                  <Text style={{ fontSize: 12, color: "#8a6208" }}>{`${entry.member.team || entry.member.group} · ${entry.month} 月 ${entry.day} 日`}</Text>
                  <Text style={{ marginTop: 4, fontSize: 14, fontWeight: 600, color: "#8a6208" }}>{wish}</Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <Text style={{ fontSize: 11, color: "#8e87a3" }}>{`${index + 1}/${list.length}`}</Text>
                  <If when={list.length > 1}>
                    <Button accessibilityLabel="members-birthday-card-prev" onPress={() => birthdayCardIndex.set((index - 1 + list.length) % list.length)} style={{ height: 28, paddingLeft: 10, paddingRight: 10, borderRadius: 999, backgroundColor: "rgba(229,160,13,0.12)" }}><Text style={{ fontSize: 11, fontWeight: 600, color: "#8a6208" }}>上一位</Text></Button>
                    <Button accessibilityLabel="members-birthday-card-next" onPress={() => birthdayCardIndex.set((index + 1) % list.length)} style={{ height: 28, paddingLeft: 10, paddingRight: 10, borderRadius: 999, backgroundColor: "rgba(229,160,13,0.12)" }}><Text style={{ fontSize: 11, fontWeight: 600, color: "#8a6208" }}>下一位</Text></Button>
                  </If>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <Button accessibilityLabel="members-birthday-card-wish" onPress={() => birthdayWishIndex.set((birthdayWishIndex() + 1) % wishes.length)} style={{ height: 30, paddingLeft: 12, paddingRight: 12, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.86)", borderWidth: 1, borderColor: "rgba(229,160,13,0.26)" }}><Text style={{ fontSize: 11.5, fontWeight: 600, color: "#8a6208" }}>换一句</Text></Button>
                  <Button accessibilityLabel="members-birthday-card-decor" onPress={() => birthdayDecorIndex.set((birthdayDecorIndex() + 1) % decors.length)} style={{ height: 30, paddingLeft: 12, paddingRight: 12, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.86)", borderWidth: 1, borderColor: "rgba(229,160,13,0.26)" }}><Text style={{ fontSize: 11.5, fontWeight: 600, color: "#8a6208" }}>{`${decor}装扮`}</Text></Button>
                </View>
                <Button accessibilityLabel="members-birthday-card-profile" onPress={() => { birthdayCardOpen.set(false); openMember(entry.member); }} style={{ height: 34, alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: "#7467c7" }}><Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>查看资料</Text></Button>
                <Text style={{ textAlign: "center", fontSize: 10.5, color: "#8e87a3" }}>Esc 关闭</Text>
              </View>
            </View>
          );
        })()}
      </If>

      <If when={detailOpen() && selected() !== null}>
        <MemberDetailModal
          member={selected}
          hasPrev={() => selectedIndex() > 0}
          hasNext={() => selectedIndex() >= 0 && selectedIndex() < visibleMembers().length - 1}
          onClose={() => detailOpen.set(false)}
          onPrev={() => stepMember(-1)}
          onNext={() => stepMember(1)}
          onToggleFollow={toggleFollow}
          followState={() => (selected() ? props.store.follows.status(selected()!.userId) : "")}
          onToggleBlock={toggleBlocked}
          onOpenPlaybacks={props.onOpenPlaybacks}
          hasRoomProbe={(userId) => props.store.rooms.fetchChannel(userId).then((channel) => !!channel && channel.channelId !== "" && channel.serverId !== "")}
          onOpenRoom={props.onOpenRoom ? () => {
            const selectedMember = selected();
            if (selectedMember) props.onOpenRoom?.(selectedMember.userId);
          } : undefined}
        />
      </If>
    </View>
  );
}

type MemberListRow =
  | { key: string; kind: "header"; section: MemberSectionData }
  | { key: string; kind: "cards"; section: MemberSectionData; items: MemberRecord[]; last: boolean };
