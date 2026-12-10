import { describe, expect, it } from 'vitest'
import admitSource from '../../../backend/src/engine/hac/admit.ts?raw'
import { HOLD_ACTIONS, outcomeOf } from './genericViewsApi'

// Self-check of the generic pages' logic: the releaser table matches the backend's, and an action's
// answer reads as the outcome a person is shown.
describe('genericViewsApi', () => {
  it('HOLD_ACTIONS mirrors backend engine/hac/admit.ts', () => {
    const block = admitSource.slice(admitSource.indexOf('export const HOLD_ACTIONS'))
    for (const [reason, actions] of Object.entries(HOLD_ACTIONS)) {
      const line = block.match(new RegExp(`\\n\\s+${reason}: \\[([^\\]]*)\\]`))
      expect(line, reason).not.toBeNull()
      expect(line![1].match(/'([^']+)'/g)!.map((a) => a.slice(1, -1))).toEqual([...actions])
    }
  })

  it('reads an action answer', () => {
    expect(
      outcomeOf({ result: 'refused', refusalRecordId: 'r', kind: 'staleEntryKey', text: 'x' }),
    ).toEqual({
      kind: 'refused',
      refusal: 'staleEntryKey',
      text: 'x',
    })
    expect(outcomeOf({ result: 'applied', actionRecordId: 'a', move: null })).toEqual({
      kind: 'applied',
    })
    expect(
      outcomeOf({
        result: 'applied',
        actionRecordId: 'a',
        move: null,
        effects: [{ effect: 'write-wiki', outcome: 'pending' }],
      }),
    ).toEqual({ kind: 'queued', effects: ['write-wiki'] })
    expect(
      outcomeOf({
        result: 'applied',
        actionRecordId: 'a',
        move: null,
        effects: [{ effect: 'write-wiki', outcome: 'refused', text: 'expect mismatch' }],
      }),
    ).toEqual({ kind: 'refused', refusal: 'effectRefused', text: 'expect mismatch' })
    expect(
      outcomeOf({ result: 'recorded', actionRecordId: 'a', quorum: { have: 1, need: 2 } }),
    ).toEqual({
      kind: 'recorded',
      have: 1,
      need: 2,
    })
    expect(
      outcomeOf({
        result: 'deferred',
        refusalRecordId: 'r',
        holdId: 'h',
        holdReason: 'failure',
        text: 't',
      }),
    ).toEqual({ kind: 'deferred', holdReason: 'failure', text: 't' })
  })
})
