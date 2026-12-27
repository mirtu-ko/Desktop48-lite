import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearSmallRoomUnlocks,
  isSmallRoomUnlocked,
  markSmallRoomUnlocked,
  unmarkSmallRoomUnlocked,
} from '../src/renderer/src/utils/small-room-unlock'

describe('小房间暗号解锁态', () => {
  beforeEach(() => {
    clearSmallRoomUnlocks()
  })

  it('解锁态绑定 questionId：同一频道换题后旧题答案不再免验证', () => {
    markSmallRoomUnlocked('ch-small', 'q1')
    expect(isSmallRoomUnlocked('ch-small')).toBe(true)
    expect(isSmallRoomUnlocked('ch-small', 'q1')).toBe(true)
    expect(isSmallRoomUnlocked('ch-small', 'q2')).toBe(false)
  })

  it('兼容不带 questionId 的调用；撤销 / 清空后失效', () => {
    markSmallRoomUnlocked('ch-small')
    expect(isSmallRoomUnlocked('ch-small')).toBe(true)
    unmarkSmallRoomUnlocked('ch-small')
    expect(isSmallRoomUnlocked('ch-small')).toBe(false)
    markSmallRoomUnlocked('ch-small', 'q1')
    clearSmallRoomUnlocks()
    expect(isSmallRoomUnlocked('ch-small', 'q1')).toBe(false)
  })
})
