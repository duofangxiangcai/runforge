import { ref, watch, type Ref } from 'vue'
import { useRelayStore } from '@/stores/relay'
import { createRequestSequence, detach, settleToken } from '@/utils/asyncGuard'
import type { RunListRow } from '@/workflow/contract'
import { fetchTicketRuns } from './ticketPipelineApi'

// Where the selected ticket can be opened: in its own tracker (ERPNext, Jira) and in the pipeline,
// one link per run the ticket has had, the newest first.

// A missing link is not an error the page shows; the reason still goes to the console.
function logFailure(context: string, error: unknown): void {
  console.warn(`[ticket page] ${context}`, error)
}

export function useTicketPipeline(ticketId: Ref<string | null>) {
  const relay = useRelayStore()
  const sequence = createRequestSequence()

  const trackerUrl = ref<string | null>(null)
  const runs = ref<RunListRow[]>([])
  const loading = ref(false)
  const error = ref<string | null>(null)
  // The ticket the held link and runs are about, so a read again of the same one keeps them on
  // screen until the new answer replaces them.
  let shownId: string | null = null

  async function load(): Promise<void> {
    const id = ticketId.value
    const token = sequence.begin()
    if (id !== shownId) {
      trackerUrl.value = null
      runs.value = []
      shownId = id
    }
    error.value = null
    if (!id) {
      loading.value = false
      return
    }
    loading.value = true
    detach(
      relay.ticketLink(id).then(
        (url) => {
          if (sequence.isCurrent(token)) trackerUrl.value = url
        },
        (e) => logFailure(`The tracker link of ${id} could not be read`, e),
      ),
    )
    const outcome = await settleToken(
      sequence,
      token,
      () => fetchTicketRuns(id),
      'Failed to load the runs',
    )
    if (outcome.status === 'superseded') return
    loading.value = false
    if (outcome.status === 'failed') {
      error.value = outcome.message
      runs.value = []
      return
    }
    runs.value = [...outcome.value].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  }

  watch(ticketId, () => detach(load()), { immediate: true })

  return { trackerUrl, runs, loading, error, reload: load }
}
