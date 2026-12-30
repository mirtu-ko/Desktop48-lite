/**
 * 房间模块架构边界守卫测试：
 * 防止页面壳层回膨、弹窗重复渲染消息列表、废弃旧 IPC 通道回流或未确认门禁放行小房间提醒。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '..')
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')

describe('房间模块架构边界', () => {
  it('Rooms.vue 保持薄壳登录守卫，不直接实例化 usePocketRooms', () => {
    const content = read('src/renderer/src/pages/Rooms.vue')
    expect(content.split('\n').length).toBeLessThanOrEqual(80)
    expect(content).toContain('AuthenticatedRoomsPane')
    expect(content).not.toMatch(/import.*usePocketRooms/)
  })

  it('AuthenticatedRoomsPane 复用子组件与房间 DOM/视口 composables', () => {
    const content = read('src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue')
    expect(content).toContain('RoomSmallGateCard')
    expect(content).toContain('RoomComposer')
    expect(content).toContain('useRoomArrivals')
    expect(content).toContain('useRoomViewportScroll')
    expect(content).toContain('useRoomUnreadDivider')
    expect(content).not.toContain('useRoomLongText')
    expect(content).not.toContain('smallAlertAvailable')
    expect(content).not.toContain('liveRefreshing')
  })

  it('use-pocket-rooms 保持薄门面，核心职责拆分到 composables/rooms 子模块', () => {
    const facade = read('src/renderer/src/composables/use-pocket-rooms.ts')
    expect(facade.split('\n').length).toBeLessThanOrEqual(850)
    expect(facade).toContain('useRoomDirectory')
    expect(facade).toContain('useRoomMessageSession')
    expect(facade).toContain('useSmallRoomGate')
    expect(facade).toContain('useRoomQChatClient')
    expect(facade).not.toContain('const bridge =')
  })

  it('按日期弹窗与精华弹窗统一复用 RoomDialogMessageList', () => {
    const dateDialog = read('src/renderer/src/components/rooms/RoomDateDialog.vue')
    const essenceDialog = read('src/renderer/src/components/rooms/RoomEssenceDialog.vue')
    expect(dateDialog).toContain('RoomDialogMessageList')
    expect(essenceDialog).toContain('RoomDialogMessageList')
  })

  it('IPC 契约与 Rust bridge 不再保留零调用的废弃旧查询通道', () => {
    const ipc = read('src/preload/ipc-contract.d.ts')
    const bridgeMod = read('src-tauri/src/bridge/mod.rs')
    const bridgeRooms = read('src-tauri/src/bridge/channels/rooms.rs')
    for (const legacy of ['pocketGetRoomQuestion', 'pocketGetRoomGate', 'pocketGetRoomPermissions', 'pocketGetServerChannels']) {
      expect(ipc).not.toContain(legacy)
      expect(bridgeMod).not.toContain(legacy)
      expect(bridgeRooms).not.toContain(legacy)
    }
  })

  it('Rust 未读模块拆分到 src-tauri/src/unread 子模块并复用 room_channel_cached', () => {
    const unreadMod = read('src-tauri/src/unread/mod.rs')
    const unreadMarks = read('src-tauri/src/unread/marks.rs')
    const unreadRegistry = read('src-tauri/src/unread/registry.rs')
    expect(unreadMod).toContain('mod alert_prefs;')
    expect(unreadMod).toContain('mod registry;')
    expect(unreadMod).toContain('mod marks;')
    expect(unreadMod).toContain('mod store;')
    expect(unreadMarks).toContain('room_channel_cached')
    expect(unreadRegistry).toContain('room_channel_cached')
  })
})
