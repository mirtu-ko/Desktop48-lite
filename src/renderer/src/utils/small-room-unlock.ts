/**
 * 小房间暗号的解锁态（模块级单例，按 channelId → questionId 记「本进程已验过该题」）。
 *
 * 状态必须放模块作用域，不能挂在 usePocketRooms() 里：那份状态跟着 Rooms.vue 实例走，
 * 而 App.vue 捕获到渲染错误时会 pageLayerKey += 1 重建整棵 <KeepAlive>（页面自己刷新一下），
 * 实例重挂载 = 解锁表清零，用户刚输过的暗号白输。
 *
 * 只活到进程结束、刻意不落盘：与既定策略「重启应用后重新校验一次」一致，
 * 免得把门禁权限写进 userData。
 *
 * 换账号 / 退出必须 clearSmallRoomUnlocks()（唯一调用方 stores/pocket-auth.ts）：
 * channelId 跨账号稳定，留着等于把上一个账号的门禁权限直接交给新账号
 * ——小房间消息列表接口本身不带暗号，渲染层这道锁是正常链路的防线。
 * 同一频道换题后必须按新 questionId 重新验证。
 */
import { reactive } from 'vue'

/** 已验证的频道 → 题目 ID。必须 reactive：判定式 computed 靠 get()/has() 收集依赖。 */
const unlockedChannels = reactive(new Map<string, string>())

/** 该频道是否已解锁；传 questionId 时要求命中的正是当前题目，换题后自动失效。 */
export function isSmallRoomUnlocked(channelId: string, questionId?: string): boolean {
  return questionId === undefined ? unlockedChannels.has(channelId) : unlockedChannels.get(channelId) === questionId
}

/** 仅服务端答题通过后调用：记录频道与对应的题目 ID（缺省空串兼容旧调用）。 */
export function markSmallRoomUnlocked(channelId: string, questionId = ''): void {
  unlockedChannels.set(channelId, questionId)
}

/** 撤销单个频道的解锁态：服务端 403 / 权限拒绝时重新上锁 */
export function unmarkSmallRoomUnlocked(channelId: string): void {
  unlockedChannels.delete(channelId)
}

/** 作废全部解锁态：账号变化时由登录态 store 调用 */
export function clearSmallRoomUnlocks(): void {
  unlockedChannels.clear()
}
