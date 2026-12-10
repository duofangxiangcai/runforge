import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, describe, it, expect, vi } from 'vitest'

describe('aiOps store — loadMrCycleTime', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetModules()
  })

  it('loads the view on success', async () => {
    const view = {
      asOf: 'x',
      scope: 'org' as const,
      avgDays: 3,
      count: 5,
      target: 2,
      rag: 'amber' as const,
    }
    vi.doMock('@/aiOps/fetchProvider', () => ({
      createFetchAiOpsService: vi.fn(() => ({ getMrCycleTime: async () => view })),
    }))
    const { useAiOpsStore } = await import('./aiOps')
    const s = useAiOpsStore()
    await s.loadMrCycleTime()
    expect(s.mrCycleTime).toEqual(view)
    expect(s.mrCycleTimeNotReady).toBe(false)
    expect(s.mrCycleTimeError).toBeNull()
    expect(s.mrCycleTimeLoading).toBe(false)
  })

  it('maps 503 to the not-ready marker, not an error', async () => {
    vi.doMock('@/aiOps/fetchProvider', async () => {
      const { CoverageNotReadyError } = await import('@/aiOps/contract')
      return {
        createFetchAiOpsService: vi.fn(() => ({
          getMrCycleTime: async () => {
            throw new CoverageNotReadyError()
          },
        })),
      }
    })
    const { useAiOpsStore } = await import('./aiOps')
    const s = useAiOpsStore()
    await s.loadMrCycleTime()
    expect(s.mrCycleTime).toBeNull()
    expect(s.mrCycleTimeNotReady).toBe(true)
    expect(s.mrCycleTimeError).toBeNull()
  })
})

describe('aiOps store — coverage', () => {
  const snapshot = { asOf: 'x', scope: 'org' as const, covered: 1, total: 2, pct: 50 }

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetModules()
  })

  // Not-ready replaces the snapshot instead of standing beside it, exactly as loadCoverage does.
  it('refreshCoverage on 503 drops the old snapshot', async () => {
    vi.doMock('@/aiOps/fetchProvider', async () => {
      const { CoverageNotReadyError } = await import('@/aiOps/contract')
      return {
        createFetchAiOpsService: vi.fn(() => ({
          getCoverage: async () => snapshot,
          refreshCoverage: async () => {
            throw new CoverageNotReadyError()
          },
        })),
      }
    })
    const { useAiOpsStore } = await import('./aiOps')
    const s = useAiOpsStore()
    await s.loadCoverage()
    expect(s.coverage).toEqual(snapshot)
    await s.refreshCoverage()
    expect(s.coverage).toBeNull()
    expect(s.coverageNotReady).toBe(true)
    expect(s.coverageRefreshing).toBe(false)
  })

  it('a refresh that answers first is not overwritten by an older load', async () => {
    let resolveLoad: (v: typeof snapshot) => void = () => {}
    vi.doMock('@/aiOps/fetchProvider', () => ({
      createFetchAiOpsService: vi.fn(() => ({
        getCoverage: () => new Promise((resolve) => (resolveLoad = resolve as never)),
        refreshCoverage: async () => ({ ...snapshot, covered: 2, pct: 100 }),
      })),
    }))
    const { useAiOpsStore } = await import('./aiOps')
    const s = useAiOpsStore()
    const load = s.loadCoverage()
    await s.refreshCoverage()
    resolveLoad(snapshot)
    await load
    expect(s.coverage?.pct).toBe(100)
    expect(s.coverageLoading).toBe(false)
    expect(s.coverageRefreshing).toBe(false)
  })
})
