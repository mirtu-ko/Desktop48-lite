<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  room: BilibiliFollowedRoom
}>()

const coverFailed = ref(false)
const avatarFailed = ref(false)
const coverDataUrl = ref('')
const avatarDataUrl = ref('')
let coverSeq = 0
let avatarSeq = 0

/** 渲染层再兜底一次协议：B 站接口偶尔返回 http / 协议相对地址 */
function normalizeImageUrl(raw: string): string {
  const url = raw.trim()
  if (!url)
    return ''
  if (url.startsWith('//'))
    return `https:${url}`
  return url.replace(/^http:\/\//i, 'https://')
}

const coverSrc = computed(() => normalizeImageUrl(props.room.cover || props.room.face))
const avatarSrc = computed(() => normalizeImageUrl(props.room.face))
const coverDisplaySrc = computed(() => coverDataUrl.value || coverSrc.value)
const avatarDisplaySrc = computed(() => avatarDataUrl.value || avatarSrc.value)

// 列表刷新后同一房间可能是新的数据对象或图片换址，之前偶发失败的占位状态需要复位
watch(() => [props.room, coverSrc.value, avatarSrc.value], () => {
  coverSeq++
  avatarSeq++
  coverDataUrl.value = ''
  avatarDataUrl.value = ''
  coverFailed.value = false
  avatarFailed.value = false
})

// 直连 B 站图床 403 时走主进程代理（带 B 站站点 Referer）转 data URL，避开 WebView 来源被拒
async function loadCoverViaProxy() {
  if (!coverSrc.value)
    return
  const seq = ++coverSeq
  try {
    const data = await window.mainAPI.bilibiliImageDataUrl(coverSrc.value)
    if (seq !== coverSeq || !data)
      return
    coverDataUrl.value = data
    coverFailed.value = false
  }
  catch {
    if (seq === coverSeq)
      coverFailed.value = true
  }
}

async function loadAvatarViaProxy() {
  if (!avatarSrc.value)
    return
  const seq = ++avatarSeq
  try {
    const data = await window.mainAPI.bilibiliImageDataUrl(avatarSrc.value)
    if (seq !== avatarSeq || !data)
      return
    avatarDataUrl.value = data
    avatarFailed.value = false
  }
  catch {
    if (seq === avatarSeq)
      avatarFailed.value = true
  }
}

function onCoverError() {
  coverFailed.value = true
  if (!coverDataUrl.value)
    void loadCoverViaProxy()
}

function onAvatarError() {
  avatarFailed.value = true
  if (!avatarDataUrl.value)
    void loadAvatarViaProxy()
}
const fallbackInitial = computed(() => (props.room.uname || props.room.title || 'B').slice(0, 1))

function formatOnline(num: number): string {
  if (!Number.isFinite(num) || num <= 0)
    return ''
  if (num >= 100_000_000)
    return `${(num / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`
  if (num >= 10_000)
    return `${(num / 10_000).toFixed(1).replace(/\.0$/, '')}万`
  return String(Math.floor(num))
}
</script>

<template>
  <div class="bili-card">
    <div class="bili-cover">
      <img
        v-if="coverDisplaySrc && !coverFailed"
        :src="coverDisplaySrc"
        :alt="room.title || room.uname"
        referrerpolicy="no-referrer"
        decoding="async"
        @error="onCoverError"
      >
      <div v-else class="bili-cover-fallback">
        {{ room.title || room.uname }}
      </div>
      <span class="bili-live-tag">直播中</span>
      <span v-if="formatOnline(room.online)" class="bili-online">
        {{ formatOnline(room.online) }}
      </span>
    </div>
    <div class="bili-info">
      <div class="bili-avatar">
        <img
          v-if="avatarDisplaySrc && !avatarFailed"
          :src="avatarDisplaySrc"
          :alt="room.uname"
          referrerpolicy="no-referrer"
          decoding="async"
          @error="onAvatarError"
        >
        <span v-else>{{ fallbackInitial }}</span>
      </div>
      <div class="bili-text">
        <h3 class="bili-title ellipsis">
          {{ room.title || room.uname }}
        </h3>
        <div class="bili-meta">
          <span class="bili-uname ellipsis">{{ room.uname }}</span>
          <span v-if="room.areaName" class="bili-area">{{ room.areaName }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bili-card {
  display: flex;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-md, 12px);
  background: var(--el-bg-color-overlay, var(--el-bg-color));
}

.bili-cover {
  position: relative;
  width: 100%;
  padding-top: 48%;
  overflow: hidden;
  background: linear-gradient(135deg, #e6f7fd 0%, #f4fbff 100%);
}

.bili-cover img {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.bili-cover-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px 16px;
  color: var(--el-text-color-secondary);
  font-size: 15px;
  line-height: 1.4;
  text-align: center;
  word-break: break-all;
}

.bili-live-tag {
  position: absolute;
  bottom: 10px;
  left: 10px;
  z-index: 1;
  padding: 3px 8px;
  border-radius: var(--radius-xs, 4px);
  background: #00a1d6;
  color: #fff;
  font-size: 12px;
  line-height: 1.2;
}

.bili-online {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 1;
  padding: 3px 8px;
  border-radius: var(--radius-xs, 4px);
  background: rgba(0, 0, 0, 70%);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  backdrop-filter: blur(4px);
}

.bili-info {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: var(--card-body-pad);
}

.bili-avatar {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  overflow: hidden;
  border-radius: 50%;
  background: #00a1d6;
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  line-height: 36px;
  text-align: center;
}

.bili-avatar img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.bili-text {
  flex: 1;
  min-width: 0;
}

.bili-title {
  margin: 0 0 4px;
  color: var(--el-text-color-primary);
  font-size: 15px;
  font-weight: 500;
}

.bili-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.bili-uname {
  min-width: 0;
}

.bili-area {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-xs, 4px);
  background: var(--el-fill-color-light);
}
</style>
