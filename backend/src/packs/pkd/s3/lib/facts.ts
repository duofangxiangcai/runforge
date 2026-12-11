// Readers for the facts the S3/S4 plugins judge: the classified diff, the path policy, a runner's
// command-run record (report.json and printed output) and Ledger entries. Pure; nothing here reads a
// store or a port.
import type { FactBag, FactTypeName, JsonValue } from '../../../../visit/ph/sdk'
import { globToRegExp } from '../../../lib/util'
import { contentOf, isObj } from '../../../lib/plugin'
import type { DiffFileView, PathPolicyView } from '../../shared/ports'
import { isCiPath, isLockfile, isManifestPath, isTestPath } from '../../shared/lib/path-kinds'

export const DIFF = 'pkd.diff@1' as FactTypeName
export const POLICY = 'pkd.path-policy@1' as FactTypeName
export const RUN_CMD = 'core.command-run@1' as FactTypeName
export const LEDGER = 'core.ledger@1' as FactTypeName

/** contentOf for a fact the plugin may not declare: a type outside the bag reads as not content. */
export const factOf = <T>(facts: FactBag, type: FactTypeName): T | null =>
  facts.types().includes(type) ? contentOf<T>(facts, type) : null

export type DiffFile = DiffFileView & { classes?: string[] }

/** The changed files, or null when the diff fact is not content. */
export function diffFiles(facts: FactBag): DiffFile[] | null {
  const d = factOf<{ files?: DiffFile[] }>(facts, DIFF)
  return d && Array.isArray(d.files) ? d.files.filter((f) => typeof f?.path === 'string') : null
}

export const policyOf = (facts: FactBag): PathPolicyView | null =>
  factOf<PathPolicyView>(facts, POLICY)

const GLOBS = new Map<string, RegExp>()
export function matchesAny(path: string, globs: readonly string[] | undefined): boolean {
  for (const g of globs ?? []) {
    let re = GLOBS.get(g)
    if (!re) {
      re = globToRegExp(g)
      GLOBS.set(g, re)
    }
    if (re.test(path)) return true
  }
  return false
}

export type PathClass = 'ui' | 'sensitive' | 'ci' | 'manifest' | 'lockfile' | 'test' | 'protected'

/** A changed file's classes: what the diff Source stated, the policy patterns, and the path kinds. */
export function classesOf(file: DiffFile, policy: PathPolicyView | null): Set<PathClass> {
  const out = new Set<PathClass>((file.classes ?? []) as PathClass[])
  const p = file.path
  if (policy) {
    if (matchesAny(p, policy.ui)) out.add('ui')
    if (matchesAny(p, policy.sensitive)) out.add('sensitive')
    if (matchesAny(p, policy.ci)) out.add('ci')
    if (matchesAny(p, policy.protected)) out.add('protected')
  }
  if (isCiPath(p)) out.add('ci')
  if (isLockfile(p)) out.add('lockfile')
  if (isManifestPath(p)) out.add('manifest')
  if (isTestPath(p)) out.add('test')
  return out
}

/** Whether any changed file carries `cls`; false when diff is not content (a Rule is total). */
export function touches(facts: FactBag, cls: PathClass): boolean {
  const files = diffFiles(facts)
  if (!files) return false
  const policy = policyOf(facts)
  return files.some((f) => classesOf(f, policy).has(cls))
}

// ---------- core.command-run@1 ----------
export interface CommandRun {
  profileKey: string
  exitCode: number | null
  outputs: Array<{ path: string; artifactRef?: string; bytes?: number; content?: string }>
  oom: boolean
  evicted: boolean
  ref: string
  rerun?: { firstExitCode: number }
}

export const commandRun = (facts: FactBag): CommandRun | null => factOf<CommandRun>(facts, RUN_CMD)

/** The parsed `report.json` the command uploaded, or null when absent or not JSON. */
export function reportOf<T>(run: CommandRun): T | null {
  const out = run.outputs.find((o) => o.path === 'report.json' || o.path.endsWith('/report.json'))
  if (!out || typeof out.content !== 'string') return null
  try {
    return JSON.parse(out.content) as T
  } catch {
    return null
  }
}

/** Everything the command printed (every text output but report.json). */
export const printedOf = (run: CommandRun): string =>
  run.outputs
    .filter((o) => typeof o.content === 'string' && !o.path.endsWith('report.json'))
    .map((o) => o.content as string)
    .join('\n')

// ---------- core.ledger@1 ----------
export interface LedgerEntryFact {
  key: string
  version?: number
  state?: 'open' | 'cleared' | 'promoted'
  payload: Record<string, JsonValue>
}

/**
 * The entries of Ledger `name` among the ledger facts. One fact type carries every Ledger, so the
 * value is either one `{ ledger | name, entries }` or a list of them; a value naming no Ledger is
 * taken as `name` only when `name` is the sole Ledger asked for (`fallback`).
 */
export function ledgerEntries(facts: FactBag, name: string, fallback = false): LedgerEntryFact[] {
  // Every core.ledger@1 Input (one per Ledger read), not only the first (FactBag.all).
  const parts = facts
    .all<JsonValue>(LEDGER)
    .flatMap((f) => (f.state !== 'content' ? [] : Array.isArray(f.value) ? f.value : [f.value]))
  const out: LedgerEntryFact[] = []
  for (const p of parts) {
    if (!isObj(p) || !Array.isArray(p.entries)) continue
    const n = typeof p.ledger === 'string' ? p.ledger : typeof p.name === 'string' ? p.name : null
    if (n !== name && !(n === null && fallback)) continue
    for (const e of p.entries) {
      if (isObj(e) && typeof e.key === 'string') {
        out.push({
          key: e.key,
          ...(typeof e.version === 'number' ? { version: e.version } : {}),
          ...(typeof e.state === 'string' ? { state: e.state as LedgerEntryFact['state'] } : {}),
          payload: isObj(e.payload) ? e.payload : {},
        })
      }
    }
  }
  return out
}

/** An open entry (neither cleared by a person nor superseded). */
export const isOpen = (e: LedgerEntryFact): boolean =>
  e.state === undefined || e.state === 'open' || e.state === 'promoted'
