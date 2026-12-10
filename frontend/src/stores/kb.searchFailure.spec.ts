import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// §4.5 of the branch handoff, store half. A failed search left `results` untouched while `query` had
// ALREADY advanced (the assignment happens before the await), so the pane rendered the previous
// query's hits under a header naming the new one — "5 result(s) for 'Mandate'" above five SEPA rows.
// The view half (rendering `kb.error` at all) is in KnowledgeView.spec.ts; this file drives the real
// store action against a provider that fails, which is the only way to observe the stale-result state.
//
// Own file, for the same reason kb.degraded.spec.ts is one: `useProvider` flips module-level state the
// mock-provider suite in kb.spec.ts depends on, and this mocks the provider factory outright.
const search = vi.fn()
vi.mock('@/kb/provider', () => ({
  createKnowledgeBase: () => ({
    search,
    browse: async () => [],
    getDocument: async () => null,
    translate: async () => null,
  }),
}))

import { useKbStore } from './kb'

describe('kb store — a failed search must not leave the previous answer standing', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('mock')
    search.mockReset()
  })

  it('records the error and drops the stale result set', async () => {
    const store = useKbStore()
    search.mockResolvedValueOnce({ chunks: [{ title: 'SEPA' }], asOf: '2026-08-04' })
    await store.runSearch('SEPA')
    expect(store.results?.chunks).toHaveLength(1)

    search.mockRejectedValueOnce(new Error('kb.search failed: 503'))
    await store.runSearch('Mandate')

    expect(store.error).toContain('503')
    // The query advanced, so anything still in `results` would be described by a header naming a
    // query that never produced it. Null is the only honest value here.
    expect(store.query).toBe('Mandate')
    expect(store.results).toBeNull()
  })

  it('clears a previous error once a search succeeds', async () => {
    const store = useKbStore()
    search.mockRejectedValueOnce(new Error('boom'))
    await store.runSearch('one')
    expect(store.error).toBe('boom')

    search.mockResolvedValueOnce({ chunks: [], asOf: '2026-08-04' })
    await store.runSearch('two')
    expect(store.error).toBeNull()
    expect(store.results).toEqual({ chunks: [], asOf: '2026-08-04' })
  })

  it('leaves no result set behind when the very first search fails', async () => {
    const store = useKbStore()
    search.mockRejectedValueOnce(new Error('boom'))
    await store.runSearch('one')
    expect(store.results).toBeNull()
    expect(store.searching).toBe(false)
  })

  // Clearing the box is not a failure and must not read as one — the empty-query branch returns
  // before the request, so it must not inherit the previous error either way round.
  it('an empty query clears the results without inventing an error', async () => {
    const store = useKbStore()
    search.mockResolvedValueOnce({ chunks: [{ title: 'SEPA' }], asOf: '2026-08-04' })
    await store.runSearch('SEPA')
    await store.runSearch('   ')
    expect(store.results).toBeNull()
    expect(store.error).toBeNull()
  })
})
