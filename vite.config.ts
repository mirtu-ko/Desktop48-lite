import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// 迁入的渲染层代码仍使用 Electron 工程里的别名；这里保持同名，
// 让文件可以原样落盘，改动只发生在进程边界（mainAPI 适配层）。
export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  resolve: {
    alias: {
      '@renderer': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
      '@common': fileURLToPath(new URL('./src/common', import.meta.url)),
      '@preload': fileURLToPath(new URL('./src/preload', import.meta.url)),
    },
  },
  // 构建体积：入口只留框架与业务代码，播放器按需分包；oxc 压缩比 esbuild 更彻底。
  build: {
    minify: 'oxc',
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/hls.js'))
            return 'vendor-hls'
          if (id.includes('node_modules/mpegts.js'))
            return 'vendor-mpegts'
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    // 开发态预转换首屏依赖链：Tauri 等端口就绪后还要编译/启动 Rust 侧，
    // 这段窗口里先把入口与首页模块暖好，减少 WebView 首次打开后的白屏等待。
    warmup: {
      clientFiles: [
        'src/main.ts',
        'src/mainAPI.ts',
        'src/bootstrap.ts',
        'src/router.ts',
        'src/App.vue',
        'src/renderer/src/pages/Lives.vue',
      ],
    },
    watch: {
      // 只监听前端源码：Rust 构建产物（target / apps / src-tauri）和打包产物
      // 动辄上万个文件，交给 chokidar 全量 crawl 会让 dev server 启动后的头几秒
      // 卡在文件监听上，首屏模块请求排队到 8~10 秒才返回。
      ignored: [
        '**/src-tauri/**',
        '**/target/**',
        '**/apps/**',
        '**/dist/**',
        '**/.tools/**',
        '**/.workbuddy/**',
        '**/.github/**',
        '**/docs/**',
        '**/test/**',
      ],
    },
  },
})
