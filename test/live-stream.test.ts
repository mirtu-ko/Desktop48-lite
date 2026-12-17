import { describe, expect, it } from 'vitest'
import {
  BilibiliStreamError,
  buildPlaybackUrl,
  getRiskRetryDelayMs,
  getStreamRetryDelay,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  isPlaybackStarving,
  isRetryableStreamError,
  isRiskCooldownError,
  normalizeBilibiliLiveError,
  pickPreferredStream,
  pickPreferredVodStream,
  readPlaybackProgress,
  resolveRecordSourceUrl,
} from '@renderer/utils/live-stream'
import { formatMediaTime } from '@renderer/utils/time-format'
import { isRoomClosed } from '@renderer/utils/room-status'

/**
 * 直播 / 回放链路的纯函数回归。
 *
 * 这些是播放器行为的「开关」：选错流会黑屏、URL 不换会被 mpegts 复用旧连接、
 * 下播判定错了会一直重试。之前全靠手工点播放验证，这里固定住口径。
 */
describe('pickPreferredStream（公演直播）', () => {
  const stream = (streamType: number, streamPath = 'rtmp://a/1') => ({ streamType, streamPath })

  it('优先高清（streamType=2）', () => {
    expect(pickPreferredStream([stream(1, 'rtmp://sd'), stream(2, 'rtmp://hd')])?.streamPath)
      .toBe('rtmp://hd')
  })

  it('没有高清时回落到第一条有地址的流', () => {
    expect(pickPreferredStream([stream(1, 'rtmp://sd')])?.streamPath).toBe('rtmp://sd')
  })

  it('高清没有地址时不算数', () => {
    expect(pickPreferredStream([stream(2, ''), stream(1, 'rtmp://sd')])?.streamPath)
      .toBe('rtmp://sd')
  })

  it('全空 / undefined 返回 null', () => {
    expect(pickPreferredStream([])).toBeNull()
    expect(pickPreferredStream(undefined)).toBeNull()
  })
})

describe('pickPreferredVodStream（公演回放）', () => {
  const vod = (streamType: number, streamPath = 'https://v/1.m3u8') => ({ streamType, streamPath })

  it('优先超清（3）', () => {
    expect(pickPreferredVodStream([vod(2), vod(3, 'https://v/4k.m3u8')])?.streamPath)
      .toBe('https://v/4k.m3u8')
  })

  it('没有超清回落高清', () => {
    expect(pickPreferredVodStream([vod(1), vod(2)])?.streamType).toBe(2)
  })

  it('全空返回 null', () => {
    expect(pickPreferredVodStream([])).toBeNull()
  })
})

describe('buildPlaybackUrl', () => {
  it('带时间戳与重启序号（避免复用旧连接）', () => {
    expect(buildPlaybackUrl('http://127.0.0.1:8080/live/abc.flv', 3, 1_700_000_000_000))
      .toBe('http://127.0.0.1:8080/live/abc.flv?t=1700000000000&r=3')
  })

  it('重启序号变化即 URL 变化', () => {
    const a = buildPlaybackUrl('http://h/x.flv', 0, 1)
    const b = buildPlaybackUrl('http://h/x.flv', 1, 1)
    expect(a).not.toBe(b)
  })
})

describe('下播 / 下架判定', () => {
  it('两类终结文案各自命中', () => {
    expect(isLiveEndedMessage('回放生成中')).toBe(true)
    expect(isLiveRemovedMessage('该成员直播已被删除')).toBe(true)
    expect(isLiveEndedMessage('该成员直播已被删除')).toBe(false)
  })

  it('user 源：回放态或已是 http 地址即视为结束', () => {
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'rtmp://a/1' }, 'user')).toBe(true)
    expect(isEndedLiveDetail({ review: false, playStreamPath: 'https://v/1.m3u8' }, 'user'))
      .toBe(true)
    expect(isEndedLiveDetail({ review: false, playStreamPath: 'rtmp://a/1' }, 'user')).toBe(false)
  })

  it('open 源没有 review 概念，不算结束（交给重试链）', () => {
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'https://v/1.m3u8' }, 'open'))
      .toBe(false)
  })
})

describe('resolveRecordSourceUrl（录制取源判决）', () => {
  it('仍在直播中的 rtmp 地址原样返回', () => {
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }, 'user'))
      .toBe('rtmp://idol.tv.48.cn/live/abc')
  })

  it('下播后的回放 VOD 返回空串，表示应结束录制', () => {
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe('')
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }, 'user')).toBe('')
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe('')
  })

  it('暂时拿不到地址返回 null（交给主进程按无人应答回退旧地址）', () => {
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: '' }, 'user')).toBeNull()
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: '' }, 'open')).toBeNull()
  })

  it('open 源恒不判结束，直播流地址照常返回', () => {
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'rtmp://live/abc' }, 'open')).toBe('rtmp://live/abc')
  })
})

describe('isRoomClosed', () => {
  it('无留言板 = 已关闭', () => {
    expect(isRoomClosed(false)).toBe(true)
  })

  it('有留言板 = 未关闭', () => {
    expect(isRoomClosed(true)).toBe(false)
  })

  it('字段缺失（null）不据此推断，而是看服务端文案', () => {
    expect(isRoomClosed(null)).toBe(false)
    expect(isRoomClosed(null, '该房间已关闭')).toBe(true)
  })

  it('其它错误不误判成关闭', () => {
    expect(isRoomClosed(true, '网络异常')).toBe(false)
  })
})

describe('formatMediaTime', () => {
  it('不足一小时是 mm:ss，超过是 hh:mm:ss', () => {
    expect(formatMediaTime(0)).toBe('00:00')
    expect(formatMediaTime(59)).toBe('00:59')
    expect(formatMediaTime(65)).toBe('01:05')
    expect(formatMediaTime(3600)).toBe('01:00:00')
    expect(formatMediaTime(3725)).toBe('01:02:05')
  })

  it('负数与非有限值都按 0，不出现 Invalid Date', () => {
    expect(formatMediaTime(-5)).toBe('00:00')
    expect(formatMediaTime(Number.NaN)).toBe('00:00')
    expect(formatMediaTime(Number.POSITIVE_INFINITY)).toBe('00:00')
  })
})

describe('readPlaybackProgress（播放饥饿采样）', () => {
  const ranges = (...pairs: [number, number][]) => ({
    length: pairs.length,
    end: (index: number) => pairs[index][1],
  })

  it('取最后一段缓冲的结束时刻（多段时不能取第一段）', () => {
    const sample = readPlaybackProgress({
      paused: false,
      ended: false,
      currentTime: 12,
      buffered: ranges([0, 10], [10.5, 14]),
    })
    expect(sample.bufferedEnd).toBe(14)
  })

  it('无缓冲区间时 bufferedEnd 为 0', () => {
    const sample = readPlaybackProgress({
      paused: false,
      ended: false,
      currentTime: 0,
      buffered: ranges(),
    })
    expect(sample.bufferedEnd).toBe(0)
  })
})

describe('isPlaybackStarving（播放冻结判定）', () => {
  const sample = (over: Partial<{ paused: boolean, ended: boolean, currentTime: number, bufferedEnd: number }> = {}) => ({
    paused: false,
    ended: false,
    currentTime: 30,
    bufferedEnd: 31.5,
    ...over,
  })

  it('位置正常前进不算饥饿', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 31 }))).toBe(false)
  })

  it('位置原地不动即为饥饿（无论缓冲是否还有余量）', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 30 }))).toBe(true)
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 30, bufferedEnd: 40 }))).toBe(true)
  })

  it('用户暂停、已 ended、尚未起播都不上报', () => {
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ paused: true }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ ended: true }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0 }))).toBe(false)
  })

  it('追帧（1.1x）造成的超量推进也算前进，不误判', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 31.1 }))).toBe(false)
  })

  it('epsilon 边界：差值恰为 0.05 不算冻结（严格小于），差 0.049 算', () => {
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0.05 }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0.049 }))).toBe(true)
  })
})

describe('normalizeBilibiliLiveError（B 站直播错误归一）', () => {
  it('未开播文案归一成统一下播错误', () => {
    expect(normalizeBilibiliLiveError(new Error('B 站直播间当前未开播')).message).toBe('回放生成中')
    expect(normalizeBilibiliLiveError(new Error('not_live')).message).toBe('回放生成中')
  })

  it('房间不存在归一成下架错误', () => {
    expect(normalizeBilibiliLiveError(new Error('未找到对应的 B 站直播间')).message).toBe('该成员直播已被删除')
    expect(normalizeBilibiliLiveError(new Error('not_found')).message).toBe('该成员直播已被删除')
  })

  it('其余错误原样透传，字符串错误包成 Error', () => {
    const error = new Error('B 站接口触发风控，请稍后重试')
    expect(normalizeBilibiliLiveError(error)).toBe(error)
    expect(normalizeBilibiliLiveError('boom').message).toBe('boom')
  })
})

describe('bilibiliStreamError（B 站拉流错误映射）', () => {
  it('根据错误码映射结束态，与错误文案无关', () => {
    const ended = new BilibiliStreamError({ code: 'not_live', message: 'offline' })
    const removed = new BilibiliStreamError({ code: 'not_found', message: 'missing' })
    expect(ended.message).toBe('回放生成中')
    expect(removed.message).toBe('该成员直播已被删除')
    expect(isRetryableStreamError(ended)).toBe(false)
    expect(isRetryableStreamError(removed)).toBe(false)
  })

  it('根据错误码和截止时间处理冷却及网络重试', () => {
    const retryAt = Date.now() + 42_000
    const risk = new BilibiliStreamError({ code: 'api_risk', message: 'rate limited', retryAt })
    expect(isRiskCooldownError(risk)).toBe(true)
    expect(getRiskRetryDelayMs(risk)).toBeGreaterThan(41_000)
    expect(getRiskRetryDelayMs(risk)).toBeLessThanOrEqual(42_000)
    const network = new BilibiliStreamError({ code: 'network', message: 'unavailable' })
    expect(getStreamRetryDelay(network, 2)).toBe(4000)
    expect(isRiskCooldownError(new BilibiliStreamError({ code: 'no_stream', message: '风控，约 12 秒后重试' }))).toBe(false)
  })
})

describe('isRetryableStreamError / getStreamRetryDelay（B 站/断流重试分类）', () => {
  it('下播/不存在不重试，网络/风控错误可重试', () => {
    expect(isRetryableStreamError(new Error('回放生成中'))).toBe(false)
    expect(isRetryableStreamError(new Error('该成员直播已被删除'))).toBe(false)
    expect(isRetryableStreamError(new Error('BilibiliLiveError: B 站直播间当前未开播'))).toBe(false)
    expect(isRetryableStreamError(new Error('未找到对应的 B 站直播间'))).toBe(false)
    expect(isRetryableStreamError(new Error('B 站接口请求失败，请检查网络后重试'))).toBe(true)
    expect(isRetryableStreamError(new Error('B 站接口触发风控，请稍后重试'))).toBe(true)
    expect(isRetryableStreamError('unknown')).toBe(true)
  })

  it('风控等待冷却剩余时长（含主进程倒计时提示），网络指数退避，其他保持固定基础间隔', () => {
    // 主进程会附带「约 N 秒后重试」：重试必须等满这个冷却窗口
    expect(getStreamRetryDelay(new Error('B 站接口触发风控，约 42 秒后重试'), 1)).toBe(42000)
    // 兼容 WBI 等其他风控错误详情，只要有倒计时提示就按提示等待
    expect(getRiskRetryDelayMs(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'))).toBe(12000)
    expect(getStreamRetryDelay(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'), 2)).toBe(12000)
    // 没有倒计时数字的风控错误按主进程默认 60 秒冷却兜底（不能 5s/10s/20s 撞在冷却内）
    expect(getStreamRetryDelay(new Error('B 站接口触发风控'), 1)).toBe(60000)
    expect(getStreamRetryDelay(new Error('B 站接口触发风控，请稍后重试'), 4)).toBe(60000)
    expect(getStreamRetryDelay(new Error('B 站接口请求失败，请检查网络后重试'), 1)).toBe(2000)
    expect(getStreamRetryDelay(new Error('网络超时'), 2)).toBe(4000)
    expect(getStreamRetryDelay(new Error('网络超时'), 5)).toBe(15000)
    expect(getStreamRetryDelay(new Error('其他错误'), 3)).toBe(2000)
  })

  it('isRiskCooldownError 只识别风控/冷却提示错误，供加载提示显示倒计时', () => {
    expect(isRiskCooldownError(new Error('B 站接口触发风控，约 42 秒后重试'))).toBe(true)
    expect(isRiskCooldownError(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'))).toBe(true)
    expect(isRiskCooldownError(new Error('B 站接口请求失败，请检查网络后重试'))).toBe(false)
    expect(isRiskCooldownError('普通错误')).toBe(false)
  })
})
