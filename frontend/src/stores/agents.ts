import { defineStore } from 'pinia'
import { createAgentApi, type AgentApi } from '@/agent/agentApi'
import { anyActive, demoToken } from '@/agent/runStatus'
import type {
  AgentCatalogEntry,
  BindingDefault,
  Capability,
  RunRecord,
  StartRunBody,
} from '@/agent/types'
import { useAuthStore } from '@/stores/auth'
import { createPoller } from '@/composables/usePoller'
import { surfaced } from '@/utils/asyncGuard'

// The runs/bindings store (DESIGN-0015 §Frontend `runsStore`). Holds the catalog, the back-office
// defaults, and the live runs list; starts runs and polls their status. Live updates are polled here
// (the SSE/WebSocket transport in the design sits behind this seam — the view never knows the
// difference). The API client is lazily built from the current session's demo token.
let api: AgentApi | null = null
function agentApi(): AgentApi {
  api ??= createAgentApi(() => demoToken(useAuthStore().currentUser?.username))
  return api
}

// Module scope: a store is a singleton, and the loop is not serialisable state. A failed poll backs
// off (see `usePoller`) instead of stopping, so one bad answer no longer ends live updates.
// Bumped by every stopPolling(): a refresh that was in flight when it stopped must not restart the loop.
let stopGeneration = 0
const poller = createPoller((signal) => useAgentsStore().refreshRuns(signal), { intervalMs: 1500 })

interface AgentsState {
  agents: AgentCatalogEntry[]
  bindings: BindingDefault[]
  runs: RunRecord[]
  loadingRuns: boolean
  starting: boolean
  // One slot per read, so the page can put a failure next to the card that failed (and retry just
  // that read). The rejection still propagates; writes (start, save) are surfaced by their caller.
  catalogError: string | null
  bindingsError: string | null
  // Last failed write (start, save); the view shows it inline from the rejection itself.
  writeError: string | null
  runsError: string | null
}

export const useAgentsStore = defineStore('agents', {
  state: (): AgentsState => ({
    agents: [],
    bindings: [],
    runs: [],
    loadingRuns: false,
    starting: false,
    catalogError: null,
    bindingsError: null,
    runsError: null,
    writeError: null,
  }),

  getters: {
    // True while any run is queued/running — drives the poller and a spinner in the UI.
    hasActiveRuns: (s): boolean => anyActive(s.runs.map((r) => r.status)),
  },

  actions: {
    async loadCatalog(localOnly = false) {
      this.catalogError = null
      this.agents = await surfaced(
        () => agentApi().agents(localOnly),
        'Failed to load the agent catalog',
        (message) => (this.catalogError = message),
      )
    },

    async loadBindings() {
      this.bindingsError = null
      this.bindings = await surfaced(
        () => agentApi().bindings(),
        'Failed to load the agent bindings',
        (message) => (this.bindingsError = message),
      )
    },

    async saveBinding(
      capability: Capability,
      body: Pick<BindingDefault, 'agentId' | 'promptRef' | 'skills' | 'localOnly'>,
    ) {
      const saved = await surfaced(
        () => agentApi().saveBinding(capability, body),
        'Failed to save the agent binding',
        (message) => (this.writeError = message),
      )
      const i = this.bindings.findIndex((b) => b.capability === capability)
      if (i >= 0) this.bindings[i] = saved
      else this.bindings.push(saved)
      return saved
    },

    async refreshRuns(signal?: AbortSignal) {
      const generation = stopGeneration
      this.loadingRuns = true
      this.runsError = null
      try {
        this.runs = await surfaced(
          () => agentApi().listRuns(signal),
          'Failed to load the runs',
          (message) => {
            // An abort from the poller's stop() is not a load failure; the rejection still propagates.
            if (!signal?.aborted) this.runsError = message
          },
        )
      } finally {
        this.loadingRuns = false
      }
      // Poll while any run is still active; stop once everything has settled.
      if (generation !== stopGeneration) return
      if (this.hasActiveRuns) this.startPolling()
      else this.stopPolling()
    },

    async startRun(body: StartRunBody) {
      this.starting = true
      try {
        const run = await surfaced(
          () => agentApi().startRun(body),
          'Failed to start the run',
          (message) => (this.writeError = message),
        )
        // The run exists now. A failed list refresh is already on `runsError` (the runs card) and
        // must not turn this successful start into a rejection the caller reports as a failed start;
        // the poller (which backs off on failure) keeps trying to show the new run instead.
        await this.refreshRuns().catch(() => this.startPolling())
        return run
      } finally {
        this.starting = false
      }
    },

    startPolling() {
      if (!poller.running) poller.start()
    },

    stopPolling() {
      stopGeneration++
      poller.stop()
    },
  },
})
