import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import {
  buildVirtualLayout,
  estimateMessageHeight,
  findRowIndexAtOffset,
  findVisibleRange,
} from '@renderer/utils/virtual-message-list'
import { describe, expect, it } from 'vitest'

function msg(id: string, overrides: Partial<PocketRoomMessageView> = {}): PocketRoomMessageView {
  return {
    id,
    msgIdServer: id,
    msgIdClient: id,
    kind: 'text',
    msgTime: 0,
    userId: '1',
    nick: '成员',
    avatar: '',
    isMember: true,
    level: 0,
    text: 'hello',
    giftImage: '',
    imageUrl: '',
    imageWidth: 0,
    imageHeight: 0,
    audioUrl: '',
    videoUrl: '',
    videoPoster: '',
    videoWidth: 0,
    videoHeight: 0,
    liveId: '',
    liveCover: '',
    liveType: 0,
    liveMode: 0,
    liveStartTime: 0,
    liveIsPlayback: false,
    shareCover: '',
    shareDesc: '',
    shareUrl: '',
    quote: null,
    ...overrides,
  }
}

describe('virtual-message-list', () => {
  it('estimateMessageHeight 按形态给出正数估计，图片/卡片比短文字高', () => {
    const text = msg('t')
    const image = msg('i', { kind: 'image', imageUrl: 'https://example.com/a.jpg' })
    const system = msg('s', { kind: 'system' })
    expect(estimateMessageHeight(text)).toBeGreaterThan(0)
    expect(estimateMessageHeight(image)).toBeGreaterThan(estimateMessageHeight(text))
    expect(estimateMessageHeight(system)).toBeGreaterThan(0)
  })

  it('buildVirtualLayout 使用实测行高覆盖估计值并生成前缀和', () => {
    const list = [msg('a'), msg('b'), msg('c')]
    const estimate = (m: PocketRoomMessageView) => m.id.charCodeAt(0) // 97/98/99
    const layout = buildVirtualLayout(list, new Map([['b', 200]]), estimate)
    expect(layout.offsets).toEqual([0, 97, 297, 396])
    expect(layout.total).toBe(396)
  })

  it('findVisibleRange 按滚动区间与 overscan 截取窗口并给出上下占位', () => {
    const offsets = [0, 100, 200, 300, 400, 500]
    expect(findVisibleRange(offsets, 500, 0, 150, 0)).toEqual({ start: 0, end: 2, top: 0, bottom: 300 })
    expect(findVisibleRange(offsets, 500, 220, 100, 0)).toEqual({ start: 2, end: 4, top: 200, bottom: 100 })
    // 顶部 overscan 把上一屏也挂上
    expect(findVisibleRange(offsets, 500, 220, 100, 150)).toEqual({ start: 0, end: 5, top: 0, bottom: 0 })
    expect(findVisibleRange([], 0, 100, 500, 480)).toEqual({ start: 0, end: 0, top: 0, bottom: 0 })
  })

  it('findRowIndexAtOffset 定位滚动偏移落在哪一行', () => {
    const offsets = [0, 100, 200, 300]
    expect(findRowIndexAtOffset(offsets, -20)).toBe(0)
    expect(findRowIndexAtOffset(offsets, 0)).toBe(0)
    expect(findRowIndexAtOffset(offsets, 99)).toBe(0)
    expect(findRowIndexAtOffset(offsets, 100)).toBe(1)
    expect(findRowIndexAtOffset(offsets, 250)).toBe(2)
    expect(findRowIndexAtOffset(offsets, 9999)).toBe(2)
    expect(findRowIndexAtOffset([0], 10)).toBe(0)
  })
})
