import {
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common'
import { Pool } from 'pg'
import {
  AAD_SCOPE_TERMINAL,
  AAD_VERSION_BOUND,
  AAD_VERSION_LEGACY,
  credentialAad,
  open,
  openLegacyUnbound,
  seal,
} from '../core/crypto/aes-gcm'
import { PG_POOL } from '../core/db/database.module'
import { CredentialStore, TerminalCredential } from './credential-store'
import { runIdempotentDdl } from '../core/db/ddl'

// Master key injection token (bound to the parsed 32-byte buffer in terminal.module).
export const TERMINAL_MASTER_KEY = Symbol('TERMINAL_MASTER_KEY')

interface CredentialRow {
  owner: string
  kind: string
  ciphertext: Buffer
  iv: Buffer
  auth_tag: Buffer
  aad_version: number
}

// The Associated Data a row's blob is sealed under: the row's own identity. A blob copied into a
// different (owner, authRef) no longer authenticates, so an actor with write access to the table
// cannot promote themselves to someone else's secret by moving the triple.
function rowAad(authRef: string, owner: string): string {
  return credentialAad(AAD_SCOPE_TERMINAL, [owner, authRef])
}

// Postgres + AES-256-GCM binding of `CredentialStore` (DESIGN-0022 §Data model `terminal_credential`).
// The plaintext secret exists only transiently: sealed on `provide`, opened only on `resolve` (at
// connect). Nothing here returns or logs the master key or a plaintext beyond the resolved value.
@Injectable()
export class EncryptedCredentialStore extends CredentialStore implements OnApplicationBootstrap {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    // Null when TERMINAL_SECRET_KEY is unset: credential custody is off and the rest of the API
    // still boots. Parsing this used to be `config.getOrThrow` at module construction, which made
    // an unconfigured feature a CrashLoop for the whole service.
    @Inject(TERMINAL_MASTER_KEY) private readonly key: Buffer | null,
  ) {
    super()
  }

  // Every path that would touch a plaintext goes through here, so "disabled" can never quietly
  // become "stored unencrypted". 503 rather than 500: nothing is broken, the feature is not on.
  private requireKey(): Buffer {
    if (!this.key) {
      throw new ServiceUnavailableException(
        'Terminal credential storage is disabled: TERMINAL_SECRET_KEY is not set. ' +
          'Set it to 64 hex characters (openssl rand -hex 32) to enable it.',
      )
    }
    return this.key
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists terminal_credential (
         auth_ref   text primary key,
         owner      text not null,
         kind       text not null,
         ciphertext bytea not null,
         iv         bytea not null,
         auth_tag   bytea not null,
         created_at timestamptz not null
       )`,
    )
    // Rows written before credential blobs were bound to their row carry no AAD and must keep
    // opening. Which path to take is recorded, not inferred: `default 0` marks every existing row
    // legacy, new writes record 1, and `resolve` dispatches on the column.
    await runIdempotentDdl(
      this.pool,
      `alter table terminal_credential add column if not exists aad_version int not null default 0`,
    )
  }

  // Refuses (rather than reassigning) when `authRef` already belongs to a different owner: the
  // `where` guard on the conflict update means a mismatched re-store updates and returns nothing, so
  // `rowCount` is 0 and we throw instead of silently taking over someone else's credential.
  async provide(
    authRef: string,
    owner: string,
    secret: TerminalCredential,
    now: string,
  ): Promise<void> {
    const sealed = seal(secret.value, this.requireKey(), rowAad(authRef, owner))
    const { rowCount } = await this.pool.query(
      `insert into terminal_credential
         (auth_ref, owner, kind, ciphertext, iv, auth_tag, aad_version, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (auth_ref) do update
         set kind = excluded.kind, ciphertext = excluded.ciphertext,
             iv = excluded.iv, auth_tag = excluded.auth_tag,
             aad_version = excluded.aad_version, created_at = excluded.created_at
       where terminal_credential.owner = excluded.owner`,
      [
        authRef,
        owner,
        secret.kind,
        sealed.ciphertext,
        sealed.iv,
        sealed.authTag,
        AAD_VERSION_BOUND,
        now,
      ],
    )
    if (!rowCount) {
      throw new ForbiddenException(`authRef ${authRef} is already owned by another user`)
    }
  }

  // Returns `undefined` — never the secret — when `authRef` exists but belongs to a different
  // owner, so a profile pointed at someone else's authRef cannot be used to open a session with
  // their credential. An unknown authRef still throws (fails closed, unrelated to ownership).
  async resolve(authRef: string, owner: string): Promise<TerminalCredential | undefined> {
    const key = this.requireKey()
    const { rows } = await this.pool.query<CredentialRow>(
      `select owner, kind, ciphertext, iv, auth_tag, aad_version
         from terminal_credential where auth_ref = $1`,
      [authRef],
    )
    if (!rows[0]) {
      throw new InternalServerErrorException(`No credential provisioned for authRef: ${authRef}`)
    }
    if (rows[0].owner !== owner) {
      return undefined
    }
    const { kind, ciphertext, iv, auth_tag, aad_version } = rows[0]
    const sealed = { ciphertext, iv, authTag: auth_tag }
    const value =
      Number(aad_version) === AAD_VERSION_LEGACY
        ? openLegacyUnbound(sealed, key)
        : open(sealed, key, rowAad(authRef, owner))
    return { kind: kind as TerminalCredential['kind'], value }
  }
}
