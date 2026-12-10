import { apiFetch } from '@/api'

// Refresh trigger + status fetchers for the knowledge reader (spec
// 2026-06-10-kb-permissions-incremental-refresh §6). The button POSTs a governed write; `merged`
// tells the caller their click joined an already-running refresh (the UI says so honestly).

export interface KbRefreshStatus {
  state: 'idle' | 'queued' | 'running'
  startedAt: string | null
  finishedAt: string | null
  lastReport: { created: number; updated: number; skipped: number; tombstoned: number } | null
  lastError: string | null
  asOf: string
  merged?: boolean
}

// The token getter goes through to `apiFetch`, which reads it right before the request. A failed
// call rejects with `ApiError`: its message is the sentence the backend wrote (e.g. "No GitLab
// credential configured"), falling back to the status line; `status`/`kind` tell the cases apart.
function call(path: string, method: string | undefined, token: () => string | null) {
  return apiFetch<KbRefreshStatus>(path, { method, token })
}

export const triggerRefresh = (token: () => string | null): Promise<KbRefreshStatus> =>
  call('/api/kb/refresh', 'POST', token)

export const fetchRefreshStatus = (token: () => string | null): Promise<KbRefreshStatus> =>
  call('/api/kb/refresh/status', undefined, token)
