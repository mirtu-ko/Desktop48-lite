import { describe, expect, it } from 'vitest'
import { isSelfEcho, normalizePocketChatMessage } from '@renderer/utils/pocket-chat-message'

/** 发送弹幕的乐观上屏 + 回推认领：判据一旦放宽就会吞别人的同文弹幕。 */
describe('isSelfEcho', () => {
  const claim = { uuid: 'u-1', userId: '42', text: '666' }

  it('消息 ID 相同即认领（正文被改写也认）', () => {
    expect(isSelfEcho({ uuid: 'u-1', userId: '99', text: '改写' }, claim)).toBe(true)
  })

  it('ID 缺失时按正文 + userId 认领', () => {
    expect(isSelfEcho({ text: '666', userId: '42' }, claim)).toBe(true)
  })

  it('正文相同但 userId 不同不认领', () => {
    expect(isSelfEcho({ text: '666', userId: '7' }, claim)).toBe(false)
  })

  it('缺 userId 不认领，宁可重复也不吞别人的消息', () => {
    expect(isSelfEcho({ text: '666' }, claim)).toBe(false)
  })
})

describe('normalizePocketChatMessage 弹幕 uuid', () => {
  it('保留原始消息 ID 供自发回推认领', () => {
    const message = normalizePocketChatMessage({
      uuid: 'srv-uuid',
      type: 'text',
      text: 'hi',
      custom: JSON.stringify({ messageType: 'BARRAGE_NORMAL', text: 'hi', user: { userId: 42, nickName: '我' } }),
    })
    expect(message).toMatchObject({ kind: 'barrage', text: 'hi', userId: '42', uuid: 'srv-uuid' })
  })
})
