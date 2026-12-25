// @vitest-environment jsdom
import type { PocketAuthState } from '../src/preload/ipc-contract'
import type { RoomSnapshotRow } from '../src/renderer/src/utils/room-list-snapshot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

const livesMock = vi.hoisted(() => vi.fn(async () => ({ next: '0', liveList: [] })))

vi.mock('@renderer/services/apis', () => ({
  default: {
    lives: livesMock,
  },
}))

vi.mock('@renderer/stores/member-directory', () => ({
  useMemberDirectoryStore: () => ({
    findMemberByUserId: vi.fn(async () => null),
    findOfficialAccount: vi.fn(async () => null),
  }),
}))

vi.mock('@renderer/utils/debug', () => ({
  debugLog: vi.fn(),
  perfLog: vi.fn(),
}))

vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  ElMessageBox: { confirm: vi.fn(), alert: vi.fn() },
}))

const ACCOUNT: PocketAuthState = {
  accountId: 'acc-a',
  loggedIn: true,
  nickname: '甲',
  avatar: '',
  userId: '10001',
  mobileMasked: '139****0001',
  clientProfile: 'pocket48',
  plainFallback: false,
  savedAt: 1000,
}

const storage = new Map<string, string>()
const storageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value)
  },
  removeItem: (key: string) => {
    storage.delete(key)
  },
  clear: () => storage.clear(),
}

function row(userId: number, overrides: Partial<RoomSnapshotRow> = {}): RoomSnapshotRow {
  return {
    userId,
    nickname: `快照·${userId}`,
    avatar: '',
    teamName: '',
    teamColor: '',
    followSource: 'pocket',
    serverId: `srv-${userId}`,
    channelId: `ch-${userId}`,
    preview: '',
    ...overrides,
  }
}

interface SetupOptions {
  auth?: PocketAuthState
  blocked?: Array<{ userId: number, realName: string, teamColor: string }>
  follows?: () => Promise<number[]>
  channels?: (ids: number[]) => Promise<Array<{ userId: number, channel: { serverId: string, channelId: string } }>>
}

async function setup(options: SetupOptions = {}) {
  vi.resetModules()
  storage.clear()
  const auth = options.auth ?? ACCOUNT
  const blocked = options.blocked ?? []
  const follows = options.follows ?? (async () => [10001])
  const channels = options.channels ?? (async ids => ids.map(id => ({
    userId: id,
    channel: { serverId: `srv-${id}`, channelId: `ch-${id}` },
  })))
  const mainAPI = {
    pocketAuthExpired: vi.fn(() => () => {}),
    pocketAuthChanged: vi.fn(() => () => {}),
    pocketAccountsChanged: vi.fn(() => () => {}),
    pocketListAccounts: vi.fn(async () => []),
    pocketGetAuthState: vi.fn(async () => ({ ...auth })),
    getMemberFlags: vi.fn(async (kind: string) => kind === 'blocked' ? blocked.map(item => ({ ...item })) : []),
    pocketGetFollowedIds: vi.fn(follows),
    pocketGetRoomChannels: vi.fn(channels),
    pocketGetRoomLastMessages: vi.fn(async () => []),
    pocketGetRoomServerIcons: vi.fn(async () => []),
    getRoomPreviews: vi.fn(async () => []),
    pocketRoomQChatEnter: vi.fn(async () => ({ ok: true })),
    pocketRoomQChatLeave: vi.fn(async () => {}),
    pocketRoomBatch: vi.fn(() => () => {}),
  }
  Object.defineProperty(window, 'mainAPI', { value: mainAPI, configurable: true, writable: true })
  vi.stubGlobal('localStorage', storageStub)

  livesMock.mockReset()
  livesMock.mockImplementation(async () => ({ next: '0', liveList: [] }))
  const authStore = await import('../src/renderer/src/stores/pocket-auth')
  // 先把登录态灌进 store，避免创建 composable 后 refresh 触发账号 watch 再自动起一轮 load
  await authStore.refreshPocketAuthState()
  const snapshotUtil = await import('../src/renderer/src/utils/room-list-snapshot')
  const { usePocketRooms } = await import('../src/renderer/src/composables/use-pocket-rooms')
  const scope = effectScope()
  const api = scope.run(() => usePocketRooms())!
  const owner = authStore.pocketAccountKey(auth)
  const seedSnapshot = (rows: RoomSnapshotRow[]) => {
    storage.set(snapshotUtil.ROOM_LIST_SNAPSHOT_KEY, snapshotUtil.serializeRoomListSnapshot(owner, rows))
  }
  return {
    api,
    scope,
    authStore,
    snapshotUtil,
    mainAPI,
    owner,
    seedSnapshot,
    storage,
  }
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

let activeScope: ReturnType<typeof effectScope> | null = null

beforeEach(() => {
  vi.useRealTimers()
})

afterEach(() => {
  activeScope?.stop()
  activeScope = null
  delete (window as unknown as { mainAPI?: unknown }).mainAPI
  vi.unstubAllGlobals()
  storage.clear()
})

describe('use-pocket-rooms / 首屏快照生命周期', () => {
  it('名单回包前先水合快照，随后被权威结果整体覆盖', async () => {
    let releaseFollows!: (ids: number[]) => void
    let releaseLive!: () => void
    const ctx = await setup({
      follows: () => new Promise<number[]>((resolve) => {
        releaseFollows = resolve
      }),
    })
    activeScope = ctx.scope
    livesMock.mockImplementationOnce(() => new Promise((resolve) => {
      releaseLive = () => resolve({ next: '0', liveList: [] })
    }))
    ctx.seedSnapshot([row(10002), row(10001)])
    const inflight = ctx.api.load()
    await flush()
    // 直播与关注名单都未回包：首帧照抄快照顺序先上屏，不按空直播表重排
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10002, 10001])
    expect(ctx.api.loading.value).toBe(true)
    releaseLive()
    releaseFollows([10001])
    await inflight
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10001])
    expect(ctx.api.rooms.value[0].nickname).toBe('口袋用户 10001')
  })

  it('屏蔽名单在水合前生效：被屏蔽成员不出现在首帧', async () => {
    let releaseFollows!: (ids: number[]) => void
    const ctx = await setup({
      blocked: [{ userId: 10002, realName: '乙', teamColor: '' }],
      follows: () => new Promise<number[]>((resolve) => {
        releaseFollows = resolve
      }),
    })
    activeScope = ctx.scope
    ctx.seedSnapshot([row(10001), row(10002)])
    const inflight = ctx.api.load()
    await flush()
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10001])
    releaseFollows([10001, 10002])
    await inflight
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10001])
  })

  it('owner 不符（换号 / 重新登录）不快照水合', async () => {
    let releaseFollows!: (ids: number[]) => void
    const ctx = await setup({
      follows: () => new Promise<number[]>((resolve) => {
        releaseFollows = resolve
      }),
    })
    activeScope = ctx.scope
    storage.set(
      'rooms:list-snapshot:v1',
      JSON.stringify({ owner: 'another|true|99999|1', savedAt: 1, rooms: [row(10001)] }),
    )
    const inflight = ctx.api.load()
    await flush()
    expect(ctx.api.rooms.value).toEqual([])
    releaseFollows([10001])
    await inflight
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10001])
  })

  it('首灌失败：清掉仅来自快照的列表与本地快照，重试不再先露出旧房间', async () => {
    const ctx = await setup({
      channels: async () => {
        throw new Error('resolve rooms failed')
      },
    })
    activeScope = ctx.scope
    ctx.seedSnapshot([row(10001)])
    await ctx.api.load()
    expect(ctx.api.loadError.value).toContain('resolve rooms failed')
    expect(ctx.api.rooms.value).toEqual([])
    expect(ctx.storage.has(ctx.snapshotUtil.ROOM_LIST_SNAPSHOT_KEY)).toBe(false)

    // 第二次重试不再从快照水合：加载期间 rooms 保持空，只有权威结果就位才出现
    let releaseChannels!: (value: Array<{ userId: number, channel: { serverId: string, channelId: string } }>) => void
    ctx.mainAPI.pocketGetRoomChannels.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseChannels = resolve
      }),
    )
    const retry = ctx.api.load()
    await flush()
    expect(ctx.api.rooms.value).toEqual([])
    releaseChannels([{ userId: 10001, channel: { serverId: 'srv-new', channelId: 'ch-new' } }])
    await retry
    expect(ctx.api.loadError.value).toBe('')
    expect(ctx.api.rooms.value.map(item => item.userId)).toEqual([10001])
    expect(ctx.api.rooms.value[0].channelId).toBe('ch-new')
  })

  it('登出时清空本地快照，不再水合', async () => {
    const ctx = await setup({
      auth: {
        ...ACCOUNT,
        loggedIn: false,
        accountId: '',
        userId: '',
        nickname: '',
        mobileMasked: '',
        savedAt: 0,
      },
    })
    activeScope = ctx.scope
    ctx.seedSnapshot([row(10001)])
    await ctx.api.load()
    expect(ctx.api.rooms.value).toEqual([])
    expect(ctx.storage.has(ctx.snapshotUtil.ROOM_LIST_SNAPSHOT_KEY)).toBe(false)
  })

  it('权威首灌成功后写回快照（含预览）', async () => {
    const ctx = await setup({ follows: async () => [10001] })
    activeScope = ctx.scope
    ctx.mainAPI.pocketGetRoomLastMessages.mockResolvedValueOnce([
      { channelId: 'ch-10001', starName: '甲', msgContent: '最新预览', msgTime: 0, unreadCount: null },
    ])
    await ctx.api.load()
    const raw = ctx.storage.get(ctx.snapshotUtil.ROOM_LIST_SNAPSHOT_KEY) ?? ''
    const parsed = ctx.snapshotUtil.parseRoomListSnapshot(raw, ctx.owner)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].userId).toBe(10001)
    expect(parsed[0].preview).toBe('最新预览')
  })
})
