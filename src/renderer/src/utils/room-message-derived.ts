import type { PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import { resolvePocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import { messageDividerLabel } from '@renderer/utils/room-message-layout'

/**
 * 房间消息流的增量派生（纯函数、无 Vue 依赖，便于单测）。
 *
 * 原先 `dividerMap` / `compactSet` / `quoteToneByMessageId` 是整表 computed：账号消息窗口满 800 条后，
 * 每来一条新消息都要把所有 800 条重跑一遍 Date 解析与 Map 构造。这里改成按 id 维护的可变缓存：
 * - 追加 / 头部裁剪时，未变化的旧记录原样复用（分隔文案、聚合状态都不重算）；
 * - 只有新消息、前驱变化的那一条、以及跨天时才重算时间分隔；
 * - 引用的目标索引随列表增删增量维护，只为真正带引用的消息重算配色。
 *
 * 返回新状态包装对象（内部 Map 复用同一引用）供 shallowRef 触发更新。
 */

export const COMPACT_GAP_MS = 2 * 60 * 1000

const COMPACT_KINDS = new Set<PocketRoomMessageView['kind']>(['text', 'image', 'audio', 'video'])

interface DerivedRecord {
  message: PocketRoomMessageView
  divider: string
  /** 计算 divider 时上一条有效消息的时刻（0 = 尚无）；前驱未变即可复用 */
  dividerPrevValidTime: number
  compact: boolean
}

export interface RoomMessageDerivedState {
  dividers: Map<string, string>
  compactIds: Set<string>
  quoteTones: Map<string, PocketRoomQuoteTone>
  /** 内部缓存，导出仅为状态形态完整；调用方只读写上面三个视图 */
  records: Map<string, DerivedRecord>
  byClientId: Map<string, PocketRoomMessageView>
  byServerId: Map<string, PocketRoomMessageView>
  messages: readonly PocketRoomMessageView[]
  dayKey: number
  ownerId: number | null
  unreadIndex: number
}

function dayKeyOf(date: Date): number {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate()
}

function isValidMessageTime(msgTime: number): boolean {
  return msgTime > 0 && !Number.isNaN(new Date(msgTime).getTime())
}

function removeTargetEntry(state: RoomMessageDerivedState, message: PocketRoomMessageView): void {
  if (message.msgIdClient && state.byClientId.get(message.msgIdClient) === message)
    state.byClientId.delete(message.msgIdClient)
  if (message.msgIdServer && state.byServerId.get(message.msgIdServer) === message)
    state.byServerId.delete(message.msgIdServer)
}

function addTargetEntry(state: RoomMessageDerivedState, message: PocketRoomMessageView): void {
  if (message.msgIdClient)
    state.byClientId.set(message.msgIdClient, message)
  if (message.msgIdServer)
    state.byServerId.set(message.msgIdServer, message)
}

function isCompactRow(
  list: readonly PocketRoomMessageView[],
  index: number,
  hasDivider: boolean,
  unreadIndex: number,
): boolean {
  if (index <= 0 || hasDivider || index === unreadIndex)
    return false
  const curr = list[index]
  const prev = list[index - 1]
  if (!curr || !prev)
    return false
  if (!COMPACT_KINDS.has(curr.kind) || !COMPACT_KINDS.has(prev.kind))
    return false
  if (curr.isMember !== prev.isMember)
    return false
  const sameSender = curr.userId && prev.userId
    ? curr.userId === prev.userId
    : (!!curr.nick && curr.nick === prev.nick)
  if (!sameSender)
    return false
  const gap = curr.msgTime - prev.msgTime
  return curr.msgTime > 0 && prev.msgTime > 0 && gap >= 0 && gap <= COMPACT_GAP_MS
}

export function createRoomMessageDerived(): RoomMessageDerivedState {
  return {
    dividers: new Map(),
    compactIds: new Set(),
    quoteTones: new Map(),
    records: new Map(),
    byClientId: new Map(),
    byServerId: new Map(),
    messages: [],
    dayKey: 0,
    ownerId: null,
    unreadIndex: -1,
  }
}

export function syncRoomMessageDerived(
  list: readonly PocketRoomMessageView[],
  prev: RoomMessageDerivedState,
  options: {
    ownerId: number | null
    unreadIndex: number
    now?: Date
  },
): RoomMessageDerivedState {
  const now = options.now ?? new Date()
  const dayKey = dayKeyOf(now)
  const dayChanged = prev.dayKey !== dayKey
  if (
    prev.messages === list
    && !dayChanged
    && prev.ownerId === options.ownerId
    && prev.unreadIndex === options.unreadIndex
  ) {
    return prev
  }

  const next: RoomMessageDerivedState = {
    ...prev,
    messages: list,
    dayKey,
    ownerId: options.ownerId,
    unreadIndex: options.unreadIndex,
  }

  // 列表是 800 条上限的小窗口：先标记存活 id，剔除被裁剪 / 删除的记录（含引用索引）。
  const alive = new Set<string>()
  for (const message of list)
    alive.add(message.id)
  for (const [id, record] of next.records) {
    if (alive.has(id))
      continue
    next.records.delete(id)
    next.dividers.delete(id)
    next.compactIds.delete(id)
    next.quoteTones.delete(id)
    removeTargetEntry(next, record.message)
  }

  let prevValidTime = 0
  const quoted: PocketRoomMessageView[] = []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    let record = next.records.get(message.id)
    let messageChanged = false
    if (!record) {
      record = {
        message,
        divider: '',
        dividerPrevValidTime: -1,
        compact: false,
      }
      next.records.set(message.id, record)
      messageChanged = true
    }
    else if (record.message !== message) {
      // 同一 id 的归一化对象被替换（如换消息范围重新归一）：旧引用索引先摘掉，再重算本行派生。
      removeTargetEntry(next, record.message)
      record.message = message
      record.divider = ''
      record.dividerPrevValidTime = -1
      messageChanged = true
    }
    if (messageChanged)
      addTargetEntry(next, message)

    if (messageChanged || dayChanged || record.dividerPrevValidTime !== prevValidTime) {
      const label = messageDividerLabel(message.msgTime, prevValidTime, now)
      record.divider = label
      record.dividerPrevValidTime = prevValidTime
      if (label)
        next.dividers.set(message.id, label)
      else
        next.dividers.delete(message.id)
    }
    if (isValidMessageTime(message.msgTime))
      prevValidTime = message.msgTime

    const compact = isCompactRow(list, index, record.divider !== '', options.unreadIndex)
    if (record.compact !== compact || messageChanged) {
      record.compact = compact
      if (compact)
        next.compactIds.add(message.id)
      else
        next.compactIds.delete(message.id)
    }

    if (message.quote && message.kind !== 'flip')
      quoted.push(message)
    else
      next.quoteTones.delete(message.id)
  }

  for (const message of quoted) {
    const quote = message.quote
    if (!quote)
      continue
    const target = quote.messageId
      ? next.byClientId.get(quote.messageId) ?? next.byServerId.get(quote.messageId) ?? null
      : null
    next.quoteTones.set(message.id, resolvePocketRoomQuoteTone(quote, target, options.ownerId))
  }

  return next
}
