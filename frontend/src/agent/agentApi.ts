import type {
  AgentCatalogEntry,
  BindingDefault,
  Capability,
  RunRecord,
  StartRunBody,
} from './types'
import { ApiError, apiFetch, type ApiFetchOptions } from '@/api'

// The agent feature's REST client. Every call carries the demo bearer (resolved lazily via the
// injected `token()` so it always reflects the current session). The backend resolves the principal
// from that token — the client never sends an identity (DESIGN-0014-A; attribution cannot be forged).

// Both reads are polls (the runs list and the by-id run); a stuck one gives up after 30 s.
const POLL_TIMEOUT_MS = 30_000

export interface AgentApi {
  agents(localOnly: boolean): Promise<AgentCatalogEntry[]>
  bindings(): Promise<BindingDefault[]>
  saveBinding(
    capability: Capability,
    body: Pick<BindingDefault, 'agentId' | 'promptRef' | 'skills' | 'localOnly'>,
  ): Promise<BindingDefault>
  startRun(body: StartRunBody): Promise<RunRecord>
  listRuns(signal?: AbortSignal): Promise<RunRecord[]>
  getRun(id: string, signal?: AbortSignal): Promise<RunRecord>
}

export function createAgentApi(token: () => string | null): AgentApi {
  async function call<T>(path: string, init?: ApiFetchOptions): Promise<T> {
    try {
      return await apiFetch<T>(`/api/agent${path}`, { ...init, token, errorText: 'status' })
    } catch (e) {
      // The backend says why in `message` (e.g. no binding for this task); show that, not just the code.
      if (e instanceof ApiError && e.kind !== 'network' && e.kind !== 'aborted' && e.status > 0) {
        const m = (e.body as { message?: string | string[] } | null)?.message
        const reason = Array.isArray(m) ? m.join(', ') : m
        if (reason) e.message = `${e.status} ${reason}`
      }
      throw e
    }
  }

  return {
    agents: (localOnly) =>
      call<AgentCatalogEntry[]>(`/agents${localOnly ? '?localOnly=true' : ''}`),
    bindings: () => call<BindingDefault[]>('/bindings'),
    saveBinding: (capability, body) =>
      call<BindingDefault>(`/bindings/${capability}`, {
        method: 'PUT',
        body,
      }),
    startRun: (body) => call<RunRecord>('/runs', { method: 'POST', body }),
    listRuns: (signal) => call<RunRecord[]>('/runs', { signal, timeoutMs: POLL_TIMEOUT_MS }),
    getRun: (id, signal) =>
      call<RunRecord>(`/runs/${encodeURIComponent(id)}`, { signal, timeoutMs: POLL_TIMEOUT_MS }),
  }
}
