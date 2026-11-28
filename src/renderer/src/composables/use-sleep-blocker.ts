import { ref } from 'vue'
import { debugLog } from '@renderer/utils/debug'

/**
 * 播放防休眠：持有主进程的 powerSaveBlocker id，
 * 播放开始时 acquire、暂停/结束/卸载时 release。
 * LivePlayer（直播）与 PlaybackPlayer（录播）共用。
 *
 * id 是主进程分配的句柄，release 时必须原样传回，否则解除的是别人的锁。
 */
export function useSleepBlocker() {
  const id = ref<number | null>(null)
  let acquiring = false
  let generation = 0

  async function acquire() {
    if (id.value !== null || acquiring)
      return
    acquiring = true
    const currentGen = ++generation
    try {
      const acquiredId = await window.mainAPI.preventSleep()
      // 若在等待期间已调用 release()，立即归还刚拿到的断言，避免泄漏
      if (currentGen !== generation) {
        void window.mainAPI.allowSleep(acquiredId)
        return
      }
      id.value = acquiredId
    }
    catch (error) {
      // 防休眠是可选能力：未接入的平台不能因此阻断开播。
      debugLog('playback', `防休眠不可用，继续播放: ${error}`)
    }
    finally {
      acquiring = false
    }
  }

  function release() {
    generation++
    if (id.value === null)
      return
    // ★ 跨进程：preload/index.ts → main/app.ts 的 'allowSleep' handler
    const currentId = id.value
    id.value = null
    void window.mainAPI.allowSleep(currentId)
  }

  // 页面重载或关闭时不会走 unmount，在这里主动归还租约（窗口销毁由 Rust 兜底）
  window.addEventListener('pagehide', () => release())

  return { acquire, release }
}
