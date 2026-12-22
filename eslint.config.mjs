import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import globals from 'globals'

export default tseslint.config(
  {
    ignores: [
      '.tools/**',
      'target/**',
      'android/**',
      'dist/**',
      'out/**',
      'src-tauri/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'remote/**/*.mjs', 'tests/**/*.spec.mjs'],
    languageOptions: { globals: globals.browser },
  },
  { files: ['**/*.mjs', 'tests/**/*.ts'], languageOptions: { globals: globals.node } },
)
