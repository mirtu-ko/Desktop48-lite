/**
 * 公演 → B 站官方直播间号：离线线索只用来排候选优先级，是否该接弹幕由实时房间信息裁决。
 * 移植自 `archive/tauri-v0.2.8` 的 `utils/bilibili-room.ts`。
 */
import type { BilibiliLiveQuality, BilibiliRoomInfo } from "desktop48-native";
import { SHOW_GROUP_TABS } from "../shows/show-view";

export const BILIBILI_GROUP_ROOMS: Record<string, number> = {
  SNH48: 63727,
  BEJ48: 383045,
  GNZ48: 391199,
  CKG48: 6015846,
  CGT48: 27848865,
};

export interface BilibiliRoomHint {
  groupId?: number;
  teamNames?: string[];
  texts?: string[];
}

export const BILIBILI_QN_LABELS: Record<number, string> = {
  30000: "杜比",
  20000: "4K",
  10000: "原画",
  401: "蓝光·杜比",
  400: "蓝光",
  250: "超清",
  150: "高清",
  80: "流畅",
};

export function formatBilibiliQnLabel(qn: number): string {
  return BILIBILI_QN_LABELS[qn] ?? `画质 ${qn}`;
}

export function formatBilibiliOnline(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value >= 100_000_000) {
    const text = (value / 100_000_000).toFixed(1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text}亿`;
  }
  if (value >= 10_000) {
    const text = (value / 10_000).toFixed(1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text}万`;
  }
  return String(Math.floor(value));
}

const TEAM_GROUP: Record<string, string> = {
  "TEAM SII": "SNH48",
  "TEAM NII": "SNH48",
  "TEAM HII": "SNH48",
  "TEAM X": "SNH48",
  "TEAM B": "BEJ48",
  "TEAM E": "BEJ48",
  "TEAM J": "BEJ48",
  "TEAM NIII": "GNZ48",
  "TEAM G": "GNZ48",
  "TEAM Z": "GNZ48",
  "TEAM K": "CKG48",
};
const TEAM_NAMES = Object.keys(TEAM_GROUP).sort((a, b) => b.length - a.length);
const DECORATION_RE = /[\s《》〈〉【】「」『』·・:：;；、,，.。!！?？\-—_/\\|()（）[\]{}'"“”‘’]+/g;
const FULL_WIDTH_RE = /[\uFF01-\uFF5E]/g;
const MIN_PHRASE_LENGTH = 4;
const GENERIC_PHRASES = new Set(["剧场公演", "生日公演", "特别公演", "联合公演", "原创公演", "剧目公演"]);
const ORDINAL_SEGMENT_RE = /^第.{1,3}场$|^[上下]半场$|^首演$|^末场$|^巡演$/;

export function normalizeRoomText(text: string): string {
  return text
    .replace(FULL_WIDTH_RE, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .toUpperCase()
    .replace(DECORATION_RE, "");
}

const GROUP_LABELS = SHOW_GROUP_TABS.map((tab) => tab.label);
const NORMALIZED_GROUPS = GROUP_LABELS.map((label) => normalizeRoomText(label));
const NORMALIZED_TEAMS = TEAM_NAMES.map((team) => normalizeRoomText(team));
const TEAM_FRAGMENTS = new Set(["TEAM", ...NORMALIZED_TEAMS.map((team) => team.replace(/^TEAM/, ""))]);

interface RoomEvidence {
  segmentHits: number;
  rank: 0 | 1 | 2;
  teamHits: number;
  phraseHits: number;
}

function groupLabelOf(groupId: number | undefined): string | undefined {
  if (groupId === undefined) return undefined;
  return SHOW_GROUP_TABS.find((tab) => tab.key === String(groupId))?.label;
}

function roomIdOfGroupLabel(label: string | undefined): number | undefined {
  return label ? BILIBILI_GROUP_ROOMS[label] : undefined;
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

function hintHaystack(hint: BilibiliRoomHint): string {
  const parts = [...(hint.texts ?? []), ...(hint.teamNames ?? [])].filter((text): text is string => !!text);
  return normalizeRoomText(parts.join(" "));
}

function stageSegments(texts: string[]): string[] {
  const segments: string[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(/《([^》]+)》/g)) {
      const segment = normalizeRoomText(match[1]);
      if (GENERIC_PHRASES.has(segment) || ORDINAL_SEGMENT_RE.test(segment)) continue;
      pushUnique(segments, segment);
    }
  }
  return segments;
}

function hasNamedStage(title: string): boolean {
  for (const match of title.matchAll(/《([^》]+)》/g)) {
    const segment = normalizeRoomText(match[1]);
    if (segment && !GENERIC_PHRASES.has(segment) && !ORDINAL_SEGMENT_RE.test(segment)) return true;
  }
  return false;
}

function stagePhrases(texts: string[]): string[] {
  const phrases: string[] = [];
  for (const text of texts) {
    for (const raw of text.split(DECORATION_RE)) {
      const phrase = normalizeRoomText(raw);
      if (phrase.length < MIN_PHRASE_LENGTH) continue;
      if (
        GENERIC_PHRASES.has(phrase) ||
        ORDINAL_SEGMENT_RE.test(phrase) ||
        NORMALIZED_GROUPS.includes(phrase) ||
        NORMALIZED_TEAMS.includes(phrase) ||
        TEAM_FRAGMENTS.has(phrase)
      ) continue;
      pushUnique(phrases, phrase);
    }
  }
  return phrases;
}

function stageTeams(hint: BilibiliRoomHint, texts: string[]): string[] {
  const teams: string[] = [];
  for (const name of hint.teamNames ?? []) {
    const team = normalizeRoomText(name);
    if (/^TEAM[A-Z0-9]+$/.test(team)) pushUnique(teams, team);
  }
  const haystack = normalizeRoomText(texts.join(" "));
  for (const team of NORMALIZED_TEAMS) {
    if (haystack.includes(team)) pushUnique(teams, team);
  }
  return teams;
}

function candidateRank(roomId: number, hint: BilibiliRoomHint, haystack: string): 0 | 1 | 2 {
  if (roomIdOfGroupLabel(groupLabelOf(hint.groupId)) === roomId) return 2;
  for (const label of GROUP_LABELS) {
    if (BILIBILI_GROUP_ROOMS[label] === roomId && haystack.includes(normalizeRoomText(label))) return 1;
  }
  for (const team of TEAM_NAMES) {
    if (BILIBILI_GROUP_ROOMS[TEAM_GROUP[team]] === roomId && haystack.includes(normalizeRoomText(team))) return 1;
  }
  return 0;
}

const GROUP_ORDER = new Map(Object.values(BILIBILI_GROUP_ROOMS).map((roomId, index) => [roomId, index]));
function groupOrder(roomId: number): number {
  return GROUP_ORDER.get(roomId) ?? GROUP_ORDER.size;
}

function compareEvidence(a: RoomEvidence, b: RoomEvidence): number {
  return a.segmentHits - b.segmentHits
    || a.rank - b.rank
    || a.teamHits - b.teamHits
    || a.phraseHits - b.phraseHits;
}

/** 从实时房间信息里挑出该公演的房间；没有证据 / 全部落空返回 undefined。 */
export function pickBilibiliRoom(
  infos: BilibiliRoomInfo[],
  hint: BilibiliRoomHint,
  options?: { liveOnly?: boolean },
): number | undefined {
  const texts = (hint.texts ?? []).filter((text): text is string => !!text?.trim());
  const segments = stageSegments(texts);
  const phrases = stagePhrases(texts);
  const teams = stageTeams(hint, texts);
  const haystack = hintHaystack(hint);
  const hasTitleEvidence = segments.length > 0 || phrases.length > 0;

  let best: { roomId: number; evidence: RoomEvidence } | undefined;
  for (const info of infos) {
    const statusAllowed = options?.liveOnly
      ? info.liveStatus === 1
      : info.liveStatus === 1 || info.liveStatus === 2;
    if (!info.title || !statusAllowed) continue;
    const title = normalizeRoomText(info.title);
    const evidence: RoomEvidence = {
      segmentHits: segments.filter((segment) => title.includes(segment)).length,
      rank: candidateRank(info.roomId, hint, haystack),
      teamHits: teams.filter((team) => title.includes(team)).length,
      phraseHits: phrases.filter((phrase) => title.includes(phrase)).length,
    };
    if (hasTitleEvidence && evidence.segmentHits + evidence.phraseHits === 0) continue;
    if (!hasTitleEvidence && (evidence.rank === 0 || hasNamedStage(info.title))) continue;
    if (!best) {
      best = { roomId: info.roomId, evidence };
      continue;
    }
    const compared = compareEvidence(evidence, best.evidence);
    if (compared > 0 || (compared === 0 && groupOrder(info.roomId) < groupOrder(best.roomId))) {
      best = { roomId: info.roomId, evidence };
    }
  }
  return best?.roomId;
}

export function bilibiliQualityLabel(qn: number, qualities?: readonly BilibiliLiveQuality[]): string {
  return qualities?.find((item) => item.qn === qn)?.label || formatBilibiliQnLabel(qn);
}

/** 整理 B 站会话返回的画质档位：过滤无效/重复，按 qn 降序；缺失时用实际 qn 兜底。 */
export function normalizeBilibiliQualities(result: {
  qn?: number | null;
  qualities?: readonly BilibiliLiveQuality[] | null;
}): BilibiliLiveQuality[] {
  const seen = new Set<number>();
  const list: BilibiliLiveQuality[] = [];
  for (const item of result.qualities ?? []) {
    if (!item || !Number.isInteger(item.qn) || item.qn <= 0 || seen.has(item.qn)) continue;
    seen.add(item.qn);
    list.push({ qn: item.qn, label: item.label || formatBilibiliQnLabel(item.qn) });
  }
  if (list.length === 0 && typeof result.qn === "number" && Number.isInteger(result.qn) && result.qn > 0) {
    list.push({ qn: result.qn, label: formatBilibiliQnLabel(result.qn) });
  }
  return list.sort((a, b) => b.qn - a.qn);
}
