/**
 * 房间左列快照的纯函数：解析 / 序列化「上一次成功首灌的列表」。无状态、无 IO，可直接单测。
 *
 * 左列任何一行都得先解析出频道（解析不出 = 成员没有房间 = 不进列表），列表因此被「关注名单 → 频道
 * 解析」按住。快照让首帧先渲染上次的结论，随后首灌用权威结果整体覆盖：它只负责第一眼，不参与任何
 * 判定（未读 / 关闭态 / 排序仍在各自的地方算）。
 */

/** localStorage 键（带版本后缀：格式不兼容时换键即可，不必写迁移） */
export const ROOM_LIST_SNAPSHOT_KEY = 'rooms:list-snapshot:v1'

/** 快照行数上限：关注名单正常几十人；解析 / 序列化超出部分静默截断，避免异常档无限膨胀 */
const MAX_SNAPSHOT_ROOMS = 200

/** 一行 = 左列条目的静态部分；直播 / 未读 / 置顶这类会变的东西一律不落盘 */
export interface RoomSnapshotRow {
  userId: number
  nickname: string
  avatar: string
  teamName: string
  teamColor: string
  followSource?: 'pocket' | 'local' | 'both'
  serverId: string
  channelId: string
  preview: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 单行校验：userId 须为安全正整数（不接受数字字符串 / 布尔 / 小数）、频道两项非空 */
function toSnapshotRow(value: unknown): RoomSnapshotRow | null {
  if (!isRecord(value))
    return null
  const rawUserId = value.userId
  if (typeof rawUserId !== 'number' || !Number.isSafeInteger(rawUserId) || rawUserId <= 0)
    return null
  const userId = rawUserId
  const serverId = toText(value.serverId)
  const channelId = toText(value.channelId)
  if (!serverId || !channelId)
    return null
  const followSource = value.followSource === 'pocket' || value.followSource === 'local' || value.followSource === 'both'
    ? value.followSource
    : undefined
  return {
    userId,
    nickname: toText(value.nickname) || `口袋用户 ${userId}`,
    avatar: toText(value.avatar),
    teamName: toText(value.teamName),
    teamColor: toText(value.teamColor),
    followSource,
    serverId,
    channelId,
    preview: toText(value.preview),
  }
}

/** 解析存量快照：ownerId 不符 / 结构不符 / 脏 JSON 一律整份丢弃；逐行校验丢坏行，重复 userId 只留第一条，超 200 行截断 */
export function parseRoomListSnapshot(raw: string | null | undefined, ownerId: string): RoomSnapshotRow[] {
  if (!raw || !ownerId)
    return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return []
  }
  if (!isRecord(parsed) || parsed.owner !== ownerId || !Array.isArray(parsed.rooms))
    return []
  const seen = new Set<number>()
  const rows: RoomSnapshotRow[] = []
  for (const value of parsed.rooms) {
    const row = toSnapshotRow(value)
    if (!row || seen.has(row.userId))
      continue
    seen.add(row.userId)
    rows.push(row)
    if (rows.length >= MAX_SNAPSHOT_ROOMS)
      break
  }
  return rows
}

/**
 * 序列化：只收有频道的合法行（临时房间由调用方先剔除，它不属于关注名单），
 * 重复 userId 只留第一条，超过上限截断。
 */
export function serializeRoomListSnapshot(ownerId: string, rooms: readonly RoomSnapshotRow[]): string {
  const seen = new Set<number>()
  const rows: RoomSnapshotRow[] = []
  for (const room of rooms) {
    if (typeof room.userId !== 'number' || !Number.isSafeInteger(room.userId) || room.userId <= 0)
      continue
    if (typeof room.serverId !== 'string' || !room.serverId || typeof room.channelId !== 'string' || !room.channelId)
      continue
    if (seen.has(room.userId))
      continue
    seen.add(room.userId)
    rows.push({
      userId: room.userId,
      nickname: typeof room.nickname === 'string' ? room.nickname : '',
      avatar: typeof room.avatar === 'string' ? room.avatar : '',
      teamName: typeof room.teamName === 'string' ? room.teamName : '',
      teamColor: typeof room.teamColor === 'string' ? room.teamColor : '',
      followSource: room.followSource === 'pocket' || room.followSource === 'local' || room.followSource === 'both'
        ? room.followSource
        : undefined,
      serverId: room.serverId,
      channelId: room.channelId,
      preview: typeof room.preview === 'string' ? room.preview : '',
    })
    if (rows.length >= MAX_SNAPSHOT_ROOMS)
      break
  }
  return JSON.stringify({ owner: ownerId, savedAt: Date.now(), rooms: rows })
}
