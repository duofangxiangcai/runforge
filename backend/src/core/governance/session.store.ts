import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'
import type { Identity } from './identity'

// What outlives a restart of a login session. Only the SHA-256 of the bearer is kept, never the
// bearer itself, so a copy of this table signs nobody in. Times are wall-clock epoch milliseconds
// (the live service counts on a monotonic clock and converts at the edge).
export interface PersistedSession {
  tokenHash: string
  // The principal as of the session's latest write; role changes rewrite it for every row of a user.
  identity: Identity
  issuedAt: number
  lastSeenAt: number
}

// The port AuthService mirrors its sessions through. The service stays synchronous and
// authoritative for a live process (`authenticate()` is called inline from well over a hundred
// handlers); this store only lets a fresh process pick up where the last one stopped.
export interface SessionStore {
  ensureTable(): Promise<void>
  load(): Promise<PersistedSession[]>
  save(session: PersistedSession): Promise<void>
  touch(tokenHash: string, lastSeenAt: number): Promise<void>
  remove(tokenHash: string): Promise<void>
  removeForUser(username: string): Promise<void>
  setIdentity(identity: Identity): Promise<void>
  // Drop every row past its idle or absolute limit as of `now`.
  prune(now: number, idleMs: number, absoluteMs: number): Promise<void>
}

export const SESSION_STORE = Symbol('SESSION_STORE')

// The in-memory double the specs use.
/** @public test-support: imported by auth.service.spec.ts */
export class InMemorySessionStore implements SessionStore {
  readonly rows = new Map<string, PersistedSession>()

  ensureTable(): Promise<void> {
    return Promise.resolve()
  }
  load(): Promise<PersistedSession[]> {
    return Promise.resolve([...this.rows.values()].map((r) => ({ ...r })))
  }
  save(session: PersistedSession): Promise<void> {
    this.rows.set(session.tokenHash, { ...session })
    return Promise.resolve()
  }
  touch(tokenHash: string, lastSeenAt: number): Promise<void> {
    const row = this.rows.get(tokenHash)
    if (row) row.lastSeenAt = lastSeenAt
    return Promise.resolve()
  }
  remove(tokenHash: string): Promise<void> {
    this.rows.delete(tokenHash)
    return Promise.resolve()
  }
  removeForUser(username: string): Promise<void> {
    for (const [hash, row] of this.rows) {
      if (row.identity.username === username) this.rows.delete(hash)
    }
    return Promise.resolve()
  }
  setIdentity(identity: Identity): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.identity.username === identity.username) row.identity = { ...identity }
    }
    return Promise.resolve()
  }
  prune(now: number, idleMs: number, absoluteMs: number): Promise<void> {
    for (const [hash, row] of this.rows) {
      if (now - row.lastSeenAt > idleMs || now - row.issuedAt > absoluteMs) this.rows.delete(hash)
    }
    return Promise.resolve()
  }
}

interface SessionRow {
  token_hash: string
  identity: Identity
  issued_at: string
  last_seen_at: string
}

@Injectable()
export class PgSessionStore implements SessionStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists auth_session (
         token_hash   text primary key,
         username     text not null,
         identity     jsonb not null,
         issued_at    bigint not null,
         last_seen_at bigint not null
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists auth_session_username on auth_session (username)`,
    )
  }

  async load(): Promise<PersistedSession[]> {
    const { rows } = await this.pool.query<SessionRow>(
      'select token_hash, identity, issued_at, last_seen_at from auth_session',
    )
    return rows.map((r) => ({
      tokenHash: r.token_hash,
      identity: r.identity,
      issuedAt: Number(r.issued_at),
      lastSeenAt: Number(r.last_seen_at),
    }))
  }

  async save(s: PersistedSession): Promise<void> {
    await this.pool.query(
      `insert into auth_session (token_hash, username, identity, issued_at, last_seen_at)
       values ($1, $2, $3, $4, $5)
       on conflict (token_hash) do update set identity = excluded.identity,
         last_seen_at = excluded.last_seen_at`,
      [s.tokenHash, s.identity.username, JSON.stringify(s.identity), s.issuedAt, s.lastSeenAt],
    )
  }

  async touch(tokenHash: string, lastSeenAt: number): Promise<void> {
    await this.pool.query('update auth_session set last_seen_at = $2 where token_hash = $1', [
      tokenHash,
      lastSeenAt,
    ])
  }

  async remove(tokenHash: string): Promise<void> {
    await this.pool.query('delete from auth_session where token_hash = $1', [tokenHash])
  }

  async removeForUser(username: string): Promise<void> {
    await this.pool.query('delete from auth_session where username = $1', [username])
  }

  async setIdentity(identity: Identity): Promise<void> {
    await this.pool.query('update auth_session set identity = $2 where username = $1', [
      identity.username,
      JSON.stringify(identity),
    ])
  }

  async prune(now: number, idleMs: number, absoluteMs: number): Promise<void> {
    await this.pool.query(
      'delete from auth_session where $1 - last_seen_at > $2 or $1 - issued_at > $3',
      [now, idleMs, absoluteMs],
    )
  }
}
