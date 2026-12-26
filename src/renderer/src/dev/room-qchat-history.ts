import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import { isDevSmallRoomQChatBypassEnabled } from '@renderer/utils/dev-flags'
import { normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import type { ComputedRef } from 'vue'
import { computed, watch } from 'vue'

export interface RoomQChatBypassChannel {
  serverId: string
  channelId: string
  closed?: boolean
}

export interface RoomQChatHistoryPageViews {
  views: PocketRoomMessageView[]
  nextTime: number
}

export interface RoomQChatHistoryFetchParams {
  mode: 'replace' | 'prepend' | 'append'
  cursor: number
  scope: 'member' | 'all'
}

export interface RoomQChatBypassOptions<Channel extends RoomQChatBypassChannel> {
  getSelectedUserId: () => number | null
  getViewMode: () => 'room' | 'small'
  getSmallChannel: () => Channel | null
  getMessages: () => PocketRoomMessageView[]
  isOwnMessage: (message: PocketRoomMessageView) => boolean
  clearChat: () => void
  resetSmallGate: () => void
  ensureSmallQuestion: () => Promise<void>
  openChannel: (userId: number, channel: Channel) => Promise<void>
  isSmallLocked: () => boolean
}

/**
 * 开发调试：小房间 QChat 24/16 历史直读（绕过暗号/贡献门禁）。
 * 仅 `isDevSmallRoomQChatBypassEnabled()` 为真时生效；生产构建开关恒为 false。
 */
export interface RoomQChatBypass {
  enabled: ComputedRef<boolean>
  isBypassChannel: (channel: { serverId: string, channelId: string }) => boolean
  fetchPage: (
    channel: { serverId: string, channelId: string },
    params: RoomQChatHistoryFetchParams,
  ) => Promise<RoomQChatHistoryPageViews>
}

export function createRoomQChatBypass<Channel extends RoomQChatBypassChannel>(
  options: RoomQChatBypassOptions<Channel>,
): RoomQChatBypass {
  const enabled = computed(() => isDevSmallRoomQChatBypassEnabled())
  let toggleVersion = 0

  function isBypassChannel(channel: { serverId: string, channelId: string }): boolean {
    const small = options.getSmallChannel()
    return enabled.value && !!small && small.channelId === channel.channelId
  }

  function latestHeldMsgTime(): number {
    let newest = 0
    for (const message of options.getMessages()) {
      if (message.msgTime > newest)
        newest = message.msgTime
    }
    return newest
  }

  function earliestHeldMsgTime(): number {
    let earliest = 0
    for (const message of options.getMessages()) {
      if (message.msgTime > 0 && (earliest === 0 || message.msgTime < earliest))
        earliest = message.msgTime
    }
    return earliest
  }

  function decodeMessages(messages: PocketRoomQChatMessage[]): PocketRoomMessageView[] {
    return messages
      .map(normalizePocketRoomQChatMessage)
      .filter((item): item is PocketRoomMessageView => item !== null)
  }

  async function fetchPage(
    channel: { serverId: string, channelId: string },
    params: RoomQChatHistoryFetchParams,
  ): Promise<RoomQChatHistoryPageViews> {
    if (typeof window.mainAPI?.devPocketRoomQChatHistory !== 'function')
      throw new Error('开发调试桥不可用，无法使用 QChat 历史直读')
    const ownerId = String(options.getSelectedUserId() ?? '')
    const memberOnly = params.scope === 'member'
    const keepMessage = (view: PocketRoomMessageView) =>
      !memberOnly || view.userId === ownerId || options.isOwnMessage(view)
    const decode = (messages: PocketRoomQChatMessage[]) =>
      decodeMessages(messages).filter(keepMessage)

    if (params.mode === 'append') {
      const newest = latestHeldMsgTime()
      const page = await window.mainAPI.devPocketRoomQChatHistory({
        serverId: channel.serverId,
        channelId: channel.channelId,
        beginTime: newest > 1000 ? newest - 1000 : 0,
        endTime: 0,
        limit: 100,
      })
      return { views: decode(page.messages), nextTime: 0 }
    }

    const maxPages = memberOnly ? 4 : 1
    const targetMemberMsgs = 12
    const seenIds = new Set<string>()
    const collected: PocketRoomMessageView[] = []
    let endTime = params.mode === 'prepend' ? params.cursor : 0
    if (params.mode === 'prepend' && endTime <= 0)
      endTime = earliestHeldMsgTime()
    let nextTime = 0

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page = await window.mainAPI.devPocketRoomQChatHistory({
        serverId: channel.serverId,
        channelId: channel.channelId,
        beginTime: 0,
        endTime,
        limit: 100,
      })
      for (const view of decode(page.messages)) {
        if (seenIds.has(view.id))
          continue
        seenIds.add(view.id)
        collected.push(view)
      }
      nextTime = page.hasMore ? page.nextTime : 0
      if (!nextTime)
        break
      if (memberOnly && collected.length >= targetMemberMsgs)
        break
      if (pageIndex === maxPages - 1)
        break
      endTime = page.nextTime
    }
    return { views: collected, nextTime }
  }

  watch(enabled, async (on) => {
    const version = ++toggleVersion
    options.resetSmallGate()
    const userId = options.getSelectedUserId()
    const channel = options.getSmallChannel()
    if (userId === null || !channel || channel.closed)
      return
    if (options.getViewMode() !== 'small') {
      if (!on)
        void options.ensureSmallQuestion()
      return
    }
    options.clearChat()
    if (on) {
      await options.openChannel(userId, channel)
      return
    }
    await options.ensureSmallQuestion()
    if (toggleVersion !== version)
      return
    const currentChannel = options.getSmallChannel()
    if (
      options.getViewMode() === 'small'
      && options.getSelectedUserId() === userId
      && currentChannel?.channelId === channel.channelId
      && !options.isSmallLocked()
    )
      await options.openChannel(userId, channel)
  }, { flush: 'sync' })

  return { enabled, isBypassChannel, fetchPage }
}
