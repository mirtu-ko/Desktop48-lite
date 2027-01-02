import { signal } from "nsh";
import type { LiveAnnouncement } from "./live-danmaku";

export interface LiveAnnouncementChange {
  applied: boolean;
  previous: LiveAnnouncement | null;
  current: LiveAnnouncement | null;
}

/**
 * 直播公告按场次合并：AI 推送与详情补拉按请求/推送时序取最新，
 * 同一时间戳的撤销优先，避免重连重放把已清空的公告再次挂出。
 */
export function createLiveAnnouncementController() {
  const announcement = signal<LiveAnnouncement | null>(null);
  let sequence = 0;
  let applied = 0;
  let lastPush: LiveAnnouncement | undefined;

  function reset() {
    announcement.set(null);
    applied = ++sequence;
    lastPush = undefined;
  }

  /** 详情补拉开始：返回一个应用函数，只接受尚未被更新请求/推送淘汰的结果。 */
  function beginDetail() {
    const request = ++sequence;
    return (text?: string): LiveAnnouncementChange => {
      const previous = announcement();
      if (text === undefined || request <= applied) {
        return { applied: false, previous, current: previous };
      }
      applied = request;
      const current = text ? { text } : null;
      if (previous?.text === current?.text) {
        return { applied: false, previous, current: previous };
      }
      announcement.set(current);
      return { applied: true, previous, current };
    };
  }

  function fromChat(next: LiveAnnouncement): LiveAnnouncementChange {
    const previous = announcement();
    if (
      lastPush?.time &&
      next.time &&
      (next.time < lastPush.time ||
        (next.time === lastPush.time && (!lastPush.text || next.text === lastPush.text)))
    ) {
      return { applied: false, previous, current: previous };
    }
    lastPush = next;
    applied = ++sequence;
    const current = next.text ? next : null;
    announcement.set(current);
    return { applied: true, previous, current };
  }

  return { announcement, reset, beginDetail, fromChat };
}
