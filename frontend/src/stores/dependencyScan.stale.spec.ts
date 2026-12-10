import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { scanSetOf, useDependencyScanStore, type DependencyScanView } from './dependencyScan'

// Addendum 2026-11-05 "entering many repositories", E3: a finished scan records the set it ran
// for (the project's repositories, in lower case and sorted). The scan is stale when there is none,
// or when the project's set now differs from the one it ran for.

const view = (set?: string[]): DependencyScanView => ({
  configured: true,
  state: 'idle',
  running: null,
  pending: null,
  last: {
    request: { projectId: 4, line: 'default', roots: ['example/pca'], ...(set ? { set } : {}) },
    requestedBy: 'admin',
    startedAt: '2026-11-05T10:00:00.000Z',
    finishedAt: '2026-11-05T10:01:00.000Z',
    outcome: 'done',
  },
})

beforeEach(() => setActivePinia(createPinia()))

describe('scanSetOf', () => {
  it('names each repository once, in lower case, sorted', () => {
    expect(scanSetOf(['example/Pca', 'example/core', 'Example/pca', ' example/bom '])).toEqual([
      'example/bom',
      'example/core',
      'example/pca',
    ])
  })
})

describe('useDependencyScanStore, staleness by set', () => {
  it('is stale with no view or no finished scan', () => {
    const store = useDependencyScanStore()
    expect(store.staleFor(['example/pca'])).toBe(true)
    store.view = { ...view(['example/pca']), last: null }
    expect(store.staleFor(['example/pca'])).toBe(true)
  })

  it('is current when the set is the one the scan ran for, in any case and order', () => {
    const store = useDependencyScanStore()
    store.view = view(['example/core', 'example/pca'])
    expect(store.staleFor(['Example/PCA', 'example/core'])).toBe(false)
  })

  it('is stale when a repository was added or removed since', () => {
    const store = useDependencyScanStore()
    store.view = view(['example/core', 'example/pca'])
    expect(store.staleFor(['example/pca', 'example/core', 'example/psa'])).toBe(true)
    expect(store.staleFor(['example/pca'])).toBe(true)
  })

  it('is stale when the finished scan names no set (a scan from before sets were recorded)', () => {
    const store = useDependencyScanStore()
    store.view = view()
    expect(store.staleFor(['example/pca'])).toBe(true)
  })

  // A failed or cancelled scan also ran for a set: it is not stale for that reason alone, so the
  // dialog shows its failure instead of starting the same scan again on every opening.
  it('judges a failed scan by its set as well', () => {
    const store = useDependencyScanStore()
    const v = view(['example/pca'])
    v.last!.outcome = 'failed'
    store.view = v
    expect(store.staleFor(['example/pca'])).toBe(false)
  })
})
