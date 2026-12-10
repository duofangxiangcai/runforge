import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AskEvent } from '@/kb/askStream'

// History across follow-up turns. The conversation context is **held by the frontend**: the backend stores no
// conversation (route A is stateless), so whether "ask a follow-up" works at all depends on this store sending the earlier turns with every request.
//
// A file of its own, for the same reason as `kb.codeSearchStatus.spec.ts`: `useProvider` is module-level state.
let script: AskEvent[] = []
vi.mock('@/kb/askStream', () => ({
  streamAsk: vi.fn(
    async (_q: string, _l: number, _t: string | null, onEvent: (e: never) => void) => {
      for (const ev of script) {
        onEvent(ev as never)
      }
    },
  ),
  KbAskError: class KbAskError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message)
    }
  },
}))

import { KbAskError, streamAsk } from '@/kb/askStream'
import { useKbStore } from './kb'

function lastHistory(): unknown {
  const call = vi.mocked(streamAsk).mock.calls.at(-1)!
  return (call[5] as { history?: unknown } | undefined)?.history
}

describe('kb store -- a follow-up carries the earlier turns', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    vi.mocked(streamAsk).mockClear()
    script = [{ type: 'token', text: '' }, { type: 'done' }]
  })

  it('the second turn carries the first, and not itself', async () => {
    const store = useKbStore()
    script = [{ type: 'token', text: 'Mandates are exported nightly.' }, { type: 'done' }]
    await store.ask('how is sepa exported?')

    script = [{ type: 'token', text: 'It retries.' }, { type: 'done' }]
    await store.ask('And what happens if it fails?')

    expect(lastHistory()).toEqual([
      { question: 'how is sepa exported?', answer: 'Mandates are exported nightly.' },
    ])
  })

  it('the first turn sends no history: there is nothing to follow on from', async () => {
    await useKbStore().ask('q')

    expect(lastHistory()).toBeUndefined()
  })

  // A turn that **died mid-stream**, not one where not a single character arrived -- the latter is already stopped
  // by the "is there an answer" check, so asserting on it tests nothing (this test was originally written that way,
  // and stayed green with the failure filter removed). Half an answer is worse than none: on screen it carries a
  // failure mark and the reader knows it is unfinished, but that mark does not exist in the history replayed to the model, which takes half a sentence as the previous turn's conclusion and builds on it.
  it('a turn that died mid-stream stays out of the history, even with half an answer', async () => {
    const store = useKbStore()
    vi.mocked(streamAsk).mockImplementationOnce(
      async (_q: string, _l: number, _t: string | null, onEvent: (e: never) => void) => {
        onEvent({ type: 'token', text: 'Mandates are exported n' } as never)
        throw new Error('stream died')
      },
    )
    await store.ask('q0')
    expect(store.assistant[0].answer).toBe('Mandates are exported n')
    expect(store.assistant[0].failure).toBeDefined()

    script = [{ type: 'token', text: 'ok' }, { type: 'done' }]
    await store.ask('q1')

    expect(lastHistory()).toBeUndefined()
  })

  // A refusal happens before the stream opens, so that turn has not a single character -- the "is there an answer"
  // check already stops it and no extra condition is needed. The behaviour is still locked down: a refused turn is "try another knowledge base" on screen, not the previous turn's answer.
  it('a refused turn stays out of the history', async () => {
    const store = useKbStore()
    vi.mocked(streamAsk).mockRejectedValueOnce(new KbAskError(400, 'unknown plugin KB "nope"'))
    await store.ask('q0')
    expect(store.assistant[0].refusal).toBeDefined()

    script = [{ type: 'token', text: 'ok' }, { type: 'done' }]
    await store.ask('q1')

    expect(lastHistory()).toBeUndefined()
  })

  it('carries only the most recent 6 turns and drops earlier ones', async () => {
    const store = useKbStore()
    for (let i = 0; i < 8; i++) {
      script = [{ type: 'token', text: `a${i}` }, { type: 'done' }]
      await store.ask(`q${i}`)
    }

    script = [{ type: 'token', text: 'now' }, { type: 'done' }]
    await store.ask('now')

    expect(lastHistory()).toEqual(
      [2, 3, 4, 5, 6, 7].map((i) => ({ question: `q${i}`, answer: `a${i}` })),
    )
  })
})
