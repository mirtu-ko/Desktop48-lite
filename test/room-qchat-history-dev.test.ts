// @vitest-environment jsdom
import type { PocketRoomQChatMessage } from '../src/preload/ipc-contract'
import type { PocketRoomMessageView } from '../src/renderer/src/utils/pocket-room-message'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { bypassEnabled } = vi.hoisted(() => ({ bypassEnabled: { value: true } }))

vi.mock('../src/renderer/src/utils/dev-flags', () => ({
  isDevSmallRoomQChatBypassEnabled: () => bypassEnabled.value,
}))

const { createRoomQChatBypass } = await import('../src/renderer/src/dev/room-qchat-history')

function rawMessage(id: string, fromAccount: string, time: number): PocketRoomQChatMessage {
  return {
    serverId: '9001',
    channelId: '7001',
    fromAccount,
    fromClientType: 0,
    fromNick: `user-${fromAccount}`,
    time,
    type: 0,
    body: `msg-${id}`,
    attachment: '',
    ext: '{}',
    msgIdClient: id,
    msgIdServer: `${id}-server`,
  }
}

function heldMessage(id: string, time: number): PocketRoomMessageView {
  return { id, msgTime: time } as PocketRoomMessageView
}

function createBypass(history: ReturnType<typeof vi.fn>, messages: PocketRoomMessageView[] = []) {
  ;(window as any).mainAPI = { devPocketRoomQChatHistory: history }
  return createRoomQChatBypass<{ serverId: string, channelId: string, closed?: boolean }>({
    getSelectedUserId: () => 1,
    getViewMode: () => 'small',
    getSmallChannel: () => ({ serverId: '9001', channelId: '7001' }),
    getMessages: () => messages,
    isOwnMessage: () => false,
    clearChat: () => {},
    resetSmallGate: () => {},
    ensureSmallQuestion: async () => {},
    openChannel: async () => {},
    isSmallLocked: () => false,
  })
}

describe('dev/room-qchat-history', () => {
  beforeEach(() => {
    bypassEnabled.value = true
  })

  it('append 模式按最新消息时间往前回看 1 秒，并过滤成员范围', async () => {
    const history = vi.fn().mockResolvedValue({
      messages: [
        rawMessage('m1', '1', 5000),
        rawMessage('m2', '2', 4999),
        rawMessage('m3', '121569667', 4998),
      ],
      hasMore: true,
      nextTime: 4000,
    })
    const bypass = createBypass(history, [heldMessage('held', 6000)])

    const page = await bypass.fetchPage(
      { serverId: '9001', channelId: '7001' },
      { mode: 'append', cursor: 0, scope: 'member' },
    )

    expect(history).toHaveBeenCalledWith({
      serverId: '9001',
      channelId: '7001',
      beginTime: 5000,
      endTime: 0,
      limit: 100,
    })
    expect(page.nextTime).toBe(0)
    expect(page.views.map(item => item.id)).toEqual(['m1'])
  })

  it('成员范围翻历史最多 4 页，按 nextTime 续页并去重', async () => {
    const history = vi.fn()
      .mockResolvedValueOnce({
        messages: [rawMessage('m2', '1', 5000), rawMessage('m1', '1', 4000)],
        hasMore: true,
        nextTime: 4000,
      })
      .mockResolvedValueOnce({
        messages: [rawMessage('m1', '1', 4000), rawMessage('m0', '1', 3000)],
        hasMore: false,
        nextTime: 0,
      })
    const bypass = createBypass(history)

    const page = await bypass.fetchPage(
      { serverId: '9001', channelId: '7001' },
      { mode: 'prepend', cursor: 0, scope: 'member' },
    )

    expect(history).toHaveBeenCalledTimes(2)
    expect(history).toHaveBeenNthCalledWith(1, {
      serverId: '9001',
      channelId: '7001',
      beginTime: 0,
      endTime: 0,
      limit: 100,
    })
    expect(history).toHaveBeenNthCalledWith(2, {
      serverId: '9001',
      channelId: '7001',
      beginTime: 0,
      endTime: 4000,
      limit: 100,
    })
    expect(page.views.map(item => item.id)).toEqual(['m2', 'm1', 'm0'])
    expect(page.nextTime).toBe(0)
  })

  it('开关关闭时 isBypassChannel 为 false', () => {
    bypassEnabled.value = false
    const bypass = createBypass(vi.fn())
    expect(bypass.enabled.value).toBe(false)
    expect(bypass.isBypassChannel({ serverId: '9001', channelId: '7001' })).toBe(false)
  })
})
