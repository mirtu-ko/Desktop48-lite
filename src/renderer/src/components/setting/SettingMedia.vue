<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 无 topmostSupported / ensureTopmostSupport：lite 不做 Linux 置顶能力探测。
 */
import type { BilibiliCookieStatus, BilibiliCookieValidation } from '@preload/ipc-contract'
import type { useAppConfig } from '@renderer/composables/use-app-config'
import { BILIBILI_GLYPH } from '@renderer/data/setting-links'
import { Folder, Position, VideoPlay } from '@element-plus/icons-vue'
import { floatTopmost, setFloatTopmost } from '@renderer/stores/float-topmost'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'

/**
 * 播放与文件组：下载目录、公演直播源、B 站 Cookie、置顶策略。
 * 状态都在外部 composable / store，本组件只做模板接线与提示。
 * ⚠️ composable 返回普通对象、内部 ref 不会自动解包，需解构到 setup 顶层。
 */
const props = defineProps<{
  appConfig: ReturnType<typeof useAppConfig>
}>()

const {
  downloadDirectory,
  setDownloadDirectory,
  openDownloadDirectory,
  showLiveSource,
  setShowLiveSource,
} = props.appConfig

/** 单选组的事件是宽联合类型，这里收窄成三个合法取值再落盘，其余值忽略 */
async function onPickFloatTopmost(value: string | number | boolean | undefined) {
  if (value !== 'always' && value !== 'playing' && value !== 'never')
    return
  await setFloatTopmost(value)
  // 值本身是低基数枚举（always / playing / never），直接带上比只记「改过」有用得多；
  // 写盘失败时 store 会回滚到旧值，故以最终生效值判定成败
  trackEvent('setting:change', {
    key: 'floatTopmost',
    value,
    result: floatTopmost.value === value ? 'ok' : 'fail',
  })
}


/** 公演直播源：pocket / bilibili，写盘失败由 composable 回滚并提示 */
async function onPickShowLiveSource(value: string | number | boolean | undefined) {
  if (value !== 'pocket' && value !== 'bilibili')
    return
  try {
    await setShowLiveSource(value)
  }
  catch {
    ElMessage.error('保存公演直播源设置失败，请重试')
  }
}

// ── B 站 Cookie：只显示脱敏状态；输入内容不落日志、不回显 ────────
const cookieStatus = ref<BilibiliCookieStatus | null>(null)
const cookieInput = ref('')
const savingCookie = ref(false)
const clearingCookie = ref(false)
const loggingIn = ref(false)
const validatingCookie = ref(false)
const cookieValidation = ref<BilibiliCookieValidation | null>(null)
let validationSeq = 0

function invalidateCookieValidation() {
  validationSeq++
  validatingCookie.value = false
  cookieValidation.value = null
}
const cookieStatusLabel = computed(() => {
  if (!cookieStatus.value)
    return '读取中…'
  if (!cookieStatus.value.configured)
    return '未保存'
  if (cookieStatus.value.encrypted)
    return '已保存（系统安全存储加密）'
  return '已保存（系统安全存储不可用，明文保存）'
})
const cookieStatusClass = computed(() => {
  if (!cookieStatus.value)
    return 'is-checking'
  if (!cookieStatus.value.configured)
    return 'is-broken'
  return cookieStatus.value.encrypted ? 'is-ready' : 'is-warning'
})

async function validateCookie() {
  const seq = ++validationSeq
  validatingCookie.value = true
  try {
    const result = await window.mainAPI.validateBilibiliCookie()
    if (seq !== validationSeq)
      return
    cookieValidation.value = result
    trackEvent('setting:change', {
      key: 'bilibiliCookie',
      result: result.state === 'valid' ? 'verify-ok' : 'verify-fail',
    })
  }
  catch (error) {
    if (seq !== validationSeq)
      return
    cookieValidation.value = {
      state: 'error',
      message: error instanceof Error ? error.message : '验证 B 站 Cookie 失败',
    }
  }
  finally {
    if (seq === validationSeq)
      validatingCookie.value = false
  }
}

async function refreshCookieStatus() {
  try {
    cookieStatus.value = await window.mainAPI.getBilibiliCookieStatus()
    if (cookieStatus.value.configured)
      void validateCookie()
  }
  catch (error) {
    console.error('读取 B 站 Cookie 状态失败:', error)
  }
}

async function saveBilibiliCookie() {
  const value = cookieInput.value.trim()
  if (!value) {
    ElMessage.warning('请先粘贴 B 站 Cookie')
    return
  }
  savingCookie.value = true
  try {
    cookieStatus.value = await window.mainAPI.saveBilibiliCookie(value)
    cookieInput.value = ''
    invalidateCookieValidation()
    ElMessage({ message: 'B 站 Cookie 已保存', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'ok' })
    void validateCookie()
  }
  catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存 B 站 Cookie 失败')
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'fail' })
  }
  finally {
    savingCookie.value = false
  }
}

async function loginBilibiliCookie() {
  loggingIn.value = true
  try {
    const status = await window.mainAPI.openBilibiliCookieLogin()
    if (!status) {
      trackEvent('setting:change', { key: 'bilibiliCookie', result: 'canceled' })
      return
    }
    cookieStatus.value = status
    invalidateCookieValidation()
    ElMessage({ message: 'B 站登录成功，Cookie 已保存', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'login-ok' })
    void validateCookie()
  }
  catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '打开 B 站登录窗口失败')
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'login-fail' })
  }
  finally {
    loggingIn.value = false
  }
}

async function clearBilibiliCookie() {
  clearingCookie.value = true
  try {
    cookieStatus.value = await window.mainAPI.clearBilibiliCookie()
    invalidateCookieValidation()
    ElMessage({ message: 'B 站 Cookie 已清除', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'cleared' })
  }
  catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '清除 B 站 Cookie 失败')
  }
  finally {
    clearingCookie.value = false
  }
}

onMounted(() => {
  void refreshCookieStatus()
})
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="media">
    播放与文件
  </h2>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-downloads)' }"
      >
        <el-icon><Folder /></el-icon>
      </span>
      <div class="row-text">
        <div class="row-title">
          默认下载目录
        </div>
        <div class="row-desc">
          回放与录制文件的保存位置
        </div>
      </div>
      <el-input
        :model-value="downloadDirectory"
        class="row-control"
        readonly
        placeholder="点击输入框选择目录"
        @click="setDownloadDirectory"
      />
      <div class="row-actions">
        <el-button
          :disabled="!downloadDirectory"
          @click="openDownloadDirectory"
        >
          打开目录
        </el-button>
        <el-button
          type="primary"
          @click="setDownloadDirectory"
        >
          选择
        </el-button>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-shows)' }"
      >
        <el-icon><VideoPlay /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          公演直播源
        </div>
        <div class="row-desc">
          优先使用 B 站官方直播间直播流；匹配不到或解析失败时自动回落 48 官方流
        </div>
      </div>
      <div class="source-actions">
        <el-radio-group
          :model-value="showLiveSource"
          @update:model-value="onPickShowLiveSource"
        >
          <el-radio-button value="pocket">
            48 官方
          </el-radio-button>
          <el-radio-button value="bilibili">
            B 站优先
          </el-radio-button>
        </el-radio-group>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': '#00a1d6' }"
      >
        <svg class="bili-glyph" viewBox="0 0 512 512" aria-hidden="true">
          <path :d="BILIBILI_GLYPH" />
        </svg>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          B 站登录 Cookie
        </div>
        <div class="row-desc">
          用于 B 站直播源解析与更高画质；仅保存在本机
        </div>
      </div>
      <el-input
        v-model="cookieInput"
        class="row-control cookie-input"
        type="password"
        show-password
        placeholder="粘贴 B 站 Cookie（需包含 SESSDATA）"
        autocomplete="off"
      />
      <div class="row-actions">
        <el-button
          :loading="loggingIn"
          @click="loginBilibiliCookie"
        >
          登录 B 站
        </el-button>
        <el-button
          :disabled="!cookieStatus?.configured"
          :loading="clearingCookie"
          @click="clearBilibiliCookie"
        >
          清除
        </el-button>
        <el-button
          type="primary"
          :loading="savingCookie"
          @click="saveBilibiliCookie"
        >
          保存
        </el-button>
      </div>
    </div>
    <div class="row-body">
      <div class="cookie-body-head">
        <div
          class="cookie-state"
          :class="cookieStatusClass"
        >
          <span class="state-dot" />
          <span class="state-label">{{ cookieStatusLabel }}</span>
          <span
            v-if="cookieValidation"
            class="cookie-validation"
            :class="`is-${cookieValidation.state}`"
          >{{ cookieValidation.state === 'valid' && cookieValidation.userName ? `已验证：${cookieValidation.userName}` : cookieValidation.message }}</span>
        </div>
        <el-button
          text
          size="small"
          :disabled="!cookieStatus?.configured"
          :loading="validatingCookie"
          @click="validateCookie"
        >
          验证有效性
        </el-button>
      </div>
      <p class="cookie-hint">
        推荐点击「登录 B 站」，在弹出窗口扫码登录后自动保存。也可手动粘贴：浏览器登录 live.bilibili.com 后按 F12 → Network → 刷新页面 → 点任一 live.bilibili.com 请求，在 Request Headers 里复制完整的 <code>Cookie:</code> 一行（或到 Application → Cookies 复制；需包含<code>SESSDATA</code>）。Cookie 仅在本机请求 B 站接口时携带。
      </p>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-shows)' }"
      >
        <el-icon><Position /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          播放窗置顶
        </div>
        <div class="row-desc">
          播放窗与其他窗口的前后层级；标题栏的图钉可单独调整当前窗
        </div>
      </div>
      <div class="topmost-actions">
        <el-radio-group
          :model-value="floatTopmost"
          @update:model-value="onPickFloatTopmost"
        >
          <el-radio-button value="always">
            始终置顶
          </el-radio-button>
          <el-radio-button value="playing">
            仅播放时
          </el-radio-button>
          <el-radio-button value="never">
            从不置顶
          </el-radio-button>
        </el-radio-group>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
/* Cookie 状态行：圆点 + 结论 + 原因，验证结果作为补充文字接在状态后 */
.cookie-state {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--el-text-color-regular);
}

.cookie-state .state-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--el-text-color-placeholder);
}

.cookie-state.is-ready .state-dot {
  background: var(--el-color-success);
}

.cookie-state.is-broken .state-dot {
  background: var(--el-color-danger);
}

.cookie-state.is-warning .state-dot {
  background: var(--el-color-warning);
}

.cookie-state.is-checking .state-dot {
  background: var(--el-text-color-placeholder);
}

.cookie-body-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cookie-body-head .cookie-state {
  flex: 1;
  min-width: 0;
}

.cookie-validation {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.cookie-validation.is-valid {
  color: var(--el-color-success);
}

.cookie-validation.is-invalid {
  color: var(--el-color-danger);
}

.cookie-validation.is-error {
  color: var(--el-color-warning);
}

.source-actions {
  flex-shrink: 0;
  margin-left: auto;
  display: flex;
}

.cookie-input {
  cursor: text !important;
}

.cookie-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.cookie-hint code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  font-family: var(--font-mono, monospace);
}

.bili-glyph {
  width: 24px;
  height: 24px;
  fill: #fff;
  filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.28));
}

/* 置顶不可用时的说明：单选组仍可改（换到普通发行版会生效），但必须说清在本机不生效 */
.topmost-unsupported {
  display: block;
  margin-top: 4px;
  color: var(--el-color-warning);
}
</style>
