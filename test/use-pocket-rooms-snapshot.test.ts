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
  let roomBatchHandler: ((batch: any) => void) | undefined
  const emptyMessages = async () => ({ messages: [], nextTime: 0 })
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
    pocketGetRoomMessages: vi.fn(emptyMessages),
    pocketGetRoomEssenceMessages: vi.fn(emptyMessages),
    pocketGetRoomChannel: vi.fn(async (id: number) => ({ serverId: `srv-${id}`, channelId: `ch-${id}` })),
    pocketRefreshSmallChannel: vi.fn(async () => null),
    pocketCheckRoomAnswer: vi.fn(async () => ({ ok: true as const, via: 'server' as const })),
    pocketGetServerDetail: vi.fn(async (serverId: string) => ({ serverId, channels: [] })),
    pocketGetRoomPermissions: vi.fn(async (channelId: string) => ({
      sendText: true,
      sendGift: true,
      cdTime: 0,
      roomRole: '0',
      followFlag: false,
      hasMsgBoard: true,
      channelId,
      serverId: `srv-${channelId.replace(/^ch-/, '')}`,
    })),
    pocketInspectRoomChannel: vi.fn(async (channelId: string) => ({
      status: 'ok' as const,
      meta: { channelId, hasMsgBoard: true },
      permission: {
        sendText: true,
        sendGift: true,
        cdTime: 0,
        roomRole: '0',
        followFlag: false,
        hasMsgBoard: true,
        channelId,
        serverId: `srv-${channelId.replace(/^ch-/, '')}`,
      },
      closed: false,
    })),
    getRoomPreviews: vi.fn(async () => []),
    pocketRoomQChatEnter: vi.fn(async () => ({ ok: true })),
    pocketRoomQChatLeave: vi.fn(async () => {}),
    pocketRoomBatch: vi.fn((handler: (batch: any) => void) => {
      roomBatchHandler = handler
      return () => {
        if (roomBatchHandler === handler)
          roomBatchHandler = undefined
      }
    }),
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
    emitRoomBatch: (batch: any) => roomBatchHandler?.(batch),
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

describe('use-pocket-rooms / 实时推送无法确认权限后的补拉', () => {
  it('非当前频道的 sync-needed 被忽略；当前频道先复核 room/info，失败保持待同步，恢复后补拉并清除', async () => {
    const ctx = await setup({ follows: async () => [10001] })
    activeScope = ctx.scope
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await vi.waitFor(() => expect(ctx.api.qchatStatus.value).toBe('connected'))

    const fetches = ctx.mainAPI.pocketGetRoomMessages
    const inspections = ctx.mainAPI.pocketInspectRoomChannel
    const before = fetches.mock.calls.length
    const inspectionsBefore = inspections.mock.calls.length
    const gap = { kind: 'sync-needed', serverId: 'srv-10001', channelId: 'ch-10001' } as const

    // 别的频道 / server 的补拉信号不得触发当前房间请求。
    ctx.emitRoomBatch({ ...gap, channelId: 'ch-other' })
    ctx.emitRoomBatch({ ...gap, serverId: 'srv-other' })
    await flush()
    expect(inspections).toHaveBeenCalledTimes(inspectionsBefore)
    expect(fetches).toHaveBeenCalledTimes(before)

    // 复核网络异常：不把推送当消息显示，也不直接拉取；保持待同步。
    inspections.mockRejectedValueOnce(new Error('请求超时'))
    ctx.emitRoomBatch(gap)
    await flush()
    expect(inspections).toHaveBeenCalledTimes(inspectionsBefore + 1)
    expect(inspections).toHaveBeenLastCalledWith('ch-10001', true)
    expect(fetches).toHaveBeenCalledTimes(before)
    expect(ctx.api.roomSyncPending.value).toBe(true)

    // 下一轮复核确认 room/info ok 且归属正确，才 HTTP 补拉；成功后清 pending。
    ctx.emitRoomBatch(gap)
    await vi.waitFor(() => expect(fetches).toHaveBeenCalledTimes(before + 1))
    expect(inspections).toHaveBeenCalledTimes(inspectionsBefore + 2)
    expect(inspections).toHaveBeenLastCalledWith('ch-10001', true)
    expect(ctx.api.roomSyncPending.value).toBe(false)
  })

  it('复核发现门禁 / 频道归属变化：拒绝补拉并保持待同步', async () => {
    const ctx = await setup({ follows: async () => [10001] })
    activeScope = ctx.scope
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await vi.waitFor(() => expect(ctx.api.qchatStatus.value).toBe('connected'))

    const fetches = ctx.mainAPI.pocketGetRoomMessages
    const before = fetches.mock.calls.length
    ctx.mainAPI.pocketInspectRoomChannel.mockResolvedValueOnce({
      status: 'ok',
      meta: { channelId: 'ch-other', hasMsgBoard: true },
      permission: {
        sendText: true,
        cdTime: 0,
        roomRole: '0',
        followFlag: false,
        hasMsgBoard: true,
        channelId: 'ch-other',
        serverId: 'srv-10001',
      },
      closed: false,
    } as any)
    ctx.emitRoomBatch({ kind: 'sync-needed', serverId: 'srv-10001', channelId: 'ch-10001' })
    await flush()
    expect(fetches).toHaveBeenCalledTimes(before)
    expect(ctx.api.roomSyncPending.value).toBe(true)
  })

  it('复核发现房间已关闭：不补拉消息，标记关闭并清除待同步', async () => {
    const ctx = await setup({ follows: async () => [10001] })
    activeScope = ctx.scope
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await vi.waitFor(() => expect(ctx.api.qchatStatus.value).toBe('connected'))
    await flush()

    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId !== 'ch-10001')
        return base(channelId)
      return {
        status: 'ok' as const,
        meta: { channelId, hasMsgBoard: false, serverId: 'srv-10001' },
        permission: {
          sendText: true,
          sendGift: true,
          cdTime: 0,
          roomRole: '0',
          followFlag: false,
          hasMsgBoard: false,
          channelId,
          serverId: 'srv-10001',
        },
        closed: true,
      }
    })

    const fetches = ctx.mainAPI.pocketGetRoomMessages
    const before = fetches.mock.calls.length
    ctx.emitRoomBatch({ kind: 'sync-needed', serverId: 'srv-10001', channelId: 'ch-10001' })
    await flush()
    expect(fetches).toHaveBeenCalledTimes(before)
    expect(ctx.api.roomSyncPending.value).toBe(false)
    expect(ctx.api.roomClosed.value).toBe(true)
  })
})

describe('use-pocket-rooms / 小房间门禁原子状态机', () => {
  const SMALL = 'ch-10001-small'

  function okState(channelId: string, closed = false) {
    return {
      status: 'ok' as const,
      meta: { channelId, hasMsgBoard: !closed, serverId: 'srv-10001' },
      permission: {
        sendText: true,
        sendGift: true,
        cdTime: 0,
        roomRole: '0',
        followFlag: false,
        hasMsgBoard: !closed,
        channelId,
        serverId: 'srv-10001',
      },
      closed,
    }
  }

  async function setupSmall() {
    const ctx = await setup({ follows: async () => [10001] })
    activeScope = ctx.scope
    ctx.mainAPI.pocketRefreshSmallChannel.mockResolvedValue({
      serverId: 'srv-10001',
      channelId: SMALL,
      closed: false,
    })
    return ctx
  }

  it('room/info 首次失败：unknown 阻塞普通进房，不拉小房间消息也不订阅 QChat；恢复后自动放行', async () => {
    const ctx = await setupSmall()
    const original = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    let smallAvailable = false
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string) => {
      if (channelId === SMALL && !smallAvailable)
        throw new Error('请求超时')
      return okState(channelId)
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')

    expect(ctx.api.smallLocked.value).toBe(true)
    expect(ctx.api.smallGateNotice.value?.kind).toBe('unknown')
    expect(ctx.api.smallGateConfirmed.value).toBe(false)
    expect(ctx.api.smallGateNotice.value?.message).toContain('无法确认')
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(false)

    // 网络恢复：切走再回到小房间时重新查询；ok 快照解除未知锁并正常打开。之前失败不产生长期缓存。
    smallAvailable = true
    await ctx.api.setViewMode('room')
    await ctx.api.setViewMode('small')
    await vi.waitFor(() => expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(true))
    expect(ctx.api.smallLocked.value).toBe(false)
    expect(ctx.api.smallGateNotice.value).toBeNull()
    await vi.waitFor(() => expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(true))
    expect(original).toBeDefined()
  })

  it('明确暗号问题：锁定等待作答，通过 force inspect 确认后才记录解锁并打开频道', async () => {
    const ctx = await setupSmall()
    let unlocked = false
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId === SMALL && !unlocked) {
        return {
          status: 'gated' as const,
          gate: { kind: 'question' as const, status: 2001, message: '' },
          question: { questionId: 'q1', question: '暗号是什么？' },
        }
      }
      return base(channelId, force)
    })
    ctx.mainAPI.pocketCheckRoomAnswer.mockImplementation(async () => {
      unlocked = true
      return { ok: true as const, via: 'server' as const }
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')

    expect(ctx.api.smallRequiresAnswer.value).toBe(true)
    expect(ctx.api.smallGateConfirmed.value).toBe(true)
    expect(ctx.api.smallQuestion.value).toEqual({ questionId: 'q1', question: '暗号是什么？' })
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(false)

    const result = await ctx.api.unlockSmall('正确暗号')
    expect(result).toEqual({ ok: true })
    expect(ctx.api.smallLocked.value).toBe(false)
    expect(ctx.api.smallQuestion.value).toBeNull()
    expect(ctx.mainAPI.pocketCheckRoomAnswer).toHaveBeenCalledWith(SMALL, 'q1', '正确暗号')
    expect(ctx.mainAPI.pocketInspectRoomChannel.mock.calls.some(args => args[0] === SMALL && args[1] === true)).toBe(true)
    await vi.waitFor(() => expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(true))
  })

  it('room/info ok + closed：显示关闭空态，不拉消息、不订阅 QChat', async () => {
    const ctx = await setupSmall()
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId === SMALL)
        return okState(channelId, true)
      return base(channelId, force)
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')
    await flush()

    expect(ctx.api.smallRoomClosed.value).toBe(true)
    expect(ctx.api.chatStatus.value).toBe('ready')
    expect(ctx.api.messages.value).toEqual([])
    expect(ctx.api.smallGateConfirmed.value).toBe(false)
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(false)
  })

  it('门禁复查发现房间已关闭：进入关闭空态，不拉消息也不再打开频道', async () => {
    const ctx = await setupSmall()
    let closed = false
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId !== SMALL)
        return base(channelId, force)
      if (closed)
        return okState(channelId, true)
      return {
        status: 'gated' as const,
        gate: { kind: 'chicken-leg' as const, status: 2002, message: '最近30天内赠送过鸡腿礼物' },
        question: null,
      }
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')
    await flush()
    expect(ctx.api.smallGateNotice.value?.kind).toBe('chicken-leg')

    closed = true
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(ctx.api.smallRoomClosed.value).toBe(true))
    await flush()
    expect(ctx.api.chatStatus.value).toBe('ready')
    expect(ctx.api.messages.value).toEqual([])
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(false)
  })

  it('旧频道失效自动切到新频道时仍先过门禁：新频道需暗号则锁定且不拉消息', async () => {
    const OLD = 'ch-10001-small-old'
    const NEW = 'ch-10001-small-new'
    const ctx = await setupSmall()
    activeScope = ctx.scope
    Object.assign(ctx.mainAPI, { pocketInvalidateSmallChannel: vi.fn(async () => {}) })
    ctx.mainAPI.pocketRefreshSmallChannel.mockImplementation(async (_userId: number, force?: boolean) => ({
      serverId: 'srv-10001',
      channelId: force ? NEW : OLD,
      closed: false,
    }))
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId === OLD)
        return okState(OLD)
      if (channelId === NEW) {
        return {
          status: 'gated' as const,
          gate: { kind: 'question' as const, status: 2001, message: '' },
          question: { questionId: 'q2', question: '新暗号是什么？' },
        }
      }
      return base(channelId, force)
    })
    ctx.mainAPI.pocketGetRoomMessages.mockImplementation(async (channelId: string) => {
      if (channelId === OLD)
        throw new Error('频道不存在')
      return { messages: [], nextTime: 0 }
    })

    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')
    await flush()

    expect(ctx.api.smallChannel.value?.channelId).toBe(NEW)
    expect(ctx.api.smallLocked.value).toBe(true)
    expect(ctx.api.smallRequiresAnswer.value).toBe(true)
    expect(ctx.api.smallQuestion.value).toEqual({ questionId: 'q2', question: '新暗号是什么？' })
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === NEW)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === NEW)).toBe(false)
  })

  it('暗号确认期间换题：失败回写使用最新题面，不保留旧 questionId', async () => {
    const ctx = await setupSmall()
    let phase: 'initial' | 'confirm' = 'initial'
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId !== SMALL)
        return base(channelId, force)
      const question = phase === 'confirm'
        ? { questionId: 'q2', question: '新的暗号是什么？' }
        : { questionId: 'q1', question: '旧暗号是什么？' }
      return {
        status: 'gated' as const,
        gate: { kind: 'question' as const, status: 2001, message: '' },
        question,
      }
    })
    ctx.mainAPI.pocketCheckRoomAnswer.mockImplementation(async () => {
      phase = 'confirm'
      return { ok: true as const, via: 'server' as const }
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')
    expect(ctx.api.smallQuestion.value?.questionId).toBe('q1')

    vi.useFakeTimers()
    try {
      const pending = ctx.api.unlockSmall('旧答案')
      await vi.advanceTimersByTimeAsync(2_000)
      const result = await pending
      expect(result.ok).toBe(false)
    }
    finally {
      vi.useRealTimers()
    }
    expect(ctx.api.smallQuestion.value).toEqual({ questionId: 'q2', question: '新的暗号是什么？' })
  })

  it('暗号确认期间房间关闭：返回失败并展示关闭态，不打开频道', async () => {
    const ctx = await setupSmall()
    let phase: 'initial' | 'confirm' = 'initial'
    const base = ctx.mainAPI.pocketInspectRoomChannel.getMockImplementation()!
    ctx.mainAPI.pocketInspectRoomChannel.mockImplementation(async (channelId: string, force?: boolean) => {
      if (channelId !== SMALL)
        return base(channelId, force)
      if (phase === 'confirm')
        return okState(channelId, true)
      return {
        status: 'gated' as const,
        gate: { kind: 'question' as const, status: 2001, message: '' },
        question: { questionId: 'q1', question: '暗号是什么？' },
      }
    })
    ctx.mainAPI.pocketCheckRoomAnswer.mockImplementation(async () => {
      phase = 'confirm'
      return { ok: true as const, via: 'server' as const }
    })
    await ctx.api.load()
    await ctx.api.selectRoom(10001)
    await flush()
    await ctx.api.setViewMode('small')
    expect(ctx.api.smallRequiresAnswer.value).toBe(true)

    const result = await ctx.api.unlockSmall('答案')
    expect(result).toEqual({ ok: false, message: '房间已关闭' })
    await flush()
    expect(ctx.api.smallRoomClosed.value).toBe(true)
    expect(ctx.api.chatStatus.value).toBe('ready')
    expect(ctx.mainAPI.pocketGetRoomMessages.mock.calls.some(args => args[0] === SMALL)).toBe(false)
    expect(ctx.mainAPI.pocketRoomQChatEnter.mock.calls.some(args => args[1] === SMALL)).toBe(false)
  })
})

describe('use-pocket-rooms / 频道资料并发', () => {
  it('同一 server 的迟到详情不得覆盖较新的结果或回写缓存', async () => {
    const ctx = await setup({
      follows: async () => [10001, 10002],
      channels: async ids => ids.map(id => ({
        userId: id,
        channel: { serverId: 'srv-shared', channelId: `ch-${id}` },
      })),
    })
    activeScope = ctx.scope
    await ctx.api.load()
    let resolveOld!: (value: any) => void
    let resolveNew!: (value: any) => void
    ctx.mainAPI.pocketGetServerDetail.mockImplementation((serverId: string) => {
      if (serverId !== 'srv-shared')
        return Promise.resolve({ serverId, channels: [] })
      return new Promise((resolve) => {
        if (!resolveOld)
          resolveOld = resolve
        else
          resolveNew = resolve
      })
    })
    const first = ctx.api.selectRoom(10001)
    await flush()
    const second = ctx.api.selectRoom(10002)
    await flush()
    resolveNew({
      serverId: 'srv-shared',
      channels: [{ channelId: 'ch-10002', channelName: '较新的详情' }],
    })
    await second
    await flush()
    expect(ctx.api.selectedServerMeta.value?.channels[0]?.channelName).toBe('较新的详情')

    // 后完成但属于旧请求的回包必须被序号丢弃：既不替换当前展示，也不污染渲染层缓存。
    resolveOld({
      serverId: 'srv-shared',
      channels: [{ channelId: 'ch-10001', channelName: '过期详情' }],
    })
    await first
    await flush()
    expect(ctx.api.selectedServerMeta.value?.channels[0]?.channelName).toBe('较新的详情')
    expect(ctx.api.channelMetaLoading.value).toBe(false)
  })
})
