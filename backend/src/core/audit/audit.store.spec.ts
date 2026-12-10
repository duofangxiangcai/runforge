import { AuditStore } from './audit.store'

describe('AuditStore', () => {
  it('assigns ids + timestamps and lists with filters', () => {
    const store = new AuditStore()
    store.append({ actor: 'wang', action: 'kb.search', outcome: 'ok', runId: 'r1' })
    store.append({ actor: 'ops', action: 'relay.create', outcome: 'ok', runId: 'r2' })

    expect(store.list()).toHaveLength(2)
    expect(store.list({ actor: 'wang' })).toHaveLength(1)
    expect(store.list({ runId: 'r2' })[0].action).toBe('relay.create')
    expect(store.list()[0].id).toMatch(/^aud-/)
    expect(store.list()[0].at).toBeTruthy()
  })

  it('defaults the axis to connector and filters by axis', () => {
    const store = new AuditStore()
    store.append({ actor: 'wang', action: 'kb.search', outcome: 'ok' })
    store.append({ actor: 'reviewer', action: 'mr.comment', outcome: 'ok', axis: 'agent' })
    expect(store.list()[0].axis).toBe('connector')
    expect(store.list({ axis: 'agent' })).toHaveLength(1)
    expect(store.list({ axis: 'connector' })).toHaveLength(1)
  })

  it('preserves an explicit timestamp when provided', () => {
    const store = new AuditStore()
    const rec = store.append({
      actor: 'x',
      action: 'a',
      outcome: 'ok',
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(rec.at).toBe('2026-01-01T00:00:00.000Z')
  })

  it('clear() empties the log and resets ids', () => {
    const store = new AuditStore()
    store.append({ actor: 'x', action: 'a', outcome: 'ok' })
    store.clear()
    expect(store.list()).toHaveLength(0)
    expect(store.append({ actor: 'y', action: 'b', outcome: 'ok' }).id).toBe('aud-1')
  })
})

// The run page's history reads the audit rows of every attempt of a run in one call: the newest
// `limitPerRun` rows of each correlation id, newest first, the same order queryDurable answers.
describe('queryDurableForRuns', () => {
  it('answers each correlation id with its own newest rows, and an empty list for none', async () => {
    const store = new AuditStore()
    for (let i = 1; i <= 3; i++) {
      store.append({
        actor: 'a',
        action: 'kb.search',
        outcome: 'ok',
        runId: 'attempt:1',
        at: `2026-07-0${i}T00:00:00.000Z`,
      })
    }
    store.append({ actor: 'a', action: 'kb.read', outcome: 'ok', runId: 'attempt:2' })
    store.append({ actor: 'a', action: 'kb.read', outcome: 'ok', runId: 'attempt:9' })

    const out = await store.queryDurableForRuns(['attempt:1', 'attempt:2', 'attempt:3'], 2)
    expect([...out.keys()]).toEqual(['attempt:1', 'attempt:2', 'attempt:3'])
    expect(out.get('attempt:1')!.map((e) => e.at)).toEqual([
      '2026-07-03T00:00:00.000Z',
      '2026-07-02T00:00:00.000Z',
    ])
    expect(out.get('attempt:2')!.map((e) => e.action)).toEqual(['kb.read'])
    expect(out.get('attempt:3')).toEqual([])
  })

  it('reads nothing for no ids', async () => {
    expect(await new AuditStore().queryDurableForRuns([], 10)).toEqual(new Map())
  })
})

describe('queryDurable', () => {
  it('falls back to the in-memory mirror when no pool is configured', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'bot',
      action: 'workflow.watch.stale',
      target: 'jobrun:1:qa',
      outcome: 'ok',
    })
    store.append({ actor: 'bot', action: 'workflow.reconcile', target: '1', outcome: 'ok' })

    const out = await store.queryDurable({ actions: ['workflow.watch.stale'] })
    expect(out.map((e) => e.action)).toEqual(['workflow.watch.stale'])
  })

  it('OR-s several actions and honours runId and since', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'b',
      action: 'workflow.watch.stale',
      outcome: 'ok',
      runId: '1',
      at: '2026-07-01T00:00:00.000Z',
    })
    store.append({
      actor: 'b',
      action: 'workflow.watch.blocked',
      outcome: 'ok',
      runId: '2',
      at: '2026-07-30T00:00:00.000Z',
    })

    const both = await store.queryDurable({
      actions: ['workflow.watch.stale', 'workflow.watch.blocked'],
    })
    expect(both).toHaveLength(2)

    const byRun = await store.queryDurable({ actions: [], runId: '2' })
    expect(byRun.map((e) => e.runId)).toEqual(['2'])

    const recent = await store.queryDurable({ actions: [], since: '2026-07-15T00:00:00.000Z' })
    expect(recent.map((e) => e.runId)).toEqual(['2'])
  })

  it('returns newest first', async () => {
    const store = new AuditStore()
    for (let i = 0; i < 3; i++) {
      store.append({
        actor: 'b',
        action: 'a',
        outcome: 'ok',
        at: `2026-07-0${i + 1}T00:00:00.000Z`,
      })
    }
    const out = await store.queryDurable({ actions: [], limit: 2 })
    expect(out.map((e) => e.at)).toEqual(['2026-07-03T00:00:00.000Z', '2026-07-02T00:00:00.000Z'])
  })

  it('clamps a limit of 0 (and negative limits) up to 1', async () => {
    const store = new AuditStore()
    store.append({ actor: 'b', action: 'a', outcome: 'ok', at: '2026-07-01T00:00:00.000Z' })
    store.append({ actor: 'b', action: 'a', outcome: 'ok', at: '2026-07-02T00:00:00.000Z' })

    const zero = await store.queryDurable({ actions: [], limit: 0 })
    expect(zero.map((e) => e.at)).toEqual(['2026-07-02T00:00:00.000Z'])

    const negative = await store.queryDurable({ actions: [], limit: -5 })
    expect(negative.map((e) => e.at)).toEqual(['2026-07-02T00:00:00.000Z'])
  })

  it('clamps a limit above 500 down to 500', async () => {
    const store = new AuditStore()
    for (let i = 0; i < 501; i++) {
      store.append({
        actor: 'b',
        action: 'a',
        outcome: 'ok',
        at: new Date(2026, 0, 1 + i).toISOString(),
      })
    }
    const out = await store.queryDurable({ actions: [], limit: 501 })
    expect(out).toHaveLength(500)
  })

  it('includes a row whose `at` exactly equals `since` (inclusive lower bound)', async () => {
    const store = new AuditStore()
    store.append({ actor: 'b', action: 'a', outcome: 'ok', at: '2026-07-15T00:00:00.000Z' })

    const out = await store.queryDurable({ actions: [], since: '2026-07-15T00:00:00.000Z' })
    expect(out.map((e) => e.at)).toEqual(['2026-07-15T00:00:00.000Z'])
  })

  it('breaks a tie on identical `at` by insertion order, newest append first', async () => {
    const store = new AuditStore()
    store.append({ actor: 'b', action: 'a', outcome: 'ok', at: '2026-07-01T00:00:00.000Z' })
    store.append({ actor: 'b', action: 'a', outcome: 'ok', at: '2026-07-01T00:00:00.000Z' })

    const out = await store.queryDurable({ actions: [] })
    expect(out.map((e) => e.id)).toEqual(['aud-2', 'aud-1'])
  })
})

// A write that names its run only in its target (`<run id>/...`), such as a reviewer's "not a
// problem" ruling, is read for that run by the target's prefix, taken literally.
describe('find by target prefix', () => {
  it('matches the rows whose target starts with the text, and only those', async () => {
    const store = new AuditStore()
    store.append({ actor: 'a', action: 'x.ruled', target: '7/semgrep/rule-1', outcome: 'ok' })
    store.append({ actor: 'a', action: 'x.ruled', target: '70/semgrep/rule-1', outcome: 'ok' })
    store.append({ actor: 'a', action: 'x.ruled', outcome: 'ok' })
    store.append({ actor: 'a', action: 'y.other', target: '7/z', outcome: 'ok' })
    const rows = await store.find({ action: 'x.ruled', targetPrefix: '7/' })
    expect(rows.map((r) => r.target)).toEqual(['7/semgrep/rule-1'])
  })

  it('reads a pattern character in the prefix as itself, in Postgres as in memory', async () => {
    const queries: { text: string; values: unknown[] }[] = []
    const pool = {
      query: async (text: string, values: unknown[] = []) => {
        queries.push({ text, values })
        return { rows: [], rowCount: 0 }
      },
    }
    const store = new AuditStore(pool as never)
    await store.find({ action: 'x.ruled', targetPrefix: '7_%/' })
    const read = queries.find((q) => q.text.includes('from audit'))
    expect(read?.text).toContain('starts_with(target, $2)')
    expect(read?.values).toEqual(['x.ruled', '7_%/'])
  })
})
