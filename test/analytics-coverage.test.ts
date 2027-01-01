import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 埋点口径的守卫测试。这些约定改一行就静默失效，看板要几周后才看得出来，运行时又无法断言，
// 因此从源码文本里守——与 use-bilibili-room.test.ts 的行为用例互补：那边测「会不会报」，
// 这边测「上报点是否只有一个 / 顺序是否还在」。

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
}

const BILIBILI_ROOM = readSource('../src/renderer/src/composables/use-bilibili-room.ts')
const LIVES_BILIBILI = readSource('../src/renderer/src/pages/LivesBilibili.vue')
const FANPAI_COMPOSER = readSource('../src/renderer/src/components/rooms/FanpaiComposer.vue')
const ROOMS = readSource('../src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue')
const UMAMI = readSource('../src/renderer/src/utils/umami.ts')

/** 取某段声明到下一个顶层函数之间的源码：比非贪婪正则可靠，函数尾新加的逻辑也在范围内 */
function blockOf(source: string, declaration: string): string {
  const start = source.indexOf(declaration)
  expect(start).toBeGreaterThan(-1)
  const rest = source.slice(start + declaration.length)
  const end = rest.search(/\n(?:export )?(?:async )?function /)
  return end === -1 ? rest : rest.slice(0, end)
}

describe('danmaku:room 一场只报一条', () => {
  it('上报只落在 report() 里：多个上报点会让命中率分母翻倍', () => {
    expect(BILIBILI_ROOM.match(/trackEvent\('danmaku:room'/g) ?? []).toHaveLength(1)
  })

  it('report() 自身带单次闸门', () => {
    const report = BILIBILI_ROOM.match(/function report\([\s\S]*?\n {2}\}/)?.[0] ?? ''
    expect(report).toContain('if (reported)')
    expect(report).toContain('reported = true')
  })

  it('没等到裁决就结束报 abort，且只有已开始匹配才报', () => {
    const stop = BILIBILI_ROOM.match(/function stop\(\)[\s\S]*?\n {2}\}/)?.[0] ?? ''
    expect(stop).toContain('if (started)')
    expect(stop).toContain('report(\'abort\', attempt)')
  })

  it('耗尽时按末次是否抛异常分报 error / none，且不带 attempt（恒等于上限）', () => {
    expect(BILIBILI_ROOM).toContain('report(lastAttemptErrored ? \'error\' : \'none\')')
    expect(BILIBILI_ROOM).toContain('lastAttemptErrored = true')
  })

  it('命中时报 attempt 与 result，便于看「第几次才匹配上」', () => {
    expect(BILIBILI_ROOM).toContain('report(\'ok\', attempt)')
    expect(BILIBILI_ROOM).toContain('trackEvent(\'danmaku:room\', attemptNo === undefined ? { result } : { result, attempt: attemptNo })')
  })
})

describe('翻牌付费链路四段都有上报', () => {
  it('打开、被风控拦、拉价格失败、提交都有点', () => {
    expect(FANPAI_COMPOSER).toContain('trackEvent(\'fanpai:compose_open\'')
    expect(FANPAI_COMPOSER).toContain('trackEvent(\'fanpai:blocked\'')
    expect(FANPAI_COMPOSER).toContain('trackEvent(\'fanpai:costs_fail\'')
    expect(FANPAI_COMPOSER.match(/trackEvent\('fanpai:submit'/g) ?? []).toHaveLength(2)
  })

  it('blocked 带 reason，否则不知道卡在哪道闸', () => {
    expect(FANPAI_COMPOSER).toContain('reason: permission.reason || \'unknown\'')
  })

  it('submit 不带提问内容与鸡腿数额（付费内容 + 高基数）', () => {
    const submit = FANPAI_COMPOSER.match(/trackEvent\('fanpai:submit'[\s\S]*?\}\)/g) ?? []
    expect(submit).toHaveLength(2)
    for (const line of submit) {
      expect(line).not.toMatch(/question|content|draft/i)
      expect(line).not.toMatch(/price|cost|chicken/i)
    }
  })

  it('成功上报夹在「记住偏好」与「提示成功」之间：顺序换了就看不出偏好是否生效', () => {
    const saved = FANPAI_COMPOSER.indexOf('saveFanpaiPreference({ answerType')
    const report = FANPAI_COMPOSER.indexOf('trackEvent(\'fanpai:submit\', { starName: props.memberName, result: \'ok\'')
    const toast = FANPAI_COMPOSER.indexOf('ElMessage.success(\'提问成功\')')
    expect(saved).toBeGreaterThan(-1)
    expect(report).toBeGreaterThan(saved)
    expect(toast).toBeGreaterThan(report)
  })
})

describe('发言墙命中走 room:send_blocked', () => {
  it('只在 noticeSpeakBlock 里上报，避免每个调用点各发一次', () => {
    expect(ROOMS.match(/trackEvent\('room:send_blocked'/g) ?? []).toHaveLength(1)
  })

  it('被墙时 Enter / 输入框点击也要提示，不能静默丢弃', () => {
    const notice = ROOMS.match(/function noticeSpeakBlock\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(notice).toContain('trackEvent(\'room:send_blocked\', { reason: block })')
    expect(blockOf(ROOMS, 'async function onSendClick')).toContain('noticeSpeakBlock()')
  })
})

describe('b 站直播新增功能埋点', () => {
  it('关注直播入口、列表加载与打开卡片都有低基数上报', () => {
    expect(LIVES_BILIBILI).toContain('trackEvent(\'bilibili:tab_open\')')
    expect(LIVES_BILIBILI).toContain('trackEvent(\'bilibili:follow_open\')')
    expect(LIVES_BILIBILI).toContain('trackEvent(\'bilibili:follow_load\', { result: \'ok\', count: countBucket(roomsList.length) })')
    expect(LIVES_BILIBILI).toContain('trackEvent(\'bilibili:follow_load\', { result: \'fail\', reason: getBilibiliFollowFailReason(message) })')
    const calls = LIVES_BILIBILI.match(/trackEvent\('bilibili:[^)]*\)/g) ?? []
    expect(calls).toHaveLength(4)
    for (const call of calls)
      expect(call).not.toMatch(/roomId|uname|face|cover|title|Cookie/)
  })
})

describe('umami.ts 的口径注释与代码同步', () => {
  it('注释里写明 danmaku:room 的 attempt 只在命中 / 中断时报', () => {
    expect(UMAMI).toContain('danmaku:room 的 attempt 只在命中 / 中断时报')
  })

  it('注释里写明发言墙走 room:send_blocked', () => {
    expect(UMAMI).toContain('发言墙走 room:send_blocked')
  })
})

describe('房间发送埋点', () => {
  it('hasReply 在发送前取材：发送成功会清空回复态，await 后再读永远是 no', () => {
    // 取值早于 await：否则回复成功的样本全部落成 hasReply=no，只剩失败的带 yes
    expect(ROOMS).toMatch(/const hasReply = replyTarget\.value \? 'yes' : 'no'[\s\S]{0,120}await sendMessage\(text\)/)
    // 上报用的是快照变量，不是发送后的实时值
    expect(ROOMS).toMatch(/trackEvent\('room:send', \{[\s\S]{0,160}hasReply,/)
  })
})
