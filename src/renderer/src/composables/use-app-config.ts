import type { ConfigKey, ShowLiveSource } from '@common/app-config'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

/**
 * 应用配置的集中管理：下载目录的状态与读写在这里，Setting.vue 只负责模板接线。
 *
 * ★ 跨进程：本文件的 getConfig / setConfig / selectDirectory / openPath 全部经
 * preload/index.ts 转到主进程（配置读写对端 main/ipc/register-database-ipc.ts，
 * 目录与文件操作对端 main/ipc/register-system-ipc.ts）。
 */

/**
 * 打开目录：空值与主进程报错都要给出可见反馈。
 * 主进程 openPath 以 reject 报失败（路径越界 / 目录已不存在），
 * 直接 void 掉 Promise 会让点击毫无反应，故这里统一兜住。
 */
export async function openDirectoryWithFeedback(dir: string, label: string) {
  if (!dir) {
    ElMessage.warning(`请先点击「选择」设置${label}`)
    return
  }
  try {
    await window.mainAPI.openPath(dir)
  }
  catch (e) {
    console.error(`[useAppConfig] 打开${label}失败:`, e)
    ElMessage.error(`打开${label}失败：${String(e instanceof Error ? e.message : e)}`)
  }
}

export function useAppConfig() {
  // 下载目录
  const downloadDirectory = ref('')
  const showLiveSource = ref<ShowLiveSource>('pocket')

  /** 挂载时读取配置（init() 已补齐默认值，恒为生效值） */
  async function loadAppConfig() {
    const [dir, source] = await Promise.all([
      window.mainAPI.getConfig('downloadDirectory'),
      window.mainAPI.getConfig('showLiveSource'),
    ])
    downloadDirectory.value = dir
    showLiveSource.value = source === 'bilibili' ? 'bilibili' : 'pocket'
  }

  /** 通用保存：写盘 + 成功提示 */
  async function saveConfig(key: ConfigKey, value: string) {
    await window.mainAPI.setConfig(key, value)
    ElMessage({ message: '设置成功', type: 'success' })
  }

  /** 选择下载目录并保存 */
  async function setDownloadDirectory() {
    const dir = await window.mainAPI.selectDirectory()
    if (!dir)
      return
    downloadDirectory.value = dir
    try {
      await saveConfig('downloadDirectory', dir)
      // 只记成败，不记路径（可能带用户名）
      trackEvent('setting:change', { key: 'downloadDir', result: 'ok' })
    }
    catch (error) {
      trackEvent('setting:change', { key: 'downloadDir', result: 'fail' })
      throw error
    }
  }

  function openDownloadDirectory() {
    return openDirectoryWithFeedback(downloadDirectory.value, '下载目录')
  }

  /** 公演直播源是低基数枚举：先乐观改值，写盘失败回滚并上抛由调用方提示 */
  async function setShowLiveSource(value: ShowLiveSource) {
    if (showLiveSource.value === value)
      return
    const previous = showLiveSource.value
    showLiveSource.value = value
    try {
      await saveConfig('showLiveSource', value)
      trackEvent('setting:change', { key: 'showLiveSource', value, result: 'ok' })
    }
    catch (error) {
      showLiveSource.value = previous
      trackEvent('setting:change', { key: 'showLiveSource', value, result: 'fail' })
      throw error
    }
  }

  return {
    downloadDirectory,
    showLiveSource,
    loadAppConfig,
    setDownloadDirectory,
    openDownloadDirectory,
    setShowLiveSource,
  }
}
