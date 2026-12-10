import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityRecord } from '@/activity/contract'

// Own file: it mocks the provider factory outright, which the mock-provider suite in
// activity.spec.ts depends on.
const getRecords = vi.fn()
vi.mock('@/activity/provider', () => ({
  createActivityService: () => ({ getRecords, getTrace: vi.fn() }),
}))

import { useActivityStore } from './activity'

function record(id: string): ActivityRecord {
  return {
    id,
    at: '2026-10-01T00:00:00.000Z',
    actor: 'alice',
    action: 'read',
    outcome: 'ok',
    axis: 'connector',
    backend: 'gitlab',
    summary: id,
  } as ActivityRecord
}

describe('activity store: a failed reload must not leave the previous filter answer standing', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    getRecords.mockReset()
  })

  it('drops the old page and its cursor, so loadMore cannot append to it', async () => {
    const store = useActivityStore()
    getRecords.mockResolvedValueOnce({ records: [record('a')], nextCursor: 'a' })
    await store.load()
    expect(store.records).toHaveLength(1)

    store.filters.outcome = 'denied'
    getRecords.mockRejectedValueOnce(new Error('503'))
    await store.load()

    expect(store.error).toBe('503')
    expect(store.records).toEqual([])
    expect(store.nextCursor).toBeNull()
    await store.loadMore()
    expect(getRecords).toHaveBeenCalledTimes(2)
  })
})
