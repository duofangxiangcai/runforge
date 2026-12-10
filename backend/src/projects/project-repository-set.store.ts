import { Inject, Injectable } from '@nestjs/common'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { runIdempotentDdl } from '../core/db/ddl'
import { isoFromDb } from '../core/util/iso'
import { byRepo } from '../core/util/same-repo'
import {
  DEFAULT_LINE,
  REPO_CAP_DEFAULT,
  REPO_CAP_MAX,
  type ProjectLine,
  type ProjectRepoClone,
  type ProjectRepository,
  type ProjectRepositorySet,
} from './project-repository-set'

// The tables of a project's repository set (design record 2026-11-04, §4.1). The set is read and
// written as one unit: an edit locks the project row, reads the whole set, and replaces its rows,
// so two edits of one project never interleave and every rule of `applySetEdit` holds for the set
// as a whole. Replacing them is three deletes and one insert per table, however many rows the set
// has (hundreds after a bulk add), so the cost of an edit does not grow in round trips.
//
// `project` itself belongs to `ProjectsRepo`; its three new columns are added here, beside the
// tables that need them, after `ProjectsRepo.ensureTables` created the table.
export async function ensureProjectRepositorySetTables(pool: Pool): Promise<void> {
  await runIdempotentDdl(
    pool,
    `alter table project add column if not exists repo_cap integer not null default ${REPO_CAP_DEFAULT}`,
  )
  await runIdempotentDdl(
    pool,
    `alter table project add column if not exists intake boolean not null default false`,
  )
  await runIdempotentDdl(
    pool,
    `alter table project add column if not exists repo_tickets boolean not null default false`,
  )
  // Replaced, not only added: a table created under an older `REPO_CAP_MAX` keeps its old range
  // otherwise, since an existing constraint makes the add a no-op. One statement, so the drop and
  // the add are atomic, and the DDL gate runs it again exactly when the bound in its text changes.
  await runIdempotentDdl(
    pool,
    `alter table project drop constraint if exists project_repo_cap_range,
       add constraint project_repo_cap_range check (repo_cap between 1 and ${REPO_CAP_MAX})`,
  )
  await runIdempotentDdl(
    pool,
    `
    create table if not exists project_repository (
      project_id bigint not null references project(id) on delete cascade,
      repo       text not null,
      role       text not null check (role in ('write', 'read')),
      anchor     boolean not null default false,
      clone      jsonb,
      note       text not null default '',
      added_by   text not null,
      added_at   timestamptz not null default now(),
      check (not anchor or role = 'write')
    )
  `,
  )
  await runIdempotentDdl(
    pool,
    `create unique index if not exists project_repository_repo
       on project_repository (project_id, lower(repo))`,
  )
  // At most one anchor per project.
  await runIdempotentDdl(
    pool,
    `create unique index if not exists project_repository_one_anchor
       on project_repository (project_id) where anchor`,
  )
  await runIdempotentDdl(
    pool,
    `
    create table if not exists project_line (
      project_id bigint not null references project(id) on delete cascade,
      line       text not null,
      label      text not null,
      is_default boolean not null default false,
      primary key (project_id, line)
    )
  `,
  )
  await runIdempotentDdl(
    pool,
    `create unique index if not exists project_line_one_default
       on project_line (project_id) where is_default`,
  )
  await runIdempotentDdl(
    pool,
    `
    create table if not exists project_line_ref (
      project_id bigint not null,
      line       text not null,
      repo       text not null,
      ref        text not null,
      primary key (project_id, line, repo),
      foreign key (project_id, line) references project_line(project_id, line) on delete cascade
    )
  `,
  )
  // Every project has the default line: the ones created before the table existed get it here,
  // every later one in the same statement that creates it (`ProjectsRepo.create`).
  await runIdempotentDdl(
    pool,
    `insert into project_line (project_id, line, label, is_default)
       select id, '${DEFAULT_LINE}', 'Default', true from project
     on conflict do nothing`,
  )
  // The clone budget (§6.3): null is no budget.
  await runIdempotentDdl(
    pool,
    `alter table project add column if not exists clone_budget_bytes bigint
       check (clone_budget_bytes is null or clone_budget_bytes > 0)`,
  )
  // The runner's last measured size of a repository's clone, per clone mode (`cloneModeKey`, §6.3).
  // Keyed by the repository, not the project: the same repository cloned the same way takes the
  // same room in every project that names it.
  await runIdempotentDdl(
    pool,
    `
    create table if not exists repository_clone_size (
      repo        text not null,
      mode        text not null,
      bytes       bigint not null check (bytes >= 0),
      measured_at timestamptz not null
    )
  `,
  )
  await runIdempotentDdl(
    pool,
    `create unique index if not exists repository_clone_size_key
       on repository_clone_size (lower(repo), mode)`,
  )
}

/** One measured clone size (`repository_clone_size`). */
export interface RepositoryCloneSize {
  repo: string
  mode: string
  bytes: number
  measuredAt: string
}

const SET_COLUMNS = 'id, key, name, status, repo_cap, intake, repo_tickets, clone_budget_bytes'

// The columns of the set's tables besides `project_id`, named once: the read, the replacing write
// and the copy of a project (`copyProjectSetRows`) all take them from here, and each row mapper
// below must answer every one of them, so a column added to a table cannot be dropped by one of
// those paths without the type check saying so.
const REPOSITORY_COLUMNS = [
  'repo',
  'role',
  'anchor',
  'clone',
  'note',
  'added_by',
  'added_at',
] as const
const LINE_COLUMNS = ['line', 'label', 'is_default'] as const
const LINE_REF_COLUMNS = ['line', 'repo', 'ref'] as const

type Row<C extends readonly string[]> = Record<C[number], unknown>

const repositoryRow = (r: ProjectRepository): Row<typeof REPOSITORY_COLUMNS> => ({
  repo: r.repo,
  role: r.role,
  anchor: r.anchor,
  clone: r.clone === null ? null : JSON.stringify(r.clone),
  note: r.note,
  added_by: r.addedBy,
  added_at: r.addedAt,
})

const lineRow = (l: ProjectLine): Row<typeof LINE_COLUMNS> => ({
  line: l.line,
  label: l.label,
  is_default: l.isDefault,
})

const lineRefRow = (line: string, repo: string, ref: string): Row<typeof LINE_REF_COLUMNS> => ({
  line,
  repo,
  ref,
})

// Rows per insert statement: far below Postgres' 65535 bind parameters at seven columns a row.
const INSERT_CHUNK = 1000

/** Inserts `rows` of one project into `table`, one statement per `INSERT_CHUNK` rows. */
async function insertRows<C extends readonly string[]>(
  client: Pick<PoolClient, 'query'>,
  table: string,
  columns: C,
  projectId: number,
  rows: readonly Row<C>[],
  casts: Partial<Record<C[number], string>> = {},
): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
    const chunk = rows.slice(start, start + INSERT_CHUNK)
    const values: unknown[] = [projectId]
    const tuples = chunk.map((row) => {
      const slots = columns.map((c: C[number]) => {
        values.push(row[c])
        return `$${values.length}${casts[c] ?? ''}`
      })
      return `($1, ${slots.join(', ')})`
    })
    await client.query(
      `insert into ${table} (project_id, ${columns.join(', ')}) values ${tuples.join(', ')}`,
      values,
    )
  }
}

/**
 * Copies the set's rows of project `from` to project `to` (addendum 2026-11-05, E7), on the
 * caller's transaction client: lines with label and default, their refs, and the repositories
 * with every column but `added_by`, which names `addedBy`: putting a read repository into the copy
 * (§6.4) is that caller's decision. Answers the read repositories it copied, sorted by name.
 */
export async function copyProjectSetRows(
  client: Pick<PoolClient, 'query'>,
  from: number,
  to: number,
  addedBy: string,
): Promise<{ readRepositories: string[] }> {
  const copied = (columns: readonly string[], over: Record<string, string> = {}) =>
    columns.map((c) => over[c] ?? c).join(', ')
  // Lines before their refs, which reference them.
  await client.query(
    `insert into project_line (project_id, ${LINE_COLUMNS.join(', ')})
     select $2, ${copied(LINE_COLUMNS)} from project_line where project_id = $1`,
    [from, to],
  )
  await client.query(
    `insert into project_line_ref (project_id, ${LINE_REF_COLUMNS.join(', ')})
     select $2, ${copied(LINE_REF_COLUMNS)} from project_line_ref where project_id = $1`,
    [from, to],
  )
  const repos = await client.query(
    `insert into project_repository (project_id, ${REPOSITORY_COLUMNS.join(', ')})
     select $2, ${copied(REPOSITORY_COLUMNS, { added_by: '$3' })}
       from project_repository where project_id = $1
     returning repo, role`,
    [from, to, addedBy],
  )
  const readRepositories = repos.rows
    .filter((r) => r.role === 'read')
    .map((r) => String(r.repo))
    .sort(byRepo)
  return { readRepositories }
}

@Injectable()
export class ProjectRepositorySetStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTables(): Promise<void> {
    await ensureProjectRepositorySetTables(this.pool)
  }

  /** The project's whole set, `null` when the project does not exist. */
  async read(projectId: number): Promise<ProjectRepositorySet | null> {
    const res = await this.pool.query(`select ${SET_COLUMNS} from project where id = $1`, [
      projectId,
    ])
    if (!res.rowCount) return null
    return this.readRows(this.pool, res.rows[0])
  }

  /**
   * The active project with exactly this key (§5.2), `null` when there is none. Keys are unique and
   * compared as stored: a ticket naming a project names it by its key, and nothing guesses.
   */
  async findActiveByKey(key: string): Promise<ProjectRepositorySet | null> {
    const res = await this.pool.query(
      `select ${SET_COLUMNS} from project where key = $1 and status = 'active'`,
      [key.trim()],
    )
    if (!res.rowCount) return null
    return this.readRows(this.pool, res.rows[0])
  }

  /** The active projects with `intake` on (§5.3): the ones this deployment takes tickets for. */
  async listIntakeSets(): Promise<ProjectRepositorySet[]> {
    const res = await this.pool.query(
      `select ${SET_COLUMNS} from project where status = 'active' and intake order by id`,
    )
    return Promise.all(res.rows.map((row) => this.readRows(this.pool, row)))
  }

  /**
   * The active projects whose rules reach a ticket naming `repo` (§4.2): `repo_tickets` on and `repo`
   * one of their write repositories. The caller decides what more than one means.
   */
  async listRepoTicketSets(repo: string): Promise<ProjectRepositorySet[]> {
    const res = await this.pool.query(
      `select ${SET_COLUMNS} from project p
        where p.status = 'active' and p.repo_tickets
          and exists (select 1 from project_repository r
                       where r.project_id = p.id and r.role = 'write'
                         and lower(r.repo) = lower($1))
        order by p.id`,
      [repo.trim()],
    )
    return Promise.all(res.rows.map((row) => this.readRows(this.pool, row)))
  }

  /**
   * One edit of a project's set, under a row lock on the project: `next` gets the set as it stands
   * and answers the set to store, or throws to roll back. `null` when the project does not exist
   * or is archived (an archived project is read-only, as `ProjectsRepo.update` holds).
   */
  async write(
    projectId: number,
    next: (current: ProjectRepositorySet) => Promise<ProjectRepositorySet>,
  ): Promise<ProjectRepositorySet | null> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const res = await client.query(
        `select ${SET_COLUMNS} from project where id = $1 and status = 'active' for update`,
        [projectId],
      )
      if (!res.rowCount) {
        await client.query('rollback')
        return null
      }
      const current = await this.readRows(client, res.rows[0])
      const set = await next(current)
      await this.replaceRows(client, projectId, set)
      await client.query('commit')
      return set
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  /**
   * Records the sizes one attempt's Pod measured (`AttemptResult.cloneSizes`), the newest per
   * repository and mode. An older measurement never replaces a newer one.
   */
  async recordCloneSizes(
    sizes: readonly { repo: string; mode: string; bytes: number }[],
    at: string,
  ): Promise<void> {
    for (const s of sizes) {
      await this.pool.query(
        `insert into repository_clone_size (repo, mode, bytes, measured_at) values ($1,$2,$3,$4)
         on conflict (lower(repo), mode) do update
           set repo = excluded.repo, bytes = excluded.bytes, measured_at = excluded.measured_at
           where repository_clone_size.measured_at <= excluded.measured_at`,
        [s.repo.toLowerCase(), s.mode, s.bytes, at],
      )
    }
  }

  /** The measured sizes of `repos`, every mode, ordered by repository and mode. */
  async cloneSizes(repos: readonly string[]): Promise<RepositoryCloneSize[]> {
    if (repos.length === 0) return []
    const res = await this.pool.query(
      `select repo, mode, bytes, measured_at from repository_clone_size
        where lower(repo) = any($1::text[]) order by lower(repo), mode`,
      [repos.map((r) => r.toLowerCase())],
    )
    return res.rows.map((r) => ({
      repo: String(r.repo),
      mode: String(r.mode),
      bytes: Number(r.bytes),
      measuredAt: isoFromDb(r.measured_at),
    }))
  }

  private async replaceRows(
    client: PoolClient,
    projectId: number,
    set: ProjectRepositorySet,
  ): Promise<void> {
    await client.query(
      `update project set repo_cap = $2, intake = $3, repo_tickets = $4, clone_budget_bytes = $5
        where id = $1`,
      [
        projectId,
        set.settings.repoCap,
        set.settings.intake,
        set.settings.repoTickets,
        set.settings.cloneBudgetBytes,
      ],
    )
    // Refs first (they reference lines), then lines and repositories. Each table's rows go in as
    // one statement: a bulk add writes hundreds of repositories in one edit.
    await client.query(`delete from project_line_ref where project_id = $1`, [projectId])
    await client.query(`delete from project_line where project_id = $1`, [projectId])
    await client.query(`delete from project_repository where project_id = $1`, [projectId])
    await insertRows(
      client,
      'project_repository',
      REPOSITORY_COLUMNS,
      projectId,
      set.repositories.map(repositoryRow),
      { clone: '::jsonb' },
    )
    await insertRows(client, 'project_line', LINE_COLUMNS, projectId, set.lines.map(lineRow))
    await insertRows(
      client,
      'project_line_ref',
      LINE_REF_COLUMNS,
      projectId,
      set.lines.flatMap((l) =>
        Object.entries(l.refs).map(([repo, ref]) => lineRefRow(l.line, repo, ref)),
      ),
    )
  }

  private async readRows(
    db: Pick<Pool | PoolClient, 'query'>,
    p: Record<string, unknown>,
  ): Promise<ProjectRepositorySet> {
    const projectId = Number(p.id)
    const reads = [
      `select ${REPOSITORY_COLUMNS.join(', ')} from project_repository
          where project_id = $1 order by added_at, repo`,
      `select ${LINE_COLUMNS.join(', ')} from project_line where project_id = $1
          order by is_default desc, line`,
      `select ${LINE_REF_COLUMNS.join(', ')} from project_line_ref where project_id = $1`,
    ]
    // On the pool the three reads run side by side. On one client (a `write`'s transaction) they
    // run one after another: pg 8 deprecates a query issued while the client still runs another.
    let rows: QueryResult[]
    if (db === this.pool) {
      rows = await Promise.all(reads.map((sql) => db.query(sql, [projectId])))
    } else {
      rows = []
      for (const sql of reads) rows.push(await db.query(sql, [projectId]))
    }
    const [repos, lines, refs] = rows
    return {
      projectId,
      key: String(p.key),
      name: String(p.name),
      status: p.status === 'archived' ? 'archived' : 'active',
      settings: {
        repoCap: Number(p.repo_cap ?? REPO_CAP_DEFAULT),
        intake: p.intake === true,
        repoTickets: p.repo_tickets === true,
        cloneBudgetBytes: p.clone_budget_bytes == null ? null : Number(p.clone_budget_bytes),
      },
      repositories: repos.rows.map(toRepository),
      lines: lines.rows.map((l): ProjectLine => {
        const line = String(l.line)
        return {
          line,
          label: String(l.label),
          isDefault: l.is_default === true,
          refs: Object.fromEntries(
            refs.rows
              .filter((r) => String(r.line) === line)
              .map((r) => [String(r.repo).toLowerCase(), String(r.ref)]),
          ),
        }
      }),
    }
  }
}

function toRepository(r: Record<string, unknown>): ProjectRepository {
  return {
    repo: String(r.repo),
    role: r.role === 'read' ? 'read' : 'write',
    anchor: r.anchor === true,
    clone: (r.clone as ProjectRepoClone | null) ?? null,
    note: typeof r.note === 'string' ? r.note : '',
    addedBy: String(r.added_by),
    addedAt: isoFromDb(r.added_at),
  }
}
