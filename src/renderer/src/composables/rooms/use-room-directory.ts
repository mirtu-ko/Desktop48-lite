/**
 * 房间左列名录、快照水合、服务器图标缓存、七级排序、关闭线索复核与临时房编排。
 */
import type { PocketRoomFollowSource } from '@common/pocket-rooms'
import type { PocketRoomChannel, PocketRoomLastMessage, PocketRoomPermission, PocketServerChannel, PocketServerDetail } from '@preload/ipc-contract'
import type { LiveListItem } from '@renderer/services/api-types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { RoomClosureVerdict } from '@renderer/utils/room-closure'
import type { RoomSnapshotRow } from '@renderer/utils/room-list-snapshot'
import type { PocketRoom, PocketRoomViewMode } from './types'
import { mergeFollowedIds } from '@common/pocket-rooms'
import EventBus from '@renderer/services/event-bus'
import useFloatPlayersStore from '@renderer/stores/float-players'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useBlockedMembersStore, useFollowedMembersStore } from '@renderer/stores/member-flags'
import { pocketAccountKey, pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { latestUnreadTimeOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { debugLog } from '@renderer/utils/debug'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { liveShareTitle, normalizePocketRoomPreview } from '@renderer/utils/pocket-room-message'
import { pickClosureHints, resolveRoomClosure } from '@renderer/utils/room-closure'
import { parseRoomListSnapshot, ROOM_LIST_SNAPSHOT_KEY, serializeRoomListSnapshot } from '@renderer/utils/room-list-snapshot'
import { isRoomServerIconCacheFresh, parseRoomServerIconCache, ROOM_SERVER_ICON_CACHE_KEY, serializeRoomServerIconCache } from '@renderer/utils/room-server-icon-cache'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { computed, onScopeDispose, ref, watch } from 'vue'

/** 昵称排序用的中文 Collator（与 localeCompare(x, 'zh') 同口径，但只构造一次） */
const zhCollator = new Intl.Collator('zh')
/** 列表复用窗口：窗口内切回页面不整表重拉（直播 / 预览仍由各自的轮询与镜像维护） */
const LIST_REUSE_MS = 60_000

export interface UseRoomDirectoryOptions {
  getSelectedUserId: () => number | null
  getViewMode: () => PocketRoomViewMode
  /** 当前选中成员的小房间所属 server（server/detail 回包允许用于小房间页签/资料卡的判定） */
  getSmallChannelServerId: () => string
  onSelectedRoomRemoved: () => void
  onLoggedOut: () => void
  onAccountChanged: () => void
}

export function useRoomDirectory(options: UseRoomDirectoryOptions) {
  const { refreshFollowedMembers, followedMembers } = useFollowedMembersStore()
  const { blockedMembers, ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
  const { findMemberByUserId, findOfficialAccount } = useMemberDirectoryStore()
  const { unreadRooms, closedChannels, roomPreviews } = usePocketUnreadStore()
  const { pinnedIds, isRoomPinned } = useRoomPinsStore()
  const {
    liveByUserId,
    liveIdSet,
    refreshLiveStatus,
    ensureLiveStatusFresh,
    acquireLiveStatusPolling,
  } = useLiveStatusStore()

  const rooms = ref<PocketRoom[]>([])
  const loading = ref(false)
  const loadError = ref('')
  const pocketFollowError = ref('')
  const pocketFollowIds = ref<Set<number>>(new Set())
  const hiddenRoomCount = ref(0)
  const temporaryRoom = ref<PocketRoom | null>(null)

  /** userId → 频道缓存：首灌批量解析后写入（懒解析 / 临时房间单发补入），选中/切回不重复解析 */
  const channelCache = new Map<number, { serverId: string, channelId: string }>()
  /** 进房 room/info 的实时关闭结论，按 channelId 存（大小房间互不污染） */
  const closureOverrides = ref<Record<string, 'open' | 'closed'>>({})
  /** 主进程关闭频道快照 → userId → 关闭前的留言频道（线索，未经复核） */
  const snapshotClosed = computed(() => pickClosureHints(closedChannels.value, rooms.value))
  /** 成员主频道对应的 room/info 实时关闭结论 */
  const bigRoomClosureOverrides = computed(() => {
    const byUser = new Map<number, 'open' | 'closed'>()
    for (const room of rooms.value) {
      const override = closureOverrides.value[room.channelId]
      if (override)
        byUser.set(room.userId, override)
    }
    return byUser
  })
  /** 左列每个成员的当前频道：复核结论按 channelId 记，需要 userId → channelId 的反查 */
  const currentChannelIds = computed(() => {
    const map = new Map<number, string>()
    for (const room of rooms.value) {
      if (room.channelId)
        map.set(room.userId, room.channelId)
    }
    return map
  })
  /** 关闭线索的复核结论：channelId → 当前频道是否确实关闭 */
  const closureVerdicts = ref<Record<string, RoomClosureVerdict>>({})
  const closureChecked = new Set<string>()
  const closureChecking = new Set<string>()

  /** 官方账号 userId：无留言板，jump 退到的直播频道 hasMsgBoard=0 不按关闭判据处理 */
  const officialIds = ref<Set<number>>(new Set())

  /** 频道与 server 元数据（tab 频道名/图标 + 右侧频道资料卡），连同所属 serverId 一起存 */
  const channelMeta = ref<{ serverId: string, detail: PocketServerDetail | null, byId: Map<string, PocketServerChannel> }>({
    serverId: '',
    detail: null,
    byId: new Map(),
  })
  const channelMetaLoading = ref(false)
  const serverChannelMetaCache = new Map<string, { detail: PocketServerDetail, byId: Map<string, PocketServerChannel> }>()
  const channelMetaRequestSeq = new Map<string, number>()

  let loadRequestId = 0
  let lastAccountKey = ''
  let listSignature = ''
  let listLoadedAt = 0
  let sortedUnreadIds = new Set<number>()

  function invalidateChannelMetaRequests(serverId: string): void {
    channelMetaRequestSeq.set(serverId, (channelMetaRequestSeq.get(serverId) ?? 0) + 1)
  }

  async function loadOfficialIds() {
    try {
      const payload = await window.mainAPI.getAllMembers()
      officialIds.value = new Set((payload?.officials ?? [])
        .map(item => Number(item.userId))
        .filter(id => Number.isFinite(id)))
    }
    catch {
      // 名录读不到就按普通成员处理（宁可显示「已关闭」，也不把真关掉的房间误放出来）
    }
  }
  void loadOfficialIds()
  const onMembersUpdated = () => void loadOfficialIds()
  EventBus.on('members-updated', onMembersUpdated)
  onScopeDispose(() => {
    loadRequestId++
    EventBus.off('members-updated', onMembersUpdated)
  })

  const isOfficialAccount = (userId: number | null): boolean => userId !== null && officialIds.value.has(userId)

  const selectedRoom = computed<PocketRoom | null>(
    () => rooms.value.find(room => room.userId === options.getSelectedUserId()) ?? null,
  )

  function hasClosureHint(room: PocketRoom): boolean {
    return !!snapshotClosed.value.get(room.userId) && closureOverrides.value[room.channelId] !== 'open'
  }

  async function verifyClosureHints(): Promise<void> {
    const pending = rooms.value.filter(room => !!room.channelId
      && hasClosureHint(room)
      && !closureVerdicts.value[room.channelId]
      && !closureChecked.has(room.channelId))
    if (!pending.length)
      return
    let settled = false
    for (const room of pending) {
      const channelId = room.channelId
      if (closureChecking.has(channelId))
        continue
      closureChecking.add(channelId)
      try {
        const state = await window.mainAPI.pocketInspectRoomChannel(channelId)
        if (state.status === 'ok') {
          closureVerdicts.value[channelId] = state.closed ? 'closed' : 'open'
        }
        else {
          const message = state.status === 'gated' ? state.gate.message : state.message
          closureVerdicts.value[channelId] = message.includes('关闭') ? 'closed' : 'failed'
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        closureVerdicts.value[channelId] = message.includes('关闭') ? 'closed' : 'failed'
      }
      finally {
        closureChecking.delete(channelId)
        closureChecked.add(channelId)
        settled = true
      }
    }
    if (settled) {
      sortRooms(rooms.value)
      applyMirrorPreviews()
    }
  }

  function closureOf(userId: number | null): PocketRoomChannel | null | undefined {
    if (userId === null || isOfficialAccount(userId))
      return undefined
    const channelId = currentChannelIds.value.get(userId)
    return resolveRoomClosure({
      archive: snapshotClosed.value.get(userId) ?? null,
      verdict: channelId ? closureVerdicts.value[channelId] : undefined,
      override: bigRoomClosureOverrides.value.get(userId),
    })
  }

  function archiveChannelOf(userId: number | null): PocketRoomChannel | null {
    return closureOf(userId) ?? null
  }

  function isRoomClosedOf(userId: number): boolean {
    return closureOf(userId) !== undefined
  }

  function applyRoomClosure(userId: number, channelId: string, closed: boolean): void {
    if (options.getSelectedUserId() !== userId)
      return
    closureOverrides.value = { ...closureOverrides.value, [channelId]: closed ? 'closed' : 'open' }
  }

  function getClosureOverride(channelId: string): 'open' | 'closed' | undefined {
    return closureOverrides.value[channelId]
  }

  const selectedServerMeta = computed<PocketServerDetail | null>(() => {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return null
    return channelMeta.value.detail
  })

  function roomChannelNameOf(permission: PocketRoomPermission | null): string {
    const room = selectedRoom.value
    if (!room)
      return ''
    if (channelMeta.value.serverId === room.serverId) {
      const name = channelMeta.value.byId.get(room.channelId)?.channelName
      if (name)
        return name
    }
    if (permission?.channelId === room.channelId && permission.channelName)
      return permission.channelName
    return ''
  }

  function smallChannelNameOf(small: PocketRoomChannel | null, permission: PocketRoomPermission | null): string {
    if (!small)
      return ''
    if (channelMeta.value.serverId === small.serverId) {
      const name = channelMeta.value.byId.get(small.channelId)?.channelName
      if (name)
        return name
    }
    if (permission?.channelId === small.channelId && permission.channelName)
      return permission.channelName
    return small.channelName || ''
  }

  function roomChannelIconOf(): string {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return ''
    const channel = channelMeta.value.byId.get(room.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  }

  function smallChannelIconOf(small: PocketRoomChannel | null): string {
    if (!small || channelMeta.value.serverId !== small.serverId)
      return ''
    const channel = channelMeta.value.byId.get(small.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  }

  function smallRoomPreviewOf(small: PocketRoomChannel | null): { text: string, starName: string, msgTime: number } | null {
    if (!small)
      return null
    const last = roomPreviews.value.get(small.channelId)
    if (!last)
      return null
    const text = normalizePocketRoomPreview(last.msgContent)
    if (!text)
      return null
    return {
      text,
      starName: last.starName || '',
      msgTime: last.msgTime || 0,
    }
  }

  function followSignature(): string {
    const ids = (values: Iterable<number>) => [...values].sort((a, b) => a - b).join(',')
    return [
      pocketAuthState.value.userId,
      ids(followedMembers.value.map(entry => Number(entry.userId))),
      ids(blockedMembers.value.map(entry => Number(entry.userId))),
      ids(pocketFollowIds.value),
    ].join('|')
  }

  function listNeedsReload(): boolean {
    if (loading.value)
      return false
    return rooms.value.length === 0
      || Date.now() - listLoadedAt > LIST_REUSE_MS
      || followSignature() !== listSignature
  }

  function collectUnreadIds(list: PocketRoom[]): Set<number> {
    const ids = new Set<number>()
    for (const room of list) {
      if (unreadCountOf(room.userId) > 0)
        ids.add(room.userId)
    }
    return ids
  }

  /**
   * 左列排序，七级判据：
   * 1. 临时房间；2. 手动置顶；3. 已关闭沉底；4. 在直播；5. 有未读；6. 最新未读时刻降序；7. 中文昵称。
   */
  function sortRooms(list: PocketRoom[]) {
    const keyed = list.map(room => ({
      room,
      temp: Number(!!room.temporary),
      pinned: Number(isRoomPinned(room.userId)),
      closed: Number(isRoomClosedOf(room.userId)),
      live: Number(!!room.live),
      unread: Number(unreadCountOf(room.userId) > 0),
      latest: latestUnreadTimeOf(room.userId),
    }))
    keyed.sort((a, b) =>
      b.temp - a.temp
      || b.pinned - a.pinned
      || a.closed - b.closed
      || b.live - a.live
      || b.unread - a.unread
      || b.latest - a.latest
      || zhCollator.compare(a.room.nickname, b.room.nickname),
    )
    list.splice(0, list.length, ...keyed.map(item => item.room))
    sortedUnreadIds = collectUnreadIds(list)
  }

  function toLastMessageMap(items: PocketRoomLastMessage[]): Map<string, PocketRoomLastMessage> {
    const map = new Map<string, PocketRoomLastMessage>()
    for (const item of items) {
      if (item.channelId)
        map.set(item.channelId, item)
    }
    return map
  }

  async function fetchLastMessageMap(serverIds: string[]): Promise<Map<string, PocketRoomLastMessage>> {
    if (!serverIds.length)
      return new Map<string, PocketRoomLastMessage>()
    try {
      return toLastMessageMap(await window.mainAPI.pocketGetRoomLastMessages(serverIds))
    }
    catch (error) {
      debugLog('pocket-rooms', '房间最新消息拉取失败（无预览降级）', error)
      return new Map<string, PocketRoomLastMessage>()
    }
  }

  function applyRoomPreview(room: PocketRoom, map: Map<string, PocketRoomLastMessage>): void {
    const channelId = archiveChannelOf(room.userId)?.channelId ?? room.channelId
    const last = map.get(channelId)
    if (!last)
      return
    if (last.msgTime > 0) {
      if (last.msgTime < room.previewTime)
        return
      room.previewTime = last.msgTime
    }
    const nextPreview = normalizePocketRoomPreview(last.msgContent)
    if (nextPreview !== room.preview)
      room.preview = nextPreview
  }

  function applyMirrorPreviews(): void {
    if (!rooms.value.length)
      return
    for (const room of rooms.value) {
      if (room.userId === options.getSelectedUserId() && options.getViewMode() === 'room' && !isRoomClosedOf(room.userId))
        continue
      applyRoomPreview(room, roomPreviews.value)
    }
  }

  function updateSelectedRoomPreview(userId: number | null, text: string, msgTime: number): void {
    if (userId === null)
      return
    const selected = rooms.value.find(room => room.userId === userId)
    if (selected && msgTime >= selected.previewTime) {
      selected.preview = text
      selected.previewTime = msgTime
    }
  }

  function readSnapshotRows(): RoomSnapshotRow[] {
    return parseRoomListSnapshot(readStoredRaw(ROOM_LIST_SNAPSHOT_KEY), pocketAccountKey(pocketAuthState.value))
  }

  function saveSnapshotRooms(): void {
    const ownerId = pocketAccountKey(pocketAuthState.value)
    if (!ownerId || !pocketAuthState.value.loggedIn)
      return
    writeStoredRaw(
      ROOM_LIST_SNAPSHOT_KEY,
      serializeRoomListSnapshot(ownerId, rooms.value.filter(room => !room.temporary)),
    )
  }

  function clearSnapshotRooms(): void {
    try {
      globalThis.localStorage?.removeItem(ROOM_LIST_SNAPSHOT_KEY)
    }
    catch {
      // 清不掉也不影响本次会话：水合还要过 ownerId 校验
    }
  }

  function hydrateRoomsFromSnapshot(): boolean {
    if (rooms.value.length)
      return false
    const hydrated: PocketRoom[] = readSnapshotRows()
      .filter(row => !isBlocked(row.userId))
      .map(row => ({ ...row, previewTime: 0, live: null }))
    if (!hydrated.length)
      return false
    rooms.value = hydrated
    sortedUnreadIds = collectUnreadIds(hydrated)
    debugLog('pocket-rooms', `首帧水合：${hydrated.length} 个房间（快照）`)
    return true
  }

  function applyRoomAvatar(userId: number, avatar: string): boolean {
    if (!avatar)
      return false
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.avatar === avatar)
      return false
    room.avatar = avatar
    return true
  }

  function readServerIconCache() {
    try {
      return parseRoomServerIconCache(globalThis.localStorage?.getItem(ROOM_SERVER_ICON_CACHE_KEY) ?? null)
    }
    catch {
      return {}
    }
  }

  function saveServerIconCache(cache: ReturnType<typeof readServerIconCache>): void {
    try {
      globalThis.localStorage?.setItem(ROOM_SERVER_ICON_CACHE_KEY, serializeRoomServerIconCache(cache))
    }
    catch {
      // 缓存写不进去只退化为每次回源，不影响列表
    }
  }

  function applyRoomAvatarByServerId(serverId: string, avatar: string): boolean {
    if (!avatar)
      return false
    let persistedChanged = false
    for (const room of rooms.value) {
      if (room.serverId === serverId && room.avatar !== avatar) {
        room.avatar = avatar
        if (!room.temporary)
          persistedChanged = true
      }
    }
    return persistedChanged
  }

  function rememberServerIcon(serverId: string, detail: PocketServerDetail): void {
    const avatar = detail.serverIcon || detail.serverDefaultIcon || ''
    if (!avatar || !serverId)
      return
    const cache = readServerIconCache()
    cache[serverId] = { avatar, at: Date.now() }
    saveServerIconCache(cache)
    if (applyRoomAvatarByServerId(serverId, pocketAvatarUrl(avatar)))
      saveSnapshotRooms()
  }

  async function refreshRoomAvatars(targetRooms: readonly PocketRoom[], persist = true): Promise<void> {
    const candidates = targetRooms.filter(room => !!room.serverId)
    if (!candidates.length)
      return
    const cache = readServerIconCache()
    const now = Date.now()
    const refreshIds = new Set<string>()
    let persistedChanged = false
    for (const room of candidates) {
      const entry = cache[room.serverId]
      if (!entry || !isRoomServerIconCacheFresh(entry, now))
        refreshIds.add(room.serverId)
      if (entry?.avatar) {
        const avatar = pocketAvatarUrl(entry.avatar)
        if (applyRoomAvatar(room.userId, avatar) && !room.temporary)
          persistedChanged = true
      }
    }
    if (!refreshIds.size) {
      if (persistedChanged && persist)
        saveSnapshotRooms()
      return
    }
    try {
      const icons = await window.mainAPI.pocketGetRoomServerIcons([...refreshIds])
      const rawByServer = new Map(icons.map(item => [item.serverId, item.avatar]))
      const writeAt = Date.now()
      const latestCache = readServerIconCache()
      for (const serverId of refreshIds) {
        const raw = rawByServer.get(serverId) ?? ''
        if (!raw && latestCache[serverId]?.avatar && isRoomServerIconCacheFresh(latestCache[serverId], writeAt))
          continue
        latestCache[serverId] = { avatar: raw, at: writeAt }
        if (!raw)
          continue
        const avatar = pocketAvatarUrl(raw)
        for (const room of rooms.value) {
          if (room.serverId === serverId && room.avatar !== avatar) {
            room.avatar = avatar
            if (!room.temporary)
              persistedChanged = true
          }
        }
      }
      saveServerIconCache(latestCache)
      if (persistedChanged && persist)
        saveSnapshotRooms()
    }
    catch {
      // 图标补全失败不影响列表；保留成员 / 官方头像兜底
    }
  }

  function clearAccountCaches(): void {
    closureOverrides.value = {}
    closureVerdicts.value = {}
    closureChecked.clear()
    serverChannelMetaCache.clear()
    for (const serverId of [...channelMetaRequestSeq.keys()])
      invalidateChannelMetaRequests(serverId)
    channelMeta.value = { serverId: '', detail: null, byId: new Map() }
    channelMetaLoading.value = false
  }

  async function ensureChannelMeta(serverId: string, force = false): Promise<void> {
    if (!serverId)
      return
    const apply = (entry: { detail: PocketServerDetail, byId: Map<string, PocketServerChannel> }) => {
      if (selectedRoom.value?.serverId !== serverId && options.getSmallChannelServerId() !== serverId)
        return
      channelMeta.value = { serverId, ...entry }
      channelMetaLoading.value = false
    }
    const cached = force ? undefined : serverChannelMetaCache.get(serverId)
    invalidateChannelMetaRequests(serverId)
    const requestSeq = channelMetaRequestSeq.get(serverId)
    if (cached) {
      if (selectedRoom.value?.serverId === serverId)
        channelMetaLoading.value = false
      apply(cached)
      return
    }
    if (selectedRoom.value?.serverId === serverId)
      channelMetaLoading.value = true
    try {
      const detail = await window.mainAPI.pocketGetServerDetail(serverId, force)
      if (channelMetaRequestSeq.get(serverId) !== requestSeq)
        return
      const byId = new Map(
        detail.channels.filter(item => item.channelId).map(item => [item.channelId, item]),
      )
      const entry = { detail, byId }
      serverChannelMetaCache.set(serverId, entry)
      apply(entry)
      rememberServerIcon(serverId, detail)
    }
    catch (error) {
      if (channelMetaRequestSeq.get(serverId) === requestSeq && selectedRoom.value?.serverId === serverId)
        channelMetaLoading.value = false
      debugLog('pocket-rooms', '频道资料拉取失败（页签回退通用名）', error)
    }
  }

  function invalidateChannelMeta(serverId: string): void {
    if (!serverId)
      return
    invalidateChannelMetaRequests(serverId)
    serverChannelMetaCache.delete(serverId)
    if (channelMeta.value.serverId === serverId) {
      channelMeta.value = { serverId: '', detail: null, byId: new Map() }
      channelMetaLoading.value = false
    }
  }

  async function loadPocketFollowedIds(): Promise<number[]> {
    try {
      return await window.mainAPI.pocketGetFollowedIds(pocketAccountKey(pocketAuthState.value))
    }
    catch (error) {
      pocketFollowError.value = error instanceof Error ? error.message : String(error)
      debugLog('pocket-rooms', '口袋关注拉取失败，降级为本地名单', error)
      return []
    }
  }

  async function loadFollowedIds(): Promise<{ ids: number[], pocketIds: number[], followSourceOf: Map<number, PocketRoomFollowSource> }> {
    await ensureBlockedLoaded()
    const [pocketIds, localEntries] = await Promise.all([
      loadPocketFollowedIds(),
      refreshFollowedMembers().then(() => followedMembers.value),
    ])
    return {
      ...mergeFollowedIds(pocketIds, localEntries.map(entry => entry.userId), isBlocked),
      pocketIds,
    }
  }

  async function fetchLiveMap(force = false): Promise<Map<number, LiveListItem>> {
    await (force ? refreshLiveStatus(true) : ensureLiveStatusFresh())
    return liveByUserId.value
  }

  async function resolveRooms(entries: PocketRoom[]): Promise<Array<{ entry: PocketRoom, channel: PocketRoomChannel }>> {
    const results = await window.mainAPI.pocketGetRoomChannels(entries.map(entry => entry.userId))
    const channelByUser = new Map(results.map(item => [item.userId, item.channel]))
    const resolved: Array<{ entry: PocketRoom, channel: PocketRoomChannel }> = []
    for (const entry of entries) {
      const channel = channelByUser.get(entry.userId)
      if (!channel?.serverId || !channel?.channelId)
        continue
      channelCache.set(entry.userId, channel)
      resolved.push({ entry, channel })
    }
    return resolved
  }

  function insertTemporaryRoom() {
    const temp = temporaryRoom.value
    if (!temp)
      return
    if (rooms.value.some(room => room.userId === temp.userId)) {
      temporaryRoom.value = null
      return
    }
    rooms.value = [temp, ...rooms.value]
    sortRooms(rooms.value)
  }

  function closeTemporaryRoom() {
    const temp = temporaryRoom.value
    if (!temp)
      return
    temporaryRoom.value = null
    rooms.value = rooms.value.filter(room => room !== temp)
    if (options.getSelectedUserId() === temp.userId)
      options.onSelectedRoomRemoved()
  }

  function dropRoom(userId: number): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.temporary)
      return
    rooms.value = rooms.value.filter(item => item.userId !== userId)
    sortedUnreadIds = collectUnreadIds(rooms.value)
    if (options.getSelectedUserId() === userId)
      options.onSelectedRoomRemoved()
    saveSnapshotRooms()
  }

  function promoteTemporaryRoom(userId: number): void {
    const temp = temporaryRoom.value
    if (!temp || temp.userId !== userId)
      return
    temporaryRoom.value = null
    const room = rooms.value.find(item => item.userId === userId)
    if (room)
      room.temporary = false
  }

  function applyRoomFollowSource(userId: number, source: PocketRoomFollowSource | undefined): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room)
      return
    if (source)
      promoteTemporaryRoom(userId)
    room.followSource = source
    if (!source) {
      dropRoom(userId)
      return
    }
    saveSnapshotRooms()
  }

  function notePocketFollow(userId: number, followed: boolean): void {
    const next = new Set(pocketFollowIds.value)
    if (followed)
      next.add(userId)
    else
      next.delete(userId)
    pocketFollowIds.value = next
  }

  async function load(forceLive = false) {
    const requestId = ++loadRequestId
    loading.value = true
    loadError.value = ''
    pocketFollowError.value = ''
    hiddenRoomCount.value = 0
    let hydratedFromSnapshot = false
    try {
      await refreshPocketAuthState()
      if (requestId !== loadRequestId)
        return
      if (!pocketAuthState.value.loggedIn) {
        rooms.value = []
        clearAccountCaches()
        options.onLoggedOut()
        lastAccountKey = ''
        clearSnapshotRooms()
        return
      }
      const currentAccountKey = pocketAccountKey(pocketAuthState.value)
      if (lastAccountKey && currentAccountKey !== lastAccountKey) {
        clearAccountCaches()
        options.onAccountChanged()
      }
      lastAccountKey = currentAccountKey

      await ensureBlockedLoaded()
      if (requestId !== loadRequestId)
        return
      hydratedFromSnapshot = hydrateRoomsFromSnapshot()

      const livePromise = fetchLiveMap(forceLive).catch((error) => {
        debugLog('pocket-rooms', '直播状态拉取失败（无开播标记降级）', error)
        return liveByUserId.value
      })
      const { ids, pocketIds, followSourceOf } = await loadFollowedIds()
      if (requestId !== loadRequestId)
        return
      pocketFollowIds.value = new Set(pocketIds)
      const usedSignature = followSignature()
      const liveMap = await livePromise
      if (requestId !== loadRequestId)
        return

      const entries: PocketRoom[] = await Promise.all(ids.map(async (userId): Promise<PocketRoom> => {
        const live = liveMap.get(userId) ?? null
        const member = await findMemberByUserId(userId)
        const official = member ? null : await findOfficialAccount(userId)
        return {
          userId,
          nickname: member?.realName || member?.nickname || official?.name || live?.userInfo?.nickname || `口袋用户 ${userId}`,
          avatar: member?.avatar || official?.avatar || '',
          teamName: member?.teamName || '',
          teamColor: member?.teamColor || '',
          followSource: followSourceOf.get(userId),
          serverId: '',
          channelId: '',
          preview: '',
          previewTime: 0,
          live,
        }
      }))
      if (requestId !== loadRequestId)
        return

      const resolved = await resolveRooms(entries)
      if (requestId !== loadRequestId)
        return
      hiddenRoomCount.value = entries.length - resolved.length

      const nextRooms = resolved.map(({ entry, channel }) => {
        entry.serverId = channel.serverId
        entry.channelId = channel.channelId
        return entry
      })
      rooms.value = nextRooms
      sortRooms(rooms.value)
      insertTemporaryRoom()
      hydratedFromSnapshot = false
      void refreshRoomAvatars(rooms.value, true)
      void verifyClosureHints()

      const selectedId = options.getSelectedUserId()
      const stillSelected = rooms.value.some(room => room.userId === selectedId)
      if (!stillSelected && selectedId !== null)
        options.onSelectedRoomRemoved()

      const lastMessageMap = await fetchLastMessageMap(resolved.map(item => item.channel.serverId))
      if (requestId !== loadRequestId)
        return
      for (const room of rooms.value) {
        if (room.userId === options.getSelectedUserId() && options.getViewMode() === 'room' && !isRoomClosedOf(room.userId))
          continue
        applyRoomPreview(room, lastMessageMap)
      }
      saveSnapshotRooms()
      listSignature = usedSignature
      listLoadedAt = Date.now()
      if (forceLive) {
        serverChannelMetaCache.clear()
        const serverId = selectedRoom.value?.serverId
        if (serverId)
          void ensureChannelMeta(serverId, true)
      }
    }
    catch (error) {
      if (requestId === loadRequestId) {
        loadError.value = error instanceof Error ? error.message : String(error)
        listLoadedAt = 0
        if (hydratedFromSnapshot) {
          hydratedFromSnapshot = false
          rooms.value = []
          sortedUnreadIds = collectUnreadIds([])
          clearSnapshotRooms()
          if (options.getSelectedUserId() !== null)
            options.onSelectedRoomRemoved()
        }
      }
      debugLog('pocket-rooms', '房间列表加载失败', error)
    }
    finally {
      if (requestId === loadRequestId)
        loading.value = false
    }
  }

  function isSharedLiveOnAir(liveId: string): boolean | null {
    if (!liveId || liveIdSet.value === null)
      return null
    return liveIdSet.value.has(liveId)
  }

  function openSharedLive(message: PocketRoomMessageView) {
    if (!message.liveId)
      return
    const { openLive, openPlayback } = useFloatPlayersStore()
    const payload = {
      liveId: message.liveId,
      nickname: message.nick,
      title: liveShareTitle(message.text) || '直播分享',
      startTime: message.liveStartTime || Date.now(),
      liveType: message.liveType || 1,
    }
    if (message.liveIsPlayback || isSharedLiveOnAir(message.liveId) !== true)
      openPlayback(payload)
    else
      openLive(payload)
  }

  watch(liveByUserId, (liveMap) => {
    if (!rooms.value.length || liveIdSet.value === null)
      return
    for (const room of rooms.value)
      room.live = liveMap.get(room.userId) ?? null
    sortRooms(rooms.value)
  }, { immediate: true })

  watch(pinnedIds, () => {
    if (rooms.value.length)
      sortRooms(rooms.value)
  })

  watch(unreadRooms, (snapshot, prevSnapshot) => {
    if (!rooms.value.length)
      return
    const next = collectUnreadIds(rooms.value)
    const bumped = [...next].some((userId) => {
      const key = String(userId)
      return (snapshot[key]?.latestTime ?? 0) > (prevSnapshot?.[key]?.latestTime ?? 0)
    })
    if (bumped || [...next].some(userId => !sortedUnreadIds.has(userId)))
      sortRooms(rooms.value)
    else
      sortedUnreadIds = next
  })

  watch(blockedMembers, () => {
    if (!rooms.value.length)
      return
    const next = rooms.value.filter(room => room.temporary || !isBlocked(room.userId))
    if (next.length === rooms.value.length)
      return
    rooms.value = next
    sortedUnreadIds = collectUnreadIds(next)
    saveSnapshotRooms()
    const selectedId = options.getSelectedUserId()
    if (selectedId !== null && !next.some(room => room.userId === selectedId))
      options.onSelectedRoomRemoved()
  })

  watch(followedMembers, () => {
    if (loading.value || !rooms.value.length)
      return
    const localIds = new Set(followedMembers.value.map(entry => Number(entry.userId)))
    let changed = false
    for (const room of rooms.value) {
      if (room.temporary)
        continue
      const inPocket = pocketFollowIds.value.has(room.userId)
      const inLocal = localIds.has(room.userId)
      const source: PocketRoomFollowSource | undefined
        = inPocket && inLocal ? 'both' : inPocket ? 'pocket' : inLocal ? 'local' : undefined
      if (source === room.followSource)
        continue
      if (source) {
        room.followSource = source
        changed = true
      }
      else {
        dropRoom(room.userId)
      }
    }
    if (changed)
      saveSnapshotRooms()
  })

  watch(roomPreviews, () => applyMirrorPreviews())

  watch(
    () => closedChannels.value.map(item => `${item.serverId}:${item.channelId}`).join(','),
    () => {
      if (rooms.value.length)
        sortRooms(rooms.value)
      applyMirrorPreviews()
      void verifyClosureHints()
    },
  )

  watch(
    () => rooms.value.map(room => `${room.userId}:${room.channelId}`).join(','),
    () => void verifyClosureHints(),
  )

  return {
    rooms,
    loading,
    loadError,
    pocketFollowError,
    hiddenRoomCount,
    temporaryRoom,
    selectedRoom,
    selectedServerMeta,
    channelMetaLoading,
    channelCache,
    liveByUserId,
    acquireLiveStatusPolling,
    isOfficialAccount,
    applyRoomClosure,
    getClosureOverride,
    closureOf,
    archiveChannelOf,
    isRoomClosedOf,
    roomChannelNameOf,
    roomChannelIconOf,
    smallChannelNameOf,
    smallChannelIconOf,
    smallRoomPreviewOf,
    ensureChannelMeta,
    invalidateChannelMeta,
    load,
    listNeedsReload,
    insertTemporaryRoom,
    closeTemporaryRoom,
    applyRoomFollowSource,
    notePocketFollow,
    refreshRoomAvatars,
    updateSelectedRoomPreview,
    isSharedLiveOnAir,
    openSharedLive,
    clearAccountCaches,
  }
}
