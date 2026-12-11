import { createApp } from 'vue'
import { installElement } from '@renderer/plugins/element-plus'
import { installDensitySignal } from '@renderer/utils/apply-density'
import App from './App.vue'
import './renderer/src/assets/css/app.scss'
import './styles.css'
import { router } from './router'

/** 主窗启动（播放窗走 `src/bootstrap-float.ts`，两边不共享入口）。 */
export function start(): void {
  installDensitySignal()

  const app = createApp(App)
  app.use(router)
  installElement(app)
  app.mount('#app')
}
