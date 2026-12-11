import type { Pool } from 'pg'
import type { ProjectLine } from './project-repository-set'
import { emptySet } from './project-repository-set.testing'
import { copyProjectSetRows, ProjectRepositorySetStore } from './project-repository-set.store'

const PROJECT = {
  id: '4',
  key: 'sampleapp',
  name: 'SampleApp',
  status: 'active',
  repo_cap: 5,
  intake: false,
  repo_tickets: false,
  clone_budget_bytes: null,
}

// A client that counts the queries in flight at once: pg 8 deprecates a second `query()` on one
// client before the first has settled, and pg 9 will refuse it.
function countingClient() {
  let inFlight = 0
  let most = 0
  const sqls: string[] = []
  const client = {
    query: jest.fn(async (sql: string) => {
      sqls.push(sql)
      inFlight++
      most = Math.max(most, inFlight)
      await new Promise((r) => setImmediate(r))
      inFlight--
      if (/from project where id/.test(sql)) return { rowCount: 1, rows: [PROJECT] }
      return { rowCount: 0, rows: [] }
    }),
    release: jest.fn(),
  }
  return { client, most: () => most, sqls }
}

describe('ProjectRepositorySetStore.write', () => {
  it('reads the set on its transaction client one query at a time', async () => {
    const { client, most, sqls } = countingClient()
    const pool = { connect: async () => client, query: jest.fn() } as unknown as Pool
    const store = new ProjectRepositorySetStore(pool)
    const written = await store.write(4, async (current) => ({
      ...emptySet(current),
      settings: { ...current.settings, repoCap: 4 },
    }))
    expect(written?.projectId).toBe(4)
    expect(sqls).toContain('commit')
    expect(most()).toBe(1)
  })

  // A bulk add writes hundreds of repositories in one edit (addendum 2026-11-05, E6): the rows go
  // in as one statement per table, not one per row, so the edit's cost does not grow in round trips.
  it('writes the rows of each table in one statement however many there are', async () => {
    const { client, sqls } = countingClient()
    const pool = { connect: async () => client, query: jest.fn() } as unknown as Pool
    const store = new ProjectRepositorySetStore(pool)
    const many = Array.from({ length: 250 }, (_, i) => ({
      repo: `workbench-demo/r${i}`,
      role: 'read' as const,
      anchor: false,
      clone: i === 0 ? { strategy: 'shallow' as const } : null,
      note: '',
      addedBy: 'admin',
      addedAt: '2026-11-05T00:00:00.000Z',
    }))
    await store.write(4, async (current) => ({
      ...current,
      repositories: many,
      lines: <ProjectLine[]>[
        {
          line: 'default',
          label: 'Default',
          isDefault: true,
          refs: { 'workbench-demo/r1': 'main' },
        },
        {
          line: 'v5',
          label: '5',
          isDefault: false,
          refs: { 'workbench-demo/r1': 'v5', 'workbench-demo/r2': 'v5' },
        },
      ],
    }))
    const calls = client.query.mock.calls as unknown as [string, unknown[]][]
    const inserts = calls.filter(([sql]) => /^\s*insert/i.test(sql))
    expect(sqls.filter((s) => /^\s*delete/i.test(s))).toHaveLength(3)
    expect(inserts).toHaveLength(3)
    const [repos, lines, refs] = inserts.map(([, values]) => values)
    // The project id once, then each row's values in order.
    expect(repos).toHaveLength(1 + 250 * 7)
    expect(repos.slice(0, 8)).toEqual([
      4,
      'workbench-demo/r0',
      'read',
      false,
      JSON.stringify({ strategy: 'shallow' }),
      '',
      'admin',
      '2026-11-05T00:00:00.000Z',
    ])
    expect(lines).toEqual([4, 'default', 'Default', true, 'v5', '5', false])
    expect(refs).toEqual([
      4,
      'default',
      'workbench-demo/r1',
      'main',
      'v5',
      'workbench-demo/r1',
      'v5',
      'v5',
      'workbench-demo/r2',
      'v5',
    ])
  })
})

// Addendum 2026-11-05, E7: a copy of a project copies the set's rows inside the copy's transaction.
// The statements live beside the ones that read and write the same tables; what they copy against
// a real database is pinned in projects.repo.pg.spec.ts.
describe('copyProjectSetRows', () => {
  it('copies lines, refs and repositories from one project to another and answers the read ones', async () => {
    const calls: unknown[][] = []
    const client = {
      query: jest.fn(async (_sql: string, values: unknown[]) => {
        calls.push(values)
        // The repository copy answers the rows it inserted.
        return calls.length === 3
          ? {
              rowCount: 3,
              rows: [
                { repo: 'workbench-demo/web', role: 'write' },
                { repo: 'workbench-demo/Legacy', role: 'read' },
                { repo: 'workbench-demo/api', role: 'read' },
              ],
            }
          : { rowCount: 1, rows: [] }
      }),
    }
    const out = await copyProjectSetRows(
      client as unknown as Parameters<typeof copyProjectSetRows>[0],
      3,
      8,
      'copier',
    )
    // Lines before the refs that reference them, then the repositories, named for the copier.
    expect(calls).toEqual([
      [3, 8],
      [3, 8],
      [3, 8, 'copier'],
    ])
    expect(out).toEqual({ readRepositories: ['workbench-demo/api', 'workbench-demo/Legacy'] })
  })
})
