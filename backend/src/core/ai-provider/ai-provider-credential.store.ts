import {
  Inject,
  Injectable,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import { Pool } from 'pg'
import { AAD_SCOPE_AI_PROVIDER, credentialAad, open, seal } from '../crypto/aes-gcm'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'
import type { BackendSecret } from '../secrets/secret-store'

// Master key injection token (bound to CONNECTOR_SECRET_KEY, parsed, in ai-provider.module). Null when
// the variable is unset: persistence is then off, which is not a boot failure.
export const AI_PROVIDER_MASTER_KEY = Symbol('AI_PROVIDER_MASTER_KEY')

export const AI_PROVIDER_KEY_VARIABLE = 'CONNECTOR_SECRET_KEY'

// SecretStore reference of the platform Claude key (the builtin provider's authRef).
export const ANTHROPIC_AUTH_REF = 'anthropic.api-key'
const TABLE = 'ai_provider_credential'

export interface RestoredCredential {
  providerId: string
  authRef: string
  secret: BackendSecret
}
export interface UnrestoredCredential {
  providerId: string
  authRef: string
  reason: 'key-missing' | 'undecryptable'
}

interface CredentialRow {
  provider_id: string
  auth_ref: string
  auth_kind: BackendSecret['kind']
  ciphertext: Buffer
  iv: Buffer
  auth_tag: Buffer
}

// The AAD binds a blob to table + providerId + authRef: a ciphertext copied into another provider's
// row, or into another credential table, no longer authenticates.
function rowAad(providerId: string, authRef: string): string {
  return credentialAad(AAD_SCOPE_AI_PROVIDER, [TABLE, providerId, authRef])
}

// Custom AI-provider credentials, AES-256-GCM sealed in their own table (not a column of
// `ai_provider`, so the provider list can never carry them), under CONNECTOR_SECRET_KEY with a
// provider AAD scope. There is no key id and no rotation (REQ-0030 non-goal): changing or splitting
// the key makes every stored provider credential undecryptable; `loadAll` then reports them as
// unrestored and the operator re-enters them. Nothing here logs or returns the key or a plaintext.
@Injectable()
export class AiProviderCredentialStore implements OnModuleInit {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() @Inject(AI_PROVIDER_MASTER_KEY) private readonly key: Buffer | null = null,
  ) {}

  async onModuleInit(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists ai_provider_credential (
         provider_id text primary key,
         auth_ref    text not null,
         auth_kind   text not null,
         ciphertext  bytea not null,
         iv          bytea not null,
         auth_tag    bytea not null,
         updated_at  timestamptz not null default now()
       )`,
    )
  }

  // 503: nothing is broken, persistence is not switched on. Refusing beats keeping the credential in
  // memory only, where it would vanish at the next restart without anyone being told.
  // `q` lets the env import seal inside its one transaction (gateway.service.ts applyImport).
  async save(
    providerId: string,
    authRef: string,
    secret: BackendSecret,
    q: Pick<Pool, 'query'> = this.pool,
  ): Promise<void> {
    if (!this.key) {
      throw new ServiceUnavailableException(
        `AI provider credentials cannot be stored: ${AI_PROVIDER_KEY_VARIABLE} is not set. ` +
          'Set it to 64 hex characters (openssl rand -hex 32).',
      )
    }
    const sealed = seal(secret.value, this.key, rowAad(providerId, authRef))
    await q.query(
      `insert into ai_provider_credential
         (provider_id, auth_ref, auth_kind, ciphertext, iv, auth_tag, updated_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (provider_id) do update
         set auth_ref = excluded.auth_ref, auth_kind = excluded.auth_kind,
             ciphertext = excluded.ciphertext, iv = excluded.iv, auth_tag = excluded.auth_tag,
             updated_at = excluded.updated_at`,
      [providerId, authRef, secret.kind, sealed.ciphertext, sealed.iv, sealed.authTag],
    )
  }

  async remove(providerId: string): Promise<void> {
    await this.pool.query(`delete from ai_provider_credential where provider_id = $1`, [providerId])
  }

  // Open every row. One row that fails never stops the others; a failure carries the authRef only.
  async loadAll(): Promise<{ restored: RestoredCredential[]; unrestored: UnrestoredCredential[] }> {
    const { rows } = await this.pool.query<CredentialRow>(
      `select provider_id, auth_ref, auth_kind, ciphertext, iv, auth_tag from ai_provider_credential`,
    )
    const restored: RestoredCredential[] = []
    const unrestored: UnrestoredCredential[] = []
    for (const r of rows) {
      const ref = { providerId: r.provider_id, authRef: r.auth_ref }
      if (!this.key) {
        unrestored.push({ ...ref, reason: 'key-missing' })
        continue
      }
      try {
        const value = open(
          { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag },
          this.key,
          rowAad(r.provider_id, r.auth_ref),
        )
        restored.push({ ...ref, secret: { kind: r.auth_kind, value } })
      } catch {
        unrestored.push({ ...ref, reason: 'undecryptable' })
      }
    }
    return { restored, unrestored }
  }
}
