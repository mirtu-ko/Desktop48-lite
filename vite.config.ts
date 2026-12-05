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
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
})
