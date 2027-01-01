import type { MemberInfo } from '../src/preload/ipc-contract'
import { describe, expect, it, vi } from 'vitest'
import { createLiveMemberInfoCache } from '../src/renderer/src/composables/use-live-member-info-cache'

const member = (id: number, nickname = `成员${id}`): MemberInfo => ({ userId: String(id), nickname } as MemberInfo)

describe('直播列表会话级成员信息缓存', () => {
  it('同一 userId 顺序与并发查询只打一次 loader；命中缓存不再重复 IPC', async () => {
    const loader = vi.fn(async (userId: number) => member(userId))
    const cache = createLiveMemberInfoCache(loader)
    const [first, sameBatch] = await Promise.all([cache.get(10001), cache.get(10001)])
    expect(first).toEqual(member(10001))
    expect(sameBatch).toBe(first)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(await cache.get(10001)).toBe(first)
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('null（成员不在本地库）也作为有效结果缓存；loader 失败不写缓存，下次可重试', async () => {
    const loader = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('ipc failed'))
      .mockResolvedValueOnce(member(10003))
    const cache = createLiveMemberInfoCache(loader)
    expect(await cache.get(10002)).toBeNull()
    expect(await cache.get(10002)).toBeNull()
    expect(loader).toHaveBeenCalledTimes(1)

    await expect(cache.get(10003)).rejects.toThrow('ipc failed')
    expect(await cache.get(10003)).toEqual(member(10003))
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it('clear 后重新查询；清空前在途旧回包不得回写新缓存', async () => {
    let resolveOld!: (value: MemberInfo | null) => void
    const loader = vi.fn()
      .mockResolvedValueOnce(member(10001, '旧'))
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve }))
      .mockResolvedValue(member(10001, '新'))
    const cache = createLiveMemberInfoCache(loader)
    expect((await cache.get(10001))?.nickname).toBe('旧')
    cache.clear()

    const inflight = cache.get(10001)
    cache.clear()
    resolveOld(member(10001, '清空前在途'))
    // 调用方仍收到本次请求的结果，但缓存已换代：不得被旧回包写回。
    expect((await inflight)?.nickname).toBe('清空前在途')
    expect((await cache.get(10001))?.nickname).toBe('新')
    expect(loader).toHaveBeenCalledTimes(3)
  })
})
