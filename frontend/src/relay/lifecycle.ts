// What is left of the relay state machine: the lifecycle lock.
//
// The transition machine that used to live here is gone. ERPNext runs no state machine — `status` is
// a plain Link field to `HD Ticket Status`, so every status it knows is reachable from every other
// one — and the detail panel now sets the status directly from that vocabulary. Mirroring a stricter
// machine in the client bought nothing: the rules were unenforceable (the BFF wrote whatever action
// arrived) and the status picker sat right next to the buttons offering a second, unguarded path to
// the same field.
//
// `isLifecycleLocked` survives untouched pending its own pass.

import type { RelayStatus } from './contract'

// ---- Lifecycle lock (DESIGN-0008 §Lifecycle lock) ---------------------------------------------
// Only `Open` leaves the requirement core editable; every other status freezes it (an allowlist, not a
// "status ≥ Accepted" order, since ERPNext's statuses have none). Later changes go through the thread
// or a new ticket. The renderer disables these fields and the provider rejects edits to them.

const UNLOCKED_STATES: ReadonlySet<RelayStatus> = new Set<RelayStatus>(['Open'])

export function isLifecycleLocked(status: RelayStatus): boolean {
  return !UNLOCKED_STATES.has(status)
}
