import { randomUUID } from 'node:crypto'
import { Inject, Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { AUTH_METHODS, HOST_KEY_POLICIES, isOneOf } from './connection-profile'
import type { ConnectionProfile, ProfileInput } from './connection-profile'
import { ProfileStore } from './profile-store'
import { runIdempotentDdl } from '../core/db/ddl'

interface ProfileRow {
  id: string
  owner: string
  label: string
  host: string
  port: number
  ssh_user: string
  auth_method: string
  auth_ref: string
  host_key_policy: string
  // `pg` installs no timestamptz parser here (core/db/database.module.ts), so these arrive as `Date`.
  created_at: Date | string
  updated_at: Date | string
}

const COLUMNS = `id, owner, label, host, port, ssh_user, auth_method, auth_ref, host_key_policy,
                 created_at, updated_at`

// The enum columns are plain text, so a row edited outside the validator could hold any value; it
// fails loudly here rather than becoming a profile with an impossible union member.
function toProfile(r: ProfileRow): ConnectionProfile {
  if (!isOneOf(AUTH_METHODS, r.auth_method) || !isOneOf(HOST_KEY_POLICIES, r.host_key_policy)) {
    throw new Error(`connection_profile ${r.id} holds an invalid auth_method or host_key_policy`)
  }
  return {
    id: r.id,
    owner: r.owner,
    label: r.label,
    host: r.host,
    port: r.port,
    sshUser: r.ssh_user,
    authMethod: r.auth_method,
    authRef: r.auth_ref,
    hostKeyPolicy: r.host_key_policy,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }
}

// Postgres binding of `ProfileStore` (DESIGN-0022 §Data model `connection_profile`). Idempotent DDL at
// bootstrap (no credential column — the validator already rejects inlined secrets). Owner-scoped in SQL.
@Injectable()
export class PostgresProfileStore extends ProfileStore implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super()
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists connection_profile (
         id              text primary key,
         owner           text not null,
         label           text not null,
         host            text not null,
         port            integer not null,
         ssh_user        text not null,
         auth_method     text not null,
         auth_ref        text not null,
         host_key_policy text not null,
         created_at      timestamptz not null,
         updated_at      timestamptz not null
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists idx_connection_profile_owner on connection_profile(owner)`,
    )
  }

  async list(owner: string): Promise<ConnectionProfile[]> {
    const { rows } = await this.pool.query<ProfileRow>(
      `select ${COLUMNS}
         from connection_profile where owner = $1 order by created_at`,
      [owner],
    )
    return rows.map(toProfile)
  }

  async get(owner: string, id: string): Promise<ConnectionProfile> {
    const { rows } = await this.pool.query<ProfileRow>(
      `select ${COLUMNS}
         from connection_profile where id = $1 and owner = $2`,
      [id, owner],
    )
    if (!rows[0]) {
      throw new NotFoundException(`Profile not found: ${id}`)
    }
    return toProfile(rows[0])
  }

  async create(owner: string, input: ProfileInput, now: string): Promise<ConnectionProfile> {
    const id = `prof-${randomUUID()}`
    const { rows } = await this.pool.query<ProfileRow>(
      `insert into connection_profile (${COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning ${COLUMNS}`,
      [
        id,
        owner,
        input.label,
        input.host,
        input.port,
        input.sshUser,
        input.authMethod,
        input.authRef,
        input.hostKeyPolicy,
        now,
        now,
      ],
    )
    return toProfile(rows[0])
  }

  async update(
    owner: string,
    id: string,
    input: ProfileInput,
    now: string,
  ): Promise<ConnectionProfile> {
    // One statement with `returning`: a re-read after the update could race a concurrent delete
    // and report "not found" for a write that succeeded.
    const { rows } = await this.pool.query<ProfileRow>(
      `update connection_profile
          set label = $1, host = $2, port = $3, ssh_user = $4, auth_method = $5,
              auth_ref = $6, host_key_policy = $7, updated_at = $8
        where id = $9 and owner = $10
        returning ${COLUMNS}`,
      [
        input.label,
        input.host,
        input.port,
        input.sshUser,
        input.authMethod,
        input.authRef,
        input.hostKeyPolicy,
        now,
        id,
        owner,
      ],
    )
    if (!rows[0]) {
      throw new NotFoundException(`Profile not found: ${id}`)
    }
    return toProfile(rows[0])
  }

  async remove(owner: string, id: string): Promise<void> {
    const res = await this.pool.query(
      `delete from connection_profile where id = $1 and owner = $2`,
      [id, owner],
    )
    if (res.rowCount === 0) {
      throw new NotFoundException(`Profile not found: ${id}`)
    }
  }
}
