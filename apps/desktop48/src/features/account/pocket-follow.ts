/** 口袋关注镜像的纯状态规则（对应原版 use-pocket-follow 的 followStatus 与回包回放）。 */
export type PocketFollowStatus = "" | "同步中" | "重试同步";

export function pocketFollowStatus(
  loggedIn: boolean,
  pending: boolean,
  syncing: boolean,
  syncedAt: number | null,
  error: string,
): PocketFollowStatus {
  if (!loggedIn) return "";
  if (pending || (syncing && syncedAt === null)) return "同步中";
  return syncedAt === null || error !== "" ? "重试同步" : "";
}

export function normalizePocketFollowIds(raw: readonly unknown[]): Set<number> {
  const ids = new Set<number>();
  for (const value of raw) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return ids;
}

/** 同步读取期间已经成功的关注/取关操作，在旧回包落地前回放，不能被旧结果覆盖。 */
export function replayPocketFollowChanges(
  ids: ReadonlySet<number>,
  changes: ReadonlyMap<number, boolean>,
): Set<number> {
  const next = new Set(ids);
  for (const [userId, followed] of changes) {
    if (followed) next.add(userId);
    else next.delete(userId);
  }
  return next;
}
