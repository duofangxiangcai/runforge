import type { Pool } from 'pg'
import type { AiProviderRepository } from '../ai-provider.repository'
import type {
  AiProvider,
  AiProviderModel,
  ProviderHealth,
  ProviderType,
} from '../ai-provider.types'

// The PREVIOUS build's provider repository, for legacy-schema-compat.pg.spec.ts (I-26): the read and
// write paths of `postgres-ai-provider.repository.ts` at 2a829cc04, copied verbatim (minus the DDL,
// which is unchanged and would make this file a second owner of the tables in schema-index.spec.ts,
// and minus the logger around a failing rollback). It knows nothing of the gateway columns, which
// is the point: the spec runs it on the widened schema to show the previous build still boots and
// saves there, and that its saves leave the gateway columns, prices and routes alone. Never edit it
// to match the current repository.

// Row shapes as they come back from Postgres (snake_case columns).
interface ProviderRow {
  id: string
  display_name: string
  provider_type: string
  base_url: string | null
  location: string
  status: string
  builtin: boolean
  auth_ref: string
  auth_kind: string
  default_model_id: string | null
  tags: unknown
  last_tested_at: string | null
  last_test_status: string | null
  last_latency_ms: number | null
  last_error: string | null
  updated_at: string
  updated_by: string
}
interface ModelRow {
  provider_id: string
  model_id: string
  display_name: string
  enabled: boolean
  context_window: number | null
  max_output_tokens: number | null
  tags: unknown
}

function toModel(r: ModelRow): AiProviderModel {
  return {
    modelId: r.model_id,
    displayName: r.display_name,
    enabled: r.enabled,
    contextWindow: r.context_window ?? undefined,
    maxOutputTokens: r.max_output_tokens ?? undefined,
    tags: (r.tags as string[]) ?? [],
  }
}

function toProvider(p: ProviderRow, models: ModelRow[]): AiProvider {
  return {
    id: p.id,
    displayName: p.display_name,
    providerType: p.provider_type as ProviderType,
    baseUrl: p.base_url ?? undefined,
    location: p.location as 'local' | 'cloud',
    status: p.status as 'enabled' | 'disabled',
    builtin: p.builtin,
    authRef: p.auth_ref,
    authKind: p.auth_kind as AiProvider['authKind'],
    defaultModelId: p.default_model_id ?? undefined,
    models: models.map(toModel),
    tags: (p.tags as string[]) ?? [],
    lastTestedAt: p.last_tested_at ?? undefined,
    lastTestStatus: (p.last_test_status as 'ok' | 'fail' | null) ?? undefined,
    lastLatencyMs: p.last_latency_ms ?? undefined,
    lastError: p.last_error ?? undefined,
    updatedAt: p.updated_at,
    updatedBy: p.updated_by,
  }
}

export class LegacyAiProviderRepository implements AiProviderRepository {
  constructor(private readonly pool: Pool) {}

  // Not in the previous build (the gateway's block write); present only to fit today's port.
  async setBlocked(): Promise<void> {
    throw new Error('the previous build has no setBlocked')
  }

  async list(): Promise<AiProvider[]> {
    const { rows: providers } = await this.pool.query<ProviderRow>('select * from ai_provider')
    const { rows: models } = await this.pool.query<ModelRow>('select * from ai_provider_model')
    return providers.map((p) =>
      toProvider(
        p,
        models.filter((m) => m.provider_id === p.id),
      ),
    )
  }

  async get(id: string): Promise<AiProvider | undefined> {
    const { rows } = await this.pool.query<ProviderRow>('select * from ai_provider where id = $1', [
      id,
    ])
    if (rows.length === 0) {
      return undefined
    }
    const { rows: models } = await this.pool.query<ModelRow>(
      'select * from ai_provider_model where provider_id = $1',
      [id],
    )
    return toProvider(rows[0], models)
  }

  async upsert(p: AiProvider): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query(
        `insert into ai_provider
           (id, display_name, provider_type, base_url, location, status, builtin, auth_ref, auth_kind,
            default_model_id, tags, last_tested_at, last_test_status, last_latency_ms, last_error,
            updated_at, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         on conflict (id) do update set
           display_name=$2, provider_type=$3, base_url=$4, location=$5, status=$6, builtin=$7,
           auth_ref=$8, auth_kind=$9, default_model_id=$10, tags=$11, last_tested_at=$12,
           last_test_status=$13, last_latency_ms=$14, last_error=$15, updated_at=$16, updated_by=$17`,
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
          p.lastTestedAt ?? null,
          p.lastTestStatus ?? null,
          p.lastLatencyMs ?? null,
          p.lastError ?? null,
          p.updatedAt,
          p.updatedBy,
        ],
      )
      await client.query('delete from ai_provider_model where provider_id = $1', [p.id])
      for (const m of p.models) {
        await client.query(
          `insert into ai_provider_model
             (provider_id, model_id, display_name, enabled, context_window, max_output_tokens, tags)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [
            p.id,
            m.modelId,
            m.displayName,
            m.enabled,
            m.contextWindow ?? null,
            m.maxOutputTokens ?? null,
            JSON.stringify(m.tags ?? []),
          ],
        )
      }
      await client.query('commit')
    } catch (err) {
      await client.query('rollback') // the original logs a failing rollback; no logger here
      throw err
    } finally {
      client.release()
    }
  }

  async delete(id: string): Promise<void> {
    await this.pool.query('delete from ai_provider where id = $1', [id])
  }

  async setHealth(id: string, h: ProviderHealth): Promise<void> {
    await this.pool.query(
      `update ai_provider
         set last_tested_at=$2, last_test_status=$3, last_latency_ms=$4, last_error=$5
       where id = $1`,
      [id, h.lastTestedAt, h.lastTestStatus, h.lastLatencyMs, h.lastError ?? null],
    )
  }
}
