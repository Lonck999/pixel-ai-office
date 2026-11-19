import { fileURLToPath, URL } from 'node:url'

import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // 設定從專案根目錄的 .env 讀（只取 PAO_ 開頭），環境變數優先。
  // PAO_WEB_NO_DOTENV=1：完全不讀 .env（測試、建置、驗證時不碰放機密的檔案）
  const rootDir = fileURLToPath(new URL('..', import.meta.url))
  const skipDotenv = process.env.PAO_WEB_NO_DOTENV === '1'
  const env = { ...(skipDotenv ? {} : loadEnv(mode, rootDir, 'PAO_')), ...process.env }
  const apiTarget = env.PAO_API_TARGET || 'http://127.0.0.1:3170'
  // 預設 5180：避開使用者其他專案常用的 5173／5174／5179
  const port = Number(env.PAO_WEB_PORT || 5180)

  return {
    plugins: [vue(), vueDevTools()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      // 第一版只聽本機
      host: '127.0.0.1',
      port,
      strictPort: true,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: false },
      },
    },
    preview: {
      host: '127.0.0.1',
      port: port + 1,
      strictPort: true,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: false },
      },
    },
  }
})
