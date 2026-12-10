/**
 * @vitest-environment node
 */
import { expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The half of the "a failure is collapsed into a legitimate empty value" family's property that
 * holds for code nobody has written yet.
 *
 * A `catch` whose whole body returns an empty collection is the defect in its purest form: what it
 * produces is bit-for-bit what a successful empty read produces. This sweep finds every one of them
 * under `frontend/src` and `frontend/tools` and compares against the committed list below, in the
 * shape `scripts/ratchets/trailer-sweep.js` uses against `ops/trailer-sweep/baseline.json` — the list may
 * shrink, never grow. Each entry states why it is still there.
 *
 * The backend counterpart runs inside `backend/src/core/read-outcome.spec.ts`, which also carries
 * the parametrised table of converted readers; the frontend table is in
 * `frontend/src/home/components/listRead.spec.ts`. This file lives under `tools/` rather than `src/`
 * only because `frontend/tsconfig.json` declares no node types for `src`.
 */
const COLLAPSING_CATCH =
  /catch\s*(?:\([^)]*\))?\s*\{\s*return\s*(?:\[\s*\]|\{\s*\}|undefined)\s*;?\s*\}/g

const KNOWN_COLLAPSING_CATCHES: Record<string, string> = {
  'src/kb/pluginKbs.ts':
    'A REAL instance of this defect: any error becomes an empty plugin-KB list, so the assistant ' +
    'dropdown shows "no plugin KBs registered" for a read that failed. Not converted with the rest ' +
    'of the family because its only caller is `src/stores/kb.ts`, which a concurrent branch owns.',
}

it('every `catch { return [] | {} | undefined }` under frontend/src and frontend/tools is a known one', () => {
  const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const found = new Set<string>()
  const walk = (dir: string): void => {
    for (const dirent of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const entry = dirent.name
      const full = join(dirent.parentPath, entry)
      if (
        relative(dir, full)
          .split(sep)
          .some((s) => ['node_modules', 'dist', 'coverage'].includes(s))
      )
        continue
      if (dirent.isFile() && /\.(ts|vue|mjs)$/.test(entry) && !/\.spec\.ts$/.test(entry)) {
        // Normalised here rather than at the comparison: `relative` yields the platform's own
        // separator, so on Windows this collected `src\kb\pluginKbs.ts` and never matched a table
        // whose keys are written with forward slashes. The keys stay the one readable spelling, and
        // the guard runs everywhere instead of being skipped on the platform it happened to break.
        if (COLLAPSING_CATCH.test(readFileSync(full, 'utf8')))
          found.add(relative(root, full).split(sep).join('/'))
        COLLAPSING_CATCH.lastIndex = 0
      }
    }
  }
  walk(join(root, 'src'))
  walk(join(root, 'tools'))
  expect([...found].sort()).toEqual(Object.keys(KNOWN_COLLAPSING_CATCHES).sort())
})
