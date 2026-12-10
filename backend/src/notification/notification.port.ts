import type { Pool } from 'pg'
import type {
  NotificationAudience,
  NotificationChannel,
  NotificationKind,
} from './notification.model'

export type QueryRunner = Pick<Pool, 'query'>

export interface NotificationEvent {
  kind: NotificationKind
  // Required, not optional. The sweep tick re-runs, so a producer publishes the same ending again on
  // its next pass; InMemoryAbandonNotices already states the rule this creates.
  dedupeKey: string
  audience: NotificationAudience
  subject: { title: string; summary: string }
  // An in-app path. Absolute URLs are built at delivery time from the configured external base: a
  // Teams card drops a button whose URL is empty and reports nothing.
  link: string | null
  actor?: { name: string; avatar?: string }
  severity?: 'info' | 'warning' | 'critical'
  tags?: string[]
  // A per-event NARROWING of `KIND_DEFAULTS[kind].channels`, never a widening — omitted means the
  // kind's own defaults apply unchanged. The drain (`notification-drain.service.ts`) intersects this
  // with the kind's channels rather than using it on its own, so a producer cannot address a channel
  // the kind was never meant to use. `BroadcastController` is the first caller that sets it
  // (docs/api/notifications.openapi.yaml's `BroadcastRequest.channels`); every other producer leaves
  // it undefined and gets the kind's ordinary channel set.
  channels?: NotificationChannel[]
}

// The one outlet. No caller reaches a channel directly; this backend is built from ports throughout
// (ProductionAlertPort, GitLabWorkflowPort, DeployReadPort, CLARIFICATION_STATE_PORT).
//
// `publish` writes one row and returns. It does NOT deliver: delivery must never be able to slow or
// fail the business action that caused it, which stall.ts states as a rule.
export interface NotificationPort {
  // `runner` enlists the write in the caller's transaction — no business change, no notification;
  // business change, guaranteed notification.
  publish(event: NotificationEvent, runner?: QueryRunner): Promise<void>
}

export const NOTIFICATION_PORT = 'NOTIFICATION_PORT'
