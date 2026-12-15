import type { TaskSnapshot } from '@preload/ipc-contract'
import { debugLog } from '@renderer/utils/debug'

/** 下载/录制任务公共载荷 */
export interface TaskPayload {
  url: string
  filename: string
  liveId: string
}

/**
 * 任务通道适配器：收敛下载/录制两组 IPC API 的差异
 */
export interface TaskChannelAdapter {
  start: (_url: string, _filename: string, _liveId: string) => Promise<any>
  progress: (_callback: (_liveId: string, _time: string) => void) => () => void
  end: (_callback: (_liveId: string, _filePath: string) => void) => () => void
  error: (_callback: (_liveId: string, _error: any, _cancelled: boolean, _filePath?: string) => void) => () => void
  stop: (_liveId: string) => void
}

/**
 * 任务状态。
 * - starting：启动请求已发出、尚未确认（startTask 的多次 IPC 往返都在此期间）
 * - running：主进程正在跑（内置 HLS 下载 / RTMP 拉流）
 * - finished：产物已落盘，可以打开目录
 * - stopping：已发出停止请求，等主进程回报结果（录制停止后文件可能是完整的，所以不能先斩后奏）
 * - cancelled：用户主动停止；已下完 / 已录到的部分若被保留（`filePath` 非空）仍可打开
 * - failed：出错终止，`error` 里是主进程给的原因
 *
 * 后三者都是终态、都终止任务，但**必须区分**：早先它们共用一个 `finished`，
 * 结果被取消/失败的卡片和成功的一模一样显示绿色「已完成」，用户点开文件夹却是空的。
 *
 * starting 与 running 必须分开：只有 starting 可以再次发起（见 stores/tasks 的 handleTask），
 * 否则这段拉起窗口内的重复点击会启动第二个写同一文件的任务。
 */
export type TaskStatus = 'starting' | 'running' | 'stopping' | 'finished' | 'cancelled' | 'failed'

/** 播放器“录制/下载”单按钮的点击判决 */
export type MediaTaskClickAction = 'start' | 'stop' | 'ignore'

/**
 * 单按钮的点击语义：启动/停止异步窗口内禁用；启动完成后短暂忽略停止（防双击误取消）；
 * 停止完成后同样短暂忽略启动（防双击“结束”的第二下落成重新开始）。
 */
export function decideMediaTaskClick(
  input: { running: boolean, busy: boolean, now: number, startedAt: number, stoppedAt: number },
  graceMs = 600,
): MediaTaskClickAction {
  if (input.busy)
    return 'ignore'
  if (input.running)
    return input.now - input.startedAt < graceMs ? 'ignore' : 'stop'
  return input.now - input.stoppedAt < graceMs ? 'ignore' : 'start'
}

/** 是否还在进行中（启动中 / 运行中 / 结束中）：决定按钮显示「下载」还是「取消」、卡片是否给「结束」 */
export function isTaskActive(status: TaskStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping'
}

/** 已发出停止请求、正在等主进程收尾（按钮该禁用，不能再点） */
export function isTaskStopping(status: TaskStatus): boolean {
  return status === 'stopping'
}

/** 是否已是终态：终态才允许「移除」，也才允许同 liveId 重新发起 */
export function isTaskSettled(status: TaskStatus): boolean {
  return !isTaskActive(status)
}

/**
 * 一个下载/录制任务的完整状态：**普通对象，没有任何方法**。
 *
 * 它的变化（status / filePath）之所以能驱动视图，靠的是它被放进 store 的
 * ref 列表后由 Vue 建立依赖追踪——不需要 class 的 getter/setter，也不需要
 * 手动 reactive() 加类型断言那套技巧。
 */
export interface TaskState {
  /** 唯一键：直播 / 回放的 liveId */
  liveId: string
  /** 源地址：下载为 HLS，录制为 RTMP */
  url: string
  /** 文件名（不含目录） */
  filename: string
  /** 落盘绝对路径：start 时算出、end 时由主进程回填；未就绪时为空串 */
  filePath: string
  /** 保存目录：启动时从配置读取，供「打开文件夹」使用 */
  saveDirectory: string
  status: TaskStatus
  /**
   * 主进程心跳上报的已处理时长（`HH:MM:SS.ss` 原样）。
   * 仅运行中有值，任务结束即清空。
   * 不落盘，故页面刷新后需等下一个心跳才恢复；Progress 事件跨窗广播，
   * 播放窗发起的录制，主窗口的镜像卡片同样能显示。
   */
  elapsed?: string
  /** 失败原因（仅 `failed`；主进程 Error 事件携带，如「分片下载失败…」） */
  error?: string
  /** 停止后的兜底计时器：主进程没回报结果时把任务定为「已取消」（基础设施字段） */
  stopTimer?: ReturnType<typeof setTimeout>
  /** 已注册的 IPC 监听器取消函数（基础设施字段，不是业务数据）：任务终止时清空，避免泄漏 */
  unsubscribers: Array<() => void>
}

/** 任务正常完成的回调：由 store 注入用于弹提示（本模块不直接碰 UI） */
export type TaskEndListener = (_task: TaskState) => void

/** 纯工厂：只组装初始数据，不产生任何副作用 */
export function createTaskState(payload: TaskPayload): TaskState {
  return {
    liveId: payload.liveId,
    url: payload.url,
    filename: payload.filename,
    filePath: '',
    saveDirectory: '',
    status: 'starting',
    unsubscribers: [],
  }
}

/** 移除该任务已注册的全部 IPC 监听器（幂等） */
function cleanupListeners(task: TaskState) {
  for (const unsubscribe of task.unsubscribers)
    unsubscribe()
  task.unsubscribers.length = 0
}

/** 停止后的兜底时长：主进程 250ms 轮询取消标记，这里留足收尾余量 */
const STOP_FALLBACK_MS = 12_000

function clearStopTimer(task: TaskState) {
  if (task.stopTimer !== undefined) {
    clearTimeout(task.stopTimer)
    task.stopTimer = undefined
  }
}

/**
 * 停止后的兜底：主进程若既不回 End 也不回 Error（卡死 / 进程已被带走），
 * 12 秒后自己收尾成「已取消」，别让卡片永远停在「结束中」。
 */
function armStopFallback(task: TaskState, logTag: string) {
  clearStopTimer(task)
  task.stopTimer = setTimeout(() => {
    task.stopTimer = undefined
    if (!isTaskStopping(task.status))
      return
    task.status = 'cancelled'
    task.error = undefined
    task.elapsed = undefined
    // 没等到主进程的结论，产物状态未知：不给「打开文件夹」
    task.filePath = ''
    cleanupListeners(task)
    debugLog('tasks', `[${logTag}] 停止超时，按已取消收尾`)
  }, STOP_FALLBACK_MS)
}

/**
 * 「任务已登记」快照并入本地镜像的处置：
 * - skip：本窗口已在跟踪该任务
 * - resync：有卡片但没在跟踪（监听器已清空）→ 按快照重新对齐，existing 为对应列表项
 * - mirror：本窗口没有该任务（在别的窗口发起）→ 新建镜像卡片
 */
export type TaskMergeDecision
  = | { action: 'skip' | 'mirror' }
    | { action: 'resync', existing: TaskState }

/**
 * 判断主进程广播的「任务已登记」快照该如何并入本地列表（纯函数，便于单测）。
 * `unsubscribers.length === 0` 表示本窗口没在跟踪它：前提是 startTask / restoreTask
 * 都会在 running 时注册监听器，end / error / stop 会清空它们，改动时需同步复核。
 */
export function decideTaskMerge(list: readonly TaskState[], snapshot: TaskSnapshot): TaskMergeDecision {
  const existing = list.find(item => item.liveId === snapshot.liveId)
  if (!existing)
    return { action: 'mirror' }
  if (snapshot.status === 'running' && existing.unsubscribers.length === 0)
    return { action: 'resync', existing }
  return { action: 'skip' }
}

/**
 * 注册进度（主进程心跳）监听器；start 与 restore 共用。
 *
 * 事件带 liveId：同一窗口可能同时镜像多个任务（下载页分区展示录制与回放下载），
 * 只接受属于本任务的那条心跳。
 */
function subscribeProgress(
  task: TaskState,
  channels: TaskChannelAdapter,
  logTag: string,
) {
  task.unsubscribers.push(channels.progress((liveId: string, time: string) => {
    if (liveId !== task.liveId)
      return
    // 心跳直接写回 task 字段：TaskState 是 reactive 对象，赋值即触发视图更新
    task.elapsed = time
    // progress 每次心跳都触发，用 debug 门控避免生产环境控制台被刷屏
    debugLog('tasks', `[${logTag}] task progress:`, liveId, time)
  }))
}

/**
 * 注册任务结束（end / error）监听器；start 与 restore 共用。
 * 两者都把任务置为 finished，差别只在 error 额外打日志、且不触发完成提示。
 */
function subscribeEndEvents(
  task: TaskState,
  channels: TaskChannelAdapter,
  logTag: string,
  onEnd?: TaskEndListener,
) {
  task.unsubscribers.push(channels.end((liveId: string, filePath: string) => {
    if (liveId !== task.liveId)
      return
    task.filePath = filePath
    // 停止请求也可能以「成功」收尾（录制已录到的部分要保留），所以终态以主进程为准
    task.status = 'finished'
    task.error = undefined
    task.elapsed = undefined
    cleanupListeners(task)
    clearStopTimer(task)
    onEnd?.(task)
    debugLog('tasks', `[${logTag}] task end:`, liveId)
  }))
  task.unsubscribers.push(channels.error((liveId: string, error: any, cancelled: boolean, filePath?: string) => {
    if (liveId !== task.liveId)
      return
    console.error(`[${logTag}] task error`, error)
    // 主进程只发一个 Error 事件，`cancelled` 区分「用户停止」与「真失败」：
    // 取消是正常操作（灰），失败才需要红 + 原因
    task.status = cancelled ? 'cancelled' : 'failed'
    task.error = cancelled ? undefined : String(error ?? '')
    // 停止后主进程可能已经把已写的部分收尾成了能播的成品（HLS 合并 / 录制），
    // 这时路径要留着，卡片才能给「打开文件夹」；没有产物时主进程给空串
    if (cancelled)
      task.filePath = String(filePath ?? '')
    // 保留 elapsed：取消时卡片还会显示「已下载 00:12:30.00」，正是用户想知道的时长
    if (!cancelled)
      task.elapsed = undefined
    cleanupListeners(task)
    clearStopTimer(task)
  }))
}

/**
 * 启动任务：读保存目录 → 拼落盘路径 → 订阅事件 → 下发 IPC。
 *
 * 直接改写 task 上的字段，store 侧看到的就是同一份状态。
 * 失败时自行清理已注册的监听器后抛出，由调用方决定提示与列表处理。
 */
export async function startTask(
  task: TaskState,
  channels: TaskChannelAdapter,
  logTag: string,
  onEnd?: TaskEndListener,
): Promise<void> {
  // 同步置 starting（下方全是异步往返）：这段时间若状态还是「可发起」，
  // 重复触发会再走一遍启动，拉起两个写同一文件的任务
  task.status = 'starting'

  try {
    // ★ 跨进程：preload/index.ts → main/ipc/register-database-ipc.ts 的 'getConfig'
    task.saveDirectory = await window.mainAPI.getConfig('downloadDirectory')
    if (!task.saveDirectory)
      throw new Error('保存目录为空')

    // ★ 跨进程：路径拼接交给主进程，避免渲染层猜测平台分隔符（对端 main/ipc/register-system-ipc.ts）
    task.filePath = await window.mainAPI.pathJoin(task.saveDirectory, task.filename)

    // 先注册监听器，避免拉流/下载启动后立即发送的事件丢失
    subscribeProgress(task, channels, logTag)
    subscribeEndEvents(task, channels, logTag, onEnd)

    debugLog('tasks', `[${logTag}] task start:`, task.url, task.filename, task.liveId)
    await channels.start(task.url, task.filename, task.liveId)

    // 启动期间被结束（停止 / 失败）：主进程此时才挂好 stop 监听，补发一次
    // （stopTask 对 starting 不下发，否则指令会落在监听挂上之前丢掉）。
    // 监听器在上面已注册，所以停止请求的最终结论（End / Error）不会漏掉。
    if (!isTaskActive(task.status) || isTaskStopping(task.status)) {
      channels.stop(task.liveId)
      return
    }
    task.status = 'running'
  }
  catch (error) {
    cleanupListeners(task)
    // 启动失败也是终态：留在 starting 会让同 liveId 永远无法再次发起
    task.status = 'failed'
    console.error(`[${logTag}] task start failed`, error)
    throw error
  }
}

/** 主进程快照的 status（`running` / `finish` / `cancelled` / `error`）→ 渲染层状态 */
function snapshotStatus(status: string): TaskStatus {
  switch (status) {
    case 'running':
      return 'running'
    case 'cancelled':
      return 'cancelled'
    case 'error':
      return 'failed'
    default:
      return 'finished'
  }
}

/**
 * 从主进程快照恢复任务状态。
 * 渲染端刷新（F5）后原页面与监听器已销毁，主进程任务仍在运行；
 * 这里根据快照重建状态，若任务仍在运行则重新订阅心跳与结束事件以续接其生命周期。
 *
 * 跨窗镜像同样走这里（stores/tasks.ts 的 mergeStartedTask / restoreTasks）：
 * 录制全部由播放窗发起，主窗口拿到的是镜像，必须订阅心跳才能显示已录制时长。
 */
export function restoreTask(
  task: TaskState,
  snapshot: TaskSnapshot,
  channels: TaskChannelAdapter,
  logTag: string,
  onEnd?: TaskEndListener,
): void {
  task.saveDirectory = snapshot.saveDirectory
  task.filePath = snapshot.filePath
  task.status = snapshotStatus(snapshot.status)
  task.error = task.status === 'failed' ? snapshot.error : undefined
  if (task.status === 'running') {
    subscribeProgress(task, channels, logTag)
    subscribeEndEvents(task, channels, logTag, onEnd)
  }
}

/** 停止任务：已是终态则什么都不做 */
export function stopTask(task: TaskState, channels: TaskChannelAdapter, logTag: string): void {
  // 结束中再点一次没有意义（否则会重复下发 stop）
  if (isTaskSettled(task.status) || isTaskStopping(task.status))
    return
  // 启动中主进程还没挂上 stop 监听，此刻下发会丢；由 startTask 在 start 返回后补发
  if (task.status === 'running')
    channels.stop(task.liveId)
  // 不直接判「已取消」：录制停止后已录到的部分是**有效产物**，主进程会以 End 收尾，
  // 于是卡片应该显示「已完成」并给「打开文件夹」。真相留给 End / Error 事件，
  // 这里只进中间态并挂兜底计时器（监听器必须保留，否则收不到那个 End）。
  task.status = 'stopping'
  task.error = undefined
  armStopFallback(task, logTag)
  debugLog('tasks', `[${logTag}] task stop requested`)
}

/**
 * 在系统文件管理器中打开该任务的保存目录。
 * 唤起失败（目录已被移动 / 无权限）时回调 onError——本模块不依赖 Vue 与 UI 组件库，提示交给调用方。
 */
export function openSaveDirectory(task: TaskState, onError?: (() => void) | undefined): void {
  if (!task.saveDirectory) {
    console.error('saveDirectory is not initialized')
    return
  }
  // ★ 跨进程：preload/index.ts → main/ipc/register-system-ipc.ts 的 'openPath'
  window.mainAPI.openPath(task.saveDirectory).catch((error) => {
    console.error('[task-runtime] 打开保存目录失败', task.saveDirectory, error)
    onError?.()
  })
}
