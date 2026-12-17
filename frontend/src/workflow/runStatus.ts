import type { HoldReason, PgInterval, RunListRow, RunState } from './contract'

// Where a run stands, from the new engine's columns. The old pseudo-stations (blocked, suspended,
// done, ...) are gone: a run is at a real station, and a held run carries a Hold reason, an ended
// run a terminal kind.

type TagType = '' | 'danger' | 'info' | 'success' | 'warning'

export interface RunStatus {
  // An i18n key under `runViews.status`.
  key: string
  tag: TagType
}

const HOLD_TAG: Record<HoldReason, TagType> = {
  decision: 'warning',
  question: 'warning',
  limit: 'danger',
  failure: 'danger',
  stopped: 'info',
  outOfRepo: 'danger',
  awaiting: 'info',
  interrupt: 'warning',
}

type StatusInput = Pick<RunListRow, 'state' | 'holdReason'> &
  Partial<Pick<RunListRow, 'visitStage' | 'terminalKind' | 'deferralCause'>>

export function runStatus(r: StatusInput): RunStatus {
  const state: RunState = r.state
  if (state === 'held' && r.holdReason)
    return { key: `runViews.status.hold.${r.holdReason}`, tag: HOLD_TAG[r.holdReason] }
  if (state === 'done') {
    return r.terminalKind === 'abort'
      ? { key: 'runViews.status.abort', tag: 'danger' }
      : { key: 'runViews.status.success', tag: 'success' }
  }
  if (state === 'cancelled') return { key: 'runViews.status.cancelled', tag: 'info' }
  if (r.deferralCause) return { key: 'runViews.status.deferred', tag: 'info' }
  return { key: `runViews.status.${r.visitStage ?? 'working'}`, tag: '' }
}

// The two largest non-zero parts of a pg interval, each formatted through the active locale.
// `namespace` picks the wording: `runViews.interval` spells the units out, `runViews.intervalShort`
// abbreviates them for a dense card.
export function intervalLabel(
  i: PgInterval | null | undefined,
  t: (key: string, values?: Record<string, unknown>) => string = (key) => key,
  namespace = 'runViews.interval',
): string {
  if (!i) return ''
  const parts: Array<[number | undefined, string]> = [
    [(i.years ?? 0) * 365 + (i.months ?? 0) * 30 + (i.days ?? 0), `${namespace}.days`],
    [i.hours, `${namespace}.hours`],
    [i.minutes, `${namespace}.minutes`],
  ]
  const shown = parts.filter(([n]) => (n ?? 0) > 0).slice(0, 2)
  return shown.length === 0
    ? t(`${namespace}.underMinute`)
    : shown.map(([n, key]) => t(key, { n })).join(' ')
}
