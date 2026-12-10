import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import type { AiProviderRepository } from './ai-provider.repository'
import type { AiProvider, AiProviderModel, ProviderHealth, ProviderType } from './ai-provider.types'
import { runIdempotentDdl } from '../db/ddl'
import { GATEWAY_DDL } from './gateway-ddl'

import { errorMessage } from '../util/error-message'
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
  // Gateway columns (gateway-ddl.ts). node-pg returns numeric and bigint as strings, timestamptz as
  // a Date.
  billing: string
  tools_supported: boolean
  proxy_url: string | null
  budget_usd: string | null
  budget_tokens: string | null
  budget_since: Date | null
  day_budget_usd: string | null
  warn_pct: number
  blocked_reason: string | null
  blocked_at: Date | null
  imported: boolean
  auth_mode: string | null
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

const num = (v: string | null): number | undefined => (v === null ? undefined : Number(v))
const iso = (v: Date | null): string | undefined => v?.toISOString()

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
    billing: p.billing as 'paid' | 'free',
    toolsSupported: p.tools_supported,
    proxyUrl: p.proxy_url ?? undefined,
    budgetUsd: num(p.budget_usd),
    budgetTokens: num(p.budget_tokens),
    budgetSince: iso(p.budget_since),
    dayBudgetUsd: num(p.day_budget_usd),
    warnPct: p.warn_pct,
    blockedReason: p.blocked_reason ?? undefined,
    blockedAt: iso(p.blocked_at),
    imported: p.imported,
    authMode: (p.auth_mode as 'cli-login' | null) ?? undefined,
  }
}

// The Postgres binding of `AiProviderRepository` (DESIGN-0030 §Data model). Config lives in
// `ai_provider` + `ai_provider_model`; the credential is NOT a column (only `auth_ref`). The provider
// set is tiny and admin-edited, so reads query live (no snapshot). Tables are ensured in
// `onModuleInit` (before any `onApplicationBootstrap`), so `AiProviderService` can rehydrate at boot.
@Injectable()
export class PostgresAiProviderRepository implements AiProviderRepository, OnModuleInit {
  private readonly logger = new Logger(PostgresAiProviderRepository.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onModuleInit(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists ai_provider (
         id               text primary key,
         display_name     text not null,
         provider_type    text not null,
         base_url         text,
         location         text not null,
         status           text not null,
         builtin          boolean not null default false,
         auth_ref         text not null,
         auth_kind        text not null,
         default_model_id text,
         tags             jsonb not null default '[]',
         last_tested_at   text,
         last_test_status text,
         last_latency_ms  integer,
         last_error       text,
         updated_at       text not null,
         updated_by       text not null
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists ai_provider_model (
         provider_id       text not null references ai_provider(id) on delete cascade,
         model_id          text not null,
         display_name      text not null,
         enabled           boolean not null,
         context_window    integer,
         max_output_tokens integer,
         tags              jsonb not null default '[]',
         primary key (provider_id, model_id)
       )`,
    )
    // The model gateway's columns and tables, all additive (see gateway-ddl.ts).
    for (const sql of GATEWAY_DDL) {
      await runIdempotentDdl(this.pool, sql)
    }
    this.logger.log('Ensured ai_provider and model gateway tables exist')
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
            updated_at, updated_by, billing, tools_supported, proxy_url, budget_usd, budget_tokens,
            budget_since, day_budget_usd, warn_pct, blocked_reason, blocked_at, imported, auth_mode)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
                 $23,$24,$25,$26,$27,$28,$29)
         on conflict (id) do update set
           display_name=$2, provider_type=$3, base_url=$4, location=$5, status=$6, builtin=$7,
           auth_ref=$8, auth_kind=$9, default_model_id=$10, tags=$11, last_tested_at=$12,
           last_test_status=$13, last_latency_ms=$14, last_error=$15, updated_at=$16, updated_by=$17,
           billing=$18, tools_supported=$19, proxy_url=$20, budget_usd=$21, budget_tokens=$22,
           budget_since=$23, day_budget_usd=$24, warn_pct=$25, blocked_reason=$26, blocked_at=$27,
           imported=$28, auth_mode=$29`,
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
          // An absent gateway field is written as its column default, so a row reads back the same
          // whether or not the build that saved it knew the column.
          p.billing ?? 'paid',
          p.toolsSupported ?? true,
          p.proxyUrl ?? null,
          p.budgetUsd ?? null,
          p.budgetTokens ?? null,
          p.budgetSince ?? null,
          p.dayBudgetUsd ?? null,
          p.warnPct ?? 80,
          p.blockedReason ?? null,
          p.blockedAt ?? null,
          p.imported ?? false,
          p.authMode ?? null,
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
      // Best effort: a failing rollback (dead connection, server gone) must not replace the error
      // that explains why the write failed. `AiProviderService.save` turns that error into the
      // client's 500, so it is what an operator is left to debug from.
      try {
        await client.query('rollback')
      } catch (rollbackErr) {
        this.logger.error(`rollback failed for ai_provider ${p.id}: ${errorMessage(rollbackErr)}`)
      }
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

  async setBlocked(id: string, blocked: { reason: string; at: string } | null): Promise<void> {
    await this.pool.query(
      'update ai_provider set blocked_reason = $2, blocked_at = $3 where id = $1',
      [id, blocked?.reason ?? null, blocked?.at ?? null],
    )
  }
}
