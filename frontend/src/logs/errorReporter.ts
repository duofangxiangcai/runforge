import type { App } from 'vue'
import { useAuthStore } from '@/stores/auth'
import type { ApiError } from '@/api/ApiError'
import { syncLogStatusWithSession } from './status'

// Browser error reporter: batches uncaught errors and sends them to `POST /api/logs/client`. It is
// installed only when the backend log system is on (see `logs/status.ts`). Reports are best effort:
// a failed send is dropped, never retried and never reported itself.

export interface ClientReport {
  kind: 'vue-error' | 'window-error' | 'unhandledrejection' | 'api-error'
  message: string // <= 2000
  stack?: string // <= 8000
  route: string // <= 500
  requestId?: string // UUID
  status?: number
  at: string
}

/** `keepalive` only for the flush on pagehide: it is what lets that request outlive the page. */
export type SendReports = (
  body: { reports: ClientReport[] },
  options: { keepalive: boolean },
) => Promise<void>

const FLUSH_MS = 5000
const MAX_REPORTS = 50
const MAX_BATCH = 20 // the backend accepts 1..20 reports per request
// A keepalive request whose body (summed over all in-flight keepalive requests) exceeds 64 KiB is
// refused by the browser; the backend's JSON limit is 100 KB. 60 000 bytes stays under both.
const MAX_BATCH_BYTES = 60_000
const ENVELOPE_BYTES = '{"reports":[]}'.length

// The installed reporter's enqueue, so `reportApiError` (called from apiFetch) reaches it.
let enqueueActive: ((report: ClientReport) => void) | null = null

const utf8 = new TextEncoder()

/**
 * Splits the queue into request bodies of at most MAX_BATCH reports and MAX_BATCH_BYTES serialized
 * bytes. A single report above the byte budget still goes alone: the backend accepts it.
 */
export function splitIntoBatches(queue: ClientReport[]): ClientReport[][] {
  const batches: ClientReport[][] = []
  let batch: ClientReport[] = []
  let bytes = ENVELOPE_BYTES
  for (const report of queue) {
    const size = utf8.encode(JSON.stringify(report)).length
    // `+ 1`: the comma before every report but the first.
    if (batch.length && (batch.length === MAX_BATCH || bytes + size + 1 > MAX_BATCH_BYTES)) {
      batches.push(batch)
      batch = []
      bytes = ENVELOPE_BYTES
    }
    bytes += batch.length ? size + 1 : size
    batch.push(report)
  }
  if (batch.length) batches.push(batch)
  return batches
}

export function defaultSend(
  body: { reports: ClientReport[] },
  { keepalive }: { keepalive: boolean },
): Promise<void> {
  const token = useAuthStore().token
  return fetch('/api/logs/client', {
    method: 'POST',
    keepalive,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }).then(() => undefined)
}

function describeError(e: unknown): { message: string; stack?: string } {
  if (e instanceof Error) return { message: e.message || e.name, stack: e.stack }
  return { message: typeof e === 'string' ? e : String(e) }
}

function build(kind: ClientReport['kind'], e: unknown, extra: Partial<ClientReport> = {}) {
  const { message, stack } = describeError(e)
  const report: ClientReport = {
    kind,
    message: message.slice(0, 2000),
    route: window.location.pathname.slice(0, 500),
    at: new Date().toISOString(),
    ...extra,
  }
  if (stack) report.stack = stack.slice(0, 8000)
  return report
}

export function installErrorReporter(app: App, send: SendReports = defaultSend): () => void {
  let queue: ClientReport[] = []
  let seen = new Set<string>()
  let total = 0

  const enqueue = (report: ClientReport) => {
    if (total >= MAX_REPORTS) return
    const key = `${report.kind}\n${report.message}\n${report.stack ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    queue.push(report)
    total++
  }

  const flush = (keepalive: boolean) => {
    if (queue.length === 0) return
    const batches = splitIntoBatches(queue)
    queue = []
    seen = new Set()
    for (const reports of batches) {
      try {
        send({ reports }, { keepalive }).catch(() => undefined)
      } catch {
        // dropped silently
      }
    }
  }

  const previousHandler = app.config.errorHandler
  app.config.errorHandler = (err, instance, info) => {
    enqueue(build('vue-error', err))
    if (previousHandler) previousHandler(err, instance, info)
    else console.error(err)
  }
  const onError = (ev: ErrorEvent) => enqueue(build('window-error', ev.error ?? ev.message))
  const onRejection = (ev: PromiseRejectionEvent) => enqueue(build('unhandledrejection', ev.reason))
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  const onPageHide = () => flush(true)
  window.addEventListener('pagehide', onPageHide)
  const timer = setInterval(() => flush(false), FLUSH_MS)
  enqueueActive = enqueue

  return () => {
    clearInterval(timer)
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    window.removeEventListener('pagehide', onPageHide)
    app.config.errorHandler = previousHandler
    if (enqueueActive === enqueue) enqueueActive = null
  }
}

// Called by apiFetch for every failed call; only a network failure or a 5xx is worth a report.
export function reportApiError(err: ApiError, requestId: string): void {
  if (!enqueueActive) return
  if (err.kind !== 'network' && err.status < 500) return
  enqueueActive(build('api-error', err, { requestId, status: err.status }))
}

// Installs the reporter while a signed-in user has the backend log system on, and removes it on
// sign-out or when the system is off. Returns the stop function.
export function installReporterWhileEnabled(app: App, send?: SendReports): () => void {
  let uninstall: (() => void) | null = null
  const stopSync = syncLogStatusWithSession((s) => {
    uninstall?.()
    uninstall = s.enabled ? installErrorReporter(app, send) : null
  })
  return () => {
    stopSync()
    uninstall?.()
    uninstall = null
  }
}
