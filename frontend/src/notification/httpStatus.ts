import type { HttpFailure } from './contract'

// Shared with the store and with every view that reads the notification-centre API directly
// (NotificationPreferencesView.vue — see its own comment for why it does not go through the store).
// A 503 means "this deployment has no notification configuration", never a failure to surface as an
// error banner; that rule has exactly one place to be true, so both call sites read it from here
// rather than each rolling its own status check.
function isHttpFailure(err: unknown): err is HttpFailure {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { status?: unknown }).status === 'number'
  )
}

export function httpStatus(err: unknown): number | undefined {
  return isHttpFailure(err) ? err.status : undefined
}

export function isNotConfigured(err: unknown): boolean {
  return httpStatus(err) === 503
}
