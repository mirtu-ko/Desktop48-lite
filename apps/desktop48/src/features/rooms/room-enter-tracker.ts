/** 进入房间的埋点去重：同一房间每天只算一次（对照旧版 `utils/room-enter-tracker.ts`）。 */

/** 本地日期键 YYYY-MM-DD；用本地时间保证「今天」与用户感知一致。 */
function localDayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

let currentDay = "";
const enteredRooms = new Set<string>();

/** 判断本次进入是否需要上报，放行时记为已上报。 */
export function shouldTrackRoomEnter(userId: number, starName: string, now: Date = new Date()): boolean {
  const day = localDayKey(now);
  if (day !== currentDay) {
    currentDay = day;
    enteredRooms.clear();
  }
  const key = starName || `#${userId}`;
  if (enteredRooms.has(key)) return false;
  enteredRooms.add(key);
  return true;
}

/** 仅测试用：重置跨天缓存。 */
export function resetRoomEnterTrackerForTest(): void {
  currentDay = "";
  enteredRooms.clear();
}
