// The notification-centre contract — one TypeScript shape per schema in
// docs/api/notifications.openapi.yaml, plus the `NotificationProvider` seam the store talks to.
//
// `seen` and `read` are independent throughout (see the spec's top-level description): listing sets
// `seen`, only acting sets `read`. Archiving is the one exception and sets both.

export interface NotificationActor {
  name: string
  avatar: string | null
}

export interface NotificationCta {
  label: string
  url: string
}

export type NotificationSeverity = 'info' | 'warning' | 'critical' | null

export interface Notification {
  id: string
  kind: string
  title: string
  summary: string
  // An in-app path, or null when the notification refers to nothing that can be opened.
  link: string | null
  seen: boolean
  read: boolean
  archived: boolean
  firstSeenAt: string | null
  lastSeenAt: string | null
  lastReadAt: string | null
  archivedAt: string | null
  snoozedUntil: string | null
  completedAt: string | null
  severity: NotificationSeverity
  tags: string[]
  actor: NotificationActor | null
  cta: NotificationCta[]
  createdAt: string
}

export interface NotificationPage {
  items: Notification[]
  nextCursor: string | null
}

export interface NotificationCounts {
  unseen: number
  unread: number
}

export interface BulkResult {
  changed: number
}

export interface ListNotificationsQuery {
  read?: boolean
  archived?: boolean
  snoozed?: boolean
  kind?: string
  cursor?: string
  limit?: number
}

export interface PreferenceChannel {
  enabled: boolean
}

export interface Preference {
  all: { enabled: boolean; readOnly: boolean }
  // A channel absent here falls back to `all`, so a channel added later does not read as opted out.
  channels: {
    inbox?: PreferenceChannel
    teams?: PreferenceChannel
  }
}

export interface KindPreference {
  kind: string
  title: string
  preference: Preference
}

export interface PreferenceInput {
  all?: { enabled?: boolean }
  channels?: {
    inbox?: { enabled?: boolean }
    teams?: { enabled?: boolean }
  }
}

export interface NotificationPreferences {
  global: Preference
  kinds: KindPreference[]
}

// A carried HTTP status, the way the fetch provider's errors surface it — the store's 503-means-
// "no notification configuration here" rule reads `.status` off whatever `list`/`count` rejects with.
export interface HttpFailure {
  status: number
}

// The seam the store talks to. The fetch implementation is `provider.ts`; tests inject a stub built
// from the same shape (see notifications.spec.ts's `provider()` helper) — the backend routes this
// implements do not exist yet, which is fine because the store never imports the fetch provider
// itself.
export interface NotificationProvider {
  list(query: ListNotificationsQuery): Promise<NotificationPage>
  count(): Promise<NotificationCounts>
  markSeen(ids: string[]): Promise<BulkResult>
  markRead(id: string): Promise<Notification>
  markUnread(id: string): Promise<Notification>
  archive(id: string): Promise<Notification>
  unarchive(id: string): Promise<Notification>
  snooze(id: string, until: string): Promise<Notification>
  unsnooze(id: string): Promise<Notification>
  markAllRead(): Promise<BulkResult>
  archiveRead(): Promise<BulkResult>
  // A bare "something changed" signal — no payload, matching the SSE route's own `changed` event.
  // Returns an unsubscribe function.
  subscribe(onChange: () => void): () => void
  listPreferences(): Promise<NotificationPreferences>
  updateGlobalPreference(input: PreferenceInput): Promise<Preference>
  updateKindPreference(kind: string, input: PreferenceInput): Promise<KindPreference>
}
