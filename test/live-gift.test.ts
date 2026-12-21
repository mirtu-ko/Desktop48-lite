import type { LiveGift, LiveGiftQuantities } from '../src/common/live-gift'
import { describe, expect, it } from 'vitest'
import { giftOrderIssue, MAX_LIVE_GIFT_QUANTITY, MAX_ROOM_GIFT_QUANTITY, ROOM_GIFT_QUANTITIES } from '../src/common/live-gift'

const paidGift: LiveGift = { id: '9', name: '蛋糕', image: '', category: '人气', price: 10, pocket: false, stock: 0 }
const pocketGift: LiveGift = { id: '21', name: '库存花', image: '', category: '背包', price: 0, pocket: true, stock: 3 }
const limits: LiveGiftQuantities = { choices: [1, 5], custom: false }

describe('礼物数量与金额校验', () => {
  it('余额查询中仅抑制未知余额警告，仍校验数量和限制条件', () => {
    expect(giftOrderIssue(paidGift, 1, limits, undefined, { balancePending: true })).toBe('')
    expect(giftOrderIssue(paidGift, 2, limits, undefined, { balancePending: true })).toBe('请选择可赠送的数量')
    expect(giftOrderIssue(paidGift, 1, limits, undefined)).toContain('暂时无法确认鸡腿余额')
  })

  it('付费礼物严格按余额与安全整数判断', () => {
    expect(giftOrderIssue(paidGift, 5, limits, 50)).toBe('')
    expect(giftOrderIssue(paidGift, 5, limits, 49.99)).toContain('鸡腿不足')
    expect(giftOrderIssue(paidGift, 5, limits, 49)).toContain('鸡腿不足')
    expect(giftOrderIssue(paidGift, 1, limits, 50, { maxQuantity: 0 })).toContain('1–0')
  })

  it('背包礼物不依赖余额，库存不足时不改用余额', () => {
    expect(giftOrderIssue(pocketGift, 3, { choices: [], custom: true }, undefined)).toBe('')
    expect(giftOrderIssue(pocketGift, 4, { choices: [], custom: true }, 100000)).toBe('背包库存不足')
  })

  it('房间数量档位与上限符合 APK', () => {
    expect(MAX_ROOM_GIFT_QUANTITY).toBe(100)
    expect(ROOM_GIFT_QUANTITIES).toEqual([1, 20, 48, 60, 99])
    expect(giftOrderIssue(paidGift, 101, { choices: [...ROOM_GIFT_QUANTITIES], custom: true }, 100000, { maxQuantity: MAX_ROOM_GIFT_QUANTITY }))
      .toBe('请输入 1–100 的整数')
    expect(giftOrderIssue(paidGift, 1000, { choices: [], custom: true }, 100000, { maxQuantity: MAX_LIVE_GIFT_QUANTITY }))
      .toBe('请输入 1–999 的整数')
  })

  it('限制提示优先于数量校验', () => {
    expect(giftOrderIssue({ ...paidGift, restriction: 'VIP 专享' }, 2, limits, 50)).toBe('VIP 专享')
  })
})
