import {
  asBackgroundCall,
  asCriticalCall,
  CallBudget,
  CallBudgetRefused,
  callPriority,
  isCallBudgetRefusal,
} from './call-budget'

const HOUR = 3_600_000

describe('CallBudget', () => {
  it('is ok while the calls stay under the soft line', () => {
    const budget = new CallBudget(3, 2)
    expect(budget.charge()).toBe('ok')
    expect(budget.charge()).toBe('ok')
    expect(budget.charge()).toBe('ok')
  })

  // Crossing the soft line is information, not an outage: the sweep is the only thing that notices
  // an attempt finished, and stopping it because a number was guessed too low is worse than the
  // spend it was guarding.
  it('reports over-soft past the line and still lets the call through', () => {
    const budget = new CallBudget(2, 2)
    budget.charge()
    budget.charge()
    expect(budget.charge()).toBe('over-soft')
  })

  it('reports over-hard past the multiple', () => {
    const budget = new CallBudget(2, 2)
    for (let i = 0; i < 4; i++) budget.charge()
    expect(budget.charge()).toBe('over-hard')
  })

  // A rolling window, not a calendar hour: a fixed bucket lets a caller spend the whole budget in
  // the last second of one hour and the whole of it again in the first second of the next.
  it('forgets calls that fall out of the rolling hour', () => {
    let clock = 0
    const budget = new CallBudget(2, 2, () => clock)
    budget.charge()
    budget.charge()
    clock = HOUR + 1
    expect(budget.charge()).toBe('ok')
    expect(budget.inWindow).toBe(1)
  })

  // A soft line of zero would otherwise mean "everything is over budget" the moment the process
  // starts, which reads as a broken deployment rather than as a disabled guard.
  it('treats a soft line of zero as no budget at all', () => {
    const budget = new CallBudget(0, 2)
    expect(budget.charge()).toBe('ok')
    expect(budget.charge()).toBe('ok')
  })

  // A caller that has to REFUSE a call before running it cannot ask by charging: the question would
  // count as one of the calls it is about to refuse, and asking it twice would push the window out
  // twice over.
  it('peeks at the verdict without spending anything', () => {
    const budget = new CallBudget(1, 1)
    expect(budget.charge()).toBe('ok')
    expect(budget.charge()).toBe('over-hard')
    expect(budget.peek()).toBe('over-hard')
    expect(budget.peek()).toBe('over-hard')
    expect(budget.inWindow).toBe(2)
  })

  // The half that makes a refusal armed by `peek` a rolling window rather than a latch. Without the
  // pruning here, a caller that fell silent for an hour keeps reading `over-hard` off timestamps that
  // are no longer in the window, and the refusal never lifts for the life of the process.
  it('forgets calls that fell out of the hour when peeking, not only when charging', () => {
    let clock = 0
    const budget = new CallBudget(1, 1, () => clock)
    budget.charge()
    budget.charge()
    expect(budget.peek()).toBe('over-hard')
    clock = HOUR + 1
    expect(budget.peek()).toBe('ok')
    expect(budget.inWindow).toBe(0)
  })

  // The refusal must not feed the thing it is refusing. A caller that keeps trying while over the
  // ceiling would otherwise push a fresh timestamp on every attempt, and the window — which only
  // clears by ageing out — would stay above the line for as long as anything kept asking.
  it('does not count a call it refuses', () => {
    const budget = new CallBudget(1, 1, () => 0)
    expect(budget.tryCharge()).toBe('ok')
    expect(budget.tryCharge()).toBe('over-hard')
    expect(budget.tryCharge()).toBe('over-hard')
    expect(budget.inWindow).toBe(1)
  })

  // Same boundary as `charge`, deliberately: the verdict is the one this call WOULD get, so the
  // first call refused is the first one past the ceiling, not the one after it.
  it('refuses at the same call charge would, and keeps what it lets through', () => {
    const charged = new CallBudget(2, 2)
    const tried = new CallBudget(2, 2)
    const verdicts = { charged: [] as string[], tried: [] as string[] }
    for (let i = 0; i < 5; i++) {
      verdicts.charged.push(charged.charge())
      verdicts.tried.push(tried.tryCharge())
    }
    expect(verdicts.tried).toEqual(verdicts.charged)
    expect(verdicts.tried).toEqual(['ok', 'ok', 'over-soft', 'over-soft', 'over-hard'])
    // The refused fifth is the whole difference: `charge` kept it, this did not.
    expect(charged.inWindow).toBe(5)
    expect(tried.inWindow).toBe(4)
  })

  // The consequence the two tests above only imply. Under `charge()` every refusal pushed a fresh
  // timestamp, so a caller that kept asking held its own window above the ceiling and the block
  // outlasted the calls that caused it. The clock has to ADVANCE for that to show: with a frozen one
  // even the old behaviour recovers the moment the hour is stepped over.
  it('lifts the block once the real calls age out, however often it was asked meanwhile', () => {
    let clock = 0
    const budget = new CallBudget(1, 1, () => clock)
    expect(budget.tryCharge()).toBe('ok')
    for (let minute = 1; minute < 60; minute++) {
      clock = minute * 60_000
      expect(budget.tryCharge()).toBe('over-hard')
    }
    clock = HOUR + 1
    expect(budget.tryCharge()).toBe('ok')
  })
})

// JobRun 52 (2026-11-03): the hold poll held the shared window at the hard line in idle operation,
// and the one-off reads that decide a run's next step (peer heads at dispatch, the merge request at
// review entry, the baseline and module reuse of a station-2 re-entry) were refused with it. A
// critical call keeps a reserve above the hard line that background polling cannot spend.
describe('CallBudget priorities', () => {
  it('refuses a background call at the hard line but serves a critical one past it', () => {
    const budget = new CallBudget(1, 2, () => 0)
    expect(budget.tryCharge()).toBe('ok')
    expect(budget.tryCharge()).toBe('over-soft')
    expect(budget.tryCharge()).toBe('over-hard')
    // The reserve is one soft line: the third call is served for a critical caller, the fourth not.
    expect(budget.tryCharge('critical')).toBe('over-soft')
    expect(budget.tryCharge('critical')).toBe('over-hard')
    expect(budget.inWindow).toBe(3)
  })

  // The reserve is spent by critical calls only, so polling stays refused while it lasts.
  it('keeps background calls refused after a critical one used the reserve', () => {
    const budget = new CallBudget(1, 2, () => 0)
    budget.tryCharge()
    budget.tryCharge()
    budget.tryCharge('critical')
    expect(budget.tryCharge('background')).toBe('over-hard')
  })

  it('charges with the priority it is given', () => {
    const budget = new CallBudget(1, 2, () => 0)
    budget.charge()
    budget.charge()
    // The third call is past the hard line of two, and inside the critical reserve of one more.
    expect(budget.charge('critical')).toBe('over-soft')
    expect(budget.charge()).toBe('over-hard')
  })

  it('peeks with the priority it is given', () => {
    const budget = new CallBudget(1, 2, () => 0)
    budget.charge()
    budget.charge()
    budget.charge()
    expect(budget.peek()).toBe('over-hard')
    expect(budget.peek('critical')).toBe('over-soft')
  })

  // The class is shared with the MCP attempt ledger, which knows nothing of the sweep's marks: the
  // priority is what the caller passes, and a mark around the call does not reach the class. Only the
  // budgeted port reads the mark (`workflow/triggers/budgeted-port.ts`).
  it('does not read the priority of the enclosing call', async () => {
    const budget = new CallBudget(1, 2, () => 0)
    budget.charge()
    budget.charge()
    // Each of these would read `over-soft` as a critical call (the reserve of one past the line of two).
    expect(await asCriticalCall(async () => budget.tryCharge())).toBe('over-hard')
    expect(await asCriticalCall(async () => budget.charge())).toBe('over-hard')
    expect(await asCriticalCall(async () => budget.peek())).toBe('over-hard')
    expect(budget.peek('critical')).toBe('over-soft')
  })

  it('carries the mark across awaits and leaves it behind when the work ends', async () => {
    let inside: string | undefined
    await asCriticalCall(async () => {
      await Promise.resolve()
      inside = callPriority()
    })
    expect(inside).toBe('critical')
    expect(callPriority()).toBe('background')
  })

  it('still disables the guard outright at a soft line of zero', () => {
    const budget = new CallBudget(0, 2, () => 0)
    expect(budget.tryCharge('critical')).toBe('ok')
  })
})

// The budgeted port throws this class (`workflow/triggers/budgeted-port.ts`); its spec sends a real
// refusal through `isCallBudgetRefusal`, so the two cannot drift apart unnoticed.
describe('isCallBudgetRefusal', () => {
  it('recognises a refusal, also as the cause of another error', () => {
    const refusal = new CallBudgetRefused(900, 'listOpenMrs')
    expect(isCallBudgetRefusal(refusal)).toBe(true)
    expect(isCallBudgetRefusal(new Error('peer read failed', { cause: refusal }))).toBe(true)
  })

  // The operator reads this line in the log; the class changed how it is recognised, not what it says.
  it('keeps the words an operator knows', () => {
    const refusal = new CallBudgetRefused(900, 'listOpenMrs')
    expect(refusal.message).toBe(
      'Sweep call budget exceeded (900 calls in the last hour); refusing listOpenMrs until the window clears',
    )
    expect(refusal).toBeInstanceOf(Error)
    expect(refusal.name).toBe('CallBudgetRefused')
  })

  // Recognised by its class, not its words: rewording the message must not turn a refusal into a
  // fault, and a provider error that happens to quote the words is not a refusal of this budget.
  it('does not take any other failure for one, whatever its message says', () => {
    expect(isCallBudgetRefusal(new Error('GitLab GET /projects -> 503'))).toBe(false)
    expect(
      isCallBudgetRefusal(
        new Error(
          'Sweep call budget exceeded (900 calls in the last hour); refusing listOpenMrs until the window clears',
        ),
      ),
    ).toBe(false)
    expect(isCallBudgetRefusal(undefined)).toBe(false)
  })
})

describe('asBackgroundCall', () => {
  // Detached work started from inside a critical call (the review entry's assembly) would otherwise
  // inherit the mark and spend the reserve for as long as it runs.
  it('marks the calls of work started inside a critical call as background', async () => {
    let inner: string | undefined
    await asCriticalCall(() =>
      asBackgroundCall(async () => {
        inner = callPriority()
      }),
    )
    expect(inner).toBe('background')
  })
})
