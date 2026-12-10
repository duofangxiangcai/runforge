import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchRuns = vi.fn()
vi.mock('@/workflow/runViewsApi', () => ({ fetchRuns: (...a: unknown[]) => fetchRuns(...a) }))

import { fetchTicketRuns } from './ticketPipelineApi'

describe('fetchTicketRuns', () => {
  beforeEach(() => fetchRuns.mockReset())

  it('keeps only the runs of exactly this ticket', async () => {
    fetchRuns.mockResolvedValue([
      { runId: 'a', ticketRef: 'T-1' },
      { runId: 'b', ticketRef: 'T-10' },
    ])
    expect((await fetchTicketRuns('T-1')).map((r) => r.runId)).toEqual(['a'])
  })
})
