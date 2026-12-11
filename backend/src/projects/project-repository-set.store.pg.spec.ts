import type { Pool } from 'pg'
import { pgTestHarness } from '../core/testing/pg-test-harness'
import {
  applySetEdit,
  REPO_CAP_MAX,
  type ProjectRepositorySet,
  type SetEdit,
} from './project-repository-set'
import { ProjectRepositorySetStore } from './project-repository-set.store'
import { ProjectsRepo } from './projects.repo'

// A private schema, same reasoning as release-record.repo.pg.spec.ts. `project_member` references
// `users`, so the spec creates a minimal one first.
const SCHEMA = 'project_repository_set_store_spec'
const db = pgTestHarness({ schema: SCHEMA })

const ctx = { by: 'admin', at: '2026-11-04T10:00:00.000Z', bound: () => true }

function edited(set: ProjectRepositorySet, ...edits: SetEdit[]): ProjectRepositorySet {
  for (const edit of edits) {
    const out = applySetEdit(set, edit, ctx)
    if (!out.ok) throw new Error(out.errors.map((e) => e.reason).join('; '))
    set = out.set
  }
  return set
}

describe('ProjectRepositorySetStore', () => {
  let pool: Pool
  let projects: ProjectsRepo
  let store: ProjectRepositorySetStore

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
    await pool.query(
      `create table if not exists users (id bigserial primary key, name text, email text,
         role text, archived_at timestamptz)`,
    )
    projects = new ProjectsRepo(pool)
    store = new ProjectRepositorySetStore(pool)
    await projects.ensureTables()
    await store.ensureTables()
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('creates every project with the default line and the default settings', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'p-default', name: 'P', description: '' }, 'admin')
    const set = await store.read(p.id)
    expect(set).toMatchObject({
      key: 'p-default',
      settings: { repoCap: 3, intake: false, repoTickets: false },
      repositories: [],
      lines: [{ line: 'default', label: 'Default', isDefault: true, refs: {} }],
    })
  })

  // Review round 3: the cap's range constraint follows `REPO_CAP_MAX` on a table that already holds
  // an older one, instead of being created once with the column and never again.
  it('replaces an older repo_cap range constraint with the current upper bound', async () => {
    if (!db.ok) return
    await pool.query(
      `alter table project drop constraint if exists project_repo_cap_range,
         add constraint project_repo_cap_range check (repo_cap between 1 and 3)`,
    )
    const p = await projects.create({ key: 'p-cap', name: 'P', description: '' }, 'admin')
    await expect(
      pool.query('update project set repo_cap = $2 where id = $1', [p.id, REPO_CAP_MAX]),
    ).rejects.toThrow(/project_repo_cap_range/)
    await store.ensureTables()
    await pool.query('update project set repo_cap = $2 where id = $1', [p.id, REPO_CAP_MAX])
    await expect(
      pool.query('update project set repo_cap = $2 where id = $1', [p.id, REPO_CAP_MAX + 1]),
    ).rejects.toThrow(/project_repo_cap_range/)
    await expect(
      pool.query('update project set repo_cap = 0 where id = $1', [p.id]),
    ).rejects.toThrow(/project_repo_cap_range/)
  })

  it('writes a whole set and reads it back, refs keyed in lower case', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'p-write', name: 'P', description: '' }, 'admin')
    const written = await store.write(p.id, async (current) =>
      edited(
        current,
        { kind: 'repository', repo: 'workbench-demo/Docs', role: 'write', anchor: true },
        {
          kind: 'repository',
          repo: 'workbench-demo/legacy',
          role: 'read',
          clone: { strategy: 'shallow' },
        },
        { kind: 'line', line: 'default', refs: { 'workbench-demo/docs': 'develop' } },
        {
          kind: 'line',
          line: 'version/5.0',
          label: '5.0',
          refs: { 'workbench-demo/legacy': 'version/5' },
        },
        { kind: 'settings', repoCap: 5, repoTickets: true },
      ),
    )
    const read = await store.read(p.id)
    expect(read).toEqual(written)
    expect(read?.lines[0].refs).toEqual({ 'workbench-demo/docs': 'develop' })
  })

  it('finds the sets whose rules reach a repo-named ticket: active, repo_tickets on, write member', async () => {
    if (!db.ok) return
    const on = await projects.create({ key: 'p-on', name: 'P', description: '' }, 'admin')
    const off = await projects.create({ key: 'p-off', name: 'P', description: '' }, 'admin')
    const reader = await projects.create({ key: 'p-read', name: 'P', description: '' }, 'admin')
    await store.write(on.id, async (s) =>
      edited(
        s,
        { kind: 'repository', repo: 'workbench-demo/shared', role: 'write' },
        { kind: 'settings', repoTickets: true },
      ),
    )
    await store.write(off.id, async (s) =>
      edited(s, { kind: 'repository', repo: 'workbench-demo/shared', role: 'write' }),
    )
    await store.write(reader.id, async (s) =>
      edited(
        s,
        { kind: 'repository', repo: 'workbench-demo/shared', role: 'read' },
        { kind: 'settings', repoTickets: true },
      ),
    )
    const sets = await store.listRepoTicketSets('workbench-demo/shared')
    expect(sets.map((s) => s.key)).toEqual(['p-on'])
  })

  it('refuses a second anchor and a read anchor in the database as well', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'p-guard', name: 'P', description: '' }, 'admin')
    await expect(
      pool.query(
        `insert into project_repository (project_id, repo, role, anchor, added_by)
         values ($1, 'workbench-demo/r', 'read', true, 'x')`,
        [p.id],
      ),
    ).rejects.toThrow()
    await pool.query(
      `insert into project_repository (project_id, repo, role, anchor, added_by)
       values ($1, 'workbench-demo/a', 'write', true, 'x')`,
      [p.id],
    )
    await expect(
      pool.query(
        `insert into project_repository (project_id, repo, role, anchor, added_by)
         values ($1, 'workbench-demo/b', 'write', true, 'x')`,
        [p.id],
      ),
    ).rejects.toThrow()
  })

  it('rolls back an edit whose callback throws, and answers null for an archived project', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'p-roll', name: 'P', description: '' }, 'admin')
    await expect(
      store.write(p.id, async () => {
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    expect((await store.read(p.id))?.lines).toHaveLength(1)
    await projects.archive(p.id)
    await expect(store.write(p.id, async (s) => s)).resolves.toBeNull()
  })

  it('stores the clone budget with the settings', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'p-budget', name: 'P', description: '' }, 'admin')
    await store.write(p.id, async (s) =>
      edited(s, { kind: 'settings', cloneBudgetBytes: 5_000_000_000 }),
    )
    expect((await store.read(p.id))?.settings.cloneBudgetBytes).toBe(5_000_000_000)
  })

  // Design record 2026-11-04 §6.3: the runner's last measured size per repository and clone mode.
  // A project ticket names its project by key (design record 2026-11-04, §5.2): the intake and the
  // ticket checks read the active project with exactly that key, and the intake every active one
  // with intake on.
  it('finds an active project by its exact key and lists the ones taking tickets', async () => {
    if (!db.ok) return
    const p = await projects.create({ key: 'P-Intake', name: 'P', description: '' }, 'admin')
    expect(await store.findActiveByKey('P-Intake')).toMatchObject({ projectId: p.id })
    expect(await store.findActiveByKey('p-intake')).toBeNull()
    expect((await store.listIntakeSets()).map((s) => s.key)).not.toContain('P-Intake')
    await store.write(p.id, async (cur) => edited(cur, { kind: 'settings', intake: true }))
    expect((await store.listIntakeSets()).map((s) => s.key)).toContain('P-Intake')
    await projects.archive(p.id)
    expect(await store.findActiveByKey('P-Intake')).toBeNull()
    expect((await store.listIntakeSets()).map((s) => s.key)).not.toContain('P-Intake')
  })

  it('keeps the newest measured size per repository and mode, case-insensitively', async () => {
    if (!db.ok) return
    await store.recordCloneSizes(
      [{ repo: 'workbench-demo/Legacy', mode: 'shallow', bytes: 10 }],
      '2026-11-04T10:00:00.000Z',
    )
    await store.recordCloneSizes(
      [
        { repo: 'workbench-demo/legacy', mode: 'shallow', bytes: 12 },
        { repo: 'workbench-demo/legacy', mode: 'full', bytes: 99 },
      ],
      '2026-11-04T11:00:00.000Z',
    )
    const sizes = await store.cloneSizes(['workbench-demo/legacy', 'workbench-demo/none'])
    expect(sizes).toEqual([
      {
        repo: 'workbench-demo/legacy',
        mode: 'full',
        bytes: 99,
        measuredAt: '2026-11-04T11:00:00.000Z',
      },
      {
        repo: 'workbench-demo/legacy',
        mode: 'shallow',
        bytes: 12,
        measuredAt: '2026-11-04T11:00:00.000Z',
      },
    ])
  })
})
