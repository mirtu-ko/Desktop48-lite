import { formatPinyin, pinyinLine } from '@renderer/utils/member-text'
import { describe, expect, it } from 'vitest'

describe('formatPinyin（姓名拼音展示）', () => {
  it('全小写按词补词首大写', () => {
    expect(formatPinyin('zhang yuge')).toBe('Zhang Yuge')
    expect(formatPinyin('  zhang   yuge ')).toBe('Zhang Yuge')
  })

  it('已带驼峰的原样保留', () => {
    expect(formatPinyin('Ju JingYi')).toBe('Ju JingYi')
    expect(formatPinyin('Zhang Yuge')).toBe('Zhang Yuge')
  })

  it('脏值回退空串', () => {
    expect(formatPinyin('')).toBe('')
    expect(formatPinyin(undefined)).toBe('')
    expect(formatPinyin('—')).toBe('')
    expect(formatPinyin('陆婷玉')).toBe('')
  })

  it('全大写同样规整成词首大写（防御脏值）', () => {
    expect(formatPinyin('ZHANG YUGE')).toBe('Zhang Yuge')
  })

  it('幂等：搜索结果与展示文本共用的前提', () => {
    for (const raw of ['zhang yuge', 'Ju JingYi', 'Bian  JiaNing', 'ZHANG YUGE', '-', ''])
      expect(formatPinyin(formatPinyin(raw))).toBe(formatPinyin(raw))
  })
})

describe('pinyinLine（卡片第二行 / 搜索共用的文本）', () => {
  it('拼音优先，缺失回退缩写', () => {
    expect(pinyinLine({ pinyin: 'zhang yuge', abbr: 'zyg' })).toBe('Zhang Yuge')
    expect(pinyinLine({ pinyin: '', abbr: 'zyg' })).toBe('zyg')
    expect(pinyinLine({ pinyin: '-', abbr: 'zyg' })).toBe('zyg')
    expect(pinyinLine({ pinyin: '', abbr: '' })).toBe('')
  })
})
