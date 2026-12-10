import { waitUntil } from './wait-until'

describe('waitUntil', () => {
  it('returns once the condition holds, however many event-loop turns that takes', async () => {
    // Deliberately past 1000, the turn budget the copies of this helper used to carry: the point of
    // the change is that the number of turns is not the budget.
    let turns = 0
    await waitUntil(() => ++turns > 2000, 'a condition that needs more than 1000 turns')
    expect(turns).toBeGreaterThan(2000)
  })

  it('reports a failure to reach the condition as that, well inside jest own timeout', async () => {
    const started = Date.now()
    await expect(waitUntil(() => false, 'the round parks at the human gate', 50)).rejects.toThrow(
      /50ms[\s\S]*the round parks at the human gate/,
    )
    // The failure this helper replaces was a five-second jest timeout, which reads like a hang and
    // names nothing. Anything near that here would have reproduced it.
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('does not yield when the condition already holds', async () => {
    let turnsElsewhere = 0
    const ticking = setInterval(() => turnsElsewhere++, 0)
    try {
      await waitUntil(() => true, 'a condition that already holds')
    } finally {
      clearInterval(ticking)
    }
    expect(turnsElsewhere).toBe(0)
  })
})
