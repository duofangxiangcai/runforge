import { apiFetch, type ApiFetchOptions } from '@/api'
import type {
  ChainStep,
  ConnectorCredentialService,
  ConnectorCredentialStatus,
  ConnectorOutcomes,
} from './contract'

// The one place that leaves the SPA for a system's authorization page; specs mock it.
export function navigateTo(url: string): void {
  window.location.assign(url)
}

// Fetch provider over the governed `/api/connectors` BFF. The credential is write-only: store() sends
// apiKey/apiSecret, but the server only ever returns non-secret status. Authenticates to our backend
// with the session bearer token (same pattern as the terminal/activity providers).
export function createConnectorCredentialService(
  token: () => string | null,
): ConnectorCredentialService {
  const url = (id: string) => `/api/connectors/${id}/credential`

  const call = (connectorId: string, init: ApiFetchOptions = {}) =>
    apiFetch<ConnectorCredentialStatus>(url(connectorId), { ...init, token })

  return {
    getStatus: (connectorId) => call(connectorId),
    store: (connectorId, input) => call(connectorId, { method: 'PUT', body: input }),
    clear: (connectorId) => call(connectorId, { method: 'DELETE' }),
    // apiFetch uses fetch's default credentials ('same-origin'): the flow cookie set on the chain
    // response is accepted and sent back on the same origin, so no explicit credentials option.
    chain: (returnTo, only) =>
      apiFetch<ChainStep>('/api/connectors/oauth/chain', {
        method: 'POST',
        body: { returnTo, ...(only ? { only } : {}) },
        token,
        // The backend probes up to two systems at 3 s each; a hang must not hold the sign-in layer.
        timeoutMs: 15000,
      }),
    outcomes: () => apiFetch<ConnectorOutcomes>('/api/connectors/oauth/outcomes', { token }),
  }
}
