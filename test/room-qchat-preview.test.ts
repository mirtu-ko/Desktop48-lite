// @vitest-environment jsdom
import type { PocketRoomQChatMessage } from '../src/preload/ipc-contract'
import type { PocketRoomMessageView } from '../src/renderer/src/utils/pocket-room-message'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { previewEnabled } = vi.hoisted(() => ({ previewEnabled: { value: true } }))

vi.mock('../src/renderer/src/utils/dev-flags', () => ({
  isDevSmallRoomQChatPreviewEnabled: () => previewEnabled.value,
}))

const { createRoomQChatPreview } = await import('../src/renderer/src/dev/room-qchat-preview')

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

function createPreview(history: ReturnType<typeof vi.fn>, messages: PocketRoomMessageView[] = []) {
  ;(window as any).mainAPI = { devPocketRoomQChatHistory: history }
  return createRoomQChatPreview<{ serverId: string, channelId: string, closed?: boolean }>({
    getSelectedUserId: () => 1,
    getSmallChannel: () => ({ serverId: '9001', channelId: '7001' }),
    getMessages: () => messages,
    isOwnMessage: () => false,
  })
}

describe('dev/room-qchat-preview', () => {
  beforeEach(() => {
    previewEnabled.value = true
  })

  it('prepend 从最早消息时间继续往前翻并过滤成员范围', async () => {
    const history = vi.fn().mockResolvedValue({
      messages: [
        rawMessage('m1', '1', 4000),
        rawMessage('m2', '2', 3999),
        rawMessage('m3', '121569667', 3998),
      ],
      hasMore: true,
      nextTime: 3000,
    })
    const preview = createPreview(history, [heldMessage('held', 5000)])

    const page = await preview.fetchPage(
      { serverId: '9001', channelId: '7001' },
      { mode: 'prepend', cursor: 0, scope: 'member' },
    )

    expect(history).toHaveBeenCalledWith({
      serverId: '9001',
      channelId: '7001',
      beginTime: 0,
      endTime: 5000,
      limit: 100,
    })
    expect(page.views.map(item => item.id)).toEqual(['m1'])
    expect(page.views[0].msgTime).toBe(4000000)
    expect(page.nextTime).toBe(3000)
  })

  it('成员范围预览最多 4 页，按 nextTime 续页并去重', async () => {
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
    const preview = createPreview(history)

    const page = await preview.fetchPage(
      { serverId: '9001', channelId: '7001' },
      { mode: 'replace', cursor: 0, scope: 'member' },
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

  it('开关关闭时 isPreviewChannel 为 false', () => {
    previewEnabled.value = false
    const preview = createPreview(vi.fn())
    expect(preview.enabled.value).toBe(false)
    expect(preview.isPreviewChannel({ serverId: '9001', channelId: '7001' })).toBe(false)
  })
})
