import type { MemberInfo } from '@preload/ipc-contract'

export type LiveMemberInfoLoader = (userId: number) => Promise<MemberInfo | null | undefined> | MemberInfo | null | undefined

export interface LiveMemberInfoCache {
  /** 命中缓存直接回；同一 userId 并发查询共用一次 loader，null 也作为有效结果缓存到失效。 */
  get: (userId: number) => Promise<MemberInfo | null>
  /** 成员库更新 / 换号后清空；代际守卫保证清空前在途回包不得回写旧资料。 */
  clear: () => void
}

/**
 * 直播列表会话级成员信息缓存：
 * 刷新 / 轮询 / 软刷新重放同一批在播成员时复用 MemberInfo，避免每条重复 getMemberInfo。
 * loader 失败不写缓存，下一轮仍可重试；null（成员不在本地库）按有效结果缓存到 members-updated。
 */
export function createLiveMemberInfoCache(loader?: LiveMemberInfoLoader): LiveMemberInfoCache {
  const loadMember: LiveMemberInfoLoader = loader
    ?? (userId => window.mainAPI.getMemberInfo(userId))
  const cache = new Map<number, MemberInfo | null>()
  const inflight = new Map<number, Promise<MemberInfo | null>>()
  let generation = 0

  async function get(userId: number): Promise<MemberInfo | null> {
    if (cache.has(userId))
      return cache.get(userId) ?? null
    const pending = inflight.get(userId)
    if (pending)
      return pending
    const requestGeneration = generation
    const task = Promise.resolve()
      .then(() => loadMember(userId))
      .then((member) => {
        const value = member ?? null
        if (requestGeneration === generation)
          cache.set(userId, value)
        return value
      })
      .finally(() => {
        if (inflight.get(userId) === task)
          inflight.delete(userId)
      })
    inflight.set(userId, task)
    return task
  }

  function clear(): void {
    generation += 1
    cache.clear()
    inflight.clear()
  }

  return { get, clear }
}
