import type { AiProvider } from './ai-provider.types'
import {
  ATTEMPT_CLAMP_FLOOR,
  BudgetWait,
  Budgets,
  SMALL_RESERVATION,
  type Admission,
  type ReserveRequest,
} from './budgets'
import type { CallRow, SettleResult } from './ledger'
import { REVIEW_MAX_TOKENS } from './purposes'
import { GatewayRefusal } from './refusal'

let seq = 0
const row = (over: Partial<CallRow> = {}): CallRow => ({
  id: `call-${++seq}`,
  purpose: 'attempt-agent:opencode',
  callerKind: 'attempt',
  callerRef: 'pod',
  requestedModel: 'attempt-agent:opencode',
  callClass: 'batch',
  billing: 'paid',
  ...over,
})

const settled = (counted: number, over: Partial<SettleResult> = {}): SettleResult => ({
  usage: { in: 0, out: counted, cached: 0 },
  counted,
  estimated: false,
  costUsd: null,
  costSource: 'unknown',
  outcome: 'ok',
  attempts: 1,
  waitMs: 0,
  durationMs: 5,
  ...over,
})

const provider = (over: Partial<AiProvider> = {}): AiProvider =>
  ({ id: 'p', billing: 'paid', ...over }) as AiProvider

type Rows = Record<string, unknown>[]
function setup(
  opts: {
    providers?: AiProvider[]
    attemptRows?: Rows
    accountRows?: Rows
    dayRows?: Rows
    failInsert?: boolean
  } = {},
) {
  const sql: string[] = []
  const pool = {
    query: jest.fn(async (text: string) => {
      sql.push(text)
      if (text.includes('attempt_id = $1')) return { rows: opts.attemptRows ?? [] }
      if (text.includes('join ai_provider')) return { rows: opts.accountRows ?? [] }
      if (text.includes('started_at >= $1')) return { rows: opts.dayRows ?? [] }
      return { rows: [] }
    }),
  }
  const ledger = {
    insertInFlight: jest.fn(async () => {
      if (opts.failInsert) throw new Error('ledger unavailable: connection refused')
    }),
    settle: jest.fn(async () => undefined),
  }
  const list = opts.providers ?? [provider()]
  const providers = { get: (id: string) => list.find((p) => p.id === id) }
  const budgets = new Budgets({ pool: pool as never, ledger, providers })
  return { budgets, pool, ledger, sql }
}

const req = (over: Partial<ReserveRequest> = {}): ReserveRequest => ({
  row: row(),
  providerId: 'p',
  inputChars: 0,
  ...over,
})

type Admitted = { admission: Admission; forwardMaxTokens: number | undefined }
function admitted(r: Admitted | GatewayRefusal): Admitted {
  if (r instanceof GatewayRefusal) throw new Error(`refused ${r.code}: ${r.message}`)
  return r
}
function refused(r: Admitted | GatewayRefusal): GatewayRefusal {
  if (!(r instanceof GatewayRefusal)) throw new Error('admitted, expected a refusal')
  return r
}

describe('Budgets: output clamp (P§3.6)', () => {
  it('clamps a requested max_tokens to the model maximum and forwards it', async () => {
    const { budgets } = setup()
    const r = admitted(
      await budgets.reserve(req({ requestedOutput: 10_000_000, modelMaxOutput: 32_000 })),
    )
    expect(r.forwardMaxTokens).toBe(32_000)
  })

  it('forwards nothing when neither the client nor the model sets one; reserves 128 000', async () => {
    const { budgets, ledger } = setup()
    const r = admitted(await budgets.reserve(req({ inputChars: 400 })))
    expect(r.forwardMaxTokens).toBeUndefined()
    expect(ledger.insertInFlight).toHaveBeenCalledWith(expect.anything(), {
      tokens: 100 + 128_000,
      usd: null,
      counted: 100 + 128_000,
    })
  })

  it('writes the model maximum when the client sent none', async () => {
    const { budgets } = setup()
    const r = admitted(await budgets.reserve(req({ modelMaxOutput: 8_000 })))
    expect(r.forwardMaxTokens).toBe(8_000)
  })
})

describe('Budgets: account scope (I-05, R-51)', () => {
  it('I-05: limit 10 000, 50 concurrent calls of <= 1 000, usage <= reservation -> spent <= limit', async () => {
    const { budgets } = setup({ providers: [provider({ budgetTokens: 10_000 })] })
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        budgets.reserve(req({ inputChars: 400, requestedOutput: 900 })),
      ),
    )
    const ok = results.filter((r): r is Admitted => !(r instanceof GatewayRefusal))
    expect(ok).toHaveLength(10)
    for (const r of results.filter((x) => x instanceof GatewayRefusal)) {
      expect((r as GatewayRefusal).code).toBe('budget-account')
    }
    await Promise.all(ok.map((r, i) => budgets.settle(r.admission, settled(1_000 - i * 10))))
    const acct = budgets.snapshot().find((s) => s.key === 'account:p')!
    expect(acct.spentTokens).toBeLessThanOrEqual(10_000)
    expect(acct.reservedTokens).toBe(0)
    expect(
      refused(await budgets.reserve(req({ inputChars: 400, requestedOutput: 900 }))).code,
    ).toBe('budget-account')
  })

  it('I-05 overrun: spent - limit <= the sum of (actual - reserved) of the calls in flight', async () => {
    const { budgets } = setup({ providers: [provider({ budgetTokens: 10_000 })] })
    const ok = (
      await Promise.all(
        Array.from({ length: 50 }, () =>
          budgets.reserve(req({ inputChars: 400, requestedOutput: 900 })),
        ),
      )
    ).filter((r): r is Admitted => !(r instanceof GatewayRefusal))
    await Promise.all(ok.map((r) => budgets.settle(r.admission, settled(1_500))))
    const acct = budgets.snapshot().find((s) => s.key === 'account:p')!
    expect(acct.spentTokens - 10_000).toBeLessThanOrEqual(ok.length * (1_500 - 1_000))
  })

  it('money budget: a paid model without a price -> price-missing, nothing inserted', async () => {
    const { budgets, ledger } = setup({ providers: [provider({ budgetUsd: 5 })] })
    const r = refused(await budgets.reserve(req({ prices: null, requestedOutput: 1_000 })))
    expect(r.code).toBe('price-missing')
    expect(ledger.insertInFlight).not.toHaveBeenCalled()
  })

  it('money budget: a priced call reserves its money, the next one past the limit is refused', async () => {
    const { budgets, ledger } = setup({ providers: [provider({ budgetUsd: 2 })] })
    const prices = { inPerM: 1, outPerM: 10 }
    admitted(await budgets.reserve(req({ inputChars: 4_000_000, requestedOutput: 50_000, prices })))
    expect(ledger.insertInFlight).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ usd: 1.5 }),
    )
    admitted(await budgets.reserve(req({ requestedOutput: 10_000, prices })))
    // 1.5 + 0.1 reserved; 0.6 more does not fit under 2.
    expect(refused(await budgets.reserve(req({ requestedOutput: 60_000, prices }))).code).toBe(
      'budget-account',
    )
  })

  it('a free provider never needs a price', async () => {
    const { budgets } = setup({ providers: [provider({ billing: 'free', budgetUsd: 1 })] })
    const result = await budgets.reserve(req({ prices: null, requestedOutput: 1_000 }))
    expect(result).not.toBeInstanceOf(GatewayRefusal)
  })
})

describe('Budgets: attempt scope (R-50)', () => {
  const attempt = (limit: number, key = 'attempt:7:author') => ({ key, limit })

  it('limit 1 000: call 1 uses 600, call 2 asks 2 000 -> forwarded 1 024, call 3 refused', async () => {
    const { budgets } = setup()
    const one = admitted(
      await budgets.reserve(req({ attempt: attempt(1_000), requestedOutput: 500 })),
    )
    await budgets.settle(one.admission, settled(600))
    const two = admitted(
      await budgets.reserve(req({ attempt: attempt(1_000), requestedOutput: 2_000 })),
    )
    expect(two.forwardMaxTokens).toBe(ATTEMPT_CLAMP_FLOOR)
    await budgets.settle(two.admission, settled(500))
    const three = refused(await budgets.reserve(req({ attempt: attempt(1_000) })))
    expect(three.code).toBe('budget-attempt')
  })

  it('400 000 limit, 100 000 spent (seeded from the ledger): four concurrent 128 000 calls admitted', async () => {
    const { budgets, sql } = setup({
      attemptRows: [{ purpose: 'attempt-agent:opencode', tokens: '100000' }],
    })
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        budgets.reserve(req({ attempt: attempt(400_000), requestedOutput: 128_000 })),
      ),
    )
    for (const r of results) expect(admitted(r).forwardMaxTokens).toBe(128_000)
    expect(sql.filter((s) => s.includes('attempt_id = $1'))).toHaveLength(1)
    const state = budgets.snapshot().find((s) => s.key === 'attempt:7:author')!
    expect(state.spentTokens).toBe(100_000)
    expect(state.reservedTokens).toBe(4 * SMALL_RESERVATION)
  })

  it('the lazy seed counts only the purposes of the key role', async () => {
    const { budgets } = setup({
      attemptRows: [
        { purpose: 'attempt-agent:opencode', tokens: '1000' },
        { purpose: 'inner-review:opencode', tokens: '200' },
        { purpose: 'inner-review', tokens: '5000' },
      ],
    })
    admitted(await budgets.reserve(req({ attempt: attempt(400_000) })))
    admitted(await budgets.reserve(req({ attempt: attempt(400_000, 'attempt:7:review') })))
    const spent = (k: string) => budgets.snapshot().find((s) => s.key === k)!.spentTokens
    expect(spent('attempt:7:author')).toBe(1_200)
    expect(spent('attempt:7:review')).toBe(5_000)
  })

  it('32 concurrent 128 000 calls on 400 000: first four at 128 000, the rest sum <= 400 000 - 4 x 8 192, others wait', async () => {
    const { budgets } = setup()
    const results = await Promise.all(
      Array.from({ length: 32 }, () =>
        budgets.reserve(req({ attempt: attempt(400_000), requestedOutput: 128_000 })),
      ),
    )
    const ok = results.filter((r): r is Admitted => !(r instanceof GatewayRefusal))
    expect(ok.slice(0, 4).map((r) => r.forwardMaxTokens)).toEqual([
      128_000, 128_000, 128_000, 128_000,
    ])
    const rest = ok.slice(4).reduce((s, r) => s + (r.forwardMaxTokens ?? 128_000), 0)
    expect(rest).toBeLessThanOrEqual(400_000 - 4 * SMALL_RESERVATION)
    const waits = results.filter((r) => r instanceof GatewayRefusal)
    expect(waits.length).toBeGreaterThan(0)
    for (const w of waits) {
      expect(w).toBeInstanceOf(BudgetWait)
      expect((w as GatewayRefusal).code).toBe('rate-limited')
    }
  })

  it('a settle releases room for a waiting call', async () => {
    const { budgets } = setup()
    const ok = (
      await Promise.all(
        Array.from({ length: 8 }, () =>
          budgets.reserve(req({ attempt: attempt(400_000), requestedOutput: 128_000 })),
        ),
      )
    ).filter((r): r is Admitted => !(r instanceof GatewayRefusal))
    expect(
      await budgets.reserve(req({ attempt: attempt(400_000), requestedOutput: 128_000 })),
    ).toBeInstanceOf(BudgetWait)
    await budgets.settle(ok[5].admission, settled(1_000))
    admitted(await budgets.reserve(req({ attempt: attempt(400_000), requestedOutput: 128_000 })))
  })

  it('thinking.budget_tokens 16 000 with 10 000 left -> budget-attempt, nothing inserted', async () => {
    const { budgets, ledger } = setup()
    const r = refused(
      await budgets.reserve(
        req({ attempt: attempt(10_000), requestedOutput: 32_000, thinkingBudget: 16_000 }),
      ),
    )
    expect(r.code).toBe('budget-attempt')
    expect(r.message).toMatch(/thinking\.budget_tokens 16000/)
    expect(ledger.insertInFlight).not.toHaveBeenCalled()
  })

  it('a reviewer token at its limit -> budget-attempt naming the reviewer token limit', async () => {
    const { budgets } = setup()
    const key = 'attempt:7:review'
    const one = admitted(await budgets.reserve(req({ attempt: attempt(1_000, key) })))
    await budgets.settle(one.admission, settled(1_000))
    const r = refused(await budgets.reserve(req({ attempt: attempt(1_000, key) })))
    expect(r.code).toBe('budget-attempt')
    expect(r.message).toContain('reviewer token limit `reviewMaxTokens`')
    expect(r.message).toContain('1000 of 1000')
  })

  // The attempt-790 shape (P§3.3/3.6): a lane run is two turns over a 162 757-byte prompt;
  // turn 2 re-sends the transcript plus a 10 000-token tool result; answers are 13 600 tokens.
  async function laneRuns(budgets: Budgets, runs: number): Promise<GatewayRefusal[]> {
    const prompt = 162_757
    const key = 'attempt:790:review'
    const refusals: GatewayRefusal[] = []
    const turn = async (inputChars: number, counted: number) => {
      const r = await budgets.reserve(
        req({
          row: row({ purpose: 'inner-review', requestedModel: 'inner-review' }),
          attempt: { key, limit: REVIEW_MAX_TOKENS },
          inputChars,
          requestedOutput: 32_000,
        }),
      )
      if (r instanceof GatewayRefusal) refusals.push(r)
      else await budgets.settle(r.admission, settled(counted))
    }
    for (let done = 0; done < runs; done += 19) {
      const lanes = Math.min(19, runs - done)
      await Promise.all(Array.from({ length: lanes }, () => turn(prompt, 40_700 + 13_600)))
      await Promise.all(
        Array.from({ length: lanes }, () =>
          turn(prompt + 4 * (13_600 + 10_000), 40_700 + 13_600 + 10_000 + 13_600),
        ),
      )
    }
    return refusals
  }

  it('82 lane runs, each retried once (~21.7 M), stay under the reviewer token m', async () => {
    const { budgets } = setup()
    expect(await laneRuns(budgets, 164)).toEqual([])
    const spent = budgets.snapshot().find((s) => s.key === 'attempt:790:review')!.spentTokens
    expect(spent).toBe(164 * 132_200)
  })

  it('the INNER_REVISION_CAP bound, 132 lane runs (~17.5 M), stays under it', async () => {
    const { budgets } = setup()
    expect(await laneRuns(budgets, 132)).toEqual([])
  })
})

describe('Budgets: settle, release, ledger', () => {
  it('settle is idempotent per call id', async () => {
    const { budgets, ledger } = setup()
    const r = admitted(await budgets.reserve(req({ requestedOutput: 1_000 })))
    await budgets.settle(r.admission, settled(800))
    await budgets.settle(r.admission, settled(800))
    expect(ledger.settle).toHaveBeenCalledTimes(1)
    expect(budgets.snapshot().find((s) => s.key === 'account:p')!.spentTokens).toBe(800)
  })

  it('release frees the reservation, books nothing and closes the row as aborted', async () => {
    const { budgets, ledger } = setup()
    const r = admitted(
      await budgets.reserve(
        req({ requestedOutput: 1_000, attempt: { key: 'attempt:1:author', limit: 5_000 } }),
      ),
    )
    await budgets.release(r.admission)
    await budgets.release(r.admission)
    expect(ledger.settle).toHaveBeenCalledTimes(1)
    expect(ledger.settle).toHaveBeenCalledWith(
      r.admission.callId,
      expect.objectContaining({ outcome: 'aborted', counted: 0 }),
    )
    for (const s of budgets.snapshot()) {
      expect(s.reservedTokens).toBe(0)
      expect(s.spentTokens).toBe(0)
    }
  })

  it('a failed in-flight insert -> ledger-unavailable, the reservation is rolled back', async () => {
    const { budgets } = setup({ failInsert: true })
    const r = refused(await budgets.reserve(req({ requestedOutput: 1_000 })))
    expect(r.code).toBe('ledger-unavailable')
    for (const s of budgets.snapshot()) expect(s.reservedTokens).toBe(0)
  })

  it('the in-flight row carries the reservation, the attempt one the small reservation', async () => {
    const { budgets, ledger } = setup()
    const r = admitted(
      await budgets.reserve(
        req({
          inputChars: 4_000,
          requestedOutput: 20_000,
          attempt: { key: 'attempt:1:author', limit: 1e6 },
        }),
      ),
    )
    expect(ledger.insertInFlight).toHaveBeenCalledWith(
      expect.objectContaining({ id: r.admission.callId }),
      { tokens: 21_000, usd: null, counted: SMALL_RESERVATION },
    )
  })
})

describe('Budgets: seed (after the sweep)', () => {
  it('counts interrupted rows at their reservation and refuses against the seeded spend', async () => {
    const { budgets, sql } = setup({
      providers: [provider({ budgetTokens: 6_000 })],
      accountRows: [{ provider_id: 'p', tokens: '5000', usd: '1.5' }],
      dayRows: [{ provider_id: 'p', tokens: '700', usd: '0.2' }],
    })
    await budgets.seed()
    const acct = sql.find((s) => s.includes('join ai_provider'))!
    expect(acct).toMatch(/outcome = 'interrupted' then coalesce\(c\.reserved_tokens/)
    expect(acct).toMatch(/not in \('in-flight', 'refused'\)/)
    expect(acct).toMatch(/budget_since/)
    const state = budgets.snapshot()
    expect(state.find((s) => s.key === 'account:p')).toMatchObject({
      spentTokens: 5_000,
      spentUsd: 1.5,
      limitTokens: 6_000,
    })
    expect(state.find((s) => s.scope === 'day' && s.providerId === 'p')).toMatchObject({
      spentTokens: 700,
    })
    expect(refused(await budgets.reserve(req({ requestedOutput: 2_000 }))).code).toBe(
      'budget-account',
    )
  })
})
