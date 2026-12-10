import { apiAt } from '@/api'
import type {
  AiProviderInput,
  AiProviderView,
  GatewayCallView,
  GatewayModelPrice,
  GatewayStateView,
  GatewayRouteView,
  ImportReportEntry,
  RouteRow,
  TestResult,
} from './types'

// The AI-providers REST client (REQ-0030). Every call carries the demo bearer (resolved lazily via
// the injected `token()` so it always reflects the current session); the backend resolves the
// principal from that token — the client never sends an identity. Non-2xx responses throw.

export interface AiProviderApi {
  list(): Promise<AiProviderView[]>
  get(id: string): Promise<AiProviderView>
  create(body: AiProviderInput): Promise<AiProviderView>
  update(id: string, body: AiProviderInput): Promise<AiProviderView>
  setCredential(id: string, credential: string): Promise<AiProviderView>
  disable(id: string): Promise<AiProviderView>
  remove(id: string): Promise<{ deleted: string }>
  test(id: string): Promise<TestResult>
  // The gateway page. Route ids contain ':' and '*', so each goes through `at` too.
  routes(): Promise<GatewayRouteView[]>
  setRoute(purpose: string, providerId: string, modelId: string): Promise<RouteRow>
  undoRoute(purpose: string): Promise<RouteRow | null>
  clearRoute(purpose: string): Promise<{ cleared: string }>
  setGroupRoute(
    group: string,
    providerId: string,
    modelId: string,
  ): Promise<{
    before: RouteRow | null
    after: RouteRow | null
    kept: { purposeId: string; reason: string }[]
  }>
  state(): Promise<GatewayStateView>
  calls(outcome?: string, limit?: number): Promise<GatewayCallView[]>
  importReport(): Promise<{ importedAt: string | null; entries: ImportReportEntry[] }>
  setVerificationMode(on: boolean): Promise<{ verificationMode: boolean }>
  clearBlock(id: string): Promise<{ cleared: string }>
  takeOverLock(): Promise<{ result: 'taken' }>
  prices(id: string): Promise<GatewayModelPrice[]>
  savePrices(id: string, models: GatewayModelPrice[]): Promise<GatewayModelPrice[]>
}

export function createAiProviderApi(token: () => string | null): AiProviderApi {
  const call = apiAt('/api/ai-providers', { token, errorText: 'status' })
  // An id is one path segment: a '/', '?' or '#' in it must not change which resource is addressed.
  const at = (id: string) => `/${encodeURIComponent(id)}`

  return {
    list: () => call<AiProviderView[]>(''),
    get: (id) => call<AiProviderView>(at(id)),
    create: (body) => call<AiProviderView>('', { method: 'POST', body }),
    update: (id, body) => call<AiProviderView>(at(id), { method: 'PUT', body }),
    setCredential: (id, credential) =>
      call<AiProviderView>(`${at(id)}/credential`, {
        method: 'PUT',
        body: { credential },
      }),
    disable: (id) => call<AiProviderView>(`${at(id)}/disable`, { method: 'POST' }),
    remove: (id) => call<{ deleted: string }>(at(id), { method: 'DELETE' }),
    test: (id) => call<TestResult>(`${at(id)}/test`, { method: 'POST' }),
    routes: () => call<GatewayRouteView[]>('/routes'),
    setRoute: (purpose, providerId, modelId) =>
      call<RouteRow>(`/routes${at(purpose)}`, { method: 'PUT', body: { providerId, modelId } }),
    undoRoute: (purpose) => call<RouteRow | null>(`/routes${at(purpose)}/undo`, { method: 'POST' }),
    clearRoute: (purpose) =>
      call<{ cleared: string }>(`/routes${at(purpose)}`, { method: 'DELETE' }),
    setGroupRoute: (group, providerId, modelId) =>
      call(`/routes/group${at(group)}`, { method: 'PUT', body: { providerId, modelId } }),
    state: () => call<GatewayStateView>('/state'),
    calls: (outcome, limit) => {
      const q = new URLSearchParams()
      if (outcome) q.set('outcome', outcome)
      if (limit) q.set('limit', String(limit))
      return call<GatewayCallView[]>(`/calls${q.size ? `?${q}` : ''}`)
    },
    importReport: () => call('/import-report'),
    setVerificationMode: (on) =>
      call('/settings', { method: 'PUT', body: { verificationMode: on } }),
    clearBlock: (id) => call<{ cleared: string }>(`${at(id)}/clear-block`, { method: 'POST' }),
    takeOverLock: () => call('/gateway-lock/takeover', { method: 'POST' }),
    prices: (id) => call<GatewayModelPrice[]>(`${at(id)}/prices`),
    savePrices: (id, models) =>
      call<GatewayModelPrice[]>(`${at(id)}/prices`, { method: 'PUT', body: { models } }),
  }
}
