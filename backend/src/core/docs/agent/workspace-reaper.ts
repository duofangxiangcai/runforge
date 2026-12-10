import { lstat, readdir, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { WorkspacePathError } from './workspace-files'
import { errorMessage } from '../../util/error-message'
import { parsePositiveEnv } from '../../util/env-number'

// Reaping a workspace clone off the DIRECTORY rather than off a run.
//
// MEASURED on 2026-09-18 against the running deployment: thirty-six clones had accumulated under
// the operator's workspace root over eight days and nothing could remove them. The only thing that
// disposes a chain is `sweepRuns`, it reaches only a chain that a LIVE run names
// (`draft-lifecycle.ts`), and a run whose record is gone, or that never recorded a draft, leaves
// its clone behind for good. The disposal path is correct and incomplete: it is a lifecycle for
// runs, and the disk needs one that still holds when nothing remembers.
//
// So this pass asks the filesystem and nothing else. It reads the root, and every directory under
// it that is a chain workspace and has not been touched for longer than the configured age is
// removed, whether or not a run, a gate or this process remembers it.
//
// It covers the KB-WRITE LANE TOO, and that is not a side effect: `KB_WRITE_WORKSPACE_ROOT` is one
// directory for every chain this server opens (`git-workspace.ts`'s `config.root`, one
// subdirectory per chain), so a pass over the directory collects the clones of
// `POST /api/kb/write/chains` by the same rule as the agent's.

// HOW A DIRECTORY IS DECIDED NOT TO BE IN USE, and what was available to decide it better.
//
// The signal is RECENCY OF MODIFICATION, taken as the newest mtime anywhere in the tree rather than
// the top directory's own. A page write lands in a subdirectory (`workspace-files.ts` creates it)
// and git writes inside `.git/`, and neither of those updates the mtime of the directory above it.
// A top-level reading would therefore call a clone that is being written to right now untouched,
// which is the whole difference between a reaper and a deleter.
//
// The two things the code already knows were both considered, and neither is better here.
// `WriteGateService` holds a map of the workspaces THIS PROCESS has open, but a restart empties it
// while the directories survive, and the clones a restart leaves behind are exactly the population
// this exists to collect: the map would answer "nobody holds it" for every case that matters. The
// run store knows a run's last touch, but reaping off a run is the failure being fixed, and a
// Postgres store shared between two instances answers for runs whose clone another host holds
// (`doc-agent-api.module.ts` states that limit).
//
// What keeps a LIVE chain safe is therefore the AGE, and the age has to stay above the run TTL: a
// draft waiting to be authorized is untouched for as long as the person takes, and `sweepRuns` ends
// that wait at `DOC_AGENT_RUN_TTL_MS`. The default below is twice that variable's own default, the
// floor refuses a value small enough to collect a clone sitting between two model calls, and
// `DocAgentApiModule` warns when the two are configured the wrong way round.

// A chain id is a `randomUUID` in both draft stores (`draft-store.ts`, `pg-draft-store.ts`), and
// that shape is the gate on what may be deleted. The root is a path an operator hands us and we do
// not own what else is in it: one misconfiguration pointing it at an existing data directory would
// otherwise let an unsupervised hourly timer remove their material. The cost is a leak in the other
// direction, a clone under a name that is not a UUID is never collected, and that is the direction
// to fail in: a leak shows up as disk and is recoverable, a deleted directory is not.
export const CHAIN_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Milliseconds. TWO DAYS, which is twice `DEFAULT_RUN_TTL_MS`: the sweep ends an abandoned run at a
// day and disposes its clone there, so by the time this number is reached a clone that any run
// still names has already been collected by the path that knows about it. What is left at two days
// is what nothing remembers.
export const DEFAULT_WORKSPACE_MAX_AGE_MS = 48 * 60 * 60 * 1000

// And the floor under a configured value, one hour. `> 0` is not enough, for the reason
// `requirement.module.ts` gives about its own TTL: `'1e-9'` and `'.5'` are both positive numbers
// that parse into a sub-second age, and the next pass would then remove every clone on the host,
// live ones included. One hour is well above the ceiling of a single model call
// (`DEFAULT_MODEL_TIMEOUT_MS`, ten minutes), so a clone whose agent is merely thinking survives it.
export const MIN_WORKSPACE_MAX_AGE_MS = 60 * 60 * 1000

/**
 * The configured age in milliseconds, with anything unusable falling back to the default.
 *
 * Exported for direct unit testing, the way `runTtlMsOf` beside it is: the join between an
 * environment variable and the field it lands in is what a factory silently loses.
 */
export function workspaceMaxAgeMsOf(raw: string | undefined): number {
  return Math.max(parsePositiveEnv(raw, DEFAULT_WORKSPACE_MAX_AGE_MS), MIN_WORKSPACE_MAX_AGE_MS)
}

/**
 * The absolute directory one entry of the root names, or a refusal.
 *
 * TWO clauses, in this order, because they refuse different things and whoever reads the message
 * has to be able to tell which one spoke. Containment first: the name is resolved against the root
 * and compared against `base + sep`, never a bare `startsWith(base)`, so neither an absolute path
 * nor one that climbs out and back in under a sibling whose name merely begins the same can name a
 * directory this function hands to `rm`. The shape second: what survives containment still has to
 * look like a chain id before anything removes it.
 */
export function chainWorkspaceDir(root: string, name: string): string {
  const base = resolve(root)
  const full = resolve(base, name)
  if (!full.startsWith(base + sep)) {
    throw new WorkspacePathError(
      `workspace name ${JSON.stringify(name)} leaves the workspace root ${JSON.stringify(base)}`,
    )
  }
  if (!CHAIN_DIR_NAME.test(name)) {
    throw new WorkspacePathError(
      `workspace name ${JSON.stringify(name)} is not a chain id, so it is not this server's to ` +
        'remove; the root holds one directory per chain and a chain id is a UUID',
    )
  }
  return full
}

/**
 * The newest mtime among `dir`, its direct entries and git's activity markers (`.git/HEAD`,
 * `.git/index`), in milliseconds.
 *
 * It does NOT recurse: a clone holds tens of thousands of files and an hourly lstat of each is
 * wasted I/O. What it gives up is an in-place edit of a nested file that no git command followed
 * for the whole max age (above one model call by construction) AND did not go through
 * `NodeWorkspaceFiles`, whose write and remove stamp the root's mtime explicitly, so the docs
 * agent's own edits of nested pages are seen. Creating or replacing a file bumps its directory, a
 * direct entry here; `git add` / `commit` / `checkout` bump the two markers. A missing marker (no
 * commit yet) is skipped.
 *
 * A SYMLINK IS COUNTED AND NEVER FOLLOWED: `lstat` reads the link itself and `readdir` is only
 * called on `dir`, so a link planted in a clone cannot make this, or the removal that follows it,
 * leave the root. `rm` unlinks a link rather than its target for the same reason.
 *
 * It throws rather than returning what it managed to read. A directory that cannot be walked is one
 * whose age is unknown, and an unknown age must not be answered with an old one: the caller keeps
 * it and reports it instead.
 */
export async function newestMtimeMs(dir: string): Promise<number> {
  let newest = (await lstat(dir)).mtimeMs
  for (const entry of await readdir(dir)) {
    newest = Math.max(newest, (await lstat(join(dir, entry))).mtimeMs)
  }
  for (const marker of ['HEAD', 'index']) {
    const stats = await lstat(join(dir, '.git', marker)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (stats) newest = Math.max(newest, stats.mtimeMs)
  }
  return newest
}

export interface ReapOutcome {
  // The chain workspaces that were removed, by name, so a log line can say WHICH thirty clones
  // went and not only that thirty did.
  removed: string[]
  // Chain workspaces that were young enough to keep.
  kept: number
  // Entries under the root that are not chain workspaces at all and were left alone. Counted rather
  // than dropped silently: on a root that holds material this server did not create, this number is
  // how an operator finds out that the pass walks past something every hour.
  skipped: number
  // One entry per directory whose age could not be read or whose removal failed. Returned rather
  // than thrown, so one clone a virus scanner is holding open cannot stop the pass from collecting
  // the others.
  failed: { dir: string; detail: string }[]
}

/**
 * One pass over the workspace root: every chain workspace older than `maxAgeMs` is removed.
 *
 * No clock and no timer here. The instant is handed in so a test can run a pass at a chosen one,
 * and what calls this on a schedule is `DocAgentApiModule`, the same division `sweepRuns` makes.
 */
export async function reapWorkspaces(input: {
  root: string
  nowMs: number
  maxAgeMs: number
}): Promise<ReapOutcome> {
  const outcome: ReapOutcome = { removed: [], kept: 0, skipped: 0, failed: [] }
  let names: string[]
  try {
    names = await readdir(input.root)
  } catch {
    // The root is created by the first chain that opens (`git-workspace.ts`), so a deployment that
    // has never written has no root yet. That is not a fault, and it must not make an hourly timer
    // report a failure every hour.
    return outcome
  }

  for (const name of names) {
    let dir: string
    try {
      dir = chainWorkspaceDir(input.root, name)
    } catch {
      outcome.skipped++
      continue
    }
    // `lstat` and not `stat`: a symlink named like a chain id is not a directory here, so it is
    // left alone rather than followed and deleted through.
    const stats = await lstat(dir).catch(() => null)
    if (!stats?.isDirectory()) {
      outcome.skipped++
      continue
    }
    let newest: number
    try {
      newest = await newestMtimeMs(dir)
    } catch (error) {
      outcome.failed.push({ dir: name, detail: detailOf(error) })
      continue
    }
    if (input.nowMs - newest < input.maxAgeMs) {
      outcome.kept++
      continue
    }
    try {
      // `force` makes the pass idempotent against a chain that disposed itself between the walk and
      // here, and `maxRetries` is for the file an editor or a scanner still holds open on Windows,
      // both for the reasons `GitWorkspace.dispose` gives for the same two flags.
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      outcome.removed.push(name)
    } catch (error) {
      outcome.failed.push({ dir: name, detail: detailOf(error) })
    }
  }
  return outcome
}

function detailOf(error: unknown): string {
  return errorMessage(error)
}
