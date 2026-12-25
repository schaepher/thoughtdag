import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiPort = process.env.PORT || env.PORT || '3001'
  const apiTarget = `http://127.0.0.1:${apiPort}`

  return {
    plugins: [react(), tailwindcss()],
    server: {
      // Public dev entry behind the nginx/tinyauth gateway.
      allowedHosts: ['dagdev.cxigua.top'],
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/oauth': { target: apiTarget, changeOrigin: true },
      },
    },
  }
})
