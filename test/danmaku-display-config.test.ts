import { describe, expect, it } from 'vitest'
import { CONFIG_DEFAULTS, CONFIG_ENUMS, DANMAKU_DISPLAY_KEYS, isDanmakuDisplayKey } from '../src/common/app-config'

describe('弹幕显示独立开关配置', () => {
  it('四项开关默认全开且仅接受 on / off', () => {
    for (const key of DANMAKU_DISPLAY_KEYS) {
      expect(isDanmakuDisplayKey(key)).toBe(true)
      expect(CONFIG_DEFAULTS[key]).toBe('on')
      expect(CONFIG_ENUMS[key]).toEqual(['on', 'off'])
    }
    expect(DANMAKU_DISPLAY_KEYS).toHaveLength(4)
    expect(isDanmakuDisplayKey('danmakuPlacement')).toBe(false)
  })
})
