import { Image, Scroll, Text, View, effect, signal, windowSize, type ScrollRef } from "nsh";
import { Input } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { dockReserve, gridColumnCount } from "../../shared/lib/layout-view";
import { registerPageScroller, reportPageScroll, unregisterPageScroller } from "../../shared/lib/page-control";
import {
  ALL_ELECTIONS,
  LATEST_ELECTION,
  electionAvatarUrl,
  electionGroupColor,
  electionMedalColor,
  electionMembers,
  filterElectionMembers,
  findElection,
  formatElectionDate,
  formatElectionVotes,
  formatRankChange,
  rankChange,
  type ElectionListTab,
  type ElectionMember,
  type RankChange,
} from "./elections-view";
import { ElectionHistoryModal } from "./ElectionHistoryModal";
import { UI_ICONS } from "../../shared/ui/icons";
import { MOTION_SURFACE, MOTION_TRANSFORM } from "../../shared/ui/chrome";

const SECTION_RULES = [
  { title: "星光组", range: "TOP16", upTo: 16 },
  { title: "高飞组", range: "TOP32", upTo: 32 },
  { title: "梦想组", range: "TOP48", upTo: 48 },
  { title: "未来组", range: "TOP66", upTo: 66 },
];

const YEAR_TABS: readonly typeof ALL_ELECTIONS[number][] = [...ALL_ELECTIONS].reverse();
const ELECTION_ACCENT = "#ef4444";
const NEWCOMER_ACCENT = "#7467c7";
const GOLD = "#f5b400";
const INK = "#1f1b2e";
const SECONDARY = "#68617c";
const BORDER_LIGHTER = "rgba(116,103,199,0.10)";

const RANK_CHANGE_COLORS: Record<RankChange["kind"], string> = {
  up: "#67c23a",
  down: "#f56c6c",
  same: "#68617c",
  new: "#7467c7",
  return: "#ef4444",
};

/** 原版 fluid(min,max)：以窗口高 641~900 线性插值，最矮/最高夹住并可上浮到 1.4 倍。 */
function fluid(min: number, max: number): number {
  const height = windowSize().height;
  const safe = Number.isFinite(height) ? height : 900;
  const step = Math.min(1.4, Math.max(0, (safe - 641) / 259));
  return Math.round(min + (max - min) * step);
}

function hexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [104, 97, 124];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function alphaColor(hex: string, alpha: number): string {
  const [r, g, b] = hexRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** color-mix(in srgb, hex weight%, other)：weight 为 hex 的占比。 */
function mixColor(hex: string, other: string, weight: number): string {
  const a = hexRgb(hex);
  const b = hexRgb(other);
  const parts = a.map((value, index) => Math.round(value * weight + b[index] * (1 - weight)));
  return `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
}

function mixBlack(hex: string): string {
  return mixColor(hex, "#000000", 0.5);
}

function hasVotes(member: ElectionMember): boolean {
  return member.votes !== undefined && member.votes > 0;
}

function avatarAccent(member: ElectionMember): string {
  return electionMedalColor(member.rank) ?? electionGroupColor(member.group);
}

function RankChangeChip(props: { change: RankChange }) {
  const color = () => RANK_CHANGE_COLORS[props.change.kind];
  return (
    <View style={{ alignItems: "center", justifyContent: "center", paddingLeft: 6, paddingRight: 6, borderRadius: 999, backgroundColor: alphaColor(color(), 0.14) }}>
      <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 17, color: mixColor(color(), INK, 0.72) }}>
        {formatRankChange(props.change)}
      </Text>
    </View>
  );
}

function PodiumSpot(props: { member: ElectionMember; change?: RankChange; onOpen: (member: ElectionMember) => void }) {
  const failed = signal(false);
  const champion = () => props.member.rank === 1;
  const medal = () => electionMedalColor(props.member.rank) ?? GOLD;
  const ring = () => electionGroupColor(props.member.group);
  const size = () => champion() ? fluid(128, 164) : fluid(94, 116);
  const baseWidth = () => champion() ? fluid(88, 108) : fluid(72, 88);
  const baseHeight = () => champion() ? fluid(10, 13) : fluid(7, 8);
  const badgeSize = () => fluid(22, 26);
  const avatarUrl = () => electionAvatarUrl(props.member.sid);
  const nameSize = () => champion() ? fluid(19, 22) : fluid(15, 16);
  return (
    <Button
      accessibilityLabel={`election-podium-${props.member.rank}`}
      onPress={() => props.onOpen(props.member)}
      class={`items-center ${MOTION_TRANSFORM}`}
      hoverStyle={{ transform: "translateY(-3px)" }}
      style={{ padding: 0, backgroundColor: "transparent", alignItems: "center", gap: 6, borderRadius: 14 }}
    >
      <If when={champion()}>
        <View class="flex-row items-center" style={{ gap: 5, paddingTop: fluid(2, 3), paddingBottom: fluid(2, 3), paddingLeft: fluid(9, 11), paddingRight: fluid(9, 11), borderRadius: 999, backgroundColor: alphaColor(GOLD, 0.16), backgroundImage: `linear-gradient(160deg, ${alphaColor(GOLD, 0.24)}, ${alphaColor(GOLD, 0.12)})`, borderWidth: 1, borderColor: alphaColor(GOLD, 0.34) }}>
          <Image src={UI_ICONS.crown} style={{ width: 14, height: 14, tintColor: GOLD }} />
          <Text style={{ fontSize: fluid(11, 12), fontWeight: 600, color: mixColor(GOLD, INK, 0.45) }}>御三家</Text>
        </View>
      </If>
      <View style={{ position: "relative", alignItems: "center", paddingTop: champion() ? 30 : 0 }}>
        <If when={champion()}>
          <View style={{ position: "absolute", left: 0, right: 0, top: 0, zIndex: 2, alignItems: "center" }}>
            <Image src={UI_ICONS.crown} style={{ width: 36, height: 36, tintColor: GOLD }} />
          </View>
          <View style={{ position: "absolute", left: -22, right: -22, top: 12, bottom: -14, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${alphaColor(GOLD, 0.24)}, ${alphaColor(GOLD, 0.06)})` }} />
        </If>
        <View style={{ position: "relative", zIndex: 1, width: size(), height: size(), borderRadius: 999, backgroundColor: "#f3f1fa", boxShadow: champion()
          ? [
            { x: 0, y: 0, blur: 0, spread: 3.5, color: GOLD },
            { x: 0, y: 0, blur: 0, spread: 6, color: alphaColor(GOLD, 0.26) },
            { x: 0, y: 10, blur: 26, spread: -10, color: alphaColor(GOLD, 0.68) },
          ]
          : [
            { x: 0, y: 0, blur: 0, spread: 3, color: medal() },
            { x: 0, y: 0, blur: 0, spread: 4.5, color: alphaColor(medal(), 0.28) },
            { x: 0, y: 6, blur: 18, spread: -6, color: alphaColor(medal(), 0.62) },
          ] }}>
          <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: "100%", height: "100%", borderRadius: 999, backgroundColor: "#f5f3fb" }}>
            <Text style={{ fontSize: fluid(38, 48), fontWeight: 700, color: mixBlack(ring()) }}>{Array.from(props.member.name)[0] || "?"}</Text>
            <If when={avatarUrl() !== "" && !failed()}>
              <Image src={avatarUrl()} style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", borderRadius: 999, objectFit: "cover" }} onError={() => failed.set(true)} />
            </If>
          </View>
        </View>
        <If when={!champion()}>
          <View class="items-center justify-center rounded-full" style={{ position: "absolute", right: -2, bottom: -1, zIndex: 2, minWidth: badgeSize(), height: badgeSize(), paddingLeft: fluid(7, 8), paddingRight: fluid(7, 8), backgroundColor: medal(), borderWidth: 2, borderColor: "#ffffff" }}>
            <Text style={{ fontSize: fluid(12, 14), fontWeight: 600, color: "#ffffff" }}>{props.member.rank}</Text>
          </View>
        </If>
      </View>
      <Text style={{ numberOfLines: 1, maxWidth: champion() ? fluid(180, 200) : 140, marginTop: fluid(6, 8), fontSize: nameSize(), fontWeight: 600, lineHeight: nameSize() * 1.3, color: INK, textAlign: "center" }}>
        {props.member.name}
      </Text>
      <View class="flex-row items-center" style={{ gap: 8, marginTop: 2 }}>
        <Text style={{ fontSize: 12, fontWeight: 600, color: mixBlack(ring()) }}>{props.member.group}</Text>
        <If when={hasVotes(props.member)}>
          <Text style={{ fontSize: 12, color: SECONDARY }}>{formatElectionVotes(props.member.votes)}</Text>
        </If>
        <If when={props.change !== undefined}>
          <RankChangeChip change={props.change as RankChange} />
        </If>
      </View>
      <View style={{ width: baseWidth(), height: baseHeight(), marginTop: 10, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${alphaColor(medal(), 0.42)}, ${alphaColor(medal(), 0.16)})` }} />
    </Button>
  );
}

function ElectionRankCard(props: { member: ElectionMember; change?: RankChange; onOpen: (member: ElectionMember) => void }) {
  const hoveredState = signal(false);
  const failed = signal(false);
  const hovered = () => hoveredState();
  const accent = () => avatarAccent(props.member);
  const ring = () => electionGroupColor(props.member.group);
  const size = () => fluid(100, 112);
  const avatarUrl = () => electionAvatarUrl(props.member.sid);
  const medal = () => electionMedalColor(props.member.rank);
  return (
    <View
      onMouseEnter={() => hoveredState.set(true)}
      onMouseLeave={() => hoveredState.set(false)}
      class={`items-center ${MOTION_SURFACE} ${MOTION_TRANSFORM}`}
      style={{
        position: "relative",
        flex: 1,
        minWidth: 0,
        paddingTop: 12,
        paddingBottom: 10,
        paddingLeft: 8,
        paddingRight: 8,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: hovered() ? alphaColor(accent(), 0.22) : "transparent",
        backgroundColor: hovered() ? "rgba(255,255,255,0.86)" : "transparent",
        boxShadow: hovered()
          ? [
            { x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.05)" },
            { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
          ]
          : undefined,
        transform: hovered() ? "translateY(-2px)" : "translateY(0px)",
      }}
    >
      <Button
        accessibilityLabel={`election-member-${props.member.rank}`}
        onPress={() => props.onOpen(props.member)}
        class="items-center"
        style={{ position: "relative", width: "100%", padding: 0, backgroundColor: "transparent" }}
      >
        <If when={props.change !== undefined}>
          <View style={{ position: "absolute", top: -6, right: -2, zIndex: 3 }}>
            <RankChangeChip change={props.change as RankChange} />
          </View>
        </If>
        <View style={{ position: "relative", width: size(), height: size() }}>
          <View style={{
            width: "100%",
            height: "100%",
            borderRadius: 999,
            padding: 3,
            backgroundColor: "#ffffff",
            borderWidth: 2,
            borderColor: hovered() ? accent() : alphaColor(accent(), 0.78),
            boxShadow: hovered()
              ? [{ x: 0, y: 8, blur: 20, spread: -6, color: alphaColor(accent(), 0.58) }]
              : [{ x: 0, y: 4, blur: 14, spread: -6, color: alphaColor(accent(), 0.45) }],
            transform: hovered() ? "scale(1.03)" : "scale(1)",
          }}>
            <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: "100%", height: "100%", borderRadius: 999, backgroundColor: alphaColor(ring(), 0.12) }}>
              <Text style={{ fontSize: Math.round(size() * 32 / 100), fontWeight: 700, color: mixBlack(ring()) }}>{Array.from(props.member.name)[0] || "?"}</Text>
              <If when={avatarUrl() !== "" && !failed()}>
                <Image src={avatarUrl()} style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", borderRadius: 999, objectFit: "cover" }} onError={() => failed.set(true)} />
              </If>
            </View>
          </View>
          <View class="items-center justify-center rounded-full" style={{ position: "absolute", right: -2, bottom: 0, zIndex: 2, minWidth: 22, height: 22, paddingLeft: 6, paddingRight: 6, backgroundColor: medal() ?? "#f3f1fa", borderWidth: 2, borderColor: "#ffffff" }}>
            <Text style={{ fontSize: 12, fontWeight: 600, color: medal() ? "#ffffff" : INK }}>{props.member.rank}</Text>
          </View>
        </View>
        <View class="items-center" style={{ width: "100%", marginTop: 12, paddingLeft: 4, paddingRight: 4, gap: 3 }}>
          <Text style={{ numberOfLines: 1, width: "100%", textAlign: "center", fontSize: 14, fontWeight: 600, color: INK }}>
            {props.member.name}
          </Text>
          <View class="flex-row flex-wrap items-center justify-center" style={{ gap: 5 }}>
            <View style={{ paddingLeft: 7, paddingRight: 7, borderRadius: 999, backgroundColor: alphaColor(ring(), 0.14) }}>
              <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 17, color: mixBlack(ring()) }}>{props.member.group}</Text>
            </View>
            <If when={hasVotes(props.member)}>
              <Text style={{ fontSize: 10, lineHeight: 17, color: SECONDARY }}>{formatElectionVotes(props.member.votes)}</Text>
            </If>
          </View>
        </View>
      </Button>
    </View>
  );
}

export function ElectionsPage() {
  const ordinal = signal<number>(LATEST_ELECTION.ordinal);
  const tab = signal<ElectionListTab>("members");
  const query = signal("");
  let scrollRef: ScrollRef | undefined;
  const historyMember = signal<ElectionMember | null>(null);
  function openHistory(member: ElectionMember) {
    historyMember.set(member);
  }
  function closeHistory() {
    historyMember.set(null);
  }
  function jumpToHistoryYear(year: number) {
    const target = ALL_ELECTIONS.find((item) => item.year === year);
    if (target) ordinal.set(target.ordinal);
    historyMember.set(null);
  }

  const selected = () => findElection(ordinal());
  const activeTab = (): ElectionListTab => tab() === "newcomers" && selected().newcomers.length === 0 ? "members" : tab();
  const sourceTotal = () => electionMembers(selected(), activeTab()).length;
  const activeMembers = () => filterElectionMembers(electionMembers(selected(), activeTab()), query());

  function selectElection(nextOrdinal: number) {
    ordinal.set(nextOrdinal);
    tab.set("members");
    query.set("");
  }

  // 对齐原版 auto-fill(minmax(136px, 1fr))：1140 窗口 7 列、1360 窗口 9 列。
  const columns = () => gridColumnCount(windowSize().width, 9, 136, 8);
  const rowsOf = (list: ElectionMember[]) => {
    const out: ElectionMember[][] = [];
    for (let index = 0; index < list.length; index += columns()) out.push(list.slice(index, index + columns()));
    return out;
  };
  const sections = () => {
    const list = activeMembers().slice().sort((a, b) => a.rank - b.rank);
    if (activeTab() !== "members") return list.length ? [{ title: "", range: "", members: list }] : [];
    // 原版御三家只在领奖台展示，榜单分区从第四名开始
    const rest = list.filter((member) => member.rank > 3);
    const out: { title: string; range: string; members: ElectionMember[] }[] = [];
    let from = 0;
    for (const rule of SECTION_RULES) {
      const chunk = rest.filter((member) => member.rank > from && member.rank <= rule.upTo);
      from = rule.upTo;
      if (chunk.length) out.push({ title: rule.title, range: rule.range, members: chunk });
    }
    const tail = rest.filter((member) => member.rank > from);
    if (tail.length) out.push({ title: "总选排名", range: `TOP${tail[tail.length - 1].rank}`, members: tail });
    return out;
  };
  const listCount = () => sections().reduce((sum, section) => sum + section.members.length, 0);
  const changeFor = (member: ElectionMember) => rankChange(member.userId, member.rank, selected().ordinal, ALL_ELECTIONS);
  const podium = () => {
    const top = selected().members.slice().sort((a, b) => a.rank - b.rank).slice(0, 3);
    const order: ElectionMember[] = [];
    const center = top.find((item) => item.rank === 1);
    const second = top.find((item) => item.rank === 2);
    const third = top.find((item) => item.rank === 3);
    if (second) order.push(second);
    if (center) order.push(center);
    if (third) order.push(third);
    return order;
  };

  effect(() => {
    const scrollerGetter = () => scrollRef;
    registerPageScroller("elections", scrollerGetter);
    return () => { unregisterPageScroller("elections", scrollerGetter); };
  });

  function switchTab(next: ElectionListTab) {
    tab.set(next);
    query.set("");
  }

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      {/* 左上浮动届次年份 Tab：最新一届在最左，总选红渐变 */}
      <View class="flex-row items-center" style={{ position: "absolute", left: 12, top: 12, zIndex: 6, padding: 4, gap: 3, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: BORDER_LIGHTER, backdropFilter: "blur(18px) saturate(165%)", boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }] }}>
        {YEAR_TABS.map((election) => {
          const active = ordinal() === election.ordinal;
          return (
            <Button
              accessibilityLabel={`election-edition-${election.ordinal}`}
              onPress={() => selectElection(election.ordinal)}
              hoverStyle={active ? undefined : { backgroundColor: "rgba(116,103,199,0.08)" }}
              class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
              style={{
                height: fluid(28, 32),
                paddingLeft: fluid(12, 16),
                paddingRight: fluid(12, 16),
                backgroundColor: "transparent",
                backgroundImage: active ? `linear-gradient(135deg, ${mixColor(ELECTION_ACCENT, "#ffffff", 0.82)}, ${ELECTION_ACCENT})` : undefined,
                boxShadow: active ? [{ x: 0, y: 4, blur: 14, spread: -4, color: alphaColor(ELECTION_ACCENT, 0.58) }] : undefined,
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: active ? 600 : 500, color: active ? "#ffffff" : SECONDARY }}>{election.year}</Text>
            </Button>
          );
        })}
      </View>

      <Scroll
        ref={(node) => { scrollRef = node ?? undefined; }}
        class="flex-1 min-h-0"
        testID="elections-scroll"
        onScroll={(event) => { reportPageScroll("elections", event); }}
      >
        <View class="items-center" style={{ paddingLeft: 28, paddingRight: 28, paddingTop: 62, paddingBottom: 24 + dockReserve(windowSize().height) }}>
          {/* 原版加冕领奖台：亚军 / 冠军 / 季军 */}
          <View style={{
            width: "100%",
            alignItems: "center",
            gap: fluid(14, 22),
            paddingTop: fluid(16, 24),
            paddingBottom: fluid(18, 26),
            paddingLeft: 30,
            paddingRight: 30,
            borderRadius: 18,
            borderWidth: 1,
            borderColor: alphaColor(GOLD, 0.36),
            backgroundColor: "#ffffff",
            overflow: "hidden",
            boxShadow: [
              { x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.05)" },
              { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
            ],
          }}>
            <View style={{ position: "absolute", left: -140, top: -140, width: 460, height: 420, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${alphaColor(ELECTION_ACCENT, 0.15)}, ${alphaColor(ELECTION_ACCENT, 0)})` }} />
            <View style={{ position: "absolute", right: -100, bottom: -140, width: 340, height: 340, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${alphaColor(GOLD, 0.12)}, ${alphaColor(GOLD, 0)})` }} />
            <View class="items-center">
              <Text style={{ fontSize: 16, fontWeight: 600, color: INK }}>{selected().theme}</Text>
              <Text style={{ marginTop: 5, fontSize: 12, color: SECONDARY }}>{`${selected().year} 年度 · ${formatElectionDate(selected().date)} · 入选 ${selected().members.length} 人`}</Text>
            </View>
            <View class="flex-row flex-wrap items-end justify-center" style={{ width: "100%", columnGap: 36, rowGap: 18 }}>
              {podium().map((member) => <PodiumSpot member={member} change={changeFor(member)} onOpen={openHistory} />)}
            </View>
          </View>

          {/* 总选排名 / 新人榜 并列 Tab + 搜索胶囊 */}
          <View style={{ width: "100%", position: "relative", height: 34, marginTop: fluid(16, 24), marginBottom: fluid(12, 16) }}>
            <View class="flex-row items-center justify-center" style={{ position: "absolute", left: 0, right: 0, top: 0, height: 34, gap: 10 }}>
              <Button
                accessibilityLabel="elections-tab-members"
                onPress={() => switchTab("members")}
                hoverStyle={activeTab() === "members" ? undefined : { borderColor: alphaColor(ELECTION_ACCENT, 0.42) }}
                class={`flex-row items-center rounded-full ${MOTION_SURFACE}`}
                style={{
                  gap: 7,
                  paddingTop: fluid(6, 7),
                  paddingBottom: fluid(6, 7),
                  paddingLeft: fluid(14, 17),
                  paddingRight: fluid(14, 17),
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: activeTab() === "members" ? "transparent" : BORDER_LIGHTER,
                  backgroundColor: "#ffffff",
                  backgroundImage: activeTab() === "members" ? `linear-gradient(145deg, ${mixColor(ELECTION_ACCENT, "#ffffff", 0.82)}, ${ELECTION_ACCENT})` : undefined,
                  boxShadow: activeTab() === "members" ? [{ x: 0, y: 4, blur: 14, spread: -4, color: alphaColor(ELECTION_ACCENT, 0.58) }] : undefined,
                }}
              >
                <Text style={{ fontSize: fluid(12, 13), fontWeight: 600, color: activeTab() === "members" ? "#ffffff" : "#433d57" }}>总选排名</Text>
                <View class="items-center justify-center" style={{ paddingLeft: 7, paddingRight: 7, borderRadius: 999, backgroundColor: activeTab() === "members" ? "rgba(255,255,255,0.20)" : alphaColor(ELECTION_ACCENT, 0.13) }}>
                  <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 17, color: activeTab() === "members" ? "#ffffff" : mixColor(ELECTION_ACCENT, INK, 0.78) }}>{`TOP${selected().members.length}`}</Text>
                </View>
              </Button>
              <If when={selected().newcomers.length > 0}>
                <Button
                  accessibilityLabel="elections-tab-newcomers"
                  onPress={() => switchTab("newcomers")}
                  hoverStyle={activeTab() === "newcomers" ? undefined : { borderColor: alphaColor(NEWCOMER_ACCENT, 0.42) }}
                  class={`flex-row items-center rounded-full ${MOTION_SURFACE}`}
                  style={{
                    gap: 7,
                    paddingTop: fluid(6, 7),
                    paddingBottom: fluid(6, 7),
                    paddingLeft: fluid(14, 17),
                    paddingRight: fluid(14, 17),
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: activeTab() === "newcomers" ? "transparent" : BORDER_LIGHTER,
                    backgroundColor: "#ffffff",
                    backgroundImage: activeTab() === "newcomers" ? `linear-gradient(145deg, ${mixColor(NEWCOMER_ACCENT, "#ffffff", 0.82)}, ${NEWCOMER_ACCENT})` : undefined,
                    boxShadow: activeTab() === "newcomers" ? [{ x: 0, y: 4, blur: 14, spread: -4, color: alphaColor(NEWCOMER_ACCENT, 0.58) }] : undefined,
                  }}
                >
                  <Text style={{ fontSize: fluid(12, 13), fontWeight: 600, color: activeTab() === "newcomers" ? "#ffffff" : "#433d57" }}>新人榜</Text>
                  <View class="items-center justify-center" style={{ paddingLeft: 7, paddingRight: 7, borderRadius: 999, backgroundColor: activeTab() === "newcomers" ? "rgba(255,255,255,0.20)" : alphaColor(NEWCOMER_ACCENT, 0.13) }}>
                    <Text style={{ fontSize: 10, fontWeight: 600, lineHeight: 17, color: activeTab() === "newcomers" ? "#ffffff" : mixColor(NEWCOMER_ACCENT, INK, 0.78) }}>{`TOP${selected().newcomers.length}`}</Text>
                  </View>
                </Button>
              </If>
            </View>
            <View class="flex-row items-center" style={{ position: "absolute", right: 0, top: 0, height: 34, gap: 8, paddingLeft: 12, paddingRight: 6, borderRadius: 999, backgroundColor: "rgba(255,255,255,0.84)", borderWidth: 1, borderColor: BORDER_LIGHTER, backdropFilter: "blur(18px) saturate(165%)", boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }] }}>
              <Text style={{ fontSize: 14, color: "#8e87a3" }}>⌕</Text>
              <Input testID="elections-search" accessibilityLabel="搜索总选成员" value={query()} onChange={(event) => query.set(event.value)} placeholder="搜索姓名、团体或名次…" style={{ width: 200, height: 32, paddingLeft: 0, paddingRight: 0, fontSize: 12.5, color: INK, backgroundColor: "transparent" }} />
              <Button accessibilityLabel="elections-clear-search" onPress={() => query.set("")} disabled={query() === ""} class="items-center justify-center rounded-full" style={{ width: 18, height: 18, backgroundColor: query() === "" ? "transparent" : "#ece9f6" }}><Text style={{ fontSize: 11, color: query() === "" ? "#c6c0d5" : SECONDARY }}>×</Text></Button>
            </View>
          </View>

          <If when={listCount() > 0}>
            <View testID="elections-list" style={{ width: "100%" }}>
              {sections().map((section) => (
                <View style={{ width: "100%" }}>
                  <If when={section.title !== ""}>
                    <View class="flex-row items-center" style={{ marginTop: fluid(12, 20), marginBottom: fluid(8, 12), gap: 8 }}>
                      <View style={{ width: 3, height: fluid(13, 15), borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${mixColor(ELECTION_ACCENT, "#ffffff", 0.70)}, ${ELECTION_ACCENT})` }} />
                      <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>{section.title}</Text>
                      <View class="items-center justify-center" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, borderRadius: 999, backgroundColor: alphaColor(ELECTION_ACCENT, 0.12) }}>
                        <Text style={{ fontSize: 11, fontWeight: 600, lineHeight: 16.5, color: mixColor(ELECTION_ACCENT, INK, 0.74) }}>{section.range}</Text>
                      </View>
                      <View style={{ flex: 1, height: 1, marginLeft: 8, backgroundColor: alphaColor(ELECTION_ACCENT, 0.26), backgroundImage: `linear-gradient(90deg, ${alphaColor(ELECTION_ACCENT, 0.26)}, ${alphaColor(ELECTION_ACCENT, 0)})` }} />
                    </View>
                  </If>
                  {rowsOf(section.members).map((row) => (
                    <View class="flex-row items-start" style={{ gap: 8, marginTop: fluid(8, 10) }}>
                      {row.map((member) => (
                        <ElectionRankCard
                          member={member}
                          change={activeTab() === "members" ? changeFor(member) : undefined}
                          onOpen={openHistory}
                        />
                      ))}
                      {Array.from({ length: Math.max(0, columns() - row.length) }).map(() => <View style={{ flex: 1 }} />)}
                    </View>
                  ))}
                </View>
              ))}
            </View>
          </If>

          <If when={listCount() === 0}>
            <View class="items-center justify-center" style={{ paddingTop: 60, paddingBottom: 80, gap: 8 }}>
              <View class="items-center justify-center rounded-full" style={{ width: 92, height: 92, marginBottom: 6, backgroundColor: "#f1effb" }}><Text style={{ fontSize: 34, color: "#b4aecb" }}>♛︎</Text></View>
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>{sourceTotal() === 0 ? "本届没有新人榜记录" : query().trim() ? "没有匹配的排名记录" : "没有记录"}</Text>
              <Text style={{ fontSize: 12, color: SECONDARY }}>{sourceTotal() === 0 ? "可切换回「总选排名」浏览本届完整名单。" : "试试清除关键词，或切换到另一榜单。"}</Text>
            </View>
          </If>
        </View>
      </Scroll>

      <If when={historyMember() !== null}>
        <ElectionHistoryModal
          member={() => historyMember() as ElectionMember}
          currentYear={() => selected().year}
          onClose={closeHistory}
          onSelectYear={jumpToHistoryYear}
        />
      </If>
    </View>
  );
}
