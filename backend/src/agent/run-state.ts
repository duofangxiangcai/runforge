import type { RunStatus } from './agent-shape'

// The run state machine (DESIGN-0015 §Run state machine) — pure. A run starts `queued`, the worker
// moves it to `running`, and it settles in exactly one terminal state: `done` (wrote back), `error`
// (model/tool failed), or `escalated` (a sensitive code result handed to a human, never `ai-auto`).
// Terminal states have no successors — a settled run is immutable.

const TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: ['running'],
  running: ['done', 'error', 'escalated'],
  done: [],
  error: [],
  escalated: [],
}

// The statuses are typed, but a persisted or deserialised one is only *claimed* to be a `RunStatus`;
// an unrecognised one has no successors (answers `false`) rather than crashing the lookup.
function successors(status: RunStatus): readonly RunStatus[] | undefined {
  return Object.hasOwn(TRANSITIONS, status) ? TRANSITIONS[status] : undefined
}

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return successors(from)?.includes(to) ?? false
}

// An unrecognised status is not terminal: it is not a settled run, it is bad data.
export function isTerminal(status: RunStatus): boolean {
  return successors(status)?.length === 0
}

// A refused move as its own type, so a caller can tell a domain violation (a settled run asked to
// move again) apart from a programming fault, e.g. to answer 409 instead of 500.
export class IllegalRunTransitionError extends Error {
  constructor(
    readonly from: RunStatus,
    readonly to: RunStatus,
  ) {
    super(`Illegal run transition: ${from} → ${to}`)
    this.name = 'IllegalRunTransitionError'
  }
}

export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) {
    throw new IllegalRunTransitionError(from, to)
  }
}
