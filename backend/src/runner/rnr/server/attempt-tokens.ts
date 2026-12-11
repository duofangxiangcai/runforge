import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { sha256Hex } from '../../../core/util/sha256'

// Two tokens per Attempt (D-13.1, P9): the runner token (heartbeat, upload, result, model) readable only
// by the runner uid, and the model token (model only) the CLI gets. A token resolves to exactly one
// Attempt; the :3002 guard compares it with the path (FF-22). MGW's grantAttemptToken wraps `grant`
// with its purpose admission and permits; `verify` is the guard every :3002 handler applies.

export type TokenScope = 'heartbeat' | 'upload' | 'result' | 'model'
export type TokenRefusal = 'token-invalid' | 'token-scope' | 'revoked'
export type TokenCheck =
  | { ok: true; attemptId: string; runId: string; ticketRef?: string; kind: 'runner' | 'model' }
  | { ok: false; refusal: TokenRefusal }

const SCOPES: Record<'runner' | 'model', TokenScope[]> = {
  runner: ['heartbeat', 'upload', 'result', 'model'],
  model: ['model'],
}
// exp = duration Budget + grace (MGW §3); MGW passes its tokenGraceSec so the token and attempt_grant expire together
export const DEFAULT_TOKEN_GRACE_SEC = 600

export const hashToken = (t: string): string => sha256Hex(t)
const mint = (prefix: string): string => `${prefix}_${randomBytes(32).toString('base64url')}`

export class AttemptTokens {
  constructor(private readonly pool: Pool) {}

  async grant(a: {
    attemptId: string
    runId: string
    ticketRef?: string
    durationBudgetSec: number
    graceSec?: number
  }): Promise<{
    runnerToken: string
    modelToken: string
    exp: string
  }> {
    const runnerToken = mint('wbr')
    const modelToken = mint('wbm')
    const ttl = Math.min(a.durationBudgetSec + (a.graceSec ?? DEFAULT_TOKEN_GRACE_SEC), 23 * 3600)
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query(`delete from rnr_attempt_token where exp < now() - interval '7 days'`)
      // A re-grant for the same Attempt replaces its token pair: the earlier pair stops working at once.
      await client.query(
        `update rnr_attempt_token set revoked_at = now(), revoke_reason = 're-grant' where attempt_id = $1 and revoked_at is null`,
        [a.attemptId],
      )
      const { rows } = await client.query<{ exp: Date }>(
        `insert into rnr_attempt_token (token_hash, kind, scopes, attempt_id, run_id, ticket_ref, exp)
         values ($1, 'runner', $2, $5, $6, $7, now() + make_interval(secs => $8)),
                ($3, 'model',  $4, $5, $6, $7, now() + make_interval(secs => $8))
         returning exp`,
        [
          hashToken(runnerToken),
          SCOPES.runner,
          hashToken(modelToken),
          SCOPES.model,
          a.attemptId,
          a.runId,
          a.ticketRef ?? null,
          ttl,
        ],
      )
      await client.query('commit')
      return { runnerToken, modelToken, exp: rows[0].exp.toISOString() }
    } catch (e) {
      await client.query('rollback')
      throw e
    } finally {
      client.release()
    }
  }

  async verify(bearer: string, scope: TokenScope): Promise<TokenCheck> {
    if (!/^wb[rm]_[A-Za-z0-9_-]{20,}$/.test(bearer)) return { ok: false, refusal: 'token-invalid' }
    const { rows } = await this.pool.query<{
      kind: 'runner' | 'model'
      scopes: string[]
      attempt_id: string
      run_id: string
      ticket_ref: string | null
      revoked: boolean
      expired: boolean
    }>(
      `select kind, scopes, attempt_id, run_id, ticket_ref, revoked_at is not null as revoked, exp <= now() as expired
         from rnr_attempt_token where token_hash = $1`,
      [hashToken(bearer)],
    )
    const r = rows[0]
    if (!r) return { ok: false, refusal: 'token-invalid' }
    if (r.revoked || r.expired) return { ok: false, refusal: 'revoked' }
    if (!r.scopes.includes(scope)) return { ok: false, refusal: 'token-scope' }
    return {
      ok: true,
      attemptId: r.attempt_id,
      runId: r.run_id,
      kind: r.kind,
      ...(r.ticket_ref ? { ticketRef: r.ticket_ref } : {}),
    }
  }

  async revokeAttempt(attemptId: string, why: string): Promise<number> {
    const r = await this.pool.query(
      `update rnr_attempt_token set revoked_at = now(), revoke_reason = $2 where attempt_id = $1 and revoked_at is null`,
      [attemptId, why],
    )
    return r.rowCount ?? 0
  }

  async revokeRun(runId: string, why: string): Promise<number> {
    const r = await this.pool.query(
      `update rnr_attempt_token set revoked_at = now(), revoke_reason = $2 where run_id = $1 and revoked_at is null`,
      [runId, why],
    )
    return r.rowCount ?? 0
  }
}

export interface TokenVerifier {
  verify(
    bearer: string,
    scope: TokenScope,
  ): Promise<
    | { ok: true; attemptId: string; runId: string; ticketRef?: string }
    | { ok: false; refusal: TokenRefusal }
  >
}

export type GuardResult =
  | { ok: true; attemptId: string; runId: string; ticketRef?: string }
  | { ok: false; status: 401 | 403; message: string; tokenAttemptId?: string }

/** VEX §9.13: invalid / revoked / wrong-scope token 401; a token for another Attempt 403 (FF-22). */
export async function authorizeRunnerCall(
  tokens: TokenVerifier,
  authorization: string | undefined,
  scope: TokenScope,
  pathAttemptId: string,
): Promise<GuardResult> {
  const bearer = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1]
  if (!bearer) return { ok: false, status: 401, message: 'runner token required' }
  const c = await tokens.verify(bearer, scope)
  if (!c.ok) return { ok: false, status: 401, message: c.refusal }
  if (c.attemptId !== pathAttemptId)
    return {
      ok: false,
      status: 403,
      message: 'token is for another attempt',
      tokenAttemptId: c.attemptId,
    }
  return {
    ok: true,
    attemptId: c.attemptId,
    runId: c.runId,
    ...(c.ticketRef ? { ticketRef: c.ticketRef } : {}),
  }
}
