// Development model routes for MGW (MGW.md §L3 provider_route / purpose_route). Idempotent: re-running
// rewrites the seed-owned rows to the same values. Credentials are SecretStore authRefs only; the
// value is never stored here. The OpenRouter key the old gateway used (HARNESS_OPENCODE_API_KEY with
// HARNESS_OPENCODE_PROVIDER=openrouter) is sealed into ai_provider_credential under
// `aiprovider/openrouter` (CONNECTOR_SECRET_KEY), which AiProviderService puts into the SecretStore at
// boot. A route whose credential cannot be had is seeded disabled.
//
// Run from backend/ with required env/DB:
//   set -a && . ./.env && set +a && npx ts-node --transpile-only src/runtime/mgw/seed-dev-routes.ts
import { Pool } from 'pg'
import { AiProviderCredentialStore } from '../../core/ai-provider/ai-provider-credential.store'
import { PURPOSES } from '../../core/ai-provider/purposes'
import { parseOptionalMasterKey } from '../../core/crypto/aes-gcm'
import { applySchemas } from '../../engine/shell/schema-registry'
import './mgw.schema'
import type { Queryable } from '../../engine/shell'

interface Route {
  id: string
  provider: string
  model: string
  protocol: 'openai' | 'anthropic'
  region: string
  endpoint: string
  credentialRef: string
  // USD per Mtok. OpenRouter rows: its /api/v1/models list (2026-11-29). ponytail: the disabled rows carry
  // rough estimates; set their real prices when they get a credential.
  priceIn: number
  priceOut: number
  concurrency: number
}

const OPENROUTER = 'https://openrouter.ai/api/v1'
const OPENCODE_GO = 'https://opencode.ai/zen/go/v1'
export const OPENROUTER_REF = 'aiprovider/openrouter'

// Model names are AGT's tierTable names (agents/registry.yaml) plus the old gateway's reviewer model.
export const DEV_ROUTES: Route[] = [
  {
    id: 'openrouter:deepseek-v4.1-flash',
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash',
    protocol: 'openai',
    region: 'global',
    endpoint: OPENROUTER,
    credentialRef: OPENROUTER_REF,
    priceIn: 0.051,
    priceOut: 0.567,
    concurrency: 4,
  },
  // the independent reviewer route (old STATION0_REVIEWER_MODEL); never the author's model (K-118)
  {
    id: 'openrouter:mimo-v2.6-flash',
    provider: 'openrouter',
    model: 'xiaomi/mimo-v2.6-flash',
    protocol: 'openai',
    region: 'global',
    endpoint: OPENROUTER,
    credentialRef: OPENROUTER_REF,
    priceIn: 0.14,
    priceOut: 0.28,
    concurrency: 4,
  },
  {
    id: 'opencode-go:glm-5.1',
    provider: 'opencode-go',
    model: 'opencode-go/glm-5.1',
    protocol: 'openai',
    region: 'global',
    endpoint: OPENCODE_GO,
    credentialRef: 'aiprovider/opencode-go',
    priceIn: 2,
    priceOut: 8,
    concurrency: 4,
  },
  {
    id: 'opencode-go:deepseek-v4-pro',
    provider: 'opencode-go',
    model: 'opencode-go/deepseek-v4-pro',
    protocol: 'openai',
    region: 'global',
    endpoint: OPENCODE_GO,
    credentialRef: 'aiprovider/opencode-go',
    priceIn: 2,
    priceOut: 8,
    concurrency: 4,
  },
  {
    id: 'anthropic:claude-sonnet',
    provider: 'anthropic',
    model: 'claude-sonnet',
    protocol: 'anthropic',
    region: 'us',
    endpoint: 'https://api.anthropic.com',
    credentialRef: 'anthropic.api-key',
    priceIn: 3,
    priceOut: 15,
    concurrency: 4,
  },
  {
    id: 'anthropic:claude-opus',
    provider: 'anthropic',
    model: 'claude-opus',
    protocol: 'anthropic',
    region: 'us',
    endpoint: 'https://api.anthropic.com',
    credentialRef: 'anthropic.api-key',
    priceIn: 15,
    priceOut: 75,
    concurrency: 2,
  },
  {
    id: 'glm:glm-flash',
    provider: 'glm',
    model: 'glm/glm-flash',
    protocol: 'anthropic',
    region: 'cn',
    endpoint: 'https://open.bigmodel.cn/api/anthropic',
    credentialRef: 'aiprovider/glm',
    priceIn: 1,
    priceOut: 4,
    concurrency: 4,
  },
]

const AUTHOR_TEXT = 'openrouter:deepseek-v4.1-flash'
export const REVIEWER = 'openrouter:mimo-v2.6-flash'
const ANTHROPIC_TEXT = 'anthropic:claude-sonnet'

// Purposes AGT's registry names that core/ai-provider does not seed (protocol, countsToBudget).
const EXTRA_PURPOSES: Array<[string, 'openai' | 'anthropic' | null, boolean]> = [
  ['panel-review', null, true],
  ['translation', null, false],
  ['textgen:review-digest', null, false],
]

// purpose → explicit (model → route) rows; every other purpose gets one route by its protocol.
const EXPLICIT: Record<string, Array<[string, string]>> = {
  'attempt-agent:opencode': [
    ['deepseek/deepseek-v4.1-flash', 'openrouter:deepseek-v4.1-flash'],
    // registry.yaml's opencode `standard` tier (qa-* authors); never reviews its own output (reviewOf)
    ['xiaomi/mimo-v2.6-flash', REVIEWER],
    ['opencode-go/glm-5.1', 'opencode-go:glm-5.1'],
    ['opencode-go/deepseek-v4-pro', 'opencode-go:deepseek-v4-pro'],
  ],
  'attempt-agent:claude-code': [
    ['glm/glm-flash', 'glm:glm-flash'],
    ['claude-sonnet', 'anthropic:claude-sonnet'],
    ['claude-opus', 'anthropic:claude-opus'],
  ],
  'inner-review': [
    ['opencode-go/glm-5.1', 'opencode-go:glm-5.1'],
    ['xiaomi/mimo-v2.6-flash', REVIEWER],
  ],
  'inner-review:opencode': [
    ['opencode-go/glm-5.1', 'opencode-go:glm-5.1'],
    ['xiaomi/mimo-v2.6-flash', REVIEWER],
  ],
  'inner-review:claude-code': [['claude-sonnet', 'anthropic:claude-sonnet']],
  'panel-review': [['xiaomi/mimo-v2.6-flash', REVIEWER]],
  'outer-review': [['xiaomi/mimo-v2.6-flash', REVIEWER]],
}

export interface SeedReport {
  enabled: string[]
  disabled: Array<{ route: string; why: string }>
  purposeRoutes: number
  credentialStored: boolean
  e2e: boolean
}

// E2E stub (P7-E2E-2, e2e-stub-upstream.ts): a scripted local upstream, NOT a model. Off by default; with
// `e2e` every purpose_route row points at the stub (reviewer rows at its reviewer route, so K-118 still
// holds), and a seed without `e2e` points them back and disables the stub routes. The credential is a
// placeholder value in the SecretStore (ai_provider_credential `e2e-stub`), never a real key.
export const E2E_AUTHOR = 'e2e-stub:author'
export const E2E_REVIEWER = 'e2e-stub:reviewer'
export const E2E_REF = 'aiprovider/e2e-stub'
const e2eEndpoint = (): string =>
  `http://127.0.0.1:${Number(process.env.E2E_STUB_PORT ?? 18089)}/v1`

export async function seedDevRoutes(
  pool: Queryable,
  opts: { openrouterKey?: string; masterKeyHex?: string; credentialPool?: Pool; e2e?: boolean },
): Promise<SeedReport> {
  await applySchemas(pool, ['mgw'])
  for (const p of PURPOSES) {
    await pool.query(
      `insert into purpose (name, protocol, tools, counts_to_budget) values ($1, $2, $3, $4) on conflict (name) do nothing`,
      [
        p.id,
        p.wire === 'text' ? null : p.wire,
        p.tools,
        p.chargesAttempt === true || p.group === 'review-lanes',
      ],
    )
  }
  for (const [name, protocol, counts] of EXTRA_PURPOSES) {
    await pool.query(
      `insert into purpose (name, protocol, counts_to_budget, changed_by) values ($1, $2, $3, 'seed-dev-routes') on conflict (name) do nothing`,
      [name, protocol, counts],
    )
  }

  // The OpenRouter credential: sealed under CONNECTOR_SECRET_KEY when the key is at hand, else whatever is stored.
  let credentialStored = false
  const master = parseOptionalMasterKey(opts.masterKeyHex, 'CONNECTOR_SECRET_KEY')
  const store =
    opts.credentialPool && master
      ? new AiProviderCredentialStore(opts.credentialPool, master)
      : null
  if (store) await store.onModuleInit()
  if (store && opts.openrouterKey?.trim()) {
    await store.save('openrouter', OPENROUTER_REF, {
      kind: 'bearer',
      value: opts.openrouterKey.trim(),
    })
    credentialStored = true
  }
  const have = new Set<string>()
  const stored = await pool
    .query<{ auth_ref: string }>(`select auth_ref from ai_provider_credential`)
    .catch(() => ({ rows: [] as Array<{ auth_ref: string }> }))
  for (const r of stored.rows) have.add(r.auth_ref)
  const anthropicEnv = !!process.env.ANTHROPIC_API_KEY?.trim()

  const e2e = opts.e2e === true
  if (e2e) {
    if (!store)
      throw new Error(
        '--e2e needs CONNECTOR_SECRET_KEY: the stub credential is a SecretStore placeholder',
      )
    await store.save('e2e-stub', E2E_REF, { kind: 'bearer', value: 'e2e-stub-placeholder' })
  }
  for (const [id, model] of [
    [E2E_AUTHOR, 'e2e-stub/author'],
    [E2E_REVIEWER, 'e2e-stub/reviewer'],
  ]) {
    await pool.query(
      `insert into provider_route (id, provider, model, protocol, region, endpoint, credential_ref,
         price_in_per_mtok, price_out_per_mtok, concurrency, local, supports_cache, enabled)
       values ($1,'e2e-stub',$2,'openai','local',$3,$4,0,0,8,false,false,$5)
       on conflict (id) do update set model = excluded.model, endpoint = excluded.endpoint,
         credential_ref = excluded.credential_ref, enabled = excluded.enabled`,
      [id, model, e2eEndpoint(), E2E_REF, e2e],
    )
  }

  const report: SeedReport = { enabled: [], disabled: [], purposeRoutes: 0, credentialStored, e2e }
  for (const r of DEV_ROUTES) {
    const ok =
      r.credentialRef === 'anthropic.api-key'
        ? anthropicEnv || have.has(r.credentialRef)
        : have.has(r.credentialRef) && !!master
    if (ok) report.enabled.push(r.id)
    else report.disabled.push({ route: r.id, why: `no credential for ${r.credentialRef}` })
    await pool.query(
      `insert into provider_route (id, provider, model, protocol, region, endpoint, credential_ref,
         price_in_per_mtok, price_out_per_mtok, concurrency, local, supports_cache, enabled)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,false,$11)
       on conflict (id) do update set provider = excluded.provider, model = excluded.model, protocol = excluded.protocol,
         region = excluded.region, endpoint = excluded.endpoint, credential_ref = excluded.credential_ref,
         price_in_per_mtok = excluded.price_in_per_mtok, price_out_per_mtok = excluded.price_out_per_mtok,
         concurrency = excluded.concurrency, enabled = excluded.enabled`,
      [
        r.id,
        r.provider,
        r.model,
        r.protocol,
        r.region,
        r.endpoint,
        r.credentialRef,
        r.priceIn,
        r.priceOut,
        r.concurrency,
        ok,
      ],
    )
  }

  const byId = new Map(DEV_ROUTES.map((r) => [r.id, r]))
  const { rows: purposes } = await pool.query<{
    name: string
    protocol: string | null
    local_only: boolean
  }>(`select name, protocol, local_only from purpose order by name`)
  for (const p of purposes) {
    if (p.local_only) continue // no local route in development; reported by MGW as not admitted
    const rows = EXPLICIT[p.name] ?? [
      [
        byId.get(p.protocol === 'anthropic' ? ANTHROPIC_TEXT : AUTHOR_TEXT)!.model,
        p.protocol === 'anthropic' ? ANTHROPIC_TEXT : AUTHOR_TEXT,
      ],
    ]
    for (const [model, real] of rows) {
      const routeId = !e2e ? real : real === REVIEWER ? E2E_REVIEWER : E2E_AUTHOR
      await pool.query(
        `insert into purpose_route (purpose, model, route_id) values ($1, $2, $3)
         on conflict (purpose, model) do update set route_id = excluded.route_id`,
        [p.name, model, routeId],
      )
      report.purposeRoutes++
    }
  }
  return report
}

async function main(): Promise<void> {
  const schema = process.env.DB_SCHEMA ?? 'app'
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  try {
    const provider = process.env.HARNESS_OPENCODE_PROVIDER?.trim()
    const r = await seedDevRoutes(pool, {
      openrouterKey: provider === 'openrouter' ? process.env.HARNESS_OPENCODE_API_KEY : undefined,
      masterKeyHex: process.env.CONNECTOR_SECRET_KEY,
      credentialPool: pool,
      e2e: process.argv.includes('--e2e') || process.env.MGW_E2E_STUB === '1',
    })
    console.log(JSON.stringify(r, null, 2))
  } finally {
    await pool.end()
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
