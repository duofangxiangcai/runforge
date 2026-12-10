import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// Vitest config — mirrors the app's `@` alias and Vue plugin so unit tests resolve the same modules.
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  // The contract cross-checks read backend sources (`../backend/src/...?raw`). Vite 7.3.7 applies
  // its file-serving allow-list to `?raw` as well, so without the repo root here those imports are
  // denied. Test-only: vite.config.ts, which the dev server uses, keeps the default.
  server: { fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] } },
  test: {
    environment: 'jsdom',
    setupFiles: ['src/test/setup.ts'],
    // Undo every `vi.stubGlobal` after each test, so a spec that forgets its own
    // `vi.unstubAllGlobals()` cannot leak a stubbed `fetch` (or any other global) into the next test.
    unstubGlobals: true,
    // JUnit XML alongside the coverage reports, so GitLab's test report names every failing spec.
    // The default reporter's output is the only other record, and the runner truncates a job log at
    // 4 MB: in pipeline 3379 the Vue resolver warnings filled it before the failures were printed.
    reporters: ['default', 'junit'],
    // In CI a spec's console output is printed only when the spec fails; a passing spec's Vue
    // warnings and logs are noise between the results (`CI=true` is set by GitLab).
    silent: process.env.CI === 'true' ? 'passed-only' : false,
    outputFile: { junit: './coverage/junit.xml' },
    // Vitest blanks every stylesheet import by default, and its check is on the extension alone, so
    // it hits `?raw` too: `import css from '@/styles/app.css?raw'` arrives as an empty
    // string rather than as the file. A `.vue` file's `?raw` is unaffected, which is why the style
    // contracts asserted on SFC sources never met this. A `?raw` import is a file read rather than a
    // stylesheet, so it is handed back to the spec unchanged; a plain `.css` import stays blanked,
    // and no rule is injected into jsdom by this line.
    css: { include: [/\.css\?raw/] },
    // `tools/` holds Node-side audit scripts; include their specs so they actually run.
    include: ['src/**/*.spec.ts', 'tools/**/*.spec.ts'],
    coverage: {
      // v8 instrumentation → lcov for Sonar (sonar.javascript.lcov.reportPaths), cobertura for the
      // the MR coverage widget, text for the CI log. Coverage is a guide, not the merge gate.
      provider: 'v8',
      reporter: ['text', 'lcov', 'cobertura'],
      reportsDirectory: './coverage',
      include: ['src/**/*.{ts,vue}'],
      // `src/test/` is test infrastructure (the shared setup file), not a page or a store: measuring
      // it as product code would let it move the new-code gate in either direction.
      exclude: ['src/**/*.spec.ts', 'src/test/**', 'src/main.ts', 'src/**/*.d.ts'],
    },
  },
})
