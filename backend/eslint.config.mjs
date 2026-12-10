import js from '@eslint/js'
import ts from 'typescript-eslint'
import globals from 'globals'

// Flat config for the NestJS backend (Node + TypeScript), mirroring the frontend's posture and the
// centralized lint stance in specification/coding-style/node.md.
//
// Type-aware (recommendedTypeChecked + projectService). The three promise rules are errors: an
// un-awaited promise in this backend is a lost error or a race (a Run write that lands after the
// caller moved on). The rest of the type-checked set is a warning for now, so the existing tree
// lints clean on errors while the warnings stay visible (`npm run lint:check`).
const typeCheckedAsWarn = Object.fromEntries(
  ts.configs.recommendedTypeChecked
    .flatMap((c) => Object.entries(c.rules ?? {}))
    .filter(([name, level]) => name.startsWith('@typescript-eslint/') && level !== 'off' && level !== 0)
    .map(([name]) => [name, 'warn']),
)

export default ts.config(
  // `coverage/` holds the generated lcov HTML report, whose scripts an ad-hoc `eslint .` would lint.
  // jest.config.js is CommonJS (`module.exports`), which the ESM defaults here would misread.
  { ignores: ['dist/**', 'dist-runner/**', 'node_modules/**', 'coverage/**', 'jest.config.js'] },
  js.configs.recommended,
  ...ts.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
      parserOptions: { sourceType: 'module', projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      ...typeCheckedAsWarn,
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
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
  // Selfchecks, specs and scripts poke at untyped JSON and fakes on purpose.
  {
    files: ['**/*.selfcheck.ts', '**/*.spec.ts', 'scripts/**/*.ts', 'src/core/testing/**/*.ts', '**/__fixtures__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  { files: ['**/*.{js,mjs,cjs}'], ...ts.configs.disableTypeChecked },
)
