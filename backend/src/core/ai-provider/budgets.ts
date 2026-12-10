// Budgets and admission (design P§3.6, I-05, I-21, R-50, R-51). In-memory counters
// `{spent, reserved}` per scope key, seeded from `ai_call` at boot (after the sweep) and lazily per
// attempt token. `reserve()` is the only place an `Admission` is made, and it inserts the call's
// `in-flight` row in the same step, so no upstream request leaves the module unbooked.
import type { Pool } from 'pg'
import { errorMessage } from '../util/error-message'
import type { AiProvider } from './ai-provider.types'
import type { CallRow, Ledger, SettleResult } from './ledger'
import { declOf } from './purposes'
import { GatewayRefusal } from './refusal'

declare const brand: unique symbol
/** Proof that a call was admitted. Only `Budgets.reserve()` creates one; the brand is not exported. */
export type Admission = { readonly callId: string; readonly [brand]: true }

// ponytail: default cap, set maxOutputTokens per model to go lower. Used for the reservation only,
// never written into a request body.
export const DEFAULT_OUTPUT_CAP = 128_000
export const ATTEMPT_CLAMP_FLOOR = 1_024
export const SMALL_RESERVATION = 8_192
/** Concurrent calls of one attempt key that reserve only SMALL_RESERVATION (parallel Task subagents). */
export const SMALL_RESERVATION_CALLS = 4

export interface ReserveRequest {
  row: CallRow
  providerId: string
  inputChars: number
  /** The client's `max_tokens` / `max_completion_tokens`, when it sent one. */
  requestedOutput?: number
  /** The route model's `maxOutputTokens`. */
  modelMaxOutput?: number
  prices?: { inPerM: number; outPerM: number; cachedPerM?: number } | null
  /**
   * Counter key 'attempt:<id>:<role>' (role 'author' or 'review'), 'spawn:<id>' or 'run:<id>', and
   * the token's `m`.
   */
  attempt?: { key: string; limit: number }
  /** The body's `thinking.budget_tokens`. */
  thinkingBudget?: number
}

export interface BudgetState {
  key: string
  scope: 'account' | 'day' | 'attempt'
  providerId?: string
  spentTokens: number
  spentUsd: number
  reservedTokens: number
  reservedUsd: number
  limitTokens?: number
  limitUsd?: number
  warnPct?: number
}

/**
 * The attempt key has no room for another full reservation: the pass-through FIFO waits for a
 * settle and retries (Task 3.4). A caller that does not wait answers it as the 429 it is.
 */
export class BudgetWait extends GatewayRefusal {
  constructor(key: string) {
    super('rate-limited', `${key}: no room until a call in flight settles`)
  }
}

export interface BudgetsDeps {
  pool: Pick<Pool, 'query'>
  ledger: Pick<Ledger, 'insertInFlight' | 'settle'>
  providers: { get(id: string): AiProvider | undefined }
  now?: () => number
}

interface Counter {
  spentTokens: number
  spentUsd: number
  reservedTokens: number
  reservedUsd: number
  /** Attempt keys: calls in flight, and the token's `m` last seen. */
  inFlight: number
  limit?: number
}

interface Held {
  key: string
  tokens: number
  usd: number
}

interface Reservation {
  held: Held[]
  attemptKey?: string
  startedAt: number
}

const pad = (n: number) => String(n).padStart(2, '0')
/** The backend's local calendar day (A-26). */
export const dayOf = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export class Budgets {
  private readonly counters = new Map<string, Counter>()
  private readonly open = new Map<string, Reservation>()
  private readonly attemptSeeds = new Map<string, Promise<void>>()
  private readonly now: () => number

  constructor(private readonly deps: BudgetsDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * Account (since `budget_since`) and today's spend from the ledger. Runs after the boot sweep,
   * so the calls a restart cut are counted at their reservation. Reservations are left alone.
   */
  async seed(): Promise<void> {
    const spent = `coalesce(sum(case when c.outcome = 'interrupted' then coalesce(c.reserved_tokens, c.tokens_counted) else c.tokens_counted end), 0) as tokens,
       coalesce(sum(c.cost_usd), 0) as usd`
    const terminal = `c.outcome not in ('in-flight', 'refused')`
    const account = await this.deps.pool.query<{
      provider_id: string
      tokens: string
      usd: string
    }>(
      `select c.provider_id, ${spent}
       from ai_call c join ai_provider p on p.id = c.provider_id
       where ${terminal} and c.started_at >= coalesce(p.budget_since, '-infinity'::timestamptz)
       group by c.provider_id`,
    )
    const now = this.now()
    const d = new Date(now)
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate())
    const day = await this.deps.pool.query<{
      provider_id: string | null
      tokens: string
      usd: string
    }>(
      `select c.provider_id, ${spent}
       from ai_call c
       where ${terminal} and c.started_at >= $1
       group by c.provider_id`,
      [midnight],
    )
    for (const [key, c] of this.counters) {
      if (key.startsWith('account:') || key.startsWith('day:')) {
        c.spentTokens = 0
        c.spentUsd = 0
      }
    }
    for (const r of account.rows) this.addSpent(`account:${r.provider_id}`, r)
    const today = `day:${dayOf(now)}`
    for (const r of day.rows) {
      this.addSpent(today, r)
      if (r.provider_id) this.addSpent(`${today}:${r.provider_id}`, r)
    }
  }

  async reserve(
    r: ReserveRequest,
  ): Promise<{ admission: Admission; forwardMaxTokens: number | undefined } | GatewayRefusal> {
    // Output clamp, before any scope.
    const modelCap = r.modelMaxOutput ?? DEFAULT_OUTPUT_CAP
    const clamped = Math.min(r.requestedOutput ?? modelCap, modelCap)
    let forward = r.requestedOutput !== undefined ? clamped : r.modelMaxOutput
    let output = clamped

    let attemptReserve = 0
    if (r.attempt) {
      // Synchronous after the seed to the counter update: concurrent reserves see each other.
      const share =
        (await this.seedRefusal(r.attempt.key)) ?? this.attemptShare(r, r.attempt, clamped)
      if (share instanceof GatewayRefusal) return share
      output = share.output
      attemptReserve = share.attemptReserve
      // Written only when lower than the model clamp: an absent value stays absent while there is room.
      if (output < clamped) forward = output
    }

    const p = this.deps.providers.get(r.providerId)
    const inputTokens = Math.ceil(Math.max(0, r.inputChars) / 4)
    const tokens = inputTokens + output
    const paid = (p?.billing ?? 'paid') === 'paid'
    let usd: number | null = 0
    if (paid)
      usd = r.prices ? (inputTokens * r.prices.inPerM + output * r.prices.outPerM) / 1e6 : null
    const account = `account:${r.providerId}`
    const over = this.check(r.providerId, tokens, usd, r.row.modelId)
    if (over) return over

    // Day scopes are slice 1b: the counters are kept, no limit is read.
    const startedAt = this.now()
    const day = `day:${dayOf(startedAt)}`
    const held: Held[] = [account, day, `${day}:${r.providerId}`].map((key) => ({
      key,
      tokens,
      usd: usd ?? 0,
    }))
    if (r.attempt) held.push({ key: r.attempt.key, tokens: attemptReserve, usd: 0 })
    const callId = r.row.id
    this.hold({ held, attemptKey: r.attempt?.key, startedAt }, callId)

    const failed = await this.insertHeld(r, {
      tokens,
      usd,
      counted: r.attempt ? attemptReserve : tokens,
    })
    if (failed) return failed
    return { admission: { callId } as Admission, forwardMaxTokens: forward }
  }

  /** Writes the in-flight ledger row; on failure the hold is dropped and the refusal returned. */
  private async insertHeld(
    r: ReserveRequest,
    amounts: { tokens: number; usd: number | null; counted: number },
  ): Promise<GatewayRefusal | null> {
    try {
      await this.deps.ledger.insertInFlight(r.row, amounts)
      return null
    } catch (e) {
      this.drop(r.row.id)
      return new GatewayRefusal('ledger-unavailable', errorMessage(e))
    }
  }

  private async seedRefusal(key: string): Promise<GatewayRefusal | null> {
    try {
      await this.seedAttempt(key)
      return null
    } catch (e) {
      return new GatewayRefusal('ledger-unavailable', `attempt seed failed: ${errorMessage(e)}`)
    }
  }

  /** The attempt scope's share of one reserve: the output it allows and the tokens it holds. */
  private attemptShare(
    r: ReserveRequest,
    attempt: NonNullable<ReserveRequest['attempt']>,
    clamped: number,
  ): { output: number; attemptReserve: number } | GatewayRefusal {
    const c = this.counter(attempt.key)
    c.limit = attempt.limit
    const left = attempt.limit - c.spentTokens
    if (left <= 0) return new GatewayRefusal('budget-attempt', this.attemptDetail(attempt.key, c))
    const room = left - c.reservedTokens
    let output: number
    let attemptReserve: number
    if (c.inFlight < SMALL_RESERVATION_CALLS) {
      output = Math.min(clamped, Math.max(room, ATTEMPT_CLAMP_FLOOR))
      attemptReserve = Math.min(output, SMALL_RESERVATION)
    } else {
      if (room < ATTEMPT_CLAMP_FLOOR) return new BudgetWait(attempt.key)
      output = Math.min(clamped, room)
      attemptReserve = output
    }
    if (r.thinkingBudget !== undefined && output <= r.thinkingBudget) {
      return new GatewayRefusal(
        'budget-attempt',
        `thinking.budget_tokens ${r.thinkingBudget} >= max_tokens ${output} left by the attempt token limit`,
      )
    }
    return { output, attemptReserve }
  }

  /** The account scope for `tokens` and `usd` (null = unpriced), as a dry run: nothing is held. */
  check(
    providerId: string,
    tokens: number,
    usd: number | null,
    modelId?: string,
  ): GatewayRefusal | null {
    const p = this.deps.providers.get(providerId)
    const a = this.counter(`account:${providerId}`)
    if (p?.budgetUsd != null && usd === null) {
      return new GatewayRefusal(
        'price-missing',
        `model ${modelId ?? '?'} on ${providerId} has no price and the provider has a money budget`,
      )
    }
    if (p?.budgetTokens != null && a.spentTokens + a.reservedTokens + tokens > p.budgetTokens) {
      return new GatewayRefusal(
        'budget-account',
        `${providerId} token budget ${p.budgetTokens}: spent ${a.spentTokens}, reserved ${a.reservedTokens}, asked ${tokens}`,
      )
    }
    if (p?.budgetUsd != null && a.spentUsd + a.reservedUsd + (usd ?? 0) > p.budgetUsd) {
      return new GatewayRefusal(
        'budget-account',
        `${providerId} money budget ${p.budgetUsd}: spent ${a.spentUsd}, reserved ${a.reservedUsd}, asked ${usd}`,
      )
    }
    return null
  }

  /** Books actual (or estimated) use. Idempotent per call id. */
  async settle(a: Admission, s: SettleResult): Promise<void> {
    const res = this.drop(a.callId)
    if (!res) return
    for (const h of res.held) {
      const c = this.counter(h.key)
      c.spentTokens += s.counted
      c.spentUsd += s.costUsd ?? 0
    }
    await this.deps.ledger.settle(a.callId, s)
  }

  /** Refusal or abort before any output: the reservation goes back, nothing is booked. */
  async release(a: Admission): Promise<void> {
    const res = this.drop(a.callId)
    if (!res) return
    await this.deps.ledger.settle(a.callId, {
      usage: null,
      counted: 0,
      estimated: false,
      costUsd: null,
      costSource: 'unknown',
      outcome: 'aborted',
      reason: 'released-before-output',
      attempts: 0,
      waitMs: 0,
      durationMs: Math.max(0, this.now() - res.startedAt),
    })
  }

  snapshot(): BudgetState[] {
    return [...this.counters].map(([key, c]) => {
      const base = {
        key,
        spentTokens: c.spentTokens,
        spentUsd: c.spentUsd,
        reservedTokens: c.reservedTokens,
        reservedUsd: c.reservedUsd,
      }
      // A host CLI spawn's or a documentation run's `m` is a per-token limit like an attempt's.
      if (key.startsWith('attempt:') || key.startsWith('spawn:') || key.startsWith('run:')) {
        return { ...base, scope: 'attempt', limitTokens: c.limit }
      }
      if (key.startsWith('day:')) {
        const providerId = key.split(':')[2]
        return { ...base, scope: 'day', ...(providerId ? { providerId } : {}) }
      }
      const providerId = key.slice('account:'.length)
      const p = this.deps.providers.get(providerId)
      return {
        ...base,
        scope: 'account',
        providerId,
        limitTokens: p?.budgetTokens,
        limitUsd: p?.budgetUsd,
        warnPct: p?.warnPct,
      }
    })
  }

  private attemptDetail(key: string, c: Counter): string {
    let which = 'attempt token limit `maxTokens`'
    if (key.startsWith('spawn:')) which = 'host CLI token limit `spawnMaxTokens`'
    else if (key.startsWith('run:')) which = 'documentation run token limit `maxTokens`'
    else if (key.endsWith(':review')) which = 'reviewer token limit `reviewMaxTokens`'
    return `${which}, spent ${c.spentTokens} of ${c.limit}`
  }

  private counter(key: string): Counter {
    let c = this.counters.get(key)
    if (!c) {
      c = { spentTokens: 0, spentUsd: 0, reservedTokens: 0, reservedUsd: 0, inFlight: 0 }
      this.counters.set(key, c)
    }
    return c
  }

  private addSpent(key: string, r: { tokens: string; usd: string }): void {
    const c = this.counter(key)
    c.spentTokens += Number(r.tokens)
    c.spentUsd += Number(r.usd)
  }

  private hold(res: Reservation, callId: string): void {
    for (const h of res.held) {
      const c = this.counter(h.key)
      c.reservedTokens += h.tokens
      c.reservedUsd += h.usd
    }
    if (res.attemptKey) this.counter(res.attemptKey).inFlight++
    this.open.set(callId, res)
  }

  private drop(callId: string): Reservation | undefined {
    const res = this.open.get(callId)
    if (!res) return undefined
    this.open.delete(callId)
    for (const h of res.held) {
      const c = this.counter(h.key)
      c.reservedTokens -= h.tokens
      c.reservedUsd -= h.usd
    }
    if (res.attemptKey) this.counter(res.attemptKey).inFlight--
    return res
  }

  /**
   * Drops a per-token scope whose token is dead (a host CLI spawn that ended), unless a call of it
   * is still open; that one then stays until restart (a few numbers, nothing else reads it).
   */
  forget(key: string): void {
    const c = this.counters.get(key)
    if (c && (c.inFlight > 0 || c.reservedTokens > 0)) return
    this.counters.delete(key)
    this.attemptSeeds.delete(key)
  }

  /** Once per key: the spend already in the ledger for this attempt and role. */
  private seedAttempt(key: string): Promise<void> {
    let p = this.attemptSeeds.get(key)
    if (!p) {
      p = this.loadAttempt(key)
      this.attemptSeeds.set(key, p)
      p.catch(() => this.attemptSeeds.delete(key))
    }
    return p
  }

  private async loadAttempt(key: string): Promise<void> {
    const m = /^attempt:(\d+):(.+)$/.exec(key)
    if (!m) return
    const review = m[2] === 'review'
    const res = await this.deps.pool.query<{ purpose: string; tokens: string }>(
      `select purpose, coalesce(sum(tokens_counted), 0) as tokens
       from ai_call where attempt_id = $1 and outcome not in ('in-flight', 'refused')
       group by purpose`,
      [m[1]],
    )
    const c = this.counter(key)
    for (const r of res.rows) {
      const decl = declOf(r.purpose)
      const ours = review ? decl?.reviewMaxTokens !== undefined : decl?.chargesAttempt === true
      if (ours) c.spentTokens += Number(r.tokens)
    }
  }
}
