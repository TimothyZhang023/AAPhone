import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests',
  testMatch: '**/*.spec.mjs',
  use: {
    baseURL: 'http://127.0.0.1:1421',
    channel: process.env.AAPHONE_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
    viewport: { width: 1260, height: 830 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run build && npm run preview',
    url: 'http://127.0.0.1:1421',
    reuseExistingServer: false,
  },
})
