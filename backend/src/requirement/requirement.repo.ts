import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import type {
  CreateSession,
  RequirementSession,
  SessionPatch,
  SessionSummary,
} from './requirement.model'
import { runIdempotentDdl } from '../core/db/ddl'

export const SESSION_CHANGED_MESSAGE =
  'The session changed meanwhile (another request updated it); reload it and try again'

// One row → RequirementSession. pg already parses jsonb into objects, and bigserial comes back as a string; this only narrows the types.
export function toSession(row: Record<string, unknown>): RequirementSession {
  return {
    id: Number(row.id),
    owner: String(row.owner),
    title: String(row.title),
    originalText: String(row.original_text),
    phase: row.phase as RequirementSession['phase'],
    coverage: (row.coverage ?? {}) as RequirementSession['coverage'],
    rounds: (row.rounds ?? []) as RequirementSession['rounds'],
    result: (row.result ?? null) as RequirementSession['result'],
    repos: (row.repos ?? []) as RequirementSession['repos'],
    attachments: (row.attachments ?? []) as RequirementSession['attachments'],
    workspaceState: (row.workspace_state ?? null) as RequirementSession['workspaceState'],
    version: Number(row.version ?? 0),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  }
}

// Persistence for requirement-interrogation sessions (DESIGN 2026-07-23). App schema; idempotent DDL;
// owner-level privacy is the controller's responsibility, the repo does no authorization.
@Injectable()
export class RequirementSessionRepo {
  private readonly logger = new Logger(RequirementSessionRepo.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `
      create table if not exists requirement_session (
        id            bigserial primary key,
        owner         text not null,
        title         text not null,
        original_text text not null,
        phase         text not null,
        coverage      jsonb not null default '{}',
        rounds        jsonb not null default '[]',
        result        jsonb,
        created_at    timestamptz not null default now(),
        updated_at    timestamptz not null default now()
      )
    `,
    )
    // Idempotent column additions: 2026-08-03 context ingestion. Old databases upgrade directly, no migration script needed.
    await runIdempotentDdl(
      this.pool,
      `
      alter table requirement_session
        add column if not exists repos           jsonb not null default '[]',
        add column if not exists attachments     jsonb not null default '[]',
        add column if not exists workspace_state jsonb,
        add column if not exists version         integer not null default 0
    `,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists requirement_session_owner
         on requirement_session (owner, updated_at desc)`,
    )
    this.logger.log('Ensured requirement_session table exists')
  }

  async create(input: CreateSession): Promise<RequirementSession> {
    const res = await this.pool.query(
      `insert into requirement_session (owner, title, original_text, phase, coverage, rounds)
         values ($1,$2,$3,$4,$5,$6)
       returning *`,
      [
        input.owner,
        input.title,
        input.originalText,
        input.phase,
        JSON.stringify(input.coverage),
        JSON.stringify(input.rounds),
      ],
    )
    return toSession(res.rows[0])
  }

  async getById(id: number): Promise<RequirementSession | null> {
    const res = await this.pool.query(`select * from requirement_session where id = $1`, [id])
    return res.rowCount ? toSession(res.rows[0]) : null
  }

  async listByOwner(owner: string): Promise<SessionSummary[]> {
    const res = await this.pool.query(
      `select id, title, phase, updated_at from requirement_session
        where owner = $1 order by updated_at desc`,
      [owner],
    )
    return res.rows.map((r) => ({
      id: Number(r.id),
      title: String(r.title),
      phase: r.phase,
      updatedAt: new Date(r.updated_at).toISOString(),
    }))
  }

  // Every write bumps `version`. With `expectedVersion` the write is a compare-and-set: a row that
  // changed since it was read throws a 409 and is not touched. Callers that hold a session across a
  // multi-second model call pass it, so a stale snapshot can never replace a newer one; nothing here
  // holds a transaction open across that call. Without it the write is unconditional (the
  // attach/detach paths serialize in the service's per-session gate).
  async update(
    id: number,
    patch: SessionPatch,
    expectedVersion?: number,
  ): Promise<RequirementSession | null> {
    const sets: string[] = []
    const vals: unknown[] = []
    let i = 1
    if (patch.phase !== undefined) {
      sets.push(`phase = $${i++}`)
      vals.push(patch.phase)
    }
    if (patch.coverage !== undefined) {
      sets.push(`coverage = $${i++}`)
      vals.push(JSON.stringify(patch.coverage))
    }
    if (patch.rounds !== undefined) {
      sets.push(`rounds = $${i++}`)
      vals.push(JSON.stringify(patch.rounds))
    }
    if (patch.result !== undefined) {
      sets.push(`result = $${i++}`)
      vals.push(patch.result === null ? null : JSON.stringify(patch.result))
    }
    if (patch.repos !== undefined) {
      sets.push(`repos = $${i++}`)
      vals.push(JSON.stringify(patch.repos))
    }
    if (patch.attachments !== undefined) {
      sets.push(`attachments = $${i++}`)
      vals.push(JSON.stringify(patch.attachments))
    }
    if (patch.workspaceState !== undefined) {
      sets.push(`workspace_state = $${i++}`)
      vals.push(patch.workspaceState === null ? null : JSON.stringify(patch.workspaceState))
    }
    sets.push(`updated_at = now()`, `version = version + 1`)
    vals.push(id)
    let where = `id = $${i++}`
    if (expectedVersion !== undefined) {
      where += ` and version = $${i}`
      vals.push(expectedVersion)
    }
    const res = await this.pool.query(
      `update requirement_session set ${sets.join(', ')} where ${where} returning *`,
      vals,
    )
    if (res.rowCount) return toSession(res.rows[0])
    if (expectedVersion !== undefined && (await this.getById(id))) {
      throw new ConflictException(SESSION_CHANGED_MESSAGE)
    }
    return null
  }

  async remove(id: number): Promise<boolean> {
    const res = await this.pool.query(`delete from requirement_session where id = $1`, [id])
    return (res.rowCount ?? 0) > 0
  }
}
