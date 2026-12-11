import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  anchorOf,
  applySetEdit,
  DEFAULT_LINE,
  REPO_CAP_MAX,
  type ProjectRepositorySet,
  type SetEditContext,
} from './project-repository-set'
import { emptySet } from './project-repository-set.testing'

const ctx = (
  bound: string[] = ['workbench-demo/api', 'workbench-demo/web', 'workbench-demo/docs'],
): SetEditContext => ({
  by: 'admin',
  at: '2026-11-04T10:00:00.000Z',
  bound: (repo) => bound.some((b) => b.toLowerCase() === repo.toLowerCase()),
})

function base(): ProjectRepositorySet {
  return emptySet({ projectId: 1, key: 'sampleapp', name: 'SampleApp', status: 'active' })
}

function ok(result: ReturnType<typeof applySetEdit>): ProjectRepositorySet {
  if (!result.ok) throw new Error(result.errors.map((e) => e.reason).join('; '))
  return result.set
}

function withRepos(): ProjectRepositorySet {
  let set = base()
  set = ok(
    applySetEdit(set, { kind: 'repository', repo: 'workbench-demo/api', role: 'write' }, ctx()),
  )
  set = ok(
    applySetEdit(
      set,
      { kind: 'repository', repo: 'workbench-demo/docs', role: 'write', anchor: true },
      ctx(),
    ),
  )
  set = ok(
    applySetEdit(set, { kind: 'repository', repo: 'workbench-demo/legacy', role: 'read' }, ctx()),
  )
  return set
}

describe('a new project repository set', () => {
  it('has the default settings and exactly one line, the default one', () => {
    const set = base()
    expect(set.settings).toEqual({
      repoCap: 3,
      intake: false,
      repoTickets: false,
      cloneBudgetBytes: null,
    })
    expect(set.lines).toEqual([{ line: DEFAULT_LINE, label: 'Default', isDefault: true, refs: {} }])
    expect(set.repositories).toEqual([])
    expect(anchorOf(set)).toBeNull()
  })
})

describe('applySetEdit: repositories', () => {
  it('adds a write repository with a binding and stamps who added it', () => {
    const set = ok(
      applySetEdit(
        base(),
        { kind: 'repository', repo: 'workbench-demo/api', role: 'write' },
        ctx(),
      ),
    )
    expect(set.repositories).toEqual([
      {
        repo: 'workbench-demo/api',
        role: 'write',
        anchor: false,
        clone: null,
        note: '',
        addedBy: 'admin',
        addedAt: '2026-11-04T10:00:00.000Z',
      },
    ])
  })

  it('refuses a write repository without an active binding in the newest generation', () => {
    const out = applySetEdit(
      base(),
      { kind: 'repository', repo: 'workbench-demo/x', role: 'write' },
      ctx(),
    )
    expect(out).toEqual({
      ok: false,
      errors: [
        {
          field: 'role',
          reason: 'workbench-demo/x has no active forge binding, and a write repository needs one',
        },
      ],
    })
  })

  it('takes a read repository without a binding', () => {
    const set = ok(
      applySetEdit(base(), { kind: 'repository', repo: 'workbench-demo/x', role: 'read' }, ctx()),
    )
    expect(set.repositories[0]).toMatchObject({ repo: 'workbench-demo/x', role: 'read' })
  })

  it('refuses a path that is not a forge project path', () => {
    const out = applySetEdit(base(), { kind: 'repository', repo: 'nogroup', role: 'read' }, ctx())
    expect(out.ok).toBe(false)
  })

  it('updates an existing row case-insensitively and keeps its stamp', () => {
    const first = ok(
      applySetEdit(
        base(),
        { kind: 'repository', repo: 'workbench-demo/api', role: 'write' },
        ctx(),
      ),
    )
    const later: SetEditContext = { ...ctx(), by: 'other', at: '2026-11-05T00:00:00.000Z' }
    const set = ok(
      applySetEdit(
        first,
        { kind: 'repository', repo: 'workbench-demo/API', role: 'write', note: 'n' },
        later,
      ),
    )
    expect(set.repositories).toHaveLength(1)
    expect(set.repositories[0]).toMatchObject({
      repo: 'workbench-demo/api',
      note: 'n',
      addedBy: 'admin',
    })
  })

  it('keeps one anchor: marking another repository moves it', () => {
    let set = withRepos()
    set = ok(
      applySetEdit(
        set,
        { kind: 'repository', repo: 'workbench-demo/api', role: 'write', anchor: true },
        ctx(),
      ),
    )
    expect(anchorOf(set)).toBe('workbench-demo/api')
    expect(set.repositories.filter((r) => r.anchor)).toHaveLength(1)
  })

  it('refuses a read repository as the anchor', () => {
    const out = applySetEdit(
      base(),
      { kind: 'repository', repo: 'workbench-demo/x', role: 'read', anchor: true },
      ctx(),
    )
    expect(out).toEqual({
      ok: false,
      errors: [{ field: 'anchor', reason: 'the anchor must be a write repository' }],
    })
  })

  it('refuses turning the anchor into a read repository', () => {
    const out = applySetEdit(
      withRepos(),
      { kind: 'repository', repo: 'workbench-demo/docs', role: 'read', anchor: true },
      ctx(),
    )
    expect(out.ok).toBe(false)
  })

  it('stores the clone strategy of a read repository and ignores it for a write one', () => {
    let set = ok(
      applySetEdit(
        base(),
        {
          kind: 'repository',
          repo: 'workbench-demo/x',
          role: 'read',
          clone: { strategy: 'shallow' },
        },
        ctx(),
      ),
    )
    expect(set.repositories[0].clone).toEqual({ strategy: 'shallow' })
    set = ok(
      applySetEdit(
        set,
        {
          kind: 'repository',
          repo: 'workbench-demo/api',
          role: 'write',
          clone: { strategy: 'full' },
        },
        ctx(),
      ),
    )
    expect(set.repositories.find((r) => r.repo === 'workbench-demo/api')?.clone).toBeNull()
  })

  it('normalises a partial clone and refuses one that is no strategy (§6.2)', () => {
    const edit = (clone: unknown) =>
      applySetEdit(
        base(),
        { kind: 'repository', repo: 'workbench-demo/legacy', role: 'read', clone: clone as never },
        ctx(),
      )
    expect(
      ok(edit({ strategy: 'partial', paths: [' /src/main/ ', 'db'], historyDays: 90 }))
        .repositories[0].clone,
    ).toEqual({ strategy: 'partial', paths: ['src/main', 'db'], historyDays: 90 })
    const refused: [unknown, RegExp][] = [
      [{ strategy: 'partial' }, /at least one sparse path/],
      [{ strategy: 'partial', paths: [] }, /at least one sparse path/],
      [{ strategy: 'partial', paths: ['src/../etc'] }, /not a repository path/],
      [{ strategy: 'partial', paths: ['src/*.java'] }, /not a repository path/],
      [{ strategy: 'partial', paths: ['src', 'src/'] }, /twice/],
      [{ strategy: 'partial', paths: Array.from({ length: 21 }, (_, i) => 'p' + i) }, /at most 20/],
      [{ strategy: 'partial', paths: ['src'], historyDays: 0 }, /1 to 3650/],
      [{ strategy: 'partial', paths: ['src'], historyDays: 4000 }, /1 to 3650/],
      [{ strategy: 'shallow', paths: ['src'] }, /only a partial clone/],
      [{ strategy: 'full', historyDays: 30 }, /only a partial clone/],
      [{ strategy: 'deep' }, /shallow, partial or full/],
    ]
    for (const [clone, reason] of refused) {
      const out = edit(clone)
      expect(out.ok).toBe(false)
      if (!out.ok)
        expect(out.errors[0]).toEqual({ field: 'clone', reason: expect.stringMatching(reason) })
    }
  })

  it('refuses a research set whose last measured size exceeds the clone budget (§6.3)', () => {
    const measured = (sizes: Record<string, number>): SetEditContext => ({
      ...ctx(),
      measured: (repo, mode) => sizes[`${repo.toLowerCase()}|${mode}`] ?? null,
    })
    let set = ok(applySetEdit(base(), { kind: 'settings', cloneBudgetBytes: 1000 }, ctx()))
    expect(set.settings.cloneBudgetBytes).toBe(1000)
    const sizes = {
      'workbench-demo/legacy|shallow': 600,
      'workbench-demo/lib|full': 500,
      'workbench-demo/api|shallow': 5000,
    }
    set = ok(
      applySetEdit(
        set,
        { kind: 'repository', repo: 'workbench-demo/legacy', role: 'read' },
        measured(sizes),
      ),
    )
    // A write repository's clone is bounded at the spec station instead, so it never counts here.
    set = ok(
      applySetEdit(
        set,
        { kind: 'repository', repo: 'workbench-demo/api', role: 'write' },
        measured(sizes),
      ),
    )
    const over = applySetEdit(
      set,
      { kind: 'repository', repo: 'workbench-demo/lib', role: 'read', clone: { strategy: 'full' } },
      measured(sizes),
    )
    expect(over.ok).toBe(false)
    if (!over.ok) {
      expect(over.errors[0].field).toBe('cloneBudgetBytes')
      expect(over.errors[0].reason).toContain('1100')
    }
    // Unmeasured counts for nothing, and lowering the budget below what is measured is refused too.
    expect(
      applySetEdit(
        set,
        {
          kind: 'repository',
          repo: 'workbench-demo/lib',
          role: 'read',
          clone: { strategy: 'shallow' },
        },
        measured(sizes),
      ).ok,
    ).toBe(true)
    expect(applySetEdit(set, { kind: 'settings', cloneBudgetBytes: 500 }, measured(sizes)).ok).toBe(
      false,
    )
    expect(
      applySetEdit(set, { kind: 'settings', cloneBudgetBytes: null }, measured(sizes)).ok,
    ).toBe(true)
    expect(applySetEdit(set, { kind: 'settings', cloneBudgetBytes: 0 }, ctx()).ok).toBe(false)
    expect(applySetEdit(set, { kind: 'settings', cloneBudgetBytes: 1.5 }, ctx()).ok).toBe(false)
  })

  it('detaches a repository and its refs on every line', () => {
    let set = withRepos()
    set = ok(
      applySetEdit(
        set,
        { kind: 'line', line: 'default', refs: { 'workbench-demo/api': 'dev' } },
        ctx(),
      ),
    )
    set = ok(applySetEdit(set, { kind: 'detach', repo: 'workbench-demo/api' }, ctx()))
    expect(set.repositories.map((r) => r.repo)).toEqual([
      'workbench-demo/docs',
      'workbench-demo/legacy',
    ])
    expect(set.lines[0].refs).toEqual({})
  })

  it('refuses detaching a repository that is not in the set', () => {
    expect(applySetEdit(base(), { kind: 'detach', repo: 'workbench-demo/api' }, ctx())).toEqual({
      ok: false,
      notFound: true,
      errors: [{ field: 'repo', reason: 'workbench-demo/api is not a repository of this project' }],
    })
  })
})

describe('applySetEdit: lines and refs', () => {
  it('sets the refs of the default line for repositories of the set', () => {
    const set = ok(
      applySetEdit(
        withRepos(),
        {
          kind: 'line',
          line: 'default',
          refs: { 'workbench-demo/API': 'develop', 'workbench-demo/legacy': 'master' },
        },
        ctx(),
      ),
    )
    expect(set.lines[0].refs).toEqual({
      'workbench-demo/api': 'develop',
      'workbench-demo/legacy': 'master',
    })
  })

  it('refuses a ref for a repository outside the set', () => {
    const out = applySetEdit(
      withRepos(),
      { kind: 'line', line: 'default', refs: { 'workbench-demo/other': 'main' } },
      ctx(),
    )
    expect(out.ok).toBe(false)
  })

  it('refuses a malformed ref', () => {
    const out = applySetEdit(
      withRepos(),
      { kind: 'line', line: 'default', refs: { 'workbench-demo/api': 'a..b' } },
      ctx(),
    )
    expect(out.ok).toBe(false)
  })

  it('adds a second line and retires it again; the default line cannot be retired', () => {
    let set = ok(
      applySetEdit(
        withRepos(),
        {
          kind: 'line',
          line: 'version/5.0',
          label: '5.0',
          refs: { 'workbench-demo/api': 'version/5' },
        },
        ctx(),
      ),
    )
    expect(set.lines.map((l) => l.line)).toEqual(['default', 'version/5.0'])
    set = ok(applySetEdit(set, { kind: 'retire-line', line: 'version/5.0' }, ctx()))
    expect(set.lines.map((l) => l.line)).toEqual(['default'])
    expect(applySetEdit(set, { kind: 'retire-line', line: 'default' }, ctx())).toEqual({
      ok: false,
      errors: [{ field: 'line', reason: 'the default line cannot be retired' }],
    })
  })

  it('refuses a line name that is not a plain name', () => {
    const out = applySetEdit(withRepos(), { kind: 'line', line: 'a b', refs: {} }, ctx())
    expect(out.ok).toBe(false)
  })
})

describe('applySetEdit: settings', () => {
  it('stores the cap and the two toggles', () => {
    const set = ok(
      applySetEdit(
        base(),
        { kind: 'settings', repoCap: 5, intake: true, repoTickets: true },
        ctx(),
      ),
    )
    expect(set.settings).toEqual({
      repoCap: 5,
      intake: true,
      repoTickets: true,
      cloneBudgetBytes: null,
    })
  })

  it.each([0, REPO_CAP_MAX + 1, 2.5])('refuses the cap %p', (repoCap) => {
    const out = applySetEdit(base(), { kind: 'settings', repoCap }, ctx())
    expect(out).toEqual({
      ok: false,
      errors: [{ field: 'repoCap', reason: `the cap is a whole number from 1 to ${REPO_CAP_MAX}` }],
    })
  })

  it('keeps the settings a partial edit leaves out', () => {
    const set = ok(applySetEdit(base(), { kind: 'settings', repoTickets: true }, ctx()))
    expect(set.settings).toEqual({
      repoCap: 3,
      intake: false,
      repoTickets: true,
      cloneBudgetBytes: null,
    })
  })
})

// The project page offers the cap up to the frontend's copy of the bound; the two must agree, or the
// page offers a cap the backend refuses (or hides one it accepts).
describe('REPO_CAP_MAX across backend and frontend', () => {
  it('is the same number in frontend/src/stores/projects.ts', () => {
    const store = readFileSync(
      join(__dirname, '..', '..', '..', 'frontend', 'src', 'stores', 'projects.ts'),
      'utf8',
    )
    const match = /export const REPO_CAP_MAX = (\d+)/.exec(store)
    expect(match).not.toBeNull()
    expect(Number(match![1])).toBe(REPO_CAP_MAX)
  })
})
