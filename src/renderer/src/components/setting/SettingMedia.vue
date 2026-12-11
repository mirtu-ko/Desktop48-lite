<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 无 topmostSupported / ensureTopmostSupport：lite 不做 Linux 置顶能力探测。
 */
import type { useAppConfig } from '@renderer/composables/use-app-config'
import { Folder, Position } from '@element-plus/icons-vue'
import { floatTopmost, setFloatTopmost } from '@renderer/stores/float-topmost'
import { trackEvent } from '@renderer/utils/umami'

/**
 * 播放与文件组：下载目录、置顶策略。
 * 状态都在外部 composable / store，本组件只做模板接线与提示。
 * ⚠️ composable 返回普通对象、内部 ref 不会自动解包，需解构到 setup 顶层。
 */
const props = defineProps<{
  appConfig: ReturnType<typeof useAppConfig>
}>()

const { downloadDirectory, setDownloadDirectory, openDownloadDirectory } = props.appConfig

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
/* 置顶不可用时的说明：单选组仍可改（换到普通发行版会生效），但必须说清在本机不生效 */
.topmost-unsupported {
  display: block;
  margin-top: 4px;
  color: var(--el-color-warning);
}
</style>
