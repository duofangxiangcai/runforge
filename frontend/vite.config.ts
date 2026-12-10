import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// The commit shown at the bottom of the Settings page. The image build has no `.git` and takes no
// build args, so the pipeline writes `commit.txt` into the build context (build-image:frontend);
// locally it falls back to git. Vite reads `VITE_*` from process.env, so setting it here is enough.
function readCommit(): string {
  try {
    return readFileSync(new URL('./commit.txt', import.meta.url), 'utf8').trim()
  } catch {
    try {
      return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim()
    } catch {
      return ''
    }
  }
}
process.env.VITE_COMMIT_SHA ||= readCommit()

// Development defaults: frontend 5173, backend 3001. Both can be overridden by env.
const devPort = Number(process.env.FRONTEND_PORT ?? 5173) || 5173
const apiTarget = process.env.UI_API_TARGET ?? 'http://localhost:3001'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },

  build: {
    rollupOptions: {
      output: {
        // Stable vendor chunks: an app-only release no longer invalidates the framework code.
        manualChunks(id) {
          const pkg = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1]
          if (!pkg) return undefined
          if (pkg === 'element-plus' || pkg === '@element-plus/icons-vue') return 'vendor-element'
          if (
            ['vue', 'vue-router', 'pinia', 'vue-i18n'].includes(pkg) ||
            pkg.startsWith('@vue/') ||
            pkg.startsWith('@intlify/')
          )
            return 'vendor-vue'
          return undefined
        },
      },
    },
  },

  server: {
    host: true,
    port: devPort,
    open: true,
    proxy: {
      // Forward API calls to the NestJS backend during development. `ws: true` also proxies the
      // WebSocket upgrade for the terminal PTY stream (`/api/terminal/stream`).
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },

  // `vite preview` serves the built app for the UI suite (e2e/visual). It proxies /api only while a HAR
  // is being recorded; replay runs answer every /api request from the HAR and never reach a backend.
  preview: {
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
})
