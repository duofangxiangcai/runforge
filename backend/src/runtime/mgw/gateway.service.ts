import { Logger } from '@nestjs/common'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { open, seal } from '../../core/crypto/aes-gcm'
import { errorMessage } from '../../core/util/error-message'
import type { BudgetQuery, BudgetDecision } from '../../engine/la/la.types'
import type { AlertCause } from '../../edges/hlt/alert-causes'
import type { OutboundWrapper } from '../../edges/ext/ports/types'
import {
  applyPseudonyms,
  DETECTOR_VERSION,
  detectPii,
  kindOfPseudonym,
  normalise,
  piiKey,
  pseudonymOf,
  redact,
  reverse,
  scopedTokensIn,
  StreamReverser,
  strictSample,
  tripwire,
  type PiiKind,
} from './filter'
import { Gate, QueueDeadline, RouteSemaphore } from './lanes'
import { DEFAULT_STREAM_RULES, sendModel, type Protocol, type StreamRules } from './model-port'
import {
  DETERMINISTIC,
  MgwRefusalError,
  type AttemptGrant,
  type AttemptGrantRequest,
  type Attribution,
  type CallCtx,
  type ModelGateway,
  type ModelMessage,
  type ModelRequest,
  type ModelResult,
  type PurposeListing,
  type RefusalKind,
  type TokenScope,
  type TokenUsage,
  type UsagePortRead,
  type UsageReadPort,
  type VerifiedToken,
} from './mgw.types'
import { isUuid } from '../../core/util/uuid'

// MGW — the model gateway (MGW.md §1–§5, L3.3). Every model call: authenticate -> admit by purpose ->
// filter -> schedule -> send (EXT wrapper) -> one UsageLog row. MGW never moves a Run; refusals go
// back typed and land in usage_log, where VEX's classifier reads them (v_attempt_refusals).

type Obj = Record<string, unknown>

export interface MgwHealth {
  raise(subject: string, cause: AlertCause, evidence?: Record<string, unknown>): Promise<unknown>
  recover(subject: string, cause: AlertCause): Promise<unknown>
}
export interface MgwBudget {
  checkBudget(tx: null, q: BudgetQuery): Promise<BudgetDecision>
}
export interface MgwSecrets {
  has(ref: string): boolean
  resolve(ref: string): { value: string }
}

export interface MgwOptions {
  tokenGraceSec: number
  warmFirstMaxWaitMs: number
  sampleProbability: number
  /** Queue bound for a call that brings no deadline (assist, backend text, in-process Agents). */
  defaultQueueWaitMs: number
  rules: StreamRules
  rng: () => number
}

export const DEFAULT_MGW_OPTIONS: MgwOptions = {
  tokenGraceSec: 600,
  warmFirstMaxWaitMs: 10_000,
  sampleProbability: 0.01,
  defaultQueueWaitMs: 300_000,
  rules: DEFAULT_STREAM_RULES,
  rng: Math.random,
}

export const ALIAS_AUTHOR = 'wb-author'
export const ALIAS_INNER = 'wb-inner-review'

interface PurposeRow {
  name: string
  protocol: Protocol | null
  tools: boolean
  counts_to_budget: boolean
  local_only: boolean
  enabled: boolean
}

interface RouteRow {
  id: string
  provider: string
  model: string
  protocol: Protocol
  region: string
  endpoint: string
  credential_ref: string | null
  price_in_per_mtok: string | null
  price_out_per_mtok: string | null
  price_cache_read_per_mtok: string | null
  price_cache_write_per_mtok: string | null
  concurrency: number
  local: boolean
  supports_cache: boolean
  enabled: boolean
}

// MGW's record of a grant; the two tokens themselves are RNR's AttemptTokens (rnr_attempt_token).
interface TokenRow {
  attempt_id: string
  run_id: string
  ticket_id: string
  entry_key: string
  unit: string
  agent_id: string
  agent_version: string
  purposes: string[]
  model: string
  inner_reviewer_model: string | null
  token_budget: number
  subscription_login: boolean
}

/** RNR's token store (runner/rnr/server/attempt-tokens.ts), the half of D-13.1 MGW wraps. */
export interface MgwTokens {
  grant(a: {
    attemptId: string
    runId: string
    ticketRef?: string
    durationBudgetSec: number
    graceSec?: number
  }): Promise<{ runnerToken: string; modelToken: string; exp: string }>
  verify(
    bearer: string,
    scope: TokenScope,
  ): Promise<
    | { ok: true; attemptId: string; runId: string; ticketRef?: string; kind: 'runner' | 'model' }
    | { ok: false; refusal: 'token-invalid' | 'token-scope' | 'revoked' }
  >
  revokeAttempt(attemptId: string, why: string): Promise<number>
  revokeRun(runId: string, why: string): Promise<number>
}

interface Lease {
  id: string
  routeId: string
  permits: number
  gate: Gate
  runId: string
  roundKey: string
  timer?: NodeJS.Timeout
}

interface AttemptPermits {
  runId: string
  author: { routeId: string; gate: Gate } | null
  inner: { routeId: string; gate: Gate } | null
}

type Refused = { refusal: RefusalKind; evidence: string; route?: RouteRow }

interface Exec {
  attr: Attribution
  model?: string
  maxOutputTokens: number
  deadlineAt?: string
  reviewOf?: { attemptId: string }
  cacheKey?: string
  messages?: ModelMessage[]
  tools?: unknown[]
  native?: { protocol: Protocol; body: Obj }
  token?: TokenRow
  alias?: 'author' | 'inner'
  onDelta?: (d: string) => void
  signal?: AbortSignal
}

export interface ExecOutcome {
  result: ModelResult
  /** Reversed native response (alias calls). */
  message?: Obj
}

const SKIP_KEYS = new Set([
  'type',
  'role',
  'id',
  'tool_use_id',
  'name',
  'media_type',
  'data',
  'signature',
  'url',
  'cache_control',
  'model',
])
const isInner = (p: string): boolean => p.startsWith('inner-review')
const authorPurpose = (ps: string[]): string | undefined => ps.find((p) => !isInner(p))
const innerPurpose = (ps: string[]): string => ps.find(isInner) ?? 'inner-review'
const ATTEMPT_LIVE = ['queued', 'provisioning', 'running']

function mapStrings(v: unknown, fn: (s: string) => string, key?: string): unknown {
  if (typeof v === 'string') return key && SKIP_KEYS.has(key) ? v : fn(v)
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn))
  if (v && typeof v === 'object') {
    const out: Obj = {}
    for (const [k, x] of Object.entries(v as Obj)) out[k] = mapStrings(x, fn, k)
    return out
  }
  return v
}

function eachString(v: unknown, fn: (s: string) => void, key?: string): void {
  if (typeof v === 'string') {
    if (!(key && SKIP_KEYS.has(key))) fn(v)
  } else if (Array.isArray(v)) v.forEach((x) => eachString(x, fn))
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v as Obj)) eachString(x, fn, k)
}

const sha256 = (s: string | Buffer): Buffer => createHash('sha256').update(s).digest()
const price = (p: string | null, fallback: string | null): number => Number(p ?? fallback ?? 0)

export function costOf(
  r: Pick<
    RouteRow,
    | 'price_in_per_mtok'
    | 'price_out_per_mtok'
    | 'price_cache_read_per_mtok'
    | 'price_cache_write_per_mtok'
  >,
  u: TokenUsage,
): number {
  return (
    (u.input * price(r.price_in_per_mtok, null) +
      u.output * price(r.price_out_per_mtok, null) +
      u.cacheRead * price(r.price_cache_read_per_mtok, r.price_in_per_mtok) +
      u.cacheWrite * price(r.price_cache_write_per_mtok, r.price_in_per_mtok)) /
    1_000_000
  )
}

export class MgwService implements ModelGateway, UsageReadPort {
  private readonly log = new Logger('MGW')
  private readonly sems = new Map<string, RouteSemaphore>()
  private readonly leases = new Map<string, Lease>()
  private readonly leaseByRound = new Map<string, string>()
  private readonly readyRounds = new Map<string, string>()
  private readonly pendingRounds = new Map<
    string,
    { routeId: string; entry: ReturnType<RouteSemaphore['enqueueRound']>; timer: NodeJS.Timeout }
  >()
  private readonly attempts = new Map<string, AttemptPermits>()
  private readonly aborts = new Map<string, Set<AbortController>>()
  private readonly warm = new Map<string, Promise<void>>()
  private readonly aesKey: Buffer
  private readonly hmacKey: Buffer
  private regclass: { at: number; vex: boolean; run: boolean } | null = null

  constructor(
    private readonly pool: Pool,
    private readonly la: MgwBudget,
    private readonly secrets: MgwSecrets,
    private readonly wrapper: OutboundWrapper,
    private readonly tokens: MgwTokens,
    private readonly health: MgwHealth | null,
    masterKey: Buffer,
    private readonly opts: MgwOptions = DEFAULT_MGW_OPTIONS,
  ) {
    this.aesKey = sha256(Buffer.concat([masterKey, Buffer.from('mgw-pseudonym-enc')]))
    this.hmacKey = sha256(Buffer.concat([masterKey, Buffer.from('mgw-pseudonym-digest')]))
  }

  // ------------------------------------------------------------------ config reads

  private async purposeRow(name: string): Promise<PurposeRow | null> {
    const { rows } = await this.pool.query<PurposeRow>(
      `select name, protocol, tools, counts_to_budget, local_only, enabled from purpose where name = $1`,
      [name],
    )
    return rows[0] ?? null
  }

  /** The route for (purpose, model); without a model only when the purpose has exactly one route. */
  private async resolveRoute(purpose: string, model?: string): Promise<RouteRow | null> {
    const { rows } = await this.pool.query<RouteRow>(
      `select r.* from purpose_route pr join provider_route r on r.id = pr.route_id
        where pr.purpose = $1 and ($2::text is null or pr.model = $2)`,
      [purpose, model ?? null],
    )
    return rows.length === 1 ? rows[0] : null
  }

  private routeCause(p: PurposeRow, r: RouteRow | null): string | null {
    if (!r) return 'no route'
    if (!r.enabled) return `route ${r.id} disabled`
    if (r.price_in_per_mtok === null || r.price_out_per_mtok === null)
      return `route ${r.id} has no price`
    if (!r.region) return `route ${r.id} has no region`
    if (!r.local && !(r.credential_ref && this.secrets.has(r.credential_ref)))
      return `route ${r.id} has no credential`
    if (p.protocol && p.protocol !== r.protocol)
      return `protocol ${r.protocol} != purpose ${p.protocol}`
    return null
  }

  private sem(r: RouteRow): RouteSemaphore {
    let s = this.sems.get(r.id)
    if (!s) {
      s = new RouteSemaphore(r.concurrency)
      this.sems.set(r.id, s)
    }
    s.size = r.concurrency
    return s
  }

  private async spendToday(): Promise<{ cost: number; ceiling: number } | null> {
    const { rows } = await this.pool.query<{ cost: string; ceiling: string }>(
      `select cost, ceiling from v_spend_today`,
    )
    return rows[0] ? { cost: Number(rows[0].cost), ceiling: Number(rows[0].ceiling) } : null
  }

  // ------------------------------------------------------------------ in-backend API

  async call(ctx: CallCtx, req: ModelRequest): Promise<ModelResult> {
    return (await this.execute(this.fromRequest(ctx, req))).result
  }

  async stream(
    ctx: CallCtx,
    req: ModelRequest,
    onDelta: (d: string) => void,
  ): Promise<ModelResult> {
    return (await this.execute({ ...this.fromRequest(ctx, req), onDelta })).result
  }

  private fromRequest(ctx: CallCtx, req: ModelRequest): Exec {
    return {
      attr: { ...ctx.attribution, purpose: req.purpose },
      ...(req.model ? { model: req.model } : {}),
      maxOutputTokens: req.maxOutputTokens,
      ...(req.deadlineAt ? { deadlineAt: req.deadlineAt } : {}),
      ...(req.reviewOf ? { reviewOf: req.reviewOf } : {}),
      ...(req.cacheKey ? { cacheKey: req.cacheKey } : {}),
      messages: req.messages,
      ...(req.tools ? { tools: req.tools } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }
  }

  /** :3002 alias call (Workspace CLI): attribution comes from the token only (K-124). */
  async aliasCall(
    protocol: Protocol,
    bearer: string,
    body: Obj,
    signal?: AbortSignal,
  ): Promise<ExecOutcome | { tokenRefusal: 'token-invalid' | 'token-scope' | 'revoked' }> {
    const v = await this.verifyScopedToken(bearer, 'model')
    if (!v.ok) return { tokenRefusal: v.refusal }
    const token = await this.grantRow(v.attemptId)
    if (!token) return { tokenRefusal: 'token-invalid' }
    const inner = body.model === ALIAS_INNER
    if (inner && !token.inner_reviewer_model) return { tokenRefusal: 'token-scope' }
    const purpose = inner
      ? innerPurpose(token.purposes)
      : (authorPurpose(token.purposes) ?? token.purposes[0])
    const model = inner ? token.inner_reviewer_model! : token.model
    return this.execute({
      attr: {
        purpose,
        ticketId: token.ticket_id,
        runId: token.run_id,
        entryKey: token.entry_key,
        attemptId: token.attempt_id,
        unit: token.unit,
        agentId: token.agent_id,
        agentVersion: token.agent_version,
      },
      model,
      maxOutputTokens: typeof body.max_tokens === 'number' ? body.max_tokens : 8192,
      native: { protocol, body },
      token,
      alias: inner ? 'inner' : 'author',
      ...(signal ? { signal } : {}),
    })
  }

  private async execute(c: Exec): Promise<ExecOutcome> {
    const correlationId = randomUUID()
    const admitted = await this.admit(c)
    if ('refusal' in admitted) return { result: await this.refuse(c, admitted, correlationId) }
    const { route, purpose } = admitted

    // Filter: pseudonymise + redact before any byte leaves (inv 10), then tripwire on the final bytes.
    const ticket = c.attr.ticketId ?? '-'
    const { body, back, applied } = await this.filterAndBuild(c, route, ticket)
    const bytes = JSON.stringify(body)
    const requestHash = sha256(bytes)

    const resend = await this.refusedBefore(c.attr, requestHash)
    if (resend)
      return {
        result: await this.refuse(
          c,
          { refusal: 'resend-refused', evidence: 'same request hash refused before', route },
          correlationId,
          requestHash,
        ),
      }

    const trip =
      tripwire(bytes, c.token?.subscription_login === true) ??
      (await this.foreignToken(bytes, c.attr.attemptId))
    if (trip) {
      void this.health?.raise('security', 'security-tripwire', {
        attemptId: c.attr.attemptId ?? null,
        runId: c.attr.runId ?? null,
        pattern: trip,
      })
      return {
        result: await this.refuse(
          c,
          { refusal: 'tripwire', evidence: `tripwire ${trip}`, route },
          correlationId,
          requestHash,
        ),
      }
    }

    // Schedule: Attempt alias -> its reserved permit; Lane -> its round's lease; others queue.
    let release: () => void
    try {
      release = await this.permit(c, route)
    } catch (err) {
      const refusal: RefusalKind = err instanceof QueueDeadline ? 'queue-deadline' : 'revoked'
      return {
        result: await this.refuse(
          c,
          { refusal, evidence: errorMessage(err), route },
          correlationId,
          requestHash,
        ),
      }
    }

    const ctl = new AbortController()
    const keys = [
      c.attr.runId && `run:${c.attr.runId}`,
      c.attr.attemptId && `attempt:${c.attr.attemptId}`,
    ].filter(Boolean) as string[]
    for (const k of keys) (this.aborts.get(k) ?? this.aborts.set(k, new Set()).get(k)!).add(ctl)
    c.signal?.addEventListener('abort', () => ctl.abort(), { once: true })

    const warm = await this.warmFirst(c, route)
    const reverser = c.onDelta ? new StreamReverser(back) : null
    let apiKey: string | null = null
    if (route.credential_ref && this.secrets.has(route.credential_ref))
      apiKey = this.secrets.resolve(route.credential_ref).value
    try {
      const sent = await sendModel(this.wrapper, {
        route,
        body,
        apiKey,
        signal: ctl.signal,
        ...(c.deadlineAt ? { deadlineAt: Date.parse(c.deadlineAt) } : {}),
        onText:
          reverser && c.onDelta
            ? (d) => {
                const out = reverser.push(d)
                if (out) c.onDelta!(out)
              }
            : undefined,
        onFirstOutput: warm.done,
        rules: this.opts.rules,
        correlationId,
      })
      if (reverser && c.onDelta) {
        const tail = reverser.flush()
        if (tail) c.onDelta(tail)
      }
      const sample = this.opts.rng() < this.opts.sampleProbability ? strictSample(bytes) : null
      const base = { route, requestHash, retries: sent.retries, applied, sample, correlationId }
      if (sent.kind === 'refused') {
        if (sent.refusal === 'balance-402')
          void this.health?.raise(`provider:${route.provider}`, 'quota-exhausted', {
            route: route.id,
          })
        if (sent.refusal === 'purpose-not-admitted')
          void this.health?.raise(`gateway:${purpose.name}`, 'purpose-not-admitted', {
            route: route.id,
            evidence: sent.evidence,
          })
        const id = await this.record(c, {
          ...base,
          outcome: 'refused',
          refusal: sent.refusal,
          usage: zero(),
        })
        return {
          result: {
            ok: false,
            refusal: sent.refusal,
            deterministic: DETERMINISTIC.has(sent.refusal),
            usageLogId: id,
            evidence: sent.evidence,
          },
        }
      }
      if (sent.kind === 'cut') {
        const refusal: RefusalKind = sent.revoked ? 'revoked' : 'stream-cut-after-output'
        const id = await this.record(c, {
          ...base,
          outcome: 'refused',
          refusal,
          usage: sent.usage,
          firstOutputMs: sent.firstOutputMs,
        })
        return {
          result: {
            ok: false,
            refusal,
            deterministic: false,
            usageLogId: id,
            evidence: 'stream cut after output',
          },
          message: mapStrings(sent.message, (s) => reverse(s, back)) as Obj,
        }
      }
      const id = await this.record(c, {
        ...base,
        outcome: 'ok',
        usage: sent.usage,
        firstOutputMs: sent.firstOutputMs,
      })
      return {
        result: {
          ok: true,
          text: reverse(sent.text, back),
          ...(sent.toolCalls.length
            ? { toolCalls: mapStrings(sent.toolCalls, (s) => reverse(s, back)) as unknown[] }
            : {}),
          usage: sent.usage,
          usageLogId: id,
          cached: sent.usage.cacheRead > 0,
        },
        message: mapStrings(sent.message, (s) => reverse(s, back)) as Obj,
      }
    } finally {
      warm.done()
      release()
      for (const k of keys) this.aborts.get(k)?.delete(ctl)
    }
  }

  // ------------------------------------------------------------------ admission (L3.3)

  private async admit(c: Exec): Promise<{ purpose: PurposeRow; route: RouteRow } | Refused> {
    const p = await this.purposeRow(c.attr.purpose)
    if (!p || !p.enabled)
      return {
        refusal: 'purpose-not-admitted',
        evidence: `purpose ${c.attr.purpose} ${p ? 'disabled' : 'not registered'}`,
      }
    const route = await this.resolveRoute(p.name, c.model)
    const cause = this.routeCause(p, route)
    if (cause || !route) {
      void this.health?.raise(`gateway:${p.name}`, 'purpose-not-admitted', { cause })
      return {
        refusal: 'purpose-not-admitted',
        evidence: `purpose ${p.name}${c.model ? ` model ${c.model}` : ''}: ${cause}`,
      }
    }
    const wantsTools =
      (c.tools?.length ?? 0) > 0 ||
      (Array.isArray(c.native?.body.tools) && (c.native!.body.tools as unknown[]).length > 0)
    if (wantsTools && !p.tools)
      return { refusal: 'purpose-not-admitted', evidence: `purpose ${p.name} has no tools`, route }
    if (c.native && c.native.protocol !== route.protocol) {
      return {
        refusal: 'purpose-not-admitted',
        evidence: `alias speaks ${c.native.protocol}, route ${route.id} speaks ${route.protocol}`,
        route,
      }
    }
    if (p.local_only && !route.local)
      return {
        refusal: 'local-only',
        evidence: `purpose ${p.name} is localOnly, route ${route.id} is not local`,
        route,
      }
    const spend = await this.spendToday()
    if (spend && spend.cost >= spend.ceiling) {
      void this.health?.raise('spend', 'quota-exhausted', {
        cost: spend.cost,
        ceiling: spend.ceiling,
      })
      return {
        refusal: 'spend-ceiling',
        evidence: `spend today ${spend.cost.toFixed(2)} >= ceiling ${spend.ceiling.toFixed(2)}`,
        route,
      }
    }
    if (c.reviewOf) {
      const { rows } = await this.pool.query<{ model: string }>(
        `select model from attempt_grant where attempt_id = $1`,
        [c.reviewOf.attemptId],
      )
      if (rows[0] && rows[0].model === route.model) {
        return {
          refusal: 'same-model',
          evidence: `reviewer model ${route.model} is the author's`,
          route,
        }
      }
    }
    if (c.attr.runId && p.counts_to_budget) {
      const used = await this.runCost(c.attr.runId)
      const estimate = costOf(route, {
        input: Math.ceil(this.inputChars(c) / 4),
        output: c.maxOutputTokens,
        cacheRead: 0,
        cacheWrite: 0,
      })
      const d = await this.la.checkBudget(null, {
        scope: { kind: 'run', runId: c.attr.runId },
        kind: 'cost',
        used,
        estimate,
      })
      if (d.kind === 'breach')
        return {
          refusal: 'cost-budget',
          evidence: `run cost ${used.toFixed(4)} + estimate ${estimate.toFixed(4)} over budget`,
          route,
        }
    }
    if (c.attr.attemptId && p.counts_to_budget && c.token) {
      const used = await this.attemptTokens(c.attr.attemptId)
      if (used >= c.token.token_budget)
        return {
          refusal: 'token-budget',
          evidence: `attempt tokens ${used} >= budget ${c.token.token_budget}`,
          route,
        }
    }
    return { purpose: p, route }
  }

  private inputChars(c: Exec): number {
    if (c.native) return JSON.stringify(c.native.body.messages ?? '').length
    return (c.messages ?? []).reduce((n, m) => n + m.content.length, 0)
  }

  private async runCost(runId: string): Promise<number> {
    const { rows } = await this.pool.query<{ cost: string }>(
      `select cost from v_run_cost where run_id = $1`,
      [runId],
    )
    return Number(rows[0]?.cost ?? 0)
  }

  private async attemptTokens(attemptId: string): Promise<number> {
    const { rows } = await this.pool.query<{ tokens: string }>(
      `select tokens from v_usage_by_attempt where attempt_id = $1`,
      [attemptId],
    )
    return Number(rows[0]?.tokens ?? 0)
  }

  private async refusedBefore(a: Attribution, hash: Buffer): Promise<boolean> {
    if (a.attemptId) {
      const { rowCount } = await this.pool.query(
        `select 1 from usage_log where deterministic and attempt_id = $1 and request_hash = $2 limit 1`,
        [a.attemptId, hash],
      )
      return (rowCount ?? 0) > 0
    }
    if (a.roundKey && a.lane) {
      const { rowCount } = await this.pool.query(
        `select 1 from usage_log where deterministic and round_key = $1 and lane = $2 and request_hash = $3 limit 1`,
        [a.roundKey, a.lane, hash],
      )
      return (rowCount ?? 0) > 0
    }
    return false
  }

  /** A live scoped token of another Attempt inside the bytes (tripwire scoped-token-other-attempt). */
  private async foreignToken(bytes: string, ownAttempt?: string): Promise<string | null> {
    for (const t of scopedTokensIn(bytes)) {
      const v = await this.tokens.verify(t, 'model')
      if (v.ok && v.attemptId !== ownAttempt) return 'scoped-token-other-attempt'
    }
    return null
  }

  // ------------------------------------------------------------------ filter + request body

  private async filterAndBuild(
    c: Exec,
    route: RouteRow,
    ticket: string,
  ): Promise<{ body: Obj; back: Map<string, string>; applied: number }> {
    const found = new Map<string, { kind: PiiKind; original: string }>()
    const collect = (s: string): void => {
      for (const h of detectPii(s))
        found.set(piiKey(h.kind, h.original), { kind: h.kind, original: h.original })
    }
    if (c.native) {
      eachString(c.native.body.messages, collect)
      eachString(c.native.body.system, collect)
    } else {
      for (const m of c.messages ?? []) if (m.untrusted) collect(m.content)
    }
    const { forward, back } = await this.pseudonymsFor(ticket, [...found.values()])
    let applied = 0
    const filter = (s: string): string => {
      const r = applyPseudonyms(s, forward)
      applied += r.applied
      return redact(r.text)
    }

    if (c.native) {
      const b: Obj = { ...c.native.body, model: route.model, stream: true }
      b.messages = mapStrings(c.native.body.messages, filter)
      if (c.native.body.system !== undefined) b.system = mapStrings(c.native.body.system, filter)
      if (route.protocol === 'openai') b.stream_options = { include_usage: true }
      return { body: b, back, applied }
    }

    const msgs = (c.messages ?? []).map((m) => ({
      ...m,
      content: m.untrusted ? filter(m.content) : m.content,
    }))
    const cache = route.supports_cache
    if (route.protocol === 'anthropic') {
      const system = msgs
        .filter((m) => m.role === 'system')
        .map((m) => ({
          type: 'text',
          text: m.content,
          ...(cache && m.cache ? { cache_control: { type: 'ephemeral' } } : {}),
        }))
      const body: Obj = {
        model: route.model,
        max_tokens: c.maxOutputTokens,
        stream: true,
        messages: msgs
          .filter((m) => m.role !== 'system')
          .map((m) => ({
            role: m.role,
            content: [
              {
                type: 'text',
                text: m.content,
                ...(cache && m.cache ? { cache_control: { type: 'ephemeral' } } : {}),
              },
            ],
          })),
        ...(system.length ? { system } : {}),
        ...(c.tools ? { tools: c.tools } : {}),
      }
      return { body, back, applied }
    }
    return {
      body: {
        model: route.model,
        max_tokens: c.maxOutputTokens,
        stream: true,
        stream_options: { include_usage: true },
        messages: msgs.map((m) => ({ role: m.role, content: m.content })),
        ...(c.tools ? { tools: c.tools } : {}),
      },
      back,
      applied,
    }
  }

  private digest(ticket: string, kind: PiiKind, original: string): Buffer {
    return createHmac('sha256', this.hmacKey)
      .update(`${ticket}\u0000${kind}\u0000${normalise(kind, original)}`)
      .digest()
  }

  private aad(ticket: string, pseudonym: string): string {
    return `pseudonym_map|${ticket}|${pseudonym}`
  }

  /** Same original -> same pseudonym within a ticket (stable cached prefixes across Lanes and rounds). */
  async pseudonymsFor(
    ticket: string,
    items: { kind: PiiKind; original: string }[],
  ): Promise<{ forward: Map<string, string>; back: Map<string, string> }> {
    const forward = new Map<string, string>()
    const back = new Map<string, string>()
    if (items.length === 0) return { forward, back }
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      for (const it of items) {
        const digest = this.digest(ticket, it.kind, it.original)
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
          `mgw-pseudonym|${ticket}|${it.kind}`,
        ])
        const hit = await client.query<{ pseudonym: string }>(
          `select pseudonym from pseudonym_map where ticket_id = $1 and kind = $2 and original_digest = $3`,
          [ticket, it.kind, digest],
        )
        let pseudonym = hit.rows[0]?.pseudonym
        if (!pseudonym) {
          const { rows } = await client.query<{ n: number }>(
            `select coalesce(max(n), 0) + 1 as n from pseudonym_map where ticket_id = $1 and kind = $2`,
            [ticket, it.kind],
          )
          pseudonym = pseudonymOf(it.kind, rows[0].n)
          const s = seal(it.original, this.aesKey, this.aad(ticket, pseudonym))
          await client.query(
            `insert into pseudonym_map (ticket_id, kind, n, pseudonym, original_digest, original_enc, expires_at)
             values ($1, $2, $3, $4, $5, $6,
                     greatest(now() + interval '400 days',
                              coalesce((select holds_until from v_ticket_retention where ticket_id = $1), now())))`,
            [
              ticket,
              it.kind,
              rows[0].n,
              pseudonym,
              digest,
              Buffer.concat([s.iv, s.authTag, s.ciphertext]),
            ],
          )
        }
        forward.set(piiKey(it.kind, it.original), pseudonym)
        back.set(pseudonym, it.original)
      }
      await client.query('commit')
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
    return { forward, back }
  }

  async reversePseudonym(req: {
    ticketId: string
    pseudonym: string
    actor: string
    reason: string
  }): Promise<string> {
    if (!kindOfPseudonym(req.pseudonym)) throw new Error(`not a pseudonym: ${req.pseudonym}`)
    if (!req.reason.trim()) throw new Error('a reversal needs a reason')
    const { rows } = await this.pool.query<{ original_enc: Buffer }>(
      `select original_enc from pseudonym_map where ticket_id = $1 and pseudonym = $2`,
      [req.ticketId, req.pseudonym],
    )
    if (!rows[0])
      throw new Error(`pseudonym ${req.pseudonym} unknown for this ticket (expired or erased)`)
    const b = rows[0].original_enc
    const original = open(
      { iv: b.subarray(0, 12), authTag: b.subarray(12, 28), ciphertext: b.subarray(28) },
      this.aesKey,
      this.aad(req.ticketId, req.pseudonym),
    )
    await this.pool.query(
      `insert into pseudonym_reversal (actor, ticket_id, pseudonym, reason) values ($1, $2, $3, $4)`,
      [req.actor, req.ticketId, req.pseudonym, req.reason],
    )
    return original
  }

  // ------------------------------------------------------------------ scheduling

  private async permit(c: Exec, route: RouteRow): Promise<() => void> {
    if (c.token && c.alias) {
      const a = this.attempts.get(c.token.attempt_id)
      const slot = c.alias === 'inner' ? a?.inner : a?.author
      if (slot && slot.routeId === route.id) {
        await slot.gate.take()
        return () => slot.gate.give()
      }
    }
    const leaseId = c.attr.roundKey ? this.leaseByRound.get(c.attr.roundKey) : undefined
    const lease = leaseId ? this.leases.get(leaseId) : undefined
    if (lease && lease.routeId === route.id) {
      await lease.gate.take()
      return () => lease.gate.give()
    }
    const sem = this.sem(route)
    const deadline = c.deadlineAt
      ? Date.parse(c.deadlineAt)
      : Date.now() + this.opts.defaultQueueWaitMs
    await sem.acquire(
      c.attr.runId ?? c.attr.ticketId ?? `purpose:${c.attr.purpose}`,
      deadline,
      c.signal,
    )
    let done = false
    return () => {
      if (done) return
      done = true
      sem.release(1)
    }
  }

  /** First call of a cacheKey goes at once; the others wait for its first output or 10 s (D-13.8). */
  private async warmFirst(c: Exec, route: RouteRow): Promise<{ done: () => void }> {
    if (!c.cacheKey || !route.supports_cache) return { done: () => undefined }
    const key = `${route.id}|${c.cacheKey}`
    const first = this.warm.get(key)
    if (first) {
      await Promise.race([
        first,
        new Promise((r) => setTimeout(r, this.opts.warmFirstMaxWaitMs).unref?.()),
      ])
      return { done: () => undefined }
    }
    let resolve!: () => void
    this.warm.set(key, new Promise<void>((r) => (resolve = r)))
    let fired = false
    return {
      done: () => {
        if (fired) return
        fired = true
        resolve()
        setTimeout(() => this.warm.delete(key), 60_000).unref?.()
      },
    }
  }

  async reserveLanes(r: {
    roundKey: string
    runId: string
    purpose: string
    min: number
    max: number
    deadlineAt: string
  }): Promise<
    { granted: number; leaseId: string } | { granted: 0; queued: true; position: number }
  > {
    const ready = this.readyRounds.get(r.roundKey)
    if (ready) {
      this.readyRounds.delete(r.roundKey)
      const lease = this.leases.get(ready)
      if (lease) {
        if (lease.timer) clearTimeout(lease.timer)
        return { granted: lease.permits, leaseId: lease.id }
      }
    }
    const pending = this.pendingRounds.get(r.roundKey)
    if (pending)
      return {
        granted: 0,
        queued: true,
        position: this.sems.get(pending.routeId)?.position(pending.entry) ?? 1,
      }

    const p = await this.purposeRow(r.purpose)
    const route = p ? await this.resolveRoute(p.name) : null
    const cause = p ? this.routeCause(p, route) : 'not registered'
    if (cause || !route)
      throw new MgwRefusalError(
        'purpose-not-admitted',
        true,
        '',
        `lanes for ${r.purpose}: ${cause}`,
      )
    const sem = this.sem(route)
    const min = Math.max(1, Math.min(r.min, sem.size))
    const max = Math.max(min, r.max)
    let granted: Lease | null = null
    const entry = sem.enqueueRound(r.runId, r.roundKey, min, max, (k) => {
      const lease: Lease = {
        id: randomUUID(),
        routeId: route.id,
        permits: k,
        gate: new Gate(k),
        runId: r.runId,
        roundKey: r.roundKey,
      }
      this.leases.set(lease.id, lease)
      this.leaseByRound.set(r.roundKey, lease.id)
      const p2 = this.pendingRounds.get(r.roundKey)
      if (p2) {
        clearTimeout(p2.timer)
        this.pendingRounds.delete(r.roundKey)
        // Granted while queued: parked until JDG asks again, released at the round's deadline.
        this.readyRounds.set(r.roundKey, lease.id)
        lease.timer = setTimeout(
          () => {
            if (this.readyRounds.get(r.roundKey) === lease.id) {
              this.readyRounds.delete(r.roundKey)
              this.releaseLanes(lease.id)
            }
          },
          Math.max(0, Date.parse(r.deadlineAt) - Date.now()),
        )
        lease.timer.unref?.()
      } else {
        granted = lease
      }
    })
    if (granted) {
      const g = granted as Lease
      return { granted: g.permits, leaseId: g.id }
    }
    const timer = setTimeout(
      () => {
        const q = this.pendingRounds.get(r.roundKey)
        if (q) {
          this.pendingRounds.delete(r.roundKey)
          sem.cancel(q.entry)
        }
      },
      Math.max(0, Date.parse(r.deadlineAt) - Date.now()),
    )
    timer.unref?.()
    this.pendingRounds.set(r.roundKey, { routeId: route.id, entry, timer })
    return { granted: 0, queued: true, position: sem.position(entry) }
  }

  releaseLanes(leaseId: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    this.leases.delete(leaseId)
    if (this.leaseByRound.get(lease.roundKey) === leaseId) this.leaseByRound.delete(lease.roundKey)
    if (lease.timer) clearTimeout(lease.timer)
    this.sems.get(lease.routeId)?.release(lease.permits)
  }

  // ------------------------------------------------------------------ scoped tokens (D-13.1)

  async grantAttemptToken(a: AttemptGrantRequest): Promise<AttemptGrant> {
    if (!(a.durationBudgetSec > 0) || a.durationBudgetSec + this.opts.tokenGraceSec >= 86_400) {
      throw new Error(
        `durationBudgetSec ${a.durationBudgetSec} must be > 0 and leave exp under 1 day`,
      )
    }
    const no = (
      refusal: Extract<AttemptGrant, { ok: false }>['refusal'],
      evidence: string,
    ): AttemptGrant => ({ ok: false, refusal, evidence })
    for (const name of a.purposes) {
      const p = await this.purposeRow(name)
      if (!p || !p.enabled) return no('purpose-not-admitted', `purpose ${name} not admitted`)
    }
    const authorName = authorPurpose(a.purposes)
    let authorRoute: RouteRow | null = null
    if (authorName && !a.subscriptionLogin) {
      const p = (await this.purposeRow(authorName))!
      authorRoute = await this.resolveRoute(authorName, a.model)
      const cause = this.routeCause(p, authorRoute)
      if (cause) {
        void this.health?.raise(`gateway:${authorName}`, 'purpose-not-admitted', { cause })
        return no('purpose-not-admitted', `purpose ${authorName} model ${a.model}: ${cause}`)
      }
      if (p.local_only && !authorRoute!.local)
        return no('local-only', `purpose ${authorName} is localOnly`)
    }
    let innerRoute: RouteRow | null = null
    if (a.innerReviewerModel) {
      const name = innerPurpose(a.purposes)
      const p = await this.purposeRow(name)
      if (!p || !p.enabled) return no('purpose-not-admitted', `purpose ${name} not admitted`)
      innerRoute = await this.resolveRoute(name, a.innerReviewerModel)
      const cause = this.routeCause(p, innerRoute)
      if (cause)
        return no('purpose-not-admitted', `purpose ${name} model ${a.innerReviewerModel}: ${cause}`)
      if (p.local_only && !innerRoute!.local)
        return no('local-only', `purpose ${name} is localOnly`)
      if (!(await this.routeIndependent(a.model, a.innerReviewerModel, name))) {
        return no(
          'same-model',
          `inner reviewer ${a.innerReviewerModel} is not independent of ${a.model}`,
        )
      }
    }
    const spend = await this.spendToday()
    if (spend && spend.cost >= spend.ceiling) {
      void this.health?.raise('spend', 'quota-exhausted', {
        cost: spend.cost,
        ceiling: spend.ceiling,
      })
      return no(
        'spend-ceiling',
        `spend today ${spend.cost.toFixed(2)} >= ceiling ${spend.ceiling.toFixed(2)}`,
      )
    }
    const d = await this.la.checkBudget(null, {
      scope: { kind: 'run', runId: a.runId },
      kind: 'cost',
      used: await this.runCost(a.runId),
      estimate: 0,
    })
    if (d.kind === 'breach') return no('cost-budget', `run ${a.runId} cost budget exhausted`)

    // A re-grant for the same Attempt (VEX asks again after a CAP requeue or a restart) replaces the earlier
    // grant: its permits go back first, else every re-grant leaks one and the route ends route-busy (P7-E2E-2).
    this.releaseAttempt(a.attemptId)
    // All or none: one permit on the author route and one on the inner reviewer's (fix-5 Q-004).
    const taken: RouteSemaphore[] = []
    for (const r of [authorRoute, innerRoute]) {
      if (!r) continue
      const s = this.sem(r)
      if (!s.tryTake(1)) {
        for (const t of taken) t.release(1)
        return no('route-busy', `route ${r.id} has no free permit`)
      }
      taken.push(s)
    }

    let minted: { runnerToken: string; modelToken: string; exp: string }
    try {
      await this.pool.query(
        `insert into attempt_grant (attempt_id, run_id, ticket_id, entry_key, unit, agent_id, agent_version, purposes, model,
                                    inner_reviewer_model, token_budget, subscription_login, exp)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13))
         on conflict (attempt_id) do update set run_id = excluded.run_id, ticket_id = excluded.ticket_id,
           entry_key = excluded.entry_key, unit = excluded.unit, agent_id = excluded.agent_id,
           agent_version = excluded.agent_version, purposes = excluded.purposes, model = excluded.model,
           inner_reviewer_model = excluded.inner_reviewer_model, token_budget = excluded.token_budget,
           subscription_login = excluded.subscription_login, issued_at = now(), exp = excluded.exp,
           revoked_at = null, revoke_reason = null`,
        [
          a.attemptId,
          a.runId,
          a.ticketId,
          a.entryKey,
          a.unit,
          a.agentId,
          a.agentVersion,
          a.purposes,
          a.model,
          a.innerReviewerModel ?? null,
          a.tokenBudget,
          a.subscriptionLogin,
          a.durationBudgetSec + this.opts.tokenGraceSec,
        ],
      )
      minted = await this.tokens.grant({
        attemptId: a.attemptId,
        runId: a.runId,
        ticketRef: a.ticketId,
        durationBudgetSec: a.durationBudgetSec,
        graceSec: this.opts.tokenGraceSec,
      })
    } catch (err) {
      for (const t of taken) t.release(1)
      throw err
    }
    this.attempts.set(a.attemptId, {
      runId: a.runId,
      author: authorRoute ? { routeId: authorRoute.id, gate: new Gate(1) } : null,
      inner: innerRoute ? { routeId: innerRoute.id, gate: new Gate(1) } : null,
    })
    return {
      ok: true,
      runnerToken: minted.runnerToken,
      modelToken: minted.modelToken,
      aliases: {
        author: ALIAS_AUTHOR,
        ...(a.innerReviewerModel ? { innerReview: ALIAS_INNER } : {}),
      },
      exp: minted.exp,
    }
  }

  private releaseAttempt(attemptId: string): void {
    const a = this.attempts.get(attemptId)
    if (!a) return
    this.attempts.delete(attemptId)
    for (const slot of [a.author, a.inner]) if (slot) this.sems.get(slot.routeId)?.release(1)
  }

  private abort(key: string): number {
    const set = this.aborts.get(key)
    if (!set) return 0
    const n = set.size
    for (const c of set) c.abort()
    this.aborts.delete(key)
    return n
  }

  async revokeAttempt(
    attemptId: string,
    why: 'attempt-end' | 'sendback' | 'budget' | 'lazy',
  ): Promise<void> {
    await this.tokens.revokeAttempt(attemptId, why)
    await this.pool.query(
      `update attempt_grant set revoked_at = now(), revoke_reason = $2 where attempt_id = $1 and revoked_at is null`,
      [attemptId, why],
    )
    this.releaseAttempt(attemptId)
    this.abort(`attempt:${attemptId}`)
  }

  async revokeRun(runId: string): Promise<{ tokens: number; aborted: number }> {
    const tokens = await this.tokens.revokeRun(runId, 'run')
    const { rows } = await this.pool.query<{ attempt_id: string }>(
      `update attempt_grant set revoked_at = now(), revoke_reason = 'run' where run_id = $1 and revoked_at is null returning attempt_id`,
      [runId],
    )
    let aborted = 0
    for (const id of new Set(rows.map((r) => r.attempt_id))) {
      this.releaseAttempt(id)
      aborted += this.abort(`attempt:${id}`)
    }
    for (const [id, a] of this.attempts) if (a.runId === runId) this.releaseAttempt(id)
    aborted += this.abort(`run:${runId}`)
    for (const [roundKey, p] of this.pendingRounds) {
      if (p.entry.runKey !== runId) continue
      clearTimeout(p.timer)
      this.pendingRounds.delete(roundKey)
      this.sems.get(p.routeId)?.cancel(p.entry)
    }
    for (const lease of [...this.leases.values()])
      if (lease.runId === runId) this.releaseLanes(lease.id)
    return { tokens, aborted }
  }

  private async grantRow(attemptId: string): Promise<TokenRow | null> {
    const { rows } = await this.pool.query<TokenRow>(
      `select attempt_id, run_id, ticket_id, entry_key, unit, agent_id, agent_version, purposes, model,
              inner_reviewer_model, token_budget, subscription_login
         from attempt_grant where attempt_id = $1 and revoked_at is null`,
      [attemptId],
    )
    return rows[0] ?? null
  }

  async verifyScopedToken(bearer: string, scope: TokenScope): Promise<VerifiedToken> {
    const v = await this.tokens.verify(bearer, scope)
    if (!v.ok) return v
    // Lazy revocation (inv 5): the Attempt or Run ended even if nobody called revoke.
    if (await this.ended(v.attemptId, v.runId)) {
      await this.revokeAttempt(v.attemptId, 'lazy')
      return { ok: false, refusal: 'revoked' }
    }
    const t = await this.grantRow(v.attemptId)
    return {
      ok: true,
      attemptId: v.attemptId,
      runId: v.runId,
      kind: v.kind,
      attribution: {
        purpose: t ? (authorPurpose(t.purposes) ?? t.purposes[0] ?? '') : '',
        ...((t?.ticket_id ?? v.ticketRef) ? { ticketId: t?.ticket_id ?? v.ticketRef } : {}),
        runId: v.runId,
        ...(t ? { entryKey: t.entry_key, unit: t.unit } : {}),
        attemptId: v.attemptId,
        agentId: t?.agent_id ?? 'unknown',
        agentVersion: t?.agent_version ?? 'unknown',
      },
    }
  }

  private async ended(attemptId: string, runId: string): Promise<boolean> {
    if (!this.regclass || Date.now() - this.regclass.at > 60_000) {
      const { rows } = await this.pool.query<{ vex: boolean; run: boolean }>(
        `select to_regclass('vex_attempt_view') is not null as vex, to_regclass('run') is not null as run`,
      )
      this.regclass = { at: Date.now(), ...rows[0] }
    }
    if (this.regclass.vex) {
      const { rows } = await this.pool.query<{ state: string }>(
        `select state from vex_attempt_view where attempt_id::text = $1`,
        [attemptId],
      )
      if (rows[0] && !ATTEMPT_LIVE.includes(rows[0].state)) return true
    }
    if (this.regclass.run && isUuid(runId)) {
      const { rows } = await this.pool.query<{ state: string }>(
        `select state from run where id = $1::uuid`,
        [runId],
      )
      if (rows[0] && (rows[0].state === 'done' || rows[0].state === 'cancelled')) return true
    }
    return false
  }

  /** After a restart: live grants take their permits again (in-memory semaphore, replicas = 1). */
  async restorePermits(): Promise<number> {
    const { rows } = await this.pool.query<TokenRow>(
      `select attempt_id, run_id, purposes, model, inner_reviewer_model, subscription_login
         from attempt_grant where revoked_at is null and exp > now()`,
    )
    for (const t of rows) {
      const author = authorPurpose(t.purposes)
      const ar = author && !t.subscription_login ? await this.resolveRoute(author, t.model) : null
      const ir = t.inner_reviewer_model
        ? await this.resolveRoute(innerPurpose(t.purposes), t.inner_reviewer_model)
        : null
      for (const r of [ar, ir]) if (r) this.sem(r).forceTake(1)
      this.attempts.set(t.attempt_id, {
        runId: t.run_id,
        author: ar ? { routeId: ar.id, gate: new Gate(1) } : null,
        inner: ir ? { routeId: ir.id, gate: new Gate(1) } : null,
      })
    }
    return rows.length
  }

  // ------------------------------------------------------------------ AGT reads

  async listPurposes(): Promise<PurposeListing[]> {
    const { rows } = await this.pool.query<PurposeRow>(
      `select name, tools, counts_to_budget, local_only from purpose where enabled order by name`,
    )
    return rows.map((r) => ({
      name: r.name,
      tools: r.tools,
      countsToBudget: r.counts_to_budget,
      localOnly: r.local_only,
    }))
  }

  /**
   * Independent iff the reviewer's route resolves to a model other than the author's (K-118). A
   * reviewer Agent row has no model of its own: AGT then passes the purpose as `reviewerModel`, and
   * the purpose's single route is what must differ.
   */
  async routeIndependent(
    authorModel: string,
    reviewerModel: string,
    purpose: string,
  ): Promise<boolean> {
    const route =
      (await this.resolveRoute(purpose, reviewerModel)) ??
      (reviewerModel === purpose ? await this.resolveRoute(purpose) : null)
    const model = route?.model ?? (reviewerModel === purpose ? null : reviewerModel)
    return model !== null && model !== authorModel
  }

  // ------------------------------------------------------------------ PH port usage.read

  async purposeAdmission(purpose: string): Promise<UsagePortRead> {
    try {
      const { rows } = await this.pool.query<{
        purpose: string
        admitted: boolean
        cause: string | null
        since: Date
        now: Date
      }>(
        `select purpose, admitted, cause, since, now() as now from v_purpose_admission where purpose = $1`,
        [purpose],
      )
      const r = rows[0]
      if (!r) return { kind: 'absent', why: 'not-found' }
      return {
        kind: 'content',
        value: {
          purpose: r.purpose,
          admitted: r.admitted,
          cause: r.cause,
          since: r.since.toISOString(),
        },
        observedAt: r.now.toISOString(),
        fromCache: false,
      }
    } catch (err) {
      return {
        kind: 'failed',
        reason: 'core/external:transient',
        evidence: { message: errorMessage(err) },
      }
    }
  }

  // ------------------------------------------------------------------ UsageLog

  private async refuse(
    c: Exec,
    r: Refused,
    correlationId: string,
    requestHash?: Buffer,
  ): Promise<ModelResult> {
    const id = await this.record(c, {
      route: r.route ?? null,
      outcome: 'refused',
      refusal: r.refusal,
      usage: zero(),
      requestHash: requestHash ?? null,
      retries: 0,
      applied: 0,
      sample: null,
      correlationId,
    })
    return {
      ok: false,
      refusal: r.refusal,
      deterministic: DETERMINISTIC.has(r.refusal),
      usageLogId: id,
      evidence: r.evidence,
    }
  }

  private async record(
    c: Exec,
    row: {
      route: RouteRow | null
      outcome: 'ok' | 'refused'
      refusal?: RefusalKind
      usage: TokenUsage
      requestHash: Buffer | null
      retries: number
      applied: number
      sample: Record<string, number> | null
      correlationId: string
      firstOutputMs?: number | null
    },
  ): Promise<string> {
    const a = c.attr
    const deterministic = row.refusal ? DETERMINISTIC.has(row.refusal) : false
    const cost = row.route ? costOf(row.route, row.usage) : 0
    try {
      const { rows } = await this.pool.query<{ id: string }>(
        `insert into usage_log (purpose, ticket_id, run_id, entry_key, attempt_id, unit, lane, round_key, agent_id, agent_version,
                                route_id, provider, model, region, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write,
                                cost, outcome, refusal, deterministic, request_hash, retries, first_output_ms, pseudonyms_applied,
                                sample, sample_hits, correlation_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         returning id`,
        [
          a.purpose,
          a.ticketId ?? null,
          a.runId ?? null,
          a.entryKey ?? null,
          a.attemptId ?? null,
          a.unit ?? null,
          a.lane ?? null,
          a.roundKey ?? null,
          a.agentId,
          a.agentVersion,
          row.route?.id ?? null,
          row.route?.provider ?? null,
          row.route?.model ?? null,
          row.route?.region ?? null,
          row.usage.input,
          row.usage.output,
          row.usage.cacheRead,
          row.usage.cacheWrite,
          cost,
          row.outcome,
          row.refusal ?? null,
          deterministic,
          deterministic ? row.requestHash : null,
          row.retries,
          row.firstOutputMs ?? null,
          row.applied,
          row.sample !== null,
          row.sample ? JSON.stringify(row.sample) : null,
          row.correlationId,
        ],
      )
      this.log.debug(
        JSON.stringify({
          correlationId: row.correlationId,
          purpose: a.purpose,
          runId: a.runId,
          attemptId: a.attemptId,
          lane: a.lane,
          roundKey: a.roundKey,
          route: row.route?.id,
          region: row.route?.region,
          refusal: row.refusal,
          retries: row.retries,
        }),
      )
      return rows[0].id
    } catch (err) {
      // A lost row is W16's case (late/missing overrun): the call's outcome still reaches the caller.
      this.log.error(`usage_log row not written (${row.correlationId}): ${errorMessage(err)}`)
      return row.correlationId
    }
  }

  // ------------------------------------------------------------------ jobs

  /** Purpose admission state machine, every minute (published as v_purpose_admission). */
  async deriveAdmission(): Promise<void> {
    const { rows: purposes } = await this.pool.query<PurposeRow>(
      `select name, protocol, tools, counts_to_budget, local_only, enabled from purpose`,
    )
    const spend = await this.spendToday()
    const ceilingReached = spend !== null && spend.cost >= spend.ceiling
    for (const p of purposes) {
      const { rows: routes } = await this.pool.query<RouteRow>(
        `select r.* from purpose_route pr join provider_route r on r.id = pr.route_id where pr.purpose = $1`,
        [p.name],
      )
      let cause: string | null = !p.enabled
        ? 'purpose disabled'
        : routes.length === 0
          ? 'no route'
          : null
      if (!cause) {
        const ok = routes.find((r) => !this.routeCause(p, r) && (!p.local_only || r.local))
        if (!ok) cause = this.routeCause(p, routes[0]) ?? 'localOnly without a local route'
      }
      if (!cause && ceilingReached) cause = 'ceiling-reached'
      const admitted = cause === null
      await this.pool.query(
        `insert into purpose_admission_state (purpose, admitted, cause) values ($1, $2, $3)
         on conflict (purpose) do update set admitted = excluded.admitted, cause = excluded.cause,
           since = case when purpose_admission_state.admitted is distinct from excluded.admitted
                          or purpose_admission_state.cause is distinct from excluded.cause
                        then now() else purpose_admission_state.since end`,
        [p.name, admitted, cause],
      )
      if (admitted) void this.health?.recover(`gateway:${p.name}`, 'purpose-not-admitted')
    }
    if (spend) {
      if (spend.cost >= spend.ceiling)
        void this.health?.raise('spend', 'quota-exhausted', {
          cost: spend.cost,
          ceiling: spend.ceiling,
        })
      else if (spend.cost >= 0.8 * spend.ceiling)
        void this.health?.raise('spend', 'quota-warning', {
          cost: spend.cost,
          ceiling: spend.ceiling,
        })
      else {
        void this.health?.recover('spend', 'quota-warning')
        void this.health?.recover('spend', 'quota-exhausted')
      }
    }
  }

  /** Daily: retention (D-13.6), pseudonym lifetime and erasure, the outbound sample aggregate (Q-029). */
  async dailyJob(): Promise<void> {
    await this.pool.query(
      `update pseudonym_map m set expires_at = r.holds_until
         from v_ticket_retention r where r.ticket_id = m.ticket_id and r.holds_until > m.expires_at`,
    )
    await this.pool.query(
      `delete from pseudonym_map where expires_at < now()
          or encode(sha256(convert_to(ticket_id, 'UTF8')), 'hex') in (select ticket_id from v_erasure_request)`,
    )
    await this.pool.query(`delete from attempt_grant where exp < now() - interval '7 days'`)
    await this.pool.query(`delete from usage_log where at < now() - interval '400 days'`)
    await this.pool.query(`delete from pseudonym_reversal where at < now() - interval '2 years'`)
    await this.pool.query(
      `delete from outbound_sample where week < (now() - interval '400 days')::date`,
    )
    const { rows } = await this.pool.query<{
      week: Date
      sampled: number
      hits: number
      kinds: Record<string, number> | null
    }>(
      `select date_trunc('week', now())::date as week, count(*)::int as sampled,
              count(*) filter (where sample_hits is not null and sample_hits <> '{}'::jsonb)::int as hits,
              (select jsonb_object_agg(k, s) from (select k, sum(v::int) as s from usage_log u2, jsonb_each_text(u2.sample_hits) as e(k, v)
                where u2.sample and u2.at >= date_trunc('week', now()) group by k) agg) as kinds
         from usage_log where sample and at >= date_trunc('week', now())`,
    )
    const w = rows[0]
    await this.pool.query(
      `insert into outbound_sample (week, sampled, hits, hit_kinds, detector_version) values ($1, $2, $3, $4, $5)
       on conflict (week) do update set sampled = excluded.sampled, hits = excluded.hits, hit_kinds = excluded.hit_kinds,
         detector_version = excluded.detector_version, checked_at = now()`,
      [w.week, w.sampled, w.hits, JSON.stringify(w.kinds ?? {}), DETECTOR_VERSION],
    )
    if (w.hits > 0)
      void this.health?.raise('security', 'pii-sample', {
        week: w.week,
        hits: w.hits,
        kinds: w.kinds,
      })
  }
}

function zero(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}
