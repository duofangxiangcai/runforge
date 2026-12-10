import { defineStore } from 'pinia'
import { demoToken } from '@/agent/runStatus'
import { defaultFrom } from '@/activity/activity'
import type { ActivityQuery, ActivityRecord, ActivityTrace } from '@/activity/contract'
import { createActivityService } from '@/activity/provider'
import { useAuthStore } from '@/stores/auth'
import { defaultProviderMode } from '@/providerMode'
import { createRequestSequence, settleLatest } from '@/utils/asyncGuard'

// The Activity store (DESIGN-0021 §State). It **paginates** — it never loads the whole log: `load()`
// fetches the first bounded page (default time window), `loadMore()` appends the next page by cursor.
// Filters drive server-side queries (not a client filter over a huge set). It also expands a run into
// its `correlationId` trace and holds the selected record for the detail drawer. Read-only.

let service: ReturnType<typeof createActivityService> | null = null
function api() {
  service ??= createActivityService(defaultProviderMode, () =>
    demoToken(useAuthStore().currentUser?.username),
  )
  return service
}

// `load()` and `loadMore()` write the SAME page state, so they share one sequence: a filter change
// during a scroll must supersede the append that was already in flight, and vice versa. `trace` has
// its own -- it backs the detail drawer, which `deselect()` closes independently of the list.
const pageSequence = createRequestSequence()
const traceSequence = createRequestSequence()

// The time window the page opens on (and the options the filter bar offers).
export type WindowDays = 1 | 7 | 30

interface ActivityState {
  records: ActivityRecord[]
  nextCursor: string | null
  filters: {
    axis: string
    backend: string
    outcome: string
    actor: string
    runId: string
    action: string
    windowDays: WindowDays
  }
  selected: ActivityRecord | null
  trace: ActivityTrace | null
  loading: boolean
  loadingMore: boolean
  error: string | null
  loadMoreError: string | null
}

function queryFrom(state: ActivityState): ActivityQuery {
  const f = state.filters
  return {
    axis: f.axis === 'connector' || f.axis === 'agent' ? f.axis : undefined,
    backend: f.backend || undefined,
    outcome:
      f.outcome === 'ok' || f.outcome === 'denied' || f.outcome === 'error' ? f.outcome : undefined,
    actor: f.actor || undefined,
    runId: f.runId || undefined,
    action: f.action || undefined,
    from: defaultFrom(new Date().toISOString(), f.windowDays),
  }
}

export const useActivityStore = defineStore('activity', {
  state: (): ActivityState => ({
    records: [],
    nextCursor: null,
    filters: {
      axis: '',
      backend: '',
      outcome: '',
      actor: '',
      runId: '',
      action: '',
      windowDays: 7,
    },
    selected: null,
    trace: null,
    loading: false,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  }),

  actions: {
    // Load (or reload, after a filter change) the first bounded page.
    async load() {
      this.loading = true
      this.error = null
      this.loadMoreError = null
      const outcome = await settleLatest(
        pageSequence,
        () => api().getRecords(queryFrom(this.$state)),
        'Failed to load activity',
      )
      // Superseded: a newer read owns `loading`, `records` and `error` now, so this one touches
      // nothing at all -- including the spinner, which the newer read will turn off itself.
      if (outcome.status === 'superseded') return
      this.loading = false
      if (outcome.status === 'failed') {
        this.error = outcome.message
        // The previous page answered the previous filters: leaving it would show it as this query's
        // result, and its cursor would let `loadMore()` append the new filter's page to it.
        this.records = []
        this.nextCursor = null
        return
      }
      this.records = outcome.value.records
      this.nextCursor = outcome.value.nextCursor
    },

    // Append the next page by cursor — the unbounded log is paged, never loaded whole.
    async loadMore() {
      if (!this.nextCursor || this.loadingMore) return
      this.loadingMore = true
      this.loadMoreError = null
      const cursor = this.nextCursor
      const outcome = await settleLatest(
        pageSequence,
        () => api().getRecords({ ...queryFrom(this.$state), cursor }),
        'Failed to load more',
      )
      // A filter change while this page was in flight reloaded the list from the top; appending the
      // old filter's next page to it would interleave two different queries' records.
      if (outcome.status === 'superseded') return
      this.loadingMore = false
      if (outcome.status === 'failed') {
        // Shown inside the timeline card, next to the button that retries it.
        this.loadMoreError = outcome.message
        return
      }
      this.records = [...this.records, ...outcome.value.records]
      this.nextCursor = outcome.value.nextCursor
    },

    // Select a record for the detail drawer; if it belongs to a run, expand the run's trace.
    async select(record: ActivityRecord) {
      this.selected = record
      this.trace = null
      if (!record.runId) {
        traceSequence.cancel()
        return
      }
      const runId = record.runId
      const outcome = await settleLatest(
        traceSequence,
        () => api().getTrace(runId),
        'Failed to load the run trace',
      )
      // Clicking through rows faster than the trace reads answer, or closing the drawer during one,
      // must not put run A's trace under run B's heading.
      if (outcome.status === 'superseded') return
      // Recorded AND rethrown. `ActivityView` fires this as `void store.select(record)` from a row
      // click, so the slot it already renders for `load()`'s failures is the only surface this one
      // has; a caller that does await it keeps the rejection it has always had.
      if (outcome.status === 'failed') {
        this.error = outcome.message
        throw outcome.error
      }
      this.trace = outcome.value
    },

    deselect() {
      // Supersedes any trace read still in flight: the drawer it would fill is closed.
      traceSequence.cancel()
      this.selected = null
      this.trace = null
    },
  },
})
