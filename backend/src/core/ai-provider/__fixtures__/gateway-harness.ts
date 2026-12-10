// Test-only: a GatewayService over in-memory stand-ins for its database parts (the ai_call statements
// the ledger issues, the provider and route tables, the instance lock) and real loopback mock
// upstreams, so the in-process call path runs end to end without Postgres and without a paid call.
import { SecretStore } from '../../secrets/secret-store'
import { InMemoryAiProviderRepository } from '../ai-provider.repository'
import type { AiProvider } from '../ai-provider.types'
import { GatewayService, type GatewayDeps, type GatewayLock } from '../gateway.service'
import type { PassthroughTimings } from '../passthrough'
import { InMemoryRouteRepository } from '../routes'
import { tokenSecret } from '../tokens'

/** A fixed test key (64 hex chars), so specs can mint tokens the gateway accepts. */
export const TOKEN_SECRET = tokenSecret('ab'.repeat(32))!

export interface LedgerRow {
  id: string
  callerKind: string
  callerRef: string
  providerId: string | null
  requestedModel: string
  outcome: string
  reason: string | null
  detail: string | null
  tokensIn?: number | null
  tokensOut?: number | null
  tokensCounted?: number
  tokensEstimated?: boolean
  attempts?: number
  agentId?: string | null
  agentVersion?: string | null
}

function fakePool(prices: { provider_id: string; model_id: string; in: number; out: number }[]) {
  const rows = new Map<string, LedgerRow>()
  let failInserts = false
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.trim()
    if (s.startsWith('insert into ai_call')) {
      if (failInserts) throw new Error('connection refused')
      rows.set(params[0] as string, {
        id: params[0] as string,
        callerKind: params[1] as string,
        callerRef: params[2] as string,
        providerId: params[7] as string | null,
        requestedModel: params[8] as string,
        outcome: params[12] as string,
        reason: params[13] as string | null,
        detail: params[14] as string | null,
        agentId: params[19] as string | null,
        agentVersion: params[20] as string | null,
      })
      return { rows: [], rowCount: 1 }
    }
    if (s.startsWith('update ai_call set duration_ms')) {
      const r = rows.get(params[0] as string)
      if (r?.outcome !== 'in-flight') return { rows: [], rowCount: 0 }
      Object.assign(r, {
        tokensIn: params[4],
        tokensOut: params[5],
        tokensCounted: params[7],
        tokensEstimated: params[8],
        attempts: params[11],
        outcome: params[12],
        reason: params[13],
        detail: params[14],
      })
      return { rows: [], rowCount: 1 }
    }
    if (s.startsWith('update ai_call set detail')) {
      const r = rows.get(params[0] as string)
      if (r) r.detail = params[1] as string
      return { rows: [], rowCount: 1 }
    }
    if (s.includes('from ai_model_price')) {
      return {
        rows: prices.map((p) => ({
          provider_id: p.provider_id,
          model_id: p.model_id,
          price_in_per_m: String(p.in),
          price_out_per_m: String(p.out),
          price_cached_per_m: null,
        })),
        rowCount: prices.length,
      }
    }
    if (s.includes('verification_mode')) return { rows: [{ verification_mode: true }], rowCount: 1 }
    // sweep, seed, attempt seed, retention: nothing stored that they would find
    return { rows: [], rowCount: 0 }
  }
  return {
    rows,
    failInserts: (on: boolean) => (failInserts = on),
    pool: { query: query as never },
  }
}

export function fakeLock(holder = true): GatewayLock & { started: boolean } {
  const callbacks: ((first: boolean) => Promise<void>)[] = []
  let held = false
  let acquisitions = 0
  return {
    started: false,
    onAcquire: (fn) => void callbacks.push(fn),
    async start() {
      this.started = true
      if (!holder) return
      for (const fn of callbacks) await fn(++acquisitions === 1)
      held = true
    },
    async stop() {
      held = false
    },
    isHolder: () => held,
    holder: async () => null,
    // The real lock answers 'taken' when it already holds; a live other holder is left alone.
    takeOver: async () => (held ? 'taken' : 'holder-alive'),
  }
}

export function provider(id: string, baseUrl: string, over: Partial<AiProvider> = {}): AiProvider {
  return {
    id,
    displayName: id,
    providerType: 'openai-compatible',
    baseUrl,
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: `aiprovider/${id}`,
    authKind: 'bearer',
    defaultModelId: 'm1',
    models: [{ modelId: 'm1', displayName: 'm1', enabled: true }],
    tags: [],
    updatedAt: '2026-10-28T00:00:00.000Z',
    updatedBy: 'spec',
    ...over,
  }
}

/** Shared tables across instances, so a second `start()` is a module re-init on the same data. */
export function gatewayHarness(
  opts: { prices?: { provider_id: string; model_id: string; in: number; out: number }[] } = {},
) {
  const db = fakePool(opts.prices ?? [])
  const repo = new InMemoryAiProviderRepository()
  const secrets = new SecretStore()
  const routes = new InMemoryRouteRepository()
  const started: GatewayService[] = []

  return {
    db,
    repo,
    routes,
    secrets,
    async addProvider(p: AiProvider, key?: string): Promise<void> {
      await repo.upsert(p)
      if (key) secrets.provide(p.authRef, { kind: 'bearer', value: key })
    },
    async route(purposeId: string, providerId: string, modelId = 'm1'): Promise<void> {
      await routes.upsert({
        purposeId,
        providerId,
        modelId,
        prevProviderId: null,
        prevModelId: null,
        imported: false,
      })
    },
    async start(
      holder = true,
      secret: Buffer | null = TOKEN_SECRET,
      passthrough?: Partial<PassthroughTimings>,
      loopbackBase?: () => string,
      extra: Partial<GatewayDeps> = {},
    ): Promise<GatewayService> {
      const g = new GatewayService({
        pool: db.pool,
        providers: repo,
        secrets,
        routes,
        lock: fakeLock(holder),
        holder: 'spec-host:1',
        tokenSecret: secret,
        passthrough,
        loopbackBase,
        ...extra,
      })
      await g.onModuleInit()
      started.push(g)
      return g
    },
    async stopAll(): Promise<void> {
      for (const g of started.splice(0)) await g.onModuleDestroy()
    },
    ledger(): LedgerRow[] {
      return [...db.rows.values()]
    },
  }
}

/** Lets the settle writes the gateway does not await reach the fake pool. */
export const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 20))
