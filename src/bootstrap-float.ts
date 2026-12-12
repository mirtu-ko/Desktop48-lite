/** 独立播放窗启动：只挂播放器根组件，不装 router、不挂 `App.vue`（避免主窗副作用与主窗代码）。 */
import { createApp } from 'vue'
import { FLOAT_WINDOW_HASH_PATH } from '@common/float-window'
import { installFloatElement } from '@renderer/plugins/element-plus-float'
import { installDensitySignal } from '@renderer/utils/apply-density'
import { trackPage } from '@renderer/utils/umami'
import FloatPlayer from './components/floats/FloatPlayer.vue'
import './renderer/src/assets/css/app.scss'
import './styles.css'
import { installTasks } from '@renderer/stores/tasks'

export function startFloat(): void {
  installDensitySignal()
  // 任务镜像：浮窗是独立 webview，不装就收不到 Started / End，按钮永远显示「未在运行」。
  installTasks({ silent: true })
  const app = createApp(FloatPlayer)
  installFloatElement(app)
  app.mount('#app')
  trackPage(FLOAT_WINDOW_HASH_PATH)
}
