// The **fetch provider** (DESIGN-0021 §mock | real seam) — the real path, behind the seam. It implements
// the same `ActivityService` contract against the governed, audited, **role-scoped** `/api/activity` BFF.
// Every call carries the demo bearer (resolved lazily so it reflects the current session); the backend
// resolves the principal from the token and scopes the read server-side, so the role gate can't be
// forged from the client (DESIGN-0014-A). The demo runs on the mock; selecting this is a config change.

import type {
  ActivityPage,
  ActivityQuery,
  ActivityRecord,
  ActivityService,
  ActivityTrace,
} from './contract'
import { apiAt } from '@/api'

function qs(query: ActivityQuery): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

export function createFetchActivityService(token: () => string | null): ActivityService {
  const call = apiAt('/api/activity', { token, errorText: 'status' })

  return {
    getRecords: (query) => call<ActivityPage>(`/records${qs(query)}`),
    getTrace: (correlationId) => call<ActivityTrace>(`/trace/${encodeURIComponent(correlationId)}`),
    getRecord: (id) => call<ActivityRecord>(`/record/${encodeURIComponent(id)}`),
  }
}
