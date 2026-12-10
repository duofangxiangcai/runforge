// The KPI cards' reads against the governed, audited `/api/ai-ops` BFF (role-redacted server-side).
// Every call carries the demo bearer (resolved lazily so it reflects the current session); the backend
// resolves the principal from the token and audits each read, so the role gate can't be forged.

import type { AiOpsService, CommitTagView, CoverageView, MrCycleTimeView } from './contract'
import { CoverageNotReadyError } from './contract'
import { ApiError, apiFetch, readRequiredJson } from '@/api'

// A read that hangs would keep its card's loading flag set for good. The live GitLab-backed reads
// (commit tag, MR cycle time) are the slowest, so the bound is generous. The Admin refresh POST waits
// on a server-side recompute and stays unbounded.
const READ_TIMEOUT_MS = 60_000

export function createFetchAiOpsService(token: () => string | null): AiOpsService {
  // `snapshotRead`: the route answers 503 until its snapshot or source exists, which the store shows as
  // "not collected yet" / "not configured". Any other route's 503 is an ordinary failure.
  async function call<T>(
    path: string,
    {
      method = 'GET',
      snapshotRead = false,
    }: { method?: 'GET' | 'POST'; snapshotRead?: boolean } = {},
  ): Promise<T> {
    try {
      const res = await apiFetch<Response>(`/api/ai-ops${path}`, {
        method,
        token,
        parse: 'response',
        timeoutMs: method === 'GET' ? READ_TIMEOUT_MS : 0,
      })
      return await readRequiredJson<T>(res)
    } catch (err) {
      // A snapshot read's 503 before the first snapshot exists → a distinct "not collected yet"
      // signal (DESIGN-0018). A write's 503 is a refusal with its own reason (the refresh trigger not
      // being configured), so it stays an ApiError carrying the server's sentence for the card to show.
      if (err instanceof ApiError && err.status === 503 && snapshotRead) {
        throw new CoverageNotReadyError()
      }
      throw err
    }
  }

  return {
    getCoverage: () => call<CoverageView>('/coverage', { snapshotRead: true }),
    refreshCoverage: () => call<CoverageView>('/coverage/refresh', { method: 'POST' }),
    getCommitTag: () => call<CommitTagView>('/commit-tag', { snapshotRead: true }),
    getMrCycleTime: () => call<MrCycleTimeView>('/mr-cycle-time', { snapshotRead: true }),
  }
}
