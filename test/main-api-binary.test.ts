// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: () => Promise.resolve(() => {}),
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({}),
}))

const { installMainAPI } = await import('../src/mainAPI')

beforeEach(() => {
  invokeMock.mockReset()
  delete (window as any).mainAPI
  installMainAPI()
})

describe('mainAPI PAG 二进制传输', () => {
  it('桥接层回 base64 字符串，适配层还原为 Uint8Array', async () => {
    invokeMock.mockImplementation(async (_command: string, payload: { channel: string }) => {
      if (payload.channel === 'pocketEntryEffect')
        return 'AAEC/w=='
      if (payload.channel === 'pocketGiftEffect') {
        return {
          pag: 'cGFnLWJ5dGVz',
          playTime: 5,
          giftName: '心锁',
        }
      }
      return null
    })

    const entry = await window.mainAPI.pocketEntryEffect('https://source.48.cn/entry.zip')
    expect(entry).toBeInstanceOf(Uint8Array)
    expect(Array.from(entry ?? [])).toEqual([0, 1, 2, 255])

    const gift = await window.mainAPI.pocketGiftEffect({
      zipPath: 'https://source.48.cn/gift.zip',
      playTime: 5,
      giftName: '心锁',
    })
    expect(gift?.pag).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(gift?.pag)).toBe('pag-bytes')
    expect(gift?.playTime).toBe(5)
    expect(gift?.giftName).toBe('心锁')
  })
})
