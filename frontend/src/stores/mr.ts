import { defineStore } from 'pinia'
import { demoToken } from '@/agent/runStatus'
import type { CommentInput, MrDetail, MrSummary } from '@/mr/contract'
import { createMrService } from '@/mr/provider'
import { useAuthStore } from '@/stores/auth'
import { defaultProviderMode } from '@/providerMode'
import { createRequestSequence, settleLatest, surfaced } from '@/utils/asyncGuard'

// The MR store (DESIGN-0004 §Frontend). Holds the MR list + the selected MR's detail; runs every read
// and the one bounded comment write through the provider seam. The demo binds the in-session mock; the
// real path binds the governed `/api/mr` BFF — the store never knows the difference.
// The list lets the user click rows faster than the detail read answers, and `clearSelection()`
// closes the pane while one is still in flight. Both must leave `detail` describing the MR the user
// is actually looking at.
const detailSequence = createRequestSequence()

let service: ReturnType<typeof createMrService> | null = null
function mr() {
  service ??= createMrService(defaultProviderMode, () =>
    demoToken(useAuthStore().currentUser?.username),
  )
  return service
}

interface MrState {
  mrs: MrSummary[]
  // false = the signed-in user has no GitLab token (the BFF returned configured:false); the page shows
  // the "configure GitLab in Settings" hint instead of an empty list.
  configured: boolean
  detail: MrDetail | null
  loading: boolean
  detailLoading: boolean
  busy: boolean
  // The list read had only a `try`/`finally`: a rejected `list()` left `mrs` and `configured` stale
  // with nothing anywhere saying the read had failed, and the page kept showing the previous
  // answer. Rendered by MergeRequestsView.
  error: string | null
}

export const useMrStore = defineStore('mr', {
  state: (): MrState => ({
    mrs: [],
    configured: true,
    detail: null,
    loading: false,
    detailLoading: false,
    busy: false,
    error: null,
  }),

  actions: {
    async load() {
      this.loading = true
      this.error = null
      try {
        const res = await surfaced(
          () => mr().list(),
          'Failed to load the merge requests',
          (message) => (this.error = message),
        )
        this.mrs = res.items
        this.configured = res.configured
      } finally {
        this.loading = false
      }
    },

    async select(project: string, iid: string) {
      this.detailLoading = true
      const outcome = await settleLatest(
        detailSequence,
        () => mr().get(project, iid),
        'Failed to load the merge request',
      )
      // A newer selection (or a close) owns `detail` and the spinner now.
      if (outcome.status === 'superseded') return
      this.detailLoading = false
      // Recorded here AND rethrown: `MergeRequestsView` fires this as `void store.select(...)` from
      // a row click, so the store's slot is the only surface, while a caller that does await it
      // keeps the rejection it has always had.
      if (outcome.status === 'failed') {
        this.error = outcome.message
        throw outcome.error
      }
      this.detail = outcome.value
    },

    clearSelection() {
      // A detail read still in flight must not refill a pane the user just closed.
      detailSequence.cancel()
      this.detailLoading = false
      this.detail = null
    },

    async comment(input: CommentInput) {
      this.busy = true
      try {
        const updated = await surfaced(
          () => mr().comment(input),
          'Failed to post the comment',
          (message) => (this.error = message),
        )
        // The user may have picked another MR (or closed the pane) while the comment was posting:
        // the answer describes the MR it was posted on, which is then no longer the one on screen.
        if (this.detail?.project === updated.project && this.detail.iid === updated.iid) {
          this.detail = updated
        }
      } finally {
        this.busy = false
      }
    },
  },
})
