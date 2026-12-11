/**
 * 独立播放窗的 Element Plus 按需注册（与主窗的 `element-plus.ts` 分开）。
 *
 * 播放窗模板只用到轮播（`RadioStage.vue`），主窗那 23 个组件与样式一个都不进来。
 * 两清单会漂移，由 `test/float-element-plus.test.ts` 守（闭包里的 `<el-x>` 与这里双向差集）。
 */
import type { App } from 'vue'

import { ElCarousel, ElCarouselItem } from 'element-plus'

import 'element-plus/es/components/carousel/style/css'
import 'element-plus/es/components/carousel-item/style/css'

// `ElMessage` 是函数 API（任务镜像、禁言提示会弹），样式不引就是无样式一帧。
import 'element-plus/es/components/message/style/css'

/** 已注册组件，键名即组件名。 */
export const FLOAT_ELEMENT_COMPONENTS = {
  ElCarousel,
  ElCarouselItem,
}

/** 只给独立播放窗调用；主窗口继续用 `installElement`。 */
export function installFloatElement(app: App): void {
  Object.values(FLOAT_ELEMENT_COMPONENTS).forEach(component => app.use(component))
}
