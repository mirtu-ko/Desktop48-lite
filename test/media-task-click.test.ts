import { describe, expect, it } from 'vitest'
import { decideMediaTaskClick } from '@renderer/services/task-runtime'

describe('decideMediaTaskClick（录制/下载单按钮点击判决）', () => {
  const base = { running: false, busy: false, now: 10_000, startedAt: 0, stoppedAt: 0 }

  it('空闲时点击即启动', () => {
    expect(decideMediaTaskClick(base)).toBe('start')
  })

  it('启动中（busy）忽略点击', () => {
    expect(decideMediaTaskClick({ ...base, busy: true })).toBe('ignore')
  })

  it('启动完成后 600ms 内忽略停止，避免双击误取消刚发起的任务', () => {
    expect(decideMediaTaskClick({ ...base, running: true, now: 10_300, startedAt: 10_000 })).toBe('ignore')
    expect(decideMediaTaskClick({ ...base, running: true, now: 10_600, startedAt: 10_000 })).toBe('stop')
  })

  it('停止完成后 600ms 内忽略启动，避免双击“结束”的第二下重新拉起任务', () => {
    expect(decideMediaTaskClick({ ...base, now: 10_300, stoppedAt: 10_000 })).toBe('ignore')
    expect(decideMediaTaskClick({ ...base, now: 10_600, stoppedAt: 10_000 })).toBe('start')
  })
})
