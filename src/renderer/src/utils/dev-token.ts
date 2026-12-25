import { ElMessage } from 'element-plus'

/** 开发模式复制口袋48 Token 的快捷键展示文案（macOS 用符号，其余平台用 Ctrl） */
export function devPocketTokenShortcutLabel(): string {
  const platform = typeof navigator !== 'undefined' ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : ''
  return /mac/i.test(platform) ? '⌘⇧T' : 'Ctrl+Shift+T'
}

/** 开发模式：把当前账号 Token 复制到剪贴板；生产构建调用为空操作 */
export async function copyDevPocketToken(): Promise<void> {
  if (!import.meta.env.DEV)
    return
  try {
    const result = await window.mainAPI.devCopyPocketToken()
    if (result.ok)
      ElMessage.success('已复制当前账号 Token')
    else
      ElMessage.warning(result.reason || '复制 Token 失败')
  }
  catch (error) {
    ElMessage.error(`复制 Token 失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
