import type { PocketRoomAlertMember, PocketRoomAlerts } from '@preload/ipc-contract'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { pocketAccountKey, pocketAuthErrorMessage, pocketAuthState } from '@renderer/stores/pocket-auth'
import { setRoomAlerts, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { ElMessage } from 'element-plus'
import { computed, reactive, ref, shallowRef, watch } from 'vue'

const nameCollator = new Intl.Collator('zh-CN', { numeric: true })

/** 每次打开固定成员名单。勾选状态跟随主进程广播，取消最后一项后仍能在原行恢复。 */
export function useRoomAlertManager() {
  const { roomAlerts } = usePocketUnreadStore()
  const { findMemberByUserId } = useMemberDirectoryStore()
  const account = computed(() => pocketAccountKey(pocketAuthState.value))
  const visible = ref(false)
  const loading = ref(false)
  const members = shallowRef<PocketRoomAlertMember[]>([])
  const saving = reactive(new Set<number>())

  watch(account, () => {
    visible.value = false
    members.value = []
  }, { flush: 'sync' })

  async function open() {
    if (loading.value)
      return
    const key = account.value
    loading.value = true
    try {
      const list = await window.mainAPI.pocketRoomAlertMembers()
      if (key !== account.value)
        return
      // 主进程只持久化提醒与 userId；昵称从本地成员名录补齐，查不到时保留可操作的占位名。
      const named = await Promise.all(list.map(async (member) => {
        const detail = await findMemberByUserId(member.userId).catch(() => null)
        return {
          ...member,
          name: detail?.realName || detail?.nickname || member.name || `成员 ${member.userId}`,
        }
      }))
      if (key !== account.value)
        return
      members.value = named.sort((a, b) => nameCollator.compare(a.name, b.name))
      visible.value = true
    }
    catch {
      if (key === account.value)
        ElMessage.error('读取消息通知设置失败')
    }
    finally {
      loading.value = false
    }
  }

  function smallLocked(member: PocketRoomAlertMember) {
    return !member.smallUnlocked && !roomAlerts.value[member.userId]?.small
  }

  async function toggle(member: PocketRoomAlertMember, kind: keyof PocketRoomAlerts) {
    const { userId } = member
    if (!visible.value || saving.has(userId))
      return
    const prefs = roomAlerts.value[userId] ?? { room: false, live: false }
    if (kind === 'small' && smallLocked(member))
      return
    const key = account.value
    saving.add(userId)
    try {
      await setRoomAlerts(key, userId, { ...prefs, [kind]: !prefs[kind] })
    }
    catch (error) {
      if (key === account.value)
        ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      saving.delete(userId)
    }
  }

  return { visible, loading, members, roomAlerts, saving, smallLocked, open, toggle }
}
