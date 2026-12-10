import { describe, expect, it, vi } from 'vitest'
import type { ClarifyRoundResult, ClarifyTurn, Suggestion } from './contract'
import { runClarifyLoop } from './clarifyFlow'

// A minimal Suggestion the extractor might return; the loop just hands it to `apply`.
const SUG: Suggestion = { description: 'filled' }
const OFFLINE: Suggestion = { description: 'offline' }

// Convenience: a deps object whose behaviour each test overrides as needed. `apply`/`ask`/`offline`
// are spies so tests can assert *when* and *with what* the loop calls them.
function deps(over: Partial<Parameters<typeof runClarifyLoop>[1]>) {
  return {
    clarifyRound: vi.fn<(t: ClarifyTurn[]) => Promise<ClarifyRoundResult>>(),
    suggest: vi.fn<(t: string) => Promise<Suggestion>>(async () => SUG),
    ask: vi.fn<(q: string) => Promise<string | null>>(),
    apply: vi.fn<(s: Suggestion) => void>(),
    offline: vi.fn<() => Suggestion>(() => OFFLINE),
    ...over,
  }
}

const draft: ClarifyTurn[] = [{ role: 'draft', text: 'brief' }]

describe('runClarifyLoop', () => {
  it('fills the form exactly once, at the end, when no question is needed', async () => {
    const d = deps({
      clarifyRound: vi.fn(async () => ({
        phase: 'done' as const,
        clarifiedText: 'clear text',
        consistencyCheck: null,
      })),
    })

    const result = await runClarifyLoop(draft, d)

    expect(result.outcome).toBe('done')
    expect(result.warning).toBeNull()
    expect(d.suggest).toHaveBeenCalledTimes(1)
    expect(d.suggest).toHaveBeenCalledWith('clear text')
    expect(d.apply).toHaveBeenCalledTimes(1)
    expect(d.apply).toHaveBeenCalledWith(SUG)
  })

  it('does not fill any fields during a question round — only after the loop finishes', async () => {
    const round = vi
      .fn<(t: ClarifyTurn[]) => Promise<ClarifyRoundResult>>()
      .mockResolvedValueOnce({ phase: 'question' as const, question: 'Which part?' })
      .mockResolvedValueOnce({ phase: 'done', clarifiedText: 'final', consistencyCheck: null })
    const d = deps({ clarifyRound: round, ask: vi.fn(async () => 'the API') })

    const result = await runClarifyLoop(draft, d)

    // The extractor (suggest) + apply run once, after DONE — never during the question round.
    expect(d.suggest).toHaveBeenCalledTimes(1)
    expect(d.suggest).toHaveBeenCalledWith('final')
    expect(d.apply).toHaveBeenCalledTimes(1)
    expect(result.outcome).toBe('done')
  })

  it('feeds the growing transcript (draft + question + answer) into the next round', async () => {
    const round = vi
      .fn<(t: ClarifyTurn[]) => Promise<ClarifyRoundResult>>()
      .mockResolvedValueOnce({ phase: 'question' as const, question: 'Which part?' })
      .mockResolvedValueOnce({ phase: 'done', clarifiedText: 'final', consistencyCheck: null })
    const d = deps({ clarifyRound: round, ask: vi.fn(async () => 'the API') })

    await runClarifyLoop(draft, d)

    expect(round.mock.calls[1][0]).toEqual([
      { role: 'draft', text: 'brief' },
      { role: 'question', text: 'Which part?' },
      { role: 'answer', text: 'the API' },
    ])
  })

  it('surfaces consistency-check differences as the warning', async () => {
    const d = deps({
      clarifyRound: vi.fn(async () => ({
        phase: 'done' as const,
        clarifiedText: 'clear',
        consistencyCheck: { reconstructedIntent: 'x', differences: ['a', 'b'] },
      })),
    })

    const result = await runClarifyLoop(draft, d)

    expect(result.warning).toEqual(['a', 'b'])
  })

  it('stops without filling anything when the user cancels a question', async () => {
    const d = deps({
      clarifyRound: vi.fn(async () => ({ phase: 'question' as const, question: 'Which part?' })),
      ask: vi.fn(async () => null),
    })

    const result = await runClarifyLoop(draft, d)

    expect(result.outcome).toBe('cancelled')
    expect(result.warning).toBeNull()
    expect(d.suggest).not.toHaveBeenCalled()
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('falls back to the offline suggestion when a call throws', async () => {
    const d = deps({
      clarifyRound: vi.fn(async () => {
        throw new Error('backend down')
      }),
    })

    const result = await runClarifyLoop(draft, d)

    expect(result.outcome).toBe('fallback')
    expect(result.warning).toBeNull()
    expect(d.apply).toHaveBeenCalledTimes(1)
    expect(d.apply).toHaveBeenCalledWith(OFFLINE)
  })

  // A write that throws is a bug, not an unreachable service: it must surface, and the offline
  // suggestion must not be written over a half-applied one.
  it('does not fall back or apply twice when apply itself throws', async () => {
    const d = deps({
      clarifyRound: vi.fn(async () => ({
        phase: 'done' as const,
        clarifiedText: 'clear',
        consistencyCheck: null,
      })),
      apply: vi.fn<(s: Suggestion) => void>(() => {
        throw new Error('render bug')
      }),
    })

    await expect(runClarifyLoop(draft, d)).rejects.toThrow('render bug')
    expect(d.apply).toHaveBeenCalledTimes(1)
    expect(d.offline).not.toHaveBeenCalled()
  })
})
