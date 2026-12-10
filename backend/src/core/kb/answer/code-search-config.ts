import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

// The allowlist of root directories that code search may search (spec §3.3). These directories go
// into `claude --add-dir` unchanged, which is the entire scope the model's Read/Grep/Glob can
// reach — so this parsing is the only entry point to that scope.
//
// Two kinds of problem are treated differently, because they concern different people:
//   - **The configuration is wrong** (relative path, `..`) → throw, and startup fails. Once such a
//     value takes effect, the scope the model can reach is no longer the scope the operators
//     believe it to be, and that deviation is completely invisible at runtime.
//   - **The directory is gone** → dropped silently. A repository that has been taken offline should
//     not stop the whole backend from starting, and its consequence is visible (nothing is found),
//     unlike the first kind, which is "the scope quietly grew larger".
export function parseCodeSearchRoots(
  raw: string | undefined,
  exists: (p: string) => boolean = defaultExists,
): string[] {
  if (!raw || raw.trim() === '') {
    return []
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw.split(',')) {
    const p = entry.trim()
    if (p === '') {
      continue
    }
    if (!isAbsolute(p)) {
      throw new Error(
        `CODE_SEARCH_ROOTS: "${p}" must be an absolute path — a relative root resolves against ` +
          `the backend's cwd, which is not a property anyone configuring this can see`,
      )
    }
    // A literal check is enough: this value does not come from the model, it comes from the
    // configuration the operators wrote, and a `..` inside a "registered repository root" can only
    // be a slip of the hand. No real check (realpath) is done — the fence behind `--add-dir` is the
    // CLI's own business.
    if (p.split(/[\\/]+/).includes('..')) {
      throw new Error(`CODE_SEARCH_ROOTS: "${p}" must not contain a ".." segment`)
    }
    if (seen.has(p) || !exists(p)) {
      continue
    }
    seen.add(p)
    out.push(p)
  }
  return out
}

function defaultExists(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
