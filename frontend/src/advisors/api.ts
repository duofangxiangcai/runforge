import { apiAt } from '@/api'
import { defaultProviderMode, type ProviderMode } from '@/providerMode'
import {
  ENV_INVESTIGATOR,
  TICKET_INVESTIGATOR,
  type AdvisorService,
  type AdvisorState,
  type AdvisorSuggestion,
} from './contract'
import { MockAdvisorService } from './mockProvider'

// The client of `/api/advisors` (backend `advisors/review/advisor-review.controller.ts`). Every
// call carries the session's bearer; a refusal (403 viewer re-check, 409 lock, 400 reason missing)
// rejects with the server's sentence, which the panel shows as it is.

export function createFetchAdvisorService(agent = TICKET_INVESTIGATOR): AdvisorService {
  const call = apiAt('/api/advisors')
  const post = <T>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body })
  return {
    // Polled while a run is live, so it gives up rather than stacking requests.
    state: (subject) =>
      call<AdvisorState>('/state', {
        query: { subject, agent },
        timeoutMs: 30_000,
      }),
    start: (subject, force, extra) =>
      post('/runs', { agent, subject, ...(force ? { force: true } : {}), ...extra }),
    cancel: (runId) => post(`/runs/${runId}/cancel`),
    decide: (id, decision, reason) =>
      post<AdvisorSuggestion>(`/suggestions/${id}/decide`, {
        decision,
        ...(reason ? { reason } : {}),
      }),
    answer: (id, text) =>
      post<{ suggestion: AdvisorSuggestion; amend: AdvisorSuggestion }>(
        `/suggestions/${id}/answer`,
        { text },
      ),
    record: (id, result, text) => post(`/suggestions/${id}/record`, { result, text }),
    copied: (id) => post(`/suggestions/${id}/copied`),
    commit: (runId, suggestionIds) => post('/commits', { runId, suggestionIds }),
    skipOpen: (runId) => post(`/runs/${runId}/skip-open`),
    postComment: (runId) => post(`/runs/${runId}/post-comment`),
  }
}

export function createAdvisorService(
  mode: ProviderMode,
  agent = TICKET_INVESTIGATOR,
): AdvisorService {
  return mode === 'real' ? createFetchAdvisorService(agent) : new MockAdvisorService(agent)
}

let service: AdvisorService | null = null

/** The app's one advisor client, chosen by `VITE_PROVIDER_MODE` like every other feature's. */
export function advisorService(): AdvisorService {
  service ??= createAdvisorService(defaultProviderMode)
  return service
}

let envService: AdvisorService | null = null

/** The environment investigator's client: the same routes, the other agent. */
export function envAdvisorService(): AdvisorService {
  envService ??= createAdvisorService(defaultProviderMode, ENV_INVESTIGATOR)
  return envService
}
