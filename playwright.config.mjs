import { defineConfig } from '@playwright/test'

// Windows may reserve the default port for virtual networking.
const port = Number(process.env.AAPHONE_TEST_PORT || 1421)
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: 'tests',
  testMatch: '**/*.spec.mjs',
  use: {
    baseURL,
    channel: process.env.AAPHONE_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
    viewport: { width: 1260, height: 830 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `npm run build && vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
})
