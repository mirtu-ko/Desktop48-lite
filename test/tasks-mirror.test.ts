// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 跨窗口任务镜像回归（`mainAPI` → `stores/tasks` → `services/task-runtime`）。
 *
 * 复现场景：录制在独立播放窗发起，主窗口只有镜像。停止发生在发起窗，
 * 主进程广播 End；镜像窗若拿不到（或参数形状不对）就会一直停在「录制中」，
 * 表现就是「浮窗点了停止，主窗口还在录制 / 反方向也一样」。
 *
 * 这里用假的主进程事件流把整条链路跑一遍：Started 建卡片 → Progress 刷新时长
 * → End 复位；同时确认 End 只作用于它自己的 liveId。
 */

type Handler = (_message: { payload: unknown }) => void

const handlers = new Map<string, Handler>()

vi.mock('@tauri-apps/api/core', () => ({ invoke: () => Promise.resolve([]) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (event: string, handler: Handler) => {
    handlers.set(event, handler)
    return Promise.resolve(() => handlers.delete(event))
  },
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    minimize: () => Promise.resolve(),
    close: () => Promise.resolve(),
    isMaximized: () => Promise.resolve(false),
    maximize: () => Promise.resolve(),
    unmaximize: () => Promise.resolve(),
    isFullscreen: () => Promise.resolve(false),
    setFullscreen: () => Promise.resolve(),
    setTitle: () => Promise.resolve(),
  }),
}))
vi.mock('element-plus', () => {
  const message = Object.assign(vi.fn(), { error: vi.fn(), warning: vi.fn(), success: vi.fn() })
  return { ElMessage: message }
})

/** 主进程广播一条事件（payload 形状与 Rust `event_payload` 一致） */
function broadcast(event: string, payload: unknown) {
  const handler = handlers.get(event)
  expect(handler, `事件 ${event} 未被订阅`).toBeDefined()
  handler!({ payload })
}

const LIVE_ID = 'live-1'

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    liveId: LIVE_ID,
    kind: 'record',
    url: 'rtmp://cyflv.48.cn/live',
    filename: 'a.flv',
    filePath: '',
    saveDirectory: 'D:/videos',
    status: 'running',
    startedAt: 0,
    ...overrides,
  }
}

/** 每个用例都重装一遍：store 是模块级单例，`installed` / 列表都跨用例复用 */
async function loadStore() {
  vi.resetModules()
  handlers.clear()
  const { installMainAPI } = await import('../src/mainAPI')
  installMainAPI()
  const store = await import('../src/renderer/src/stores/tasks')
  store.installTasks({ silent: true })
  return store
}

describe('跨窗口任务镜像', () => {
  beforeEach(() => {
    vi.resetModules()
    handlers.clear()
  })

  it('别的窗口发起录制：Started 建出镜像卡片，按钮进入运行态', async () => {
    const store = await loadStore()
    const tasks = store.useTasksStore()
    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(false)

    broadcast('recordTaskStarted', snapshot())

    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(true)
    expect(tasks.recordTasks.value).toHaveLength(1)
  })

  it('发起窗停止后 End 广播让镜像复位（不再显示录制中）', async () => {
    const store = await loadStore()
    const tasks = store.useTasksStore()
    broadcast('recordTaskStarted', snapshot())
    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(true)

    // Rust 侧多参数事件按 Electron 约定打包成数组下发
    broadcast('recordTaskEnd', [LIVE_ID, 'D:/videos/a.flv'])

    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(false)
    expect(tasks.recordTasks.value[0].status).toBe('finished')
    expect(tasks.recordTasks.value[0].filePath).toBe('D:/videos/a.flv')
  })

  it('Progress 广播刷新镜像的已录制时长', async () => {
    const store = await loadStore()
    broadcast('recordTaskStarted', snapshot())
    broadcast('recordTaskProgress', [LIVE_ID, '00:01:23.45'])
    expect(store.useTasksStore().recordTasks.value[0].elapsed).toBe('00:01:23.45')
    // 结束即清空，避免卡片一直挂着一个旧时长
    broadcast('recordTaskEnd', [LIVE_ID, 'D:/videos/a.flv'])
    expect(store.useTasksStore().recordTasks.value[0].elapsed).toBeUndefined()
  })

  it('Error 事件带 cancelled=true：是「已取消」而不是「失败」', async () => {
    const store = await loadStore()
    broadcast('recordTaskStarted', snapshot())

    // 第三个参数由 Rust 的 Event::Error{cancelled} 决定（用户点了「结束」）
    broadcast('recordTaskError', [LIVE_ID, '[recordTask] 录制已停止', true])

    const [task] = store.useTasksStore().recordTasks.value
    expect(task.status).toBe('cancelled')
    // 取消不留失败原因：卡片渲染的是灰色「已取消」，不该挂一行红字
    expect(task.error).toBeUndefined()
  })

  it('Error 事件带 cancelled=false：记为失败并保留原因', async () => {
    const store = await loadStore()
    broadcast('recordTaskStarted', snapshot())

    broadcast('recordTaskError', [LIVE_ID, '[recordTask] RTMP 服务器拒绝播放', false])

    const [task] = store.useTasksStore().recordTasks.value
    expect(task.status).toBe('failed')
    expect(task.error).toBe('[recordTask] RTMP 服务器拒绝播放')
  })

  it('点结束先变「结束中」，等主进程定性：取消 → 已取消', async () => {
    const store = await loadStore()
    const tasks = store.useTasksStore()
    broadcast('downloadTaskStarted', snapshot({ kind: 'download', filename: 'a.mp4' }))

    tasks.stopTaskByLiveId('download', LIVE_ID)

    // 停止请求已发出但结论未知：既不是运行中，也不能先斩后奏写「已取消」
    expect(tasks.downloadTasks.value[0].status).toBe('stopping')
    expect(tasks.isTaskRunning('download', LIVE_ID)).toBe(false)
    // 结束中再点一次不能重复下发 stop
    expect(() => tasks.stopTaskByLiveId('download', LIVE_ID)).not.toThrow()

    broadcast('downloadTaskError', [LIVE_ID, '[downloadTask] 已停止下载（已下载的部分已保留，可播放）', true, '/Users/z/Downloads/a.mp4'])

    const [task] = tasks.downloadTasks.value
    expect(task.status).toBe('cancelled')
    expect(task.error).toBeUndefined()
    // 中途停止会保留已下载的部分（收尾成可播放的 MP4），所以路径要留着给「打开文件夹」
    expect(task.filePath).toBe('/Users/z/Downloads/a.mp4')
  })

  it('取消但没有产物时不留路径：卡片不给「打开文件夹」', async () => {
    const store = await loadStore()
    const tasks = store.useTasksStore()
    broadcast('downloadTaskStarted', snapshot({ kind: 'download', filename: 'a.mp4' }))

    tasks.stopTaskByLiveId('download', LIVE_ID)
    broadcast('downloadTaskError', [LIVE_ID, '[downloadTask] 下载已取消', true, ''])

    expect(tasks.downloadTasks.value[0].filePath).toBe('')
  })

  it('录制点结束后主进程以 End 收尾：保留文件，显示「已完成」', async () => {
    const store = await loadStore()
    const tasks = store.useTasksStore()
    broadcast('recordTaskStarted', snapshot())

    tasks.stopTaskByLiveId('record', LIVE_ID)
    expect(tasks.recordTasks.value[0].status).toBe('stopping')

    // 录制停止后已录到的部分是有效产物，主进程按成功结束
    broadcast('recordTaskEnd', [LIVE_ID, '/Users/z/Downloads/a.flv'])

    const [task] = tasks.recordTasks.value
    expect(task.status).toBe('finished')
    // 有「打开文件夹」才说明产物可用，这正是停止后最想看到的
    expect(task.filePath).toBe('/Users/z/Downloads/a.flv')
  })

  it('录制与下载各存一份镜像：同一 liveId 的 End 只复位自己那一类', async () => {
    const store = await loadStore()
    broadcast('downloadTaskStarted', snapshot({ kind: 'download', filename: 'a.mp4' }))
    broadcast('recordTaskStarted', snapshot())
    const tasks = store.useTasksStore()
    expect(tasks.isTaskRunning('download', LIVE_ID)).toBe(true)
    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(true)

    // 录制的 End 不该把同 liveId 的下载镜像一起复位（kind 各存一份）
    broadcast('recordTaskEnd', [LIVE_ID, 'D:/videos/a.flv'])
    expect(tasks.isTaskRunning('record', LIVE_ID)).toBe(false)
    expect(tasks.isTaskRunning('download', LIVE_ID)).toBe(true)
  })
})
