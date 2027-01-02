/** 播放时长上报（对照旧版 `utils/play-duration.ts`）。
 *
 * 关闭独立播放窗会销毁整个窗口，组件的清理钩子不一定执行，因此不能只在卸载时上报。
 * 三段式：打开时登记类型、首次出画记起点、窗口即将消失时上报一次分桶。
 * NSH 的多扇浮窗共享同一 JS 模块状态，这里每次打开生成独立会话，避免互相覆盖。
 */
import { DURATION_BUCKET_FAILED, durationBucket, trackEvent } from "../../shared/lib/umami";

export type PlayDurationKind = "live" | "playback" | "video";

const EVENT_NAMES: Record<PlayDurationKind, string> = {
  live: "live:duration",
  playback: "playback:duration",
  video: "video:duration",
};

const FLOAT_PAGE = "/float";

interface PlayDurationSession {
  kind: PlayDurationKind;
  started: boolean;
  startedAt: number;
  reported: boolean;
}

const sessions = new Map<number, PlayDurationSession>();
let nextSessionId = 0;

/** 播放窗打开时登记类型，此刻尚未出画；返回本窗独立会话 id。 */
export function openPlayDuration(next: PlayDurationKind): number {
  const id = ++nextSessionId;
  sessions.set(id, { kind: next, started: false, startedAt: 0, reported: false });
  return id;
}

/** 首次出画：记录观看起点。 */
export function markPlayDurationStarted(id: number): void {
  const session = sessions.get(id);
  if (!session || session.started) return;
  session.started = true;
  session.startedAt = Date.now();
}

/** 窗口即将消失：上报一次观看时长。重复调用只生效一次。 */
export function flushPlayDuration(id: number): void {
  const session = sessions.get(id);
  if (!session || session.reported) return;
  session.reported = true;
  const bucket = session.started
    ? durationBucket((Date.now() - session.startedAt) / 1000)
    : DURATION_BUCKET_FAILED;
  trackEvent(EVENT_NAMES[session.kind], { bucket }, FLOAT_PAGE);
}
