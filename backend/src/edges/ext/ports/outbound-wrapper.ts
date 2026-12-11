import { Logger } from '@nestjs/common'
import type { DbTime, Queryable } from '../../../engine/shell'
import { errorMessage } from '../../../core/util/error-message'
import {
  BucketCache,
  DEFAULT_BREAKER,
  RetryBudget,
  SubjectBreaker,
  type BreakerConfig,
  type Now,
} from './breaker'
import { mask } from './mask'
import {
  ExtPortError,
  type BreakerState,
  type CallContext,
  type CallSpec,
  type ExtFailureReason,
  type ExtHealthSink,
  type FailureEvidence,
  type OutboundWrapper,
  type Subject,
  type WrapperResult,
} from './types'

// The one outbound wrapper (EXT §4.3, D-07): per-call timeout bounded by the caller's remaining
// deadline, transportRetry, per-subject retry budget, per-subject breaker (its open state IS the
// subject's OutageWindow in HLT), shared 60 s bucket read cache. MGW uses it for provider:<name>.

export interface WrapperDeps {
  pool?: Queryable | null
  health?: ExtHealthSink | null
  now?: Now
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  dbNow?: () => Promise<DbTime>
  breaker?: BreakerConfig
  rng?: () => number
}

type Try =
  | { t: 'ok'; value: unknown }
  | { t: 'status'; status: number; error: string; retryAfterS?: number }
  | { t: 'timeout'; error: string }
  | { t: 'network'; refused: boolean; error: string }
  | { t: 'port'; reason: ExtFailureReason; error: string; extra: Record<string, unknown> }
  | { t: 'cancelled' }

const logger = new Logger('ExtOutbound')

export class OutboundWrapperService implements OutboundWrapper {
  private readonly breakers = new Map<Subject, SubjectBreaker>()
  private readonly budgets = new Map<Subject, RetryBudget>()
  private readonly budgetOverrides = new Map<string, { ratio: number; floor: number }>()
  private readonly cache = new BucketCache()
  private readonly now: Now
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly rng: () => number
  // wb_ext_* counters (EXT §8), read by HLT's metrics page through metricsSnapshot().
  private readonly counters = new Map<string, number>()
  private dbOffsetMs = 0
  private offsetMeasuredAt = 0

  constructor(private readonly deps: WrapperDeps = {}) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? abortableSleep
    this.rng = deps.rng ?? Math.random
  }

  // Restores open breakers and per-subject budget overrides (breaker_state, retry_budget).
  async load(): Promise<void> {
    const pool = this.deps.pool
    if (!pool) return
    this.offsetMeasuredAt = this.now()
    await this.measureOffset()
    try {
      const b = await pool.query<{
        subject: string
        state: string
        since: Date
        outage_window_id: string | null
      }>(
        `select subject, state, since, outage_window_id from breaker_state where state <> 'closed'`,
      )
      for (const r of b.rows) {
        this.breaker(r.subject as Subject).restoreOpen(
          new Date(r.since).getTime(),
          r.outage_window_id ?? undefined,
        )
      }
      const rb = await pool.query<{ subject: string; ratio: string; floor_per_min: number }>(
        `select subject, ratio, floor_per_min from retry_budget`,
      )
      for (const r of rb.rows) {
        this.budgetOverrides.set(r.subject, { ratio: Number(r.ratio), floor: r.floor_per_min })
        this.budgets.get(r.subject as Subject)?.configure(Number(r.ratio), r.floor_per_min)
      }
    } catch (err) {
      logger.warn(
        `breaker_state / retry_budget not readable, starting closed: ${errorMessage(err)}`,
      )
    }
  }

  breakerState(subject: Subject): BreakerState {
    const b = this.breaker(subject)
    return {
      state: b.state,
      since: new Date(b.sinceMs).toISOString() as DbTime,
      ...(b.outageWindowId ? { outageWindowId: b.outageWindowId } : {}),
    }
  }

  metricsSnapshot(): Record<string, number> {
    return Object.fromEntries(this.counters)
  }

  async call<T>(spec: CallSpec<T>, ctx: CallContext): Promise<WrapperResult<T>> {
    const started = this.now()
    const res = await this.callInner(spec, ctx)
    const outcome = res.ok ? (res.fromCache ? 'cache' : 'ok') : res.reason
    this.count(`wb_ext_calls_total{subject="${spec.subject}",op="${spec.op}",outcome="${outcome}"}`)
    const line = {
      subject: spec.subject,
      op: spec.op,
      try: res.ok ? undefined : res.evidence.tries,
      durationMs: this.now() - started,
      outcome,
      breakerState: this.breaker(spec.subject).state,
      ...ctx.correlation,
    }
    if (res.ok) logger.debug(JSON.stringify(line))
    else logger.warn(JSON.stringify({ ...line, error: res.evidence.error }))
    return res
  }

  private async callInner<T>(spec: CallSpec<T>, ctx: CallContext): Promise<WrapperResult<T>> {
    const write = spec.kind === 'write'
    if (ctx.signal?.aborted)
      return this.fail(spec, 'core/external:transient', 'cancelled', 0, false)

    const breaker = this.breaker(spec.subject)
    const admission = breaker.admit()
    if (admission === 'short') {
      return this.fail(
        spec,
        'core/external:outage',
        `breaker ${breaker.state} for ${spec.subject}`,
        0,
        false,
      )
    }
    const isProbe = admission === 'probe'

    const cacheKey = `${spec.subject}\u0000${spec.cacheKey ?? spec.op}`
    const useCache = spec.cacheable && !write && ctx.cacheBucket !== undefined && !ctx.fresh
    if (useCache) {
      const hit = this.cache.get(cacheKey, ctx.cacheBucket!)
      if (hit.hit) {
        if (isProbe) breaker.releaseProbe()
        this.count(`wb_ext_read_cache_hits_total{subject="${spec.subject}"}`)
        return { ok: true, value: hit.value as T, fromCache: true, observedAt: await this.dbNow() }
      }
    }

    let timeoutMs = spec.timeoutMs
    if (ctx.deadline) {
      const remaining = Date.parse(ctx.deadline) - Date.parse(await this.dbNow())
      timeoutMs = Math.min(timeoutMs, remaining)
      if (timeoutMs <= 0) {
        if (isProbe) breaker.releaseProbe()
        return this.fail(spec, 'core/external:timeout', 'deadline exhausted', 0, false)
      }
    }

    const budget = this.budget(spec.subject)
    budget.noteCall()
    let n429 = 0
    let retries = 0
    for (let tries = 1; ; tries++) {
      const r = await this.tryOnce(spec, ctx, timeoutMs)
      if (r.t === 'cancelled') {
        if (isProbe) breaker.releaseProbe()
        return this.fail(spec, 'core/external:transient', 'cancelled', tries, write)
      }
      const is429 = r.t === 'status' && r.status === 429
      const transport =
        r.t === 'timeout' || r.t === 'network' || (r.t === 'status' && r.status >= 500)
      const can429 = is429 && n429 < spec.retry.on429.max && !isProbe

      // A 429 feeds the breaker only once its own retries are spent.
      if (!can429) await this.record(spec.subject, breaker, transport || is429, isProbe)

      if (r.t === 'ok') {
        if (useCache) this.cache.put(cacheKey, ctx.cacheBucket!, r.value)
        return { ok: true, value: r.value as T, fromCache: false, observedAt: await this.dbNow() }
      }
      if (r.t === 'port') return this.fail(spec, r.reason, r.error, tries, false, r.extra)
      if (r.t === 'status' && (r.status === 401 || r.status === 403)) {
        const ev = await this.evidence(spec, r.error, tries, r.status)
        void this.health()?.raise(`credential:${spec.subject}`, 'credential-rejected', ev)
        return {
          ok: false,
          reason: 'core/external:credential-rejected',
          evidence: ev,
          maybeApplied: false,
        }
      }

      const maybeApplied =
        write &&
        (r.t === 'timeout' ||
          (r.t === 'network' && !r.refused) ||
          (r.t === 'status' && r.status >= 500))
      const reason = classify(r)
      const status = r.t === 'status' ? r.status : undefined

      // D-07: no layer retries while the subject's breaker is open.
      if (breaker.state !== 'closed') {
        return this.fail(spec, 'core/external:outage', errOf(r), tries, maybeApplied, {}, status)
      }
      const retryable = is429
        ? can429
        : !isProbe &&
          retries < spec.retry.maxRetries &&
          (write ? r.t === 'network' && r.refused : transport)
      if (!retryable) return this.fail(spec, reason, errOf(r), tries, maybeApplied, {}, status)
      if (!budget.take()) {
        this.count(`wb_ext_retry_budget_exhausted_total{subject="${spec.subject}"}`)
        return this.fail(
          spec,
          'core/external:retry-budget-spent',
          errOf(r),
          tries,
          maybeApplied,
          {},
          status,
        )
      }
      this.count(`wb_ext_retries_total{subject="${spec.subject}"}`)
      let wait: number
      if (is429) {
        wait =
          r.t === 'status' && r.retryAfterS !== undefined
            ? Math.min(r.retryAfterS, spec.retry.on429.honourRetryAfterMaxS) * 1000
            : this.backoff(spec, n429)
        n429++
      } else {
        wait = this.backoff(spec, retries)
        retries++
      }
      try {
        await this.sleep(wait, ctx.signal)
      } catch {
        return this.fail(spec, 'core/external:transient', 'cancelled', tries, maybeApplied)
      }
    }
  }

  private async tryOnce<T>(spec: CallSpec<T>, ctx: CallContext, timeoutMs: number): Promise<Try> {
    // A ref'd timer (AbortSignal.timeout's is unref'd): a pending external call keeps its deadline.
    const ac = new AbortController()
    const timer = setTimeout(
      () => ac.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
      timeoutMs,
    )
    const timeout = ac.signal
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
    try {
      // Race the exec against the signal: an exec that ignores its signal must still time out.
      const raw = await Promise.race([
        spec.exec(signal),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      ])
      if (raw.ok) return { t: 'ok', value: raw.value }
      return { t: 'status', status: raw.status, error: raw.error, retryAfterS: raw.retryAfterS }
    } catch (err) {
      if (ctx.signal?.aborted) return { t: 'cancelled' }
      if (err instanceof ExtPortError)
        return { t: 'port', reason: err.reason, error: err.message, extra: err.extra }
      if (err instanceof SyntaxError)
        return { t: 'port', reason: 'core/external:malformed', error: err.message, extra: {} }
      if (timeout.aborted || isTimeoutError(err))
        return { t: 'timeout', error: `no answer within ${timeoutMs} ms` }
      return { t: 'network', refused: isConnectRefused(err), error: errorMessage(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  private async record(
    subject: Subject,
    b: SubjectBreaker,
    transportFailure: boolean,
    isProbe: boolean,
  ): Promise<void> {
    const transition = b.record(transportFailure, isProbe)
    if (isProbe && transportFailure) await this.persist(subject, b)
    if (transition === 'opened') {
      try {
        const w = await this.health()?.openOutage(subject)
        b.outageWindowId = w?.windowId
      } catch (err) {
        logger.warn(`HLT.openOutage(${subject}) failed: ${errorMessage(err)}`)
      }
      logger.warn(`breaker OPEN for ${subject}`)
      await this.persist(subject, b)
    } else if (transition === 'closed') {
      try {
        await this.health()?.closeOutage(subject)
      } catch (err) {
        logger.warn(`HLT.closeOutage(${subject}) failed: ${errorMessage(err)}`)
      }
      logger.log(`breaker closed for ${subject}`)
      await this.persist(subject, b)
    }
    this.counters.set(
      `wb_ext_breaker_state{subject="${subject}"}`,
      b.state === 'closed' ? 0 : b.state === 'open' ? 1 : 2,
    )
  }

  private async persist(subject: Subject, b: SubjectBreaker): Promise<void> {
    if (!this.deps.pool) return
    try {
      await this.deps.pool.query(
        `insert into breaker_state (subject, state, since, outage_window_id) values ($1, $2, now(), $3)
         on conflict (subject) do update set state = excluded.state, since = excluded.since,
           outage_window_id = excluded.outage_window_id`,
        [subject, b.state, b.outageWindowId ?? null],
      )
    } catch (err) {
      logger.warn(`breaker_state(${subject}) not written: ${errorMessage(err)}`)
    }
  }

  private async fail<T>(
    spec: CallSpec<T>,
    reason: ExtFailureReason,
    error: string,
    tries: number,
    maybeApplied: boolean,
    extra: Record<string, unknown> = {},
    httpStatus?: number,
  ): Promise<WrapperResult<T>> {
    return {
      ok: false,
      reason,
      evidence: await this.evidence(spec, error, tries, httpStatus, extra),
      maybeApplied,
    }
  }

  private async evidence<T>(
    spec: CallSpec<T>,
    error: string,
    tries: number,
    httpStatus?: number,
    extra: Record<string, unknown> = {},
  ): Promise<FailureEvidence> {
    const owid = this.breaker(spec.subject).outageWindowId
    return {
      ...extra,
      subject: spec.subject,
      op: spec.op,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      error: mask(error),
      tries,
      ...(owid ? { outageWindowId: owid } : {}),
      at: await this.dbNow(),
    }
  }

  // DB time without a query per call: the offset to Postgres' clock is measured at load() and
  // re-measured in the background every 5 min. ponytail: offset clock, not a query per call; drift
  // between measurements is the host clock's drift over 5 min.
  async dbNow(): Promise<DbTime> {
    if (this.deps.dbNow) return this.deps.dbNow()
    if (this.deps.pool && this.now() - this.offsetMeasuredAt > 300_000) {
      this.offsetMeasuredAt = this.now()
      void this.measureOffset()
    }
    return new Date(this.now() + this.dbOffsetMs).toISOString() as DbTime
  }

  private async measureOffset(): Promise<void> {
    try {
      const before = this.now()
      const r = await this.deps.pool!.query<{ t: Date }>(`select clock_timestamp() as t`)
      const local = (before + this.now()) / 2
      this.dbOffsetMs = new Date(r.rows[0].t).getTime() - local
    } catch {
      // database down: keep the last offset
    }
  }

  private backoff<T>(spec: CallSpec<T>, n: number): number {
    const base = spec.retry.backoff.firstMs * spec.retry.backoff.factor ** n
    return spec.retry.backoff.jitter ? Math.floor(base * (0.5 + this.rng() / 2)) : base
  }

  private breaker(subject: Subject): SubjectBreaker {
    let b = this.breakers.get(subject)
    if (!b) {
      b = new SubjectBreaker(this.deps.breaker ?? DEFAULT_BREAKER, this.now)
      this.breakers.set(subject, b)
    }
    return b
  }

  private budget(subject: Subject): RetryBudget {
    let b = this.budgets.get(subject)
    if (!b) {
      const o = this.budgetOverrides.get(subject)
      b = new RetryBudget(o?.ratio ?? 0.1, o?.floor ?? 3, this.now)
      this.budgets.set(subject, b)
    }
    return b
  }

  private health(): ExtHealthSink | null {
    return this.deps.health ?? null
  }

  private count(key: string): void {
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1)
  }
}

function classify(r: Try): ExtFailureReason {
  if (r.t === 'timeout') return 'core/external:timeout'
  if (r.t === 'network') return 'core/external:transient'
  if (r.t === 'status') {
    if (r.status === 429) return 'core/external:rate-limited'
    if (r.status >= 500) return 'core/external:transient'
    if (r.status === 404 || r.status === 410) return 'core/external:not-found'
    return 'core/external:malformed'
  }
  return 'core/external:transient'
}

function errOf(r: Try): string {
  return 'error' in r ? r.error : r.t
}

function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name
  return name === 'TimeoutError' || name === 'FrappeTimeoutError'
}

function isConnectRefused(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 4; e = (e as { cause?: unknown }).cause, i++) {
    if ((e as { code?: string }).code === 'ECONNREFUSED') return true
  }
  return false
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
