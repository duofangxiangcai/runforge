// The in-process face of the model gateway (design P§3.1, P§3.2): resolve, instance lock, budgets,
// ledger and send for every backend model call, plus the boot work only the schema's lock holder
// does (sweep, seed, retention). Built by `AiProviderModule` from its deps, so a spec can hand it
// fakes for the database parts and a real loopback mock upstream.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import type { ConfigService } from '@nestjs/config'
import type Anthropic from '@anthropic-ai/sdk'
import type { Pool } from 'pg'
import { appPoolOptions } from '../db/database.module'
import { gateFor } from '../model-http/call-gate'
import {
  DEFAULT_FIRST_OUTPUT_MS,
  DEFAULT_IDLE_MS,
  ModelCallError,
  type ChatInput,
  type ChatResult,
  type ChatUsage,
  type SettledCall,
  type TextStreamFn,
} from '../model-http/chat-stream'
import type { HttpModelRoute } from '../model-http/route'
import { isVerificationSafe, verificationLock } from '../model-http/verification'
import type { SecretStore } from '../secrets/secret-store'
import { errorMessage } from '../util/error-message'
import { stripTrailingSlashes } from '../util/trailing-slash'
import type { AiProviderCredentialStore } from './ai-provider-credential.store'
import type { AiProviderRepository } from './ai-provider.repository'
import type {
  AiProvider,
  GatewayBudgetView,
  GatewayCallView,
  GatewayModelPrice,
  GatewayRouteView,
  GatewayStateView,
} from './ai-provider.types'
import {
  ANTHROPIC_CALL_TIMEOUT_MS,
  anthropicText,
  loopbackClient,
  refusalOf,
} from './anthropic-text'
import { BudgetWait, Budgets, dayOf, type Admission } from './budgets'
import { settleUsage, type Price } from './usage-tap'
import { sendChat } from './gateway-send'
import type {
  AttemptGrant,
  AttemptLiveness,
  EnvImportPlan,
  GatewayCallOptions,
  HostLiveness,
  ImportReportEntry,
  ModelGateway,
  ModelGatewayAdmin,
  PodModelAccess,
  RunGrant,
  RunLiveness,
} from './index'
import { InstanceLock } from './instance-lock'
import { buildKeyMatcher } from './key-matcher'
import { Ledger, type CallRow, type RefusalEntry, type SettleResult } from './ledger'
import { descriptorIdFor } from './provider-descriptor'
import {
  INDEPENDENCE_PAIRS,
  PURPOSES,
  RESERVED_PROVIDER_IDS,
  REVIEW_MAX_TOKENS,
  SPAWN_MAX_TOKENS_DEFAULT,
  declOf,
  purposeChain,
  type PurposeDecl,
  type PurposeId,
} from './purposes'
import { GatewayRefusal, type CallContext } from './refusal'
import { resolve, type ResolveDeps, type ResolvedRoute } from './resolve'
import {
  PASSTHROUGH_TIMINGS,
  TOKEN_QUEUE,
  TOKEN_SLOTS,
  TokenSlots,
  preparePassthrough,
  sendPassthrough,
  unknownBodyFields,
  writeRefusal,
  type PassthroughTimings,
  type PassthroughWire,
} from './passthrough'
import { PostgresRouteRepository, RouteStore, type RouteRepository, type RouteRow } from './routes'
import { LiveSpawns, mintToken, tokenSecret, verifyToken, type TokenPayload } from './tokens'
import { VerificationSwitch, verificationHook } from './verification'

export const MODEL_GATEWAY = Symbol('MODEL_GATEWAY')
export const MODEL_GATEWAY_ADMIN = Symbol('MODEL_GATEWAY_ADMIN')

export type GatewayLock = Pick<
  InstanceLock,
  'start' | 'stop' | 'isHolder' | 'onAcquire' | 'holder' | 'takeOver'
>

/** One statement target inside a transaction. */
type Queryable = Pick<Pool, 'query'>

export interface GatewayDeps {
  pool: Pick<Pool, 'query'>
  providers: Pick<AiProviderRepository, 'list' | 'setBlocked'>
  secrets: Pick<SecretStore, 'has' | 'resolve' | 'provide'>
  /** Seals the env import's credentials (AES-GCM, the page's own store); absent without a database. */
  credentials?: Pick<AiProviderCredentialStore, 'save'>
  /** Runs `fn` in one database transaction (the env import); absent without a database. */
  transaction?: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>
  routes: RouteRepository
  lock: GatewayLock
  /** `host:pid`, the same value the lock writes, stamped on every in-flight ledger row. */
  holder: string
  /** HKDF of CONNECTOR_SECRET_KEY; null = unset: nothing minted, every token invalid (I-23). */
  tokenSecret: Buffer | null
  now?: () => number
  /** Specs scale the pass-through's waits down; production uses `PASSTHROUGH_TIMINGS`. */
  passthrough?: Partial<PassthroughTimings>
  /** `http://127.0.0.1:<PORT>/api/ai`, where the in-process SDK client reaches the pass-through. */
  loopbackBase?: () => string
}

type CallerKind = CallRow['callerKind']

/** What the pass-through entry hands on to admission and the send (Tasks 3.2-3.4). */
export interface PassthroughEntry {
  readonly token: TokenPayload
  readonly ctx: CallContext
  /** Batch for attempt and client tokens whatever the request says (I-11). */
  readonly callClass: CallRow['callClass']
  readonly route: ResolvedRoute
  readonly row: CallRow
}
type BlockReason = 'upstream-exhausted' | 'upstream-credential-rejected'
interface CallFacts {
  row: CallRow
  route: ResolvedRoute
  price: Price | null
  inputChars: number
  forward: number | undefined
}

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
// The verification switch and the provider copy are re-read on the lock's retry cadence (I-13).
const TICK_MS = 5_000
// Shutdown waits this long for settles still writing; the boot sweep closes whatever is left (A-46).
const DRAIN_WAIT_MS = 2_000
// An attempt's liveness is read at most this often per attempt (design constants).
const LIVENESS_CACHE_MS = 10_000
const MINUTE_MS = 60_000
// An internal token outlives its request's deadline by this much (design constants).
const INTERNAL_TOKEN_GRACE_MS = 5 * 60_000
const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1'
const ANTHROPIC_DEFAULT_BASE = 'https://api.anthropic.com'
const reserved: readonly string[] = RESERVED_PROVIDER_IDS

const isCount = (n: number | undefined): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0

/** No database (composed specs, the no-DB deployment shape): never the holder, so every call refuses. */
const NO_LOCK: GatewayLock = {
  start: async () => undefined,
  stop: async () => undefined,
  isHolder: () => false,
  onAcquire: () => undefined,
  holder: async () => null,
  takeOver: async () => ({ error: 'no database configured' }),
}
const NO_POOL: Pick<Pool, 'query'> = {
  query: (() => Promise.reject(new Error('no database configured'))) as Pool['query'],
}

/** `resolved` is null when no route serves the purpose. */
function purposeStateOf(resolved: ResolvedRoute | GatewayRefusal | null): string {
  if (resolved === null) return 'not configured'
  return resolved instanceof GatewayRefusal ? `refused: ${resolved.code}` : 'ok'
}

/** The block a 402 or 401 from the upstream puts on the provider. */
function upstreamBlockOf(status: number | undefined): BlockReason | undefined {
  if (status === 402) return 'upstream-exhausted'
  if (status === 401) return 'upstream-credential-rejected'
  return undefined
}

function blockOf(err: ModelCallError | undefined): BlockReason | undefined {
  if (err?.status === 402) return 'upstream-exhausted'
  if (err?.status === 401) return 'upstream-credential-rejected'
  return undefined
}

/** Every failure after admission, as the refusal the caller handles (no silent switch, I-03). */
function typedFailure(err: unknown): GatewayRefusal {
  if (err instanceof GatewayRefusal) return err
  const e = err instanceof ModelCallError ? err : undefined
  const message = errorMessage(err)
  const blocked = blockOf(e)
  if (blocked) return new GatewayRefusal(blocked, message)
  if (e?.status === 403) return new GatewayRefusal('upstream-refused', message)
  if (e?.rateLimited) return new GatewayRefusal('rate-limited', message)
  return new GatewayRefusal('upstream-unavailable', message)
}

/** One gateway token, for its slots and its coalesced refusals; holds no secret. */
const tokenKey = (p: TokenPayload): string =>
  [p.k, p.a ?? '', p.r ?? '', p.s ?? '', p.h ?? '', p.u ?? '', p.p.join(','), p.exp].join(':')

/**
 * The per-token budget scope of a token with a limit: an attempt's `m` (Task 2.8), a host CLI
 * spawn's `m`, a documentation run's `m`.
 */
function tokenScope(p: TokenPayload): { key: string; limit: number } | undefined {
  if (p.m === undefined) return undefined
  if (p.k === 'attempt' && p.a !== undefined) {
    return { key: `attempt:${p.a}:${p.r ?? 'author'}`, limit: p.m }
  }
  if (p.k === 'internal' && p.s !== undefined) return { key: `spawn:${p.s}`, limit: p.m }
  if (p.k === 'run' && p.u !== undefined) return { key: `run:${p.u}`, limit: p.m }
  return undefined
}

// A host-spawned CLI's whole environment (R-08, R-72): these names from the backend's, never the rest
// of it, so no upstream key the gateway holds and no CONNECTOR_SECRET_KEY reaches the child. A login
// CLI's own login is the one upstream credential it does get, by design (LOGIN_CLI_ENV).
const HOST_CLI_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR'] as const
// Only a login CLI calls an upstream itself, and in the cluster that goes through the forward proxy.
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const
// And its login, where a deployment hands it in as a token rather than a file in the home (the
// deployer's copy of the machine's Claude login). A route the gateway serves never receives it.
// Read from the backend's own environment at each spawn, so slice 2's `process.env` key scrub
// (design §10) has to leave this name there, or keep its value for this path: scrubbed, every call
// on a login-CLI route is answered "Not logged in" again, and nothing else fails.
const LOGIN_CLI_ENV = ['CLAUDE_CODE_OAUTH_TOKEN'] as const
const GATEWAY_PROVIDER = 'aiw'

function hostCliEnv(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of names) {
    const v = process.env[k]
    if (v) env[k] = v
  }
  // The loopback goes direct even for a CLI that finds a proxy setting of its own (see anthropic-text.ts).
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',')
  const hosts = [...noProxy.map((h) => h.trim()), '127.0.0.1', 'localhost'].filter(Boolean)
  env.NO_PROXY = [...new Set(hosts)].join(',')
  return env
}

/** The gate key in-process calls use too (chat-stream's `gateKey`), so both share one (R-80). */
function originOf(baseUrl: string, providerId: string): string {
  try {
    return new URL(baseUrl).origin
  } catch {
    return providerId
  }
}

const inScopeOf = (purpose: string) => (x: string) => purpose === x || purpose.startsWith(`${x}:`)

/** A purpose outside the token's scope (a tier suffix of a scoped purpose is inside). */
function scopeRefusal(p: TokenPayload, purpose: string): GatewayRefusal | null {
  if (p.p.some(inScopeOf(purpose))) return null
  return new GatewayRefusal('token-scope', `purpose ${purpose} is outside the token's scope`)
}

const ownOf = (r: RouteRow): NonNullable<GatewayRouteView['own']> => ({
  providerId: r.providerId,
  modelId: r.modelId,
  prevProviderId: r.prevProviderId,
  prevModelId: r.prevModelId,
  imported: r.imported,
})

// A default or group row has no wire, so its verdict is that of the purposes it serves: those that
// inherit it ('*' also serves a group's members while the group has no route of its own). `partial`
// when some are refused, `refused: <codes>` when all are; `detail` has one line per distinct reason,
// followed by the members it refuses unless the reason already names them.
function withMembers(row: GatewayRouteView, purposes: GatewayRouteView[]): GatewayRouteView {
  const via = row.kind === 'group' && !row.own ? [row.id, '*'] : [row.id]
  const served = purposes.filter(
    (p) =>
      p.inheritedFrom !== null &&
      via.includes(p.inheritedFrom) &&
      (row.kind === 'default' || p.group === row.group),
  )
  const refused = served.filter((p) => p.state.startsWith('refused: '))
  if (refused.length === 0) return row
  const byReason = new Map<string, string[]>()
  for (const p of refused) {
    const reason = p.detail ?? p.state
    byReason.set(reason, [...(byReason.get(reason) ?? []), p.id])
  }
  const lines = [...byReason].map(([reason, ids]) => {
    const unnamed = ids.filter((id) => !reason.includes(id))
    return unnamed.length ? `${reason} (${unnamed.join(', ')})` : reason
  })
  const codes = [...new Set(refused.map((p) => p.state.slice('refused: '.length)))]
  return {
    ...row,
    state: refused.length === served.length ? `refused: ${codes.join(', ')}` : 'partial',
    detail: lines.join('\n'),
  }
}

/** `updated_by` of everything the env import writes. */
const IMPORT_ACTOR = 'env-import'

const noteOf = (parts: (string | undefined)[]): { note?: string } => {
  const note = parts.filter(Boolean).join('; ')
  return note ? { note } : {}
}

/** `begin` / `commit`, `rollback` on any failure, on one pooled client. */
function transactionOn(pool: Pool): NonNullable<GatewayDeps['transaction']> {
  return async (fn) => {
    const client = await pool.connect()
    try {
      await client.query('begin')
      const out = await fn(client)
      await client.query('commit')
      return out
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }
}

export class GatewayService
  implements ModelGateway, ModelGatewayAdmin, OnModuleInit, OnModuleDestroy
{
  private readonly log = new Logger(GatewayService.name)
  private providerMap = new Map<string, AiProvider>()
  private prices = new Map<string, Price>()
  private readonly routes: RouteStore
  private readonly ledger: Ledger
  private readonly budgets: Budgets
  private readonly verification: VerificationSwitch
  private readonly resolveDeps: ResolveDeps
  private readonly pending = new Set<Promise<unknown>>()
  private readonly inFlight: Record<CallerKind, number> = {
    backend: 0,
    attempt: 0,
    'host-cli': 0,
    client: 0,
    host: 0,
    run: 0,
  }
  private blockWrites = 0
  private draining = false
  private liveness?: AttemptLiveness
  private hostLiveness?: HostLiveness
  private runLiveness?: RunLiveness
  /** Spawn ids of the internal tokens alive now (the loopback SDK client, host CLIs). */
  private readonly spawns = new LiveSpawns()
  /** The whole in-process context of each live spawn (pin, ref): a token carries only some fields. */
  private readonly spawnCtx = new Map<string, { ctx: CallContext; kind: 'backend' | 'host-cli' }>()
  private readonly liveCache = new Map<number, { live: boolean; at: number }>()
  private readonly slots = new TokenSlots()
  private readonly timings: PassthroughTimings
  /** Requests without a valid token per minute, the last 60 minutes (I-06: no ledger rows). */
  private readonly invalidTokens = new Array<number>(60).fill(0)
  private invalidMinute = 0
  private readonly timers: NodeJS.Timeout[] = []
  private readonly now: () => number

  /** The module's factory: the real lock, pool and route table, or the no-database shape. */
  static create(
    pool: Pool | null,
    providers: AiProviderRepository,
    secrets: SecretStore,
    config: ConfigService,
    credentials: AiProviderCredentialStore,
  ): GatewayService {
    const holder = `${hostname()}:${process.pid}`
    return new GatewayService({
      pool: pool ?? NO_POOL,
      providers,
      secrets,
      ...(pool ? { credentials, transaction: transactionOn(pool) } : {}),
      routes: new PostgresRouteRepository(pool ?? (NO_POOL as Pool)),
      lock: pool
        ? new InstanceLock(appPoolOptions(config), config.get<string>('DB_SCHEMA', 'app'), {
            hostPid: holder,
          })
        : NO_LOCK,
      holder,
      tokenSecret: tokenSecret(config.get<string>('CONNECTOR_SECRET_KEY')),
      // main.ts listens on PORT (default 3001, src/listen-port.ts) under the global prefix `api`.
      loopbackBase: () => `http://127.0.0.1:${Number(config.get<string>('PORT')) || 3001}/api/ai`,
    })
  }

  constructor(private readonly deps: GatewayDeps) {
    this.now = deps.now ?? Date.now
    this.timings = { ...PASSTHROUGH_TIMINGS, ...deps.passthrough }
    const providers = { get: (id: string) => this.providerMap.get(id) }
    const storeDeps = {
      providers,
      hasCredential: (id: string) => this.credentialOf(id) !== undefined,
      verification: verificationHook,
    }
    this.routes = new RouteStore(deps.routes, storeDeps)
    this.resolveDeps = { ...storeDeps, routes: this.routes }
    this.ledger = new Ledger(deps.pool, {
      holder: deps.holder,
      secrets: () => this.keys().map((k) => k.value),
      now: this.now,
    })
    this.budgets = new Budgets({ pool: deps.pool, ledger: this.ledger, providers, now: this.now })
    this.verification = new VerificationSwitch(() => this.readVerificationMode())
  }

  // ---- lifecycle -------------------------------------------------------------------------------

  async onModuleInit(): Promise<void> {
    // Registered before the first read: the callback answers 'db' until the setting has been read
    // once, so a boot during a DB blip starts locked (I-13).
    this.enableVerificationLock()
    await this.verification.refresh()
    // Best effort, so a secondary can answer routeOf; the holder loads again after its sweep.
    await this.reload().catch((e) => this.log.warn(`provider load: ${errorMessage(e)}`))
    await this.routes.load().catch((e) => this.log.warn(`route load: ${errorMessage(e)}`))
    this.every(TICK_MS, () => this.tick())
    this.deps.lock.onAcquire((first) => this.onAcquire(first))
    await this.deps.lock.start()
  }

  /** Hands the DB switch to the transport, so `chat-stream` refuses a non-free upstream while it is on (I-13). */
  enableVerificationLock(): void {
    this.verification.register()
  }

  /** Before `isHolder()` turns true: sweep, then (first time only) seed, load, retention (I-20). */
  private async onAcquire(first: boolean): Promise<void> {
    const swept = await this.ledger.sweep(this.deps.holder, { onlyOtherHolders: !first })
    if (swept.rows > 0) {
      this.log.warn(
        `boot sweep: ${swept.rows} in-flight call(s) booked as interrupted at their reservation`,
      )
    }
    if (!first) return
    await this.budgets.seed()
    await this.reload()
    await this.routes.load()
    await this.retention()
    this.every(RETENTION_INTERVAL_MS, () => this.retention())
  }

  /** From here every call is refused (I-22); open coalescing windows and settles get a short wait. */
  async onModuleDestroy(): Promise<void> {
    this.draining = true
    for (const t of this.timers.splice(0)) clearInterval(t)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled([...this.pending, this.ledger.flush()]),
      new Promise<void>((r) => (timer = setTimeout(r, DRAIN_WAIT_MS))),
    ])
    clearTimeout(timer)
    await this.deps.lock.stop()
  }

  /** Re-reads providers and prices; Task 2.13's page writes call it for an immediate effect. */
  async reload(): Promise<void> {
    const list = await this.deps.providers.list()
    const prices = await this.deps.pool.query<{
      provider_id: string
      model_id: string
      price_in_per_m: string | null
      price_out_per_m: string | null
      price_cached_per_m: string | null
    }>(
      'select provider_id, model_id, price_in_per_m, price_out_per_m, price_cached_per_m from ai_model_price',
    )
    this.providerMap = new Map(list.map((p) => [p.id, p]))
    this.prices = new Map(
      prices.rows
        .filter((r) => r.price_in_per_m !== null && r.price_out_per_m !== null)
        .map((r) => [
          `${r.provider_id}\0${r.model_id}`,
          {
            inPerM: Number(r.price_in_per_m),
            outPerM: Number(r.price_out_per_m),
            ...(r.price_cached_per_m !== null ? { cachedPerM: Number(r.price_cached_per_m) } : {}),
          },
        ]),
    )
  }

  /** Calls admitted and not yet settled, per caller kind (restart readiness, Task 3.6). */
  inFlightCounts(): Readonly<Record<CallerKind, number>> {
    return { ...this.inFlight }
  }

  // ---- ModelGateway ----------------------------------------------------------------------------

  async text(ctx: CallContext, input: ChatInput, opts?: GatewayCallOptions): Promise<ChatResult> {
    const end: { finishReason: string | null; usage: ChatUsage | null } = {
      finishReason: null,
      usage: null,
    }
    let text = ''
    for await (const delta of this.call(ctx, input, opts ?? {}, end)) text += delta
    return { text, ...end }
  }

  stream(ctx: CallContext, input: ChatInput, opts?: GatewayCallOptions): AsyncIterable<string> {
    return this.call(ctx, input, opts ?? {})
  }

  streamer(ctx: CallContext, opts?: GatewayCallOptions): TextStreamFn {
    return (input) => this.call(ctx, input, opts ?? {})
  }

  async wireOf(ctx: CallContext): Promise<'openai' | 'anthropic' | 'cli'> {
    const route = this.routeOf(ctx)
    if (route instanceof GatewayRefusal) throw route
    return route.wire
  }

  routeOf(ctx: CallContext): ResolvedRoute | GatewayRefusal {
    return resolve(ctx, this.resolveDeps)
  }

  /** `authorPurpose`: the launch guard's reviewer check, independence included (R-74). */
  async check(
    ctx: CallContext,
    estimateTokens = 0,
    opts: { authorPurpose?: string } = {},
  ): Promise<GatewayRefusal | null> {
    const refusal = this.gateRefusal()
    if (refusal) return refusal
    const route = resolve(ctx, this.resolveDeps, opts)
    if (route instanceof GatewayRefusal) return route
    if (reserved.includes(route.providerId)) return null
    const price = this.priceOf(route)
    const perM = price ? Math.max(price.inPerM, price.outPerM) : null
    let usd: number | null = null
    if (route.billing === 'free') usd = 0
    else if (perM !== null) usd = (estimateTokens * perM) / 1e6
    return this.budgets.check(route.providerId, estimateTokens, usd, route.modelId)
  }

  keyMatcher(text: string): string | null {
    // A claude CLI login's credential is a subscription token handed to the Pod on purpose
    // (`grantAttempt`), not an upstream key the gateway holds back; the ledger still redacts it.
    const upstream = this.keys().filter(
      (k) => this.providerMap.get(k.providerId)?.authMode !== 'cli-login',
    )
    return buildKeyMatcher(upstream)(text)
  }

  registerAttemptLiveness(port: AttemptLiveness): void {
    this.liveness = port
  }

  bindHostLiveness(port: HostLiveness): void {
    this.hostLiveness = port
  }

  bindRunLiveness(port: RunLiveness): void {
    this.runLiveness = port
  }

  forgetRun(runId: string): void {
    this.budgets.forget(`run:${runId}`)
  }

  /**
   * A presented gateway token (the pass-through's auth, Task 3.1): signature and `exp`, then the
   * liveness of what it was minted for, then its purpose scope (I-10). Never logs the token.
   */
  async authenticate(token: string, purpose?: string): Promise<TokenPayload | GatewayRefusal> {
    const p = await this.verified(token)
    if (!p) {
      this.countInvalidToken()
      return new GatewayRefusal('token-invalid', 'invalid, expired or revoked gateway token')
    }
    return (purpose !== undefined && scopeRefusal(p, purpose)) || p
  }

  /**
   * The pass-through's entry after `authenticate(token)` (P§3.2): the purpose is the body's `model`
   * when that is a purpose in the token's scope, else the token's first purpose; then the drain and
   * instance gate and the route. Every refusal from here is booked. Admission follows (Task 3.4).
   */
  async openPassthrough(
    wire: PassthroughWire,
    token: TokenPayload,
    model: string,
  ): Promise<PassthroughEntry | GatewayRefusal> {
    // The backend's own call keeps its whole context; a token without purposes falls through to
    // `model`, which its empty scope then refuses.
    const own = token.k === 'internal' && token.s ? this.spawnCtx.get(token.s) : undefined
    const ctx: CallContext = own?.ctx ?? {
      purpose: (declOf(model) ? model : token.p[0]) ?? model,
      ticketId: token.t,
      attemptId: token.a,
      jobRunId: token.j,
    }
    // I-11: an internal token is the backend's own call; a Pod or client is never interactive.
    const callClass = token.k === 'internal' ? (declOf(ctx.purpose)?.class ?? 'batch') : 'batch'
    const callerFields = () => {
      if (token.k === 'internal') {
        return own?.kind === 'host-cli'
          ? { callerKind: 'host-cli' as const, callerRef: ctx.ref ?? 'host-cli' }
          : {}
      }
      // A host token serves many attempts: its row names the host and no attempt.
      if (token.k === 'host') return { callerKind: token.k, callerRef: `host:${token.h}` }
      if (token.k === 'run') return { callerKind: token.k, callerRef: `run:${token.u}` }
      if (token.k !== 'attempt') return { callerKind: token.k, callerRef: token.k }
      const role = token.r ? `:${token.r}` : ''
      return { callerKind: token.k, callerRef: `attempt:${token.a}${role}` }
    }
    const rowOf = (route?: ResolvedRoute): CallRow => ({
      ...this.row(ctx, route),
      // An internal token's row is the in-process one, labelled by `ctx.ref`; a host CLI's is `host-cli`.
      ...callerFields(),
      requestedModel: model,
      callClass,
    })
    // Every refusal of one valid token is coalesced per reason (E4-4-4).
    const coalesced = (row: CallRow, r: GatewayRefusal) =>
      this.booked(row, r, r, `${tokenKey(token)}:${r.code}`)
    const route =
      scopeRefusal(token, ctx.purpose) ||
      this.gateRefusal() ||
      // A reviewer token names its attempt's author purpose: independence is checked per call. A
      // reviewer that rides on the author token (a subagent of the author's CLI) is checked against
      // that token's own author purpose, its first.
      resolve(ctx, this.resolveDeps, {
        authorPurpose: token.ap ?? (token.r === 'author' ? token.p[0] : undefined),
      })
    if (route instanceof GatewayRefusal) return coalesced(rowOf(), route)
    if (route.wire !== wire) {
      const mismatch = new GatewayRefusal(
        'wire-mismatch',
        `${route.model} speaks ${route.wire}, this route is ${wire}`,
      )
      return coalesced(rowOf(route), mismatch)
    }
    return { token, ctx, callClass, route, row: rowOf(route) }
  }

  /**
   * Admission and send for an entry `openPassthrough` let through (P§3.7), answering the request in
   * every case: the body rules (Task 3.2), the token's slots and FIFO (32 held, 32 waiting, 45 s in
   * all until sent), the reservation when the request leaves the FIFO (a `BudgetWait` waits for the
   * token's next settle), the upstream's shared gate, the stream, the settle.
   */
  async forward(
    wire: PassthroughWire,
    entry: PassthroughEntry,
    body: Record<string, unknown>,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const queuedAt = Date.now()
    const { token, route, row } = entry
    const key = tokenKey(token)
    const t = this.timings
    const refuse = async (r: GatewayRefusal, retryAfterS?: number): Promise<void> => {
      // A failed admission INSERT is already in the ring; a second INSERT would fail the same way.
      if (r.code !== 'ledger-unavailable') await this.booked(row, r, r, `${key}:${r.code}`)
      writeRefusal(res, wire, r, retryAfterS)
    }
    const provider = this.providerMap.get(route.providerId)
    const modelMaxOutput = provider?.models.find(
      (m) => m.modelId === route.modelId,
    )?.maxOutputTokens
    const prepared = preparePassthrough(wire, body, req.headers, token, route, {
      url: req.url,
      apiKey: this.credentialOf(route.providerId),
      modelMaxOutput,
    })
    if (prepared instanceof GatewayRefusal) return refuse(prepared)

    // `close` before the response finished = the client left: out of the FIFO, the gate, the stream.
    const gone = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    const wait = AbortSignal.any([gone.signal, AbortSignal.timeout(t.maxWaitMs)])
    const waitedTooLong = (where: string): Promise<void> | void => {
      if (gone.signal.aborted) return
      const r = new GatewayRefusal('rate-limited', `waited ${t.maxWaitMs} ms for ${where}`)
      return refuse(r, t.retryAfterS)
    }
    let leave: (() => void) | 'overflow'
    try {
      leave = await this.slots.enter(key, wait)
    } catch {
      return waitedTooLong('a slot of this token')
    }
    if (leave === 'overflow') {
      const full = `this token holds ${TOKEN_SLOTS} calls and ${TOKEN_QUEUE} wait`
      return refuse(new GatewayRefusal('rate-limited', full), t.retryAfterS)
    }
    try {
      const price = this.priceOf(route)
      let admitted
      for (;;) {
        admitted = await this.budgets.reserve({
          row,
          providerId: route.providerId,
          inputChars: prepared.inputChars,
          requestedOutput: prepared.requestedOutput,
          modelMaxOutput,
          prices: price,
          attempt: tokenScope(token),
          thinkingBudget: prepared.thinkingBudget,
        })
        if (!(admitted instanceof BudgetWait)) break
        try {
          await this.slots.released(key, wait)
        } catch {
          return waitedTooLong('room in the attempt budget')
        }
      }
      if (admitted instanceof GatewayRefusal) return refuse(admitted)

      const r = await this.sendUpstream(wire, entry, prepared, admitted, {
        wait,
        gone,
        queuedAt,
        res,
      })
      if (!r.sent) {
        this.track(this.budgets.release(admitted.admission))
        return waitedTooLong('the upstream gate')
      }
      const blocked = upstreamBlockOf(r.status)
      if (blocked) this.block(route.providerId, blocked)
      const usage = settleUsage(r.usage, r.contentChars, {
        inputChars: prepared.inputChars,
        estimate: r.outcome === 'ok' || r.contentChars > 0,
        billing: route.billing,
        price,
      })
      const detail = [
        blocked && `forwarded max_tokens ${admitted.forwardMaxTokens ?? 'none'}`,
        r.detail,
        prepared.removed.length > 0 && `removed ${prepared.removed.join(', ')}`,
      ]
        .filter(Boolean)
        .join('; ')
      // Counters move synchronously inside settle, before `leave()` wakes the next waiter.
      this.track(
        this.budgets.settle(admitted.admission, {
          ...usage,
          outcome: r.outcome,
          reason: r.outcome === 'ok' ? undefined : r.reason,
          detail: detail || undefined,
          attempts: 1,
          waitMs: r.waitMs,
          durationMs: r.durationMs,
          firstOutputMs: r.firstOutputMs,
        }),
      )
    } finally {
      leave()
    }
  }

  /** The upstream send of an admitted pass-through call; the admission is released if it throws. */
  private async sendUpstream(
    wire: PassthroughWire,
    entry: PassthroughEntry,
    prepared: Exclude<ReturnType<typeof preparePassthrough>, GatewayRefusal>,
    admitted: { admission: Admission; forwardMaxTokens: number | undefined },
    io: { wait: AbortSignal; gone: AbortController; queuedAt: number; res: ServerResponse },
  ) {
    const { token, route, row } = entry
    const base = stripTrailingSlashes(
      route.baseUrl || (wire === 'openai' ? OPENAI_DEFAULT_BASE : ANTHROPIC_DEFAULT_BASE),
    )
    const path = wire === 'openai' ? '/chat/completions' : '/v1/messages'
    this.inFlight[row.callerKind]++
    try {
      return await sendPassthrough(
        admitted.admission,
        {
          wire,
          url: `${base}${path}${prepared.query}`,
          headers: prepared.headers,
          body: prepared.withMaxTokens(admitted.forwardMaxTokens),
          callClass: entry.callClass,
          gate: gateFor(originOf(base, route.providerId)),
          queuedAt: io.queuedAt,
          waitSignal: io.wait,
          clientSignal: io.gone.signal,
          idleMs: declOf(entry.ctx.purpose)?.idleMs ?? DEFAULT_IDLE_MS,
          firstOutputMs: DEFAULT_FIRST_OUTPUT_MS,
          secrets: this.keys().map((k) => k.value),
          alive: this.aliveOf(token),
          recheckMs: this.timings.recheckMs,
        },
        io.res,
      )
    } catch (err) {
      this.track(this.budgets.release(admitted.admission))
      throw err
    } finally {
      this.inFlight[row.callerKind]--
    }
  }

  /** Signature and `exp`, then the liveness of what the token was minted for. */
  private async verified(token: string): Promise<TokenPayload | null> {
    const p = verifyToken(this.deps.tokenSecret, token, this.now())
    if (!p) return null
    if (p.k === 'internal') return p.s !== undefined && this.spawns.has(p.s) ? p : null
    if (p.k === 'attempt') return p.a !== undefined && (await this.attemptLive(p.a)) ? p : null
    if (p.k === 'host') return p.h !== undefined && this.hostLive(p.h) ? p : null
    if (p.k === 'run') return p.u !== undefined && this.runLive(p.u) ? p : null
    return p
  }

  /** Fails closed: no bound port, a throwing port or anything but `true` is not live. */
  private hostLive(host: string): boolean {
    try {
      return this.hostLiveness?.isLive(host) === true
    } catch {
      return false
    }
  }

  /** Fails closed like `hostLive`: no bound port, a throwing port or anything but `true`. */
  private runLive(runId: string): boolean {
    try {
      return this.runLiveness?.isLive(runId) === true
    } catch {
      return false
    }
  }

  /** The running stream's re-check of what the token was minted for; none for other kinds. */
  private aliveOf(token: TokenPayload): (() => Promise<boolean>) | undefined {
    const { a, h, u } = token
    if (token.k === 'attempt' && a !== undefined) return () => this.stillLive(a)
    if (token.k === 'host' && h !== undefined) return () => Promise.resolve(this.hostLive(h))
    if (token.k === 'run' && u !== undefined) return () => Promise.resolve(this.runLive(u))
    return undefined
  }

  /**
   * The running stream's re-check (P§3.7): a fresh read that also refreshes the cache. A failed
   * read keeps the stream (the next re-check reads again); requests still fail closed above.
   */
  private async stillLive(attemptId: number): Promise<boolean> {
    const live = await this.liveness?.isLive(attemptId).catch(() => null)
    if (live === null || live === undefined) return true
    this.liveCache.set(attemptId, { live, at: this.now() })
    return live
  }

  private async attemptLive(attemptId: number): Promise<boolean> {
    if (!this.liveness) return false
    const now = this.now()
    const hit = this.liveCache.get(attemptId)
    if (hit && now - hit.at < LIVENESS_CACHE_MS) return hit.live
    // Fail closed on a failed read, uncached, so the next request reads again.
    const live = await this.liveness.isLive(attemptId).catch(() => null)
    if (live === null) return false
    if (this.liveCache.size >= 4096) this.liveCache.clear()
    this.liveCache.set(attemptId, { live, at: now })
    return live
  }

  /** One warn line per minute at most; never the token (I-19). */
  private countInvalidToken(): void {
    const n = ++this.invalidTokens[this.rollInvalidTokens()]
    if (n === 1) {
      this.log.warn('request(s) without a valid gateway token (counted on the state strip)')
    }
  }

  private invalidTokensLastHour(): number {
    this.rollInvalidTokens()
    return this.invalidTokens.reduce((a, b) => a + b, 0)
  }

  /** Clears the minutes passed since the last count; returns this minute's slot. */
  private rollInvalidTokens(): number {
    const minute = Math.floor(this.now() / MINUTE_MS)
    for (let m = Math.max(this.invalidMinute + 1, minute - 59); m <= minute; m++) {
      this.invalidTokens[m % 60] = 0
    }
    this.invalidMinute = Math.max(this.invalidMinute, minute)
    return minute % 60
  }

  /**
   * The attempt's Pod credentials (P§3.3): an author token when the launch has agent purposes, a
   * reviewer token (`inner-review`, `reviewMaxTokens`) when it runs a Pod-side inner panel. Both
   * expire with the artifact token and die earlier with the attempt (liveness). An author routed to
   * a claude CLI login gets that login's subscription instead of an author token.
   */
  grantAttempt(grant: AttemptGrant, podBaseUrl: string): PodModelAccess {
    if (!this.liveness) {
      throw new GatewayRefusal('liveness-unbound', 'no attempt-liveness port is registered')
    }
    const secret = this.podTokenSecret()
    const base = {
      k: 'attempt' as const,
      a: grant.attemptId,
      t: grant.ticketId,
      j: grant.jobRunId,
      exp: this.now() + grant.ttlMs,
    }
    const author = grant.purposes[0]
    return {
      ...this.podAccess(secret, base, grant.purposes, grant.maxTokens, podBaseUrl),
      ...(grant.reviewer
        ? {
            reviewToken: mintToken(secret, {
              ...base,
              p: ['inner-review'],
              m: REVIEW_MAX_TOKENS,
              r: 'review',
              // Replay names no author purpose: its author makes no model call (P§3.4).
              ap: author,
            }),
          }
        : {}),
    }
  }

  /**
   * A documentation run's Pod credentials: an attempt author's access with the run as the subject
   * (k 'run', `u`), metered under `run:<id>` with `maxTokens`, plus the run-route token, which names
   * the run and no purpose, so the pass-through refuses it every model call. Both expire at `exp`
   * and die earlier with the run (RunLiveness). Never logs a token.
   */
  grantRun(grant: RunGrant, podBaseUrl: string): PodModelAccess & { runToken: string } {
    if (!this.runLiveness) {
      throw new GatewayRefusal('liveness-unbound', 'no run-liveness port is bound')
    }
    const secret = this.podTokenSecret()
    if (!grant.runId) throw new Error('a run grant needs a run id')
    const exp = this.now() + grant.ttlMs
    const base = { k: 'run' as const, u: grant.runId, t: grant.ticketId, exp }
    return {
      ...this.podAccess(secret, base, grant.purposes, grant.maxTokens, podBaseUrl),
      runToken: mintToken(secret, { k: 'run', u: grant.runId, p: [], exp }),
    }
  }

  private podTokenSecret(): Buffer {
    const secret = this.deps.tokenSecret
    if (!secret) {
      throw new GatewayRefusal('gateway-secret-missing', 'CONNECTOR_SECRET_KEY is not set')
    }
    return secret
  }

  /**
   * The author's access of a Pod and its two base URLs: the login's subscription when the first
   * purpose is routed to a claude CLI login, else an author token over `purposes` with `m`, else
   * (no purpose) none.
   */
  private podAccess(
    secret: Buffer,
    base: Omit<TokenPayload, 'p' | 'm' | 'r'>,
    purposes: readonly PurposeId[],
    maxTokens: number | undefined,
    podBaseUrl: string,
  ): PodModelAccess {
    const author = purposes[0]
    const subscription = author === undefined ? undefined : this.subscriptionOf(author)
    const pod = stripTrailingSlashes(podBaseUrl)
    const authorAccess = () => {
      if (subscription !== undefined) return { subscription }
      if (author === undefined) return {}
      return { token: mintToken(secret, { ...base, p: [...purposes], m: maxTokens, r: 'author' }) }
    }
    return {
      ...authorAccess(),
      openaiBaseUrl: `${pod}/api/ai/v1`,
      anthropicBaseUrl: `${pod}/api/ai`,
    }
  }

  /**
   * The session host's one credential: a host token over `purposes`, live until `exp` and while the
   * host liveness port reports `host`. No `m`: the host meters each attempt's tokens itself. The
   * reviewer stays on per-attempt tokens (`grantAttempt`). Never logs the token.
   */
  grantHost(
    host: string,
    purposes: PurposeId[],
    ttlMs: number,
    podBaseUrl: string,
  ): { token: string; anthropicBaseUrl: string } {
    if (!this.hostLiveness) {
      throw new GatewayRefusal('liveness-unbound', 'no host-liveness port is bound')
    }
    const secret = this.deps.tokenSecret
    if (!secret) {
      throw new GatewayRefusal('gateway-secret-missing', 'CONNECTOR_SECRET_KEY is not set')
    }
    if (!host) throw new Error('a host token needs a host name')
    // It names no author purpose (`ap`): a reviewer call on it would skip the independence check.
    const reviewer = purposes.find((p) =>
      INDEPENDENCE_PAIRS.some((pair) => pair.reviewer.some(inScopeOf(p))),
    )
    if (reviewer !== undefined) {
      throw new Error(`a host token cannot carry the reviewer purpose ${reviewer}`)
    }
    return {
      token: mintToken(secret, { k: 'host', h: host, p: [...purposes], exp: this.now() + ttlMs }),
      anthropicBaseUrl: `${stripTrailingSlashes(podBaseUrl)}/api/ai`,
    }
  }

  /**
   * The subscription a purpose routed to a claude CLI login runs on in the Pod (A-57 reversed,
   * 2026-10-30); undefined on any other route, a refused one included (the launch check names
   * that). The Pod has no login of its own: the token is the login provider's credential, else the
   * backend's own login token, the one a host claude on this route gets too (LOGIN_CLI_ENV).
   */
  // ponytail: the author's calls book no ledger row and no budget; the Pod's token meter enforces
  // `maxTokens`. Book them through `admitCli` if subscription spend has to show on the Usage tab.
  private subscriptionOf(purpose: string): PodModelAccess['subscription'] {
    const route = this.routeOf({ purpose })
    if (route instanceof GatewayRefusal || route.wire !== 'cli') return undefined
    const oauthToken =
      this.credentialOf(route.providerId) ?? (process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined)
    if (!oauthToken) {
      throw new GatewayRefusal(
        'credential-missing',
        `provider ${route.providerId} holds no subscription token and the backend has no ` +
          'CLAUDE_CODE_OAUTH_TOKEN; set the one `claude setup-token` prints as either',
      )
    }
    return { oauthToken, model: route.modelId }
  }

  /**
   * The same attempt token with a new `exp`, for a Pod started again after its Job was taken back
   * for capacity (Review Focus 3). Checks the signature only (time zero passes every `exp`); a
   * token that is not a valid attempt token gets null. Liveness is checked on every use as before.
   */
  renewAttemptToken(token: string, exp: number): string | null {
    const secret = this.deps.tokenSecret
    const p = verifyToken(secret, token, 0)
    if (!secret || p?.k !== 'attempt') return null
    return mintToken(secret, { ...p, exp })
  }

  /**
   * The SDK client on the loopback pass-through (P§3.1). Each request gets its own internal token:
   * one purpose, the ctx fields, `exp` = the SDK deadline + 5 min, and a spawn id that is live only
   * until that request's response ends. `model` is the purpose; the pass-through resolves the route
   * per request, so a route change reaches a client already handed out.
   */
  anthropic(ctx: CallContext): { readonly client: Anthropic; readonly model: string } {
    const secret = this.deps.tokenSecret
    if (!secret) {
      throw new GatewayRefusal('gateway-secret-missing', 'CONNECTOR_SECRET_KEY is not set')
    }
    if (!this.deps.loopbackBase) throw new Error('no loopback base URL is configured')
    const base = this.deps.loopbackBase()
    const ttl = ANTHROPIC_CALL_TIMEOUT_MS + INTERNAL_TOKEN_GRACE_MS
    const grant = () => this.spawnToken(secret, ctx, 'backend', ttl)
    return { client: loopbackClient(base, grant), model: ctx.purpose }
  }

  /**
   * The whole env of one host-spawned CLI (P§3.3, R-08, R-72). On a route the gateway serves: the
   * allowlist, the loopback pass-through and an internal token for this spawn (`m` = the purpose's
   * `spawnMaxTokens`, `exp` = `ttlMs` + 5 min), with the purpose as every model name the CLI can send.
   * The caller calls `end()` when the child has exited; the token is dead from then on. On a login-CLI
   * route: the allowlist and the forward proxy, the CLI's own login and the route's model.
   */
  cliEnv(
    ctx: CallContext,
    cli: 'claude' | 'opencode',
    ttlMs: number,
  ): { env: Record<string, string>; model: string; end(): void } {
    const route = this.routeOf(ctx)
    if (route instanceof GatewayRefusal) throw route
    if (route.wire === 'cli' && cli === 'claude') {
      const env = hostCliEnv([...HOST_CLI_ENV, ...PROXY_ENV, ...LOGIN_CLI_ENV])
      return { env, model: route.modelId, end: () => undefined }
    }
    const wire = cli === 'claude' ? 'anthropic' : 'openai'
    if (route.wire !== wire) {
      const why = `${cli} speaks ${wire}; the route of ${ctx.purpose} is ${route.wire}`
      throw new GatewayRefusal('wire-mismatch', why)
    }
    const secret = this.deps.tokenSecret
    if (!secret) {
      throw new GatewayRefusal('gateway-secret-missing', 'CONNECTOR_SECRET_KEY is not set')
    }
    if (!this.deps.loopbackBase) throw new Error('no loopback base URL is configured')
    const base = this.deps.loopbackBase()
    const m = declOf(ctx.purpose)?.spawnMaxTokens ?? SPAWN_MAX_TOKENS_DEFAULT
    // F2: the CLI's user config could name another upstream or key (claude's settings.json `env` /
    // `apiKeyHelper`, opencode's global and ~/.opencode config). A fresh 0700 dir per spawn, gone
    // with the token, replaces it. Verified against claude 2.1.312 and opencode 1.18.11.
    const configDir = mkdtempSync(join(tmpdir(), 'aiw-cli-'))
    const { token, end } = this.spawnToken(
      secret,
      ctx,
      'host-cli',
      ttlMs + INTERNAL_TOKEN_GRACE_MS,
      m,
      () => rmSync(configDir, { recursive: true, force: true }),
    )
    const env = hostCliEnv(HOST_CLI_ENV)
    if (cli === 'claude') {
      // `--model` covers the main loop only; the aliases and the CLI's background calls use the pins.
      const model = ctx.purpose
      return {
        env: {
          ...env,
          // claude reads settings.json and .claude.json there instead of ~/.claude; HOME stays. The
          // project and local settings in the cwd are off by the spawner's `--setting-sources ''`
          // (claudeArgs, the only arg builder of a gateway spawn; verified with 2.1.312).
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: base,
          ANTHROPIC_API_KEY: token,
          ANTHROPIC_MODEL: model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        },
        model,
        end,
      }
    }
    // opencode's inline config, the shape the Pod adapter writes (harness/cli/opencode.adapter.ts).
    const config = {
      provider: {
        [GATEWAY_PROVIDER]: {
          npm: '@ai-sdk/openai-compatible',
          name: GATEWAY_PROVIDER,
          options: { baseURL: `${base}/v1`, apiKey: token, timeout: ttlMs },
          models: { [ctx.purpose]: {} },
        },
      },
      enabled_providers: [GATEWAY_PROVIDER],
      small_model: `${GATEWAY_PROVIDER}/${ctx.purpose}`,
    }
    return {
      // opencode reads ~/.opencode via the home dir whatever XDG_CONFIG_HOME or OPENCODE_CONFIG_DIR
      // say, so only a fresh HOME cuts it (and with it ~/.config/opencode and the auth store); the
      // flag drops opencode.json and .opencode/ in the cwd and up from it.
      env: {
        ...env,
        HOME: configDir,
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      },
      model: `${GATEWAY_PROVIDER}/${ctx.purpose}`,
      end,
    }
  }

  /**
   * Admission of one call on a login-CLI route (no gateway in between, P§3.7): drain, instance and
   * route checks and the account budget now, one `host-cli` row settled at `release` with the usage
   * the CLI reported (none: booked at zero, the row still counts the call). The spawner holds the
   * `cli` gate itself (claude-cli-process.ts), so none is taken here. `release` is idempotent.
   */
  async admitCli(
    ctx: CallContext,
  ): Promise<{ release(usage: ChatUsage | null, costUsd?: number): Promise<void> }> {
    const rowOf = (route?: ResolvedRoute): CallRow => ({
      ...this.row(ctx, route),
      callerKind: 'host-cli',
      callerRef: ctx.ref ?? 'host-cli',
    })
    const route = await this.routeOrThrow(ctx, rowOf)
    const row = rowOf(route)
    if (route.wire !== 'cli') {
      const why = `${ctx.purpose} is routed to ${route.wire}, not to a login CLI`
      throw await this.booked(row, new GatewayRefusal('wire-mismatch', why))
    }
    const price = this.priceOf(route)
    const admitted = await this.budgets.reserve({
      row,
      providerId: route.providerId,
      inputChars: 0,
      requestedOutput: undefined,
      modelMaxOutput: this.providerMap
        .get(route.providerId)
        ?.models.find((m) => m.modelId === route.modelId)?.maxOutputTokens,
      prices: price,
    })
    if (admitted instanceof GatewayRefusal) {
      if (admitted.code === 'ledger-unavailable') throw admitted
      throw await this.booked(row, admitted)
    }
    const startedAt = this.now()
    this.inFlight['host-cli']++
    let released = false
    return {
      release: async (usage, costUsd) => {
        if (released) return
        released = true
        this.inFlight['host-cli']--
        const tapped =
          usage && isCount(usage.promptTokens) && isCount(usage.completionTokens)
            ? {
                in: usage.promptTokens,
                out: usage.completionTokens,
                cached: isCount(usage.cachedTokens)
                  ? Math.min(usage.cachedTokens, usage.promptTokens)
                  : 0,
                ...(isCount(costUsd) ? { costUsd } : {}),
              }
            : null
        // ponytail: no reported usage books 0 tokens; the CLI's output length is not seen here.
        const settled = settleUsage(tapped, 0, {
          inputChars: 0,
          estimate: false,
          billing: route.billing,
          price,
        })
        await this.budgets.settle(admitted.admission, {
          ...settled,
          outcome: 'ok',
          attempts: 1,
          waitMs: 0,
          durationMs: Math.max(0, this.now() - startedAt),
        })
      },
    }
  }

  /**
   * One internal token (P§3.3) and its spawn id, live until `end()` or, for a holder that never
   * calls it, until the token's `exp` (`lifeMs`). `m` makes the token's budget scope `spawn:<id>`.
   * `onEnd` runs with the revocation, on either path.
   */
  private spawnToken(
    secret: Buffer,
    ctx: CallContext,
    kind: 'backend' | 'host-cli',
    lifeMs: number,
    m?: number,
    onEnd?: () => void,
  ): { token: string; end(): void } {
    const s = this.spawns.add()
    this.spawnCtx.set(s, { ctx, kind })
    const end = (): void => {
      clearTimeout(timer)
      this.spawns.remove(s)
      this.spawnCtx.delete(s)
      if (m !== undefined) this.budgets.forget(`spawn:${s}`)
      onEnd?.()
    }
    const timer = setTimeout(end, lifeMs)
    timer.unref()
    const token = mintToken(secret, {
      k: 'internal',
      p: [ctx.purpose],
      t: ctx.ticketId,
      a: ctx.attemptId,
      j: ctx.jobRunId,
      s,
      ...(m === undefined ? {} : { m }),
      exp: this.now() + lifeMs,
    })
    return { token, end }
  }

  // ---- ModelGatewayAdmin -----------------------------------------------------------------------

  isInstanceHolder(): boolean {
    return this.deps.lock.isHolder()
  }

  async importedAt(): Promise<Date | null> {
    const res = await this.deps.pool.query<{ imported_at: Date | null }>(
      'select imported_at from ai_gateway_setting where id = 1',
    )
    return res.rows[0]?.imported_at ?? null
  }

  /**
   * The env import (design P§3.11): the importer's plan, written in one transaction on the lock
   * holder, never over anything that exists. Each purpose is resolved against what the database will
   * hold afterwards (kept rows included) and compared with its old answer; that report is stored
   * with `imported_at`. The plan's credential values go only into the sealed credential table and
   * the SecretStore; the report, the setting row and the return value carry none.
   */
  async applyImport(plan: EnvImportPlan): Promise<readonly ImportReportEntry[]> {
    if (!this.deps.lock.isHolder()) {
      throw new GatewayRefusal(
        'gateway-instance-busy',
        'the env import runs on the lock holder only',
      )
    }
    const { transaction, credentials } = this.deps
    if (!transaction || !credentials) throw new Error('the env import needs the database')
    await this.reload()
    await this.routes.load()
    const done = await transaction(async (q) => {
      const setting = await q.query<{
        imported_at: Date | null
        import_report: ImportReportEntry[] | null
      }>('select imported_at, import_report from ai_gateway_setting where id = 1 for update')
      if (setting.rows[0]?.imported_at) {
        return { report: setting.rows[0].import_report ?? [], sealed: null }
      }
      const existing = async (sql: string, ids: string[]) =>
        new Set((await q.query<{ id: string }>(sql, [ids])).rows.map((r) => r.id))
      const keptProviders = await existing(
        'select id from ai_provider where id = any($1::text[])',
        plan.providers.map((p) => p.id),
      )
      const keptCredentials = await existing(
        'select provider_id as id from ai_provider_credential where provider_id = any($1::text[])',
        plan.credentials.map((c) => c.providerId),
      )
      const keptRoutes = await existing(
        'select purpose_id as id from ai_purpose_route where purpose_id = any($1::text[])',
        plan.routes.map((r) => r.purposeId),
      )
      const at = new Date(this.now()).toISOString()
      const created: AiProvider[] = plan.providers
        .filter((p) => !keptProviders.has(p.id) && !this.providerMap.has(p.id))
        .map((p) => ({
          ...p,
          location: 'cloud',
          status: 'enabled',
          builtin: false,
          authRef: `aiprovider/${p.id}`,
          tags: ['imported'],
          imported: true,
          updatedAt: at,
          updatedBy: IMPORT_ACTOR,
        }))
      const rowOf = (id: string) => created.find((p) => p.id === id) ?? this.providerMap.get(id)
      const sealed = plan.credentials.flatMap((c) => {
        const p = rowOf(c.providerId)
        return p && !keptCredentials.has(c.providerId) ? [{ ...c, provider: p }] : []
      })
      const newRoutes = plan.routes.filter((r) => !keptRoutes.has(r.purposeId))
      const report = this.importComparison(plan, created, sealed, newRoutes, {
        providers: keptProviders,
        credentials: keptCredentials,
        routes: keptRoutes,
      })

      for (const p of created) {
        await q.query(
          `insert into ai_provider
             (id, display_name, provider_type, base_url, location, status, builtin, auth_ref,
              auth_kind, default_model_id, tags, updated_at, updated_by, billing, tools_supported,
              imported, auth_mode)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           on conflict (id) do nothing`,
          [
            p.id,
            p.displayName,
            p.providerType,
            p.baseUrl ?? null,
            p.location,
            p.status,
            p.builtin,
            p.authRef,
            p.authKind,
            p.defaultModelId ?? null,
            JSON.stringify(p.tags),
            p.updatedAt,
            p.updatedBy,
            p.billing ?? 'paid',
            p.toolsSupported ?? true,
            true,
            p.authMode ?? null,
          ],
        )
        for (const m of p.models) {
          await q.query(
            `insert into ai_provider_model
               (provider_id, model_id, display_name, enabled, context_window, max_output_tokens, tags)
             values ($1,$2,$3,$4,null,null,'[]')`,
            [p.id, m.modelId, m.displayName, m.enabled],
          )
        }
      }
      for (const c of sealed) {
        await credentials.save(
          c.providerId,
          c.provider.authRef,
          { kind: c.provider.authKind, value: c.value },
          q,
        )
      }
      for (const r of newRoutes) {
        await q.query(
          `insert into ai_purpose_route (purpose_id, provider_id, model_id, imported, updated_at, updated_by)
           values ($1, $2, $3, true, $4, $5)
           on conflict (purpose_id) do nothing`,
          [r.purposeId, r.providerId, r.modelId, at, IMPORT_ACTOR],
        )
      }
      // A new row keeps the column default verification_mode = true (E4-1-6); an existing one keeps its value.
      await q.query(
        `insert into ai_gateway_setting (id, imported_at, import_report, updated_at, updated_by)
         values (1, $1, $2::jsonb, $1, $3)
         on conflict (id) do update set imported_at = excluded.imported_at,
           import_report = excluded.import_report, updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        [at, JSON.stringify(report), IMPORT_ACTOR],
      )
      return { report, sealed }
    })
    if (!done.sealed) return done.report
    for (const c of done.sealed) {
      this.deps.secrets.provide(c.provider.authRef, { kind: c.provider.authKind, value: c.value })
    }
    await this.reload()
    await this.routes.load()
    return done.report
  }

  /** Each purpose resolved over the state after the import, against its old answer (P-8). */
  private importComparison(
    plan: EnvImportPlan,
    created: readonly AiProvider[],
    sealed: readonly { providerId: string }[],
    newRoutes: EnvImportPlan['routes'],
    kept: { providers: Set<string>; credentials: Set<string>; routes: Set<string> },
  ): ImportReportEntry[] {
    const providers = new Map(this.providerMap)
    for (const p of created) providers.set(p.id, p)
    const routes = new Map(this.routes.all().map((r) => [r.purposeId, r]))
    for (const r of newRoutes) {
      routes.set(r.purposeId, {
        ...r,
        prevProviderId: null,
        prevModelId: null,
        imported: true,
      })
    }
    const sealedIds = new Set(sealed.map((c) => c.providerId))
    const deps: ResolveDeps = {
      providers: { get: (id) => providers.get(id) },
      hasCredential: (id) => sealedIds.has(id) || this.credentialOf(id) !== undefined,
      routes: { get: (id) => routes.get(id) },
    }
    const resolved = new Map(
      plan.report.map((e) => [e.purposeId, resolve({ purpose: e.purposeId }, deps)]),
    )
    const entries: ImportReportEntry[] = plan.report.map((e) =>
      this.comparisonEntry(e, resolved, kept.routes),
    )
    const credentialNote = (id: string) => {
      if (kept.credentials.has(id)) return 'credential kept-existing'
      return sealedIds.has(id) ? 'credential sealed' : undefined
    }
    for (const p of plan.providers) {
      const row = providers.get(p.id) ?? p
      const descriptors =
        row.authMode === 'cli-login' ? [] : row.models.map((m) => descriptorIdFor(p.id, m.modelId))
      entries.push({
        purposeId: `provider:${p.id}`,
        oldAnswer: 'env',
        ...noteOf([
          kept.providers.has(p.id) || this.providerMap.has(p.id) ? 'kept-existing' : 'created',
          credentialNote(p.id),
          descriptors.length ? `catalog: ${descriptors.join(', ')}` : undefined,
        ]),
      })
    }
    for (const c of plan.credentials) {
      if (plan.providers.some((p) => p.id === c.providerId)) continue
      entries.push({
        purposeId: `provider:${c.providerId}`,
        oldAnswer: 'env',
        ...noteOf([credentialNote(c.providerId) ?? 'credential skipped: no such provider']),
      })
    }
    return entries
  }

  /** One purpose's old answer against its resolution after the import. */
  private comparisonEntry(
    e: EnvImportPlan['report'][number],
    resolved: Map<string, ResolvedRoute | GatewayRefusal>,
    keptRoutes: Set<string>,
  ): ImportReportEntry {
    const r = resolved.get(e.purposeId)!
    const old = e.old
    const notes = [e.note, keptRoutes.has(e.purposeId) ? 'kept-existing' : undefined]
    let route: string
    let equal: boolean
    if (r instanceof GatewayRefusal) {
      route = `refused: ${r.code}`
      equal = old === null
      notes.push(
        old === null ? `refused before, refused now (${r.code})` : `refused now: ${r.message}`,
      )
    } else {
      route = r.viaGroup ? `${r.model} (group ${r.viaGroup})` : r.model
      equal = old !== null && old.providerId === r.providerId && old.model === r.modelId
      if (old === null) {
        notes.push(
          r.viaGroup
            ? 'served now through the group route, none before'
            : 'served now, none before',
        )
      }
      notes.push(this.independenceNote(e.purposeId, r, resolved))
    }
    const origin = old?.baseUrlOrigin ? ` @ ${old.baseUrlOrigin}` : ''
    return {
      purposeId: e.purposeId,
      oldAnswer: old ? `${old.providerId}/${old.model}${origin}` : 'none',
      route,
      equal,
      ...noteOf(notes),
    }
  }

  /** The import never refuses for independence; a reviewer on its author's model is noted (P§3.11). */
  private independenceNote(
    purposeId: string,
    route: ResolvedRoute,
    resolved: Map<string, ResolvedRoute | GatewayRefusal>,
  ): string | undefined {
    const pair = INDEPENDENCE_PAIRS.find((p) => p.reviewer.includes(purposeId))
    if (!pair) return undefined
    const authorOf = (id: string) =>
      pair.author.startsWith('group:')
        ? `group:${declOf(id)?.group}` === pair.author
        : id === pair.author || id.startsWith(`${pair.author}:`)
    for (const [id, r] of resolved) {
      if (authorOf(id) && !(r instanceof GatewayRefusal) && r.upstream === route.upstream) {
        return `shares ${route.model} with its author ${id}: refused per call as not-independent`
      }
    }
    return undefined
  }

  // ---- the page (Task 2.13): reads for the Routes / Usage tabs and the writes behind them ----------
  // The controller authenticates, audits and maps refusals to HTTP; these only read and write state.

  async routeTable(): Promise<GatewayRouteView[]> {
    const report = await this.importReport().catch(() => ({ entries: [] as ImportReportEntry[] }))
    const envRoute = new Map(report.entries.map((e) => [e.purposeId as string, e.route]))
    const groups = [...new Set(PURPOSES.flatMap((p) => (p.group ? [p.group] : [])))]
    const purposeRows = PURPOSES.filter((p) => p.id !== 'provider-test') // pinned, never routed
      .map((p) => this.purposeRow(p, envRoute.get(p.id)))
    const plain = [
      this.plainRow('*', 'default', 'ai.route.default'),
      ...groups.map((g) => this.plainRow(`group:${g}`, 'group', `ai.group.${g}`, g)),
    ]
    return [...plain.map((row) => withMembers(row, purposeRows)), ...purposeRows]
  }

  async putRoute(id: string, providerId: string, modelId: string, by: string) {
    const before = this.routes.get(id) ?? null
    return { before, after: await this.routes.put(id, providerId, modelId, by) }
  }

  async undoRoute(id: string, by: string) {
    const before = this.routes.get(id) ?? null
    return { before, after: await this.routes.undo(id, by) }
  }

  async clearRoute(id: string, by: string): Promise<{ before: RouteRow | null }> {
    const before = this.routes.get(id) ?? null
    await this.routes.clear(id, by)
    return { before }
  }

  async putGroup(group: string, providerId: string, modelId: string, by: string) {
    const before = this.routes.get(`group:${group}`) ?? null
    const { kept } = await this.routes.putGroup(group, providerId, modelId, by)
    return { before, after: this.routes.get(`group:${group}`) ?? null, kept }
  }

  /** What a restart would cut, from process memory only (no database read, so a DB blip cannot hide it). */
  async readiness() {
    const running = this.liveness ? await this.liveness.running().catch(() => null) : null
    const c = this.inFlightCounts()
    return {
      inFlight: {
        backend: c.backend,
        attempt: c.attempt,
        hostCli: c['host-cli'],
        client: c.client,
        host: c.host,
        run: c.run,
      },
      runningAttempts: running,
      gateway: this.deps.lock.isHolder() ? ('holder' as const) : ('secondary' as const),
    }
  }

  async state(): Promise<GatewayStateView> {
    const providers = [...this.providerMap.values()]
    const now = this.now()
    const d = new Date(now)
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate())
    const facts = await this.deps.pool
      .query<{ unassigned: string[] | null; unpriced: string | number | null }>(
        `select
           (select array_agg(distinct purpose) from ai_call
             where reason = 'purpose-unassigned' and started_at > now() - interval '7 days') as unassigned,
           (select count(*) from ai_call
             where started_at >= $1 and billing = 'paid' and cost_usd is null
               and outcome not in ('in-flight', 'refused') and coalesce(tokens_counted, 0) > 0) as unpriced`,
        [midnight],
      )
      .then((r) => r.rows[0])
      .catch(() => undefined)
    const lock = await this.deps.lock.holder().catch(() => null)
    const running = this.liveness ? await this.liveness.running().catch(() => null) : null
    const inFlight = this.inFlightCounts()
    const budgets: GatewayBudgetView[] = this.budgets
      .snapshot()
      .filter((b) => b.scope !== 'attempt')
    const bridge = process.env.MODEL_BRIDGE_URL
    return {
      instance: {
        holder: this.deps.lock.isHolder(),
        lock: lock && { ...lock, heartbeatAt: new Date(lock.heartbeatAt).toISOString() },
      },
      shuttingDown: this.draining,
      verification: { mode: this.verification.lock() === 'db', lock: verificationLock() },
      tokenSecretMissing: this.deps.tokenSecret === null,
      invalidTokensLastHour: this.invalidTokensLastHour(),
      unknownBodyFields: unknownBodyFields(),
      importedAt: await this.importedAt()
        .then((t) => (t ? new Date(t).toISOString() : null))
        .catch(() => null),
      blocked: providers
        .filter((p) => p.blockedReason)
        .map((p) => ({ providerId: p.id, reason: p.blockedReason!, at: p.blockedAt })),
      budgets,
      today: {
        spentUsd: budgets.find((b) => b.key === `day:${dayOf(now)}`)?.spentUsd ?? 0,
        // ponytail: incomplete = any paid row today booked without a cost; a facts read failure
        // reports complete, the next 5 s refresh retries.
        incomplete: Number(facts?.unpriced ?? 0) > 0,
      },
      unassignedUsed: facts?.unassigned ?? [],
      unpricedPaidRoutes: this.routes
        .all()
        .filter((r) => {
          const p = this.providerMap.get(r.providerId)
          return p && p.billing !== 'free' && !this.prices.has(`${r.providerId}\0${r.modelId}`)
        })
        .map((r) => ({ routeId: r.purposeId, providerId: r.providerId, modelId: r.modelId })),
      cloudMarkedFree: providers
        .filter((p) => p.billing === 'free' && !isVerificationSafe(this.structural(p), bridge))
        .map((p) => p.id),
      envRoutedPurposes: PURPOSES.filter((p) => p.envRoutedUntilSlice2).length,
      unwrittenRefusals: this.ledger.ring().filter((e) => !e.written).length,
      readiness: {
        inFlight,
        runningAttempts: running,
        ready: running === 0 && Object.values(inFlight).every((n) => n === 0),
      },
    }
  }

  /** Newest first: ledger rows (optionally of one outcome), then refusals only the ring holds. */
  async calls(outcome: string | undefined, limit: number): Promise<GatewayCallView[]> {
    const res = await this.deps.pool.query<{
      started_at: Date
      purpose: string
      caller_kind: string
      caller_ref: string
      ticket_id: string | null
      attempt_id: string | null
      provider_id: string | null
      model_id: string | null
      outcome: string
      reason: string | null
      detail: string | null
    }>(
      `select started_at, purpose, caller_kind, caller_ref, ticket_id, attempt_id, provider_id,
              model_id, outcome, reason, detail
         from ai_call where ($1::text is null or outcome = $1)
        order by started_at desc limit $2`,
      [outcome ?? null, limit],
    )
    const ring = this.ledger
      .ring()
      .filter((e: RefusalEntry) => !e.written && (outcome === undefined || outcome === 'refused'))
      .map(
        (e): GatewayCallView => ({
          at: e.at,
          purpose: e.purpose,
          callerKind: e.callerKind,
          callerRef: e.callerRef,
          outcome: 'refused',
          reason: e.code,
          detail: e.detail ?? null,
          written: false,
        }),
      )
    const rows = res.rows.map(
      (r): GatewayCallView => ({
        at: new Date(r.started_at).toISOString(),
        purpose: r.purpose,
        callerKind: r.caller_kind,
        callerRef: r.caller_ref,
        ticketId: r.ticket_id,
        attemptId: r.attempt_id === null ? null : Number(r.attempt_id),
        providerId: r.provider_id,
        modelId: r.model_id,
        outcome: r.outcome,
        reason: r.reason,
        detail: r.detail,
        written: true,
      }),
    )
    return [...ring, ...rows].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit)
  }

  async importReport(): Promise<{ importedAt: string | null; entries: ImportReportEntry[] }> {
    const res = await this.deps.pool.query<{
      imported_at: Date | null
      import_report: ImportReportEntry[] | null
    }>('select imported_at, import_report from ai_gateway_setting where id = 1')
    const row = res.rows[0]
    return {
      importedAt: row?.imported_at ? new Date(row.imported_at).toISOString() : null,
      entries: Array.isArray(row?.import_report) ? row.import_report : [],
    }
  }

  async setVerificationMode(on: boolean, by: string): Promise<{ before: boolean }> {
    const before = await this.readVerificationMode().catch(() => true)
    await this.deps.pool.query(
      `insert into ai_gateway_setting (id, verification_mode, updated_at, updated_by)
       values (1, $1, now(), $2)
       on conflict (id) do update set verification_mode = excluded.verification_mode,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [on, by],
    )
    await this.verification.refresh()
    return { before }
  }

  takeOverLock(by: string): ReturnType<GatewayLock['takeOver']> {
    return this.deps.lock.takeOver(by)
  }

  async priceList(providerId: string): Promise<GatewayModelPrice[]> {
    const res = await this.deps.pool.query<{
      model_id: string
      price_in_per_m: string | null
      price_out_per_m: string | null
      price_cached_per_m: string | null
    }>(
      `select model_id, price_in_per_m, price_out_per_m, price_cached_per_m
         from ai_model_price where provider_id = $1 order by model_id`,
      [providerId],
    )
    return res.rows.map((r) => ({
      modelId: r.model_id,
      inPerM: Number(r.price_in_per_m ?? 0),
      outPerM: Number(r.price_out_per_m ?? 0),
      ...(r.price_cached_per_m !== null ? { cachedPerM: Number(r.price_cached_per_m) } : {}),
    }))
  }

  /** Replaces the provider's prices in one statement; models left out lose theirs. */
  async setPrices(providerId: string, models: readonly GatewayModelPrice[]): Promise<void> {
    await this.deps.pool.query(
      `with gone as (
         delete from ai_model_price where provider_id = $1 and not (model_id = any($2::text[]))
       )
       insert into ai_model_price (provider_id, model_id, price_in_per_m, price_out_per_m, price_cached_per_m)
       select $1, t.m, t.i, t.o, t.c
         from unnest($2::text[], $3::numeric[], $4::numeric[], $5::numeric[]) as t(m, i, o, c)
       on conflict (provider_id, model_id) do update set
         price_in_per_m = excluded.price_in_per_m, price_out_per_m = excluded.price_out_per_m,
         price_cached_per_m = excluded.price_cached_per_m`,
      [
        providerId,
        models.map((m) => m.modelId),
        models.map((m) => m.inPerM),
        models.map((m) => m.outPerM),
        models.map((m) => m.cachedPerM ?? null),
      ],
    )
    await this.reload()
  }

  /** Account spend re-read from the ledger, after a provider's `budget_since` moved. */
  reseedBudgets(): Promise<void> {
    return this.budgets.seed()
  }

  private plainRow(
    id: string,
    kind: 'default' | 'group',
    labelKey: string,
    group?: string,
  ): GatewayRouteView {
    const own = this.routes.get(id) ?? null
    const fallback = id === '*' ? undefined : this.routes.get('*')
    const served = own ?? fallback
    return {
      id,
      kind,
      labelKey,
      ...(group ? { group } : {}),
      readOnly: false,
      own: own && ownOf(own),
      inheritedFrom: !own && served ? '*' : null,
      route: served ? { providerId: served.providerId, modelId: served.modelId } : null,
      state: served ? 'ok' : 'not configured',
    }
  }

  private purposeRow(p: PurposeDecl, envRoute: string | undefined): GatewayRouteView {
    const base = {
      id: p.id,
      kind: 'purpose' as const,
      labelKey: p.labelKey,
      ...(p.group ? { group: p.group } : {}),
      wire: p.wire,
      tools: p.tools,
    }
    if (p.envRoutedUntilSlice2) {
      return {
        ...base,
        readOnly: true,
        own: null,
        inheritedFrom: null,
        route: null,
        state: 'routed by environment',
        ...(envRoute ? { envRoute } : {}),
      }
    }
    const servedBy = purposeChain(p.id).find((c) => this.routes.get(c))
    const served = servedBy ? this.routes.get(servedBy) : undefined
    const own = this.routes.get(p.id) ?? null
    const resolved = served ? this.routeOf({ purpose: p.id }) : null
    return {
      ...base,
      readOnly: false,
      own: own && ownOf(own),
      inheritedFrom: servedBy && servedBy !== p.id ? servedBy : null,
      route: served ? { providerId: served.providerId, modelId: served.modelId } : null,
      state: purposeStateOf(resolved),
      ...(resolved instanceof GatewayRefusal ? { detail: resolved.message } : {}),
    }
  }

  private structural(p: AiProvider): { baseUrl: string; proxyUrl?: string } {
    const base =
      p.baseUrl || (p.providerType === 'claude' ? 'https://api.anthropic.com' : OPENAI_DEFAULT_BASE)
    return { baseUrl: base, proxyUrl: p.proxyUrl }
  }

  // ---- the call --------------------------------------------------------------------------------

  private async *call(
    ctx: CallContext,
    input: ChatInput,
    opts: GatewayCallOptions,
    end?: { finishReason: string | null; usage: ChatUsage | null },
  ): AsyncGenerator<string> {
    const decl = declOf(ctx.purpose)
    const route = await this.routeOrThrow(ctx, (r) => this.row(ctx, r))
    const row = this.row(ctx, route)
    if (route.wire === 'anthropic') {
      // Over the loopback pass-through, which admits, gates, sends and books this call (one row).
      let sdk
      try {
        sdk = this.anthropic(ctx)
      } catch (err) {
        throw await this.booked(row, refusalOf(err))
      }
      const idleMs = opts.idleMs ?? decl?.idleMs ?? DEFAULT_IDLE_MS
      const text = anthropicText(sdk.client, sdk.model, idleMs, {
        maxTokens: opts.maxTokens,
        signal: opts.signal,
      })
      try {
        yield* text(input)
      } catch (err) {
        throw refusalOf(err)
      }
      return
    }
    const provider = this.providerMap.get(route.providerId)
    if (!provider || route.wire !== 'openai') {
      // The in-process mock is the agent executor's (via routeOf).
      const refusal = new GatewayRefusal(
        'wire-mismatch',
        `${route.model} (${route.wire}) cannot answer an in-process text call yet`,
      )
      throw await this.booked(row, refusal)
    }
    const price = this.priceOf(route)
    const inputChars = input.system.length + input.userText.length
    const admitted = await this.budgets.reserve({
      row,
      providerId: route.providerId,
      inputChars,
      requestedOutput: opts.maxTokens,
      modelMaxOutput: provider.models.find((m) => m.modelId === route.modelId)?.maxOutputTokens,
      prices: price,
    })
    if (admitted instanceof GatewayRefusal) {
      // The ledger already rang a failed admission INSERT; a second INSERT would fail the same way.
      if (admitted.code === 'ledger-unavailable') throw admitted
      throw await this.booked(row, admitted)
    }
    const facts: CallFacts = { row, route, price, inputChars, forward: admitted.forwardMaxTokens }
    const target: HttpModelRoute = {
      providerId: route.providerId,
      baseUrl: route.baseUrl || OPENAI_DEFAULT_BASE,
      apiModel: route.modelId,
      apiKey: this.credentialOf(route.providerId) ?? '',
    }
    this.inFlight[row.callerKind]++
    try {
      yield* sendChat(
        admitted.admission,
        target,
        input,
        {
          ...opts,
          callClass: decl?.class ?? 'batch',
          maxTokens: admitted.forwardMaxTokens,
          idleMs: opts.idleMs ?? decl?.idleMs,
          ref: opts.ref ?? ctx.ref,
          purpose: ctx.purpose,
          caller: row.callerRef,
        },
        (a, r) => {
          if (end) Object.assign(end, { finishReason: r.finishReason, usage: r.usage })
          return this.settle(a, r, facts)
        },
      )
    } catch (err) {
      throw typedFailure(err)
    }
  }

  /** Counters move now; the ledger write runs on (with its retries) without holding the caller. */
  private async settle(a: Admission, r: SettledCall, c: CallFacts): Promise<void> {
    this.inFlight[c.row.callerKind]--
    const blocked = blockOf(r.error)
    if (blocked) this.block(c.route.providerId, blocked)
    this.track(this.budgets.settle(a, this.settleResult(r, c, blocked)))
  }

  private settleResult(r: SettledCall, c: CallFacts, blocked?: BlockReason): SettleResult {
    const u = r.usage
    const tapped =
      u && isCount(u.promptTokens) && isCount(u.completionTokens)
        ? {
            in: u.promptTokens,
            out: u.completionTokens,
            cached: isCount(u.cachedTokens) ? Math.min(u.cachedTokens, u.promptTokens) : 0,
          }
        : null
    // ponytail: no usage and no output = the upstream answered an error or nothing; booked at 0.
    const { usage, counted, estimated, costUsd, costSource } = settleUsage(tapped, r.outputChars, {
      inputChars: c.inputChars,
      estimate: r.outcome === 'ok' || r.outputChars > 0 || !!r.error?.outputStarted,
      billing: c.route.billing,
      price: c.price,
    })
    const outcome = r.outcome === 'ok' || r.outcome === 'aborted' ? r.outcome : 'error'
    let detail = r.error ? errorMessage(r.error) : undefined
    if (blocked) detail = `forwarded max_tokens ${c.forward ?? 'none'}; ${detail ?? ''}`
    return {
      usage,
      counted,
      estimated,
      costUsd,
      costSource,
      outcome,
      reason: outcome === 'ok' ? undefined : r.outcome,
      detail,
      attempts: r.attempts,
      waitMs: r.waitMs,
      durationMs: r.durationMs,
    }
  }

  /** I-17: blocked in memory at once (the next call is refused), persisted beside it. */
  private block(providerId: string, reason: BlockReason): void {
    const p = this.providerMap.get(providerId)
    if (!p) return
    const at = new Date(this.now()).toISOString()
    p.blockedReason = reason
    p.blockedAt = at
    this.log.warn(`provider ${providerId} blocked: ${reason}`)
    this.blockWrites++
    this.track(
      this.deps.providers
        .setBlocked(providerId, { reason, at })
        .catch((e) =>
          this.log.error(`provider ${providerId}: block not persisted: ${errorMessage(e)}`),
        )
        .finally(() => this.blockWrites--),
    )
  }

  /** The drain and instance gate, then the route; each refusal booked on `rowOf()` and thrown. */
  private async routeOrThrow(
    ctx: CallContext,
    rowOf: (route?: ResolvedRoute) => CallRow,
  ): Promise<ResolvedRoute> {
    const gate = this.gateRefusal()
    if (gate) {
      // In-process form of I-22: the caller handles `upstream-unavailable`, the row says why.
      const thrown =
        gate.code === 'shutting-down'
          ? new GatewayRefusal('upstream-unavailable', gate.message)
          : gate
      throw await this.booked(rowOf(), gate, thrown)
    }
    const route = this.routeOf(ctx)
    if (route instanceof GatewayRefusal) throw await this.booked(rowOf(), route)
    return route
  }

  private gateRefusal(): GatewayRefusal | null {
    if (this.draining) return new GatewayRefusal('shutting-down', 'the backend is shutting down')
    if (!this.deps.lock.isHolder()) {
      return new GatewayRefusal(
        'gateway-instance-busy',
        "another backend holds this schema's gateway lock",
      )
    }
    return null
  }

  private async booked(
    row: CallRow,
    refusal: GatewayRefusal,
    thrown: GatewayRefusal = refusal,
    coalesceKey?: string,
  ): Promise<GatewayRefusal> {
    await this.ledger.refuse(row, refusal.code, refusal.message, coalesceKey)
    return thrown
  }

  private row(ctx: CallContext, route?: ResolvedRoute): CallRow {
    return {
      id: randomUUID(),
      purpose: ctx.purpose,
      callerKind: 'backend',
      callerRef: ctx.ref ?? 'backend',
      ticketId: ctx.ticketId,
      attemptId: ctx.attemptId,
      jobRunId: ctx.jobRunId,
      providerId: route?.providerId,
      modelId: route?.modelId,
      requestedModel: ctx.purpose,
      callClass: declOf(ctx.purpose)?.class ?? 'batch',
      billing: route?.billing ?? 'paid',
      ...(ctx.agent ? { agentId: ctx.agent.id, agentVersion: ctx.agent.version } : {}),
    }
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private priceOf(route: ResolvedRoute): Price | null {
    return this.prices.get(`${route.providerId}\0${route.modelId}`) ?? null
  }

  private credentialOf(providerId: string): string | undefined {
    const p = this.providerMap.get(providerId)
    if (!p || !this.deps.secrets.has(p.authRef)) return undefined
    return this.deps.secrets.resolve(p.authRef).value
  }

  /** Every configured provider key, for the redactor and the key matcher. Never leaves the module. */
  private keys(): { providerId: string; value: string }[] {
    const out: { providerId: string; value: string }[] = []
    for (const id of this.providerMap.keys()) {
      const value = this.credentialOf(id)
      if (value) out.push({ providerId: id, value })
    }
    return out
  }

  private async readVerificationMode(): Promise<boolean> {
    const res = await this.deps.pool.query<{ verification_mode: boolean }>(
      'select verification_mode from ai_gateway_setting where id = 1',
    )
    return res.rows[0]?.verification_mode ?? true
  }

  private async tick(): Promise<void> {
    await this.verification.refresh()
    // A block write still in flight would be read back as unblocked.
    if (this.blockWrites > 0) return
    await this.reload()
  }

  private async retention(): Promise<void> {
    const deleted = await this.ledger.retention()
    if (deleted > 0) this.log.log(`ledger retention: ${deleted} row(s) older than 90 days deleted`)
  }

  private every(ms: number, fn: () => Promise<void>): void {
    const t = setInterval(() => {
      fn().catch((e) => this.log.warn(`gateway timer: ${errorMessage(e)}`))
    }, ms)
    t.unref()
    this.timers.push(t)
  }

  private track(p: Promise<unknown>): void {
    const t = p.catch(() => undefined).finally(() => this.pending.delete(t))
    this.pending.add(t)
  }
}
