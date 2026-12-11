import type { Pool } from 'pg'
import { pgTestHarness } from '../core/testing/pg-test-harness'
import { applySetEdit, type ProjectRepositorySet, type SetEdit } from './project-repository-set'
import { ProjectRepositorySetStore } from './project-repository-set.store'
import { ProjectsRepo } from './projects.repo'

// Addendum 2026-11-05 "entering many repositories", E7: the rows a copy of a project takes, against
// a real database. A private schema, same reasoning as release-record.repo.pg.spec.ts;
// `project_member` references `users`, so the spec creates a minimal one first.
const SCHEMA = 'projects_repo_copy_spec'
const db = pgTestHarness({ schema: SCHEMA })

const ctx = { by: 'owner', at: '2026-11-04T10:00:00.000Z', bound: () => true }
const copier = { username: 'copier' } as Parameters<ProjectsRepo['copy']>[2]

function edited(set: ProjectRepositorySet, ...edits: SetEdit[]): ProjectRepositorySet {
  for (const edit of edits) {
    const out = applySetEdit(set, edit, ctx)
    if (!out.ok) throw new Error(out.errors.map((e) => e.reason).join('; '))
    set = out.set
  }
  return set
}

describe('ProjectsRepo.copy', () => {
  let pool: Pool
  let projects: ProjectsRepo
  let store: ProjectRepositorySetStore
  let copierId: number
  let otherId: number

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
    await pool.query(
      `create table if not exists users (id bigserial primary key, name text, email text,
         role text, archived_at timestamptz)`,
    )
    const users = await pool.query(
      `insert into users (name, email, role) values
         ('Copier', 'copier@de.example.com', 'Admin'), ('Other', 'other@de.example.com', 'CN Developer')
       returning id`,
    )
    copierId = Number(users.rows[0].id)
    otherId = Number(users.rows[1].id)
    projects = new ProjectsRepo(pool)
    store = new ProjectRepositorySetStore(pool)
    await projects.ensureTables()
    await store.ensureTables()
  })

  afterAll(async () => {
    await db.teardown()
  })

  async function source(key: string): Promise<number> {
    const p = await projects.create({ key, name: 'Source', description: 'About it' }, 'owner')
    await store.write(p.id, async (current) =>
      edited(
        current,
        {
          kind: 'repository',
          repo: 'workbench-demo/Docs',
          role: 'write',
          anchor: true,
          note: 'home',
        },
        {
          kind: 'repository',
          repo: 'workbench-demo/legacy',
          role: 'read',
          clone: { strategy: 'partial', paths: ['src'], historyDays: 30 },
        },
        { kind: 'line', line: 'default', refs: { 'workbench-demo/docs': 'develop' } },
        {
          kind: 'line',
          line: 'version/5.0',
          label: '5.0',
          refs: { 'workbench-demo/legacy': 'version/5' },
        },
        { kind: 'settings', repoCap: 5, repoTickets: true, intake: true },
      ),
    )
    await projects.addMember(p.id, otherId, 'owner')
    return p.id
  }

  // `repo_tickets` is off like `intake`: a repo-named ticket takes project rules only from the one
  // active project with it on that holds the repository (`resolveProjectRules`), so a copy with it
  // on would silently take the rules away from the source.
  it('copies the repositories, lines, refs and cap, with intake and repo tickets off', async () => {
    if (!db.ok) return
    const sourceId = await source('p-src')
    const copy = await projects.copy(sourceId, { key: 'p-copy', name: 'Source (copy)' }, copier)
    expect(copy?.project).toMatchObject({
      key: 'p-copy',
      name: 'Source (copy)',
      createdBy: 'copier',
    })
    expect(copy?.readRepositories).toEqual(['workbench-demo/legacy'])
    const from = await store.read(sourceId)
    const to = await store.read(copy!.project.id)
    expect(to?.settings).toEqual({
      ...from!.settings,
      intake: false,
      repoTickets: false,
      cloneBudgetBytes: null,
    })
    expect(to?.lines).toEqual(from?.lines)
    expect(to?.repositories).toEqual(from!.repositories.map((r) => ({ ...r, addedBy: 'copier' })))
    // The source is untouched.
    expect(from?.settings).toMatchObject({ intake: true, repoTickets: true })
  })

  // E-D3: the members are not copied, the copying admin is the only member.
  it('makes the copying admin the only member', async () => {
    if (!db.ok) return
    const sourceId = await source('p-src-members')
    const copy = await projects.copy(sourceId, { key: 'p-copy-members', name: 'C' }, copier)
    const members = await projects.listMembers(copy!.project.id)
    expect(members.map((m) => [m.userId, m.addedBy])).toEqual([[copierId, 'copier']])
    expect((await projects.listMembers(sourceId)).map((m) => m.userId)).toEqual([otherId])
  })

  it('answers null for a source that does not exist or is archived, and creates nothing', async () => {
    if (!db.ok) return
    const sourceId = await source('p-src-archived')
    await projects.archive(sourceId)
    await expect(
      projects.copy(sourceId, { key: 'p-copy-archived', name: 'C' }, copier),
    ).resolves.toBeNull()
    await expect(
      projects.copy(987654, { key: 'p-copy-missing', name: 'C' }, copier),
    ).resolves.toBeNull()
    expect(await projects.findByKey('p-copy-archived')).toBeNull()
    expect(await projects.findByKey('p-copy-missing')).toBeNull()
  })

  it('refuses a taken key with 409 and leaves no row behind', async () => {
    if (!db.ok) return
    const sourceId = await source('p-src-dup')
    await projects.create({ key: 'p-taken', name: 'Taken', description: '' }, 'owner')
    const rows = async () =>
      (
        await pool.query(
          `select (select count(*) from project)::int as projects,
                  (select count(*) from project_repository)::int as repos`,
        )
      ).rows[0]
    const before = await rows()
    await expect(projects.copy(sourceId, { key: 'p-taken', name: 'C' }, copier)).rejects.toThrow(
      'already exists',
    )
    expect(await rows()).toEqual(before)
  })

  it('refuses the copy for a caller without an active user row, and rolls it back whole', async () => {
    if (!db.ok) return
    const sourceId = await source('p-src-nouser')
    await expect(
      projects.copy(sourceId, { key: 'p-copy-nouser', name: 'C' }, { username: 'ghost' } as never),
    ).rejects.toThrow('no active user')
    expect(await projects.findByKey('p-copy-nouser')).toBeNull()
  })
})
