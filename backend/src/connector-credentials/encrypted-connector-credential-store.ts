import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common'
import { Pool } from 'pg'
import {
  AAD_SCOPE_CONNECTOR,
  AAD_VERSION_BOUND,
  AAD_VERSION_LEGACY,
  credentialAad,
  open,
  openLegacyUnbound,
  seal,
} from '../core/crypto/aes-gcm'
import { PG_POOL } from '../core/db/database.module'
import {
  ConnectorCredentialStatus,
  ConnectorCredentialStore,
  ConnectorSecret,
  connectorSecretFrom,
  type StoredConnectorSecret,
} from './connector-credential'
import { runIdempotentDdl } from '../core/db/ddl'

// Master key injection token (bound to the parsed 32-byte buffer in connector-credentials.module).
export const CONNECTOR_MASTER_KEY = Symbol('CONNECTOR_MASTER_KEY')

interface CredentialRow {
  ciphertext: Buffer
  iv: Buffer
  auth_tag: Buffer
  aad_version: number
  updated_at: string
}

// The Associated Data a row's blob is sealed under: the row's primary key. A blob copied into a
// different (owner, connector_id) no longer authenticates, so write access to the table is not
// enough to read somebody else's connector secret.
function rowAad(owner: string, connectorId: string): string {
  return credentialAad(AAD_SCOPE_CONNECTOR, [owner, connectorId])
}

// Postgres + AES-256-GCM binding of `ConnectorCredentialStore` (per-user connector credentials). The
// plaintext (the tagged `ConnectorSecret` JSON) exists only transiently: sealed on `provide`, opened only on
// `read` (server-side, at call time). Nothing here returns or logs the master key or plaintext.
@Injectable()
export class EncryptedConnectorCredentialStore
  extends ConnectorCredentialStore
  implements OnApplicationBootstrap
{
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    // Null when CONNECTOR_SECRET_KEY is unset — see the terminal store for why an unconfigured
    // feature must not be a boot failure for the whole service.
    @Inject(CONNECTOR_MASTER_KEY) private readonly key: Buffer | null,
  ) {
    super()
  }

  // The single gate every plaintext path goes through, so "disabled" cannot become "stored
  // unencrypted". 503: nothing is broken, the feature is not switched on.
  private requireKey(): Buffer {
    if (!this.key) {
      throw new ServiceUnavailableException(
        'Connector credential storage is disabled: CONNECTOR_SECRET_KEY is not set. ' +
          'Set it to 64 hex characters (openssl rand -hex 32) to enable it.',
      )
    }
    return this.key
  }

  override writable(): boolean {
    return this.key !== null
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists connector_credential (
         owner        text not null,
         connector_id text not null,
         ciphertext   bytea not null,
         iv           bytea not null,
         auth_tag     bytea not null,
         created_at   timestamptz not null,
         updated_at   timestamptz not null,
         primary key (owner, connector_id)
       )`,
    )
    // See the terminal store: rows sealed before the binding existed carry no AAD, and which read
    // path to take is recorded in the schema rather than guessed at by retrying.
    await runIdempotentDdl(
      this.pool,
      `alter table connector_credential add column if not exists aad_version int not null default 0`,
    )
  }

  async provide(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    now: string,
  ): Promise<void> {
    const sealed = seal(
      JSON.stringify(connectorSecretFrom(secret)),
      this.requireKey(),
      rowAad(owner, connectorId),
    )
    await this.pool.query(
      `insert into connector_credential
         (owner, connector_id, ciphertext, iv, auth_tag, aad_version, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (owner, connector_id) do update
         set ciphertext = excluded.ciphertext, iv = excluded.iv, auth_tag = excluded.auth_tag,
             aad_version = excluded.aad_version, updated_at = excluded.updated_at`,
      [
        owner,
        connectorId,
        sealed.ciphertext,
        sealed.iv,
        sealed.authTag,
        AAD_VERSION_BOUND,
        now,
        now,
      ],
    )
  }

  async read(owner: string, connectorId: string): Promise<StoredConnectorSecret | null> {
    const key = this.requireKey()
    const { rows } = await this.pool.query<CredentialRow>(
      `select ciphertext, iv, auth_tag, aad_version, updated_at from connector_credential
        where owner = $1 and connector_id = $2`,
      [owner, connectorId],
    )
    if (!rows[0]) return null
    const { ciphertext, iv, auth_tag, aad_version, updated_at } = rows[0]
    const sealed = { ciphertext, iv, authTag: auth_tag }
    const plaintext =
      Number(aad_version) === AAD_VERSION_LEGACY
        ? openLegacyUnbound(sealed, key)
        : open(sealed, key, rowAad(owner, connectorId))
    return { secret: connectorSecretFrom(JSON.parse(plaintext)), updatedAt: updated_at }
  }

  async status(owner: string, connectorId: string): Promise<ConnectorCredentialStatus> {
    const { rows } = await this.pool.query<{ updated_at: string }>(
      `select updated_at from connector_credential where owner = $1 and connector_id = $2`,
      [owner, connectorId],
    )
    return rows[0] ? { configured: true, updatedAt: rows[0].updated_at } : { configured: false }
  }

  // `updated_at = $8` compares against the value `read()` or `status()` read back. Every write stores a
  // millisecond ISO string, so that value round-trips exactly.
  async replaceIfUnchanged(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    expectedUpdatedAt: string,
    now: string,
  ): Promise<boolean> {
    const sealed = seal(
      JSON.stringify(connectorSecretFrom(secret)),
      this.requireKey(),
      rowAad(owner, connectorId),
    )
    const { rowCount } = await this.pool.query(
      `update connector_credential
          set ciphertext = $3, iv = $4, auth_tag = $5, aad_version = $6, updated_at = $7
        where owner = $1 and connector_id = $2 and updated_at = $8`,
      [
        owner,
        connectorId,
        sealed.ciphertext,
        sealed.iv,
        sealed.authTag,
        AAD_VERSION_BOUND,
        now,
        expectedUpdatedAt,
      ],
    )
    return rowCount === 1
  }

  async revoke(owner: string, connectorId: string): Promise<void> {
    await this.pool.query(
      `delete from connector_credential where owner = $1 and connector_id = $2`,
      [owner, connectorId],
    )
  }
}
