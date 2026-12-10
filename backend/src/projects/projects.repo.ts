import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { isoFromDb } from '../core/util/iso'
import type { Identity } from '../core/governance/identity'
import type {
  Project,
  ProjectCopy,
  ProjectCopyInput,
  ProjectInput,
  ProjectMember,
  ProjectUpdate,
} from './project.model'
import { DEFAULT_LINE } from './project-repository-set'
import { runIdempotentDdl } from '../core/db/ddl'
import { copyProjectSetRows } from './project-repository-set.store'

// The columns every project query selects or returns, in the order `toProject` reads them.
const PROJECT_COLUMNS = 'id, key, name, description, status, created_at, created_by'

// Persistence for projects + membership (DESIGN 2026-06-17 §3). Tables live in the pinned `app` schema
// (single-schema convention). Idempotent DDL via ensureTables(). Membership joins Identity→users by the
// `${username}@de.example.com` email convention shared by the demo seed and SSO upsert.
@Injectable()
export class ProjectsRepo {
  private readonly logger = new Logger(ProjectsRepo.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `
      create table if not exists project (
        id          bigserial primary key,
        key         text not null unique,
        name        text not null,
        description text not null default '',
        status      text not null default 'active',
        created_at  timestamptz not null default now(),
        created_by  text not null
      )
    `,
    )
    await runIdempotentDdl(
      this.pool,
      `
      create table if not exists project_member (
        project_id bigint not null references project(id) on delete cascade,
        user_id    bigint not null references users(id) on delete cascade,
        added_at   timestamptz not null default now(),
        added_by   text not null,
        primary key (project_id, user_id)
      )
    `,
    )
    this.logger.log('Ensured project + project_member tables exist')
  }

  async listAll(): Promise<Project[]> {
    const res = await this.pool.query(
      `select ${PROJECT_COLUMNS} from project where status = 'active' order by id`,
    )
    return res.rows.map(toProject)
  }

  async listForUser(identity: Identity): Promise<Project[]> {
    const res = await this.pool.query(
      `select ${PROJECT_COLUMNS} from project
        where status = 'active'
          and id in (select pm.project_id
                       from project_member pm join users u on u.id = pm.user_id
                      where lower(u.email) = lower($1) and u.archived_at is null)
        order by id`,
      [emailForIdentity(identity)],
    )
    return res.rows.map(toProject)
  }

  async getById(id: number): Promise<Project | null> {
    const res = await this.pool.query(`select ${PROJECT_COLUMNS} from project where id = $1`, [id])
    return res.rowCount ? toProject(res.rows[0]) : null
  }

  async findByKey(key: string): Promise<Project | null> {
    const res = await this.pool.query(`select ${PROJECT_COLUMNS} from project where key = $1`, [
      key,
    ])
    return res.rowCount ? toProject(res.rows[0]) : null
  }

  // The controller's findByKey pre-check is a courtesy, not the guarantee: two concurrent writes can
  // both pass it, and the loser hits the unique index. That is mapped to the same 409 here.
  async create(input: ProjectInput, createdBy: string): Promise<Project> {
    try {
      // The default line comes in the same statement (design record 2026-11-04, §4.1): a project
      // never exists without it. `project_line` is created at boot (`ProjectRepositorySetStore`).
      const res = await this.pool.query(
        `with p as (
           insert into project (key, name, description, created_by) values ($1,$2,$3,$4)
           returning ${PROJECT_COLUMNS}
         ), l as (
           insert into project_line (project_id, line, label, is_default)
           select id, '${DEFAULT_LINE}', 'Default', true from p
         )
         select * from p`,
        [input.key, input.name, input.description, createdBy],
      )
      return toProject(res.rows[0])
    } catch (err) {
      throw mapDuplicateKey(err, input.key)
    }
  }

  /**
   * A copy of an active project (addendum 2026-11-05, E7), in one transaction: a new project with
   * the given key and name, the source's cap, its lines with their labels and default, the line
   * refs, and its repositories with role, anchor, clone strategy and note (`copyProjectSetRows`,
   * beside the store that owns those tables). `intake` and `repo_tickets` are off: two projects
   * taking the same tickets is what §5.3 keeps apart, and a repo-named ticket takes project rules
   * only from the ONE active project with `repo_tickets` on that holds the repository as write
   * (`resolveProjectRules`), so a copy with the switch on would silently take them from the source.
   * The members are not copied: the caller becomes the only one (E-D3). The description and the
   * clone budget are not part of the copy. `null` when the source does not exist or is archived.
   *
   * The answer names the read repositories the copy took, for the audit (§6.4).
   */
  async copy(
    sourceId: number,
    input: ProjectCopyInput,
    identity: Identity,
  ): Promise<ProjectCopy | null> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      // A share lock: an edit of the source's set holds the row `for update`, so the copy reads
      // the set as one edit left it, never half of one.
      const source = await client.query(
        `select id from project where id = $1 and status = 'active' for share`,
        [sourceId],
      )
      if (!source.rowCount) {
        await client.query('rollback')
        return null
      }
      const res = await client.query(
        `insert into project (key, name, description, created_by, repo_cap, intake, repo_tickets)
         select $2, $3, '', $4, repo_cap, $5, $6
           from project where id = $1
         returning ${PROJECT_COLUMNS}`,
        [sourceId, input.key, input.name, identity.username, false, false],
      )
      const project = toProject(res.rows[0])
      const { readRepositories } = await copyProjectSetRows(
        client,
        sourceId,
        project.id,
        identity.username,
      )
      const member = await client.query(
        `insert into project_member (project_id, user_id, added_by)
         select $1, u.id, $2 from users u
          where lower(u.email) = lower($3) and u.archived_at is null
          order by u.id limit 1`,
        [project.id, identity.username, emailForIdentity(identity)],
      )
      if (!member.rowCount) {
        throw new ConflictException(
          `${identity.username} has no active user record, so the copy would have no member`,
        )
      }
      await client.query('commit')
      return { project, readRepositories }
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw mapDuplicateKey(err, input.key)
    } finally {
      client.release()
    }
  }

  // Active projects only, like `archive`: an archived project is read-only, so it cannot be
  // renamed. An archived id answers null, which the controller reports as not found. The key is
  // never written: it is immutable (design record 2026-11-04, §4.1), since tickets name a project
  // by it.
  async update(id: number, input: ProjectUpdate): Promise<Project | null> {
    const res = await this.pool.query(
      `update project set name = $1, description = $2
        where id = $3 and status = 'active'
       returning ${PROJECT_COLUMNS}`,
      [input.name, input.description, id],
    )
    return res.rowCount ? toProject(res.rows[0]) : null
  }

  async archive(id: number): Promise<boolean> {
    const res = await this.pool.query(
      `update project set status = 'archived' where id = $1 and status = 'active'`,
      [id],
    )
    return (res.rowCount ?? 0) > 0
  }

  async listMembers(projectId: number): Promise<ProjectMember[]> {
    const res = await this.pool.query(
      `select pm.project_id, pm.user_id, u.name, u.email, u.role, pm.added_at, pm.added_by
         from project_member pm join users u on u.id = pm.user_id
        where pm.project_id = $1 order by u.name`,
      [projectId],
    )
    return res.rows.map(toMember)
  }

  async addMember(projectId: number, userId: number, addedBy: string): Promise<'added' | 'exists'> {
    const res = await this.pool.query(
      `insert into project_member (project_id, user_id, added_by) values ($1,$2,$3)
       on conflict (project_id, user_id) do nothing`,
      [projectId, userId, addedBy],
    )
    return (res.rowCount ?? 0) > 0 ? 'added' : 'exists'
  }

  async removeMember(projectId: number, userId: number): Promise<boolean> {
    const res = await this.pool.query(
      `delete from project_member where project_id = $1 and user_id = $2`,
      [projectId, userId],
    )
    return (res.rowCount ?? 0) > 0
  }

  async isMember(identity: Identity, projectId: number): Promise<boolean> {
    const res = await this.pool.query(
      `select 1 from project_member pm join users u on u.id = pm.user_id
        where pm.project_id = $1 and lower(u.email) = lower($2)
          and u.archived_at is null limit 1`,
      [projectId, emailForIdentity(identity)],
    )
    return (res.rowCount ?? 0) > 0
  }

  async userExists(userId: number): Promise<boolean> {
    const res = await this.pool.query(`select 1 from users where id = $1`, [userId])
    return (res.rowCount ?? 0) > 0
  }
}

// Ids are `bigserial` and arrive from pg as strings; they are read as JS numbers, which is exact up
// to 2^53 (Number.MAX_SAFE_INTEGER). A project or user table that size is not a realistic concern
// for this directory, and the API contract (`Project.id: number`, ParseIntPipe) assumes the same.
function toProject(r: Record<string, unknown>): Project {
  return {
    id: Number(r.id),
    key: String(r.key),
    name: String(r.name),
    description: typeof r.description === 'string' ? r.description : '',
    status: r.status === 'archived' ? 'archived' : 'active',
    createdAt: isoFromDb(r.created_at),
    createdBy: String(r.created_by),
  }
}

function toMember(r: Record<string, unknown>): ProjectMember {
  return {
    projectId: Number(r.project_id),
    userId: Number(r.user_id),
    name: String(r.name),
    email: String(r.email),
    role: String(r.role),
    addedAt: isoFromDb(r.added_at),
    addedBy: String(r.added_by),
  }
}

// Map a Postgres unique-violation (the project.key index) to a 409, mirroring UsersService's
// mapDuplicateEmail. Any other error is returned unchanged for the caller to rethrow.
function mapDuplicateKey(err: unknown, key: string): unknown {
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === '23505') {
    return new ConflictException(`Project key already exists: ${key}`)
  }
  return err
}

function emailForIdentity(identity: Identity): string {
  return `${identity.username}@de.example.com`
}
