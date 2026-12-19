/** Pure helpers for the migrated historical general-election rankings. */

import { ELECTIONS, type Election, type ElectionMember } from "./election-data";

export type { Election, ElectionMember };
export type ElectionListTab = "members" | "newcomers";

export const ALL_ELECTIONS: readonly Election[] = ELECTIONS;
export const LATEST_ELECTION: Election = ELECTIONS[ELECTIONS.length - 1];

export function findElection(ordinal: number): Election {
  return ELECTIONS.find((election) => election.ordinal === ordinal) ?? LATEST_ELECTION;
}

/** Official member avatar URL used by the original election podium/rank cards. */
export function electionAvatarUrl(sid?: string): string {
  return sid ? `https://www.snh48.com/images/member/zp_${sid}.jpg` : "";
}

export function electionMembers(election: Election, tab: ElectionListTab): ElectionMember[] {
  return tab === "members" ? election.members : election.newcomers;
}

export function filterElectionMembers(members: readonly ElectionMember[], query: string): ElectionMember[] {
  const term = query.trim().toLowerCase();
  if (!term) return [...members];
  return members.filter((member) => {
    const text = `${member.rank} ${member.name} ${member.group}`.toLowerCase();
    return text.includes(term);
  });
}

const ELECTION_GROUP_COLORS: Record<string, string> = {
  SNH48: "#8FD3F6",
  BEJ48: "#FE2472",
  GNZ48: "#ABCA14",
  CKG48: "#FFBA07",
  CGT48: "#D21217",
  SHY48: "#5b8def",
  IDFT: "#9b8ec4",
};

/** 总选用原版团色（与成员页旧映射不同，以 v0.2.7 Constants.GroupTabs 为准）。 */
export function electionGroupColor(group: string): string {
  return ELECTION_GROUP_COLORS[group] ?? "#68617c";
}

/** 原版 dayjs `YYYY.MM.DD` 日期格式；解析失败原样返回。 */
export function formatElectionDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
  return match ? `${match[1]}.${match[2]}.${match[3]}` : date;
}

export function formatElectionVotes(votes: number | undefined): string {
  if (votes === undefined || !Number.isFinite(votes)) return "未公布票数";
  const rounded = Math.round(votes * 10) / 10;
  const [integer, decimal] = String(rounded).split(".");
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return decimal ? `${grouped}.${decimal} 票` : `${grouped} 票`;
}

export function electionTotals() {
  let ranked = 0;
  let newcomers = 0;
  for (const election of ELECTIONS) {
    ranked += election.members.length;
    newcomers += election.newcomers.length;
  }
  return {
    editions: ELECTIONS.length,
    ranked,
    newcomers,
    earliestYear: ELECTIONS[0]?.year ?? 0,
    latestYear: LATEST_ELECTION?.year ?? 0,
  };
}

export function rankBadgeColor(rank: number): string {
  if (rank === 1) return "#c8962f";
  if (rank === 2) return "#7e8f9a";
  if (rank === 3) return "#a66a43";
  return "#52675b";
}

/** 入选分组名：按官网名次段（TOP16 星光 / TOP32 高飞 / TOP48 梦想 / TOP66 未来）。 */
export function sectionTitleOf(rank: number): string {
  if (rank <= 16) return "星光组";
  if (rank <= 32) return "高飞组";
  if (rank <= 48) return "梦想组";
  if (rank <= 66) return "未来组";
  return "";
}

/** 前三名奖牌色。 */
export function electionMedalColor(rank: number): string | undefined {
  if (rank === 1) return "#f5b400";
  if (rank === 2) return "#94a3b8";
  if (rank === 3) return "#d97736";
  return undefined;
}

export type RankChange =
  | { kind: "up" | "down"; delta: number }
  | { kind: "same" | "new" | "return" };

/** 与上一届相比的名次变动；首届没有可比较对象。 */
export function rankChange(
  userId: number,
  rank: number,
  ordinal: number,
  elections: readonly Election[],
): RankChange | undefined {
  const index = elections.findIndex((item) => item.ordinal === ordinal);
  if (index <= 0) return undefined;
  const previous = elections[index - 1].members.find((member) => member.userId === userId);
  if (previous) {
    const delta = previous.rank - rank;
    if (delta > 0) return { kind: "up", delta };
    if (delta < 0) return { kind: "down", delta: -delta };
    return { kind: "same" };
  }
  const everRanked = elections
    .slice(0, index - 1)
    .some((item) => item.members.some((member) => member.userId === userId));
  return { kind: everRanked ? "return" : "new" };
}

export function formatRankChange(change: RankChange): string {
  switch (change.kind) {
    case "up":
      return `▲${change.delta}`;
    case "down":
      return `▼${change.delta}`;
    case "same":
      return "—";
    case "new":
      return "NEW";
    case "return":
      return "回归";
  }
}

export interface ElectionHistoryEntry {
  ordinal: number;
  year: number;
  theme: string;
  rank?: number;
  votes?: number;
  group?: string;
  newcomerRank?: number;
  change?: RankChange;
}

/** 某成员在全部届次的履历，按届数升序；缺席届次保留以支持走势图断线。 */
export function memberHistory(userId: number, elections: readonly Election[]): ElectionHistoryEntry[] {
  return elections.map((election) => {
    const member = election.members.find((item) => item.userId === userId);
    const newcomer = election.newcomers.find((item) => item.userId === userId);
    return {
      ordinal: election.ordinal,
      year: election.year,
      theme: election.theme,
      rank: member?.rank,
      votes: member?.votes,
      group: member?.group ?? newcomer?.group,
      newcomerRank: newcomer?.rank,
      change: member ? rankChange(userId, member.rank, election.ordinal, elections) : undefined,
    };
  });
}

export function latestHistoryGroup(
  history: readonly ElectionHistoryEntry[],
  fallback: string,
): string {
  const ranked = history.filter((entry) => entry.rank || entry.newcomerRank).reverse();
  return ranked.find((entry) => entry.group)?.group ?? fallback;
}

export interface ElectionHistoryStats {
  count: number;
  best?: ElectionHistoryEntry;
  topVotes?: ElectionHistoryEntry;
  newcomerCount: number;
}

export function electionHistoryStats(history: readonly ElectionHistoryEntry[]): ElectionHistoryStats {
  const mainEntries = history.filter((entry) => entry.rank);
  let best: ElectionHistoryEntry | undefined;
  let topVotes: ElectionHistoryEntry | undefined;
  for (const entry of mainEntries) {
    if (!best || entry.rank! < best.rank!) best = entry;
    if (entry.votes && (!topVotes || entry.votes > topVotes.votes!)) topVotes = entry;
  }
  return {
    count: mainEntries.length,
    best,
    topVotes,
    newcomerCount: history.filter((entry) => entry.newcomerRank).length,
  };
}

export const ELECTION_CHART = { width: 560, height: 210, left: 40, right: 18, top: 24, bottom: 30 };
export const ELECTION_RANK_BOUNDARIES = [16, 32, 48, 66] as const;

export interface ElectionChartPoint {
  key: number;
  year: number;
  x: number;
  y: number;
  rank: number;
  current: boolean;
  medal?: string;
}

export interface ElectionChartTick {
  year: number;
  x: number;
  ranked: boolean;
  current: boolean;
}

export interface ElectionChartGridLine {
  y: number;
  rank: number;
}

export interface ElectionChartSegment {
  key: string;
  points: Array<{ x: number; y: number }>;
}

export interface ElectionHistoryChart {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  yMax: number;
  currentX?: number;
  gridLines: ElectionChartGridLine[];
  points: ElectionChartPoint[];
  segments: ElectionChartSegment[];
  yearTicks: ElectionChartTick[];
}

/** 履历名次走势几何：与 Electron 版相同的 560×210 坐标系、分段与纵轴分组刻度。 */
export function electionHistoryChart(
  history: readonly ElectionHistoryEntry[],
  currentYear: number,
): ElectionHistoryChart {
  const { width, height, left, right, top, bottom } = ELECTION_CHART;
  const mainEntries = history.filter((entry) => entry.rank);
  const worst = Math.max(1, ...mainEntries.map((entry) => entry.rank!));
  const yMax = ELECTION_RANK_BOUNDARIES.find((boundary) => worst <= boundary) ?? worst;
  const spanX = width - left - right;
  const spanY = height - top - bottom;
  const xOf = (index: number): number => {
    const count = history.length;
    return count <= 1 ? left + spanX / 2 : left + (index * spanX) / (count - 1);
  };
  const yOf = (rank: number): number => top + ((rank - 1) / (yMax - 1)) * spanY;

  const points: ElectionChartPoint[] = history.flatMap((entry, index) => entry.rank
    ? [{
        key: entry.year,
        year: entry.year,
        x: xOf(index),
        y: yOf(entry.rank),
        rank: entry.rank,
        current: entry.year === currentYear,
        medal: electionMedalColor(entry.rank),
      }]
    : []);

  const segments: ElectionChartSegment[] = [];
  let run: Array<{ x: number; y: number }> = [];
  let runStart = 0;
  const flushRun = () => {
    if (run.length > 1) {
      segments.push({
        key: `${history[runStart]?.year ?? ""}-${history[runStart + run.length - 1]?.year ?? ""}`,
        points: run,
      });
    }
    run = [];
  };
  history.forEach((entry, index) => {
    if (entry.rank) {
      if (run.length === 0) runStart = index;
      run.push({ x: xOf(index), y: yOf(entry.rank) });
      return;
    }
    flushRun();
  });
  flushRun();

  const yearTicks: ElectionChartTick[] = history.map((entry, index) => ({
    year: entry.year,
    x: xOf(index),
    ranked: !!entry.rank,
    current: entry.year === currentYear,
  }));

  return {
    width,
    height,
    left,
    right,
    top,
    bottom,
    yMax,
    currentX: yearTicks.find((tick) => tick.current)?.x,
    gridLines: [1, ...ELECTION_RANK_BOUNDARIES.filter((boundary) => boundary <= yMax)].map((rank) => ({ rank, y: yOf(rank) })),
    points,
    segments,
    yearTicks,
  };
}
