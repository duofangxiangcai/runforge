// Station 5 pure logic, ported from the old harness/station5 (ladder, ladder-progress, deployed,
// verdict, handover) onto the PKD facts: the ladder is `pkd.ladder@1` (the Repeat's `over`, one
// element per level), the release progress is Ledger `release` (core.ledger@1), and a deploy or a
// probe is observed per level. Nothing here reads a port or a store.
import type { FactBag, JsonValue } from '../../../../visit/ph/sdk'
import { contentOf, isObj, ledgerFact } from '../../../lib/plugin'

// ---------------- the ladder (K-365)
export interface Level {
  index: number
  env: string
  // The deployment unit the observation port addresses (the Argo CD Application); defaults to the repo.
  app?: string
  needsGo: boolean
  probes: string[]
}

// Environments the old ladder knew by name; a ladder may not put production below staging.
const ENV_RANK: Record<string, number> = { staging: 0, production: 1 }

/** A ladder read from configuration: non-empty, ordered by index, production never below staging. */
export function parseLadder(
  raw: unknown,
): { ok: true; levels: Level[] } | { ok: false; why: string } {
  const list = Array.isArray(raw)
    ? raw
    : isObj(raw as JsonValue) && Array.isArray((raw as { levels?: unknown }).levels)
      ? (raw as { levels: unknown[] }).levels
      : null
  if (!list) return { ok: false, why: 'the ladder declaration is not a list of levels' }
  // A ladder has at least one level: "every level released" can never be true of an empty one (F-222).
  if (list.length === 0) return { ok: false, why: 'the ladder declares no level' }
  const levels: Level[] = []
  for (const [i, l] of list.entries()) {
    if (!isObj(l as JsonValue)) return { ok: false, why: `level ${i} is not an object` }
    const o = l as Record<string, unknown>
    if (typeof o.env !== 'string' || o.env.trim() === '')
      return { ok: false, why: `level ${i} names no env` }
    // Anything but an explicit boolean is refused, never defaulted (old `isAutomation`).
    if (o.needsGo !== undefined && typeof o.needsGo !== 'boolean')
      return { ok: false, why: `level ${i}: needsGo is not a boolean` }
    levels.push({
      index: typeof o.index === 'number' ? o.index : i,
      env: o.env,
      ...(typeof o.app === 'string' && o.app ? { app: o.app } : {}),
      needsGo: o.needsGo === true,
      probes: Array.isArray(o.probes)
        ? o.probes.filter((p): p is string => typeof p === 'string')
        : [],
    })
  }
  levels.sort((a, b) => a.index - b.index)
  if (new Set(levels.map((l) => l.index)).size !== levels.length)
    return { ok: false, why: 'two levels share one index' }
  let maxRank = -1
  for (const l of levels) {
    const r = ENV_RANK[l.env]
    if (r === undefined) continue
    if (r < maxRank)
      return { ok: false, why: `level ${l.index} (${l.env}) sits above a higher environment` }
    maxRank = r
  }
  return { ok: true, levels }
}

export function ladderOf(facts: FactBag): Level[] | null {
  const raw = contentOf<unknown>(facts, 'pkd.ladder@1')
  if (raw === null) return null
  const p = parseLadder(raw)
  return p.ok ? p.levels : null
}

/** The Repeat instance's level as the caller merged it into params (`params.level`), if any. */
export function levelParam(params: JsonValue): Level | null {
  const l = isObj(params) ? params.level : undefined
  if (!isObj(l)) return null
  const p = parseLadder([l])
  return p.ok ? p.levels[0] : null
}

// ---------------- Ledger `release` (key repo, mergeSha, level)
export interface ReleaseEntry {
  mergeSha: string
  level: number
  env?: string
  go?: { by: string | null; at: string; auto: boolean; withoutBinding: boolean } | null
  released?: { at: string } | null
  rolledBack?: boolean
  updatedAt: string
}

/** The release entries of a core.ledger@1 fact named `release`; null when the fact is not content. */
export function releaseEntries(facts: FactBag): ReleaseEntry[] | null {
  const l = ledgerFact<{ entries?: unknown[] }>(facts, 'release')
  return l && Array.isArray(l.entries) ? entriesOf(l.entries) : null
}

export function entriesOf(raw: readonly unknown[]): ReleaseEntry[] {
  const out: ReleaseEntry[] = []
  for (const e of raw) {
    if (!isObj(e as JsonValue)) continue
    const o = e as Record<string, unknown>
    const p = (isObj(o.payload as JsonValue) ? o.payload : o) as Record<string, unknown>
    if (typeof p.mergeSha !== 'string' || typeof p.level !== 'number') continue
    out.push({
      mergeSha: p.mergeSha,
      level: p.level,
      ...(typeof p.env === 'string' ? { env: p.env } : {}),
      go: isObj(p.go as JsonValue) ? (p.go as ReleaseEntry['go']) : null,
      released: isObj(p.released as JsonValue) ? (p.released as ReleaseEntry['released']) : null,
      rolledBack: p.rolledBack === true,
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : '',
    })
  }
  return out.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
}

const latest = (
  entries: readonly ReleaseEntry[],
  level: number,
  mergeSha?: string,
): ReleaseEntry | undefined =>
  [...entries]
    .reverse()
    .find((e) => e.level === level && (mergeSha === undefined || e.mergeSha === mergeSha))

/** A level counts as released only when its latest entry is released and not rolled back. */
export function isReleased(
  entries: readonly ReleaseEntry[],
  level: number,
  mergeSha?: string,
): boolean {
  const e = latest(entries, level, mergeSha)
  return !!e?.released && !e.rolledBack
}

/** The merge the progress belongs to: the newest one the Ledger names (one Run, one merge). */
export const lastMergeSha = (entries: readonly ReleaseEntry[]): string | undefined =>
  entries.at(-1)?.mergeSha

/**
 * Where the merge stands on its ladder (old `positionOf`): the lowest level it has not released.
 * `null` once the top level is released.
 */
export function currentLevel(
  ladder: readonly Level[],
  entries: readonly ReleaseEntry[],
  mergeSha = lastMergeSha(entries),
): Level | null {
  return ladder.find((l) => !isReleased(entries, l.index, mergeSha)) ?? null
}

/**
 * K-367 (old `gateInputFor`): a go binds to the level below being released. The bottom level has no
 * level below (its human decision is the S4 merge); a level below that is rolled back is not released.
 */
export function previousLevelReleased(
  ladder: readonly Level[],
  entries: readonly ReleaseEntry[],
  level: Level,
): boolean {
  const i = ladder.findIndex((l) => l.index === level.index)
  if (i < 0) return false
  if (i === 0) return true
  return isReleased(entries, ladder[i - 1].index, lastMergeSha(entries))
}

/** The go entry of a level (a person's, or the automatic one of a level that needs none). */
export const goOf = (
  entries: readonly ReleaseEntry[],
  level: number,
  mergeSha?: string,
): ReleaseEntry['go'] =>
  [...entries]
    .reverse()
    .find((e) => e.level === level && (mergeSha === undefined || e.mergeSha === mergeSha) && !!e.go)
    ?.go ?? null

// ---------------- deploys and probes (K-369, K-371, F-219, F-220)
export interface ObservedDeploy {
  id: string
  commit: string
  result: 'success' | 'failed'
}

export type DeployJudgement =
  | { kind: 'deployed'; revision: string; build: string }
  | { kind: 'failed'; revision: string; build: string }
  | { kind: 'not-observed'; because: 'no-settled-result' | 'revision-mismatch'; actual?: string }

/**
 * Old `judgeDeploy`: Argo CD reports `Synced` against whatever revision it last applied, so the
 * revision comparison IS the verdict. The newest settled deployment decides.
 */
export function judgeDeploy(
  expected: string,
  deployments: readonly ObservedDeploy[],
): DeployJudgement {
  const newest = [...deployments]
    .sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id))
    .at(-1)
  if (!newest) return { kind: 'not-observed', because: 'no-settled-result' }
  if (newest.commit !== expected)
    return { kind: 'not-observed', because: 'revision-mismatch', actual: newest.commit }
  return newest.result === 'failed'
    ? { kind: 'failed', revision: newest.commit, build: newest.id }
    : { kind: 'deployed', revision: newest.commit, build: newest.id }
}

export interface DeployRecord {
  level: number
  env: string
  mergeSha: string
  observedAt: string
  status: 'synced' | 'failed'
  build: string
  before: 'go' | null
}
export interface ProbeResult {
  probe: string
  passed: boolean
  at: string
  detail?: string
}

export type LevelOutcome =
  | { kind: 'passed' }
  | { kind: 'deploy-failed'; detail: string }
  | { kind: 'probe-red'; detail: string }
  | { kind: 'probe-absent'; detail: string }

/**
 * F-219 / F-220: one outcome per level, by priority deploy failed > probe red > passed. A probe with
 * no result is red (K-371), never a pass (old `judgeRelease`: only a pass releases).
 */
export function levelOutcome(
  deploy: DeployRecord,
  probes: readonly ProbeResult[] | null,
  declared: readonly string[],
): LevelOutcome {
  if (deploy.status === 'failed')
    return {
      kind: 'deploy-failed',
      detail: `deploy ${deploy.build} of ${deploy.mergeSha} to ${deploy.env} failed`,
    }
  if (probes === null)
    return { kind: 'probe-absent', detail: `no verification result for ${deploy.env}` }
  const red = probes.filter((p) => !p.passed)
  if (red.length > 0)
    return {
      kind: 'probe-red',
      detail: red.map((p) => `${p.probe}: ${p.detail ?? 'red'}`).join('; '),
    }
  const missing = declared.filter((d) => !probes.some((p) => p.probe === d))
  if (missing.length > 0)
    return { kind: 'probe-absent', detail: `no result for declared probe(s) ${missing.join(', ')}` }
  if (probes.length === 0)
    return { kind: 'probe-absent', detail: `no verification ran for ${deploy.env}` }
  return { kind: 'passed' }
}

// ---------------- docs eligibility (old handoverFor, K-377)
export type Handover =
  | { kind: 'shipped'; level: number; at: string; rollback: boolean }
  | { kind: 'person-confirmed'; by: string | null; at: string }
  | { kind: 'not-shipped'; because: 'rolled-back-not-re-released' | 'never-released' }

/**
 * A change counts as shipped when a level released it and no level sits rolled back, or, with no
 * release record at all, when a person confirmed the release without a runtime binding.
 */
export function handoverOf(entries: readonly ReleaseEntry[]): Handover {
  const sha = lastMergeSha(entries)
  const mine = entries.filter((e) => e.mergeSha === sha)
  const latestPerLevel = new Map<number, ReleaseEntry>()
  for (const e of mine) latestPerLevel.set(e.level, e)
  for (const e of latestPerLevel.values())
    if (e.rolledBack) return { kind: 'not-shipped', because: 'rolled-back-not-re-released' }
  const released = mine.filter((e) => !!e.released)
  if (released.length > 0) {
    const last = released.at(-1)!
    return {
      kind: 'shipped',
      level: last.level,
      at: last.released!.at,
      rollback: mine.some((e) => e.rolledBack),
    }
  }
  const confirmed = [...mine].reverse().find((e) => e.go?.withoutBinding)
  return confirmed?.go
    ? { kind: 'person-confirmed', by: confirmed.go.by, at: confirmed.go.at }
    : { kind: 'not-shipped', because: 'never-released' }
}
