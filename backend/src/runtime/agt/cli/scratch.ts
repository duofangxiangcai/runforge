import { chmod, mkdir, mkdtemp } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where every reviewer process's own directories live (its working directory and, on opencode, its
 * HOME / config home and data home): a root only the backend user can enter, OUTSIDE the shared temp
 * directory.
 *
 * Both reviewer CLIs look upwards from their working directory for configuration: opencode for
 * `.opencode` directories and the plugins in them, and the shared temp directory also holds other
 * work orders' bundles. Under it, `/tmp/.opencode/plugins` would be a place any local user could
 * plant a plugin for the reviewer to load. `OPENCODE_DISABLE_PROJECT_CONFIG` is what keeps it out on
 * the pinned opencode version (measured on 1.18.11), but an upstream report has the switch not
 * honoured on a later one, so the ancestors are made unplantable as well: the default root sits
 * under the backend user's HOME (`~/.cache/aiwb-panel-reviewer`, mode 0700), whose ancestors are not
 * world-writable. `HARNESS_REVIEWER_SCRATCH_DIR` overrides it (tests).
 */
export const REVIEWER_SCRATCH_ENV = 'HARNESS_REVIEWER_SCRATCH_DIR'

const SCRATCH_DIR_MODE = 0o700

export function reviewerScratchRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env[REVIEWER_SCRATCH_ENV]?.trim() || join(homedir(), '.cache', 'aiwb-panel-reviewer')
}

/** The root, created owner-only if it is missing and narrowed to owner-only if it is not. */
export async function privateScratchRoot(): Promise<string> {
  const root = reviewerScratchRoot()
  await mkdir(root, { recursive: true, mode: SCRATCH_DIR_MODE })
  await chmod(root, SCRATCH_DIR_MODE)
  return root
}

/** A new, empty directory of one reviewer call's own under the root, named `<prefix>XXXXXX`. */
export async function reviewerScratchDir(prefix: string): Promise<string> {
  return mkdtemp(join(await privateScratchRoot(), prefix))
}
