import { ConflictException } from '@nestjs/common'
import type { Pool } from 'pg'
import { ProjectsRepo } from './projects.repo'

const ROW = {
  id: '7',
  key: 'k',
  name: 'n',
  description: '',
  status: 'active',
  created_at: new Date('2026-06-17T00:00:00.000Z'),
  created_by: 'admin',
}

function repoOver(query: jest.Mock): ProjectsRepo {
  return new ProjectsRepo({ query } as unknown as Pool)
}

const uniqueViolation = Object.assign(new Error('duplicate key value'), { code: '23505' })

// The controller's findByKey pre-check races: two concurrent writes can both pass it, and the loser
// hit the unique index as a raw 23505, a 500. The repo maps it to the same 409 the pre-check gives.
describe('ProjectsRepo, the unique key under a race', () => {
  it('create maps a unique violation to 409', async () => {
    const repo = repoOver(jest.fn().mockRejectedValue(uniqueViolation))
    await expect(repo.create({ key: 'k', name: 'n', description: '' }, 'admin')).rejects.toThrow(
      ConflictException,
    )
  })

  it('rethrows any other error unchanged', async () => {
    const down = new Error('connection refused')
    const repo = repoOver(jest.fn().mockRejectedValue(down))
    await expect(repo.create({ key: 'k', name: 'n', description: '' }, 'admin')).rejects.toBe(down)
  })
})

// Archive is a soft delete and the rest of the layer treats an archived project as gone (addMember
// refuses it, listAll hides it). Update used to rename one anyway.
describe('ProjectsRepo.update, archived projects', () => {
  it('only matches an active project', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 1, rows: [ROW] })
    await repoOver(query).update(7, { name: 'n', description: '' })
    expect(query.mock.calls[0][0]).toMatch(/where id = \$3 and status = 'active'/)
  })

  it('answers null when no active row matched', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 0, rows: [] })
    await expect(repoOver(query).update(7, { name: 'n', description: '' })).resolves.toBe(null)
  })
})

// The key is immutable (design record 2026-11-04, §4.1): tickets and other deployments name a
// project by it, so an update writes the name and the description only.
describe('ProjectsRepo.update, the key', () => {
  it('never writes the key', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 1, rows: [ROW] })
    await repoOver(query).update(7, { name: 'n', description: 'd' })
    expect(query.mock.calls[0][0]).not.toMatch(/key\s*=/)
    expect(query.mock.calls[0][1]).toEqual(['n', 'd', 7])
  })
})

// Every project has the default line (§4.1), created in the statement that creates the project.
describe('ProjectsRepo.create, the default line', () => {
  it('inserts the default line with the project', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 1, rows: [ROW] })
    await repoOver(query).create({ key: 'k', name: 'n', description: '' }, 'admin')
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][0]).toMatch(/insert into project_line/)
    expect(query.mock.calls[0][0]).toMatch(/'default'/)
  })
})

// An archived user is out of the directory; their project membership must not keep granting access.
describe('ProjectsRepo, archived users', () => {
  const identity = { username: 'gone' } as Parameters<ProjectsRepo['isMember']>[0]

  it('isMember ignores archived users', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 0, rows: [] })
    await repoOver(query).isMember(identity, 7)
    expect(query.mock.calls[0][0]).toMatch(/u\.archived_at is null/)
  })

  it('listForUser ignores archived users', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 0, rows: [] })
    await repoOver(query).listForUser(identity)
    expect(query.mock.calls[0][0]).toMatch(/u\.archived_at is null/)
  })
})

// Addendum 2026-11-05 "entering many repositories", E7: a copy is one transaction on one client.
// Without a database this pins what the transaction is made of: the order of its statements, what
// each is given, and how it ends. What the statements copy (the rows, the columns, the source's cap,
// the member join, the share lock) is pinned against a real database in projects.repo.pg.spec.ts
// only, as is the store's half (`copyProjectSetRows`, whose parameters project-repository-set.store.spec.ts
// pins).
describe('ProjectsRepo.copy', () => {
  const admin = { username: 'admin' } as Parameters<ProjectsRepo['copy']>[2]
  const COPY_ROW = { ...ROW, id: '8', key: 'p-copy', name: 'P (copy)' }
  const BEGIN = 0
  const SOURCE = 1
  const PROJECT = 2
  const MEMBER = 6

  // A client answering by the position of the statement: the source lookup finds `source` rows,
  // the project insert answers the new row (or throws `insert`), the repository copy answers the
  // rows it copied, the member insert adds `member` rows.
  function harness(over: { source?: number; member?: number; insert?: Error } = {}) {
    const calls: { sql: string; params: unknown[] }[] = []
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        const at = calls.push({ sql, params: params ?? [] }) - 1
        if (at === SOURCE) return { rowCount: over.source ?? 1, rows: [{ id: '3' }] }
        if (at === PROJECT && sql !== 'rollback') {
          if (over.insert) throw over.insert
          return { rowCount: 1, rows: [COPY_ROW] }
        }
        if (at === 5) {
          return {
            rowCount: 2,
            rows: [
              { repo: 'workbench-demo/docs', role: 'write' },
              { repo: 'workbench-demo/legacy', role: 'read' },
            ],
          }
        }
        if (at === MEMBER) return { rowCount: over.member ?? 1, rows: [] }
        return { rowCount: 1, rows: [] }
      }),
      release: jest.fn(),
    }
    const pool = { connect: jest.fn(async () => client), query: jest.fn() }
    return { repo: new ProjectsRepo(pool as unknown as Pool), calls, client, pool }
  }

  it('creates the copy, copies the set and adds the caller, in one transaction', async () => {
    const { repo, calls, client, pool } = harness()
    const out = await repo.copy(3, { key: 'p-copy', name: 'P (copy)' }, admin)
    expect(out).toEqual({
      project: expect.objectContaining({ id: 8, key: 'p-copy', name: 'P (copy)' }),
      readRepositories: ['workbench-demo/legacy'],
    })
    expect(pool.query).not.toHaveBeenCalled()
    expect(client.release).toHaveBeenCalledTimes(1)
    expect(calls.map((c) => c.params)).toEqual([
      [],
      [3],
      [3, 'p-copy', 'P (copy)', 'admin', false, false],
      // Lines, refs, repositories: from the source to the copy, named for the caller.
      [3, 8],
      [3, 8],
      [3, 8, 'admin'],
      [8, 'admin', 'admin@de.example.com'],
      [],
    ])
    expect(calls[BEGIN].sql).toBe('begin')
    expect(calls.at(-1)?.sql).toBe('commit')
  })

  // `intake` and `repo_tickets` are never taken from the source: two projects taking the same
  // tickets is what §5.3 keeps apart, and a repo-named ticket takes project rules only from the one
  // active project with `repo_tickets` on that holds the repository (`resolveProjectRules`), so a
  // copy with the switch on would silently take them away from the source.
  it('creates the copy with intake and repo tickets off', async () => {
    const { repo, calls } = harness()
    await repo.copy(3, { key: 'p-copy', name: 'P (copy)' }, admin)
    expect(calls[PROJECT].params.slice(4)).toEqual([false, false])
  })

  it('answers null and writes nothing for a source that does not exist or is archived', async () => {
    const { repo, calls, client } = harness({ source: 0 })
    await expect(repo.copy(3, { key: 'p-copy', name: 'n' }, admin)).resolves.toBeNull()
    expect(calls.map((c) => c.sql)).toEqual(['begin', expect.any(String), 'rollback'])
    expect(client.release).toHaveBeenCalledTimes(1)
  })

  it('maps a taken key to 409 and rolls back', async () => {
    const { repo, calls } = harness({ insert: uniqueViolation })
    await expect(repo.copy(3, { key: 'dup', name: 'n' }, admin)).rejects.toThrow(ConflictException)
    expect(calls).toHaveLength(PROJECT + 2)
    expect(calls.at(-1)?.sql).toBe('rollback')
  })

  // The member rule is part of the copy: a caller without a user row would leave a project nobody
  // belongs to, so the whole copy is refused instead.
  it('refuses the copy and rolls back when the caller has no active user row', async () => {
    const { repo, calls } = harness({ member: 0 })
    await expect(repo.copy(3, { key: 'p-copy', name: 'n' }, admin)).rejects.toThrow(
      ConflictException,
    )
    expect(calls.map((c) => c.sql)).not.toContain('commit')
    expect(calls.at(-1)?.sql).toBe('rollback')
  })
})
