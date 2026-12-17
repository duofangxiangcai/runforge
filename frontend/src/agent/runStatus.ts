import type { RunStatus } from './types'
import { useAuthStore } from '@/stores/auth'

// Pure run-status presentation helpers (DESIGN-0015 §RunStatus) — unit-tested without the DOM.

// A run is "active" while the executor still owns it; the runs list polls only while any run is active.
// A Record rather than a list, so a new RunStatus member is a type error here until it is classified.
const ACTIVE: Readonly<Record<RunStatus, boolean>> = {
  queued: true,
  running: true,
  done: false,
  error: false,
  escalated: false,
}

export function isActive(status: RunStatus): boolean {
  return ACTIVE[status]
}

export function anyActive(statuses: RunStatus[]): boolean {
  return statuses.some(isActive)
}

// The bearer for the app's backend calls: the token of the server-side session the backend opened at
// sign-in, as the auth store holds it. Null when signed out. The name and the `username` parameter
// are kept only so the many call sites need not change; the parameter is ignored on purpose, because
// a bearer derived from a user name is exactly what anyone could compute.
export function demoToken(_username?: string): string | null {
  return useAuthStore().token ?? null
}
