import { beforeEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'desktop48:dev-flags:v1'

let store: Map<string, string>
let storageListeners: Array<(event: StorageEvent) => void>
let devFlags: typeof import('../src/renderer/src/utils/dev-flags')

beforeEach(async () => {
  vi.resetModules()
  store = new Map()
  storageListeners = []
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
    addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
      if (type === 'storage')
        storageListeners.push(listener)
    },
  })
  devFlags = await import('../src/renderer/src/utils/dev-flags')
})

describe('dev-flags', () => {
  it('默认开启性能采样、关闭完整消息 dump、聊天报文抓包与小房间 QChat 直读', () => {
    expect(devFlags.devFlags.perfSampler.value).toBe(true)
    expect(devFlags.devFlags.roomMessageDump.value).toBe(false)
    expect(devFlags.devFlags.pocketDanmakuCapture.value).toBe(false)
    expect(devFlags.devFlags.smallRoomQChatPreview.value).toBe(false)
    expect(devFlags.hasStoredDevPocketDanmakuCapture()).toBe(false)
    expect(devFlags.isDevPerfSamplerEnabled()).toBe(true)
    expect(devFlags.isDevRoomMessageDumpEnabled()).toBe(false)
    expect(devFlags.isDevPocketDanmakuCaptureEnabled()).toBe(false)
    expect(devFlags.isDevSmallRoomQChatPreviewEnabled()).toBe(false)
  })

  it('切换开关会更新内存状态并写入 localStorage', () => {
    devFlags.setDevRoomMessageDump(true)
    devFlags.setDevPerfSampler(false)
    devFlags.setDevPocketDanmakuCapture(true)
    devFlags.setDevSmallRoomQChatPreview(true)

    expect(devFlags.isDevRoomMessageDumpEnabled()).toBe(true)
    expect(devFlags.isDevPerfSamplerEnabled()).toBe(false)
    expect(devFlags.isDevPocketDanmakuCaptureEnabled()).toBe(true)
    expect(devFlags.isDevSmallRoomQChatPreviewEnabled()).toBe(true)
    expect(devFlags.hasStoredDevPocketDanmakuCapture()).toBe(true)
    expect(JSON.parse(store.get(STORAGE_KEY) || '{}')).toEqual({
      roomMessageDump: true,
      perfSampler: false,
      pocketDanmakuCapture: true,
      smallRoomQChatPreview: true,
    })
  })

  it('重新加载后恢复已保存的开关值', async () => {
    store.set(STORAGE_KEY, JSON.stringify({ roomMessageDump: true, perfSampler: false, pocketDanmakuCapture: true, smallRoomQChatPreview: true }))
    vi.resetModules()
    const reloaded = await import('../src/renderer/src/utils/dev-flags')

    expect(reloaded.devFlags.roomMessageDump.value).toBe(true)
    expect(reloaded.devFlags.perfSampler.value).toBe(false)
    expect(reloaded.devFlags.pocketDanmakuCapture.value).toBe(true)
    expect(reloaded.devFlags.smallRoomQChatPreview.value).toBe(true)
    expect(reloaded.hasStoredDevPocketDanmakuCapture()).toBe(true)
  })

  it('损坏的存储值回退默认值', async () => {
    store.set(STORAGE_KEY, '{bad-json')
    vi.resetModules()
    const reloaded = await import('../src/renderer/src/utils/dev-flags')

    expect(reloaded.devFlags.roomMessageDump.value).toBe(false)
    expect(reloaded.devFlags.perfSampler.value).toBe(true)
    expect(reloaded.devFlags.pocketDanmakuCapture.value).toBe(false)
    expect(reloaded.devFlags.smallRoomQChatPreview.value).toBe(false)
    expect(reloaded.hasStoredDevPocketDanmakuCapture()).toBe(false)
  })

  it('其它窗口写入时通过 storage 事件同步内存态', () => {
    expect(storageListeners.length).toBe(1)
    const seen: boolean[] = []
    devFlags.onDevFlagsChange(flags => seen.push(flags.smallRoomQChatPreview))

    storageListeners[0]({
      key: STORAGE_KEY,
      newValue: JSON.stringify({ roomMessageDump: true, perfSampler: false, pocketDanmakuCapture: true, smallRoomQChatPreview: true }),
    } as StorageEvent)

    expect(devFlags.devFlags.roomMessageDump.value).toBe(true)
    expect(devFlags.devFlags.perfSampler.value).toBe(false)
    expect(devFlags.devFlags.pocketDanmakuCapture.value).toBe(true)
    expect(devFlags.devFlags.smallRoomQChatPreview.value).toBe(true)
    expect(devFlags.hasStoredDevPocketDanmakuCapture()).toBe(true)
    expect(seen).toEqual([true])

    storageListeners[0]({ key: 'other-key', newValue: '{}' } as StorageEvent)
    expect(devFlags.devFlags.smallRoomQChatPreview.value).toBe(true)
    expect(seen).toEqual([true])
  })

  it('开关变化通知订阅者，取消订阅后不再通知', () => {
    const seen: boolean[] = []
    const unsubscribe = devFlags.onDevFlagsChange(flags => seen.push(flags.perfSampler))

    devFlags.setDevPerfSampler(false)
    devFlags.setDevPerfSampler(true)
    unsubscribe()
    devFlags.setDevPerfSampler(false)

    expect(seen).toEqual([false, true])
  })
})
