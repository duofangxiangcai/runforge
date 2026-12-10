import { callPriority, CallBudgetRefused } from './call-budget'
import { FirstTryCritical } from './first-try-critical'

const seenBy = (seen: string[]) => async () => {
  seen.push(callPriority())
  return 'read'
}

describe('FirstTryCritical', () => {
  it('reads critical on the first try of a key and in the background on every later one', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    const first = tries.reader('7:visit-1')
    await first(seenBy(seen))
    await first(seenBy(seen))
    const second = tries.reader('7:visit-1')
    await second(seenBy(seen))
    expect(seen).toEqual(['critical', 'critical', 'background'])
  })

  it('keeps keys apart', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    await tries.reader('7:visit-1')(seenBy(seen))
    await tries.reader('7:visit-2')(seenBy(seen))
    expect(seen).toEqual(['critical', 'critical'])
  })

  // A try that stops before its first read (no qa attempt yet, waiting for the review) spends
  // nothing, so the first try that does read is still the critical one.
  it('spends the first try only once a read is made', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    tries.reader('7:visit-1')
    await tries.reader('7:visit-1')(seenBy(seen))
    expect(seen).toEqual(['critical'])
  })

  // A refused call was never made and never charged: the try did not happen as far as the provider
  // and the budget are concerned, so the next one is the first again (W1: a multi-repo description
  // whose sibling read was refused stayed refused for the rest of the visit).
  it('does not count a try as spent when one of its reads was refused by the budget', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    const first = tries.reader('7:visit-1')
    await first(seenBy(seen))
    const refusal = new CallBudgetRefused(900, 'listMergedMrs')
    await expect(
      first(async () => {
        throw new Error('set facts unreadable', { cause: refusal })
      }),
    ).rejects.toThrow('set facts unreadable')
    await tries.reader('7:visit-1')(seenBy(seen))
    expect(seen).toEqual(['critical', 'critical'])
  })

  it('counts a try as spent when a read failed for any other reason', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    await expect(
      tries.reader('7:visit-1')(async () => {
        throw new Error('GitLab GET /merge_requests -> 503')
      }),
    ).rejects.toThrow('503')
    await tries.reader('7:visit-1')(seenBy(seen))
    expect(seen).toEqual(['background'])
  })

  // A later try is background already, and its refusal must not hand the key a critical try again:
  // a stuck visit would otherwise poll out of the reserve after every refusal.
  it('leaves a background try refused by the budget spent', async () => {
    const tries = new FirstTryCritical()
    const seen: string[] = []
    await tries.reader('7:visit-1')(seenBy(seen))
    await expect(
      tries.reader('7:visit-1')(async () => {
        throw new CallBudgetRefused(900, 'listOpenMrs')
      }),
    ).rejects.toBeInstanceOf(CallBudgetRefused)
    await tries.reader('7:visit-1')(seenBy(seen))
    expect(seen).toEqual(['critical', 'background'])
  })

  // The sets the two callers kept never shrank; a visit that completed now leaves nothing behind.
  it('forgets a key, so a completed visit leaves nothing behind', async () => {
    const tries = new FirstTryCritical()
    await tries.reader('7:visit-1')(seenBy([]))
    await tries.reader('8:visit-1')(seenBy([]))
    expect(tries.size).toBe(2)
    tries.forget('7:visit-1')
    expect(tries.size).toBe(1)
  })
})
