import type { Router } from 'vue-router'
import { ElMessage } from 'element-plus'
import { useSettingsNav } from './use-settings-nav'

/**
 * 下载/录制前的公共校验：只看下载目录。
 * 缺失时提示并引导到设置页（播放浮窗没有路由，改为提示去主窗口设置）。
 *
 * 回放下载（HLS→MP4）与直播录制（RTMP→FLV）均由主进程内置实现，无需检查外部依赖。
 * LivePlayer（录制）与 PlaybackPlayer（回放下载）共用，须在组件 setup 内调用。
 */
export function useDownloadGuard(router?: Router) {
  const { settingsName, openSettings } = useSettingsNav(router)

  async function checkDownloadDirectory(): Promise<boolean> {
    try {
      // ★ 跨进程：preload/index.ts → main/ipc/register-database-ipc.ts 的 'getConfig'
      const result = await window.mainAPI.getConfig('downloadDirectory')
      if (!result) {
        ElMessage({
          message: `请先在${settingsName}中配置下载目录`,
          type: 'warning',
        })
        openSettings()
        return false
      }

      return true
    }
    catch (error) {
      console.error('检查下载环境失败:', error)
      ElMessage({ message: '检查下载环境失败，请稍后重试', type: 'error' })
      return false
    }
  }

  return { checkDownloadDirectory }
}

export default useDownloadGuard
