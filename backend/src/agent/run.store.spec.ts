import type { RunRecord } from './agent-shape'
import { InMemoryAgentState } from './agent-state.port'
import { MAX_RUNS_IN_MEMORY, RunStore } from './run.store'

function seed(store: RunStore, startedAt: string): RunRecord {
  return store.create({
    capability: 'diagram',
    agentId: 'diagram-agent',
    bindingSnapshot: {
      capability: 'diagram',
      agentId: 'diagram-agent',
      promptRef: 'diagram',
      skills: [],
      localOnly: true,
    },
    attribution: { agent: 'diagram-agent', prompt: 'diagram', skills: [] },
    status: 'queued',
    correlationId: 'corr-x',
    startedAt,
    startedBy: 'wang',
  })
}

describe('RunStore', () => {
  it('assigns ids and lists newest-first', () => {
    const store = new RunStore()
    seed(store, '2026-06-08T01:00:00Z')
    seed(store, '2026-06-08T03:00:00Z')
    const list = store.list()
    expect(list[0].startedAt).toBe('2026-06-08T03:00:00Z')
    expect(list.map((r) => r.startedAt)).toEqual(['2026-06-08T03:00:00Z', '2026-06-08T01:00:00Z'])
    expect(new Set(list.map((r) => r.id)).size).toBe(2)
  })

  it('guards transitions through the state machine', () => {
    const store = new RunStore()
    const run = seed(store, '2026-06-08T01:00:00Z')
    store.transition(run.id, { status: 'running' })
    expect(() => store.transition(run.id, { status: 'queued' })).toThrow(/Illegal run transition/)
    const done = store.transition(run.id, { status: 'done', summaryStatus: 'ok' })
    expect(done.status).toBe('done')
    expect(done.summaryStatus).toBe('ok')
  })

  // A caller holding a record cannot change a run behind the state machine's back: every record the
  // store hands out is a frozen snapshot, and `transition` is the only way to a new one.
  it('hands out frozen snapshots, so a status can only change through transition', () => {
    const store = new RunStore()
    const run = seed(store, '2026-06-08T01:00:00Z')
    expect(() => {
      ;(store.get(run.id) as { status: string }).status = 'done'
    }).toThrow(TypeError)
    expect(() => {
      ;(run as { status: string }).status = 'done'
    }).toThrow(TypeError)
    const running = store.transition(run.id, { status: 'running' })
    expect(Object.isFrozen(running)).toBe(true)
    expect(Object.isFrozen(store.list()[0])).toBe(true)
    expect(store.get(run.id)!.status).toBe('running')
  })

  // Identity and ordering fields are fixed at create: the transition patch type cannot carry them.
  // A compile-time check: `tsc` fails on an unused `@ts-expect-error` if the patch type widens again.
  it('does not accept id or startedAt in a transition patch', () => {
    const store = new RunStore()
    const run = seed(store, '2026-06-08T01:00:00Z')
    const patches: Array<Parameters<RunStore['transition']>[1]> = [
      // @ts-expect-error -- `id` is not a transition field
      { status: 'running', id: 'run-99' },
      // @ts-expect-error -- `startedAt` is not a transition field
      { status: 'done', startedAt: '2030-01-01T00:00:00Z' },
    ]
    expect(patches).toHaveLength(2)
    expect(store.get(run.id)!.id).toBe(run.id)
  })

  // An in-flight job that still holds an old id must never resolve to a different run after clear().
  it('never reissues an id after clear()', () => {
    const store = new RunStore()
    const first = seed(store, '2026-06-08T01:00:00Z')
    store.clear()
    const second = seed(store, '2026-06-08T02:00:00Z')
    expect(second.id).not.toBe(first.id)
    expect(store.get(first.id)).toBeUndefined()
  })

  describe('persistence', () => {
    it('reloads history after a restart and marks unfinished runs interrupted', async () => {
      const state = new InMemoryAgentState()
      const before = new RunStore(state)
      const queued = seed(before, '2026-06-08T01:00:00Z')
      const running = seed(before, '2026-06-08T02:00:00Z')
      before.transition(running.id, { status: 'running' })
      const done = seed(before, '2026-06-08T03:00:00Z')
      before.transition(done.id, { status: 'running' })
      before.transition(done.id, { status: 'done', summaryStatus: 'ok' })
      await before.flush()

      const after = new RunStore(state)
      await after.onApplicationBootstrap()

      expect(after.get(done.id)).toMatchObject({ status: 'done', summaryStatus: 'ok' })
      for (const id of [queued.id, running.id]) {
        expect(after.get(id)).toMatchObject({ status: 'error', summaryStatus: 'Run interrupted' })
        expect(after.get(id)!.outcomeReason).toMatch(/interrupted/)
      }
      // The interruption is persisted too, and a new id never collides with them.
      expect((await state.loadRuns(10)).filter((r) => r.status === 'error')).toHaveLength(2)
      // Ids never collide with stored ones, even though nothing was loaded into this fresh store.
      const fresh = seed(new RunStore(state), '2026-06-09T00:00:00Z')
      expect([queued.id, running.id, done.id]).not.toContain(fresh.id)
    })

    it('keeps memory bounded by dropping the oldest settled runs', () => {
      const store = new RunStore()
      const active = seed(store, '2026-01-01T00:00:00Z')
      for (let i = 0; i < MAX_RUNS_IN_MEMORY; i++) {
        const r = seed(store, `2026-02-01T00:00:${String(i % 60).padStart(2, '0')}Z`)
        store.transition(r.id, { status: 'running' })
        store.transition(r.id, { status: 'done' })
      }
      expect(store.list()).toHaveLength(MAX_RUNS_IN_MEMORY)
      expect(store.get(active.id)).toBeDefined() // unsettled runs are never evicted
    })
  })
})
