import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import type {
  BoardRow,
  HealthAlertRow,
  RunListRow,
  RunPageView,
  WorkflowDefinitionView,
  WorkflowsView,
} from '@/workflow/contract'
import {
  fetchBoard,
  fetchHealthAlerts,
  fetchRunPage,
  fetchRuns,
  fetchWorkflowDefinition,
  fetchWorkflows,
  type RunListFilter,
} from '@/workflow/runViewsApi'
import { createRequestSequence, settleLatest } from '@/utils/asyncGuard'

// The guarded reads of this store (utils/asyncGuard): a response is applied only while its request
// is still the current one, so a late answer never lands on top of a newer one.
const detailRequests = createRequestSequence()
const boardRequests = createRequestSequence()
const runsRequests = createRequestSequence()

interface WorkflowState {
  // GET /api/workflows: names with their active version, open quarantines, dispatch holds.
  workflows: WorkflowsView['workflows']
  quarantines: WorkflowsView['quarantines']
  dispatchHolds: WorkflowsView['dispatchHolds']
  // GET /api/workflows/:name/definition per name; null = the name has no active version to draw.
  definitions: Record<string, WorkflowDefinitionView | null>
  // The active version each definition was read for, so a publish reads the new one.
  definitionVersions: Record<string, number>
  // GET /api/board: active and held runs counted per workflow, station, state and Hold reason.
  board: BoardRow[]
  // GET /api/runs with `filter`.
  runs: RunListRow[]
  filter: RunListFilter
  // GET /api/health-alerts
  alerts: HealthAlertRow[]
  // GET /api/runs/:id
  detail: RunPageView | null
  loading: boolean
  loadingDetail: boolean
  // `openDetail`'s failure (the human actions report their own outcome: ActionDialog).
  error: string | null
  // Each read's own failure, so one failed read does not blank the others.
  boardError: string | null
  runsError: string | null
  alertsError: string | null
  definitionsError: string | null
}

export const useWorkflowStore = defineStore('workflow', {
  state: (): WorkflowState => ({
    workflows: [],
    quarantines: [],
    dispatchHolds: [],
    definitions: {},
    definitionVersions: {},
    board: [],
    runs: [],
    filter: {},
    alerts: [],
    detail: null,
    loading: false,
    loadingDetail: false,
    error: null,
    boardError: null,
    runsError: null,
    alertsError: null,
    definitionsError: null,
  }),
  actions: {
    async loadWorkflows() {
      try {
        const view = await fetchWorkflows()
        this.workflows = view.workflows
        this.quarantines = view.quarantines
        this.dispatchHolds = view.dispatchHolds
      } catch (e) {
        this.error = e instanceof Error ? e.message : 'Failed to load the workflows'
      }
    },

    // One line definition per workflow that has an active version, read once per active version: a
    // version is immutable, and a publish is what moves the pointer, so the version number is what
    // says a cached definition is still the right one. A name whose read failed is not recorded, so
    // the next poll tries it again.
    async loadDefinitions() {
      const missing = this.workflows
        .filter((w) => w.active !== null && this.definitionVersions[w.name] !== w.active)
        .map((w) => ({ name: w.name, version: w.active as number }))
      if (missing.length === 0) return
      try {
        const results = await Promise.allSettled(
          missing.map(({ name }) => fetchWorkflowDefinition(name)),
        )
        const next = { ...this.definitions }
        const versions = { ...this.definitionVersions }
        let failure: string | null = null
        results.forEach((result, i) => {
          if (result.status === 'fulfilled') {
            next[missing[i].name] = result.value
            versions[missing[i].name] = missing[i].version
          } else
            failure =
              result.reason instanceof Error
                ? result.reason.message
                : 'Failed to load a line definition'
        })
        this.definitions = next
        this.definitionVersions = versions
        this.definitionsError = failure
      } catch (e) {
        this.definitionsError =
          e instanceof Error ? e.message : 'Failed to load the line definitions'
      }
    },

    async loadBoard() {
      const outcome = await settleLatest(boardRequests, fetchBoard, 'Failed to load the board')
      if (outcome.status === 'superseded') return
      if (outcome.status === 'failed') {
        this.boardError = outcome.message
        return
      }
      this.board = markRaw(outcome.value)
      this.boardError = null
    },

    // A superseded answer leaves `loading` to the newer read, which is still under way.
    async loadRuns() {
      this.loading = true
      const filter = { ...this.filter }
      const outcome = await settleLatest(
        runsRequests,
        () => fetchRuns(filter),
        'Failed to load the runs',
      )
      if (outcome.status === 'superseded') return
      this.loading = false
      if (outcome.status === 'failed') {
        this.runsError = outcome.message
        return
      }
      this.runs = markRaw(outcome.value)
      this.runsError = null
    },

    async loadAlerts() {
      try {
        this.alerts = await fetchHealthAlerts()
        this.alertsError = null
      } catch (e) {
        this.alertsError = e instanceof Error ? e.message : 'Failed to load the health alerts'
      }
    },

    async openDetail(id: string | number) {
      this.loadingDetail = true
      this.error = null
      const outcome = await settleLatest(
        detailRequests,
        () => fetchRunPage(String(id)),
        'Failed to load the run',
      )
      // Superseded: another run was opened meanwhile, and `loadingDetail` stays with that read.
      if (outcome.status === 'superseded') return
      this.loadingDetail = false
      if (outcome.status === 'failed') {
        this.error = outcome.message
        return
      }
      this.detail = markRaw(outcome.value)
    },
  },
})
