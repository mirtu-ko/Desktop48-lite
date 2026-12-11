import type { TaskPayload } from '@renderer/services/task-payload'
import { isTaskActive, isTaskStopping } from '@renderer/services/task-runtime'
import type { TaskKind } from '@renderer/stores/tasks'
import useTasksStore from '@renderer/stores/tasks'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { computed, ref } from 'vue'
import { trackEvent } from '../utils/umami'
import { useDownloadGuard } from './use-download-guard'

/**
 * 播放器媒体任务发起流程：LivePlayer（录制）与 PlaybackPlayer（回放下载）
 * 原本各自维护一套「目录校验 → 取源地址 → 组 TaskPayload → handleTask 下发」的同构代码，
 * 这里收敛为单一骨架；差异项通过参数表达：
 * - kind: 'download'（回放 HLS→MP4）/ 'record'（直播 RTMP→FLV）
 * - ext / separator: 任务文件名的扩展名与成员名分隔符（保持既有命名约定）
 * - getUrl: 源地址获取方式——回放用现成 playStreamPath，录制需先拉最新 RTMP 详情
 *
 * 状态查询与停止仍走 useTasksStore 的共享任务 store（handleTask/isTaskRunning/stopTaskByLiveId 一并返回）。
 * 须在组件 setup 内调用（useDownloadGuard 内部依赖 useRouter）。
 */
export function useMediaDownload(options: {
  kind: TaskKind
  liveId: () => string
  /** 成员/主播名：任务文件名前缀 */
  getRealName: () => string
  /** 任务开始时间：文件名时间戳来源 */
  startTime: () => number
  ext: () => string
  separator?: () => string
  /** 源地址解析：返回 null 表示失败（失败提示由调用链既有兜底负责，如 Apis 统一弹窗） */
  getUrl: () => Promise<string | null>
}) {
  const { checkDownloadDirectory } = useDownloadGuard()
  const { getTaskStatus, handleTask, stopTaskByLiveId } = useTasksStore()

  /**
   * 任务状态：`starting` / `running` / `stopping` / 终态 undefined。
   * 按钮文案按「是否已发起」算（结束中也仍是「取消下载」），禁用按「结束中」算。
   */
  const taskStatus = computed(() => getTaskStatus(options.kind, options.liveId()))
  const running = computed(() => taskStatus.value !== undefined && isTaskActive(taskStatus.value))
  const stopping = computed(() => taskStatus.value !== undefined && isTaskStopping(taskStatus.value))

  /**
   * 启动过程本身（目录校验 + 取地址 + 下发 IPC）是几百毫秒的异步窗口，
   * 期间 `running` 还是 false：按钮文案不变，用户会以为没点上而再点一次。
   * 按钮据此禁用，避免「第二次点击落在 running 变真之后」被当成取消。
   */
  const startBusy = ref(false)
  /** 按钮禁用：启动流程进行中，或已发出停止请求但主进程还没收尾 */
  const busy = computed(() => startBusy.value || stopping.value)
  /**
   * 启动刚完成后的宽限：双击的第二下即使落在 running 之后也直接忽略。
   * 取消是破坏性操作，宁可让用户多点一次，也不能让一次误触丢掉整个下载。
   */
  const START_GRACE_MS = 600
  let startedAt = 0

  async function start() {
    if (startBusy.value || stopping.value)
      return
    startBusy.value = true
    try {
      await runStart()
    }
    finally {
      startBusy.value = false
      startedAt = Date.now()
    }
  }

  async function runStart() {
    // 回放下载（HLS→MP4）与直播录制（RTMP→FLV）均由主进程内置实现，只需检查下载目录
    const valid = await checkDownloadDirectory()
    if (!valid)
      return

    const url = await options.getUrl()
    if (!url)
      return

    const filename = Tools.taskFilename(
      options.getRealName(),
      options.startTime(),
      options.ext(),
      options.separator?.() ?? '',
    )
    const task: TaskPayload = {
      url,
      filename,
      liveId: options.liveId(),
    }
    // Umami 事件：下载 / 录制发起量（kind 区分 download / record，不带成员信息）
    trackEvent('task:start', { kind: options.kind })
    // 任务由全局 store 接管，状态在播放器按钮就地可见。
    await handleTask(task, options.kind)
  }

  /** 按钮点击统一入口：未运行则发起，运行中则停止（含提示） */
  function onActionClick() {
    // 结束中不响应任何点击：此时既不能重复停止，也不该重新发起
    if (busy.value)
      return
    if (!running.value) {
      void start()
      return
    }
    // 刚启动的宽限期内忽略点击：双击的第二次落点就是这里
    if (Date.now() - startedAt < START_GRACE_MS)
      return
    trackEvent('task:stop', { kind: options.kind })
    stopTaskByLiveId(options.kind, options.liveId())
    ElMessage({ message: options.kind === 'record' ? '已结束录制' : '已停止下载', type: 'success' })
  }

  return { running, busy, onActionClick }
}

export default useMediaDownload
