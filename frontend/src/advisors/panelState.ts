import type { AdvisorRun, AdvisorState, AdvisorSuggestion } from './contract'

// Which of the panel's states (design §8) a state read is in. One function, so the panel and the
// status-menu dialogs agree on what "running", "locked" or "finished" means.

export type PanelState =
  | { kind: 'off'; hardOff: boolean }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'cap'; used: number; cap: number; resetsAt: string }
  | { kind: 'not-run' }
  | { kind: 'live'; run: AdvisorRun }
  | { kind: 'finished'; run: AdvisorRun }
  | { kind: 'ended'; run: AdvisorRun }
  | { kind: 'stale'; run: AdvisorRun }
  | { kind: 'locked'; run: AdvisorRun; reason: string; jobRunId: number | null }

export const isLive = (run: AdvisorRun | null): boolean =>
  run !== null && (run.status === 'queued' || run.status === 'running')

const isFinished = (run: AdvisorRun): boolean =>
  run.status === 'succeeded' || run.status === 'inconclusive'

/**
 * Whether the ticket text changed after the run read it: both hashes known and different. A text
 * that could not be read now (`currentTextHash` null) is unknown, never stale.
 */
export function isStale(s: AdvisorState): boolean {
  const then = s.run?.snapshot.textHash
  return !!then && s.currentTextHash !== null && then !== s.currentTextHash
}

/** Whether the daily cap leaves no run to start. */
export const capReached = (s: AdvisorState): boolean => s.capUsage.used >= s.capUsage.cap

/**
 * Precedence: an agent switched off or unable to reach a model shows only why (its rows are not
 * offered for a decision the accept path would then never deliver); a lock makes everything
 * read-only; a live run shows its progress; a finished run read from an older ticket text is stale
 * (its rows read-only, Re-run offered). A reached daily cap takes away only the way to start a
 * run: with a run on screen it replaces only the Re-run button, so a finished run stays decidable.
 */
export function panelState(s: AdvisorState): PanelState {
  const run = s.run
  if (!s.switches.masterOn || s.switches.hardOff)
    return { kind: 'off', hardOff: s.switches.hardOff }
  if (s.unavailable !== null && !isLive(run)) return { kind: 'unavailable', reason: s.unavailable }
  // No run yet, but the ticket is in the pipeline (an active JobRun): starting one is refused.
  if (!run && s.lock) return { kind: 'unavailable', reason: s.lock.reason }
  if (run && s.lock)
    return { kind: 'locked', run, reason: s.lock.reason, jobRunId: s.lock.jobRunId ?? null }
  if (run && isLive(run)) return { kind: 'live', run }
  if (run && isFinished(run)) return isStale(s) ? { kind: 'stale', run } : { kind: 'finished', run }
  if (run) return { kind: 'ended', run }
  return capReached(s) ? { kind: 'cap', ...s.capUsage } : { kind: 'not-run' }
}

/** A row a person can still accept or reject. */
export const isDecidable = (row: AdvisorSuggestion): boolean =>
  row.decision === 'open' && row.effect === 'amend'

/** Questions still open and unanswered (spec §6: answered inline at accept, or skipped). */
export const openQuestions = (run: AdvisorRun): AdvisorSuggestion[] =>
  run.suggestions.filter((r) => r.kind === 'question' && r.decision === 'open' && !r.answer)

/** Rows accepted, under a lock, without a commit: the workflow never received them. */
export function notDelivered(run: AdvisorRun): AdvisorSuggestion[] {
  if (run.commits.length > 0) return []
  return run.suggestions.filter((r) => r.decision === 'accepted')
}

/** Verdicts that stop an intake; under a lock they show as a banner with their evidence. */
export const STOP_VERDICTS: readonly string[] = [
  'duplicate-of',
  'already-fixed',
  'not-ours',
  'not-a-defect',
  'env-suspected',
]

/** What setting an accept status asks first (design §6, "At accept"). */
export type AcceptGate =
  | { kind: 'none' }
  | { kind: 'running'; run: AdvisorRun; budgetMs: number | null }
  | {
      kind: 'review'
      run: AdvisorRun
      rows: AdvisorSuggestion[]
      /** Open questions the dialog answers inline; none while C10 is off or on a stale run. */
      questions: AdvisorSuggestion[]
      stale: boolean
    }

/** The statuses that start an intake; only these pass through the gate. */
export const ACCEPT_STATUSES: readonly string[] = ['Accepted', 'In Dev', 'In Review']

/**
 * The rows the accept-time review offers: every `amend` row still open, and the accepted ones while
 * the run has no commit yet (a commit carries what was accepted before it).
 */
export function reviewRows(run: AdvisorRun): AdvisorSuggestion[] {
  return run.suggestions.filter(
    (r) =>
      r.effect === 'amend' &&
      (r.decision === 'open' || (r.decision === 'accepted' && run.commits.length === 0)),
  )
}

/**
 * Whether an accept status first shows a dialog. No state, an agent off or unable to run, no run,
 * a run that ended without an answer, a lock, or a viewer the server would refuse: none, and the
 * status is written exactly as without the investigator.
 */
export function acceptGate(s: AdvisorState | null): AcceptGate {
  if (!s?.viewer.canRead) return { kind: 'none' }
  const view = panelState(s)
  if (view.kind === 'live') return { kind: 'running', run: view.run, budgetMs: s.budgetMs }
  if (view.kind !== 'finished' && view.kind !== 'stale') return { kind: 'none' }
  const rows = reviewRows(view.run)
  // A stale run's questions asked about an older text; like the panel, the dialog keeps them read-only.
  const questions = s.switches.on.C10 && view.kind === 'finished' ? openQuestions(view.run) : []
  return rows.length > 0 || questions.length > 0
    ? { kind: 'review', run: view.run, rows, questions, stale: view.kind === 'stale' }
    : { kind: 'none' }
}
