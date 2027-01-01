import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import {
  createRoomMessageDerived,
  syncRoomMessageDerived,
} from '@renderer/utils/room-message-derived'
import { describe, expect, it } from 'vitest'

function msg(overrides: Partial<PocketRoomMessageView> & { id: string }): PocketRoomMessageView {
  return {
    id: overrides.id,
    msgIdServer: overrides.msgIdServer ?? overrides.id,
    msgIdClient: overrides.msgIdClient ?? overrides.id,
    kind: 'text',
    msgTime: 0,
    userId: '1',
    nick: '成员',
    avatar: '',
    avatarFrame: '',
    bubbleId: '',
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

describe('room-message-derived', () => {
  const now = new Date(2026, 11, 6, 16, 0, 0) // 2026-12-06 16:00
  const t0 = new Date(2026, 11, 6, 9, 0, 0).getTime()

  it('增量追加复用同一批 Map/Set，只给新增行补派生', () => {
    const a = msg({ id: 'a', msgTime: t0 })
    const b = msg({ id: 'b', msgTime: t0 + 60_000 })
    const list = [a, b]
    let state = syncRoomMessageDerived(list, createRoomMessageDerived(), {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.dividers.get('a')).toBe('今天')
    expect(state.dividers.has('b')).toBe(false)
    expect(state.compactIds.has('b')).toBe(true)

    const dividers = state.dividers
    const compactIds = state.compactIds
    const quoteTones = state.quoteTones
    const c = msg({ id: 'c', msgTime: t0 + 10 * 60_000, userId: '2' })
    state = syncRoomMessageDerived([...list, c], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.dividers).toBe(dividers)
    expect(state.compactIds).toBe(compactIds)
    expect(state.quoteTones).toBe(quoteTones)
    expect(state.dividers.get('a')).toBe('今天')
    expect(state.dividers.get('c')).toBe('09:10')
    expect(state.compactIds.has('c')).toBe(false)
  })

  it('头部裁剪 / prepend 后下标平移不串行，边界行重算聚合与分隔', () => {
    const a = msg({ id: 'a', msgTime: t0, userId: '1' })
    const b = msg({ id: 'b', msgTime: t0 + 60_000, userId: '1' })
    const c = msg({ id: 'c', msgTime: t0 + 120_000, userId: '1' })
    const base = [a, b, c]
    let state = syncRoomMessageDerived(base, createRoomMessageDerived(), {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.compactIds.has('b')).toBe(true)
    expect(state.compactIds.has('c')).toBe(true)

    // 裁掉头部 a：b 成为首行，不再参与上一条聚合；c 仍与 b 聚合
    state = syncRoomMessageDerived([b, c], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.compactIds.has('b')).toBe(false)
    expect(state.compactIds.has('c')).toBe(true)
    expect(state.dividers.has('a')).toBe(false)

    // prepend 更早的 d：d 有日期分隔，b 与 a 的 gap 关系按新前驱重算
    const d = msg({ id: 'd', msgTime: t0 - 5 * 60_000, userId: '1' })
    state = syncRoomMessageDerived([d, b, c], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.dividers.get('d')).toBe('今天')
    expect(state.compactIds.has('d')).toBe(false)
    // b 与 d 同为 userId=1、间隔 5min > 2min，不聚合；c 与 b 聚合
    expect(state.compactIds.has('b')).toBe(false)
    expect(state.compactIds.has('c')).toBe(true)
  })

  it('未读分割线所在行不吃聚合，unreadIndex 变化时只更新对应行', () => {
    const a = msg({ id: 'a', msgTime: t0 })
    const b = msg({ id: 'b', msgTime: t0 + 60_000 })
    const c = msg({ id: 'c', msgTime: t0 + 120_000 })
    const list = [a, b, c]
    let state = syncRoomMessageDerived(list, createRoomMessageDerived(), {
      ownerId: 1,
      unreadIndex: 1,
      now,
    })
    expect(state.compactIds.has('b')).toBe(false)
    expect(state.compactIds.has('c')).toBe(true)
    state = syncRoomMessageDerived(list, state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.compactIds.has('b')).toBe(true)
    // 同一数组、无相关变化时直接复用原状态
    expect(syncRoomMessageDerived(list, state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })).toBe(state)
  })

  it('引用块配色随目标消息与房主身份更新，prepend 目标出现时可纠正旧配色', () => {
    const host = msg({ id: 'host', msgIdClient: 'client-host', msgIdServer: 'server-host', msgTime: t0, userId: '1' })
    const reply = msg({
      id: 'reply',
      kind: 'reply',
      msgTime: t0 + 60_000,
      userId: '2',
      quote: { nick: '成员', text: 'hi', isGift: false, messageId: 'client-host' },
    })
    // 目标不在窗口里：保守判粉丝
    let state = syncRoomMessageDerived([reply], createRoomMessageDerived(), {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.quoteTones.get('reply')).toBe('fan')

    state = syncRoomMessageDerived([host, reply], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.quoteTones.get('reply')).toBe('host')

    // 房主身份口径变化（切账号）也要重算
    state = syncRoomMessageDerived([host, reply], state, {
      ownerId: 2,
      unreadIndex: -1,
      now,
    })
    expect(state.quoteTones.get('reply')).toBe('member')

    // 引用礼物消息固定 gift
    const giftReply = msg({
      id: 'gift-reply',
      kind: 'reply',
      msgTime: t0 + 120_000,
      quote: { nick: '成员', text: '礼物', isGift: true, messageId: 'none' },
    })
    state = syncRoomMessageDerived([host, reply, giftReply], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.quoteTones.get('gift-reply')).toBe('gift')

    // 删除目标后，引用回退为粉丝
    state = syncRoomMessageDerived([reply, giftReply], state, {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.quoteTones.get('reply')).toBe('fan')
    expect(state.quoteTones.has('host')).toBe(false)
  })

  it('跨天后复用缓存的分隔文案要重算', () => {
    const a = msg({ id: 'a', msgTime: t0 })
    let state = syncRoomMessageDerived([a], createRoomMessageDerived(), {
      ownerId: 1,
      unreadIndex: -1,
      now,
    })
    expect(state.dividers.get('a')).toBe('今天')
    const nextDay = new Date(2026, 11, 7, 10, 0, 0)
    state = syncRoomMessageDerived([a], state, {
      ownerId: 1,
      unreadIndex: -1,
      now: nextDay,
    })
    expect(state.dividers.get('a')).toBe('昨天')
  })
})
