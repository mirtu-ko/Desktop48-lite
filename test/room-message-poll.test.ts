import { describe, expect, it } from 'vitest'
import { MESSAGE_POLL_MS, MESSAGE_POLL_QCHAT_MS, shouldSkipMessagePoll } from '@renderer/utils/room-message-poll'

/** 房间消息轮询节流（纯函数）：QChat 覆盖当前频道时把 5s 轮询放宽到 30s */

describe('shouldSkipMessagePoll', () => {
  it('没订 QChat 时每 5s 照常轮询', () => {
    expect(shouldSkipMessagePoll({ qchatCovered: false, sinceLastPollMs: MESSAGE_POLL_MS })).toBe(false)
    expect(shouldSkipMessagePoll({ qchatCovered: false, sinceLastPollMs: MESSAGE_POLL_MS - 1 })).toBe(false)
  })

  it('QChat 覆盖当前频道时 30s 内跳过轮询', () => {
    expect(shouldSkipMessagePoll({ qchatCovered: true, sinceLastPollMs: MESSAGE_POLL_MS })).toBe(true)
    expect(shouldSkipMessagePoll({ qchatCovered: true, sinceLastPollMs: MESSAGE_POLL_QCHAT_MS - 1 })).toBe(true)
  })

  it('放宽窗口一到就补拉一次', () => {
    expect(shouldSkipMessagePoll({ qchatCovered: true, sinceLastPollMs: MESSAGE_POLL_QCHAT_MS })).toBe(false)
  })

  it('force 绕过节流：切回页面立即补拉', () => {
    expect(shouldSkipMessagePoll({ force: true, qchatCovered: true, sinceLastPollMs: 1 })).toBe(false)
  })

  it('从没轮询过（`lastMessagePollAt = 0` 对应的巨大间隔）放行', () => {
    // 换频道会把上次时刻清成 0，这时隔就是「从开机到现在」，必须立即拉一页
    expect(shouldSkipMessagePoll({ qchatCovered: true, sinceLastPollMs: Date.now() })).toBe(false)
  })
})
