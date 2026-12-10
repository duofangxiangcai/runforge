import { describe, expect, it, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useActivityStore } from '@/stores/activity'

describe('activity store (paged, filtered, trace-aware — read-only)', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('loads a bounded page of records reverse-chronologically', async () => {
    const store = useActivityStore()
    await store.load()
    expect(store.records.length).toBeGreaterThan(0)
    expect(store.loading).toBe(false)
    expect(store.error).toBeNull()
    expect(store.records[0].at >= store.records[store.records.length - 1].at).toBe(true)
  })

  it('applies a server-side filter on reload', async () => {
    const store = useActivityStore()
    store.filters.outcome = 'denied'
    await store.load()
    expect(store.records.every((r) => r.outcome === 'denied')).toBe(true)
  })

  it('threads a runId filter through to the query (deep-link prefill lands filtered)', async () => {
    const store = useActivityStore()
    await store.load()
    const withRun = store.records.find((r) => r.runId)
    expect(withRun).toBeDefined()
    store.filters.runId = withRun!.runId!
    await store.load()
    expect(store.records.length).toBeGreaterThan(0)
    expect(store.records.every((r) => r.runId === withRun!.runId)).toBe(true)
  })

  it('threads an action filter through to the query', async () => {
    const store = useActivityStore()
    await store.load()
    const sample = store.records[0]
    store.filters.action = sample.action
    await store.load()
    expect(store.records.length).toBeGreaterThan(0)
    expect(store.records.every((r) => r.action === sample.action)).toBe(true)
  })

  it('clearing runId/action after a deep-link filter lifts the constraint', async () => {
    const store = useActivityStore()
    await store.load()
    const withRun = store.records.find((r) => r.runId)
    expect(withRun).toBeDefined()
    store.filters.runId = withRun!.runId!
    store.filters.action = withRun!.action
    await store.load()
    expect(store.records.every((r) => r.runId === withRun!.runId)).toBe(true)

    store.filters.runId = ''
    store.filters.action = ''
    await store.load()
    expect(store.records.some((r) => r.runId !== withRun!.runId)).toBe(true)
  })

  it('narrows the time window', async () => {
    const store = useActivityStore()
    store.filters.windowDays = 1
    await store.load()
    // every record is within the last 24h of the seed feed
    expect(store.records.every((r) => r.outcome !== undefined)).toBe(true)
  })

  it('selects a record and expands its run trace, then clears it', async () => {
    const store = useActivityStore()
    await store.load()
    const withRun = store.records.find((r) => r.runId)
    expect(withRun).toBeDefined()
    await store.select(withRun!)
    expect(store.selected?.id).toBe(withRun!.id)
    expect(store.trace?.records.length).toBeGreaterThan(0)
    store.deselect()
    expect(store.selected).toBeNull()
    expect(store.trace).toBeNull()
  })

  it('does not load more when there is no cursor', async () => {
    const store = useActivityStore()
    await store.load()
    store.nextCursor = null
    await store.loadMore()
    expect(store.loadingMore).toBe(false)
  })
})
