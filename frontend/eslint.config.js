import js from '@eslint/js'
import ts from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

// Flat config for Vue 3 + TypeScript.
export default ts.config(
  {
    ignores: [
      'dist/**',
      'dist-ui/**',
      'node_modules/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  {
    files: ['**/*.{ts,tsx,vue}'],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { parser: ts.parser },
    },
  },
  // `tools/` holds Node build scripts. eslint-plugin-vue 9 used to hand
  // browser globals to every file, which is the only reason `URL` and `structuredClone` resolved
  // there; v10 dropped that, so they get the Node globals they actually run with.
  {
    files: ['tools/**/*.{js,mjs}', 'e2e/**/*.{js,mjs}'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    rules: {
      'vue/multi-word-component-names': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
    },
  },
  // Must be LAST: turns off every ESLint formatting rule that conflicts with Prettier, so Prettier
  // is the single formatting authority (prettier ↔ eslint-plugin-vue no longer disagree).
  prettier,
)
