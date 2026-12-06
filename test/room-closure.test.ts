import { describe, expect, it } from 'vitest'
import { pickClosureHints, resolveRoomClosure } from '@renderer/utils/room-closure'

/** 关闭态归属（纯函数）：快照线索 vs 当前频道 room/info 复核结论 vs 进房实时结论 */

const archive = { serverId: '28889369', channelId: '41128503' }

describe('pickClosureHints', () => {
  /** 现网快照：server 28889369 下登记了已关闭的小房间频道 41128503 */
  const closedChannels = [
    { serverId: '28889369', channelId: '41128503' },
    { serverId: '1246457', channelId: '1279471' },
  ]

  it('同 server 下与当前频道不同的关闭频道会成为线索', () => {
    // 回归：柳雨呈的大房间 35967261 还活着，但同 server 的小房间 41128503 关了
    const hints = pickClosureHints(closedChannels, [{ userId: 159711310, serverId: '28889369', channelId: '35967261' }])
    expect(hints.get(159711310)).toEqual(archive)
  })

  it('关闭频道正是当前 jump 频道时不作线索（那是房间关闭后退到的直播频道）', () => {
    const hints = pickClosureHints(closedChannels, [{ userId: 1, serverId: '28889369', channelId: '41128503' }])
    expect(hints.has(1)).toBe(false)
  })

  it('server 对不上、或没有关闭频道时不作线索', () => {
    expect(pickClosureHints(closedChannels, [{ userId: 2, serverId: '999', channelId: '35967261' }]).size).toBe(0)
    expect(pickClosureHints([], [{ userId: 3, serverId: '28889369', channelId: '35967261' }]).size).toBe(0)
  })

  it('同一 server 多个关闭频道时取首个，成员之间互不串台', () => {
    const hints = pickClosureHints(
      [
        { serverId: '1246457', channelId: '1279471' },
        { serverId: '1246457', channelId: '1623678' },
      ],
      [
        { userId: 63571, serverId: '1246457', channelId: '1344937' },
        { userId: 63566, serverId: '1115196', channelId: '1247148' },
      ],
    )
    expect(hints.get(63571)).toEqual({ serverId: '1246457', channelId: '1279471' })
    expect(hints.has(63566)).toBe(false)
  })
})

describe('resolveRoomClosure', () => {
  it('没有线索、没有实时结论：按未关闭展示', () => {
    expect(resolveRoomClosure({ archive: null, verdict: undefined })).toBeUndefined()
  })

  it('线索未经复核：先按未关闭展示，不在启动瞬间误标（复核回来再定）', () => {
    expect(resolveRoomClosure({ archive, verdict: undefined })).toBeUndefined()
  })

  it('复核出当前频道还有留言板：线索属于同 server 的旧房间 / 小房间，不标已关闭', () => {
    // 回归：柳雨呈的 server 28889369 里，小房间 41128503 关闭被登记成整间关闭，
    // 实际大房间 35967261 的 hasMsgBoard 仍在
    expect(resolveRoomClosure({ archive, verdict: 'open' })).toBeUndefined()
  })

  it('复核出当前频道确实没有留言板：保留关闭态与存档频道', () => {
    expect(resolveRoomClosure({ archive, verdict: 'closed' })).toEqual(archive)
  })

  it('复核失败（网络类）：线索是唯一依据，照旧按已关闭展示', () => {
    expect(resolveRoomClosure({ archive, verdict: 'failed' })).toEqual(archive)
  })

  it('进房结论压过复核：确认已重开就不标，确认关了就用存档频道', () => {
    expect(resolveRoomClosure({ archive, verdict: 'closed', override: 'open' })).toBeUndefined()
    expect(resolveRoomClosure({ archive, verdict: 'open', override: 'closed' })).toEqual(archive)
  })

  it('进房确认已关闭但没有存档频道：关闭态成立，历史频道为空', () => {
    expect(resolveRoomClosure({ archive: null, verdict: undefined, override: 'closed' })).toBeNull()
  })
})
