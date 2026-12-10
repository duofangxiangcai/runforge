import { defineStore } from 'pinia'
import { demoToken } from '@/agent/runStatus'
import type { CommitTagView, CoverageView, MrCycleTimeView } from '@/aiOps/contract'
import { CoverageNotReadyError } from '@/aiOps/contract'
import { createFetchAiOpsService } from '@/aiOps/fetchProvider'
import { useAuthStore } from '@/stores/auth'
import { createRequestSequence, settleLatest, type SettledNow } from '@/utils/asyncGuard'

// One sequence per seam, module scope like every store's (asyncGuard.ts): only the newest read of a
// seam may write it, so a slow older answer cannot land on top of a newer one.
const coverageRequests = createRequestSequence()
const commitTagRequests = createRequestSequence()
const mrCycleTimeRequests = createRequestSequence()

// The KPI cards' store (commit tag, AI contribution, coverage, MR cycle time) over the `/api/ai-ops`
// BFF. Each card loads independently so its 503/not-ready and error states stay isolated. Read-only,
// except the Admin-only coverage recompute.
let service: ReturnType<typeof createFetchAiOpsService> | null = null
function api() {
  service ??= createFetchAiOpsService(() => demoToken(useAuthStore().currentUser?.username))
  return service
}

interface AiOpsState {
  coverage: CoverageView | null
  coverageLoading: boolean
  coverageRefreshing: boolean
  coverageNotReady: boolean
  coverageError: string | null
  commitTag: CommitTagView | null
  commitTagLoading: boolean
  commitTagNotReady: boolean
  commitTagError: string | null
  mrCycleTime: MrCycleTimeView | null
  mrCycleTimeLoading: boolean
  mrCycleTimeNotReady: boolean
  mrCycleTimeError: string | null
}

export const useAiOpsStore = defineStore('aiOps', {
  state: (): AiOpsState => ({
    coverage: null,
    coverageLoading: false,
    coverageRefreshing: false,
    coverageNotReady: false,
    coverageError: null,
    commitTag: null,
    commitTagLoading: false,
    commitTagNotReady: false,
    commitTagError: null,
    mrCycleTime: null,
    mrCycleTimeLoading: false,
    mrCycleTimeNotReady: false,
    mrCycleTimeError: null,
  }),

  actions: {
    async loadCoverage() {
      this.coverageLoading = true
      this.coverageError = null
      this.coverageNotReady = false
      const outcome = await settleLatest(
        coverageRequests,
        () => api().getCoverage(),
        'Failed to load coverage',
      )
      if (outcome.status === 'superseded') return
      this.applyCoverage(outcome)
    },

    // 503 before the first snapshot is the "not collected yet" empty state, not an error, and it
    // replaces whatever snapshot was on screen: a snapshot beside "not collected yet" contradicts it.
    // The newest coverage read settling ends both spinners: whichever of load/refresh it superseded
    // returned without touching them.
    applyCoverage(outcome: SettledNow<CoverageView>) {
      this.coverageLoading = false
      this.coverageRefreshing = false
      if (outcome.status === 'ok') {
        this.coverage = outcome.value
      } else if (outcome.error instanceof CoverageNotReadyError) {
        this.coverage = null
        this.coverageNotReady = true
      } else {
        this.coverageError = outcome.message
      }
    },

    // Admin-only recompute (the BFF 403s non-admins; the card only renders the button for that role).
    // Shares the coverage sequence with `loadCoverage`: both write the same snapshot, so only the
    // newest of them may land.
    async refreshCoverage() {
      this.coverageRefreshing = true
      this.coverageError = null
      this.coverageNotReady = false
      const outcome = await settleLatest(
        coverageRequests,
        () => api().refreshCoverage(),
        'Failed to refresh coverage',
      )
      if (outcome.status === 'superseded') return
      this.applyCoverage(outcome)
    },

    async loadCommitTag() {
      this.commitTagLoading = true
      this.commitTagError = null
      this.commitTagNotReady = false
      const outcome = await settleLatest(
        commitTagRequests,
        () => api().getCommitTag(),
        'Failed to load commit-tag rate',
      )
      if (outcome.status === 'superseded') return
      if (outcome.status === 'ok') {
        this.commitTag = outcome.value
      } else if (outcome.error instanceof CoverageNotReadyError) {
        // 503 → the GitLab source isn't configured server-side (reuses the coverage "not ready" marker).
        this.commitTag = null
        this.commitTagNotReady = true
      } else {
        this.commitTagError = outcome.message
      }
      this.commitTagLoading = false
    },

    async loadMrCycleTime() {
      this.mrCycleTimeLoading = true
      this.mrCycleTimeError = null
      this.mrCycleTimeNotReady = false
      const outcome = await settleLatest(
        mrCycleTimeRequests,
        () => api().getMrCycleTime(),
        'Failed to load MR cycle-time',
      )
      if (outcome.status === 'superseded') return
      if (outcome.status === 'ok') {
        this.mrCycleTime = outcome.value
      } else if (outcome.error instanceof CoverageNotReadyError) {
        this.mrCycleTime = null
        this.mrCycleTimeNotReady = true
      } else {
        this.mrCycleTimeError = outcome.message
      }
      this.mrCycleTimeLoading = false
    },
  },
})
