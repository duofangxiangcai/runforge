import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { runIdempotentDdl } from '../../core/db/ddl'
import type { ConnectorId } from '../connector-access.service'

export type OutcomeReason =
  | 'unreachable'
  | 'denied'
  | 'exchange-failed'
  | 'no-refresh-token'
  | 'identity-lookup-failed'
  | 'storage-unavailable'
  | 'state-mismatch'
  | 'identity-mismatch'
  | 'interrupted'

export interface Outcome {
  at: string
  result: 'connected' | 'skipped'
  reason?: OutcomeReason
  // The account the browser was signed in to at the system, masked (`l***@de.example.com`). Shown to its
  // own person only.
  otherAccount?: string
}

// What the connect chain remembers per person and connector across restarts: the person's
// Disconnect (the automatic chain does not offer the connector again until Connect) and the last
// outcome (shown on /settings, and the start of the 12 h cooldown).
export interface ConnectorOAuthState {
  disconnected: boolean
  outcome?: Outcome
}

// The owner the rejected-client flag is kept under, beside the persons' rows. An owner is a login
// name, and a login name cannot contain a colon (GitLab usernames, email addresses; MACHINE_OWNER
// rests on the same rule), so no person can ever read or overwrite this row.
export const CLIENT_STATE_OWNER = 'system:oauth-client'

export abstract class OAuthStateStore {
  abstract get(owner: string, connector: ConnectorId): Promise<ConnectorOAuthState>
  abstract recordOutcome(owner: string, connector: ConnectorId, outcome: Outcome): Promise<void>
  abstract setDisconnected(owner: string, connector: ConnectorId, at: string | null): Promise<void>
  // The rejected-client flag, shared by every process: the settings fingerprint under which the system
  // last rejected the connector's OAuth client, or null when it is not flagged.
  abstract clientRejection(connector: ConnectorId): Promise<string | null>
  abstract setClientRejection(connector: ConnectorId, fingerprint: string | null): Promise<void>
}

/** @public test-support: the no-database shape, and the default of OAuthFlowStore in specs */
export class InMemoryOAuthStateStore extends OAuthStateStore {
  private readonly rows = new Map<string, { disconnectedAt: string | null; outcome?: Outcome }>()

  async get(owner: string, connector: ConnectorId): Promise<ConnectorOAuthState> {
    const row = this.rows.get(`${owner}::${connector}`)
    return {
      disconnected: !!row?.disconnectedAt,
      ...(row?.outcome ? { outcome: row.outcome } : {}),
    }
  }

  async recordOutcome(owner: string, connector: ConnectorId, outcome: Outcome): Promise<void> {
    const key = `${owner}::${connector}`
    this.rows.set(key, { disconnectedAt: this.rows.get(key)?.disconnectedAt ?? null, outcome })
  }

  async setDisconnected(owner: string, connector: ConnectorId, at: string | null): Promise<void> {
    const key = `${owner}::${connector}`
    this.rows.set(key, { ...this.rows.get(key), disconnectedAt: at })
  }

  private readonly rejections = new Map<ConnectorId, string>()

  async clientRejection(connector: ConnectorId): Promise<string | null> {
    return this.rejections.get(connector) ?? null
  }

  async setClientRejection(connector: ConnectorId, fingerprint: string | null): Promise<void> {
    if (fingerprint === null) this.rejections.delete(connector)
    else this.rejections.set(connector, fingerprint)
  }
}

interface StateRow {
  disconnected_at: Date | string | null
  outcome: Omit<Outcome, 'at'> | null
  outcome_at: Date | string | null
}

// `connector_oauth_state`: one row per (owner, connector_id). Holds no token: a Disconnect time, the
// last outcome and when it happened. `outcome.otherAccount` is the masked email of the other account
// a shared browser was signed in to, read back by its own person only. The rejected-client flag is
// the row of CLIENT_STATE_OWNER: its outcome holds the settings fingerprint (setting sources and
// save times, never a value), its outcome_at when the rejection was seen; cleared, the row is gone.
@Injectable()
export class PgOAuthStateStore extends OAuthStateStore implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super()
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists connector_oauth_state (
         owner           text not null,
         connector_id    text not null,
         disconnected_at timestamptz null,
         outcome         jsonb null,
         outcome_at      timestamptz null,
         primary key (owner, connector_id)
       )`,
    )
  }

  async get(owner: string, connector: ConnectorId): Promise<ConnectorOAuthState> {
    const { rows } = await this.pool.query<StateRow>(
      `select disconnected_at, outcome, outcome_at from connector_oauth_state
        where owner = $1 and connector_id = $2`,
      [owner, connector],
    )
    const row = rows[0]
    if (!row) return { disconnected: false }
    return {
      disconnected: row.disconnected_at !== null,
      ...(row.outcome && row.outcome_at
        ? { outcome: { at: new Date(row.outcome_at).toISOString(), ...row.outcome } }
        : {}),
    }
  }

  async recordOutcome(owner: string, connector: ConnectorId, outcome: Outcome): Promise<void> {
    const { at, ...rest } = outcome
    await this.pool.query(
      `insert into connector_oauth_state (owner, connector_id, outcome, outcome_at)
       values ($1, $2, $3, $4)
       on conflict (owner, connector_id) do update
         set outcome = excluded.outcome, outcome_at = excluded.outcome_at`,
      [owner, connector, JSON.stringify(rest), at],
    )
  }

  async setDisconnected(owner: string, connector: ConnectorId, at: string | null): Promise<void> {
    await this.pool.query(
      `insert into connector_oauth_state (owner, connector_id, disconnected_at)
       values ($1, $2, $3)
       on conflict (owner, connector_id) do update set disconnected_at = excluded.disconnected_at`,
      [owner, connector, at],
    )
  }

  async clientRejection(connector: ConnectorId): Promise<string | null> {
    const { rows } = await this.pool.query<{ fingerprint: string | null }>(
      `select outcome->>'settings' as fingerprint from connector_oauth_state
        where owner = $1 and connector_id = $2`,
      [CLIENT_STATE_OWNER, connector],
    )
    return rows[0]?.fingerprint ?? null
  }

  async setClientRejection(connector: ConnectorId, fingerprint: string | null): Promise<void> {
    if (fingerprint === null) {
      await this.pool.query(
        `delete from connector_oauth_state where owner = $1 and connector_id = $2`,
        [CLIENT_STATE_OWNER, connector],
      )
      return
    }
    await this.pool.query(
      `insert into connector_oauth_state (owner, connector_id, outcome, outcome_at)
       values ($1, $2, $3, now())
       on conflict (owner, connector_id) do update
         set outcome = excluded.outcome, outcome_at = excluded.outcome_at`,
      [CLIENT_STATE_OWNER, connector, JSON.stringify({ settings: fingerprint })],
    )
  }
}
