import { describe, expect, it } from 'vitest'
import { CONFIG_DEFAULTS, CONFIG_ENUMS, isRoomMessageDisplayKey, ROOM_MESSAGE_DISPLAY_KEYS } from '../src/common/app-config'

describe('房间消息显示独立开关配置', () => {
  it('头像框 / 气泡皮肤 / 房间背景默认关闭且仅接受 on / off', () => {
    expect(ROOM_MESSAGE_DISPLAY_KEYS).toEqual([
      'roomMessageShowAvatarFrames',
      'roomMessageShowBubbleSkins',
      'roomMessageShowBackground',
    ])
    for (const key of ROOM_MESSAGE_DISPLAY_KEYS) {
      expect(isRoomMessageDisplayKey(key)).toBe(true)
      expect(CONFIG_DEFAULTS[key]).toBe('off')
      expect(CONFIG_ENUMS[key]).toEqual(['on', 'off'])
    }
    expect(isRoomMessageDisplayKey('roomMessageShowFont')).toBe(false)
  })
})
