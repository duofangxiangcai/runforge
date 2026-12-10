// The purpose -> (provider, model) rows (`ai_purpose_route`) and the write rules around them.
// `RouteStore` keeps an in-memory copy that every write reloads in this process, so the next
// `resolve` sees it. Writes are validated against the same `resolve` the calls use.
import { BadRequestException } from '@nestjs/common'
import type { Pool } from 'pg'
import {
  INDEPENDENCE_PAIRS,
  PURPOSES,
  RESERVED_PROVIDER_IDS,
  declOf,
  purposeChain,
} from './purposes'
import { GatewayRefusal } from './refusal'
import { resolve, type ResolveDeps, type ResolvedRoute } from './resolve'

export interface RouteRow {
  purposeId: string
  providerId: string
  modelId: string
  prevProviderId: string | null
  prevModelId: string | null
  imported: boolean
}

export interface RouteRepository {
  list(): Promise<RouteRow[]>
  upsert(row: RouteRow, by: string): Promise<void>
  delete(purposeId: string): Promise<void>
}

/** @public test-support: the unit specs' stand-in for the Postgres repository */
export class InMemoryRouteRepository implements RouteRepository {
  private readonly rows = new Map<string, RouteRow>()
  async list(): Promise<RouteRow[]> {
    return [...this.rows.values()].map((r) => ({ ...r }))
  }
  async upsert(row: RouteRow): Promise<void> {
    this.rows.set(row.purposeId, { ...row })
  }
  async delete(purposeId: string): Promise<void> {
    this.rows.delete(purposeId)
  }
}

interface DbRow {
  purpose_id: string
  provider_id: string
  model_id: string
  prev_provider_id: string | null
  prev_model_id: string | null
  imported: boolean
}

export class PostgresRouteRepository implements RouteRepository {
  constructor(private readonly pool: Pool) {}

  async list(): Promise<RouteRow[]> {
    const { rows } = await this.pool.query<DbRow>(
      `select purpose_id, provider_id, model_id, prev_provider_id, prev_model_id, imported
         from ai_purpose_route`,
    )
    return rows.map((r) => ({
      purposeId: r.purpose_id,
      providerId: r.provider_id,
      modelId: r.model_id,
      prevProviderId: r.prev_provider_id,
      prevModelId: r.prev_model_id,
      imported: r.imported,
    }))
  }

  async upsert(row: RouteRow, by: string): Promise<void> {
    await this.pool.query(
      `insert into ai_purpose_route
         (purpose_id, provider_id, model_id, prev_provider_id, prev_model_id, imported, updated_at, updated_by)
       values ($1,$2,$3,$4,$5,$6,now(),$7)
       on conflict (purpose_id) do update set
         provider_id = excluded.provider_id, model_id = excluded.model_id,
         prev_provider_id = excluded.prev_provider_id, prev_model_id = excluded.prev_model_id,
         imported = excluded.imported, updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [
        row.purposeId,
        row.providerId,
        row.modelId,
        row.prevProviderId,
        row.prevModelId,
        row.imported,
        by,
      ],
    )
  }

  async delete(purposeId: string): Promise<void> {
    await this.pool.query('delete from ai_purpose_route where purpose_id = $1', [purposeId])
  }
}

const startsWithPurpose = (id: string, prefix: string): boolean =>
  id === prefix || id.startsWith(`${prefix}:`)

export class RouteStore {
  private rows = new Map<string, RouteRow>()

  constructor(
    private readonly repo: RouteRepository,
    private readonly deps: Omit<ResolveDeps, 'routes'>,
  ) {}

  async load(): Promise<void> {
    this.rows = new Map((await this.repo.list()).map((r) => [r.purposeId, r]))
  }

  get(id: string): RouteRow | undefined {
    return this.rows.get(id)
  }

  all(): RouteRow[] {
    return [...this.rows.values()]
  }

  async put(id: string, providerId: string, modelId: string, by: string): Promise<RouteRow> {
    if (id.startsWith('group:')) throw new BadRequestException('write a group with putGroup')
    this.assertWritable(id)
    const current = this.rows.get(id)
    const row = this.nextRow(id, providerId, modelId, current)
    this.assertValid(id, row)
    return this.save(row, by)
  }

  async undo(id: string, by: string): Promise<RouteRow> {
    const current = this.rows.get(id)
    if (!current?.prevProviderId || !current.prevModelId) {
      throw new BadRequestException(`route ${id} has no previous value`)
    }
    this.assertWritable(id)
    const row: RouteRow = {
      purposeId: id,
      providerId: current.prevProviderId,
      modelId: current.prevModelId,
      prevProviderId: null,
      prevModelId: null,
      imported: false,
    }
    this.assertValid(id, row)
    return this.save(row, by)
  }

  async clear(id: string, by: string): Promise<void> {
    void by
    this.assertWritable(id)
    await this.repo.delete(id)
    this.rows.delete(id)
  }

  /**
   * Switch a group. A member that inherits the group and cannot be served by the new target gets
   * its current route written as its own first; those are returned with the reason.
   */
  async putGroup(
    group: string,
    providerId: string,
    modelId: string,
    by: string,
  ): Promise<{ kept: { purposeId: string; reason: string }[] }> {
    const members = PURPOSES.filter((p) => p.group === group)
    if (members.length === 0) throw new BadRequestException(`unknown group ${group}`)
    const groupId = `group:${group}`
    const row = this.nextRow(groupId, providerId, modelId, this.rows.get(groupId))
    this.assertExists(row)
    const view = this.viewWith(row)
    const kept: { purposeId: string; reason: string }[] = []
    const keepRows: RouteRow[] = []
    for (const m of members) {
      if (m.envRoutedUntilSlice2 || this.hasOwnRow(m.id, groupId)) continue
      const bad = this.conflict(m.id, view)
      const now = bad ? resolve({ purpose: m.id }, { ...this.deps, routes: this }) : null
      if (!bad || !now || now instanceof GatewayRefusal) continue
      keepRows.push({
        purposeId: m.id,
        providerId: now.providerId,
        modelId: now.modelId,
        prevProviderId: null,
        prevModelId: null,
        imported: false,
      })
      kept.push({ purposeId: m.id, reason: this.reasonOf(m.id, bad) })
    }
    // ponytail: sequential writes, not one transaction; a failure midway leaves kept rows whose
    // effective route is unchanged. A transaction when the repository grows a batch call.
    for (const r of keepRows) await this.save(r, by)
    await this.save(row, by)
    return { kept }
  }

  private nextRow(
    id: string,
    providerId: string,
    modelId: string,
    current: RouteRow | undefined,
  ): RouteRow {
    return {
      purposeId: id,
      providerId,
      modelId,
      prevProviderId: current?.providerId ?? null,
      prevModelId: current?.modelId ?? null,
      imported: false,
    }
  }

  private async save(row: RouteRow, by: string): Promise<RouteRow> {
    await this.repo.upsert(row, by)
    this.rows.set(row.purposeId, row)
    return row
  }

  /** A hypothetical read-only view with `row` in place of the stored one. */
  private viewWith(row: RouteRow): ResolveDeps {
    return {
      ...this.deps,
      routes: { get: (id) => (id === row.purposeId ? row : this.rows.get(id)) },
    }
  }

  private hasOwnRow(id: string, groupId: string): boolean {
    for (const c of purposeChain(id)) {
      if (c === groupId) return false
      if (this.rows.has(c)) return true
    }
    return false
  }

  private assertWritable(id: string): void {
    if (id === '*') return
    const decl = declOf(id)
    if (!decl) throw new BadRequestException(`unknown purpose ${id}`)
    if (decl.envRoutedUntilSlice2) {
      throw new BadRequestException(`${id} is routed by environment in slice 1 (read-only)`)
    }
  }

  private assertExists(row: RouteRow): void {
    if ((RESERVED_PROVIDER_IDS as readonly string[]).includes(row.providerId)) return
    const p = this.deps.providers.get(row.providerId)
    if (!p) throw new GatewayRefusal('provider-disabled', `unknown provider ${row.providerId}`)
    if (!p.models.some((m) => m.modelId === row.modelId)) {
      throw new GatewayRefusal('model-disabled', `unknown model ${row.providerId}/${row.modelId}`)
    }
  }

  private assertValid(id: string, row: RouteRow): void {
    this.assertExists(row)
    if (id === '*') return
    const bad = this.conflict(id, this.viewWith(row))
    if (bad) throw bad
  }

  /** wire-mismatch of `id` itself, or sharing an upstream with a counterpart of an independence pair. */
  private conflict(id: string, view: ResolveDeps): GatewayRefusal | null {
    const mine = resolve({ purpose: id }, view)
    if (mine instanceof GatewayRefusal) return mine.code === 'wire-mismatch' ? mine : null
    for (const pair of INDEPENDENCE_PAIRS) {
      if (pair.author.startsWith('group:')) continue // a flag in slice 2, not a refusal
      const clash = this.pairClash(id, pair, mine, view)
      if (clash) return clash
    }
    return null
  }

  /** `id` takes part in `pair` and one of its counterparts resolves to the same upstream. */
  private pairClash(
    id: string,
    pair: (typeof INDEPENDENCE_PAIRS)[number],
    mine: ResolvedRoute,
    view: ResolveDeps,
  ): GatewayRefusal | null {
    const declId = declOf(id)?.id
    const isReviewer = declId !== undefined && pair.reviewer.includes(declId)
    const isAuthor = startsWithPurpose(id, pair.author)
    if (!isReviewer && !isAuthor) return null
    const others = PURPOSES.filter((p) =>
      isReviewer ? startsWithPurpose(p.id, pair.author) : pair.reviewer.includes(p.id),
    )
    for (const o of others) {
      const theirs = resolve({ purpose: o.id }, view)
      if (!(theirs instanceof GatewayRefusal) && theirs.upstream === mine.upstream) {
        return new GatewayRefusal('not-independent', `${id} and ${o.id} would share ${mine.model}`)
      }
    }
    return null
  }

  private reasonOf(id: string, bad: GatewayRefusal): string {
    if (bad.code === 'not-independent') return 'not independent'
    return declOf(id)?.tools ? 'needs tools' : 'wire mismatch'
  }
}
