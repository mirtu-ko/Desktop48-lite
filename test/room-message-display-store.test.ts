// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

type Listener = (payload: { key: string, value: string }) => void

function stubMainAPI() {
  let listener: Listener | null = null
  const getConfig = vi.fn(async (key: string) => key === 'roomMessageShowAvatarFrames' ? 'on' : 'off')
  const setConfig = vi.fn(async () => {})
  ;(window as any).mainAPI = {
    getConfig,
    setConfig,
    roomMessageDisplayChanged: vi.fn((cb: Listener) => {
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

describe('stores/room-message-display', () => {
  it('首次读取三项配置并建立跨窗口实时同步', async () => {
    const api = stubMainAPI()
    const store = await import('../src/renderer/src/stores/room-message-display')
    await store.ensureRoomMessageDisplay()
    expect(api.getConfig).toHaveBeenCalledTimes(3)
    expect(store.roomMessageDisplay.value.roomMessageShowAvatarFrames).toBe(true)
    expect(store.roomMessageDisplay.value.roomMessageShowBubbleSkins).toBe(false)

    api.fire({ key: 'roomMessageShowBubbleSkins', value: 'on' })
    await nextTick()
    expect(store.roomMessageDisplay.value.roomMessageShowBubbleSkins).toBe(true)
  })

  it('写入失败时回滚，不把错误状态留在界面上', async () => {
    const api = stubMainAPI()
    api.setConfig.mockRejectedValueOnce(new Error('disk full'))
    const store = await import('../src/renderer/src/stores/room-message-display')
    const ok = await store.setRoomMessageDisplay('roomMessageShowBackground', true)
    expect(ok).toBe(false)
    expect(api.setConfig).toHaveBeenCalledWith('roomMessageShowBackground', 'on')
    expect(store.roomMessageDisplay.value.roomMessageShowBackground).toBe(false)
  })
})
