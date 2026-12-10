import { ConflictException } from '@nestjs/common'
import { RequirementSessionRepo, toSession } from './requirement.repo'

describe('toSession', () => {
  it('maps a db row (jsonb already parsed by pg) into a RequirementSession', () => {
    const row = {
      id: '7', // pg bigserial comes back as string
      owner: 'lynn',
      title: 'idea',
      original_text: 'raw',
      phase: 'goal_gate',
      coverage: { '1': 'missing', '9': 'missing' },
      rounds: [],
      result: null,
      created_at: new Date('2026-07-23T00:00:00.000Z'),
      updated_at: new Date('2026-07-23T00:00:00.000Z'),
    }
    const s = toSession(row)
    expect(s.id).toBe(7)
    expect(s.owner).toBe('lynn')
    expect(s.phase).toBe('goal_gate')
    expect(s.coverage['1']).toBe('missing')
    expect(s.rounds).toEqual([])
    expect(s.result).toBeNull()
    expect(s.createdAt).toBe('2026-07-23T00:00:00.000Z')
  })
})

describe('toSession context columns', () => {
  const row = {
    id: '1',
    owner: 'u',
    title: 't',
    original_text: 'o',
    phase: 'draft',
    coverage: {},
    rounds: [],
    result: null,
    created_at: '2026-08-03T00:00:00.000Z',
    updated_at: '2026-08-03T00:00:00.000Z',
  }

  // Old rows don't have these three columns (pg returns undefined for missing columns) — must converge to an empty collection, never let undefined leak into the caller.
  it('defaults the new columns for a row written before the migration', () => {
    const s = toSession(row)
    expect(s.repos).toEqual([])
    expect(s.attachments).toEqual([])
    expect(s.workspaceState).toBeNull()
  })

  it('passes the new columns through', () => {
    const s = toSession({
      ...row,
      repos: [{ id: 'r1', slug: 'a', status: 'ready' }],
      attachments: [{ id: 'a1', filename: 'x.png' }],
      workspace_state: { seededAt: 'x', expiresAt: 'y' },
    })
    expect(s.repos).toHaveLength(1)
    expect(s.attachments).toHaveLength(1)
    expect(s.workspaceState).toEqual({ seededAt: 'x', expiresAt: 'y' })
  })

  it('accepts draft as a phase', () => {
    expect(toSession(row).phase).toBe('draft')
  })
})

describe('RequirementSessionRepo.update (compare-and-set)', () => {
  const stored = {
    id: '1',
    owner: 'u',
    title: 't',
    original_text: 'o',
    phase: 'draft',
    version: 3,
    created_at: '2026-08-03T00:00:00.000Z',
    updated_at: '2026-08-03T00:00:00.000Z',
  }

  it('bumps the version and matches on the expected one', async () => {
    const query = jest.fn().mockResolvedValue({ rowCount: 1, rows: [stored] })
    const repo = new RequirementSessionRepo({ query } as never)
    const updated = await repo.update(1, { phase: 'goal_gate' }, 3)
    expect(updated?.version).toBe(3)
    const [sql, vals] = query.mock.calls[0]
    expect(sql).toContain('version = version + 1')
    expect(sql).toContain('and version = $3')
    expect(vals).toEqual(['goal_gate', 1, 3])
  })

  it('answers 409 when the row exists at another version, null when it is gone', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // the guarded update
      .mockResolvedValueOnce({ rowCount: 1, rows: [stored] }) // the existence probe
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
    const repo = new RequirementSessionRepo({ query } as never)
    await expect(repo.update(1, { phase: 'goal_gate' }, 2)).rejects.toBeInstanceOf(
      ConflictException,
    )
    await expect(repo.update(1, { phase: 'goal_gate' }, 2)).resolves.toBeNull()
  })
})
