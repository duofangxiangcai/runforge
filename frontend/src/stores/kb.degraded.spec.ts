import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AskEvent } from '@/kb/askStream'

// The `degraded` SSE event on the ask stream (design 2026-08-04 §6.1, human ruling 2026-08-04). Own
// file because these tests drive the store's `real` branch, and `useProvider` flips module-level state
// that the mock-provider suite in kb.spec.ts depends on.
let script: AskEvent[] = []
vi.mock('@/kb/askStream', () => ({
  streamAsk: vi.fn(
    async (_q: string, _l: number, _t: string | null, onEvent: (e: never) => void) => {
      for (const ev of script) onEvent(ev as never)
    },
  ),
}))

import { useKbStore } from './kb'

describe('kb store — the degraded caveat on the ask stream', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    script = []
  })

  it('records the caveat that arrives before the first token', async () => {
    script = [
      { type: 'degraded', reason: 'embedder-unavailable' },
      { type: 'token', text: 'the answer' },
      { type: 'done' },
    ]
    const store = useKbStore()
    await store.ask('what does the standard say?')

    const turn = store.assistant.at(-1)!
    expect(turn.degraded).toEqual({ reason: 'embedder-unavailable' })
    // Not at the expense of the answer — a degraded retrieval is not a failure.
    expect(turn.answer).toBe('the answer')
    expect(store.error).toBeNull()
  })

  it('keeps the caveat once tokens arrive — it qualifies the whole answer, not the moment', async () => {
    script = [
      { type: 'degraded', reason: 'index-empty' },
      { type: 'token', text: 'a' },
      { type: 'token', text: 'b' },
      { type: 'citations', citations: [{ documentId: 'd', anchor: 'a', label: 'D · a' }] },
      { type: 'done' },
    ]
    const store = useKbStore()
    await store.ask('q')

    const turn = store.assistant.at(-1)!
    expect(turn.degraded).toEqual({ reason: 'index-empty' })
    expect(turn.status).toBeUndefined()
  })

  // The agentic escape hatch re-retrieves, so one answer can carry several. Both orderings must land
  // on the same reason — "the last one wins" would let a mild re-retrieval bury a dead embedder.
  it('several occurrences do not cancel out — the most severe one is shown (mild, then severe)', async () => {
    script = [
      { type: 'degraded', reason: 'reranker-unavailable' },
      { type: 'searching', query: 'again' },
      { type: 'degraded', reason: 'grants-unavailable' },
      { type: 'token', text: 'x' },
      { type: 'done' },
    ]
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.degraded).toEqual({ reason: 'grants-unavailable' })
  })

  it('several occurrences do not cancel out — the most severe one is shown (severe, then mild)', async () => {
    script = [
      { type: 'degraded', reason: 'embedder-unavailable' },
      { type: 'searching', query: 'again' },
      { type: 'degraded', reason: 'reranker-unavailable' },
      { type: 'token', text: 'x' },
      { type: 'done' },
    ]
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.degraded).toEqual({ reason: 'embedder-unavailable' })
  })

  it('a clean stream leaves no caveat — absence must keep meaning "trustworthy"', async () => {
    script = [{ type: 'token', text: 'x' }, { type: 'done' }]
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.degraded).toBeUndefined()
  })

  it('does not leak the caveat onto the next turn', async () => {
    script = [{ type: 'degraded', reason: 'index-empty' }, { type: 'done' }]
    const store = useKbStore()
    await store.ask('first')
    script = [{ type: 'token', text: 'clean' }, { type: 'done' }]
    await store.ask('second')

    expect(store.assistant[0].degraded).toEqual({ reason: 'index-empty' })
    expect(store.assistant[1].degraded).toBeUndefined()
  })
})
