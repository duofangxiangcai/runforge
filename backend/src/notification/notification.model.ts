export type NotificationKind =
  | 'approval.overdue'
  | 'approval.escalated'
  | 'docs.draft.abandoned'
  | 'announcement.broadcast'
  | 'station0.gate.opened'
  | 'station0.gate.stalled'
  | 'approval.requested'
  | 'approval.cc'
  | 'approval.reassigned'
  | 'jobrun.blocked'
  | 'manual.station.waiting'
  | 'manual.claim.revoked'
  | 'gate.waiting'
  | 'jobrun.suspended'
  | 'escalation.awaiting-answer'
  | 'production.alert'
  | 'kb.freshness'
  | 'signal.alert'
  | 'jobrun.suspended.stalled'
  | 'infrastructure.outage'
  | 'ci.verdict.alert'
  // EXT's NotifyPort (site-local channel): workflow notifications from the outbox drain.
  | 'workflow.notice'

export type NotificationChannel = 'inbox' | 'teams'

// A channel is addressed either once per RECIPIENT or once per NOTIFICATION, and the two are not
// interchangeable. The inbox is a person's own list, so eighty recipients means eighty items. Teams
// is ONE shared channel behind one webhook (`teams.sender.ts`), so eighty recipients still means one
// card — looping recipients × channels there posts the same Adaptive Card eighty times into the same
// conversation. Declared here as data rather than as an `if (channel === 'teams')` in the drain, so
// a channel added later has to state which kind it is.
export const CHANNEL_SCOPE: Record<NotificationChannel, 'recipient' | 'notification'> = {
  inbox: 'recipient',
  teams: 'notification',
}

// The subscriber id a channel-scoped delivery is filed under. `notification_delivery`'s unique key
// is `(notification_id, subscriber_id, channel)`, so one row per notification for a shared channel
// needs a subscriber id that belongs to the notification rather than to a person — and then the
// constraint itself enforces "at most one card", which is stronger and more honest than suppressing
// duplicates at send time. It can never collide with a real subscriber id: those are `users.id`
// rendered as a decimal string (`audience-resolution.ts`), and this is not a number.
export const CHANNEL_DELIVERY_SUBSCRIBER_ID = '__channel__'

export type NotificationAudience =
  | { kind: 'principal'; principal: string }
  | { kind: 'role'; role: string }
  | { kind: 'everyone' }

// `skipped` sits beside `failed` deliberately: a preference suppressing a channel is the system
// working as configured, and logging it as a failure sends somebody looking for an outage that is
// not there. Novu's JobStatusEnum draws the same line.
export type DeliveryStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'canceled'

export type ExecutionStatus = 'success' | 'warning' | 'failed' | 'pending' | 'queued'

export interface ChannelPreference {
  enabled: boolean
}

// Novu's WorkflowPreferences shape, verbatim. A channel absent from `channels` falls back to `all`,
// which is what stops a channel added later from reading as "everyone opted out".
export interface Preference {
  all: { enabled: boolean; readOnly: boolean }
  channels: Partial<Record<NotificationChannel, ChannelPreference>>
}
