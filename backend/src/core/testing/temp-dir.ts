// Test-only helper for suites that need a scratch directory.
//
// The shape this replaces is `fs.mkdtempSync(path.join(os.tmpdir(), 'x-'))` with the cleanup left to
// whoever remembered it: 98 spec files create temp directories, 13 never remove one, 33 remove it
// inline at the end of a test body (which a failing assertion skips), and 52 use a hook. The
// directories that survive are what filled a developer machine with over 43000 entries.
//
// The registry is per test file (jest gives every file its own module registry) and is emptied by an
// `afterAll` registered when this module is first imported. `afterAll` rather than `afterEach`: a
// directory is routinely created in `beforeAll` and shared by the whole file, and removing it
// between tests would break exactly those suites. A test that needs a fresh directory per case
// calls `tempDir()` per case; it is then removed at the end of the file, which costs disk for the
// duration of the run only.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const registry = new Set<string>()

/** Creates a directory under `os.tmpdir()` and schedules its removal after the last test of the file. */
export function tempDir(prefix = 'workbench-'): string {
  // realpath: on macOS os.tmpdir() is a symlink, and a path compared against what `git rev-parse
  // --show-toplevel` reports differs by that symlink otherwise.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  registry.add(dir)
  return dir
}

/** Removes every directory handed out so far. Idempotent; also what the `afterAll` calls. */
export function removeTempDirs(): void {
  for (const dir of registry) {
    // maxRetries: Windows holds a directory open for a moment after the process using it exits.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  registry.clear()
}

/** Directories still registered; for the helper's own spec. */
export function pendingTempDirs(): readonly string[] {
  return [...registry]
}

// Registered at import time, which is while jest collects the file's tests, so it belongs to the
// file's root block. Guarded for a non-jest import (a script reusing the helper), where there is no
// hook to register and the caller owns `removeTempDirs()`.
if (typeof afterAll === 'function') {
  afterAll(removeTempDirs)
}
