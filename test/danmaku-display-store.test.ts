// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

type Listener = (payload: { key: string, value: string }) => void

function stubMainAPI() {
  let listener: Listener | null = null
  const getConfig = vi.fn(async (key: string) => key === 'danmakuShowBadges' ? 'off' : 'on')
  const setConfig = vi.fn(async () => {})
  ;(window as any).mainAPI = {
    getConfig,
    setConfig,
    danmakuDisplayChanged: vi.fn((cb: Listener) => {
      listener = cb
      return () => {}
    }),
  }
  return { getConfig, setConfig, fire: (payload: { key: string, value: string }) => listener?.(payload) }
}

beforeEach(() => {
  vi.resetModules()
  delete (window as any).mainAPI
})

describe('stores/danmaku-display', () => {
  it('首次读取四项配置并建立跨窗口实时同步', async () => {
    const api = stubMainAPI()
    const store = await import('../src/renderer/src/stores/danmaku-display')
    await store.ensureDanmakuDisplay()
    expect(api.getConfig).toHaveBeenCalledTimes(4)
    expect(store.danmakuDisplay.value.danmakuShowBadges).toBe(false)
    expect(store.danmakuDisplay.value.danmakuShowGiftEffects).toBe(true)

    api.fire({ key: 'danmakuShowGiftEffects', value: 'off' })
    await nextTick()
    expect(store.danmakuDisplay.value.danmakuShowGiftEffects).toBe(false)
  })

  it('写入失败时回滚，不把错误状态留在界面上', async () => {
    const api = stubMainAPI()
    api.setConfig.mockRejectedValueOnce(new Error('disk full'))
    const store = await import('../src/renderer/src/stores/danmaku-display')
    const ok = await store.setDanmakuDisplay('danmakuShowSkins', false)
    expect(ok).toBe(false)
    expect(api.setConfig).toHaveBeenCalledWith('danmakuShowSkins', 'off')
    expect(store.danmakuDisplay.value.danmakuShowSkins).toBe(true)
  })
})
