import { installElement } from '@renderer/plugins/element-plus'
import { installRemoteConfig, mediaConfig } from '@renderer/stores/remote-config'
import { installDensitySignal } from '@renderer/utils/apply-density'
import { trackEvent, trackPage } from '@renderer/utils/umami'
import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import './renderer/src/assets/css/app.scss'
import './styles.css'

/** 主窗启动（播放窗走 `src/bootstrap-float.ts`，两边不共享入口）。 */
export function start(): void {
  installDensitySignal()
  installRemoteConfig()

  const app = createApp(App)

  // 远程紧急开关关闭影音入口后，拦截后续进入；已经停留在影音页的情况由页面展示不可用占位
  router.beforeEach((to) => {
    const isAlbums = to.path === '/albums' || to.path.startsWith('/albums/')
    if (isAlbums && !mediaConfig.value.visible)
      return '/lives'
    return true
  })

  app.use(router)
  installElement(app)

  // afterEach 对首次导航同样触发
  router.afterEach((to, from) => trackPage(to.fullPath, from.fullPath))

  app.mount('#app')

  void window.mainAPI.getAppVersion().then(version => trackEvent('app:start', { version }))
}
