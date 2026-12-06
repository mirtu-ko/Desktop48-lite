// 房间消息轮询的节流判据。纯函数，不引 Vue / Element Plus。

/** 常态轮询间隔：房间里没订 QChat 时靠它把新消息拉回来 */
export const MESSAGE_POLL_MS = 5_000

/**
 * QChat 订阅覆盖当前频道时的轮询间隔：推送已经在收，5s 轮询纯属白打接口。
 * 断开后下一个 5s tick 就会补拉（判据里要求 `connected`），不会漏消息。
 */
export const MESSAGE_POLL_QCHAT_MS = 30_000

/**
 * 这一轮轮询要不要跳过（纯函数，便于单测）。
 *
 * - `force` = 用户刚切回页面 / 刚发生本地操作：绕过节流立即补拉；
 * - 只有「QChat 正在推送**当前**频道」才值得放宽到 30s，别的频道连着不算；
 * - `sinceLastPollMs` 用 `Date.now() - 上次轮询时刻`，从没轮询过（0）自然放行。
 */
export function shouldSkipMessagePoll(input: {
  force?: boolean
  qchatCovered: boolean
  sinceLastPollMs: number
}): boolean {
  if (input.force)
    return false
  return input.qchatCovered && input.sinceLastPollMs < MESSAGE_POLL_QCHAT_MS
}
