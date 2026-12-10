import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const startRun = vi.fn()
const listRuns = vi.fn()
vi.mock('@/agent/agentApi', () => ({
  createAgentApi: () => ({ startRun, listRuns }),
}))

import { useAgentsStore } from './agents'

describe('agents store: startRun', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    startRun.mockReset()
    listRuns.mockReset()
  })

  // The run exists once the start call answered; a failed list refresh afterwards is a runs-card
  // failure, not a failed start.
  it('reports a started run as started even when the follow-up refresh fails', async () => {
    const run = { id: 'r1', status: 'queued' }
    startRun.mockResolvedValue(run)
    listRuns.mockRejectedValue(new Error('runs offline'))
    const store = useAgentsStore()

    await expect(store.startRun({} as never)).resolves.toEqual(run)
    expect(store.runsError).toBe('runs offline')
    expect(store.writeError).toBeNull()
    expect(store.starting).toBe(false)
    store.stopPolling()
  })

  it('still rejects, and records writeError, when the start itself fails', async () => {
    startRun.mockRejectedValue(new Error('no agent'))
    const store = useAgentsStore()

    await expect(store.startRun({} as never)).rejects.toThrow('no agent')
    expect(store.writeError).toBe('no agent')
    expect(listRuns).not.toHaveBeenCalled()
  })
})
