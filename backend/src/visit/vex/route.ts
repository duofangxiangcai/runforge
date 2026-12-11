// Route resolution (VEX.md §9.8, D-08) — the only Route resolver — and the send-back → Unit mapping (§9.7).
// Pure: the caller hands in the pinned version, the current entry and the visited stations.
import type { ResolvedWorkflow } from '../../engine/wfr/resolved'
import { refString } from '../../engine/wfr/resolved'
import { charge as chargeOf, stationOf } from './slice'
import type { ResolvedRoute, RouteRefusal } from './vex.types'
import { globMatch } from '../../core/util/glob'

export interface RouteRequest {
  source: 'locator' | 'human' | 'onFail'
  fault?: string // locator: the upstream fault, or 'self'
  routeId?: string // human (declared Route) / onFail (Effect name's sendback route id)
  target?: string // human without a declared Route
  reopen?: { artifacts: string[]; units: string[] }
  unit?: string
  artifactHash?: string
}

export function resolveRoute(
  v: ResolvedWorkflow,
  cur: { station: string; entryKey: string },
  visited: readonly string[],
  req: RouteRequest,
  now: string,
): ResolvedRoute | RouteRefusal {
  const st = stationOf(v, cur.station)
  if (!st) return { kind: 'target-invalid', why: 'not-in-version' }
  const routing = st.routing ?? []
  const byId = (id: string) => routing.find((r, i) => routeIdOf(r, i) === id) ?? null
  let route:
    | (typeof routing)[number]
    | { fault: string; target: string; charge: false; reopen?: undefined; counter?: undefined }
    | null
  if (req.source === 'human')
    route = req.routeId
      ? byId(req.routeId)
      : req.target
        ? { fault: 'human', target: req.target, charge: false }
        : null
  else if (req.source === 'onFail')
    route = req.routeId
      ? (byId(req.routeId) ?? routing.find((r) => r.fault === req.routeId) ?? null)
      : null
  else route = routing.find((r) => r.fault === req.fault) ?? null
  if (!route)
    return {
      kind: 'route-missing',
      fault: req.fault ?? req.routeId ?? '-',
      station: cur.station,
      version: refString(v.ref),
    }

  const targetIsSelf = route.target === 'self'
  const target = targetIsSelf ? cur.station : route.target
  const tst = stationOf(v, target)
  if (!tst) return { kind: 'target-invalid', why: 'not-in-version' }
  if (req.source === 'human') {
    // K-197
    if (target === cur.station) return { kind: 'target-invalid', why: 'current' }
    if (v.stationIndex[target]?.terminal) return { kind: 'target-invalid', why: 'terminal' }
    if (!visited.includes(target)) return { kind: 'target-invalid', why: 'not-visited' }
  }
  const idx = routing.indexOf(route as (typeof routing)[number])
  const counter = route.charge
    ? (route.counter ?? (targetIsSelf ? 'agent-failure' : 'downstream-sendback'))
    : null
  const reopenUnits = route.reopen?.units ? [route.reopen.units] : []
  return {
    routeId:
      req.source === 'human' && idx < 0
        ? `human:${target}`
        : targetIsSelf
          ? 'self'
          : routeIdOf(route, idx),
    source: req.source,
    fault: route.fault ?? null,
    target,
    targetIsSelf,
    reopen: {
      artifacts: [
        ...new Set([...(route.reopen?.artifacts ?? []), ...(req.reopen?.artifacts ?? [])]),
      ],
      units: [...new Set([...reopenUnits, ...(req.reopen?.units ?? [])])],
    },
    // fix-5 NEW-15: the Route's own counter. ENG's type names the two send-back events; a self Route's
    // agent-failure travels in the same field (ENG charges what it is given).
    charge: counter
      ? {
          event: counter as 'downstream-sendback' | 'readiness-sendback',
          perKey: chargeOf(v, cur.station, counter, {
            entryKey: cur.entryKey,
            unit: req.unit,
            artifact: req.artifactHash,
          }).perKey,
        }
      : null,
    versionRef: refString(v.ref),
    resolvedAt: now,
  }
}

const routeIdOf = (r: { fault: string; target: string }, i: number): string =>
  `${r.fault}->${r.target}#${i}`

/** §9.7 reopenedUnits: the only mapping from a send-back to Unit keys; fail closed to every Unit. */
export function reopenedUnits(
  split: ReadonlyArray<{ unitKey: string; paths: string[] }>,
  entry: {
    reopen: { units?: unknown } | null
    entry_findings: Array<{ locus?: { unit?: string; path?: string } }> | null
  },
): string[] {
  const all = split.map((u) => u.unitKey)
  const r = entry.reopen?.units
  if (r === undefined || r === null) return []
  if (r === 'all') return all
  if (Array.isArray(r) && !r.includes('faulted'))
    return r.filter((k): k is string => typeof k === 'string')
  if (r !== 'faulted' && !(Array.isArray(r) && r.includes('faulted'))) return []
  const reds = entry.entry_findings ?? []
  if (reds.length === 0) return all
  const keys = new Set<string>()
  for (const f of reds) {
    const mine =
      f.locus?.unit && all.includes(f.locus.unit)
        ? [f.locus.unit]
        : f.locus?.path
          ? split
              .filter((u) => u.paths.some((g) => globMatch(g, f.locus!.path!)))
              .map((u) => u.unitKey)
          : []
    if (mine.length === 0) return all // an unattributed red reopens every Unit (fail closed)
    for (const k of mine) keys.add(k)
  }
  return keys.size > 0 ? [...keys] : all
}
