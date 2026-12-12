import { createApp } from 'vue'
import { installElement } from '@renderer/plugins/element-plus'
import { installDensitySignal } from '@renderer/utils/apply-density'
import { trackEvent, trackPage } from '@renderer/utils/umami'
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

  // afterEach 对首次导航同样触发
  router.afterEach((to, from) => trackPage(to.fullPath, from.fullPath))

  app.mount('#app')

  void window.mainAPI.getAppVersion().then(version => trackEvent('app:start', { version }))
}
