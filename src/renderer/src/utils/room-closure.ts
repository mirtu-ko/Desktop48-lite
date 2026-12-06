// 房间关闭态的归属判定。纯函数，不引 Vue / Element Plus。
import type { PocketRoomChannel } from '@preload/ipc-contract'

/**
 * 当前频道的复核结论（room/info 的 hasMsgBoard）：
 * `'closed'` = 没有留言板（房间确实关了）、`'open'` = 还有留言板、
 * `'failed'` = 复核失败（网络类错误，只能回落到快照线索）。未复核时没有结论。
 */
export type RoomClosureVerdict = 'closed' | 'open' | 'failed'

/** 归属判定只需要这两个字段（左列条目与快照频道都有） */
export interface ClosureHintRoom {
  userId: number
  serverId: string
  channelId: string
}

/**
 * 主进程关闭频道快照 → userId → 关闭前的留言频道（待复核的线索）。
 * 协议只给到 server 一级，所以按 serverId 归属：同一 server 取首个，与当前 jump 频道重合的
 * 不算——那是房间关闭后 jump 退到的直播频道。
 * 同一个 server 下常有好几个频道（当前房间、换房前的旧房间、小房间），其中任何一个关闭都会
 * 落到成员头上，所以这只是线索，真关没关要看当前频道 room/info 的复核结论（见 resolveRoomClosure）。
 */
export function pickClosureHints(
  closedChannels: readonly PocketRoomChannel[],
  rooms: readonly ClosureHintRoom[],
): Map<number, PocketRoomChannel> {
  const byServer = new Map<string, PocketRoomChannel>()
  for (const item of closedChannels) {
    if (!byServer.has(item.serverId))
      byServer.set(item.serverId, { serverId: item.serverId, channelId: item.channelId })
  }
  const byUser = new Map<number, PocketRoomChannel>()
  for (const room of rooms) {
    const archive = byServer.get(room.serverId)
    if (archive && archive.channelId !== room.channelId)
      byUser.set(room.userId, archive)
  }
  return byUser
}

/**
 * 房间关闭态 → 关闭前的留言频道：
 * `undefined` = 未关闭，`null` = 已关闭但还没解析到存档频道（历史仍在旧频道），频道 = 已关闭且可读存档。
 *
 * 两个来源，优先级不同：
 * - `override`：进房时 room/info 的实时结论，是用户此刻看到的那一间，压过一切（`'open'` = 确认已重开）；
 * - `archive`：主进程关闭频道快照，**按 serverId 归属**成员。同一个 server 下常有好几个频道
 *   （当前房间、换房前的旧房间、小房间），其中任何一个关闭都会被登记到该成员身上，
 *   所以它只是线索：`verdict` 给出当前频道的复核结论，没有「无留言板」这条实证就不标「已关闭」，
 *   也不会拿存档频道顶掉当前频道的预览与历史——否则活着的房间会在启动瞬间被误标（已关闭标签闪一下）。
 */
export function resolveRoomClosure(input: {
  archive: PocketRoomChannel | null
  verdict?: RoomClosureVerdict
  override?: 'open' | 'closed'
}): PocketRoomChannel | null | undefined {
  if (input.override === 'open')
    return undefined
  // 进房当场确认关闭：存档频道仍是关闭前的留言频道
  if (input.override === 'closed')
    return input.archive ?? null
  if (!input.archive)
    return undefined
  // 复核失败时线索是唯一依据，照旧按已关闭展示，宁可多一个标签也不把真关掉的房间放出来
  if (input.verdict === 'closed' || input.verdict === 'failed')
    return input.archive
  return undefined
}
