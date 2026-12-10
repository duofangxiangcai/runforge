import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = {
  test: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  state: vi.fn(),
  routes: vi.fn(),
  setRoute: vi.fn(),
  takeOverLock: vi.fn(),
}
vi.mock('@/ai/aiProviderApi', () => ({ createAiProviderApi: () => api }))

import { useAiProvidersStore } from './aiProviders'

describe('aiProviders store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.test.mockReset()
    api.get.mockReset()
    api.update.mockReset()
  })

  // The refresh only syncs the row's health columns; the test outcome is what the caller asked for.
  it('test() returns the result even when the follow-up row refresh fails', async () => {
    const result = { ok: true, latencyMs: 12 }
    api.test.mockResolvedValue(result)
    api.get.mockRejectedValue(new Error('offline'))
    const store = useAiProvidersStore()

    await expect(store.test('p1')).resolves.toEqual(result)
  })

  // Resolving here made the page toast "enabled" for a provider nothing was sent for.
  it('enable() rejects for a provider that is not in the list', async () => {
    const store = useAiProvidersStore()

    await expect(store.enable('missing')).rejects.toThrow('missing')
    expect(api.update).not.toHaveBeenCalled()
  })

  describe('state poll', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      api.state.mockReset()
      api.state.mockResolvedValue({ shuttingDown: false })
    })
    afterEach(() => vi.useRealTimers())

    it('fetches every 5 s and stops when the stopper is called', async () => {
      const store = useAiProvidersStore()
      const stop = store.pollState()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(api.state).toHaveBeenCalledTimes(3)

      stop()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(api.state).toHaveBeenCalledTimes(3)
    })

    it('a failed poll keeps the last state and records the message', async () => {
      const store = useAiProvidersStore()
      await store.loadState()
      api.state.mockRejectedValue(new Error('offline'))
      await store.loadState()

      expect(store.gatewayState).toEqual({ shuttingDown: false })
      expect(store.stateError).toBe('offline')
    })
  })

  it('a route write reloads the table', async () => {
    api.setRoute.mockResolvedValue({})
    api.routes.mockResolvedValue([{ id: '*' }])
    const store = useAiProvidersStore()

    await store.setRoute('*', 'p1', 'm1')

    expect(api.setRoute).toHaveBeenCalledWith('*', 'p1', 'm1')
    expect(store.routes).toEqual([{ id: '*' }])
  })
})
