import { AttemptLedger } from './attempt-ledger'

describe('AttemptLedger', () => {
  it('charges an attempt and reports ok while it is under the soft line', () => {
    const ledger = new AttemptLedger(3, 2)
    expect(ledger.charge('a1')).toBe('ok')
    expect(ledger.charge('a1')).toBe('ok')
    expect(ledger.charge('a1')).toBe('ok')
  })

  // The whole point of the attempt id: one attempt's spend cannot reach another's. A shared ledger
  // would fail the second attempt because the first one was busy.
  it('keeps two attempts apart', () => {
    const ledger = new AttemptLedger(1, 2)
    expect(ledger.charge('a1')).toBe('ok')
    expect(ledger.charge('a2')).toBe('ok')
  })

  it('reports over-soft past the line and over-hard past the multiple', () => {
    const ledger = new AttemptLedger(1, 2)
    expect(ledger.charge('a1')).toBe('ok')
    expect(ledger.charge('a1')).toBe('over-soft')
    expect(ledger.charge('a1')).toBe('over-hard')
  })

  // Without eviction this map is one entry per attempt for the life of the process. `maxAttempts`
  // is a FIFO cap rather than an LRU: an LRU promotes on every charge, so the attempt spending the
  // most decides what stays resident, which is exactly backwards for a ledger.
  it('evicts the oldest attempt once the cap is reached', () => {
    const ledger = new AttemptLedger(10, 2, 2)
    ledger.charge('a1')
    ledger.charge('a2')
    ledger.charge('a3')
    expect(ledger.size).toBe(2)
  })

  // An evicted attempt starts again from zero. Stated as a test because it is the cost of the cap,
  // and a reader has to be able to see it rather than discover it.
  it('gives an evicted attempt a fresh budget', () => {
    const ledger = new AttemptLedger(1, 2, 1)
    expect(ledger.charge('a1')).toBe('ok')
    ledger.charge('a2')
    expect(ledger.charge('a1')).toBe('ok')
  })

  // Zero disables the guard, matching CallBudget's own reading of a zero soft line: an operator may
  // switch it off deliberately, and "everything is over budget at boot" reads as a broken
  // deployment rather than as a disabled limit.
  it('treats a soft line of zero as no budget at all', () => {
    const ledger = new AttemptLedger(0, 2)
    expect(ledger.charge('a1')).toBe('ok')
    expect(ledger.charge('a1')).toBe('ok')
  })

  // The transport refuses a call before running it, and it learns whether to from `verdict` — which
  // must not charge for the question. If it did, every refused request would push the attempt further
  // past its own ceiling, so a looping agent would be sealed out for an hour by its refusals rather
  // than by its searches.
  it('reports a verdict without charging for it', () => {
    const ledger = new AttemptLedger(1, 1)
    ledger.charge('a1')
    ledger.charge('a1')
    expect(ledger.verdict('a1')).toBe('over-hard')
    expect(ledger.verdict('a1')).toBe('over-hard')
    // Still exactly the two charges above: asking cost nothing, so the next real charge is the third.
    expect(ledger.size).toBe(1)
  })

  // An attempt nobody has charged has spent nothing — and asking about it must not create an entry,
  // or a caller could fill the map (and evict real attempts out of it) with ids it never ran.
  it('treats an unknown attempt as having spent nothing, without allocating it a budget', () => {
    const ledger = new AttemptLedger(1, 1)
    expect(ledger.verdict('never-seen')).toBe('ok')
    expect(ledger.size).toBe(0)
  })

  // A cap of zero or below used to switch the cap off: "full" on an empty map evicts nothing, and
  // the new entry was added anyway, one per attempt id for the life of the process.
  it('keeps a non-positive cap bounded at one attempt', () => {
    for (const cap of [0, -1]) {
      const ledger = new AttemptLedger(10, 2, cap)
      ledger.charge('a1')
      ledger.charge('a2')
      ledger.charge('a3')
      expect(ledger.size).toBe(1)
    }
  })
})
