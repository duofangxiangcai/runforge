import { apiFetch } from '@/api'
import type { IntegrationSettingsService } from './contract'

// Admin-only BFF over `/api/integration-settings`, authenticated by the session bearer token.
const base = '/api/integration-settings'

export const integrationSettingsService: IntegrationSettingsService = {
  list: () => apiFetch(base),
  save: (key, value, confirmTokens) =>
    apiFetch(`${base}/${key}`, {
      method: 'PUT',
      body: confirmTokens ? { value, confirmTokens } : { value },
    }),
  reset: (key, confirmTokens) =>
    apiFetch(`${base}/${key}`, {
      method: 'DELETE',
      ...(confirmTokens ? { query: { confirmTokens: confirmTokens.join(',') } } : {}),
    }),
  test: (group) => apiFetch(`${base}/test/${group}`, { method: 'POST' }),
  lookup: (kind, search, project) =>
    apiFetch(`${base}/gitlab/lookup`, {
      query: { kind, search: search ?? '', ...(project ? { project } : {}) },
    }),
}
