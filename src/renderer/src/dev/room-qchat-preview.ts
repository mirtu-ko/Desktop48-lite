import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { ComputedRef } from 'vue'
import { isDevSmallRoomQChatPreviewEnabled } from '@renderer/utils/dev-flags'
import { normalizePocketRoomQChatMessage } from '@renderer/utils/pocket-room-message'
import { computed } from 'vue'

export interface RoomQChatPreviewChannel {
  serverId: string
  channelId: string
  closed?: boolean
}

export interface RoomQChatHistoryPageViews {
  views: PocketRoomMessageView[]
  nextTime: number
}

export interface RoomQChatHistoryFetchParams {
  mode: 'replace' | 'prepend'
  cursor: number
  scope: 'member' | 'all'
}

export interface RoomQChatPreviewOptions<Channel extends RoomQChatPreviewChannel> {
  getSelectedUserId: () => number | null
  getSmallChannel: () => Channel | null
  getMessages: () => PocketRoomMessageView[]
  isOwnMessage: (message: PocketRoomMessageView) => boolean
}

/**
 * 开发调试：小房间门禁未通过时用 QChat 24/16 历史做只读预览。
 * 不解除门禁、不接收实时推送、不参与发言/删除/送礼；仅 DEV 且开关开启时生效。
 */
export interface RoomQChatPreview {
  enabled: ComputedRef<boolean>
  isPreviewChannel: (channel: { serverId: string, channelId: string }) => boolean
  fetchPage: (
    channel: { serverId: string, channelId: string },
    params: RoomQChatHistoryFetchParams,
  ) => Promise<RoomQChatHistoryPageViews>
}

export function createRoomQChatPreview<Channel extends RoomQChatPreviewChannel>(
  options: RoomQChatPreviewOptions<Channel>,
): RoomQChatPreview {
  const enabled = computed(() => isDevSmallRoomQChatPreviewEnabled())

  function isPreviewChannel(channel: { serverId: string, channelId: string }): boolean {
    const small = options.getSmallChannel()
    return enabled.value && !!small && small.channelId === channel.channelId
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
      throw new TypeError('开发调试桥不可用，无法使用 QChat 历史直读')
    const ownerId = String(options.getSelectedUserId() ?? '')
    const memberOnly = params.scope === 'member'
    const keepMessage = (view: PocketRoomMessageView) =>
      !memberOnly || view.userId === ownerId || options.isOwnMessage(view)
    const decode = (messages: PocketRoomQChatMessage[]) =>
      decodeMessages(messages).filter(keepMessage)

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

  return { enabled, isPreviewChannel, fetchPage }
}
