/**
 * 入口只做一件事：先把 `window.mainAPI` 装好，再加载应用（主窗或独立播放窗）。
 *
 * 迁入的渲染层模块（如 stores/pocket-auth.ts）在模块求值阶段就会访问
 * `window.mainAPI.pocketAuthExpired`，因此 App 及其依赖必须动态导入；
 * 静态 import 会被提升到 installMainAPI() 之前，导致启动即 TypeError。
 */
import { FLOAT_WINDOW_HASH_PATH } from '@common/float-window'
import { installMainAPI } from './mainAPI'

installMainAPI()

// 主窗与播放窗共用 index.html，靠 hash 分流。两条链必须分开动态 import：
// 合成一个 chunk 时，播放窗会连带下载解析主窗的 App / router / 25 个组件。
if (window.location.hash.slice(1).startsWith(FLOAT_WINDOW_HASH_PATH))
  void import('./bootstrap-float').then(({ startFloat }) => startFloat())
else
  void import('./bootstrap').then(({ start }) => start())
