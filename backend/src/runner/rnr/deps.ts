import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { run, type AgentIds } from './proc'

// Dependencies (RNR L3.3, K-158, F-102): installed before the Agent (or copied from the per-Run cache),
// fingerprinted, and reinstalled after the Agent only when the fingerprint moved.

export type InstallSpec = { command: string[]; lockfiles: string[] }
export type InstallResult =
  | { ok: true; skipped: boolean; fingerprint: string; ms: number }
  | {
      ok: false
      reason: 'core/runner:lockfile-unparsable' | 'core/runner:install-transient'
      detail: string
      ms: number
    }

/** fp = hash(lockfiles) + hash(image digest). */
export function depsFingerprint(dir: string, install: InstallSpec): string {
  const h = createHash('sha256')
  for (const f of install.lockfiles) {
    h.update(f)
    h.update(existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : '<absent>')
  }
  h.update(process.env.RNR_IMAGE_DIGEST ?? '')
  return h.digest('hex')
}

/** null when parsable and listing packages; 'empty' when no package needs a deps dir; 'unparsable'. */
export function lockfileState(
  dir: string,
  install: InstallSpec,
): 'packages' | 'empty' | 'unparsable' {
  let any = false
  for (const f of install.lockfiles) {
    const p = join(dir, f)
    if (!existsSync(p)) continue
    const text = readFileSync(p, 'utf8')
    if (f.endsWith('.json')) {
      let doc: { packages?: Record<string, unknown>; dependencies?: Record<string, unknown> }
      try {
        doc = JSON.parse(text) as typeof doc
      } catch {
        return 'unparsable'
      }
      if (doc === null || typeof doc !== 'object') return 'unparsable'
      const pkgs = Object.keys(doc.packages ?? {}).filter((k) => k !== '')
      if (pkgs.length > 0 || Object.keys(doc.dependencies ?? {}).length > 0) any = true
    } else if (text.trim() !== '') any = true
  }
  return any ? 'packages' : 'empty'
}

export async function installDeps(
  dir: string,
  install: InstallSpec,
  // as: the Agent uid once the worktree is handed over (install scripts are Agent-controlled code, D-13.1)
  opts: {
    depCache?: { volumePath: string; key: string }
    timeoutMs?: number
    offline?: boolean
    as?: AgentIds
  },
): Promise<InstallResult> {
  const started = Date.now()
  const state = lockfileState(dir, install)
  if (state === 'unparsable')
    return {
      ok: false,
      reason: 'core/runner:lockfile-unparsable',
      detail: install.lockfiles.join(','),
      ms: 0,
    }
  const fingerprint = depsFingerprint(dir, install)
  if (state === 'empty') return { ok: true, skipped: true, fingerprint, ms: 0 }
  // Per-Run cache (CAP K-098): <volume>/<CAP key>/<lockfile fingerprint>/ holds the installed tree.
  const cached = opts.depCache
    ? join(opts.depCache.volumePath, opts.depCache.key, fingerprint)
    : null
  if (cached && existsSync(cached)) {
    if (!opts.as) cpSync(cached, dir, { recursive: true })
    else {
      const c = await run('cp', ['-a', `${cached}/.`, dir], {
        uid: opts.as.uid,
        gid: opts.as.gid,
        timeoutMs: opts.timeoutMs ?? 900_000,
      })
      if (c.code !== 0)
        return {
          ok: false,
          reason: 'core/runner:install-transient',
          detail: c.stderr.trim().slice(-400),
          ms: Date.now() - started,
        }
    }
    return { ok: true, skipped: false, fingerprint, ms: Date.now() - started }
  }
  let detail = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await run(install.command[0], install.command.slice(1), {
      cwd: dir,
      timeoutMs: opts.timeoutMs ?? 900_000,
      env: {
        ...process.env,
        ...(opts.as ? { HOME: opts.as.home } : {}),
        ...(opts.offline ? { npm_config_offline: 'true' } : {}),
      },
      ...(opts.as ? { uid: opts.as.uid, gid: opts.as.gid } : {}),
    })
    if (r.code === 0) {
      if (cached) exportDeps(dir, cached)
      return { ok: true, skipped: false, fingerprint, ms: Date.now() - started }
    }
    detail = (r.spawnError ?? r.stderr).trim().slice(-400)
  }
  return { ok: false, reason: 'core/runner:install-transient', detail, ms: Date.now() - started }
}

// The first Workspace of a Run to install exports the tree (temp dir, then one rename) so later
// Workspaces of the Run copy it instead of installing (CAP K-098). CAP mounts the volume writable only
// for that first Workspace; for the others the write fails and is ignored (read-only, no shared write).
export function exportDeps(dir: string, cached: string): boolean {
  const src = join(dir, 'node_modules')
  if (!existsSync(src) || existsSync(cached)) return false
  const tmp = `${cached}.tmp-${process.pid}`
  try {
    mkdirSync(tmp, { recursive: true })
    cpSync(src, join(tmp, 'node_modules'), { recursive: true })
    renameSync(tmp, cached)
    return true
  } catch {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      // read-only volume: nothing was written
    }
    return false
  }
}
