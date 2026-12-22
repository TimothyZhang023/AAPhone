import { defineConfig } from 'vite'

// Repository-local SDKs, Rust output and signing keys must stay out of the web development server.
export default defineConfig({
  optimizeDeps: { entries: ['index.html'] },
  server: {
    watch: {
      ignored: [
        '**/.tools/**',
        '**/target/**',
        '**/android/**',
        '**/src-tauri/**',
        '**/out/**',
        '**/crates/**',
      ],
    },
    fs: {
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem,jks,keystore}',
        '**/.git/**',
        '**/.tools/**',
        '**/android/**',
        '**/src-tauri/**',
        '**/out/**',
        '**/target/**',
        '**/*.sqlite*',
        '**/*.exe',
      ],
    },
  },
})
