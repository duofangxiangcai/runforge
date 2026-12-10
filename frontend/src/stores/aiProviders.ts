import { defineStore } from 'pinia'
import { createAiProviderApi, type AiProviderApi } from '@/ai/aiProviderApi'
import type {
  AiProviderInput,
  AiProviderView,
  GatewayCallView,
  GatewayModelPrice,
  GatewayRouteView,
  GatewayStateView,
  ImportReportEntry,
  TestResult,
} from '@/ai/types'
import { demoToken } from '@/agent/runStatus'
import { useAuthStore } from '@/stores/auth'
import { createRequestSequence, settleLatest } from '@/utils/asyncGuard'

// The AI providers store (REQ-0030 / DESIGN-0030). Holds the provider list and orchestrates the CRUD
// + credential + lifecycle (disable/enable/delete) + connectivity-test calls. The API client is built
// lazily from the current session's demo token so attribution always reflects the signed-in user.
let api: AiProviderApi | null = null
function providerApi(): AiProviderApi {
  api ??= createAiProviderApi(() => demoToken(useAuthStore().currentUser?.username))
  return api
}

interface AiProvidersState {
  list: AiProviderView[]
  loading: boolean
  // Raw message of the last failed load; empty when the last load worked.
  error: string
  // The gateway page (Routes, state strip, Usage tabs).
  routes: GatewayRouteView[]
  gatewayState: GatewayStateView | null
  stateError: string
  calls: GatewayCallView[]
  importReport: { importedAt: string | null; entries: ImportReportEntry[] } | null
}

const STATE_POLL_MS = 5000
// One sequence per read: a slower answer for an older request never lands over a newer one.
const routesSequence = createRequestSequence()
const stateSequence = createRequestSequence()
const callsSequence = createRequestSequence()
const importSequence = createRequestSequence()

export const useAiProvidersStore = defineStore('aiProviders', {
  state: (): AiProvidersState => ({
    list: [],
    loading: false,
    error: '',
    routes: [],
    gatewayState: null,
    stateError: '',
    calls: [],
    importReport: null,
  }),

  actions: {
    async load() {
      this.loading = true
      this.error = ''
      try {
        this.list = await providerApi().list()
      } catch (err) {
        // Keep the old list untouched; the view shows the error instead of an "empty" state.
        this.error = err instanceof Error && err.message ? err.message : 'Request failed'
      } finally {
        this.loading = false
      }
    },

    // Create (no existing row with this id) or update a provider. The optional credential is sent only
    // on create — on edit the existing secret is left untouched (it is rotated via `setCredential`).
    async save(provider: AiProviderInput) {
      const exists = this.list.some((p) => p.id === provider.id)
      const saved = exists
        ? await providerApi().update(provider.id, provider)
        : await providerApi().create(provider)
      this.upsert(saved)
      return saved
    },

    async setCredential(id: string, credential: string) {
      const saved = await providerApi().setCredential(id, credential)
      this.upsert(saved)
      return saved
    },

    async disable(id: string) {
      const saved = await providerApi().disable(id)
      this.upsert(saved)
      return saved
    },

    // No dedicated enable endpoint — re-enabling is a normal update with status flipped back. We send
    // the full provider shape (server ignores the derived fields) so nothing else changes.
    async enable(id: string): Promise<AiProviderView> {
      const current = this.list.find((p) => p.id === id)
      // Nothing to resend: a silent `undefined` would let the caller report a success that never
      // happened. Reload the list to see the row again.
      if (!current) throw new Error(`Provider ${id} is not in the loaded list`)
      const saved = await providerApi().update(id, { ...toInput(current), status: 'enabled' })
      this.upsert(saved)
      return saved
    },

    async remove(id: string) {
      await providerApi().remove(id)
      this.list = this.list.filter((p) => p.id !== id)
    },

    async test(id: string): Promise<TestResult> {
      const result = await providerApi().test(id)
      // Reflect the freshly recorded health on the row (lastTestStatus/latency/error live on the view).
      // Best effort: a failed refresh leaves the row's old health and must not hide the test outcome.
      await this.refreshOne(id).catch(() => undefined)
      return result
    },

    async refreshOne(id: string) {
      const saved = await providerApi().get(id)
      this.upsert(saved)
    },

    async loadRoutes() {
      const out = await settleLatest(
        routesSequence,
        () => providerApi().routes(),
        'Failed to load routes',
      )
      if (out.status === 'superseded') return
      if (out.status === 'failed') this.error = out.message
      else this.routes = out.value
    },

    // A route write is followed by a reload: inherited rows change too.
    // async-guard: caller-surfaces -- the Routes tab toasts the refusal
    async setRoute(purpose: string, providerId: string, modelId: string) {
      await providerApi().setRoute(purpose, providerId, modelId)
      await this.loadRoutes()
    },

    // async-guard: caller-surfaces -- the Routes tab toasts the refusal
    async undoRoute(purpose: string) {
      await providerApi().undoRoute(purpose)
      await this.loadRoutes()
    },

    // async-guard: caller-surfaces -- the Routes tab toasts the refusal
    async clearRoute(purpose: string) {
      await providerApi().clearRoute(purpose)
      await this.loadRoutes()
    },

    // async-guard: caller-surfaces -- the Routes tab toasts the refusal
    async setGroupRoute(group: string, providerId: string, modelId: string) {
      const out = await providerApi().setGroupRoute(group, providerId, modelId)
      await this.loadRoutes()
      return out
    },

    // One state fetch. A failure keeps the last state and records the message (the strip shows it).
    async loadState() {
      const out = await settleLatest(
        stateSequence,
        () => providerApi().state(),
        'Failed to load the gateway state',
      )
      if (out.status === 'superseded') return
      if (out.status === 'failed') this.stateError = out.message
      else {
        this.gatewayState = out.value
        this.stateError = ''
      }
    },

    // Polls the state every 5 s while the tab is visible. Returns the stopper; the component that
    // starts it calls it on unmount, so the timer never outlives the page.
    pollState(): () => void {
      void this.loadState()
      const timer = setInterval(() => {
        if (document.visibilityState !== 'hidden') void this.loadState()
      }, STATE_POLL_MS)
      return () => clearInterval(timer)
    },

    async loadCalls(outcome?: string) {
      const out = await settleLatest(
        callsSequence,
        () => providerApi().calls(outcome),
        'Failed to load calls',
      )
      if (out.status === 'superseded') return
      if (out.status === 'failed') this.error = out.message
      else this.calls = out.value
    },

    async loadImportReport() {
      const out = await settleLatest(
        importSequence,
        () => providerApi().importReport(),
        'Failed to load the import report',
      )
      if (out.status === 'superseded') return
      if (out.status === 'failed') this.error = out.message
      else this.importReport = out.value
    },

    // async-guard: caller-surfaces -- the state strip toasts the refusal
    async setVerificationMode(on: boolean) {
      await providerApi().setVerificationMode(on)
      await this.loadState()
    },

    // async-guard: caller-surfaces -- the state strip toasts the refusal
    async clearBlock(id: string) {
      await providerApi().clearBlock(id)
      await this.loadState()
    },

    // async-guard: caller-surfaces -- the state strip toasts the refusal
    async takeOverLock() {
      await providerApi().takeOverLock()
      await this.loadState()
    },

    async loadPrices(id: string): Promise<GatewayModelPrice[]> {
      return providerApi().prices(id)
    },

    async savePrices(id: string, models: GatewayModelPrice[]) {
      return providerApi().savePrices(id, models)
    },

    upsert(saved: AiProviderView) {
      const i = this.list.findIndex((p) => p.id === saved.id)
      if (i >= 0) this.list[i] = saved
      else this.list.push(saved)
    },
  },
})

// Project a read view back into a write input (used when re-enabling: we must resend the editable
// fields). Derived fields (authRef/builtin/updatedAt/updatedBy/last*) are intentionally dropped.
function toInput(v: AiProviderView): AiProviderInput {
  return {
    id: v.id,
    displayName: v.displayName,
    providerType: v.providerType,
    baseUrl: v.baseUrl,
    location: v.location,
    status: v.status,
    authKind: v.authKind,
    defaultModelId: v.defaultModelId,
    models: v.models,
    tags: v.tags,
    // The saved gateway fields travel back too; the server keeps what a save does not name. Not
    // proxyUrl: the view carries it redacted, and resending that would overwrite the real one.
    billing: v.billing,
    toolsSupported: v.toolsSupported,
    budgetUsd: v.budgetUsd,
    budgetTokens: v.budgetTokens,
    budgetSince: v.budgetSince,
    dayBudgetUsd: v.dayBudgetUsd,
    warnPct: v.warnPct,
  }
}
