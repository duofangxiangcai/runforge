import type { RunPageView, WorkflowDefinitionView } from './contract'
import { stationIcon } from './stationDisplay'

// Read-only shaping of a Run page into the two pictures the page leads with: the station track
// (where on the line it stands and where it has been) and the journey (one chapter per station
// visit, with its Attempts, holds, human decisions and effects in order). Nothing here decides
// behaviour: every fact comes from the Run page's own views, and the definition only orders the
// stations. The page falls back to the stations the data shows when no definition is loaded.

type DecisionRow = RunPageView['decisions'][number]
type EffectRow = RunPageView['effects'][number]

export type RunTone = 'active' | 'warning' | 'success' | 'danger' | 'muted'

/** The colour family of a run's present state (held warning, done success/abort, ...). */
export function runTone(run: Pick<RunPageView, 'state' | 'terminalKind'>): RunTone {
  if (run.state === 'held') return 'warning'
  if (run.state === 'cancelled') return 'muted'
  if (run.state === 'done') return run.terminalKind === 'abort' ? 'danger' : 'success'
  return 'active'
}

export interface RunTrackNode {
  id: string
  state: 'past' | 'current' | 'future'
  /** How many times the history entered this station (0 when never visited). */
  visits: number
  icon: string
  /** An abort terminal: only drawn when the run visited it or stands on it. */
  offLine: boolean
  terminal: 'success' | 'abort' | null
}

/**
 * The line as this run sees it: the definition's stations in declaration order (abort terminals
 * only when visited or current), plus any station the history names that the definition does not.
 * `past` = visited and left, `current` = the run's station now, `future` = not reached yet.
 */
export function buildTrack(
  run: Pick<RunPageView, 'station' | 'history'>,
  definition: WorkflowDefinitionView | null,
): RunTrackNode[] {
  const visits = new Map<string, number>()
  for (const h of run.history) {
    if (h.kind === 'enter' && h.toStation)
      visits.set(h.toStation, (visits.get(h.toStation) ?? 0) + 1)
  }
  const ids: string[] = []
  if (definition) {
    for (const station of definition.stations) {
      const visited = visits.has(station.id) || station.id === run.station
      if (station.terminal === 'abort' && !visited) continue
      ids.push(station.id)
    }
  }
  for (const id of [...visits.keys(), run.station]) if (!ids.includes(id)) ids.push(id)
  return ids.map((id) => {
    const station = definition?.stations.find((s) => s.id === id) ?? null
    return {
      id,
      state: id === run.station ? 'current' : visits.has(id) ? 'past' : 'future',
      visits: visits.get(id) ?? (id === run.station ? 1 : 0),
      icon: stationIcon(definition, id),
      offLine: station?.terminal === 'abort',
      terminal: station?.terminal ?? null,
    }
  })
}

export type EventTone = 'move' | 'hold' | 'release' | 'phase' | 'effect' | 'other'

export interface JourneyEvent {
  key: string
  seq: number | null
  kind: string
  at: string | null
  fromStation: string | null
  toStation: string | null
  /** The person who caused the event (`person` rows only), with the `user:` prefix stripped. */
  by: string | null
  payload: Record<string, unknown> | null
  /** The decision record that released this hold (or started the run), when one matches. */
  decision: DecisionRow | null
  /** The outbox row behind an `effectOutcome` event, when its id matches. */
  effect: EffectRow | null
  tone: EventTone
}

export interface JourneyAttempt {
  index: number
  attemptId: string
  phase: string | null
  state: string | null
  durationS: number | null
  startedAt: string | null
  endedAt: string | null
  /** A readable failure reason: `failureReason` may be a string or `{name, element}`. */
  failure: string | null
}

export interface JourneyVisit {
  key: string
  station: string
  order: number
  /** Which visit to this same station it is (1 for the first entry). */
  visitNo: number
  startedAt: string | null
  endedAt: string | null
  current: boolean
  events: JourneyEvent[]
  attempts: JourneyAttempt[]
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

/** The person behind a history row, or null when the engine entered it. */
export function personOf(
  kind: string | null | undefined,
  by: string | null | undefined,
): string | null {
  const who = str(by)
  if (!who) return null
  if (kind === 'engine') return null
  if (who.startsWith('user:')) return who.slice('user:'.length) || null
  if (kind === 'person' || who.startsWith('person/') || who.startsWith('person:'))
    return who.replace(/^person[/:]/, '') || null
  return null
}

/** A readable failure reason from an Attempt's `failureReason` (string or `{name, element}`). */
export function failureText(value: unknown): string | null {
  const text = str(value)
  if (text) return text
  if (!isRecord(value)) return null
  const name = str(value.name) ?? str(value.failureReason)
  const element = str(value.element)
  if (name && element) return `${name} (${element})`
  return name ?? element ?? str(value.raw)
}

function decisionHoldId(d: DecisionRow): string | null {
  if (d.holdId) return d.holdId
  return isRecord(d.moveResult) ? str(d.moveResult.holdId) : null
}

function eventTone(kind: string): EventTone {
  if (kind === 'enter') return 'move'
  if (kind === 'hold') return 'hold'
  if (kind === 'release') return 'release'
  if (kind === 'phase') return 'phase'
  if (kind === 'effectOutcome') return 'effect'
  return 'other'
}

/**
 * The run as chapters, one per station visit (`history.entryKey`), oldest first. History inside a
 * chapter stays in sequence order; Attempts are attached to the visit whose entryKey they carry;
 * each visit's end is the start of the next one (or the run's endedAt for the last). A run with no
 * history still gets one chapter for its station so the page shows where it stands.
 */
export function buildJourney(run: RunPageView): JourneyVisit[] {
  const rows = [...run.history].sort(
    (a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.at ?? '').localeCompare(String(b.at ?? '')),
  )

  const decisionByHold = new Map<string, DecisionRow>()
  for (const d of run.decisions) {
    const id = decisionHoldId(d)
    if (id && !decisionByHold.has(id)) decisionByHold.set(id, d)
  }
  const startDecisions = run.decisions.filter((d) => d.action === 'start')
  const effectsById = new Map(run.effects.map((e) => [String(e.id), e]))

  const matchDecision = (
    h: RunPageView['history'][number],
    payload: Record<string, unknown> | null,
  ): DecisionRow | null => {
    const holdId = payload ? str(payload.holdId) : null
    if (holdId) return decisionByHold.get(holdId) ?? null
    if (h.kind === 'enter' && payload?.created === true) {
      const at = Date.parse(String(h.at ?? ''))
      if (Number.isFinite(at)) {
        const near = startDecisions.find(
          (d) =>
            Math.abs(Date.parse(d.at) - at) <= 3000 &&
            (!d.entryKey || !h.entryKey || d.entryKey === h.entryKey),
        )
        if (near) return near
      }
    }
    return null
  }

  const attemptsByEntry = new Map<string, JourneyAttempt[]>()
  for (const row of run.attempts ?? []) {
    const entryKey = str(row.entryKey) ?? run.entryKey
    const list = attemptsByEntry.get(entryKey) ?? []
    list.push({
      index: list.length + 1,
      attemptId: str(row.attemptId) ?? '',
      phase: str(row.phase),
      state: str(row.state),
      durationS: num(row.durationS),
      startedAt: str(row.startedAt) ?? str(row.createdAt),
      endedAt: str(row.endedAt),
      failure: failureText(row.failureReason),
    })
    attemptsByEntry.set(entryKey, list)
  }

  const drafts: Array<{ key: string; station: string; events: JourneyEvent[] }> = []
  const byKey = new Map<string, (typeof drafts)[number]>()
  const ensure = (key: string, station: string | null) => {
    let draft = byKey.get(key)
    if (!draft) {
      draft = { key, station: station ?? run.station, events: [] }
      byKey.set(key, draft)
      drafts.push(draft)
    }
    return draft
  }

  rows.forEach((h, i) => {
    const payload = isRecord(h.payload) ? h.payload : null
    const key = str(h.entryKey) ?? run.entryKey
    const outboxId = payload ? str(payload.outboxId) : null
    ensure(key, str(h.toStation) ?? str(h.fromStation)).events.push({
      key: `${key}:${h.seq ?? i}:${i}`,
      seq: h.seq ?? null,
      kind: h.kind,
      at: str(h.at),
      fromStation: str(h.fromStation),
      toStation: str(h.toStation),
      by: personOf(h.enteredByKind, h.enteredBy),
      payload,
      decision: matchDecision(h, payload),
      effect: outboxId ? (effectsById.get(outboxId) ?? null) : null,
      tone: eventTone(h.kind),
    })
  })

  if (drafts.length === 0) drafts.push({ key: run.entryKey, station: run.station, events: [] })

  const stationCounts = new Map<string, number>()
  const visits: JourneyVisit[] = drafts.map((draft, i) => {
    const visitNo = (stationCounts.get(draft.station) ?? 0) + 1
    stationCounts.set(draft.station, visitNo)
    const attempts = attemptsByEntry.get(draft.key) ?? []
    return {
      key: draft.key,
      station: draft.station,
      order: i + 1,
      visitNo,
      startedAt: draft.events[0]?.at ?? attempts[0]?.startedAt ?? (i === 0 ? run.createdAt : null),
      endedAt: null,
      current: false,
      events: draft.events,
      attempts,
    }
  })

  const found = visits.findIndex((v) => v.key === run.entryKey)
  const currentIndex = found >= 0 ? found : visits.length - 1
  visits.forEach((v, i) => {
    v.current = i === currentIndex
    v.endedAt = i < visits.length - 1 ? (visits[i + 1]?.startedAt ?? null) : run.endedAt
  })
  return visits
}

function partsLabel(
  totalSeconds: number,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts: Array<{ n: number; unit: string }> = []
  if (days > 0) parts.push({ n: days, unit: 'days' })
  if (hours > 0) parts.push({ n: hours, unit: 'hours' })
  if (minutes > 0) parts.push({ n: minutes, unit: 'minutes' })
  if (seconds > 0) parts.push({ n: seconds, unit: 'seconds' })
  return parts
    .slice(0, 2)
    .map((p) => t(`runViews.elapsed.${p.unit}`, { n: p.n }))
    .join(' ')
}

/** A duration between two instants (to = now when null), e.g. `10 minutes 51 seconds`. */
export function elapsedLabel(
  from: string | null | undefined,
  to: string | null | undefined,
  t: (key: string, values?: Record<string, unknown>) => string,
  now: number = Date.now(),
): string {
  if (!from) return ''
  const start = Date.parse(from)
  const end = to ? Date.parse(to) : now
  if (!Number.isFinite(start) || !Number.isFinite(end)) return ''
  const diff = Math.max(0, end - start)
  if (diff < 1000) return t('runViews.elapsed.underSecond')
  return partsLabel(Math.floor(diff / 1000), t)
}

/** A duration given in seconds, e.g. an Attempt's `durationS`. */
export function secondsLabel(
  totalSeconds: number | null | undefined,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds))
    return ''
  if (totalSeconds < 1) return t('runViews.elapsed.underSecond')
  return partsLabel(Math.floor(totalSeconds), t)
}

export interface RunCostSummary {
  /** The summed cost in the currency the cost view reports, or null when no cost rows exist. */
  cost: number | null
  calls: number | null
}

/** The run's cost and call count from the MGW cost view, falling back to per-attempt usage. */
export function summarizeCost(run: Pick<RunPageView, 'cost' | 'usage'>): RunCostSummary {
  let cost: number | null = null
  let calls: number | null = null
  for (const row of run.cost ?? []) {
    const c = num(row.cost)
    if (c !== null) cost = (cost ?? 0) + c
    const n = num(row.calls)
    if (n !== null) calls = (calls ?? 0) + n
  }
  if (cost === null) {
    for (const row of run.usage ?? []) {
      const c = num(row.cost)
      if (c !== null) cost = (cost ?? 0) + c
    }
  }
  return { cost, calls }
}
