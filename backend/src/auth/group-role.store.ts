import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { runIdempotentDdl } from '../core/db/ddl'

export interface GroupRoleRow {
  groupPath: string
  role: string
  updatedAt: string
  updatedBy: string
}

interface Row {
  group_path: string
  role: string
  updated_at: string | Date
  updated_by: string
}

// The Keycloak group -> workbench role mapping. This table IS the granting lever: there is no
// per-account role write anywhere in the system, so changing who is Admin means changing a row here
// (or changing who is in the group, which is Keycloak's side).
@Injectable()
export class GroupRoleStore implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists sso_group_role (
         group_path text primary key,
         role       text not null,
         updated_at timestamptz not null,
         updated_by text not null
       )`,
    )
  }

  async list(): Promise<GroupRoleRow[]> {
    const { rows } = await this.pool.query<Row>(
      'select group_path, role, updated_at, updated_by from sso_group_role order by group_path',
    )
    return rows.map(toRow)
  }

  async mapping(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const r of await this.list()) {
      out[r.groupPath] = r.role
    }
    return out
  }

  async upsert(groupPath: string, role: string, updatedBy: string): Promise<GroupRoleRow> {
    const { rows } = await this.pool.query<Row>(
      `insert into sso_group_role (group_path, role, updated_at, updated_by)
         values ($1, $2, $3, $4)
       on conflict (group_path) do update
         set role = excluded.role, updated_at = excluded.updated_at, updated_by = excluded.updated_by
       returning group_path, role, updated_at, updated_by`,
      [groupPath, role, new Date().toISOString(), updatedBy],
    )
    return toRow(rows[0])
  }

  async clear(groupPath: string): Promise<void> {
    await this.pool.query('delete from sso_group_role where group_path = $1', [groupPath])
  }
}

function toRow(row: Row): GroupRoleRow {
  return {
    groupPath: row.group_path,
    role: row.role,
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedBy: row.updated_by,
  }
}
