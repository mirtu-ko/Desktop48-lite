/**
 * 播放器孤岛 → NSH 的消息协议。
 *
 * 页面脚本只通过 `post(kind, payload)` 发送 JSON；这里统一校验与归一化字段，
 * 调用方拿到的都是合法类型的 `PlayerMessage`。
 */
export type PlayerMessage =
  | { kind: "ready"; duration: number }
  | { kind: "playing"; currentTime: number }
  | { kind: "paused" }
  | { kind: "buffering" }
  | { kind: "blocked" }
  | { kind: "reconnecting"; attempt: number; message: string }
  | { kind: "exhausted"; message: string }
  | { kind: "error"; message: string }
  | { kind: "ended" }
  | { kind: "tick"; currentTime: number; duration: number }
  | { kind: "meta"; aspect: number }
  | { kind: "engine"; engine: string }
  | { kind: "fullscreen"; active: boolean }
  | { kind: "fullscreen-request" }
  | { kind: "live-action"; action: LiveAction; active: boolean }
  | { kind: "float-task"; task: "record" | "download" }
  | { kind: "live-quality"; qn: number | null }
  | { kind: "danmaku-mode" }
  | { kind: "danmaku-placement"; placement: "left" | "video" }
  | { kind: "danmaku-prefill"; text: string };

export type LiveAction = "compose" | "danmaku" | "float" | "rank" | "controls";

const LIVE_ACTIONS = new Set<LiveAction>(["compose", "danmaku", "float", "rank", "controls"]);

export type PlayerMessageParse =
  | { ok: true; message: PlayerMessage }
  | { ok: false; error: "invalid" | "unknown" };

const KNOWN_KINDS = new Set([
  "ready",
  "playing",
  "paused",
  "buffering",
  "blocked",
  "reconnecting",
  "exhausted",
  "error",
  "ended",
  "tick",
  "meta",
  "engine",
  "fullscreen",
  "fullscreen-request",
  "live-action",
  "float-task",
  "live-quality",
  "danmaku-mode",
  "danmaku-placement",
  "danmaku-prefill",
]);

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function textOr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function parsePlayerMessage(raw: string): PlayerMessageParse {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid" };
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "invalid" };
  }
  const record = payload as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !KNOWN_KINDS.has(kind)) {
    return { ok: false, error: "unknown" };
  }
  switch (kind) {
    case "ready":
      return { ok: true, message: { kind: "ready", duration: Math.max(0, numberOr(record.duration, 0)) } };
    case "playing":
      return { ok: true, message: { kind: "playing", currentTime: Math.max(0, numberOr(record.currentTime, 0)) } };
    case "tick":
      return {
        ok: true,
        message: {
          kind: "tick",
          currentTime: Math.max(0, numberOr(record.currentTime, 0)),
          duration: Math.max(0, numberOr(record.duration, 0)),
        },
      };
    case "reconnecting": {
      const attempt = Math.floor(numberOr(record.attempt, 1));
      return {
        ok: true,
        message: {
          kind: "reconnecting",
          attempt: attempt > 0 ? attempt : 1,
          message: textOr(record.message),
        },
      };
    }
    case "exhausted":
      return { ok: true, message: { kind: "exhausted", message: textOr(record.message) } };
    case "error":
      return { ok: true, message: { kind: "error", message: textOr(record.message) } };
    case "meta": {
      const aspect = numberOr(record.aspect, Number.NaN);
      // 只接受合理范围内的有限正数宽高比，异常值按坏消息丢弃。
      if (!(aspect >= 0.25 && aspect <= 4)) return { ok: false, error: "invalid" };
      return { ok: true, message: { kind: "meta", aspect } };
    }
    case "engine":
      return { ok: true, message: { kind: "engine", engine: textOr(record.engine) } };
    case "fullscreen":
      return { ok: true, message: { kind: "fullscreen", active: record.active === true } };
    case "fullscreen-request":
      return { ok: true, message: { kind: "fullscreen-request" } };
    case "live-action": {
      const action = record.action;
      if (typeof action !== "string" || !LIVE_ACTIONS.has(action as LiveAction)) {
        return { ok: false, error: "unknown" };
      }
      return {
        ok: true,
        message: { kind: "live-action", action: action as LiveAction, active: record.active === true },
      };
    }
    case "float-task": {
      const task = record.task;
      if (task !== "record" && task !== "download") return { ok: false, error: "invalid" };
      return { ok: true, message: { kind: "float-task", task } };
    }
    case "danmaku-mode":
      return { ok: true, message: { kind: "danmaku-mode" } };
    case "danmaku-placement": {
      const placement = record.placement;
      if (placement !== "left" && placement !== "video") return { ok: false, error: "invalid" };
      return { ok: true, message: { kind: "danmaku-placement", placement } };
    }
    case "danmaku-prefill": {
      const text = textOr(record.text).trim();
      if (text === "") return { ok: false, error: "invalid" };
      return { ok: true, message: { kind: "danmaku-prefill", text } };
    }
    case "live-quality": {
      const raw = record.qn;
      if (raw === null || raw === undefined || raw === "") {
        return { ok: true, message: { kind: "live-quality", qn: null } };
      }
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
        return { ok: false, error: "invalid" };
      }
      return { ok: true, message: { kind: "live-quality", qn: raw } };
    }
    default:
      return { ok: true, message: { kind: kind as "paused" | "buffering" | "blocked" | "ended" } };
  }
}
