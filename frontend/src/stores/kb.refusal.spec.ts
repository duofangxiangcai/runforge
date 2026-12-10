import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// `importActual` so the real `KbAskError` class survives the mock: the store branches on `instanceof`,
// and a stubbed-out class would make this suite agree with a store that had no branch at all.
let thrown: unknown = null
// Tokens the stream delivers BEFORE it dies — the half-answered turn is its own case, and a mock that
// can only fail on the first byte cannot tell it apart from the empty one.
let tokensBefore: string[] = []
vi.mock('@/kb/askStream', async () => {
  const actual = await vi.importActual<typeof import('@/kb/askStream')>('@/kb/askStream')
  return {
    ...actual,
    streamAsk: vi.fn(async (...args: unknown[]) => {
      const onEvent = args[3] as (ev: { type: 'token'; text: string }) => void
      for (const text of tokensBefore) {
        onEvent({ type: 'token', text })
      }
      if (thrown) {
        throw thrown
      }
    }),
  }
})

import { KbAskError } from '@/kb/askStream'
import { useKbStore } from './kb'

// The backend refuses a plugin-KB question route B cannot serve rather than answering from the main
// corpus (c0ddbee). "Sorry — the assistant is unavailable right now." is wrong for a 400 (the
// assistant is fine; the request named a knowledge base that is not there) and it flattens the very
// distinction the backend just made: 400 is the caller's to fix, 503 is the operator's.
const UNKNOWN_KB = 'kb.ask: unknown plugin KB "nope" (CLI mode is available for: pk)'
const NO_BINARY =
  'kb.ask: CLI mode for plugin KB "pk" is unavailable — the claude binary was not found on this server'

describe('kb store — a refused ask', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    thrown = null
    tokensBefore = []
  })

  it('records a 400 as the caller’s to fix, carrying the sentence that names the valid ids', async () => {
    thrown = new KbAskError(400, UNKNOWN_KB)
    const store = useKbStore()
    await store.ask('q')

    const turn = store.assistant.at(-1)!
    expect(turn.refusal).toEqual({ kind: 'input', detail: UNKNOWN_KB })
    // Not the generic apology — it would send the reader looking for a broken assistant.
    expect(turn.answer).toBe('')
  })

  it('records a 503 as the operator’s to fix — the two must not collapse into one message', async () => {
    thrown = new KbAskError(503, NO_BINARY)
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.refusal).toEqual({ kind: 'unavailable', detail: NO_BINARY })
  })

  // Only the two statuses the backend actually distinguishes get a wording of their own. A 401 is not
  // "pick another knowledge base" and a 500 is not "the claude binary is missing" — a confident wrong
  // headline sends the reader to fix something that is not broken, which is the shape of bug this
  // whole task is about. Both sides of 500 are here so "every 4xx is the caller's" cannot slip in.
  // The fallback path used to write a hard-coded English sentence into `answer`: German and Chinese readers could
  // not read it, and "the request failed" looked exactly like "the assistant wrote a reply" -- the same shape as the
  // search side fixed in e0ed6f1. It is now a fact about the turn (`failure`), with the wording owned by component i18n.
  it.each([401, 403, 404, 500, 502])(
    'records a %i as a failed turn — a status the backend does not distinguish',
    async (status) => {
      thrown = new KbAskError(status, `kb.ask failed: ${status}`)
      const store = useKbStore()
      await store.ask('q')

      const turn = store.assistant.at(-1)!
      expect(turn.refusal).toBeUndefined()
      expect(turn.failure).toEqual({ detail: `kb.ask failed: ${status}` })
      // Not an apology posing as a reply: this turn has no answer.
      expect(turn.answer).toBe('')
    },
  )

  it('records a plain network error as a failed turn too', async () => {
    thrown = new Error('Failed to fetch')
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.refusal).toBeUndefined()
    expect(store.assistant.at(-1)!.failure).toEqual({ detail: 'Failed to fetch' })
    expect(store.assistant.at(-1)!.answer).toBe('')
  })

  // Broken off mid-stream: `if (!answer)` used to leave this turn with **no mark at all**, leaving half a sentence
  // on screen that looks like a finished reply. The characters that did arrive must stay (they really arrived), but the turn has to carry the "unfinished" mark.
  it('marks a stream that died mid-answer as failed, keeping the tokens that did arrive', async () => {
    tokensBefore = ['SEPA exports run ']
    thrown = new Error('network error')
    const store = useKbStore()
    await store.ask('q')

    const turn = store.assistant.at(-1)!
    expect(turn.answer).toBe('SEPA exports run ')
    expect(turn.failure).toEqual({ detail: 'network error' })
  })

  it('leaves no failure on a turn that answered', async () => {
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.failure).toBeUndefined()
  })

  it('leaves no refusal on a turn that answered', async () => {
    const store = useKbStore()
    await store.ask('q')

    expect(store.assistant.at(-1)!.refusal).toBeUndefined()
  })
})
