<script setup lang="ts">
// 口袋「房间」页路由入口：薄壳登录守卫。
// 未登录时只展示 LoginGate，不实例化 usePocketRooms() 及消息轮询 / QChat 订阅；
// 登录确认后再挂载 AuthenticatedRoomsPane。
import { ChatDotRound, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import AuthenticatedRoomsPane from '@renderer/components/rooms/AuthenticatedRoomsPane.vue'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import { pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

const router = useRouter()
const loggedIn = computed(() => pocketAuthState.value.loggedIn)
const authReady = ref(pocketAuthState.value.loggedIn)

const roomGatePoints = [
  { icon: StarFilled, label: '关注同步' },
  { icon: ChatDotRound, label: '房间消息' },
  { icon: VideoCamera, label: '直播回放' },
]

onMounted(async () => {
  await refreshPocketAuthState()
  authReady.value = true
})
</script>

<template>
  <AuthenticatedRoomsPane v-if="authReady && loggedIn" />

  <div v-else-if="authReady" class="page-root rooms-gate-shell">
    <LoginGate
      color="var(--color-rooms)"
      :icon="ChatDotRound"
      title="登录后查看关注房间"
      description="房间列表来自口袋48账号的关注成员，登录后可查看 TA 们房间里的消息（文字 / 图片 / 语音 / 回复等）。"
      :points="roomGatePoints"
      action-label="去设置页登录"
      @login="router.push('/setting')"
    />
  </div>

  <div v-else class="page-root rooms-gate-shell rooms-gate-loading" role="status">
    <el-icon class="is-loading" :size="22">
      <Refresh />
    </el-icon>
  </div>
</template>

<style scoped lang="scss">
.rooms-gate-shell {
  display: flex;
  flex: 1;
  min-height: 0;
}

.rooms-gate-loading {
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-secondary);
}
</style>
