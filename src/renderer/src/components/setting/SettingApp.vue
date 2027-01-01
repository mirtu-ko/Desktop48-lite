<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 无自动更新：use-updater、更新说明预览、下载进度全部移除，版本行是静态 Releases 入口。
 * - 无缓存占用统计与清理（Tauri 的 WebView 缓存口径与 Electron 不同，全量清理会连 localStorage 偏好一起清）。
 */
import { Close, Connection, Refresh } from '@element-plus/icons-vue'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { onMounted, ref } from 'vue'

/**
 * 应用组：版本与网络诊断。
 */

// 版本行：版本号由主进程提供，更新入口固定指向本项目 Releases
const appVersion = ref('')
const RELEASES_PAGE_URL = 'https://github.com/mirtu-ko/Desktop48-lite/releases'

function openReleasesPage() {
  trackEvent('update:open-releases')
  window.open(RELEASES_PAGE_URL, '_blank', 'noopener')
}

onMounted(() => {
  void window.mainAPI.getAppVersion().then((v) => {
    appVersion.value = v
  })
})

// ===== 网络诊断 =====
// 对核心服务域名逐一探测连通性（主进程对端 main/net/net-diagnose.ts）。
// 用于接口报错（如 HTTP 403）时让用户自助定位：不可达 / 被拒 / 服务端异常一目了然。

const diagnosing = ref(false)
const diagnoseResults = ref<Array<{ label: string, url: string, status: number | null, ms: number, error?: string, detail?: string }>>([])
/** 诊断结果弹窗：点击即打开，先给等待态，出结果后原地替换 */
const diagnoseDialogVisible = ref(false)

/** 发起诊断：结果整体替换而非追加，重复点击看到的是最新一轮 */
async function handleDiagnose() {
  if (diagnosing.value)
    return
  diagnoseDialogVisible.value = true
  diagnosing.value = true
  try {
    diagnoseResults.value = await window.mainAPI.netDiagnose()
  }
  catch (e: any) {
    ElMessage.error(`网络诊断失败：${e?.message || '未知错误'}`)
  }
  finally {
    diagnosing.value = false
  }
}

/** 单条结果的结论徽标：按状态码分段给出结论与语义色 */
function diagnoseVerdict(item: typeof diagnoseResults.value[number]): { label: string, type: 'success' | 'warning' | 'danger' | 'info' } {
  if (item.status === null)
    return { label: '不可达', type: 'danger' }
  if (item.status < 400)
    return { label: '正常', type: 'success' }
  if (item.status === 403)
    return { label: '拒绝访问', type: 'danger' }
  if (item.status < 500)
    return { label: `HTTP ${item.status}`, type: 'warning' }
  return { label: `HTTP ${item.status}`, type: 'danger' }
}

/** 单条结果的补充说明：解释这个状态码对排查意味着什么 */
function diagnoseNote(item: typeof diagnoseResults.value[number]): string {
  if (item.status === null)
    return item.error || '连接失败'
  if (item.status === 403)
    return '服务端可达但拒绝访问：对比各身份行可区分地区策略与客户端身份限制'
  if (item.status >= 400 && item.status < 500)
    return '服务端可达（该状态码是探测路径的响应，不影响业务接口）'
  if (item.status >= 500)
    return '服务端异常，非本机网络问题'
  return ''
}

/** 复制诊断结果：随应用版本一起输出，方便用户直接粘贴反馈 */
async function handleCopyDiagnose() {
  const lines = diagnoseResults.value.map((item) => {
    const verdict = diagnoseVerdict(item)
    const status = item.status === null ? '无响应' : `HTTP ${item.status}`
    const note = diagnoseNote(item)
    // detail 可能是 4xx/5xx 的响应体摘要，也可能是多来源目标的主备说明，不额外加前缀
    return `${item.label}（${item.url}）: ${status} · ${item.ms}ms · ${verdict.label}${note ? ` · ${note}` : ''}${item.error ? ` · ${item.error}` : ''}${item.detail ? ` · ${item.detail}` : ''}`
  })
  const text = [
    `应用版本: ${appVersion.value}`,
    `诊断时间: ${new Date().toLocaleString()}`,
    ...lines,
  ].join('\n')
  await navigator.clipboard.writeText(text)
  ElMessage({ message: '诊断结果已复制，可粘贴发给开发者', type: 'success' })
}
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="app">
    应用
  </h2>
  <section id="setting-update" class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-albums)' }"
      >
        <el-icon><Refresh /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          版本
          <span v-if="appVersion" class="row-version">v{{ appVersion }}</span>
        </div>
        <div class="row-desc">
          点击打开 GitHub Releases 页面，下载最新安装包覆盖安装即可
        </div>
      </div>
      <div class="row-actions">
        <el-button
          type="primary"
          @click="openReleasesPage"
        >
          下载更新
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
        <el-icon><Connection /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          网络诊断
        </div>
        <div class="row-desc">
          检测核心服务域名与口袋客户端身份的连通情况；接口报错（如 HTTP 403）时可能影响使用
        </div>
      </div>
      <div class="row-actions">
        <el-button
          v-if="diagnoseResults.length"
          :disabled="diagnosing"
          @click="diagnoseDialogVisible = true"
        >
          查看结果
        </el-button>
        <el-button
          type="primary"
          :loading="diagnosing"
          @click="handleDiagnose"
        >
          开始诊断
        </el-button>
      </div>
    </div>
  </section>

  <el-dialog
    v-model="diagnoseDialogVisible"
    title="网络诊断结果"
    class="detail-card-dialog detail-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="icon-tile" :style="{ '--tile-color': 'var(--color-shows)' }">
            <el-icon :size="16"><Connection /></el-icon>
          </span>
          <span class="detail-pane-title">网络诊断结果</span>
          <span v-if="diagnoseResults.length" class="detail-pane-sub">
            {{ diagnoseResults.length }} 个目标
          </span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <p v-if="diagnosing" class="detail-dialog-state" role="status">
            正在检测核心服务域名与口袋客户端身份…
          </p>
          <template v-else-if="diagnoseResults.length">
            <p class="diagnose-summary">
              结果仅供参考：HTTP 403 表示服务端可达但拒绝访问，需结合各身份行区分地区策略与客户端限制。
            </p>
            <div class="diagnose-grid">
              <div
                v-for="item in diagnoseResults"
                :key="`${item.label}|${item.url}`"
                class="diagnose-item"
              >
                <div class="diagnose-head">
                  <span class="diagnose-label">{{ item.label }}</span>
                  <el-tag
                    size="small"
                    :type="diagnoseVerdict(item).type"
                  >
                    {{ diagnoseVerdict(item).label }}
                  </el-tag>
                </div>
                <div class="diagnose-detail">
                  {{ item.status === null ? '无响应' : `HTTP ${item.status}` }} · {{ item.ms }}ms
                  <span
                    v-if="diagnoseNote(item)"
                    class="diagnose-note"
                  >{{ diagnoseNote(item) }}</span>
                  <span
                    v-if="item.detail"
                    class="diagnose-note diagnose-note--body"
                  >{{ item.detail }}</span>
                </div>
              </div>
            </div>
          </template>
          <p v-else class="detail-dialog-note">
            诊断未返回结果，请点击「重新诊断」重试
          </p>
        </div>

        <div class="detail-dialog-actions is-split">
          <el-button
            :disabled="!diagnoseResults.length || diagnosing"
            @click="handleCopyDiagnose"
          >
            复制结果
          </el-button>
          <div class="detail-dialog-actions-group">
            <el-button
              :disabled="diagnosing"
              @click="handleDiagnose"
            >
              重新诊断
            </el-button>
            <el-button
              type="primary"
              @click="diagnoseDialogVisible = false"
            >
              关闭
            </el-button>
          </div>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="diagnoseDialogVisible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
.diagnose-summary {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

/* 诊断结果网格：两列，单格 = 名称 + 徽标 / 状态摘要 + 说明；窄窗自动降为单列 */
.diagnose-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 8px 12px;
}

.diagnose-item {
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-extra-light);
  border-radius: var(--radius-md);
}

.diagnose-item .diagnose-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.diagnose-item .diagnose-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.diagnose-item .diagnose-detail {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.diagnose-item .diagnose-note {
  display: block;
}

/* 4xx/5xx 响应体摘要：比说明再低一档颜色，长串允许任意折行 */
.diagnose-item .diagnose-note--body {
  margin-top: 2px;
  color: var(--el-text-color-placeholder);
  word-break: break-all;
}

/* 弹窗头部图标磁贴已改到 .detail-pane-head，旧骨架不再使用 */
</style>
