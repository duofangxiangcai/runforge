import type { RunListRow } from '@/workflow/contract'
import { fetchRuns } from '@/workflow/runViewsApi'

// The one workflow read the ticket page makes for itself: every run of one ticket, ended ones
// included, across every workflow. GET /api/runs has no ticket filter, so the newest runs are read
// and this ticket's are kept.

// ponytail: client-side ticket filter over the newest 1000 runs; add `ticket` to GET /api/runs
// when older runs of a ticket must show.
const SCAN_LIMIT = 1000

export async function fetchTicketRuns(ticketRef: string): Promise<RunListRow[]> {
  const rows = await fetchRuns({ limit: SCAN_LIMIT })
  return rows.filter((r) => r.ticketRef === ticketRef)
}
