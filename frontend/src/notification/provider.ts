// The real seam: a fetch provider over `/api/notifications` (docs/api/notifications.openapi.yaml),
// following the same shape as activity/fetchProvider.ts and terminal/fetchProvider.ts — every call
// carries the current session's bearer, resolved lazily via `token()` so it always reflects who is
// signed in. The stream is `EventSource` over `/notifications/stream`, matching the spec's bare
// `changed` event with no payload: one read path (list/count), never two that can disagree.

import type {
  BulkResult,
  KindPreference,
  ListNotificationsQuery,
  Notification,
  NotificationCounts,
  NotificationPage,
  NotificationPreferences,
  NotificationProvider,
  Preference,
  PreferenceInput,
} from './contract'
import { fetchStreamTicket } from '@/auth/streamTicket'
import { apiAt } from '@/api'

function qs(query: ListNotificationsQuery): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

// How a dropped notification stream comes back: after STREAM_RECONNECT_BASE_MS, doubling with every
// failure in a row up to STREAM_RECONNECT_MAX_MS, each delay jittered down to half so that many tabs
// do not reconnect in step. After STREAM_MAX_FAILURES failures in a row (a route that keeps refusing,
// a backend that is down) it stops until the tab is looked at again (focus, or becoming visible). A
// stream that opened resets the count.
export const STREAM_RECONNECT_BASE_MS = 5_000
export const STREAM_RECONNECT_MAX_MS = 5 * 60_000
export const STREAM_MAX_FAILURES = 5

function reconnectDelay(failures: number): number {
  const backoff = Math.min(
    STREAM_RECONNECT_MAX_MS,
    STREAM_RECONNECT_BASE_MS * 2 ** Math.max(0, failures - 1),
  )
  return Math.round(backoff * (0.5 + Math.random() / 2))
}

export function createFetchNotificationProvider(token: () => string | null): NotificationProvider {
  const call = apiAt('/api/notifications', { token, errorText: 'status' })

  const preferenceCall = apiAt('/api/notification-preferences', { token, errorText: 'status' })

  const patch = <T>(path: string, body?: unknown) => call<T>(path, { method: 'PATCH', body })
  const post = <T>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body })

  return {
    list: (query) => call<NotificationPage>(`${qs(query)}`),
    count: () => call<NotificationCounts>('/count'),
    markSeen: (ids) => post<BulkResult>('/seen', { ids }),
    markRead: (id) => patch<Notification>(`/${encodeURIComponent(id)}/read`),
    markUnread: (id) => patch<Notification>(`/${encodeURIComponent(id)}/unread`),
    archive: (id) => patch<Notification>(`/${encodeURIComponent(id)}/archive`),
    unarchive: (id) => patch<Notification>(`/${encodeURIComponent(id)}/unarchive`),
    snooze: (id, until) => patch<Notification>(`/${encodeURIComponent(id)}/snooze`, { until }),
    unsnooze: (id) => patch<Notification>(`/${encodeURIComponent(id)}/unsnooze`),
    markAllRead: () => post<BulkResult>('/read', { all: true }),
    archiveRead: () => post<BulkResult>('/read-archive'),

    // `EventSource` cannot carry an Authorization header, so the stream URL carries a one-time
    // ticket (auth/streamTicket.ts), never the session bearer. EventSource's own reconnect would
    // replay the spent ticket, so a dropped stream is closed and reopened here, after a pause, with a
    // fresh ticket, backing off and eventually parking (see STREAM_RECONNECT_BASE_MS). Signed out,
    // nothing is opened.
    subscribe(onChange) {
      let source: EventSource | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      let stopped = false
      let failures = 0
      let parked = false
      const retry = () => {
        if (stopped) return
        failures++
        if (failures >= STREAM_MAX_FAILURES) {
          parked = true
          return
        }
        timer = setTimeout(() => void connect(), reconnectDelay(failures))
      }
      // A parked stream resumes when somebody looks at the tab again.
      const resume = () => {
        if (stopped || !parked) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        parked = false
        failures = 0
        void connect()
      }
      window.addEventListener('focus', resume)
      document.addEventListener('visibilitychange', resume)
      const connect = async () => {
        const auth = token()
        if (stopped || !auth) return
        let ticket: string
        try {
          ticket = await fetchStreamTicket(auth, 'notifications')
        } catch {
          retry()
          return
        }
        if (stopped) return
        const opened = new EventSource(
          `/api/notifications/stream?ticket=${encodeURIComponent(ticket)}`,
        )
        opened.addEventListener('changed', () => onChange())
        opened.onopen = () => {
          failures = 0
        }
        opened.onerror = () => {
          opened.close()
          if (source === opened) source = null
          retry()
        }
        source = opened
      }
      void connect()
      return () => {
        stopped = true
        if (timer !== undefined) clearTimeout(timer)
        window.removeEventListener('focus', resume)
        document.removeEventListener('visibilitychange', resume)
        source?.close()
      }
    },

    listPreferences: () => preferenceCall<NotificationPreferences>(''),
    updateGlobalPreference: (input: PreferenceInput) =>
      preferenceCall<Preference>('', { method: 'PATCH', body: input }),
    updateKindPreference: (kind: string, input: PreferenceInput) =>
      preferenceCall<KindPreference>(`/${encodeURIComponent(kind)}`, {
        method: 'PATCH',
        body: input,
      }),
  }
}
