import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AskEvent } from '@/kb/askStream'

// The `code_search_started` transient status (task 9). Own file, same reason as `kb.degraded.spec.ts`
// (module-level `useProvider` state) — plus one more: `ask()`'s `finally` unconditionally clears
// `status` before `await store.ask()` resolves, so a black-box check on the *settled* turn can never
// tell "set to code_searching, then cleared" apart from "never set at all" — the same is already true,
// silently, of the `searching`/`reading` branches this one sits next to. `vi.hoisted` lets the mocked
// `streamAsk` snapshot the turn's status the instant each scripted event lands, while it is still
// observable, which is the only way to catch this branch going missing.
const hoisted = vi.hoisted(() => {
  let peek: (() => unknown) | null = null
  return {
    snapshots: [] as unknown[],
    setPeek(fn: (() => unknown) | null) {
      peek = fn
    },
    reset() {
      hoisted.snapshots.length = 0
    },
    read() {
      return peek ? peek() : undefined
    },
  }
})

let script: AskEvent[] = []
vi.mock('@/kb/askStream', () => ({
  streamAsk: vi.fn(
    async (_q: string, _l: number, _t: string | null, onEvent: (e: never) => void) => {
      for (const ev of script) {
        onEvent(ev as never)
        hoisted.snapshots.push(hoisted.read())
      }
    },
  ),
}))

import { streamAsk } from '@/kb/askStream'
import { useKbStore } from './kb'

describe('kb store — the code_search_started transient status', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    script = []
    hoisted.reset()
    hoisted.setPeek(() => useKbStore().assistant.at(-1)?.status)
  })

  it('sets status to code_searching the instant the event lands, cleared by the next token', async () => {
    script = [{ type: 'code_search_started' }, { type: 'token', text: 'x' }, { type: 'done' }]
    const store = useKbStore()
    await store.ask('q')

    expect(hoisted.snapshots[0]).toEqual({ type: 'code_searching' })
    expect(hoisted.snapshots[1]).toBeUndefined()
  })
})

// The `codeSearch` flag on the way out (task 9) — the store's intent, not the gate (that is
// `isAdmin` + the backend). The opts object passed to `streamAsk` is now ALWAYS an object (never
// `undefined`) since a3f2c1's ternary would otherwise drop `codeSearch` whole in non-CLI mode.
describe('kb store — the codeSearch flag reaching streamAsk', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useKbStore().useProvider('real')
    script = [{ type: 'done' }]
    hoisted.reset()
    hoisted.setPeek(() => undefined)
  })

  it('passes codeSearch: true through to streamAsk when the store flag is on, outside CLI mode', async () => {
    const store = useKbStore()
    store.setCodeSearch(true)
    await store.ask('q')

    const call = vi.mocked(streamAsk).mock.calls.at(-1)!
    // args: question, limit, token, onEvent, deepSearch, opts
    expect(call[5]).toEqual({ codeSearch: true })
  })

  it('still passes an object (not undefined) when codeSearch is off, outside CLI mode', async () => {
    const store = useKbStore()
    await store.ask('q')

    const call = vi.mocked(streamAsk).mock.calls.at(-1)!
    expect(call[5]).toEqual({ codeSearch: false })
  })

  // Re-review finding I2: disabling the switch under CLI mode was visual only — the flag survived
  // and still reached streamAsk. Reproduce the exact sequence that reaches the broken state (turning
  // CLI mode on directly, with no plugin KB selected in between, never triggered it — `setSelectedKb`
  // is what stands between `codeSearch` and `setCliMode` in the reviewer's repro):
  // code search on → a plugin KB selected → CLI mode on.
  it('clears codeSearch when CLI mode turns on after a plugin KB was selected with it already on', async () => {
    const store = useKbStore()
    store.setCodeSearch(true)
    store.setSelectedKb('pk')
    store.setCliMode(true)

    expect(store.codeSearch).toBe(false)

    await store.ask('q')

    const call = vi.mocked(streamAsk).mock.calls.at(-1)!
    expect(call[5]).toMatchObject({ codeSearch: false })
  })
})
