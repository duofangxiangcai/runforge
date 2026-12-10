import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KbRefreshStatus } from '@/kb/refresh'

// The refresh-status poll (spec 2026-06-10-kb-permissions-incremental-refresh §6): it runs only
// while a refresh is queued or running, and a status endpoint that keeps failing must not be hit
// every few seconds for as long as the page stays open. Own file because it drives the store's
// `real` branch, which flips module-level state the mock-provider suite in kb.spec.ts depends on.
const fetchRefreshStatus = vi.fn<() => Promise<KbRefreshStatus>>()
vi.mock('@/kb/refresh', () => ({
  fetchRefreshStatus: () => fetchRefreshStatus(),
  triggerRefresh: vi.fn(),
}))

import { useKbStore } from './kb'

const running: KbRefreshStatus = {
  state: 'running',
  startedAt: '2026-09-25T10:00:00.000Z',
  finishedAt: null,
  lastReport: null,
  lastError: null,
  asOf: '2026-09-25T09:00:00.000Z',
}

/** Advances fake time by `ms` and lets the poll's awaited status read settle. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('kb store: the refresh-status poll', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    fetchRefreshStatus.mockReset()
  })

  afterEach(async () => {
    // Drain whatever poll a test left scheduled, so the module-level timer is free for the next one.
    fetchRefreshStatus.mockRejectedValue(new Error('drain'))
    await advance(10 * 60_000)
    vi.useRealTimers()
  })

  it('backs off after each consecutive failure instead of polling at the base rate', async () => {
    fetchRefreshStatus.mockRejectedValue(new Error('503 Service Unavailable'))
    useKbStore().watchRefresh()

    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(1)
    // One failure: the next read waits twice as long, so nothing happens at the base interval.
    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(1)
    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(2)
  })

  // Switching the provider must end a poll started under the previous one, including a tick whose
  // status read is already in flight: it must neither write its answer nor schedule another read.
  it('stops the poll when the provider is switched', async () => {
    const store = useKbStore()
    let answer: (s: KbRefreshStatus) => void = () => {}
    fetchRefreshStatus.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    store.watchRefresh()
    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(1)

    store.useProvider('mock')
    answer(running)
    await advance(60_000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(1)
    expect(store.refresh).toBeNull()
  })

  it('stops polling after five consecutive failures and keeps the last status', async () => {
    const store = useKbStore()
    store.refresh = running
    fetchRefreshStatus.mockRejectedValue(new Error('503 Service Unavailable'))
    store.watchRefresh()

    await advance(5 * 60_000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(5)
    await advance(60 * 60_000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(5)
    expect(store.refresh).toEqual(running)
  })

  it('returns to the base interval once a read succeeds again', async () => {
    fetchRefreshStatus
      .mockRejectedValueOnce(new Error('503'))
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValue(running)
    useKbStore().watchRefresh()

    await advance(3000 + 6000 + 12000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(3)
    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(4)
  })

  it('can be started again after it gave up', async () => {
    const store = useKbStore()
    fetchRefreshStatus.mockRejectedValue(new Error('503'))
    store.watchRefresh()
    await advance(5 * 60_000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(5)

    store.watchRefresh()
    await advance(3000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(6)
  })

  // The kept status says "running" and nothing updates it any more; without a flag the page would
  // show that stale state as if it were live.
  it('flags that it gave up, so the status on screen is not read as live', async () => {
    const store = useKbStore()
    store.refresh = running
    fetchRefreshStatus.mockRejectedValue(new Error('503'))
    store.watchRefresh()

    await advance(3000 + 6000 + 12000 + 24000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(4)
    expect(store.refreshPollStopped).toBe(false)
    await advance(30_000)
    expect(fetchRefreshStatus).toHaveBeenCalledTimes(5)
    expect(store.refreshPollStopped).toBe(true)
  })

  it('clears the flag once the poll is started again', async () => {
    const store = useKbStore()
    fetchRefreshStatus.mockRejectedValue(new Error('503'))
    store.watchRefresh()
    await advance(5 * 60_000)
    expect(store.refreshPollStopped).toBe(true)

    store.watchRefresh()
    expect(store.refreshPollStopped).toBe(false)
  })

  it('clears the flag when a later status read finds the refresh idle', async () => {
    const store = useKbStore()
    fetchRefreshStatus.mockRejectedValue(new Error('503'))
    store.watchRefresh()
    await advance(5 * 60_000)
    expect(store.refreshPollStopped).toBe(true)

    // Idle starts no poll, so only the read itself can say the status on screen is fresh again.
    fetchRefreshStatus.mockResolvedValue({ ...running, state: 'idle' })
    await store.loadRefreshStatus()
    expect(store.refreshPollStopped).toBe(false)
  })
})
